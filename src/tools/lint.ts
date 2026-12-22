import { readFileSync, existsSync } from 'node:fs';
import { join, posix } from 'node:path';
import type { WikiSchema } from '../config/types.js';
import { IndexManager } from '../core/index-manager.js';
import type { LinkResolver } from '../core/link-resolver.js';
import { listPages } from '../utils/list-pages.js';
import { parsePage } from '../utils/parse-page.js';
import { isInsideWiki } from '../utils/safe-path.js';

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
  unindexed_pages: string[];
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
      unindexed_pages: [],
    };
  }

  const entries = await new IndexManager(vaultPath, linkResolver).read();
  const files = listPages(wikiDir)
    .filter((f) => isInsideWiki(wikiDir, join(wikiDir, f)))
    .map((f) => posix.join(schema.paths.wiki, f));

  // First pass: build lookup maps
  const fileSet = new Set(files);
  const pages: { path: string; title?: string }[] = [];
  const linkedPages = new Set<string>();
  const brokenLinks: BrokenLink[] = [];
  const pagesWithoutFrontmatter: string[] = [];
  const invalidFrontmatter: InvalidPage[] = [];

  for (const file of files) {
    const absPath = join(vaultPath, file);
    const raw = readFileSync(absPath, 'utf-8');
    const parsed = parsePage(raw);

    pages.push({ path: file, title: parsed.title });

    if (parsed.error) {
      invalidFrontmatter.push({ path: file, error: parsed.error });
    } else if (Object.keys(parsed.data).length === 0) {
      pagesWithoutFrontmatter.push(file);
    }
  }

  // Second pass: follow every link, recording linked pages and broken links
  const names = linkResolver.namePages([...pages, ...entries.filter((e) => fileSet.has(e.path))]);
  const missingPagesSet = new Set<string>();

  for (const file of files) {
    const absPath = join(vaultPath, file);
    const raw = readFileSync(absPath, 'utf-8');
    const links = linkResolver.parseLinks(raw);

    for (const link of links) {
      const page = linkResolver.resolveLink(link, file, fileSet, names);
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
  // Empty when the wiki is the vault root
  const wikiPrefix = posix.join(schema.paths.wiki, '/').replace(/^\.\//, '');
  const indexedPages = new Set<string>();
  for (const { title, path } of entries) {
    if (path) {
      const pagePath = path.replace(/^\//, '');
      indexedPages.add(pagePath);
      if (pagePath.startsWith(wikiPrefix) && pagePath.endsWith('.md') && !fileSet.has(pagePath)) {
        staleIndexEntries.push(title);
      }
    } else {
      const page = linkResolver.resolveLink(
        { raw: title, target: title },
        'index.md',
        fileSet,
        names,
      );
      if (page) indexedPages.add(page);
      else staleIndexEntries.push(title);
    }
  }

  return {
    orphan_pages: orphanPages,
    broken_links: brokenLinks,
    missing_pages: Array.from(missingPagesSet),
    pages_without_frontmatter: pagesWithoutFrontmatter,
    invalid_frontmatter: invalidFrontmatter,
    stale_index_entries: staleIndexEntries,
    unindexed_pages: files.filter((file) => !indexedPages.has(file)),
  };
}
