import { z } from 'zod';
import type { PageSummary, SearchOptions } from '../config/types.js';
import type { WikiManager } from '../core/wiki-manager.js';

/** Which part of a long list to return. */
export interface PagingInput {
  limit?: number;
  offset?: number;
}

/** Input fields for paging, shared by the tools that return long lists. */
export const pagingSchema = {
  limit: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe('Maximum pages to return (default: 100, capped at 500)'),
  offset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe('Number of pages to skip (default: 0). Add the number of pages already returned'),
};

/** Returns the requested part of a list. */
export function paginate<T>(items: T[], { limit = 100, offset = 0 }: PagingInput): T[] {
  return items.slice(offset, offset + Math.min(500, limit));
}

/** Optional filters and paging for listing pages. */
type ListInput = Pick<SearchOptions, 'tags' | 'type'> & PagingInput;

/** One part of the matching pages, with the number of all matches. */
interface ListOutput {
  total: number;
  pages: PageSummary[];
}

/** Lists wiki pages ordered by path, optionally only those with the given tags and type. */
export async function handleList(input: ListInput, wikiManager: WikiManager): Promise<ListOutput> {
  const pages = await wikiManager.listPages(input);
  return { total: pages.length, pages: paginate(pages, input) };
}
