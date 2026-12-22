import { McpServer } from '@modelcontextprotocol/server';
import { loadSchema } from './config/schema-loader.js';
import { LinkResolver } from './core/link-resolver.js';
import { LogManager } from './core/log-manager.js';
import { IndexManager } from './core/index-manager.js';
import { WikiManager } from './core/wiki-manager.js';
import { detectSearchProvider } from './search/detect.js';
import { registerTools, type Vault } from './tools/index.js';
import { VERSION } from './version.js';

/** Configuration required to spin up an MCP server instance. */
export interface ServerConfig {
  vaultPath: string;
}

/** Loads the vault's .wiki-schema.yaml (or the defaults) and builds the services that use it. */
function loadVault(vaultPath: string): Vault {
  const schema = loadSchema(vaultPath);
  const linkResolver = new LinkResolver(schema.linkStyle, schema.paths.wiki);
  const logManager = new LogManager(vaultPath);
  const indexManager = new IndexManager(vaultPath, linkResolver);
  const wikiManager = new WikiManager(vaultPath, schema, linkResolver, indexManager, logManager);
  return { schema, linkResolver, wikiManager };
}

/**
 * Creates and configures an MCP server wired to the given vault.
 *
 * Each call produces an independent server instance, which is important
 * for the HTTP transport where every client session gets its own server.
 */
export async function createServer(config: ServerConfig): Promise<McpServer> {
  const { vaultPath } = config;

  // Pick the best available search backend: qmd if installed, otherwise the built-in one
  const searchProvider = await detectSearchProvider();

  const server = new McpServer(
    { name: 'llm-wiki-mcp', version: VERSION },
    {
      instructions:
        'To change part of a page, prefer wiki_edit_page over resending the whole page with wiki_update_page.',
    },
  );

  // Expose all wiki tools (create, read, update, delete, search, etc.)
  registerTools(server, {
    loadVault: () => loadVault(vaultPath),
    searchProvider,
    vaultPath,
  });

  return server;
}
