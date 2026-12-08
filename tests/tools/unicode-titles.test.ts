import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { WikiManager } from '../../src/core/wiki-manager.js';
import { LinkResolver } from '../../src/core/link-resolver.js';
import { IndexManager } from '../../src/core/index-manager.js';
import { LogManager } from '../../src/core/log-manager.js';
import { DEFAULT_SCHEMA } from '../../src/config/types.js';

const TEST_DIR = join(import.meta.dirname, '../fixtures/unicode-titles-test');

function createManager() {
  const linkResolver = new LinkResolver('wikilink', 'wiki');
  return new WikiManager(
    TEST_DIR,
    DEFAULT_SCHEMA,
    linkResolver,
    new IndexManager(TEST_DIR, linkResolver),
    new LogManager(TEST_DIR),
  );
}

beforeEach(() => {
  mkdirSync(join(TEST_DIR, 'wiki'), { recursive: true });
});
afterEach(() => {
  rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('non-ASCII titles', () => {
  it.each([
    ['注意力 机制', 'wiki/注意力-机制.md'],
    ['Внимание', 'wiki/внимание.md'],
    ['Café', 'wiki/café.md'],
    ['हिन्दी', 'wiki/हिन्दी.md'],
  ])('names the file for "%s" after the title', async (title, path) => {
    const manager = createManager();
    await manager.createPage('Other 日本語', 'Other.');
    expect(await manager.createPage(title, 'Body.')).toMatchObject({ success: true, path });
    expect((await manager.readPage({ title })).content).toBe('Body.');
  });

  it('treats composed and decomposed accents as the same title', async () => {
    const manager = createManager();
    await manager.createPage('Café'.normalize('NFD'), 'Body.', undefined, 'wiki/coffee.md');
    expect((await manager.readPage({ title: 'Café'.normalize('NFC') })).path).toBe(
      'wiki/coffee.md',
    );
  });

  it('still finds pages saved under their old file name', async () => {
    writeFileSync(join(TEST_DIR, 'wiki/caf.md'), '---\ntitle: Café\n---\nOld page.');
    const manager = createManager();
    expect((await manager.readPage({ title: 'Café' })).path).toBe('wiki/caf.md');
    expect((await manager.createPage('Café', 'New.')).success).toBe(false);
  });

  it('asks for a path when the title has no letters or numbers', async () => {
    const manager = createManager();
    await expect(manager.createPage('???', 'Body.')).rejects.toThrow('path');
    expect((await manager.createPage('???', 'Body.', undefined, 'wiki/what.md')).success).toBe(
      true,
    );
  });
});
