import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { DEFAULT_SCHEMA } from '../../src/config/types.js';
import { IndexManager } from '../../src/core/index-manager.js';
import { LinkResolver } from '../../src/core/link-resolver.js';
import { LogManager } from '../../src/core/log-manager.js';
import { WikiManager } from '../../src/core/wiki-manager.js';
import { handleLint } from '../../src/tools/lint.js';

const fixtures = join(import.meta.dirname, '../fixtures');
const links = new LinkResolver('wikilink', 'wiki');
let vault: string;
let index: IndexManager;
let wiki: WikiManager;

const file = (path: string) => readFileSync(join(vault, path), 'utf8');
const page = (title: string, body: string, type = 'concept') =>
  `---\ntitle: ${title}\ntype: ${type}\n---\n\n${body}\n`;

beforeEach(() => {
  mkdirSync(fixtures, { recursive: true });
  vault = mkdtempSync(join(fixtures, 'history-'));
  mkdirSync(join(vault, 'wiki'));
  index = new IndexManager(vault, links);
  wiki = new WikiManager(vault, DEFAULT_SCHEMA, links, index, new LogManager(vault));
});

afterEach(() => {
  rmSync(vault, { recursive: true, force: true });
});

it('restores an updated page and its index entry, and can undo the restore', async () => {
  await wiki.createPage('A', page('A', 'first'));
  await wiki.updatePage('wiki/a.md', page('A', 'second'));

  const [latest] = await wiki.pageHistory('wiki/a.md');
  expect(latest).toMatchObject({ version: 1, operation: 'update', title: 'A' });

  const restored = await wiki.restorePage('wiki/a.md', 1);
  expect(restored.success).toBe(true);
  expect(file('wiki/a.md')).toBe(page('A', 'first'));
  expect((await index.read())[0].summary).toBe('first');

  const undo = (await wiki.pageHistory('wiki/a.md'))[0];
  expect(undo).toMatchObject({ version: 2, operation: 'restore' });
  await wiki.restorePage('wiki/a.md', undo.version);
  expect(file('wiki/a.md')).toBe(page('A', 'second'));
});

it('restores a deleted page with the index entry it had', async () => {
  await wiki.createPage('Given title', 'No frontmatter.', 'entity', 'wiki/sub/x.md');
  const before = await index.read();
  await wiki.deletePage('wiki/sub/x.md');
  rmSync(join(vault, 'wiki/sub'), { recursive: true });

  expect((await wiki.restorePage('wiki/sub/x.md', 1)).success).toBe(true);
  expect(file('wiki/sub/x.md')).toBe('No frontmatter.');
  expect(await index.read()).toEqual(before);
});

it('refuses a restore that would duplicate a title, or that has a stale hash', async () => {
  await wiki.createPage('A', page('A', 'old'));
  await wiki.deletePage('wiki/a.md');
  await wiki.createPage('A', page('A', 'new'), undefined, 'wiki/other.md');

  const conflict = await wiki.restorePage('wiki/a.md', 1);
  expect(conflict).toMatchObject({ success: false });
  expect(conflict.message).toContain('wiki/other.md');

  await wiki.updatePage('wiki/other.md', page('A', 'newer'));
  const stale = await wiki.restorePage('wiki/other.md', 1, 'f'.repeat(64));
  expect(stale.success).toBe(false);
  expect(file('wiki/other.md')).toBe(page('A', 'newer'));
});

it('keeps 20 versions, skips unchanged writes, and purges', async () => {
  await wiki.createPage('A', '0');
  await wiki.createPage('B', '0');
  for (let i = 1; i <= 22; i++) await wiki.updatePage('wiki/a.md', String(i));
  await wiki.updatePage('wiki/a.md', '22');
  await wiki.updatePage('wiki/b.md', '1');

  const versions = await wiki.pageHistory('wiki/a.md');
  expect(versions.map((v) => v.version)).toEqual(Array.from({ length: 20 }, (_, i) => 22 - i));

  await wiki.purgeHistory('wiki/a.md');
  expect(await wiki.pageHistory('wiki/a.md')).toEqual([]);
  expect(await wiki.pageHistory('wiki/b.md')).toHaveLength(1);
  await wiki.purgeHistory();
  expect(await wiki.pageHistory('wiki/b.md')).toEqual([]);
});

it('rejects restore of unknown versions and of paths outside the wiki', async () => {
  await expect(wiki.restorePage('wiki/a.md', 1)).rejects.toThrow('No version 1');
  await expect(wiki.restorePage('index.md', 1)).rejects.toThrow();
  await expect(wiki.pageHistory('../x.md')).rejects.toThrow();
});

it('rebuilds the index as a dry run first, keeping metadata and hand-written text', async () => {
  await wiki.createPage('Kept', 'Body without frontmatter.', 'decision');
  writeFileSync(join(vault, 'wiki/new.md'), page('New page', 'Added by an editor.', 'source'));
  await wiki.createPage('Gone', 'x');
  rmSync(join(vault, 'wiki/gone.md'));
  await index.addEntry({
    title: 'web',
    path: 'https://e.com/x',
    pageType: 'source',
    summary: 'link',
  });
  writeFileSync(join(vault, 'index.md'), `${file('index.md')}\nMy note.\n`);
  const before = file('index.md');

  const plan = await wiki.rebuildIndex();
  expect(plan).toMatchObject({
    applied: false,
    added: ['wiki/new.md'],
    updated: [],
    removed: ['wiki/gone.md'],
  });
  expect(file('index.md')).toBe(before);

  expect((await wiki.rebuildIndex(true)).applied).toBe(true);
  expect(file('index.md')).toContain('My note.');
  expect((await index.read()).sort((a, b) => a.path.localeCompare(b.path))).toEqual([
    { title: 'web', path: 'https://e.com/x', pageType: 'source', summary: 'link' },
    { title: 'Kept', path: 'wiki/kept.md', pageType: 'decision', summary: expect.any(String) },
    { title: 'New page', path: 'wiki/new.md', pageType: 'source', summary: 'Added by an editor.' },
  ]);
});

it('reports pages that are missing from the index', async () => {
  await wiki.createPage('A', 'a');
  writeFileSync(join(vault, 'wiki/b.md'), 'b');
  writeFileSync(join(vault, 'wiki/by-hand.md'), 'c');
  writeFileSync(
    join(vault, 'index.md'),
    `${file('index.md')}`.replace('## ', '- [[by-hand]]\n\n## '),
  );

  const result = await handleLint({}, vault, DEFAULT_SCHEMA, links);
  expect(result.unindexed_pages).toEqual(['wiki/b.md']);
});
