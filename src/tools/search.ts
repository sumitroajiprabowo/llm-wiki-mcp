import { join, posix } from 'node:path';
import { z } from 'zod';
import type { SearchProvider } from '../search/search-provider.js';
import type { SearchResult } from '../config/types.js';

export const maxResultsSchema = z.number().int().min(1);
export const filterSchema = z.string().trim().min(1);

/** Parameters for a wiki search query. */
interface SearchInput {
  query: string;
  max_results?: number;
  tags?: string[];
  type?: string;
}

/** Wrapper around raw search results for consistent tool output shape. */
interface SearchOutput {
  results: SearchResult[];
}

/**
 * Runs a keyword search across all wiki pages.
 * Result paths are relative to the vault root, as the other tools expect.
 */
export async function handleSearch(
  input: SearchInput,
  searchProvider: SearchProvider,
  vaultPath: string,
  wikiPath: string,
): Promise<SearchOutput> {
  const maxResults = Math.min(100, maxResultsSchema.parse(input.max_results ?? 10));

  const results = await searchProvider.search(input.query, {
    maxResults,
    wikiDir: join(vaultPath, wikiPath),
    tags: input.tags,
    type: input.type,
  });

  return { results: results.map((r) => ({ ...r, path: posix.join(wikiPath, r.path) })) };
}
