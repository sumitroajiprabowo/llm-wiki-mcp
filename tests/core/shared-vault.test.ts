import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  linkSync,
  statSync,
  mkdirSync,
  readdirSync,
  symlinkSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { build } from 'tsup';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_SCHEMA } from '../../src/config/types.js';
import { IndexManager } from '../../src/core/index-manager.js';
import { LinkResolver } from '../../src/core/link-resolver.js';
import { LogManager } from '../../src/core/log-manager.js';
import { WikiManager } from '../../src/core/wiki-manager.js';
import { SimpleProvider } from '../../src/search/simple-provider.js';
import { handleLint } from '../../src/tools/lint.js';

const fixtures = join(import.meta.dirname, '../fixtures');
const sha256 = (path: string) =>
  createHash('sha256')
    .update(readFileSync(join(vault, path)))
    .digest('hex');
const links = new LinkResolver('wikilink', 'wiki');
let vault: string;
let index: IndexManager;
let log: LogManager;
let wiki: WikiManager;

beforeEach(() => {
  mkdirSync(fixtures, { recursive: true });
  vault = mkdtempSync(join(fixtures, 'vault-'));
  index = new IndexManager(vault, links);
  log = new LogManager(vault);
  wiki = new WikiManager(vault, DEFAULT_SCHEMA, links, index, log);
});

afterEach(() => {
  rmSync(vault, { recursive: true, force: true });
});

it('keeps all 80 index and log entries from two writer processes', async () => {
  await build({
    entry: ['tests/core/create-pages.ts'],
    outDir: vault,
    format: ['esm'],
    config: false,
    silent: true,
  });
  const writers = ['alpha', 'beta'];
  await Promise.all(
    writers.map((prefix) =>
      promisify(execFile)(process.execPath, [join(vault, 'create-pages.js'), vault, prefix]),
    ),
  );
  const titles = writers.flatMap((prefix) =>
    Array.from({ length: 40 }, (_, i) => `${prefix} ${i}`),
  );
  expect((await index.read()).map((entry) => entry.title).sort()).toEqual(titles.sort());
  expect((await log.read()).map((entry) => entry.title).sort()).toEqual(titles);
}, 30000);

it('serializes duplicate title checks in one process and ignores only private files', async () => {
  writeFileSync(join(vault, '.gitignore'), 'mine');
  const results = await Promise.all([
    wiki.createPage('Same', 'A', undefined, 'wiki/a.md'),
    wiki.createPage('Same', 'B', undefined, 'wiki/b.md'),
  ]);
  expect(results.filter((r) => r.success)).toHaveLength(1);
  expect(readFileSync(join(vault, '.llm-wiki/.gitignore'), 'utf8').trim()).toBe('*');
  expect(readFileSync(join(vault, '.gitignore'), 'utf8')).toBe('mine');
});

it('refuses a symlinked lock directory before touching the vault', async () => {
  const target = join(vault, 'target');
  mkdirSync(target);
  symlinkSync(target, join(vault, '.llm-wiki'), 'junction');
  await expect(wiki.createPage('New', 'Body')).rejects.toThrow(/symlink/i);
  expect(readdirSync(target)).toEqual([]);
  expect(wiki.listWikiFiles()).toEqual([]);
});

it('replaces pages, index and log atomically while preserving modes', async () => {
  const { path } = await wiki.createPage('Version', 'Original');
  const files = [path, 'index.md', 'log.md'].map((file) => join(vault, file));
  for (const file of files) {
    chmodSync(file, 0o600);
    linkSync(file, file + '.old');
  }
  await wiki.updatePage(path, 'Updated');
  for (const file of files) {
    expect(readFileSync(file)).not.toEqual(readFileSync(file + '.old'));
    expect(statSync(file).mode).toBe(statSync(file + '.old').mode);
  }
});

it('never overwrites a file created after the initial check or leaves a temp file', async () => {
  mkdirSync(join(vault, 'wiki'));
  const path = join(vault, 'wiki/race.md');
  vi.spyOn(index, 'read').mockImplementationOnce(async () => {
    writeFileSync(path, 'Other writer');
    return [];
  });
  expect(await wiki.createPage('Race', 'Body')).toMatchObject({
    success: false,
    message: 'Page already exists: wiki/race.md',
  });
  expect(readFileSync(path, 'utf8')).toBe('Other writer');
  expect(readdirSync(join(vault, 'wiki'))).toEqual(['race.md']);
});

it('returns the hash of the file bytes from create, read and update', async () => {
  const created = await wiki.createPage('Page', 'Héllo');
  expect(created.hash).toBe(sha256(created.path));
  expect((await wiki.readPage({ path: created.path })).hash).toBe(created.hash);
  const updated = await wiki.updatePage(created.path, 'Changed', created.hash);
  expect(updated).toMatchObject({ success: true, hash: sha256(created.path) });
  expect(updated.hash).not.toBe(created.hash);

  // Bytes that are not valid UTF-8 must not be hashed after decoding
  writeFileSync(join(vault, created.path), Buffer.from([0x61, 0xff]));
  expect((await wiki.readPage({ path: created.path })).hash).toBe(sha256(created.path));
});

it('rejects an update or delete with an outdated hash', async () => {
  const { path, hash } = await wiki.createPage('Page', 'First');
  await wiki.updatePage(path, 'Second');
  for (const expected of [hash, '']) {
    const failed = { success: false, message: expect.stringMatching(/read the page again/i) };
    expect(await wiki.updatePage(path, 'Third', expected)).toMatchObject(failed);
    expect(await wiki.deletePage(path, expected)).toMatchObject(failed);
  }
  expect(readFileSync(join(vault, path), 'utf8')).toBe('Second');
  expect(await wiki.deletePage(path, sha256(path))).toMatchObject({ success: true });
});

it('lets only one of two concurrent updates with the same hash succeed', async () => {
  const { path, hash } = await wiki.createPage('Page', 'First');
  const results = await Promise.all([
    wiki.updatePage(path, 'A', hash),
    wiki.updatePage(path, 'B', hash),
  ]);
  expect(results.filter((r) => r.success)).toHaveLength(1);
});

it('returns a warning when the page is saved but the index or log is not', async () => {
  vi.spyOn(index, 'addEntry').mockRejectedValueOnce(new Error('index full'));
  const created = await wiki.createPage('Page', 'First');
  expect(created).toMatchObject({ success: true, hash: sha256(created.path) });
  expect(created.warning).toContain('index full');
  // The log does not depend on the index
  expect(await log.read()).toHaveLength(1);

  vi.spyOn(log, 'append').mockRejectedValue(new Error('log full'));
  const updated = await wiki.updatePage(created.path, 'Second');
  expect(updated).toMatchObject({ success: true, warning: expect.stringContaining('log full') });
  expect(readFileSync(join(vault, created.path), 'utf8')).toBe('Second');

  vi.spyOn(index, 'removeEntry').mockRejectedValueOnce(new Error('index full'));
  const deleted = await wiki.deletePage(created.path);
  expect(deleted.success).toBe(true);
  expect(deleted.warning).toMatch(/index full.*log full/);
  expect(existsSync(join(vault, created.path))).toBe(false);
});

it('hides .llm-wiki when the wiki is the vault root', async () => {
  const schema = { ...DEFAULT_SCHEMA, paths: { ...DEFAULT_SCHEMA.paths, wiki: '.' } };
  const resolver = new LinkResolver('wikilink', '.');
  const root = new WikiManager(vault, schema, resolver, index, log);
  await root.createPage('Visible', 'Body');
  writeFileSync(join(vault, '.llm-wiki/private.md'), 'needle');

  expect(root.listWikiFiles().join()).not.toContain('.llm-wiki');
  const options = { maxResults: 10, wikiDir: vault };
  expect(await new SimpleProvider().search('needle', options)).toEqual([]);
  expect(JSON.stringify(await handleLint({}, vault, schema, resolver))).not.toContain('.llm-wiki');
  await expect(root.readPage({ path: '.llm-wiki/private.md' })).rejects.toThrow();
});
