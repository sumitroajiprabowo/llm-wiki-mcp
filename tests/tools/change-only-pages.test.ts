import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { WikiManager } from '../../src/core/wiki-manager.js';
import { LinkResolver } from '../../src/core/link-resolver.js';
import { IndexManager } from '../../src/core/index-manager.js';
import { LogManager } from '../../src/core/log-manager.js';
import { DEFAULT_SCHEMA } from '../../src/config/types.js';

const TEST_DIR = join(import.meta.dirname, '../fixtures/change-only-pages-test');
const PROTECTED = [
  'raw/article.md',
  '.wiki-schema.yaml',
  '.git/config',
  'index.md',
  'wiki/image.png',
  'wiki/.obsidian/notes.md',
];

function createManager(wiki = 'wiki') {
  const linkResolver = new LinkResolver('wikilink', wiki);
  return new WikiManager(
    TEST_DIR,
    { ...DEFAULT_SCHEMA, paths: { ...DEFAULT_SCHEMA.paths, wiki } },
    linkResolver,
    new IndexManager(TEST_DIR, linkResolver),
    new LogManager(TEST_DIR),
  );
}

beforeEach(() => {
  for (const file of [...PROTECTED, 'wiki/topics/page.md', 'root.md']) {
    mkdirSync(dirname(join(TEST_DIR, file)), { recursive: true });
    writeFileSync(join(TEST_DIR, file), 'original');
  }
});
afterEach(() => {
  rmSync(TEST_DIR, { recursive: true, force: true });
});

async function expectProtected(path: string) {
  const manager = createManager();
  await expect(manager.updatePage(path, 'changed')).rejects.toThrow('Only .md pages');
  await expect(manager.deletePage(path)).rejects.toThrow('Only .md pages');
  expect(readFileSync(join(TEST_DIR, path), 'utf-8')).toBe('original');
}

describe('update and delete', () => {
  it.each(PROTECTED)('do not touch %s', expectProtected);

  it('do not follow a symlinked folder out of the wiki', async () => {
    symlinkSync(join(TEST_DIR, 'raw'), join(TEST_DIR, 'wiki/sources'), 'junction');
    await expectProtected('wiki/sources/article.md');
  });

  it('change pages in subfolders', async () => {
    const manager = createManager();
    expect((await manager.updatePage('wiki/topics/page.md', 'changed')).success).toBe(true);
    expect((await manager.deletePage('wiki/topics/page.md')).success).toBe(true);
    expect(existsSync(join(TEST_DIR, 'wiki/topics/page.md'))).toBe(false);
  });

  it('work when the vault root is the wiki folder', async () => {
    const manager = createManager('.');
    expect((await manager.updatePage('root.md', 'changed')).success).toBe(true);
    expect((await manager.deletePage('root.md')).success).toBe(true);
  });
});
