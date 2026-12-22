import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { listPages } from '../../src/utils/list-pages.js';
import { SimpleProvider } from '../../src/search/simple-provider.js';

const TEST_DIR = join(import.meta.dirname, '../fixtures/list-pages-test');

beforeEach(() => {
  mkdirSync(join(TEST_DIR, 'topics'), { recursive: true });
  writeFileSync(join(TEST_DIR, 'topics/page.md'), 'Softmax.');
});
afterEach(() => {
  rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('listPages', () => {
  // "junction" lets Windows create these links without extra rights
  it('skips broken symlinks and symlinked folders, so search keeps working', async () => {
    symlinkSync(join(TEST_DIR, 'missing'), join(TEST_DIR, 'broken.md'), 'junction');
    symlinkSync(join(TEST_DIR, 'topics'), join(TEST_DIR, 'folder.md'), 'junction');
    expect(listPages(TEST_DIR)).toEqual(['topics/page.md']);
    const results = await new SimpleProvider().search('softmax', {
      maxResults: 5,
      wikiDir: TEST_DIR,
    });
    expect(results.map((r) => r.path)).toEqual(['topics/page.md']);
  });

  it.skipIf(process.platform === 'win32')(
    'excludes outward links from listings and search',
    async () => {
      const wikiDir = join(TEST_DIR, 'topics');
      const target = join(TEST_DIR, 'private.md');
      writeFileSync(target, 'Confidential');
      symlinkSync(target, join(wikiDir, 'link.md'));
      expect(await new SimpleProvider().search('confidential', { maxResults: 5, wikiDir })).toEqual(
        [],
      );
      expect(listPages(wikiDir)).toEqual(['page.md']);
      expect(listPages(TEST_DIR)).toContain('topics/link.md');
    },
  );

  it('skips hidden files', () => {
    writeFileSync(join(TEST_DIR, '._page.md'), 'macOS metadata');
    expect(listPages(TEST_DIR)).toEqual(['topics/page.md']);
  });

  it.skipIf(process.platform === 'win32')('keeps symlinks to files', () => {
    symlinkSync(join(TEST_DIR, 'topics/page.md'), join(TEST_DIR, 'link.md'));
    expect(listPages(TEST_DIR).sort()).toEqual(['link.md', 'topics/page.md']);
  });
});
