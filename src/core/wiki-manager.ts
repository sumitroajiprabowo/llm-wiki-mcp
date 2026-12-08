// src/core/wiki-manager.ts
import {
  readFileSync,
  writeFileSync,
  existsSync,
  unlinkSync,
  mkdirSync,
  realpathSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, posix, relative, sep } from 'node:path';
import type { WikiSchema, PageData } from '../config/types.js';
import type { LinkResolver } from './link-resolver.js';
import type { IndexManager } from './index-manager.js';
import type { LogManager } from './log-manager.js';
import { safePath } from '../utils/safe-path.js';
import { listPages } from '../utils/list-pages.js';
import { parseNewPage, parsePage } from '../utils/parse-page.js';

/** Characters that break index entries or are not allowed in Windows file names. */
const INVALID_PATH_CHARS = /[<>:"|?*\\]|\p{Cc}/u;

/** Compares titles, ignoring case, surrounding whitespace, and how accents are encoded. */
function isSameTitle(a: string | undefined, b: string): boolean {
  const normalize = (title: string) => title.normalize('NFC').trim().toLowerCase();
  return a !== undefined && normalize(a) === normalize(b);
}

/**
 * High-level facade for wiki CRUD operations.
 *
 * Coordinates file I/O with the index and log managers so that every
 * create/update/delete keeps the index and audit log in sync.
 */
export class WikiManager {
  /** Absolute path to the directory that holds all wiki page files. */
  private wikiAbsDir: string;

  constructor(
    private vaultPath: string,
    private schema: WikiSchema,
    private linkResolver: LinkResolver,
    private indexManager: IndexManager,
    private logManager: LogManager,
  ) {
    this.wikiAbsDir = join(vaultPath, schema.paths.wiki);
  }

  /**
   * Creates a new wiki page, adds it to the index, and logs the operation.
   * Without `path`, the file name comes from the title. Returns early without
   * writing if the file or a page with the same title already exists.
   */
  async createPage(
    title: string,
    content: string,
    pageType?: string,
    path?: string,
  ): Promise<{ success: boolean; path: string; message: string }> {
    if (path === undefined && !this.linkResolver.slugify(title)) {
      throw new Error('Title has no letters or numbers to name the file after. Provide a path');
    }

    const relativePath =
      path === undefined ? this.defaultPath(title) : this.resolveNewPagePath(path);
    const absPath = join(this.vaultPath, relativePath);

    if (existsSync(absPath)) {
      return {
        success: false,
        path: relativePath,
        message: `Page already exists: ${relativePath}`,
      };
    }

    // Links refer to pages by title, so two pages with one title would be ambiguous
    const sameTitle = await this.findByTitle(title);
    if (sameTitle) {
      return {
        success: false,
        path: sameTitle,
        message: `A page titled "${title}" already exists: ${sameTitle}`,
      };
    }

    const parsed = parseNewPage(content);

    mkdirSync(dirname(absPath), { recursive: true });
    // "wx" never overwrites a file or writes through a symlink
    writeFileSync(absPath, content, { encoding: 'utf-8', flag: 'wx' });

    const summary = this.extractSummary(parsed.body);

    // Prefer the explicit pageType argument, fall back to frontmatter `type`, then 'other'
    await this.indexManager.addEntry({
      title,
      path: relativePath,
      pageType: pageType ?? (parsed.data.type as string) ?? 'other',
      summary,
    });

    const today = new Date().toISOString().slice(0, 10);
    await this.logManager.append({
      date: today,
      operation: 'create',
      title,
      details: `Created: ${relativePath}`,
    });

    return { success: true, path: relativePath, message: `Created: ${relativePath}` };
  }

  /** Reads a wiki page by title or path. Throws if the page does not exist. */
  async readPage(lookup: { title?: string; path?: string }): Promise<PageData> {
    let absPath: string;
    let relativePath: string;

    if (lookup.path) {
      relativePath = lookup.path;
      absPath = safePath(this.vaultPath, relativePath);
    } else if (lookup.title) {
      relativePath = await this.resolveTitle(lookup.title);
      absPath = safePath(this.vaultPath, relativePath);
    } else {
      throw new Error('Either title or path must be provided');
    }

    if (!existsSync(absPath)) {
      throw new Error(`Page not found: ${relativePath}`);
    }

    const raw = readFileSync(absPath, 'utf-8');

    return {
      content: raw,
      frontmatter: parsePage(raw).data,
      path: relativePath,
    };
  }

  /** Overwrites an existing page's content, refreshes its index entry, and logs the update. */
  async updatePage(
    path: string,
    content: string,
  ): Promise<{ success: boolean; path: string; message: string }> {
    const absPath = safePath(this.vaultPath, path);

    if (!existsSync(absPath)) {
      return { success: false, path, message: `Page not found: ${path}` };
    }
    this.assertWikiPage(absPath);

    const parsed = parseNewPage(content);
    const title = parsed.title ?? path;
    writeFileSync(absPath, content, 'utf-8');

    const indexPath = this.toVaultPath(absPath);
    if (this.listWikiFiles().includes(indexPath)) {
      const summary = this.extractSummary(parsed.body);
      await this.indexManager.updateEntry(
        indexPath,
        {
          summary,
          // Keep the current title and type when the frontmatter does not set them
          ...(parsed.title !== undefined && { title: parsed.title }),
          ...(parsed.data.type != null && { pageType: String(parsed.data.type) }),
        },
        { title: basename(indexPath, '.md'), pageType: 'other', summary },
      );
    }

    const today = new Date().toISOString().slice(0, 10);

    await this.logManager.append({
      date: today,
      operation: 'update',
      title,
      details: `Updated: ${path}`,
    });

    return { success: true, path, message: `Updated: ${path}` };
  }

  /**
   * Deletes a page, removes it from the index, and reports any files
   * that now contain broken links pointing to the deleted page.
   */
  async deletePage(
    path: string,
  ): Promise<{ success: boolean; message: string; brokenLinks: string[] }> {
    const absPath = safePath(this.vaultPath, path);

    if (!existsSync(absPath)) {
      return { success: false, message: `Page not found: ${path}`, brokenLinks: [] };
    }
    this.assertWikiPage(absPath);

    const raw = readFileSync(absPath, 'utf-8');
    const title = parsePage(raw).title ?? path;

    const brokenLinks = this.findBacklinks(this.toVaultPath(absPath));

    unlinkSync(absPath);
    await this.indexManager.removeEntry(this.toVaultPath(absPath));

    const today = new Date().toISOString().slice(0, 10);
    await this.logManager.append({
      date: today,
      operation: 'delete',
      title,
      details: `Deleted: ${path}. Broken links in: ${brokenLinks.join(', ') || 'none'}`,
    });

    return { success: true, message: `Deleted: ${path}`, brokenLinks };
  }

  /** Scans all wiki files to find other pages that link to the given page (backlinks). */
  private findBacklinks(path: string): string[] {
    const pages = this.listWikiFiles().map((file) => {
      const content = readFileSync(join(this.vaultPath, file), 'utf-8');
      return { path: posix.normalize(file), title: parsePage(content).title, content };
    });
    const files = new Set(pages.map((page) => page.path));
    const names = this.linkResolver.namePages(pages);

    return pages
      .filter((page) => page.path !== path)
      .filter(({ path: from, content }) =>
        this.linkResolver
          .parseLinks(content)
          .some((link) => this.linkResolver.resolveLink(link, from, files, names) === path),
      )
      .map((page) => page.path);
  }

  /** Returns relative paths for all `.md` files in the wiki directory. */
  listWikiFiles(): string[] {
    return listPages(this.wikiAbsDir).map((f) => `${this.schema.paths.wiki}/${f}`);
  }

  /** Throws unless an existing file is a page in the wiki folder, so sources and settings stay safe. */
  private assertWikiPage(absPath: string): void {
    const segments = relative(this.wikiAbsDir, absPath).split(sep);
    const isPage = absPath.endsWith('.md') && !segments.some((s) => s.startsWith('.'));
    // A symlinked folder could lead outside the wiki
    const folder =
      isPage && relative(realpathSync(this.wikiAbsDir), realpathSync(dirname(absPath)));

    if (folder === false || folder.split(sep)[0] === '..' || isAbsolute(folder)) {
      throw new Error(`Only .md pages in the ${this.schema.paths.wiki} folder can be changed`);
    }
  }

  /** Converts an absolute path to the form used in the index: vault-relative with forward slashes. */
  private toVaultPath(absPath: string): string {
    return relative(this.vaultPath, absPath).split(sep).join('/');
  }

  /** Returns the path a page gets when only its title is known. */
  private defaultPath(title: string): string {
    return `${this.schema.paths.wiki}/${this.linkResolver.slugify(title)}.md`;
  }

  /** Validates a caller-supplied path for a new page and returns it normalized. */
  private resolveNewPagePath(path: string): string {
    const absPath = safePath(this.vaultPath, path);
    const wikiDir = this.schema.paths.wiki;
    const segments = relative(this.wikiAbsDir, absPath).split(sep);

    if (segments[0] === '..') {
      throw new Error(`Path must be inside the wiki folder, e.g. ${wikiDir}/topics/page.md`);
    }
    if (!absPath.endsWith('.md')) {
      throw new Error('Path must end with .md');
    }
    if (segments.some((s) => s.startsWith('.') || INVALID_PATH_CHARS.test(s))) {
      throw new Error('Path must not contain hidden names or any of < > : " | ? * \\');
    }

    // A symlinked folder could lead outside the wiki
    let parent = dirname(absPath);
    while (parent !== this.wikiAbsDir && !existsSync(parent)) parent = dirname(parent);
    if (existsSync(parent)) {
      const expected = join(realpathSync(this.wikiAbsDir), relative(this.wikiAbsDir, parent));
      if (realpathSync(parent) !== expected) {
        throw new Error('Path must not go through a symlinked folder');
      }
    }

    return `${wikiDir}/${segments.join('/')}`;
  }

  /** Finds the page for a title, preferring the default location. */
  private async resolveTitle(title: string): Promise<string> {
    const defaultPath = this.defaultPath(title);
    const pageTitle = this.readTitle(defaultPath);

    if (pageTitle === undefined || !isSameTitle(pageTitle, title)) {
      return (await this.findByTitle(title)) ?? defaultPath;
    }
    return defaultPath;
  }

  /** Finds an existing page by its frontmatter title, then by its title in the index. */
  private async findByTitle(title: string): Promise<string | undefined> {
    const files = this.listWikiFiles();
    const match = files.find((file) => isSameTitle(this.readTitle(file), title));
    if (match) return match;

    const entries = await this.indexManager.read();
    return entries.find((e) => isSameTitle(e.title, title) && files.includes(e.path))?.path;
  }

  /** Reads a page's frontmatter title, or undefined if it is missing or unreadable. */
  private readTitle(path: string): string | undefined {
    try {
      return parsePage(readFileSync(join(this.vaultPath, path), 'utf-8')).title;
    } catch {
      return undefined;
    }
  }

  /** Extracts the first non-heading, non-empty line as a summary (truncated to 120 chars). */
  private extractSummary(content: string): string {
    const lines = content.trim().split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith('#')) {
        return trimmed.slice(0, 120);
      }
    }
    return '';
  }
}
