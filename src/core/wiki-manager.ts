// src/core/wiki-manager.ts
import { createHash } from 'node:crypto';
import {
  readFileSync,
  existsSync,
  unlinkSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { basename, dirname, join, posix, relative, sep } from 'node:path';
import { applyEdit, type PageEdit } from '../utils/apply-edit.js';
import { atomicWrite } from '../utils/atomic-write.js';
import { withVaultLock } from '../utils/vault-lock.js';
import type {
  DeleteResult,
  IndexEntry,
  WikiSchema,
  PageData,
  PageSummary,
  PageVersion,
  RebuildResult,
  SearchOptions,
  WriteResult,
} from '../config/types.js';
import {
  isExternalUrl,
  normalizeName,
  singleLineTitle,
  type LinkResolver,
} from './link-resolver.js';
import { cleanType, type IndexManager } from './index-manager.js';
import type { LogManager } from './log-manager.js';
import { HistoryManager } from './history-manager.js';
import { listTags, matchesFilters, readType } from '../search/filters.js';
import { isInsideWiki, safePath } from '../utils/safe-path.js';
import { isVaultFile, listPages } from '../utils/list-pages.js';
import { parseNewPage, parsePage } from '../utils/parse-page.js';
import { localDate } from '../utils/local-date.js';

/** Characters that break index entries or are not allowed in Windows file names. */
const INVALID_PATH_CHARS = /[<>:"|?*\\]|\p{Cc}/u;

/** Compares titles, ignoring case, surrounding whitespace, and how accents are encoded. */
function isSameTitle(a: string | undefined, b: string): boolean {
  return a !== undefined && normalizeName(a) === normalizeName(b);
}

/** Most tags shown per page in a listing. */
const MAX_LISTED_TAGS = 50;

/** Trims text for a listing and cuts it to 200 characters, so one page cannot fill the output. */
function shorten(text = ''): string {
  return [...text.trim().slice(0, 400)].slice(0, 200).join('');
}

function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Checks the file against the hash the caller last saw, if any. Returns the error message. */
function findConflict(absPath: string, path: string, expectedHash?: string): string | undefined {
  if (expectedHash === undefined || sha256(readFileSync(absPath)) === expectedHash.toLowerCase()) {
    return undefined;
  }
  return `Page changed since it was read: ${path}. Read the page again before changing it`;
}

/**
 * Updates the index and log after a page file has changed. The change can't be
 * undone, so a failure is returned as a warning for the caller to pass on.
 */
async function record(
  updateIndex: () => Promise<void>,
  appendLog: () => Promise<void>,
): Promise<{ warning?: string }> {
  const failures: string[] = [];
  for (const [file, write] of [
    ['index.md', updateIndex],
    ['log.md', appendLog],
  ] as const) {
    try {
      await write();
    } catch (err) {
      failures.push(`${file} was not updated: ${err instanceof Error ? err.message : err}`);
    }
  }
  return failures.length ? { warning: failures.join('; ') } : {};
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
  private history: HistoryManager;

  constructor(
    private vaultPath: string,
    private schema: WikiSchema,
    private linkResolver: LinkResolver,
    private indexManager: IndexManager,
    private logManager: LogManager,
  ) {
    this.wikiAbsDir = join(vaultPath, schema.paths.wiki);
    this.history = new HistoryManager(vaultPath);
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
  ): Promise<WriteResult> {
    return withVaultLock(this.vaultPath, async () => {
      if (typeof title !== 'string' || !title.trim()) {
        throw new Error('Title must be a non-empty string');
      }
      if (path === undefined && !this.linkResolver.slugify(title)) {
        throw new Error('Title has no letters or numbers to name the file after. Provide a path');
      }

      const relativePath =
        path === undefined ? this.defaultPath(title) : this.resolveNewPagePath(path);
      const absPath = join(this.vaultPath, relativePath);
      if (isVaultFile(this.wikiAbsDir, absPath)) {
        throw new Error('index.md and log.md are not pages. Use another title or path');
      }

      const alreadyExists = {
        success: false,
        path: relativePath,
        message: `Page already exists: ${relativePath}`,
      };
      if (existsSync(absPath)) return alreadyExists;

      const parsed = parseNewPage(content);
      // Either the index title or the frontmatter title can be used in a link.
      for (const name of new Set([title, parsed.title])) {
        if (name === undefined) continue;
        const sameTitle = await this.findByTitle(name);
        if (sameTitle) {
          return {
            success: false,
            path: sameTitle,
            message: `A page titled "${name}" already exists: ${sameTitle}`,
          };
        }
      }

      mkdirSync(dirname(absPath), { recursive: true });
      try {
        await atomicWrite(absPath, content, { exclusive: true });
      } catch (err) {
        // Programs that don't use the lock, such as editors, can create the file first
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') return alreadyExists;
        throw err;
      }

      // An existing folder can be spelled differently from what was asked for
      const indexPath = this.toVaultPath(this.onDisk(absPath));
      const summary = this.extractSummary(parsed.body);

      // Prefer the explicit pageType argument, fall back to frontmatter `type`, then 'other'
      const entry = {
        title,
        path: indexPath,
        pageType: pageType ?? String(parsed.data.type ?? 'other'),
        summary,
      };
      const recorded = await record(
        () => this.indexManager.addEntry(entry),
        () =>
          this.logManager.append({
            date: localDate(),
            operation: 'create',
            title,
            details: `Created: ${indexPath}`,
          }),
      );

      return {
        success: true,
        path: indexPath,
        message: `Created: ${indexPath}`,
        hash: sha256(content),
        ...recorded,
      };
    });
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
    this.assertWikiPage(absPath);

    const data = readFileSync(absPath);
    const raw = data.toString('utf-8');

    return {
      content: raw,
      frontmatter: parsePage(raw).data,
      path: relativePath,
      hash: sha256(data),
    };
  }

  /**
   * Overwrites an existing page's content, refreshes its index entry, and logs the update.
   * With `expectedHash`, fails if the file no longer has that SHA-256 hash.
   */
  async updatePage(path: string, content: string, expectedHash?: string): Promise<WriteResult> {
    return this.rewritePage(path, () => Buffer.from(content), expectedHash);
  }

  /** Changes part of an existing page. Otherwise the same as `updatePage`. */
  async editPage(path: string, edit: PageEdit, expectedHash?: string): Promise<WriteResult> {
    return this.rewritePage(path, (current) => applyEdit(current, edit), expectedHash);
  }

  /** Replaces a page with what `change` makes of its current content, all under one lock. */
  private async rewritePage(
    path: string,
    change: (current: Buffer) => Buffer,
    expectedHash?: string,
  ): Promise<WriteResult> {
    return withVaultLock(this.vaultPath, async () => {
      let absPath = safePath(this.vaultPath, path);

      if (!existsSync(absPath)) {
        return { success: false, path, message: `Page not found: ${path}` };
      }
      this.assertWikiPage(absPath);
      absPath = this.onDisk(absPath);
      const conflict = findConflict(absPath, path, expectedHash);
      if (conflict) return { success: false, path, message: conflict };

      const content = change(readFileSync(absPath));
      const parsed = parseNewPage(content.toString('utf-8'));
      const indexPath = this.toVaultPath(absPath);
      if (parsed.title !== undefined && !isSameTitle(this.readTitle(indexPath), parsed.title)) {
        const sameTitle = await this.findByTitle(parsed.title, absPath);
        if (sameTitle) {
          return {
            success: false,
            path,
            message: `A page titled "${parsed.title}" already exists: ${sameTitle}`,
          };
        }
      }

      this.assertWikiPage(absPath);
      if (!readFileSync(absPath).equals(content)) {
        await this.saveVersion(indexPath, absPath, 'update');
      }
      await atomicWrite(absPath, content);
      this.history.prune(indexPath);
      const updateIndex = async () => {
        if (!this.listWikiFiles().includes(indexPath)) return;
        const summary = this.extractSummary(parsed.body);
        await this.indexManager.updateEntry(
          indexPath,
          {
            summary,
            // Keep the current title and type when the frontmatter does not set them
            ...(parsed.title?.trim() && { title: parsed.title }),
            ...(parsed.data.type != null && { pageType: String(parsed.data.type) }),
          },
          { title: basename(indexPath, '.md'), pageType: 'other', summary },
        );
      };
      const recorded = await record(updateIndex, () =>
        this.logManager.append({
          date: localDate(),
          operation: 'update',
          title: parsed.title ?? indexPath,
          details: `Updated: ${indexPath}`,
        }),
      );

      return {
        success: true,
        path,
        message: `Updated: ${path}`,
        hash: sha256(content),
        ...recorded,
      };
    });
  }

  /**
   * Deletes a page, removes it from the index, and reports any files
   * that now contain broken links pointing to the deleted page.
   * With `expectedHash`, fails if the file no longer has that SHA-256 hash.
   */
  async deletePage(path: string, expectedHash?: string): Promise<DeleteResult> {
    return withVaultLock(this.vaultPath, async () => {
      let absPath = safePath(this.vaultPath, path);

      if (!existsSync(absPath)) {
        return { success: false, message: `Page not found: ${path}`, brokenLinks: [] };
      }
      this.assertWikiPage(absPath);
      absPath = this.onDisk(absPath);
      const conflict = findConflict(absPath, path, expectedHash);
      if (conflict) return { success: false, message: conflict, brokenLinks: [] };
      const entries = await this.indexManager.read();

      const raw = readFileSync(absPath, 'utf-8');
      const indexPath = this.toVaultPath(absPath);
      const title = parsePage(raw).title ?? indexPath;

      const brokenLinks = this.findBacklinks(indexPath, entries);

      await this.saveVersion(indexPath, absPath, 'delete');
      unlinkSync(absPath);
      this.history.prune(indexPath);
      const recorded = await record(
        () => this.indexManager.removeEntry(indexPath),
        () =>
          this.logManager.append({
            date: localDate(),
            operation: 'delete',
            title,
            details: `Deleted: ${indexPath}. Broken links in: ${brokenLinks.join(', ') || 'none'}`,
          }),
      );

      return { success: true, message: `Deleted: ${path}`, brokenLinks, ...recorded };
    });
  }

  /**
   * Lists the pages that match the filters, ordered by path. A page with damaged
   * frontmatter, or that cannot be read, is listed by its file name.
   */
  async listPages(filters: Pick<SearchOptions, 'tags' | 'type'> = {}): Promise<PageSummary[]> {
    return this.listWikiFiles()
      .sort()
      .flatMap((path) => {
        let raw = '';
        try {
          raw = readFileSync(join(this.vaultPath, path), 'utf-8');
        } catch {
          // The page still exists, so list what is known about it
        }
        const { data, title } = parsePage(raw);
        if (!matchesFilters(data, filters)) return [];
        return {
          path,
          title: shorten(title) || basename(path, '.md'),
          type: shorten(readType(data.type)) || undefined,
          tags: listTags(data.tags).map(shorten).filter(Boolean).slice(0, MAX_LISTED_TAGS),
        };
      });
  }

  /** Lists the other pages that link to a page, ordered by path. Throws if it does not exist. */
  async backlinks(path: string): Promise<string[]> {
    const absPath = safePath(this.vaultPath, path);
    if (!existsSync(absPath) || !statSync(absPath).isFile()) {
      throw new Error(`Page not found: ${path}`);
    }
    this.assertWikiPage(absPath);
    const indexPath = this.toVaultPath(this.onDisk(absPath));
    return this.findBacklinks(indexPath, await this.indexManager.read()).sort();
  }

  /** Lists the saved versions of a page, newest first. Works for deleted pages too. */
  async pageHistory(path: string): Promise<PageVersion[]> {
    return this.history.list(this.toVaultPath(safePath(this.vaultPath, path)));
  }

  /**
   * Writes a saved version back, together with its index entry. The current content
   * is saved first, so a restore can be undone.
   */
  async restorePage(path: string, version: number, expectedHash?: string): Promise<WriteResult> {
    return withVaultLock(this.vaultPath, async () => {
      let absPath = safePath(this.vaultPath, path);
      const exists = existsSync(absPath);
      if (exists) {
        this.assertWikiPage(absPath);
        absPath = this.onDisk(absPath);
      }

      const saved = this.history.get(this.toVaultPath(absPath), version);
      if (!saved) throw new Error(`No version ${version} of ${path}`);
      if (!exists) {
        // Where the page was, even when it is asked for by another spelling
        absPath = join(this.vaultPath, this.resolveNewPagePath(saved.path, true));
      }
      const indexPath = this.toVaultPath(absPath);
      if (expectedHash !== undefined) {
        if (!exists) return { success: false, path, message: `Page not found: ${path}` };
        const conflict = findConflict(absPath, path, expectedHash);
        if (conflict) return { success: false, path, message: conflict };
      }

      const content = saved.content.toString('utf-8');
      const parsed = parsePage(content);
      const entry = saved.entry
        ? { ...saved.entry, path: indexPath }
        : this.describePage(indexPath, content);
      for (const name of new Set([entry.title, parsed.title])) {
        if (!name) continue;
        const sameTitle = await this.findByTitle(name, exists ? absPath : undefined);
        if (sameTitle) {
          return {
            success: false,
            path,
            message: `A page titled "${name}" already exists: ${sameTitle}`,
          };
        }
      }

      if (exists) {
        const current = await this.indexEntry(indexPath);
        const changes =
          !readFileSync(absPath).equals(saved.content) ||
          JSON.stringify(current) !== JSON.stringify(saved.entry);
        if (changes) await this.saveVersion(indexPath, absPath, 'restore');
      }
      mkdirSync(dirname(absPath), { recursive: true });
      await atomicWrite(absPath, saved.content, { exclusive: !exists });
      this.history.prune(indexPath);

      const recorded = await record(
        () => this.indexManager.addEntry(entry),
        () =>
          this.logManager.append({
            date: localDate(),
            operation: 'restore',
            title: entry.title,
            details: `Restored: ${indexPath} (version ${version})`,
          }),
      );

      return {
        success: true,
        path: indexPath,
        message: `Restored: ${indexPath} to version ${version}`,
        hash: sha256(saved.content),
        ...recorded,
      };
    });
  }

  /** Deletes saved versions of one page, or of all pages when no path is given. */
  async purgeHistory(path?: string): Promise<{ success: boolean; message: string }> {
    return withVaultLock(this.vaultPath, async () => {
      const indexPath =
        path === undefined ? undefined : this.toVaultPath(safePath(this.vaultPath, path));
      this.history.purge(indexPath);
      return { success: true, message: `Purged history: ${indexPath ?? 'all pages'}` };
    });
  }

  /**
   * Compares the index with the page files. With `apply`, rewrites the index:
   * frontmatter wins, other details are kept from the current entry, and entries
   * for pages that no longer exist are removed. Links to other places are kept.
   */
  async rebuildIndex(apply = false): Promise<RebuildResult> {
    return withVaultLock(this.vaultPath, async () => {
      const files = new Set(this.listWikiFiles());
      const managed = await this.indexManager.managed();
      const all = await this.indexManager.read();
      const names = this.linkResolver.namePages([
        ...[...files].map((path) => ({ path, title: this.readTitle(path) })),
        ...all.filter((e) => files.has(e.path)),
      ]);
      // The page of an entry, which may be written with a leading slash or with no path
      const locate = ({ title, path }: IndexEntry) => {
        if (isExternalUrl(path)) return path;
        if (path) return path.replace(/^\//, '');
        const link = { raw: title, target: title };
        return this.linkResolver.resolveLink(link, 'index.md', files, names) ?? '';
      };
      // The entry that a write manages wins over other lines about the same page
      const known = new Map<string, IndexEntry>();
      for (const entry of [...managed, ...all]) {
        const path = locate(entry);
        if (!known.has(path)) known.set(path, entry);
      }
      const describe = (path: string) =>
        this.describePage(path, readFileSync(join(this.vaultPath, path), 'utf-8'), known.get(path));

      const result: RebuildResult = {
        applied: apply,
        added: [],
        updated: [],
        removed: [],
        unchanged: 0,
      };
      const entries: IndexEntry[] = [];
      const listed = new Set<string>();
      for (const old of managed) {
        const path = locate(old);
        if (files.has(path)) {
          if (listed.has(path)) {
            result.updated.push(path); // a second entry for the same page is dropped
            continue;
          }
          const entry = describe(path);
          if (JSON.stringify(entry) !== JSON.stringify(old)) result.updated.push(path);
          else result.unchanged++;
          entries.push(entry);
          listed.add(path);
        } else if (
          path.endsWith('.md') &&
          !isExternalUrl(path) &&
          !existsSync(join(this.vaultPath, path))
        ) {
          result.removed.push(path);
        } else {
          entries.push(old);
          result.unchanged++;
        }
      }
      for (const path of files) {
        if (listed.has(path)) continue;
        entries.push(describe(path));
        result.added.push(path);
      }

      if (apply) await this.indexManager.rebuild(entries);
      return result;
    });
  }

  /** Builds an index entry for a page, falling back to what the old entry said. */
  private describePage(path: string, content: string, old?: IndexEntry): IndexEntry {
    const parsed = parsePage(content);
    const title = parsed.title?.trim() ? parsed.title : (old?.title ?? basename(path, '.md'));
    const type = String(parsed.data.type ?? '').trim();
    // Written the way the index reads it back, so that a second rebuild changes nothing
    return {
      title: singleLineTitle(title).trim(),
      path,
      pageType: cleanType(type || old?.pageType || 'other'),
      summary: old?.summary || this.extractSummary(parsed.body),
    };
  }

  private async indexEntry(path: string): Promise<IndexEntry | undefined> {
    // A damaged index must not stop a change; the version is then saved without an entry
    const entries = await this.indexManager.read().catch(() => []);
    return entries.find((e) => e.path === path);
  }

  /** Keeps a copy of a page, with its index entry, before it is changed or deleted. */
  private async saveVersion(path: string, absPath: string, operation: string): Promise<void> {
    await this.history.save({
      path,
      operation,
      content: readFileSync(absPath),
      entry: await this.indexEntry(path),
    });
  }

  /** Scans all wiki files to find other pages that link to the given page (backlinks). */
  private findBacklinks(path: string, entries: IndexEntry[]): string[] {
    const pages = this.listWikiFiles().map((file) => {
      const content = readFileSync(join(this.vaultPath, file), 'utf-8');
      return { path: posix.normalize(file), title: parsePage(content).title, content };
    });
    const files = new Set(pages.map((page) => page.path));
    const names = this.linkResolver.namePages([
      ...pages,
      ...entries.filter((e) => files.has(e.path)),
    ]);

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
    return listPages(this.wikiAbsDir)
      .filter((f) => isInsideWiki(this.wikiAbsDir, join(this.wikiAbsDir, f)))
      .map((f) => posix.join(this.schema.paths.wiki, f));
  }

  /** Throws unless an existing file is a page in the wiki folder, so sources and settings stay safe. */
  private assertWikiPage(absPath: string): void {
    const segments = relative(this.wikiAbsDir, absPath).split(sep);
    const isPage =
      absPath.endsWith('.md') &&
      !segments.some((s) => s.startsWith('.')) &&
      !isVaultFile(this.wikiAbsDir, absPath);
    if (
      !isPage ||
      !isInsideWiki(this.wikiAbsDir, dirname(absPath)) ||
      !isInsideWiki(this.wikiAbsDir, absPath)
    ) {
      throw new Error(`Only .md pages in the ${this.schema.paths.wiki} folder can be accessed`);
    }
  }

  /** Converts an absolute path to the form used in the index: vault-relative with forward slashes. */
  private toVaultPath(absPath: string): string {
    return relative(this.vaultPath, absPath).split(sep).join('/');
  }

  /**
   * The spelling a page has in the wiki: through its real folder and with the case
   * of its file name, so that the index and history know it by one path only.
   */
  private onDisk(absPath: string): string {
    const folder = realpathSync.native(dirname(absPath));
    const wanted = basename(absPath);
    const names = readdirSync(folder);
    const name = names.includes(wanted)
      ? wanted
      : (names.find((n) => normalizeName(n) === normalizeName(wanted)) ?? wanted);
    const root = realpathSync.native(this.wikiAbsDir);
    return join(this.wikiAbsDir, relative(root, folder), name);
  }

  /** Returns the path a page gets when only its title is known. */
  private defaultPath(title: string): string {
    return posix.join(this.schema.paths.wiki, `${this.linkResolver.slugify(title)}.md`);
  }

  /**
   * Validates a caller-supplied path for a new page and returns it normalized. A restored
   * page keeps its old name and may go through a linked folder that stays in the wiki.
   */
  private resolveNewPagePath(path: string, restoring = false): string {
    const absPath = safePath(this.vaultPath, path);
    const wikiDir = this.schema.paths.wiki;
    const segments = relative(this.wikiAbsDir, absPath).split(sep);

    if (segments[0] === '..') {
      throw new Error(`Path must be inside the wiki folder, e.g. ${wikiDir}/topics/page.md`);
    }
    if (!absPath.endsWith('.md')) {
      throw new Error('Path must end with .md');
    }
    if (segments.some((s) => s.startsWith('.') || (!restoring && INVALID_PATH_CHARS.test(s)))) {
      throw new Error('Path must not contain hidden names or any of < > : " | ? * \\');
    }

    if (isVaultFile(this.wikiAbsDir, absPath)) {
      throw new Error('index.md and log.md in the vault root are not pages');
    }

    // A symlinked folder could lead outside the wiki
    let parent = dirname(absPath);
    while (parent !== this.wikiAbsDir && !existsSync(parent)) parent = dirname(parent);
    if (existsSync(parent)) {
      const expected = join(realpathSync(this.wikiAbsDir), relative(this.wikiAbsDir, parent));
      const allowed = restoring
        ? isInsideWiki(this.wikiAbsDir, parent)
        : realpathSync(parent) === expected;
      if (!allowed) {
        throw new Error('Path must not go through a symlinked folder');
      }
    }

    return posix.join(wikiDir, ...segments);
  }

  /** Finds the page for a title, preferring the default location. */
  private async resolveTitle(title: string): Promise<string> {
    const defaultPath = this.defaultPath(title);
    const pageTitle = this.readTitle(defaultPath);

    if (isSameTitle(pageTitle, title)) return defaultPath;
    const match = await this.findByTitle(title);
    if (match) return match;

    // A file name or path, as links can use it
    const files = this.listWikiFiles();
    const names = this.linkResolver.namePages(files.map((path) => ({ path })));
    const named = names.get(normalizeName(title).replace(/\.md$/, ''));
    if (named) return named;

    // A bare filename is only a fallback if slugifying did not discard punctuation.
    if (
      pageTitle === undefined &&
      isSameTitle(title.trim().replace(/[\s-]+/g, '-'), this.linkResolver.slugify(title))
    ) {
      return defaultPath;
    }
    throw new Error(`Page not found: ${title}`);
  }

  /** Finds an existing page by its frontmatter title, then by its title in the index. */
  private async findByTitle(title: string, exclude?: string): Promise<string | undefined> {
    const files = this.listWikiFiles();
    // A symlink and its target refer to the same page during an update.
    const otherPage = (file: string) =>
      !exclude || realpathSync(join(this.vaultPath, file)) !== realpathSync(exclude);
    const match = files.find((file) => isSameTitle(this.readTitle(file), title) && otherPage(file));
    if (match) return match;

    const entries = await this.indexManager.read();
    return entries.find(
      (e) => isSameTitle(e.title, title) && files.includes(e.path) && otherPage(e.path),
    )?.path;
  }

  /** Reads a page's frontmatter title, or undefined if it is missing or unreadable. */
  private readTitle(path: string): string | undefined {
    try {
      const absPath = join(this.vaultPath, path);
      this.assertWikiPage(absPath);
      return parsePage(readFileSync(absPath, 'utf-8')).title;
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
