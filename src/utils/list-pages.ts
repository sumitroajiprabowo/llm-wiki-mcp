import { existsSync, readdirSync } from 'node:fs';

/**
 * Lists every `.md` file in the wiki directory and its subfolders.
 * Skips hidden folders such as `.obsidian` and `.trash`, and does not follow symlinked folders.
 *
 * @returns Paths relative to `wikiDir`, always with forward slashes
 */
export function listPages(wikiDir: string): string[] {
  if (!existsSync(wikiDir)) return [];

  return readdirSync(wikiDir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) {
      if (entry.name.startsWith('.')) return [];
      return listPages(`${wikiDir}/${entry.name}`).map((page) => `${entry.name}/${page}`);
    }
    return entry.name.endsWith('.md') ? [entry.name] : [];
  });
}
