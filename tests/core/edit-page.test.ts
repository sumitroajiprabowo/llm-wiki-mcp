import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { build } from 'tsup';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { DEFAULT_SCHEMA } from '../../src/config/types.js';
import { IndexManager } from '../../src/core/index-manager.js';
import { LinkResolver } from '../../src/core/link-resolver.js';
import { LogManager } from '../../src/core/log-manager.js';
import { WikiManager } from '../../src/core/wiki-manager.js';

const fixtures = join(import.meta.dirname, '../fixtures');
const links = new LinkResolver('wikilink', 'wiki');
const path = 'wiki/page.md';
let vault: string;
let index: IndexManager;
let log: LogManager;
let wiki: WikiManager;

const save = (content: string | Buffer) => writeFileSync(join(vault, path), content);
const bytes = () => readFileSync(join(vault, path));
const text = () => bytes().toString();

beforeEach(() => {
  mkdirSync(fixtures, { recursive: true });
  vault = mkdtempSync(join(fixtures, 'edit-'));
  mkdirSync(join(vault, 'wiki'));
  index = new IndexManager(vault, links);
  log = new LogManager(vault);
  wiki = new WikiManager(vault, DEFAULT_SCHEMA, links, index, log);
});

afterEach(() => {
  rmSync(vault, { recursive: true, force: true });
});

it('replaces text and updates the history, index and log like an update', async () => {
  const before = '---\ntitle: Page\ntype: concept\n---\n\nOld summary.\n';
  await wiki.createPage('Page', before);
  const result = await wiki.editPage(path, { old_text: 'Old', new_text: 'New' });

  expect(text()).toBe(before.replace('Old', 'New'));
  const hash = createHash('sha256').update(bytes()).digest('hex');
  expect(result).toEqual({ success: true, path, message: `Updated: ${path}`, hash });
  expect(await index.read()).toMatchObject([{ title: 'Page', summary: 'New summary.' }]);
  expect((await log.read()).map((entry) => entry.operation).sort()).toEqual(['create', 'update']);
  await wiki.restorePage(path, 1);
  expect(text()).toBe(before);
});

it.each([
  ['a.*b (c) aXXb', 'a.*b', '$& $1 $$', '$& $1 $$ (c) aXXb'],
  ['keep drop', ' drop', '', 'keep'],
  ['one\r\ntwo\r\nthree\r\n', 'one\ntwo', 'one\n2\nnew', 'one\r\n2\r\nnew\r\nthree\r\n'],
  ['one\r\ntwo\r\n', 'two', '2\n3', 'one\r\n2\r\n3\r\n'],
  ['one\r\ntwo', '\n', ' ', 'one two'],
  ['one\ntwo\n', 'one\r\ntwo', '1\r\n2', '1\n2\n'],
  ['a\nb\r\nc', 'c', 'x\ny', 'a\nb\r\nx\r\ny'],
  ['a\nb\r\nc\nd\r\n', 'c', 'x\ny', 'a\nb\r\nx\ny\nd\r\n'],
])('replaces literally in %j', async (before, old_text, new_text, after) => {
  save(before);
  await wiki.editPage(path, { old_text, new_text });
  expect(text()).toBe(after);
});

it.each([
  ['one', 'two\n', 'one\ntwo\n'],
  ['one\n', 'two', 'one\ntwo'],
  ['one\r\ntwo', 'a\nb', 'one\r\ntwo\r\na\r\nb'],
  ['a\nb\r\nc', 'd', 'a\nb\r\nc\r\nd'],
  ['', 'one', 'one'],
])('appends to %j on a new line', async (before, append, after) => {
  save(before);
  await wiki.editPage(path, { append });
  expect(text()).toBe(after);
});

it('keeps the BOM and bytes that are not valid UTF-8', async () => {
  const start = Buffer.from([0xef, 0xbb, 0xbf, 0xff, 0x0d, 0x0a]);
  save(Buffer.concat([start, Buffer.from('文é')]));
  await wiki.editPage(path, { old_text: 'é', new_text: 'è' });
  const result = await wiki.editPage(path, { append: '字' });
  expect(bytes()).toEqual(Buffer.concat([start, Buffer.from('文è\r\n字')]));
  expect(result.hash).toBe((await wiki.readPage({ path })).hash);
});

it.each([
  [{ old_text: 'missing', new_text: 'x' }, /not found/],
  [{ old_text: 'aa', new_text: 'x' }, /more than once/],
  [{ old_text: '', new_text: 'x' }, /empty/],
  [{ append: '' }, /empty/],
  [{ old_text: '\ud800', new_text: 'x' }, /Unicode/],
  [{ old_text: 'body', new_text: '\ud800' }, /Unicode/],
  [{ append: '\udc00' }, /Unicode/],
  [{}, /either/],
  [{ old_text: 'body' }, /either/],
  [{ new_text: 'x' }, /either/],
  [{ old_text: 'body', new_text: 'x', append: 'y' }, /either/],
  [{ old_text: 'title: Page', new_text: 'title: [' }, /Invalid frontmatter/],
])('changes nothing when the edit %j fails', async (edit, message) => {
  const before = '---\ntitle: Page\n---\nbody aaa';
  await wiki.createPage('Page', before);
  const files = ['index.md', 'log.md'].map((file) => join(vault, file));
  const saved = files.map((file) => readFileSync(file, 'utf8'));

  await expect(wiki.editPage(path, edit)).rejects.toThrow(message);
  expect(text()).toBe(before);
  expect(files.map((file) => readFileSync(file, 'utf8'))).toEqual(saved);
  expect(await wiki.pageHistory(path)).toEqual([]);
});

it('does not match a real U+FFFD with a lone surrogate', async () => {
  save('\ufffd');
  const edit = { old_text: '\ud800', new_text: 'x' };
  await expect(wiki.editPage(path, edit)).rejects.toThrow(/Unicode/);
  expect(text()).toBe('\ufffd');
});

it('rejects highly repetitive text quickly', async () => {
  save('-'.repeat(400_000));
  const edit = { old_text: '-'.repeat(200_000), new_text: 'x' };
  await expect(wiki.editPage(path, edit)).rejects.toThrow(/more than once/);
}, 2000);

it('applies the same checks as an update', async () => {
  const { hash } = await wiki.createPage('Page', '---\ntitle: Page\n---\nbody');
  await wiki.createPage('Other', '---\ntitle: Other\n---\n');
  const edit = { old_text: 'title: Page', new_text: 'title: Other' };
  expect((await wiki.editPage(path, edit)).message).toMatch(/already exists/);
  expect((await wiki.editPage('wiki/none.md', edit)).message).toMatch(/not found/);
  await expect(wiki.editPage('../page.md', edit)).rejects.toThrow();
  await expect(wiki.editPage('index.md', { append: 'x' })).rejects.toThrow();

  expect((await wiki.editPage(path, { append: 'one' }, hash)).success).toBe(true);
  const stale = await wiki.editPage(path, { append: 'two' }, hash);
  expect(stale).toMatchObject({ success: false, message: expect.stringMatching(/read the page/i) });
  expect(text()).toBe('---\ntitle: Page\n---\nbody\none');
});

it('keeps every edit from two processes that change one page', async () => {
  await build({
    entry: ['tests/core/edit-pages.ts'],
    outDir: vault,
    format: ['esm'],
    config: false,
    silent: true,
  });
  save('alpha 0.\nbeta 0.\n');
  const names = ['alpha', 'beta'];
  await Promise.all(
    names.map((name) =>
      promisify(execFile)(process.execPath, [join(vault, 'edit-pages.js'), vault, name]),
    ),
  );
  const [alpha, beta, ...added] = text().split('\n');
  expect([alpha, beta]).toEqual(['alpha 20.', 'beta 20.']);
  const expected = names.flatMap((name) =>
    Array.from({ length: 20 }, (_, i) => `${name} added ${i}`),
  );
  expect(added.sort()).toEqual(expected.sort());
}, 30000);
