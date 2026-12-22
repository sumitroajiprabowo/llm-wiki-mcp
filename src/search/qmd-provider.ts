import { execFile } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import type { SearchResult, SearchOptions } from '../config/types.js';
import type { SearchProvider } from './search-provider.js';
import { SimpleProvider } from './simple-provider.js';
import { parsePage } from '../utils/parse-page.js';
import { isVaultFile } from '../utils/list-pages.js';

const execFileAsync = promisify(execFile);

/** Runs qmd in the given folder and returns its output. Never uses a shell. */
async function runQmd(args: string[], cwd?: string): Promise<string> {
  const options = { cwd, timeout: 30_000, maxBuffer: 10 * 1024 * 1024 };
  return (await execFileAsync('qmd', args, options)).stdout;
}

/**
 * Search provider backed by the `qmd` CLI, which ranks results with a full-text index.
 * The user adds the wiki folder to qmd with `qmd collection add`. Until then, or when
 * qmd finds nothing in this wiki, simple search is used instead.
 */
export class QmdProvider implements SearchProvider {
  name = 'qmd';
  private fallback = new SimpleProvider();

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

  async search(query: string, options: SearchOptions): Promise<SearchResult[]> {
    const results = await this.searchQmd(query, options).catch(() => []);
    return results.length > 0 ? results : this.fallback.search(query, options);
  }

  private async searchQmd(query: string, options: SearchOptions): Promise<SearchResult[]> {
    const { maxResults, wikiDir } = options;
    // qmd searches all collections, so ask for extra results and keep those from this wiki
    const limit = String(Math.max(maxResults * 5, 50));
    const args = ['search', '--full-path', '--json', '-n', limit, '--', query];
    const items = JSON.parse(await this.run(args, wikiDir)) as Record<string, unknown>[];
    const root = realpathSync(wikiDir);

    return items
      .flatMap((item) => {
        try {
          // Throws for pages that were deleted after qmd indexed them
          const file = realpathSync(resolve(root, String(item.file)));
          const path = relative(root, file);
          if (path.startsWith('..') || isAbsolute(path) || isVaultFile(root, file)) return [];

          return {
            path: path.split(sep).join('/'),
            title: parsePage(readFileSync(file, 'utf-8')).title ?? String(item.title ?? path),
            // Drop the line position that qmd puts before the text
            snippet: String(item.snippet ?? '').replace(/^@@.*@@.*\n+/, ''),
            score: Number(item.score ?? 0),
          };
        } catch {
          return [];
        }
      })
      .slice(0, maxResults);
  }
}
