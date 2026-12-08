import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { handleLint } from '../../src/tools/lint.js';
import { SimpleProvider } from '../../src/search/simple-provider.js';
import { WikiManager } from '../../src/core/wiki-manager.js';
import { LinkResolver } from '../../src/core/link-resolver.js';
import { IndexManager } from '../../src/core/index-manager.js';
import { LogManager } from '../../src/core/log-manager.js';
import { DEFAULT_SCHEMA } from '../../src/config/types.js';

const TEST_DIR = join(import.meta.dirname, '../fixtures/invalid-frontmatter-test');
const BROKEN = '---\ntitle: Notes: part one\n---\n\nBroken softmax page.';
const linkResolver = new LinkResolver('wikilink', 'wiki');

function createManager() {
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
  writeFileSync(join(TEST_DIR, 'wiki/broken.md'), BROKEN);
  writeFileSync(join(TEST_DIR, 'wiki/year.md'), '---\ntitle: 2026\n---\n\nSoftmax in 2026.');
});
afterEach(() => {
  rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('pages with invalid frontmatter', () => {
  it('are reported by lint every time', async () => {
    for (let run = 0; run < 2; run++) {
      const result = await handleLint({}, TEST_DIR, DEFAULT_SCHEMA, linkResolver);
      expect(result.invalid_frontmatter.map((p) => p.path)).toEqual(['wiki/broken.md']);
      expect(result.pages_without_frontmatter).toEqual([]);
    }
  });

  it('do not break search', async () => {
    const results = await new SimpleProvider().search('softmax', {
      maxResults: 5,
      wikiDir: join(TEST_DIR, 'wiki'),
    });
    expect(results.map((r) => r.title).sort()).toEqual(['2026', 'broken']);
  });

  it('can be read, repaired, and deleted', async () => {
    const manager = createManager();
    const path = 'wiki/broken.md';
    expect((await manager.readPage({ path })).content).toBe(BROKEN);
    expect((await manager.updatePage(path, '---\ntitle: Fixed\n---\n')).success).toBe(true);
    writeFileSync(join(TEST_DIR, path), BROKEN);
    expect((await manager.deletePage(path)).success).toBe(true);
  });

  it('are not written by create or update', async () => {
    const manager = createManager();
    await expect(manager.createPage('New', BROKEN)).rejects.toThrow('Invalid frontmatter');
    expect(existsSync(join(TEST_DIR, 'wiki/new.md'))).toBe(false);
    const before = readFileSync(join(TEST_DIR, 'wiki/year.md'), 'utf-8');
    await expect(manager.updatePage('wiki/year.md', BROKEN)).rejects.toThrow('Invalid frontmatter');
    expect(readFileSync(join(TEST_DIR, 'wiki/year.md'), 'utf-8')).toBe(before);
  });
});
