import { execFile } from 'node:child_process';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep, join } from 'node:path';
import { promisify } from 'node:util';
import type { SearchResult, SearchOptions } from '../config/types.js';
import type { SearchProvider } from './search-provider.js';
import { matchesFilters } from './filters.js';
import { SimpleProvider } from './simple-provider.js';
import { parsePage } from '../utils/parse-page.js';
import { isVaultFile } from '../utils/list-pages.js';

const execFileAsync = promisify(execFile);

/** Runs qmd in the given folder and returns its output. Never uses a shell. */
async function runQmd(args: string[], cwd?: string): Promise<string> {
  const options = { cwd, timeout: 30_000, maxBuffer: 100 * 1024 * 1024 };
  return (await execFileAsync('qmd', args, options)).stdout;
}

/**
 * Search provider backed by the `qmd` CLI, which ranks results with a full-text index.
 * The user adds the wiki folder to qmd with `qmd collection add`. Simple search
 * results are merged in, so pages that qmd has not indexed yet are found too.
 */
export class QmdProvider implements SearchProvider {
  name = 'qmd';
  private simple = new SimpleProvider();

  constructor(private run = runQmd) {}

  /** Checks whether qmd can be started. */
  async available(): Promise<boolean> {
    try {
      await this.run(['--version']);
      return true;
    } catch {
      return false;
    }
  }

  /** No-op: `qmd update` covers all of the user's collections, so the user runs it. */
  async index(): Promise<void> {
    // no-op
  }

  /**
   * Orders pages by their best rank in either list, with qmd first when equal.
   * The two providers score differently, so the score becomes 1 / rank.
   */
  async search(query: string, options: SearchOptions): Promise<SearchResult[]> {
    const lists = [
      await this.searchQmd(query, options).catch(() => []),
      await this.simple.search(query, options),
    ];
    const ranked = lists
      .flatMap((list) => list.map((result, i) => ({ ...result, score: 1 / (i + 1) })))
      .sort((a, b) => b.score - a.score);
    // The same file can be spelled differently, for example after a case-only rename
    const seen = new Set<string>();
    return ranked
      .filter(({ path }) => {
        const { dev, ino } = statSync(join(options.wikiDir, path), { bigint: true });
        const id = `${dev}:${ino}`;
        return !seen.has(id) && seen.add(id);
      })
      .slice(0, options.maxResults);
  }

  private async searchQmd(query: string, options: SearchOptions): Promise<SearchResult[]> {
    const { maxResults, wikiDir, tags, type } = options;
    // qmd searches all collections, so ask for extra results and keep those from this wiki.
    // It does not know the filters, so then ask for all results (the limit that `--all` sets)
    const filtered = Boolean(tags?.length) || type !== undefined;
    const limit = String(filtered ? 100_000 : Math.max(maxResults * 5, 50));
    const args = ['search', '--full-path', '--json', '-n', limit, '--', query];
    const items = JSON.parse(await this.run(args, wikiDir)) as Record<string, unknown>[];
    const root = realpathSync.native(wikiDir);

    return items.flatMap((item) => {
      try {
        // Throws for pages that were deleted after qmd indexed them
        const file = realpathSync.native(resolve(root, String(item.file)));
        const path = relative(root, file);
        if (path.startsWith('..') || isAbsolute(path) || isVaultFile(root, file)) return [];

        const page = parsePage(readFileSync(file, 'utf-8'));
        if (!matchesFilters(page.data, options)) return [];

        return {
          path: path.split(sep).join('/'),
          title: page.title ?? String(item.title ?? path),
          // Drop the line position that qmd puts before the text
          snippet: String(item.snippet ?? '').replace(/^@@.*@@.*\n+/, ''),
          score: Number(item.score ?? 0),
        };
      } catch {
        return [];
      }
    });
  }
}
