import type { WikiManager } from '../core/wiki-manager.js';
import { paginate, type PagingInput } from './list.js';

/** The page to find links to, and paging. */
interface BacklinksInput extends PagingInput {
  path: string;
}

/** One part of the linking pages, with the number of all of them. */
interface BacklinksOutput {
  total: number;
  backlinks: string[];
}

/** Lists the paths of the pages that link to a page. */
export async function handleBacklinks(
  input: BacklinksInput,
  wikiManager: WikiManager,
): Promise<BacklinksOutput> {
  const backlinks = await wikiManager.backlinks(input.path);
  return { total: backlinks.length, backlinks: paginate(backlinks, input) };
}
