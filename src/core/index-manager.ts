// src/core/index-manager.ts
import { constants, copyFileSync, readFileSync, existsSync } from 'node:fs';
import { join, posix } from 'node:path';
import { atomicWrite } from '../utils/atomic-write.js';
import { withVaultLock } from '../utils/vault-lock.js';
import type { IndexEntry } from '../config/types.js';
import {
  isExternalUrl,
  parsePagePath,
  singleLineTitle,
  type LinkResolver,
} from './link-resolver.js';

/** Markdown header written at the top of the generated index file. */
const INDEX_HEADER = '# Wiki Index\n';

/** Maps internal page type identifiers to human-readable section headings in the index file. */
const CATEGORY_MAP: Record<string, string> = {
  source: 'Sources',
  concept: 'Concepts',
  entity: 'Entities',
  comparison: 'Comparisons',
};

/** Returns the index heading for a page type. Custom types get their own heading. */
function headingFor(pageType: string): string {
  if (Object.hasOwn(CATEGORY_MAP, pageType)) return CATEGORY_MAP[pageType];
  return pageType.charAt(0).toUpperCase() + pageType.slice(1);
}

/** Makes a page type safe to store in a heading and an HTML comment. */
function cleanType(pageType: string): string {
  return pageType.replace(/[<>\s]+/g, ' ').trim() || 'other';
}

/** Internal representation of the full index, used for serialization round-trips. */
interface StoredIndex {
  entries: IndexEntry[];
}

/**
 * Manages the wiki's central index file (`index.md`).
 *
 * The index is a Markdown file that lists every wiki page grouped by category.
 * It is both human-readable and machine-parseable — each list item embeds an
 * HTML comment with the page's relative path so the index can be round-tripped.
 */
export class IndexManager {
  private indexPath: string;

  constructor(
    private vaultPath: string,
    private linkResolver: LinkResolver,
  ) {
    this.indexPath = join(vaultPath, 'index.md');
  }

  /** Appends a new entry to the index and persists the file. */
  async addEntry(entry: IndexEntry): Promise<void> {
    return withVaultLock(this.vaultPath, async () => {
      const stored = this.load();
      stored.entries.push(entry);
      return this.save(stored);
    });
  }

  /** Replaces the fields given for the entry with this path, or adds it if it is missing. */
  async updateEntry(
    path: string,
    changes: Partial<IndexEntry>,
    defaults: Omit<IndexEntry, 'path'>,
  ): Promise<void> {
    return withVaultLock(this.vaultPath, async () => {
      const stored = this.load();
      const position = stored.entries.findIndex((e) => e.path === path);
      if (position === -1) {
        stored.entries.push({ ...defaults, ...changes, path });
      } else {
        stored.entries[position] = { ...stored.entries[position], ...changes };
      }
      return this.save(stored);
    });
  }

  /** Removes the entry whose path matches and persists the updated index. */
  async removeEntry(path: string): Promise<void> {
    return withVaultLock(this.vaultPath, async () => {
      const stored = this.load();
      stored.entries = stored.entries.filter((e) => e.path !== path);
      return this.save(stored);
    });
  }

  /** Returns all index entries by parsing the current index file from disk. */
  async read(): Promise<IndexEntry[]> {
    return this.load().entries;
  }

  /** Replaces the entire index with the given entries (used during full rebuilds). */
  async rebuild(entries: IndexEntry[]): Promise<void> {
    return withVaultLock(this.vaultPath, async () => {
      return this.save({ entries });
    });
  }

  /**
   * Parses `index.md` back into structured entries.
   * Returns an empty index when the file does not exist yet.
   */
  private load(): StoredIndex {
    if (!existsSync(this.indexPath)) {
      return { entries: [] };
    }

    const content = readFileSync(this.indexPath, 'utf-8');
    const entries: IndexEntry[] = [];

    // Format: - <link> — <summary> <!-- path: <path> --> <!-- type: <type> -->
    // The type comment is only written for custom page types.
    const entryRegex =
      /^[-*+] (?:\[\[((?:\[[^\]]*\]|[^[\]|])+)(?:\|[^\]]+)?\]\]|\[((?:\\.|\[[^\]]*\]|[^[\]\\])+)\]\(((?:[^()]|\((?:[^()]|\([^()]*\))*\)|\()+)\))/;
    // Used for lines that were written by hand
    const linkRegex =
      /\[\[([^\]|]+)(?:\|[^\]]+)?\]\]|\[([^\]]+)\]\(((?:[^()]|\((?:[^()]|\([^()]*\))*\)|\()+)\)/;
    const typeRegex = /\s*<!--\s*type:\s*([^>]+?)\s*-->\s*$/;
    const pathRegex = /\s*<!--\s*path:\s*([^>]+?)\s*-->\s*$/;

    let currentType = '';
    // Invert CATEGORY_MAP so we can go from heading text back to page type
    const categoryToType: Record<string, string> = Object.create(null);
    for (const [type, category] of Object.entries(CATEGORY_MAP)) {
      categoryToType[category] = type;
    }

    for (const line of content.split('\n')) {
      if (line.startsWith('## ')) {
        const category = line.slice(3).trim();
        currentType = categoryToType[category] ?? 'other';
        continue;
      }

      if (!/^[-*+] /.test(line)) continue;

      const link = line.match(entryRegex) ?? line.match(linkRegex);
      if (!link) continue;

      // Read from the end, so that dashes and comments inside a summary are kept
      let rest = line.slice(link.index! + link[0].length);
      const type = rest.match(typeRegex)?.[1];
      rest = rest.replace(typeRegex, '');
      const path = rest.match(pathRegex)?.[1].trim();
      rest = rest.replace(pathRegex, '');

      const [, wikiTitle, mdTitle, mdPath] = link;
      // Path comments are literal vault paths. Only Markdown destinations are URLs.
      const pagePath = path ?? (mdPath && parsePagePath(mdPath));
      entries.push({
        title: wikiTitle ?? mdTitle.replace(/\\([[\]\\])/g, '$1'),
        // Normalizing would turn `https://` into `https:/`
        path:
          pagePath && !isExternalUrl(pagePath)
            ? posix.normalize(pagePath)
            : (pagePath ?? mdPath ?? ''),
        pageType: type ?? currentType,
        summary: rest.split(' — ').slice(1).join(' — ').trim(),
      });
    }

    return { entries };
  }

  /** Serializes entries to Markdown grouped by category and writes the index file. */
  private save(stored: StoredIndex): Promise<void> {
    const grouped: Record<string, IndexEntry[]> = Object.create(null);

    for (const entry of stored.entries) {
      const category = headingFor(cleanType(entry.pageType));
      if (!grouped[category]) {
        grouped[category] = [];
      }
      grouped[category].push(entry);
    }

    let content = INDEX_HEADER;

    // Deterministic ordering ensures the index file stays stable across rebuilds
    const known = Object.values(CATEGORY_MAP);
    const custom = Object.keys(grouped).filter((c) => !known.includes(c) && c !== 'Other');
    const orderedCategories = [...known, ...custom.sort(), 'Other'];

    for (const category of orderedCategories) {
      const entries = grouped[category];
      if (!entries || entries.length === 0) continue;

      content += `\n## ${category}\n\n`;
      for (const entry of entries) {
        // An entry is one line, so a title must not contain line breaks
        const title = singleLineTitle(entry.title);
        // A web link stays a Markdown link, because a wikilink would lose its address
        const link = isExternalUrl(entry.path)
          ? `[${title.replace(/[[\]\\]/g, '\\$&')}](${entry.path})`
          : this.linkResolver.createLink(title, undefined, entry.path);
        const type = cleanType(entry.pageType);
        const typeComment =
          Object.hasOwn(CATEGORY_MAP, type) || type === 'other' ? '' : ` <!-- type: ${type} -->`;
        content += `- ${link} — ${entry.summary} <!-- path: ${entry.path} -->${typeComment}\n`;
      }
    }

    const backup = `${this.indexPath}.bak`;
    if (existsSync(this.indexPath) && !existsSync(backup)) {
      try {
        copyFileSync(this.indexPath, backup, constants.COPYFILE_EXCL);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
    }
    return atomicWrite(this.indexPath, content);
  }
}
