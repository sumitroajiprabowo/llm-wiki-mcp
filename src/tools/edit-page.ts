import type { WriteResult } from '../config/types.js';
import type { WikiManager } from '../core/wiki-manager.js';
import type { PageEdit } from '../utils/apply-edit.js';

/** Parameters for changing part of an existing wiki page. */
interface EditPageInput extends PageEdit {
  path: string;
  expected_hash?: string;
}

/** Replaces one piece of text in a wiki page, or adds text at its end. */
export async function handleEditPage(
  input: EditPageInput,
  wikiManager: WikiManager,
): Promise<WriteResult> {
  const { path, expected_hash, ...edit } = input;
  return wikiManager.editPage(path, edit, expected_hash);
}
