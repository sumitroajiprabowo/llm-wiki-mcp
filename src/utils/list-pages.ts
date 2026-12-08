import { existsSync, readdirSync, statSync } from 'node:fs';

/** Checks that a symlink leads to an existing file. */
function leadsToFile(path: string): boolean {
  try {
    return statSync(path).isFile();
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
  if (!existsSync(wikiDir)) return [];

  return readdirSync(wikiDir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name.startsWith('.')) return [];
    if (entry.isDirectory()) {
      return listPages(`${wikiDir}/${entry.name}`).map((page) => `${entry.name}/${page}`);
    }
    if (!entry.name.endsWith('.md')) return [];
    const isFile =
      entry.isFile() || (entry.isSymbolicLink() && leadsToFile(`${wikiDir}/${entry.name}`));
    return isFile ? [entry.name] : [];
  });
}
