import { isUtf8 } from 'node:buffer';
import { readFileSync, existsSync } from 'node:fs';
import { join, posix } from 'node:path';
import type { WikiSchema } from '../config/types.js';
import { visibleFile } from './read-page.js';
import { listPages } from '../utils/list-pages.js';

/** Parameters for ingesting a raw source document. */
interface IngestInput {
  source_path: string;
}

/**
 * Everything the LLM needs to turn a raw source into wiki pages:
 * the source content, a list of pages that already exist (to avoid duplicates),
 * and the schema rules (page types and link style) to follow.
 */
interface IngestOutput {
  content: string;
  existing_pages: string[];
  schema: {
    pageTypes: WikiSchema['pageTypes'];
    linkStyle: WikiSchema['linkStyle'];
  };
}

/**
 * Reads a raw source file and returns it alongside wiki context.
 * The caller (typically an LLM) uses this context to split the source into wiki pages.
 */
export async function handleIngest(
  input: IngestInput,
  vaultPath: string,
  schema: WikiSchema,
): Promise<IngestOutput> {
  const absPath = visibleFile(vaultPath, input.source_path, schema.paths);

  if (!existsSync(absPath)) {
    throw new Error(`Source not found: ${input.source_path}`);
  }

  const data = readFileSync(absPath);
  if (!isUtf8(data)) throw new Error('Source is not valid UTF-8 text.');
  if (data.includes(0)) {
    throw new Error('Cannot ingest a binary source. Expected UTF-8 text without NUL bytes.');
  }
  const content = data.toString('utf-8');

  // Collect existing wiki pages so the LLM can avoid creating duplicates
  const wikiDir = join(vaultPath, schema.paths.wiki);
  const existingPages = listPages(wikiDir).map((f) => posix.join(schema.paths.wiki, f));

  return {
    content,
    existing_pages: existingPages,
    schema: {
      pageTypes: schema.pageTypes,
      linkStyle: schema.linkStyle,
    },
  };
}
