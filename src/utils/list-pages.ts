import { existsSync, readdirSync, statSync } from 'node:fs';
import { isInsideWiki } from './safe-path.js';

/** Checks that a symlink leads to an existing file inside the original listing root. */
function leadsToFile(root: string, path: string): boolean {
  try {
    return isInsideWiki(root, path) && statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * Lists every `.md` file in the wiki directory and its subfolders.
 * Skips hidden files and folders such as `.obsidian` and editor lock files, and broken symlinks.
 * Does not follow symlinked folders.
 *
 * @returns Paths relative to `wikiDir`, always with forward slashes
 */
export function listPages(wikiDir: string): string[] {
  return existsSync(wikiDir) ? listDirectory(wikiDir, wikiDir) : [];
}

function listDirectory(root: string, dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name.startsWith('.')) return [];
    if (entry.isDirectory()) {
      return listDirectory(root, `${dir}/${entry.name}`).map((page) => `${entry.name}/${page}`);
    }
    if (!entry.name.endsWith('.md')) return [];
    const isFile =
      entry.isFile() || (entry.isSymbolicLink() && leadsToFile(root, `${dir}/${entry.name}`));
    return isFile ? [entry.name] : [];
  });
}
