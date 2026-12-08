import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { WikiSchema } from '../config/types.js';
import type { LinkResolver } from '../core/link-resolver.js';
import { listPages } from '../utils/list-pages.js';
import { parsePage } from '../utils/parse-page.js';

/** Parameters for the lint operation. "recent" scope is reserved for future incremental checks. */
interface LintInput {
  scope?: 'full' | 'recent';
}

/** A directed link that points to a non-existent page. */
interface BrokenLink {
  from: string;
  to: string;
}

/** A page whose frontmatter is not valid YAML. */
interface InvalidPage {
  path: string;
  error: string;
}

/** Comprehensive health-check results for the wiki vault. */
interface LintOutput {
  orphan_pages: string[];
  broken_links: BrokenLink[];
  missing_pages: string[];
  pages_without_frontmatter: string[];
  invalid_frontmatter: InvalidPage[];
  stale_index_entries: string[];
}

/**
 * Performs a full health-check of the wiki vault by scanning every page
 * for structural issues: orphans, broken links, missing frontmatter,
 * and stale index entries. Returns all findings in a single report.
 */
export async function handleLint(
  input: LintInput,
  vaultPath: string,
  schema: WikiSchema,
  linkResolver: LinkResolver,
): Promise<LintOutput> {
  const wikiDir = join(vaultPath, schema.paths.wiki);

  if (!existsSync(wikiDir)) {
    return {
      orphan_pages: [],
      broken_links: [],
      missing_pages: [],
      pages_without_frontmatter: [],
      invalid_frontmatter: [],
      stale_index_entries: [],
    };
  }

  const files = listPages(wikiDir).map((f) => `${schema.paths.wiki}/${f}`);

  // First pass: build lookup maps
  const fileSet = new Set(files);
  const titleToPath = new Map<string, string>();
  const linkedPages = new Set<string>();
  const brokenLinks: BrokenLink[] = [];
  const pagesWithoutFrontmatter: string[] = [];
  const invalidFrontmatter: InvalidPage[] = [];

  for (const file of files) {
    const absPath = join(vaultPath, file);
    const raw = readFileSync(absPath, 'utf-8');
    const parsed = parsePage(raw);

    // Fall back to the filename (without extension) when frontmatter has no title
    const title = parsed.title ?? file.replace(/.*\//, '').replace('.md', '');
    titleToPath.set(title, file);

    if (parsed.error) {
      invalidFrontmatter.push({ path: file, error: parsed.error });
    } else if (Object.keys(parsed.data).length === 0) {
      pagesWithoutFrontmatter.push(file);
    }
  }

  // Second pass: follow every link, recording linked pages and broken links
  const missingPagesSet = new Set<string>();

  for (const file of files) {
    const absPath = join(vaultPath, file);
    const raw = readFileSync(absPath, 'utf-8');
    const links = linkResolver.parseLinks(raw);

    for (const link of links) {
      const page = linkResolver.resolveLink(link, file, fileSet, titleToPath);
      if (page) {
        linkedPages.add(page);
      } else {
        const target = linkResolver.describeTarget(link);
        brokenLinks.push({ from: file, to: target });
        missingPagesSet.add(target);
      }
    }
  }

  // Orphans are pages that no page links to
  const orphanPages = files.filter((file) => !linkedPages.has(file));

  // Check the root index for links that point to deleted or renamed pages
  const staleIndexEntries: string[] = [];
  const indexPath = join(vaultPath, 'index.md');
  if (existsSync(indexPath)) {
    const indexContent = readFileSync(indexPath, 'utf-8');
    const indexLinks = linkResolver.parseLinks(indexContent);
    for (const link of indexLinks) {
      if (!linkResolver.resolveLink(link, 'index.md', fileSet, titleToPath)) {
        staleIndexEntries.push(link.target);
      }
    }
  }

  return {
    orphan_pages: orphanPages,
    broken_links: brokenLinks,
    missing_pages: Array.from(missingPagesSet),
    pages_without_frontmatter: pagesWithoutFrontmatter,
    invalid_frontmatter: invalidFrontmatter,
    stale_index_entries: staleIndexEntries,
  };
}
