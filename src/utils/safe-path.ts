import { realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

/** Checks the actual target of an existing file or directory, including the final symlink. */
export function isInsideWiki(wikiDir: string, path: string): boolean {
  const fromWiki = relative(realpathSync(wikiDir), realpathSync(path));
  return fromWiki.split(sep)[0] !== '..' && !isAbsolute(fromWiki);
}

/**
 * Validates that a resolved path stays within the vault root directory.
 * Prevents path traversal attacks (e.g., `../../etc/passwd`).
 *
 * @param vaultPath - The absolute path to the vault root
 * @param userPath - The user-supplied relative path
 * @returns The resolved absolute path
 * @throws Error if the resolved path escapes the vault root
 */
export function safePath(vaultPath: string, userPath: string): string {
  const root = resolve(vaultPath);
  const resolved = resolve(root, userPath);

  const fromRoot = relative(root, resolved);

  // On Windows, `relative` returns an absolute path when the drives differ
  if (fromRoot === '..' || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) {
    throw new Error('Path must be within the vault');
  }

  return resolved;
}
