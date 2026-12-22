import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
} from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import { atomicWrite } from '../utils/atomic-write.js';
import type { IndexEntry, PageVersion } from '../config/types.js';

const KEEP = 20;

/** A page as it was before a change. */
export interface SavedVersion {
  version: number;
  time: string;
  /** The operation that replaced this content. */
  operation: string;
  path: string;
  content: Buffer;
  entry?: IndexEntry;
}

/**
 * Keeps the last versions of each page in `.llm-wiki/history`, one folder per page.
 * Callers hold the vault lock while writing.
 */
export class HistoryManager {
  constructor(private vaultPath: string) {}

  /**
   * Saves the content that is about to be replaced. Nothing is added when the newest
   * version already holds it, so a write that keeps failing does not fill the history.
   */
  async save(version: Omit<SavedVersion, 'version' | 'time'>): Promise<void> {
    const dir = this.folder(version.path);
    mkdirSync(dir, { recursive: true });
    const last = this.numbers(dir).at(-1) ?? 0;
    if (this.holds(version, last)) return;
    await atomicWrite(
      join(dir, `${last + 1}.json`),
      JSON.stringify({
        ...version,
        version: last + 1,
        time: new Date().toISOString(),
        content: version.content.toString('base64'),
      }),
      { exclusive: true },
    );
  }

  /** Drops the oldest versions. Call it only after the page change has succeeded. */
  prune(path: string): void {
    try {
      const dir = this.folder(path);
      for (const old of this.numbers(dir).slice(0, -KEEP)) unlinkSync(join(dir, `${old}.json`));
    } catch {
      // The page is already changed, and the next change prunes again
    }
  }

  /** Returns one saved version, or undefined if it does not exist. */
  get(path: string, version: number): SavedVersion | undefined {
    const file = this.checked(join(this.folder(path), `${version}.json`));
    if (!existsSync(file)) return undefined;
    const saved = JSON.parse(readFileSync(file, 'utf-8'));
    return { ...saved, content: Buffer.from(saved.content, 'base64') };
  }

  /** Lists the saved versions of a page, newest first. */
  list(path: string): PageVersion[] {
    return this.numbers(this.folder(path))
      .reverse()
      .flatMap((number) => {
        try {
          const { version, time, operation, content, entry } = this.get(path, number)!;
          return {
            version,
            time,
            operation,
            title: entry?.title,
            bytes: content.length,
            hash: createHash('sha256').update(content).digest('hex'),
          };
        } catch {
          return []; // one damaged record must not hide the others
        }
      });
  }

  /** Deletes the saved versions of one page, or of every page. */
  purge(path?: string): void {
    rmSync(path === undefined ? this.root() : this.folder(path), {
      recursive: true,
      force: true,
    });
  }

  private holds(version: Omit<SavedVersion, 'version' | 'time'>, number: number): boolean {
    try {
      const saved = this.get(version.path, number);
      return (
        saved !== undefined &&
        saved.content.equals(version.content) &&
        JSON.stringify(saved.entry) === JSON.stringify(version.entry)
      );
    } catch {
      return false; // a damaged record is not a copy of anything
    }
  }

  private root(): string {
    return this.checked(join(this.checked(join(this.vaultPath, '.llm-wiki')), 'history'));
  }

  private folder(path: string): string {
    const name = createHash('sha256').update(this.key(path)).digest('hex').slice(0, 32);
    return this.checked(join(this.root(), name));
  }

  /** One name per file, however a path reaches it: through linked folders, or in another case. */
  private key(path: string): string {
    const absPath = join(this.vaultPath, path);
    let folder = dirname(absPath);
    while (!existsSync(folder) && folder !== dirname(folder)) folder = dirname(folder);
    const real = join(realpathSync(folder), relative(folder, dirname(absPath)), basename(absPath));
    const key = relative(realpathSync(this.vaultPath), real).split(sep).join('/');
    const ignoresCase = existsSync(join(this.vaultPath, '.LLM-WIKI'));
    return ignoresCase ? key.normalize('NFC').toLowerCase() : key;
  }

  /** A link here could send page content, or a purge, outside the vault. */
  private checked(path: string): string {
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error(`Refusing symlink: ${path}`);
    }
    return path;
  }

  private numbers(dir: string): number[] {
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((f) => /^\d+\.json$/.test(f))
      .map((f) => parseInt(f, 10))
      .sort((a, b) => a - b);
  }
}
