import { readFileSync, existsSync } from 'node:fs';
import { join, posix, win32 } from 'node:path';
import yaml from 'js-yaml';
import { DEFAULT_SCHEMA, type WikiSchema } from './types.js';

/**
 * Loads the wiki schema from `.wiki-schema.yaml` at the vault root.
 *
 * Missing fields are back-filled from `DEFAULT_SCHEMA`, so users only
 * need to declare the values they want to override. If the config file
 * does not exist at all, a full copy of the defaults is returned.
 *
 * @param vaultPath - Absolute path to the vault root directory
 * @returns A fully populated WikiSchema
 * @throws If the file does not contain settings, or `linkStyle` is not a recognized value
 */
export function loadSchema(vaultPath: string): WikiSchema {
  const configPath = join(vaultPath, '.wiki-schema.yaml');

  // No config file — use sensible defaults
  if (!existsSync(configPath)) {
    return { ...DEFAULT_SCHEMA };
  }

  const raw = readFileSync(configPath, 'utf-8');
  // An empty file, or one with only comments, loads as undefined
  const parsed = (yaml.load(raw) ?? {}) as Partial<WikiSchema>;
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('.wiki-schema.yaml must contain settings such as "name: My Wiki"');
  }

  // Validate early so typos surface as clear error messages
  if (parsed.linkStyle && parsed.linkStyle !== 'wikilink' && parsed.linkStyle !== 'markdown') {
    throw new Error(`Invalid linkStyle: "${parsed.linkStyle}". Must be "wikilink" or "markdown".`);
  }

  // Page paths are compared as text, so "./wiki/" and "wiki" must look the same
  const configuredWiki = parsed.paths?.wiki ?? DEFAULT_SCHEMA.paths.wiki;
  const wiki = posix.normalize(configuredWiki).replace(/\/$/, '');
  if (
    win32.isAbsolute(configuredWiki) ||
    win32.isAbsolute(wiki) ||
    wiki.split('/')[0] === '..' ||
    win32.normalize(wiki).split('\\')[0] === '..'
  ) {
    throw new Error('paths.wiki must be a relative path within the vault.');
  }

  // Merge each section independently so partial overrides don't wipe defaults.
  // Unknown settings, such as those of older versions, are ignored.
  return {
    name: parsed.name ?? DEFAULT_SCHEMA.name,
    version: parsed.version ?? DEFAULT_SCHEMA.version,
    linkStyle: parsed.linkStyle ?? DEFAULT_SCHEMA.linkStyle,
    paths: {
      raw: parsed.paths?.raw ?? DEFAULT_SCHEMA.paths.raw,
      wiki,
    },
    pageTypes: parsed.pageTypes ?? DEFAULT_SCHEMA.pageTypes,
    tags: {
      required: parsed.tags?.required ?? DEFAULT_SCHEMA.tags.required,
    },
  };
}
