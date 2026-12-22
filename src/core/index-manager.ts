// src/core/index-manager.ts
import { constants, copyFileSync, readFileSync, existsSync } from 'node:fs';
import { isUtf8 } from 'node:buffer';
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
const INDEX_HEADER = '# Wiki Index';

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
export function cleanType(pageType: string): string {
  return pageType.replace(/[<>\s]+/g, ' ').trim() || 'other';
}

/** The tool only writes between these two lines. The rest of the file belongs to the user. */
const BLOCK_START = '<!-- llm-wiki:index:start -->';
const BLOCK_END = '<!-- llm-wiki:index:end -->';

/** A list item read from the index, and whether it has the exact shape that `save` writes. */
interface ParsedLine {
  line: number;
  entry: IndexEntry;
  generated: boolean;
  /** The link starts the item, so the line is about that page and does not only mention it. */
  leads: boolean;
}

/** Line numbers inside closed code fences. An unclosed fence hides nothing. */
function fencedLines(lines: string[]): Set<number> {
  const fenced = new Set<number>();
  let open: { fence: string; line: number } | undefined;
  lines.forEach((line, i) => {
    // A backtick after the opening backticks makes the line inline code, not a fence
    const match = line.match(/^ {0,3}(`{3,}(?!.*`)|~{3,})(.*?)\r?$/);
    if (!match) return;
    if (!open) {
      open = { fence: match[1], line: i };
    } else if (match[1].startsWith(open.fence) && !match[2].trim()) {
      for (let n = open.line; n <= i; n++) fenced.add(n);
      open = undefined;
    }
  });
  return fenced;
}

/** Finds the generated block. Throws if the markers cannot be trusted. */
function findBlock(lines: string[]): { start: number; end: number } | undefined {
  const fenced = fencedLines(lines);
  const positions = (marker: string) =>
    lines.flatMap((line, i) => (line.trim() === marker && !fenced.has(i) ? [i] : []));
  const starts = positions(BLOCK_START);
  const ends = positions(BLOCK_END);
  const hidden = lines.some((line) => [BLOCK_START, BLOCK_END].includes(line.trim()));
  if (!starts.length && !ends.length && !hidden) return undefined;
  if (starts.length !== 1 || ends.length !== 1 || starts[0] > ends[0]) {
    throw new Error(
      `index.md has damaged or duplicate markers. Keep one "${BLOCK_START}" line ` +
        `followed by one "${BLOCK_END}" line`,
    );
  }
  return { start: starts[0], end: ends[0] };
}

const isBlank = (line: string) => line.trim() === '';

function trimBlank(lines: string[]): string[] {
  const first = lines.findIndex((line) => !isBlank(line));
  if (first === -1) return [];
  let last = lines.length - 1;
  while (isBlank(lines[last])) last--;
  return lines.slice(first, last + 1);
}

/**
 * Splits an index without markers into the text before and after the new block.
 * Generated lines move into the block, along with headings that held nothing else.
 */
function splitUnmarked(lines: string[], generated: Set<number>): [string[], string[]] {
  const fenced = fencedLines(lines);
  const sections: number[][] = [[]];
  lines.forEach((line, i) => {
    if (line.startsWith('## ') && !fenced.has(i)) sections.push([]);
    sections[sections.length - 1].push(i);
  });

  const before: string[] = [];
  const after: string[] = [];
  let target = before;
  sections.forEach((section, number) => {
    const kept = section.filter((i) => !generated.has(i)).map((i) => lines[i]);
    if (kept.length === section.length) {
      target.push(...kept);
      return;
    }
    const heading = number > 0 ? 1 : 0;
    if (number === 0 || !kept.slice(heading).every(isBlank)) {
      // Removed lines must not leave a double blank line behind
      const rest: string[] = [];
      let removed = false;
      for (const i of section) {
        if (generated.has(i)) {
          removed = true;
          continue;
        }
        const blank = isBlank(lines[i]);
        if (removed && blank && rest.length && isBlank(rest[rest.length - 1])) continue;
        removed &&= blank;
        rest.push(lines[i]);
      }
      // Text above the first heading stays above the block
      (number === 0 ? before : after).push(...rest);
    }
    target = after;
  });
  return [trimBlank(before), trimBlank(after)];
}

/** Internal representation of the full index, used for serialization round-trips. */
interface StoredIndex {
  entries: IndexEntry[];
  before: string[];
  after: string[];
  marked: boolean;
  bom: string;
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

  /** Adds an entry and persists the file. An entry with the same path is replaced. */
  async addEntry(entry: IndexEntry): Promise<void> {
    return withVaultLock(this.vaultPath, async () => {
      const stored = this.load();
      const position = stored.entries.findIndex((e) => e.path === entry.path);
      stored.entries = stored.entries.filter((e) => e.path !== entry.path);
      stored.entries.splice(position === -1 ? stored.entries.length : position, 0, entry);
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
        stored.entries = stored.entries.filter((e, i) => e.path !== path || i === position);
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
    const { lines } = this.readLines();
    const block = findBlock(lines);
    const list = block ? lines.slice(block.start + 1, block.end) : lines;
    // Without markers, the user's own list items are mixed with the entries
    return this.parse(list)
      .filter(({ leads, entry }) => block || leads || this.pageExists(entry.path))
      .map((parsed) => parsed.entry);
  }

  private pageExists(path: string): boolean {
    return path !== '' && existsSync(join(this.vaultPath, path));
  }

  /** Returns the entries that a write replaces: those in the block, or generated lines. */
  async managed(): Promise<IndexEntry[]> {
    return this.load().entries;
  }

  /** Replaces the entire index with the given entries (used during full rebuilds). */
  async rebuild(entries: IndexEntry[]): Promise<void> {
    return withVaultLock(this.vaultPath, async () => {
      const stored = this.load();
      // A rebuild replaces many lines at once, so keep a copy even if markers exist
      if (stored.marked) this.backUp();
      return this.save({ ...stored, entries });
    });
  }

  /** Reads the file without its byte order mark, which `save` puts back. */
  private readLines(forWrite = false): { lines: string[]; bom: string } {
    if (!existsSync(this.indexPath)) return { lines: [], bom: '' };
    const bytes = readFileSync(this.indexPath);
    // Writing decoded text back would replace the unreadable bytes for good
    if (forWrite && !isUtf8(bytes)) {
      throw new Error('index.md is not valid UTF-8. Convert it to UTF-8 first');
    }
    const text = bytes.toString('utf-8');
    const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
    return { lines: text.slice(bom.length).split('\n'), bom };
  }

  /**
   * Loads the entries that a write may change, and the text to keep around them.
   * In a file without markers, only lines in the generated shape become entries.
   */
  private load(): StoredIndex {
    const { lines, bom } = this.readLines(true);
    const block = findBlock(lines);
    if (block) {
      return {
        entries: this.parse(lines.slice(block.start + 1, block.end)).map((p) => p.entry),
        before: lines.slice(0, block.start),
        after: lines.slice(block.end + 1),
        marked: true,
        bom,
      };
    }
    const moved = this.parse(lines).filter((p) => p.generated);
    const [before, after] = splitUnmarked(lines, new Set(moved.map((p) => p.line)));
    return { entries: moved.map((p) => p.entry), before, after, marked: false, bom };
  }

  /** Parses list lines back into structured entries. */
  private parse(lines: string[]): ParsedLine[] {
    const entries: ParsedLine[] = [];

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

    const fenced = fencedLines(lines);
    for (const [number, raw] of lines.entries()) {
      if (fenced.has(number)) continue;
      const line = raw.replace(/\r$/, '');
      if (line.startsWith('## ')) {
        const category = line.slice(3).trim();
        currentType = categoryToType[category] ?? 'other';
        continue;
      }

      if (!/^[-*+] /.test(line)) continue;

      const listed = line.match(entryRegex);
      const link = listed ?? line.match(linkRegex);
      if (!link) continue;

      // Read from the end, so that dashes and comments inside a summary are kept
      let rest = line.slice(link.index! + link[0].length);
      const type = rest.match(typeRegex)?.[1];
      rest = rest.replace(typeRegex, '');
      const path = rest.match(pathRegex)?.[1].trim();
      rest = rest.replace(pathRegex, '');
      // The link must follow "- " directly, with nothing between it and the summary dash
      // An empty summary leaves nothing after the dash
      const generated =
        path !== undefined && line.startsWith('- ') && link.index! <= 2 && /^ —( |$)/.test(rest);

      const [, wikiTitle, mdTitle, mdPath] = link;
      // Path comments are literal vault paths. Only Markdown destinations are URLs.
      const pagePath = path ?? (mdPath && parsePagePath(mdPath));
      const entry = {
        title: wikiTitle ?? mdTitle.replace(/\\([[\]\\])/g, '$1'),
        // Normalizing would turn `https://` into `https:/`
        path:
          pagePath && !isExternalUrl(pagePath)
            ? posix.normalize(pagePath)
            : (pagePath ?? mdPath ?? ''),
        pageType: type ?? currentType,
        summary: rest.split(' — ').slice(1).join(' — ').trim(),
      };
      const leads = listed !== null || /^[-*+] [*_~\s]*$/.test(line.slice(0, link.index));
      entries.push({ line: number, entry, generated, leads });
    }

    return entries;
  }

  /** Serializes entries grouped by category into the block and writes the index file. */
  private save(stored: StoredIndex): Promise<void> {
    const grouped: Record<string, IndexEntry[]> = Object.create(null);

    for (const entry of stored.entries) {
      const category = headingFor(cleanType(entry.pageType));
      if (!grouped[category]) {
        grouped[category] = [];
      }
      grouped[category].push(entry);
    }

    const body: string[] = [];

    // Deterministic ordering ensures the index file stays stable across rebuilds
    const known = Object.values(CATEGORY_MAP);
    const custom = Object.keys(grouped).filter((c) => !known.includes(c) && c !== 'Other');
    const orderedCategories = [...known, ...custom.sort(), 'Other'];

    for (const category of orderedCategories) {
      const entries = grouped[category];
      if (!entries || entries.length === 0) continue;

      body.push('', `## ${category}`, '');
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
        body.push(
          `- ${link} — ${singleLineTitle(entry.summary)} <!-- path: ${entry.path} -->${typeComment}`,
        );
      }
    }

    if (body.length) body.push('');

    const { before, after, marked, bom } = stored;
    const cr = [...before, ...after].some((line) => line.endsWith('\r')) ? '\r' : '';
    const block = [BLOCK_START, ...body, BLOCK_END].map((line) => line + cr);
    let lines: string[];
    if (marked) {
      lines = [...before, ...block, ...after];
      // A file that ended at the end marker must not gain a lone carriage return
      if (!after.length) lines[lines.length - 1] = BLOCK_END;
    } else {
      this.backUp();
      const top = before.length ? before : [INDEX_HEADER + cr];
      lines = [...top, cr, ...block, ...(after.length ? [cr, ...after] : []), ''];
    }
    return atomicWrite(this.indexPath, bom + lines.join('\n'));
  }

  /** Keeps a copy of an index that has no markers yet, without overwriting an older copy. */
  private backUp(): void {
    if (!existsSync(this.indexPath)) return;
    const backup = `${this.indexPath}.bak`;
    try {
      copyFileSync(this.indexPath, backup, constants.COPYFILE_EXCL);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      copyFileSync(this.indexPath, `${backup}.${Date.now()}`, constants.COPYFILE_EXCL);
    }
  }
}
