import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_SCHEMA } from '../../src/config/types.js';
import { IndexManager } from '../../src/core/index-manager.js';
import { LinkResolver } from '../../src/core/link-resolver.js';
import { LogManager } from '../../src/core/log-manager.js';
import { WikiManager } from '../../src/core/wiki-manager.js';
import { QmdProvider } from '../../src/search/qmd-provider.js';
import { handleLint } from '../../src/tools/lint.js';
import { handleSearch } from '../../src/tools/search.js';

const START = '<!-- llm-wiki:index:start -->';
const END = '<!-- llm-wiki:index:end -->';
const fixtures = join(import.meta.dirname, '../fixtures');
const links = new LinkResolver('wikilink', 'wiki');
const entry = { title: 'A', path: 'wiki/a.md', pageType: 'concept', summary: 'first' };
let vault: string;
let index: IndexManager;

const path = () => join(vault, 'index.md');
const file = () => readFileSync(path(), 'utf8');
const backups = () => readdirSync(vault).filter((f) => f.startsWith('index.md.bak'));

beforeEach(() => {
  mkdirSync(fixtures, { recursive: true });
  vault = mkdtempSync(join(fixtures, 'index-'));
  index = new IndexManager(vault, links);
});

afterEach(() => {
  rmSync(vault, { recursive: true, force: true });
});

it('writes only between the markers', async () => {
  const before = '# My index\r\n\r\nIntro with [[A]].\r\n- [[Hand]] — note\r\n';
  const after = '\r\n## Sources\r\n\r\n- plain bullet\r\n';
  writeFileSync(path(), `${before}${START}\r\n${END}\r\n${after}`);
  await index.addEntry(entry);
  expect(file().startsWith(`${before}${START}\r\n`)).toBe(true);
  expect(file().endsWith(`${END}\r\n${after}`)).toBe(true);
  expect(await index.read()).toEqual([entry]);
  await index.removeEntry(entry.path);
  expect(file()).toBe(`${before}${START}\r\n${END}\r\n${after}`);
  expect(backups()).toEqual([]);
});

it('moves only generated lines into the block on the first write', async () => {
  const original = [
    '# Wiki Index',
    '',
    'My own paragraph.',
    '',
    '## Concepts',
    '',
    '- [[A]] — first <!-- path: wiki/a.md -->',
    '',
    '## Reading list',
    '',
    '- a plain bullet',
    '- [a book](https://example.com) worth reading',
    '',
  ].join('\n');
  writeFileSync(path(), original);
  await index.addEntry({ ...entry, title: 'B', path: 'wiki/b.md', summary: 'second' });
  expect(file()).toBe(
    [
      '# Wiki Index',
      '',
      'My own paragraph.',
      '',
      START,
      '',
      '## Concepts',
      '',
      '- [[A]] — first <!-- path: wiki/a.md -->',
      '- [[B]] — second <!-- path: wiki/b.md -->',
      '',
      END,
      '',
      '## Reading list',
      '',
      '- a plain bullet',
      '- [a book](https://example.com) worth reading',
      '',
    ].join('\n'),
  );
  expect(backups()).toEqual(['index.md.bak']);
  expect(readFileSync(join(vault, 'index.md.bak'), 'utf8')).toBe(original);
});

it('does not overwrite an older backup when it adds the markers', async () => {
  writeFileSync(join(vault, 'index.md.bak'), 'older');
  writeFileSync(path(), '# Wiki Index\n\nmine\n');
  await index.addEntry(entry);
  expect(readFileSync(join(vault, 'index.md.bak'), 'utf8')).toBe('older');
  expect(backups()).toHaveLength(2);
});

describe.each([
  ['an end only', `${END}\n`],
  ['a start only', `${START}\n`],
  ['reversed', `${END}\n${START}\n`],
  ['two blocks', `${START}\n${END}\n${START}\n${END}\n`],
])('markers: %s', (_, content) => {
  it('are refused and the file is kept', async () => {
    writeFileSync(path(), content);
    await expect(index.addEntry(entry)).rejects.toThrow('llm-wiki:index');
    expect(file()).toBe(content);
  });
});

it('replaces the entry with the same path', async () => {
  await index.addEntry(entry);
  await index.addEntry({ ...entry, summary: 'again' });
  expect(await index.read()).toEqual([{ ...entry, summary: 'again' }]);
});

it('treats index.md and log.md as index and log when the wiki is the vault root', async () => {
  const schema = { ...DEFAULT_SCHEMA, paths: { ...DEFAULT_SCHEMA.paths, wiki: '.' } };
  writeFileSync(join(vault, '.wiki-schema.yaml'), 'paths:\n  wiki: .\n');
  const rootLinks = new LinkResolver('wikilink', '.');
  const rootIndex = new IndexManager(vault, rootLinks);
  const wiki = new WikiManager(vault, schema, rootLinks, rootIndex, new LogManager(vault));
  expect((await wiki.createPage('Page', 'one')).path).toBe('page.md');
  expect(wiki.listWikiFiles()).toEqual(['page.md']);
  await wiki.updatePage('page.md', 'two');
  expect((await rootIndex.read())[0].summary).toBe('two');
  expect((await wiki.createPage('Other', 'x', undefined, 'other.md')).success).toBe(true);
  await expect(wiki.readPage({ path: 'index.md' })).rejects.toThrow();
  await expect(wiki.deletePage('log.md')).rejects.toThrow();
  await expect(wiki.createPage('Log', 'x', undefined, 'Log.md')).rejects.toThrow();
  rmSync(join(vault, 'index.md'));
  await expect(wiki.createPage('Index', 'x')).rejects.toThrow();

  await wiki.createPage('Page two', 'x');
  writeFileSync(join(vault, 'log.md'), '# Log\n\ntwo\n');
  const provider = new QmdProvider(async () =>
    JSON.stringify([{ file: 'log.md' }, { file: 'page.md' }]),
  );
  const found = await handleSearch({ query: 'two' }, provider, vault, '.');
  expect(found.results.map((r) => r.path)).toEqual(['page.md', 'page-two.md']);

  rmSync(join(vault, 'page-two.md'));
  const report = await handleLint(vault, schema, rootLinks);
  expect(report.stale_index_entries).toContain('Page two');
  await expect(wiki.createPage('Log', 'x', undefined, 'log.md')).rejects.toThrow();
});

const entryA = { title: 'A', path: 'wiki/a.md', pageType: 'concept', summary: 'a' };
const lineA = '- [[a|A]] — a <!-- path: wiki/a.md -->';
const indexFile = () => join(vault, 'index.md');
const manager = () => new IndexManager(vault, new LinkResolver('wikilink', 'wiki'));

it('moves a generated line that has an empty summary', async () => {
  writeFileSync(indexFile(), '## Concepts\n\n- [[Empty]] —  <!-- path: wiki/empty.md -->\n');
  await manager().addEntry(entryA);
  expect((await manager().read()).map((e) => e.title)).toEqual(['Empty', 'A']);
});

it('leaves fenced examples alone, including fenced markers', async () => {
  const example = [
    '```',
    '<!-- llm-wiki:index:start -->',
    '## Concepts',
    '- [[x|X]] — example <!-- path: wiki/x.md -->',
    '<!-- llm-wiki:index:end -->',
    '```',
  ].join('\n');
  writeFileSync(indexFile(), `${example}\n\n${START}\n\n## Concepts\n\n${lineA}\n\n${END}\n`);
  await manager().addEntry(entryA);
  await manager().addEntry({ ...entryA, summary: 'b' });
  expect(readFileSync(indexFile(), 'utf8')).toContain(example);
  expect(await manager().read()).toEqual([{ ...entryA, summary: 'b' }]);
});

it('keeps a BOM, blank lines and a missing final newline outside the block', async () => {
  const block = `<!-- llm-wiki:index:start -->\r\n<!-- llm-wiki:index:end -->`;
  writeFileSync(indexFile(), `\uFEFF${block}`);
  await manager().addEntry(entryA);
  const written = readFileSync(indexFile(), 'utf8');
  expect(written.startsWith('\uFEFF<!--')).toBe(true);
  expect(written.endsWith('end -->')).toBe(true);

  writeFileSync(indexFile(), `## Mine\n\na\n\n\nb\n${lineA}\n`);
  await manager().addEntry(entryA);
  expect(readFileSync(indexFile(), 'utf8')).toContain('a\n\n\nb');
});

it('refuses to rewrite an index that is not valid UTF-8', async () => {
  const bytes = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]);
  writeFileSync(indexFile(), bytes);
  await expect(manager().addEntry(entryA)).rejects.toThrow('UTF-8');
  expect(readFileSync(indexFile())).toEqual(bytes);
});

it('keeps a summary on one line and drops old duplicates on update', async () => {
  writeFileSync(indexFile(), `## Concepts\n\n${lineA}\n${lineA}\n`);
  await manager().updateEntry('wiki/a.md', { summary: 'x\n<!-- llm-wiki:index:end -->' }, entryA);
  expect(await manager().read()).toHaveLength(1);
  await manager().addEntry(entryA);
});

it('does not read inline code with backticks as a fence', async () => {
  const block = `${START}\n\n## Concepts\n\n${lineA}\n\n${END}`;
  writeFileSync(indexFile(), '```npm i``` installs it\n\n' + block + '\n\n```sh\nls\n```\n');
  await manager().addEntry({ ...entryA, path: 'wiki/n.md', title: 'N' });
  expect((await manager().read()).map((e) => e.title)).toEqual(['a', 'N']);
});

it('refuses to write when the only markers are inside a fence', async () => {
  const text = `\`\`\`\n\n${START}\n${lineA}\n${END}\n\n\`\`\`\nexample\n\`\`\`\n`;
  writeFileSync(indexFile(), text);
  await expect(manager().addEntry(entryA)).rejects.toThrow('markers');
  expect(readFileSync(indexFile(), 'utf8')).toBe(text);
});
