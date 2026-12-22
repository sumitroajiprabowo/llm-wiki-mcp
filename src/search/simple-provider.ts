import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { SearchResult, SearchOptions } from '../config/types.js';
import type { SearchProvider } from './search-provider.js';
import { listPages } from '../utils/list-pages.js';
import { parsePage } from '../utils/parse-page.js';

/** Joins frontmatter tags into lowercase text. Tags may be a list or a string; other values are skipped. */
function tagText(tags: unknown): string {
  return [tags]
    .flat()
    .filter((tag) => typeof tag === 'string' || typeof tag === 'number')
    .join(' ')
    .toLowerCase();
}

/**
 * Zero-dependency fallback search provider.
 * Performs brute-force substring matching over every Markdown file in the wiki.
 * Always available -- used when no indexed provider (e.g., qmd) is installed.
 */
export class SimpleProvider implements SearchProvider {
  name = 'simple';

  /** Always returns true -- no external dependencies required. */
  async available(): Promise<boolean> {
    return true;
  }

  /** No-op: simple provider scans files on each search, so no index is needed. */
  async index(): Promise<void> {
    // no-op
  }

  /**
   * Scores each Markdown file against whitespace-tokenized query terms.
   * A title match scores 3 and a tag match 2 per term; all body occurrences
   * together score below 1. Equal scores are ordered by path.
   */
  async search(query: string, options: SearchOptions): Promise<SearchResult[]> {
    const { maxResults, wikiDir } = options;
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);

    if (terms.length === 0) return [];

    const files = listPages(wikiDir);
    const scored: SearchResult[] = [];

    for (const file of files) {
      const absPath = join(wikiDir, file);
      const raw = readFileSync(absPath, 'utf-8');
      const parsed = parsePage(raw);
      const title = parsed.title ?? basename(file, '.md');
      const body = parsed.body.toLowerCase();
      const titleLower = title.toLowerCase();
      const tags = tagText(parsed.data.tags);

      let score = 0;
      const bodyScores: number[] = [];
      let matchedSnippet = '';

      for (const term of terms) {
        // Title matches are worth 3 points to prioritize exact-topic pages
        if (titleLower.includes(term)) {
          score += 3;
        }

        if (tags.includes(term)) {
          score += 2;
        }

        const bodyMatches = body.split(term).length - 1;
        bodyScores.push(bodyMatches / (bodyMatches + 1));

        // Capture a context window around the first body match for the snippet
        if (!matchedSnippet && bodyMatches > 0) {
          const idx = body.indexOf(term);
          const start = Math.max(0, idx - 50);
          const end = Math.min(body.length, idx + term.length + 100);
          // Slice from the original (non-lowered) content to preserve casing
          matchedSnippet = parsed.body.slice(start, end).trim();
        }
      }

      // The whole body adds less than 1, so it never outranks a title or tag match.
      // Adding in a fixed order gives permuted term counts exactly the same score.
      const bodyScore = bodyScores.sort((a, b) => a - b).reduce((sum, value) => sum + value, 0);
      score += bodyScore / terms.length;

      if (score > 0) {
        scored.push({
          path: file,
          title,
          snippet: matchedSnippet,
          score,
        });
      }
    }

    scored.sort((a, b) => b.score - a.score || (a.path < b.path ? -1 : 1));
    return scored.slice(0, maxResults);
  }
}
