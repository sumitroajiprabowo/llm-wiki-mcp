import { existsSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { safePath } from '../utils/safe-path.js';
import type { WikiManager } from '../core/wiki-manager.js';
import { DEFAULT_SCHEMA, type PageData, type WikiSchema } from '../config/types.js';

export const MAX_OUTPUT_BYTES = 256 * 1024;

/** Lookup by title, by path, or both. At least one must be provided. */
interface ReadPageInput {
  title?: string;
  path?: string;
}

function assertVisible(path: string, allowParent = false): void {
  const hidden = path.split(/[\\/]/).some((s) => s.startsWith('.') && !(allowParent && s === '..'));
  if (isAbsolute(path) || hidden) {
    throw new Error('Path must be within the vault and contain no hidden or dot segments');
  }
}

/** Check both the supplied name and the target of any symlinks. */
export function visibleFile(vaultPath: string, path: string, paths: WikiSchema['paths']): string {
  const file = safePath(vaultPath, path);

  // A configured directory can itself be a symlink. Use the most specific
  // matching directory as the boundary for links below it.
  let root = resolve(vaultPath);
  for (const dir of [paths.wiki, paths.raw]) {
    const candidate = resolve(vaultPath, dir);
    if (candidate.startsWith(root + sep) && file.startsWith(candidate + sep)) {
      root = candidate;
    }
  }
  // A configured folder may have a hidden name, so check the names below it
  assertVisible(relative(root, file));
  if (!existsSync(file)) return file;
  const target = realpathSync(file);
  let boundary = realpathSync(root);
  const vaultReal = realpathSync(vaultPath);
  // A linked root must not lead into a hidden folder
  if (boundary !== resolve(vaultReal, relative(vaultPath, root))) {
    assertVisible(relative(vaultReal, boundary), true);
  }
  // A linked source folder may live outside raw. Trust the directory,
  // while still checking hidden names and confining individual file links.
  if (root === resolve(vaultPath, paths.raw)) {
    const parent = realpathSync(dirname(file));
    const fromRaw = relative(boundary, parent);
    if (fromRaw.split(sep)[0] === '..') {
      assertVisible(fromRaw, true);
      boundary = parent;
    }
    // A source may link to another visible file in the same vault
    const fromVault = relative(vaultReal, target);
    const inVault = fromVault.split(sep)[0] !== '..' && !isAbsolute(fromVault);
    if (inVault && relative(boundary, target).split(sep)[0] === '..') boundary = vaultReal;
  }
  assertVisible(relative(boundary, target));
  const stat = statSync(target);
  if (!stat.isFile()) throw new Error('Expected a regular file');
  if (stat.size > MAX_OUTPUT_BYTES) {
    throw new Error(`File exceeds the ${MAX_OUTPUT_BYTES} byte output limit.`);
  }
  return target;
}

function assertPage(path: string, paths: WikiSchema['paths'], vaultPath?: string): void {
  if (!vaultPath) assertVisible(path.replace(/^\.\//, ''));
  const target = vaultPath ? visibleFile(vaultPath, path, paths) : path;
  if (!path.endsWith('.md') || !target.endsWith('.md')) {
    throw new Error('Only .md files can be read as wiki pages');
  }
}

/** Retrieves a single wiki page by title or direct path. */
export async function handleReadPage(
  input: ReadPageInput,
  wikiManager: WikiManager,
  vaultPath?: string,
  paths = DEFAULT_SCHEMA.paths,
): Promise<PageData> {
  if (input.path) assertPage(input.path, paths, vaultPath);
  const page = await wikiManager.readPage(input);
  if (page.path !== input.path) assertPage(page.path, paths, vaultPath);
  return page;
}
