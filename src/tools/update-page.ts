import type { WriteResult } from '../config/types.js';
import type { WikiManager } from '../core/wiki-manager.js';

/** Parameters for updating an existing wiki page. */
interface UpdatePageInput {
  path: string;
  content: string;
  expected_hash?: string;
}

/** Overwrites a wiki page's content (including frontmatter) at the given path. */
export async function handleUpdatePage(
  input: UpdatePageInput,
  wikiManager: WikiManager,
): Promise<WriteResult> {
  return wikiManager.updatePage(input.path, input.content, input.expected_hash);
}
