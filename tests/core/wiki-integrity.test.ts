import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_SCHEMA } from '../../src/config/types.js';
import { IndexManager } from '../../src/core/index-manager.js';
import { LinkResolver } from '../../src/core/link-resolver.js';
import { LogManager } from '../../src/core/log-manager.js';
import { WikiManager } from '../../src/core/wiki-manager.js';

const vault = join(import.meta.dirname, '../fixtures/wiki-integrity');
const links = new LinkResolver('wikilink', 'wiki');
const index = new IndexManager(vault, links);
const log = new LogManager(vault);
const wiki = new WikiManager(vault, DEFAULT_SCHEMA, links, index, log);

beforeEach(() => {
  mkdirSync(join(vault, 'wiki'), { recursive: true });
});

afterEach(() => {
  rmSync(vault, { recursive: true, force: true });
});

it.each(['read', 'update', 'delete', 'title'])('refuses %s through an outside link', async (op) => {
  const path = 'wiki/link.md';
  const target = join(vault, 'outside.md');
  writeFileSync(target, '---\ntitle: Secret\n---\nOriginal');
  symlinkSync(target, join(vault, path));
  const actions = {
    read: () => wiki.readPage({ path }),
    update: () => wiki.updatePage(path, 'Changed'),
    delete: () => wiki.deletePage(path),
    title: () => wiki.readPage({ title: 'Secret' }),
  };
  await expect(actions[op as keyof typeof actions]()).rejects.toThrow();
  expect(existsSync(join(vault, path))).toBe(true);
  expect(readFileSync(target, 'utf-8')).toContain('Original');
  expect(wiki.listWikiFiles()).toEqual([]);
});

it('reads and updates an inside link and deletes only the link', async () => {
  const path = 'wiki/link.md';
  const target = join(vault, 'wiki/inside.md');
  writeFileSync(target, 'Original');
  symlinkSync(target, join(vault, path));
  expect((await wiki.readPage({ path })).content).toBe('Original');
  expect((await wiki.updatePage(path, 'Changed')).success).toBe(true);
  expect((await wiki.deletePage(path)).success).toBe(true);
  expect(existsSync(join(vault, path))).toBe(false);
  expect(readFileSync(target, 'utf-8')).toBe('Changed');
});

it.each([
  ['title: 2026', '2026', 'other'],
  ['title: 2026-04-01', String(new Date('2026-04-01')), 'other'],
  ['title:', 'page', 'other'],
  ['type:', 'page', 'other'],
  ['type: 42', 'page', '42'],
  ['type: 2026-04-01', 'page', String(new Date('2026-04-01'))],
])('updates existing pages with %s', async (field, title, pageType) => {
  const path = 'wiki/page.md';
  const header = `---\n${field}\n---\n`;
  writeFileSync(join(vault, path), header + 'Original');
  expect((await wiki.updatePage(path, header + 'Changed')).success).toBe(true);
  expect(await index.read()).toMatchObject([{ title, pageType, summary: 'Changed' }]);
});

it.each(['type: {}', 'type: []', 'title: []', 'title: {}', 'title: "  "'])(
  'rejects %s before creating or updating any file',
  async (field) => {
    const content = `---\n${field}\n---\nChanged`;
    const path = 'wiki/original.md';
    writeFileSync(join(vault, path), 'Original');
    await expect(wiki.createPage('New', content)).rejects.toThrow(/Invalid frontmatter/);
    await expect(wiki.createPage('New', content, 'concept')).rejects.toThrow(/Invalid frontmatter/);
    await expect(wiki.updatePage(path, content)).rejects.toThrow(/Invalid frontmatter/);
    expect(wiki.listWikiFiles()).toEqual([path]);
    expect(readFileSync(join(vault, path), 'utf-8')).toBe('Original');
    expect(existsSync(join(vault, 'index.md'))).toBe(false);
    expect(existsSync(join(vault, 'log.md'))).toBe(false);
  },
);

it('rejects blank title arguments even with a custom path', async () => {
  await expect(wiki.createPage('  ', 'Body', undefined, 'wiki/new.md')).rejects.toThrow(/title/i);
  expect(wiki.listWikiFiles()).toEqual([]);
});

it.each(['Index Name', 'Page Name'])('checks both create titles against %s', async (name) => {
  const first = await wiki.createPage('Index Name', '---\ntitle: Page Name\n---\n');
  const before = await index.read();
  for (const [title, field] of [
    ['Unique', name],
    [name, 'Unique'],
  ]) {
    const result = await wiki.createPage(
      title,
      `---\ntitle: ${field.toLowerCase()}\n---\n`,
      undefined,
      'wiki/new.md',
    );
    expect(result).toMatchObject({ success: false, path: first.path });
  }
  expect(wiki.listWikiFiles()).toEqual([first.path]);
  expect(await index.read()).toEqual(before);
  expect(await log.read()).toHaveLength(1);
});

it.each(['Index Name', 'Page Name'])('refuses to rename another page to %s', async (name) => {
  await wiki.createPage('Index Name', '---\ntitle: Page Name\n---\n');
  const { path } = await wiki.createPage('Other', 'Original');
  const before = await index.read();
  const result = await wiki.updatePage(path, `---\ntitle: ${name.toLowerCase()}\n---\n`);
  expect(result.success).toBe(false);
  expect(readFileSync(join(vault, path), 'utf-8')).toBe('Original');
  expect(await index.read()).toEqual(before);
  expect(await log.read()).toHaveLength(2);
  expect((await wiki.updatePage('./' + path, '---\ntitle: Other\n---\n')).success).toBe(true);
});

it('updates untitled pages with the same basename', async () => {
  for (const folder of ['a', 'b']) {
    mkdirSync(join(vault, 'wiki', folder));
    const path = `wiki/${folder}/overview.md`;
    writeFileSync(join(vault, path), 'Original');
    expect((await wiki.updatePage(path, 'Changed')).success).toBe(true);
  }
  expect((await index.read()).map((entry) => entry.title)).toEqual(['overview', 'overview']);
});

it.each(['C++', 'C#'])('does not mistake C for %s', async (title) => {
  await wiki.createPage('C', '---\ntitle: C\n---\n');
  await expect(wiki.readPage({ title })).rejects.toThrow(/Page not found/);
  await wiki.createPage(title, 'Body', undefined, 'wiki/special.md');
  expect((await wiki.readPage({ title })).path).toBe('wiki/special.md');
});

it('only uses a bare filename when the lookup preserves punctuation', async () => {
  writeFileSync(join(vault, 'wiki/c.md'), 'Bare');
  expect((await wiki.readPage({ title: 'C' })).content).toBe('Bare');
  await expect(wiki.readPage({ title: 'C++' })).rejects.toThrow(/Page not found/);
  writeFileSync(join(vault, 'wiki/c.md'), '---\ntitle: C++\n---\n');
  expect((await wiki.readPage({ title: 'C++' })).path).toBe('wiki/c.md');
});

it('keeps a multiline title in one log heading', async () => {
  await log.append({
    date: '2026-01-01',
    operation: 'create',
    title: 'One\r\n## [2026-01-01] delete | Fake\rTwo',
  });
  expect((await log.read()).map((entry) => entry.title)).toEqual([
    'One ## [2026-01-01] delete | Fake Two',
  ]);
});

it('logs creates, updates and deletes on the local calendar day', async () => {
  vi.stubEnv('TZ', 'Asia/Jakarta');
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date('2025-12-31T18:00:00Z'));
    const { path } = await wiki.createPage('New', 'Body');
    await wiki.updatePage(path, 'Changed');
    await wiki.deletePage(path);
    expect((await log.read()).map((entry) => entry.date)).toEqual([
      '2026-01-01',
      '2026-01-01',
      '2026-01-01',
    ]);
  } finally {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  }
});

it('counts backlinks by index title even if the frontmatter has a different title', async () => {
  const { path } = await wiki.createPage(
    'Index Name',
    '---\ntitle: Page Name\n---\n',
    undefined,
    'wiki/file.md',
  );
  await wiki.createPage('Other', '[[index name#Heading]]');
  expect((await wiki.deletePage(path)).brokenLinks).toEqual(['wiki/other.md']);
});

it('backs up the original index only on its first rewrite', async () => {
  const path = join(vault, 'index.md');
  const backup = path + '.bak';
  const original = '# Handwritten\r\nKeep this text.\r\n';
  writeFileSync(path, original);
  await index.read();
  expect(existsSync(backup)).toBe(false);
  await wiki.createPage('New', 'Body');
  expect(readFileSync(backup, 'utf-8')).toBe(original);
  await index.rebuild([]);
  expect(readFileSync(backup, 'utf-8')).toBe(original);
});

it('leaves a pre-existing backup untouched', async () => {
  const backup = join(vault, 'index.md.bak');
  writeFileSync(backup, 'Saved');
  await index.rebuild([]);
  await index.rebuild([]);
  expect(readFileSync(backup, 'utf-8')).toBe('Saved');
});

it('checks duplicates using the single-line title stored in the index', async () => {
  await wiki.createPage('One Two', 'Original', undefined, 'wiki/first.md');
  const { path } = await wiki.createPage('Other', 'Other');
  expect((await wiki.createPage('One\nTwo', 'Duplicate')).success).toBe(false);
  expect((await wiki.updatePage(path, '---\ntitle: "One\\nTwo"\n---\n')).success).toBe(false);
  expect(readFileSync(join(vault, path), 'utf-8')).toBe('Other');
});

it('logs only the normalized path for updates and deletes', async () => {
  writeFileSync(join(vault, 'wiki/a.md'), 'Original');
  const path = 'wiki/z\n## [2020-01-01] delete | Fake\n/../a.md';
  await wiki.updatePage(path, 'Changed');
  await wiki.deletePage(path);
  expect(await log.read()).toMatchObject([
    { title: 'wiki/a.md', details: 'Updated: wiki/a.md' },
    { title: 'wiki/a.md', details: 'Deleted: wiki/a.md. Broken links in: none' },
  ]);
});

it('keeps log details on one line', async () => {
  await log.append({
    date: '2026-01-01',
    operation: 'update',
    title: 'Page',
    details: 'One\r\n## [2020-01-01] delete | Fake\nTwo',
  });
  expect(await log.read()).toMatchObject([{ details: 'One ## [2020-01-01] delete | Fake Two' }]);
});

it.each(['T', '" t "'])('allows updates that keep the shared title %s', async (title) => {
  for (const path of ['wiki/a.md', 'wiki/b.md']) {
    writeFileSync(join(vault, path), '---\ntitle: T\n---\nOriginal');
  }
  const content = `---\ntitle: ${title}\n---\nChanged`;
  expect((await wiki.updatePage('wiki/a.md', content)).success).toBe(true);
  expect(readFileSync(join(vault, 'wiki/a.md'), 'utf-8')).toBe(content);
});

it('indexes a numeric frontmatter type on create', async () => {
  await wiki.createPage('New', '---\ntype: 42\n---\nBody');
  expect(await index.read()).toMatchObject([{ pageType: '42' }]);
});

it('creates and indexes pages of type __proto__', async () => {
  const result = await wiki.createPage('Custom', 'Body', '__proto__');
  expect(result.success).toBe(true);
  expect(await index.read()).toMatchObject([{ path: result.path, pageType: '__proto__' }]);
});

it('finds an unindexed bare filename when whitespace surrounds a hyphen', async () => {
  writeFileSync(join(vault, 'wiki/a-b.md'), 'Bare');
  expect((await wiki.readPage({ title: 'A - B' })).path).toBe('wiki/a-b.md');
});
