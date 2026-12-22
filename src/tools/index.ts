import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { WikiManager } from '../core/wiki-manager.js';
import type { LinkResolver } from '../core/link-resolver.js';
import type { WikiSchema } from '../config/types.js';
import type { SearchProvider } from '../search/search-provider.js';
import { handleInit } from './init.js';
import { handleCreatePage } from './create-page.js';
import { handleReadPage, MAX_OUTPUT_BYTES } from './read-page.js';
import { handleUpdatePage } from './update-page.js';
import { handleEditPage } from './edit-page.js';
import { handleDeletePage } from './delete-page.js';
import { handleIngest } from './ingest.js';
import { filterSchema, handleSearch, maxResultsSchema } from './search.js';
import { handleList, pagingSchema } from './list.js';
import { handleBacklinks } from './backlinks.js';
import { handleLint } from './lint.js';

const expectedHash = z
  .string()
  .optional()
  .describe('Hash from when you last read or saved the page. Fails if the page changed since then');

const filters = {
  tags: z
    .array(filterSchema)
    .optional()
    .describe('Only return pages that have all of these tags, ignoring case'),
  type: filterSchema
    .optional()
    .describe('Only return pages with this frontmatter type, ignoring case, e.g. concept'),
};

/** The vault's settings and the services built from them. */
export interface Vault {
  wikiManager: WikiManager;
  linkResolver: LinkResolver;
  schema: WikiSchema;
}

/** Core dependencies injected into every tool handler. */
interface Services {
  /** Reads the settings from disk. Called again after `wiki_init`. */
  loadVault: () => Vault;
  searchProvider: SearchProvider;
  vaultPath: string;
}

// Keep short lists intact where possible. Measure the serialized JSON so
// escaping, multibyte names and the omitted counts all fit the same budget.
function serializeResult(result: object, maxBytes: number): string {
  const full = JSON.stringify(result, null, 2);
  if (Buffer.byteLength(full) <= maxBytes) return full;

  const lists = Object.entries(result).filter(([, value]) => Array.isArray(value));
  let low = 0;
  let high = Math.max(0, ...lists.map(([, list]) => list.length));
  let best = full;
  while (low <= high) {
    const limit = Math.floor((low + high) / 2);
    const output: Record<string, unknown> = { ...result };
    for (const [key, list] of lists) {
      if (list.length <= limit) continue;
      output[key] = list.slice(0, limit);
      output[`${key}_omitted`] = list.length - limit;
    }
    const text = JSON.stringify(output, null, 2);
    if (Buffer.byteLength(text) <= maxBytes) {
      best = text;
      low = limit + 1;
    } else {
      high = limit - 1;
    }
  }
  return best;
}

async function toolResult(operation: Promise<object>, maxBytes = Infinity) {
  let text: string;
  let isError: boolean;
  try {
    const result = await operation;
    text = serializeResult(result, maxBytes);
    isError = 'success' in result && result.success === false;
  } catch (err) {
    text = `Error: ${err instanceof Error ? err.message : String(err)}`;
    isError = true;
  }
  if (Buffer.byteLength(text) > maxBytes) {
    text = `Error: Tool output exceeds the ${maxBytes} byte limit.`;
    isError = true;
  }
  return { content: [{ type: 'text' as const, text }], isError };
}

/**
 * Registers all wiki MCP tools on the given server.
 * Each tool delegates to a standalone handler so business logic stays testable in isolation.
 */
export function registerTools(server: McpServer, services: Services): void {
  const { loadVault, searchProvider, vaultPath } = services;
  let { wikiManager, linkResolver, schema } = loadVault();

  server.registerTool(
    'wiki_init',
    {
      annotations: { readOnlyHint: false, destructiveHint: false },
      title: 'Initialize Wiki Vault',
      description: 'Create a new wiki vault with folder structure and default config',
      inputSchema: z.object({
        path: z.string().describe('Absolute path for the new vault'),
        name: z.string().optional().describe('Wiki name'),
        linkStyle: z.enum(['wikilink', 'markdown']).optional().describe('Link format'),
      }),
    },
    (input, context) =>
      toolResult(
        handleInit(input, context.http ? vaultPath : undefined).then((result) => {
          try {
            ({ wikiManager, linkResolver, schema } = loadVault());
            return result;
          } catch (error) {
            // The vault was created; only this session's own settings could not be read again
            const reason = error instanceof Error ? error.message : String(error);
            return { ...result, warning: `Kept the previous settings of ${vaultPath}: ${reason}` };
          }
        }),
      ),
  );

  server.registerTool(
    'wiki_ingest',
    {
      annotations: { readOnlyHint: true, destructiveHint: false },
      title: 'Ingest Source',
      description:
        'Read a raw source document and return its content with context for wiki processing',
      inputSchema: z.object({
        source_path: z
          .string()
          .describe('Path to source file relative to vault root, e.g. raw/article.md'),
      }),
    },
    (input) => toolResult(handleIngest(input, vaultPath, schema), MAX_OUTPUT_BYTES),
  );

  server.registerTool(
    'wiki_create_page',
    {
      annotations: { readOnlyHint: false, destructiveHint: false },
      title: 'Create Wiki Page',
      description:
        'Create a new wiki page with title, content (including frontmatter), and optional page type and path',
      inputSchema: z.object({
        title: z.string().describe('Page title'),
        content: z.string().describe('Full markdown content including YAML frontmatter'),
        pageType: z
          .string()
          .optional()
          .describe('Page type: source, concept, entity, or comparison'),
        path: z
          .string()
          .optional()
          .describe(
            `Where to create the page, relative to the vault root, e.g. ${schema.paths.wiki}/topics/page.md. Defaults to a file named after the title`,
          ),
      }),
    },
    (input) => toolResult(handleCreatePage(input, wikiManager)),
  );

  server.registerTool(
    'wiki_read_page',
    {
      annotations: { readOnlyHint: true, destructiveHint: false },
      title: 'Read Wiki Page',
      description: 'Read a wiki page by title or path',
      inputSchema: z.object({
        title: z.string().optional().describe('Page title to look up'),
        path: z.string().optional().describe('Direct path to the page, e.g. wiki/page.md'),
      }),
    },
    (input) =>
      toolResult(handleReadPage(input, wikiManager, vaultPath, schema.paths), MAX_OUTPUT_BYTES),
  );

  server.registerTool(
    'wiki_update_page',
    {
      annotations: { readOnlyHint: false, destructiveHint: true },
      title: 'Update Wiki Page',
      description:
        'Replace the whole content of an existing wiki page. To change part of it, use wiki_edit_page',
      inputSchema: z.object({
        path: z.string().describe('Path to the page, e.g. wiki/page.md'),
        content: z.string().describe('Full new markdown content including frontmatter'),
        expected_hash: expectedHash,
      }),
    },
    (input) => toolResult(handleUpdatePage(input, wikiManager)),
  );

  server.registerTool(
    'wiki_edit_page',
    {
      annotations: { readOnlyHint: false, destructiveHint: true },
      title: 'Edit Wiki Page',
      description:
        'Change part of an existing wiki page without resending the rest. Give either old_text and new_text to replace text, or append to add text at the end',
      inputSchema: z.object({
        path: z.string().describe('Path to the page, e.g. wiki/page.md'),
        old_text: z
          .string()
          .optional()
          .describe(
            'Exact text to replace. Must occur exactly once in the page, frontmatter included',
          ),
        new_text: z
          .string()
          .optional()
          .describe('Text to put in place of old_text. Empty deletes old_text'),
        append: z
          .string()
          .optional()
          .describe('Text to add at the end of the page, starting on a new line'),
        expected_hash: expectedHash,
      }),
    },
    (input) => toolResult(handleEditPage(input, wikiManager)),
  );

  server.registerTool(
    'wiki_delete_page',
    {
      annotations: { readOnlyHint: false, destructiveHint: true },
      title: 'Delete Wiki Page',
      description: 'Delete a wiki page and report any broken links',
      inputSchema: z.object({
        path: z.string().describe('Path to the page to delete, e.g. wiki/page.md'),
        expected_hash: expectedHash,
      }),
    },
    (input) => toolResult(handleDeletePage(input, wikiManager)),
  );

  const pagePath = z.string().describe('Path to the page, e.g. wiki/page.md');

  server.registerTool(
    'wiki_page_history',
    {
      annotations: { readOnlyHint: true, destructiveHint: false },
      title: 'Page History',
      description: 'List saved earlier versions of a page, including a deleted one',
      inputSchema: z.object({ path: pagePath }),
    },
    (input) =>
      toolResult(
        wikiManager.pageHistory(input.path).then((versions) => ({ versions })),
        MAX_OUTPUT_BYTES,
      ),
  );

  server.registerTool(
    'wiki_restore_page',
    {
      annotations: { readOnlyHint: false, destructiveHint: true },
      title: 'Restore Wiki Page',
      description:
        'Restore a saved version of a page. The current content is saved to history first',
      inputSchema: z.object({
        path: pagePath,
        version: z.number().int().positive().describe('Version number from wiki_page_history'),
        expected_hash: expectedHash,
      }),
    },
    (input) => toolResult(wikiManager.restorePage(input.path, input.version, input.expected_hash)),
  );

  server.registerTool(
    'wiki_purge_history',
    {
      annotations: { readOnlyHint: false, destructiveHint: true },
      title: 'Purge Page History',
      description:
        'Permanently delete saved versions, for one page (path) or for every page (all: true)',
      inputSchema: z.object({
        path: pagePath.optional(),
        all: z.literal(true).optional().describe('Delete the history of every page'),
      }),
    },
    (input) =>
      toolResult(
        (input.path === undefined) === (input.all === undefined)
          ? Promise.reject(new Error('Give either path or all: true'))
          : wikiManager.purgeHistory(input.path),
      ),
  );

  server.registerTool(
    'wiki_rebuild_index',
    {
      annotations: { readOnlyHint: false, destructiveHint: true },
      title: 'Rebuild Index',
      description:
        'Compare index.md with the page files and report what would change. Writes only with apply: true',
      inputSchema: z.object({
        apply: z.boolean().optional().describe('Write the changes to index.md'),
      }),
    },
    (input) => toolResult(wikiManager.rebuildIndex(input.apply), MAX_OUTPUT_BYTES),
  );

  server.registerTool(
    'wiki_search',
    {
      annotations: { readOnlyHint: true, destructiveHint: false },
      title: 'Search Wiki',
      description: 'Search across wiki pages by keyword, optionally filtered by tags and type',
      inputSchema: z.object({
        query: z.string().describe('Search query'),
        max_results: maxResultsSchema
          .optional()
          .describe('Maximum results to return (default: 10, capped at 100)'),
        ...filters,
      }),
    },
    (input) => toolResult(handleSearch(input, searchProvider, vaultPath, schema.paths.wiki)),
  );

  server.registerTool(
    'wiki_list',
    {
      annotations: { readOnlyHint: true, destructiveHint: false },
      title: 'List Wiki Pages',
      description:
        'List wiki pages by path with their title, type and tags, optionally filtered by tags and type. Returns one part of the list and the total number of matches',
      inputSchema: z.object({ ...filters, ...pagingSchema }),
    },
    (input) => toolResult(handleList(input, wikiManager), MAX_OUTPUT_BYTES),
  );

  server.registerTool(
    'wiki_backlinks',
    {
      annotations: { readOnlyHint: true, destructiveHint: false },
      title: 'Find Backlinks',
      description:
        'List the paths of the wiki pages that link to a page, e.g. before changing or deleting it. Returns one part of the list and the total number',
      inputSchema: z.object({ path: pagePath, ...pagingSchema }),
    },
    (input) => toolResult(handleBacklinks(input, wikiManager), MAX_OUTPUT_BYTES),
  );

  server.registerTool(
    'wiki_lint',
    {
      annotations: { readOnlyHint: true, destructiveHint: false },
      title: 'Lint Wiki',
      description:
        'Health-check the wiki: find orphan pages, broken links, missing frontmatter or required fields, stale index entries, unindexed pages',
      inputSchema: z.object({}),
    },
    () => toolResult(handleLint(vaultPath, schema, linkResolver), MAX_OUTPUT_BYTES),
  );
}
