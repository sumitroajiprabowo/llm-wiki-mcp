// tests/config/schema-loader.test.ts
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { loadSchema } from '../../src/config/schema-loader.js';
import { DEFAULT_SCHEMA } from '../../src/config/types.js';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const TEST_DIR = join(import.meta.dirname, '../fixtures/schema-test');

beforeEach(() => {
  mkdirSync(TEST_DIR, { recursive: true });
});

afterEach(() => {
  rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('loadSchema', () => {
  it('returns defaults when no config file exists', () => {
    const schema = loadSchema(TEST_DIR);
    expect(schema).toEqual(DEFAULT_SCHEMA);
  });

  it('loads and merges .wiki-schema.yaml with defaults', () => {
    const yaml = `
name: "Research Wiki"
linkStyle: "markdown"
paths:
  raw: "sources"
`;
    writeFileSync(join(TEST_DIR, '.wiki-schema.yaml'), yaml);
    const schema = loadSchema(TEST_DIR);
    expect(schema.name).toBe('Research Wiki');
    expect(schema.linkStyle).toBe('markdown');
    expect(schema.paths.raw).toBe('sources');
    expect(schema.paths.wiki).toBe('wiki');
    expect(schema.pageTypes).toEqual(DEFAULT_SCHEMA.pageTypes);
  });

  it('loads a config with settings that no longer exist, and ignores them', () => {
    const old = {
      paths: { raw: 'sources', assets: 'img' },
      tags: { required: true, suggested: ['a'] },
      log: { prefix: 'x' },
    };
    writeFileSync(join(TEST_DIR, '.wiki-schema.yaml'), JSON.stringify(old));
    expect(loadSchema(TEST_DIR)).toEqual({
      ...DEFAULT_SCHEMA,
      paths: { raw: 'sources', wiki: 'wiki' },
      tags: { required: true },
    });
  });

  it.each(['/', '/tmp/wiki', './C:/wiki', 'C:\\wiki', '..', 'a/../../wiki', '..\\wiki'])(
    'rejects an absolute or escaping paths.wiki of %j',
    (wiki) => {
      writeFileSync(join(TEST_DIR, '.wiki-schema.yaml'), JSON.stringify({ paths: { wiki } }));
      expect(() => loadSchema(TEST_DIR)).toThrow(/paths\.wiki.*relative.*vault/i);
    },
  );

  it.each(['.', 'notes/..'])('allows the vault root as paths.wiki (%s)', (wiki) => {
    writeFileSync(join(TEST_DIR, '.wiki-schema.yaml'), JSON.stringify({ paths: { wiki } }));
    expect(loadSchema(TEST_DIR).paths.wiki).toBe('.');
  });

  it('throws on invalid linkStyle', () => {
    writeFileSync(join(TEST_DIR, '.wiki-schema.yaml'), 'linkStyle: "invalid"');
    expect(() => loadSchema(TEST_DIR)).toThrow();
  });

  it.each(['', '# only a comment\n'])('returns defaults for a config file with %j', (content) => {
    writeFileSync(join(TEST_DIR, '.wiki-schema.yaml'), content);
    expect(loadSchema(TEST_DIR)).toEqual(DEFAULT_SCHEMA);
  });

  it.each(['just text', '- a list'])('explains that %j is not a config', (content) => {
    writeFileSync(join(TEST_DIR, '.wiki-schema.yaml'), content);
    expect(() => loadSchema(TEST_DIR)).toThrow('must contain settings');
  });
});
