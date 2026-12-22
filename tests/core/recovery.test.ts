import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_SCHEMA } from '../../src/config/types.js';
import { IndexManager } from '../../src/core/index-manager.js';
import { LinkResolver } from '../../src/core/link-resolver.js';
import { LogManager } from '../../src/core/log-manager.js';
import { WikiManager } from '../../src/core/wiki-manager.js';
import { handleLint } from '../../src/tools/lint.js';

const fixtures = join(import.meta.dirname, '../fixtures');
const links = new LinkResolver('wikilink', 'wiki');
const posixOnly = process.platform !== 'win32';
// Root ignores file permissions, so a write cannot be made to fail
const canFailWrites = posixOnly && process.getuid?.() !== 0;
let vault: string;
let index: IndexManager;
let wiki: WikiManager;

const at = (path: string) => join(vault, path);
const file = (path: string) => readFileSync(at(path), 'utf8');
const put = (path: string, text: string) => writeFileSync(at(path), text);
const page = (title: string, body: string, type = 'concept') =>
  `---\ntitle: ${title}\ntype: ${type}\n---\n\n${body}\n`;
const block = (...lines: string[]) =>
  `# Wiki Index\n\n<!-- llm-wiki:index:start -->\n\n## Concepts\n\n${lines.join('\n')}\n\n<!-- llm-wiki:index:end -->\n`;

beforeEach(() => {
  mkdirSync(fixtures, { recursive: true });
  vault = mkdtempSync(join(fixtures, 'recovery-'));
  mkdirSync(at('wiki'));
  index = new IndexManager(vault, links);
  wiki = new WikiManager(vault, DEFAULT_SCHEMA, links, index, new LogManager(vault));
});

afterEach(() => {
  rmSync(vault, { recursive: true, force: true });
});

describe('page history', () => {
  it.runIf(canFailWrites)('is not used up by writes that fail', async () => {
    mkdirSync(at('wiki/ro'));
    await wiki.createPage('A', '0', undefined, 'wiki/ro/a.md');
    for (let i = 1; i <= 20; i++) await wiki.updatePage('wiki/ro/a.md', String(i));
    const before = await wiki.pageHistory('wiki/ro/a.md');

    chmodSync(at('wiki/ro'), 0o500);
    try {
      for (let i = 0; i < 3; i++) {
        await expect(wiki.updatePage('wiki/ro/a.md', 'fails')).rejects.toThrow();
      }
    } finally {
      chmodSync(at('wiki/ro'), 0o700);
    }

    const after = await wiki.pageHistory('wiki/ro/a.md');
    expect(after).toHaveLength(21); // one copy of the current content, nothing dropped
    expect(after.slice(1)).toEqual(before);
  });

  it('is not used up by restores that change nothing', async () => {
    await wiki.createPage('A', 'first');
    await wiki.updatePage('wiki/a.md', 'second');
    await wiki.restorePage('wiki/a.md', 1);
    const before = await wiki.pageHistory('wiki/a.md');
    await wiki.restorePage('wiki/a.md', 1);
    expect(await wiki.pageHistory('wiki/a.md')).toEqual(before);
  });

  it.runIf(posixOnly)('restores a page whose name a new page could not have', async () => {
    put('wiki/What?.md', 'hand made');
    await wiki.deletePage('wiki/What?.md');
    expect((await wiki.restorePage('wiki/What?.md', 1)).success).toBe(true);
    expect(file('wiki/What?.md')).toBe('hand made');
  });

  it.runIf(posixOnly)('restores a page deleted through a linked folder', async () => {
    mkdirSync(at('wiki/real'));
    symlinkSync('real', at('wiki/ln'));
    put('wiki/real/p.md', 'body');
    await wiki.deletePage('wiki/ln/p.md');
    expect(await wiki.pageHistory('wiki/real/p.md')).toHaveLength(1);
    expect((await wiki.restorePage('wiki/ln/p.md', 1)).success).toBe(true);
    expect(file('wiki/real/p.md')).toBe('body');
  });

  it('follows the case rules of the file system', async () => {
    await wiki.createPage('A', 'first');
    await wiki.updatePage('wiki/a.md', 'second');
    let insensitive = true;
    try {
      file('wiki/A.md');
    } catch {
      insensitive = false;
    }
    expect(await wiki.pageHistory('wiki/A.md')).toHaveLength(insensitive ? 1 : 0);
    if (!insensitive) return;
    await wiki.deletePage('wiki/A.md');
    await wiki.restorePage('wiki/A.md', 1);
    expect(readdirSync(at('wiki'))).toEqual(['a.md']);
  });

  it('refuses a title that an unindexed page already uses', async () => {
    put('wiki/x.md', 'no frontmatter');
    await wiki.deletePage('wiki/x.md');
    await wiki.createPage('x', 'other', undefined, 'wiki/other.md');
    expect((await wiki.restorePage('wiki/x.md', 1)).message).toContain('wiki/other.md');
  });

  it.runIf(posixOnly)('does not follow links out of the history folder', async () => {
    await wiki.createPage('A', 'first');
    await wiki.updatePage('wiki/a.md', 'second');
    const root = at('.llm-wiki/history');
    const record = join(root, readdirSync(root)[0], '1.json');
    renameSync(record, at('record.json'));
    symlinkSync(at('record.json'), record);
    expect(await wiki.pageHistory('wiki/a.md')).toEqual([]);
    await expect(wiki.restorePage('wiki/a.md', 1)).rejects.toThrow('symlink');

    renameSync(at('.llm-wiki'), at('elsewhere'));
    symlinkSync('elsewhere', at('.llm-wiki'));
    await expect(wiki.pageHistory('wiki/a.md')).rejects.toThrow('symlink');
    await expect(wiki.purgeHistory()).rejects.toThrow('symlink');
  });
});

describe('index rebuild', () => {
  it('keeps the metadata of the entry in the block', async () => {
    put('wiki/a.md', 'Body.');
    put(
      'index.md',
      `${block('- [[Curated]] — my words <!-- path: /wiki/a.md -->')}- [[Old]] — stale <!-- path: wiki/a.md -->\n`,
    );
    await wiki.rebuildIndex(true);
    expect(await index.read()).toEqual([
      { title: 'Curated', path: 'wiki/a.md', pageType: 'concept', summary: 'my words' },
    ]);
  });

  it('matches an entry without a path comment to its page', async () => {
    put('wiki/a.md', 'Body.');
    put('index.md', block('- [[A]] — my words'));
    expect(await wiki.rebuildIndex(true)).toMatchObject({ added: [], updated: ['wiki/a.md'] });
    expect(await index.read()).toEqual([
      { title: 'A', path: 'wiki/a.md', pageType: 'concept', summary: 'my words' },
    ]);
  });

  it('does not report protocol-relative links as removed', async () => {
    put('index.md', block('- [web](//e.com/a.md) — link <!-- path: //e.com/a.md -->'));
    expect((await wiki.rebuildIndex(true)).removed).toEqual([]);
    expect(file('index.md')).toContain('//e.com/a.md');
  });

  it('keeps the old title when the frontmatter title is empty, and settles', async () => {
    put('wiki/a.md', '---\ntitle: ""\ntype: ""\n---\n\nBody.\n');
    put('wiki/b.md', '---\ntitle: "Two\\nlines "\ntype: "a  b"\n---\n\nBody.\n');
    put('index.md', block('- [[Good]] — s <!-- path: wiki/a.md -->'));
    await wiki.rebuildIndex(true);
    expect((await index.read()).map((e) => [e.title, e.pageType])).toEqual(
      expect.arrayContaining([
        ['Good', 'concept'],
        ['Two lines', 'a b'],
      ]),
    );
    expect(await wiki.rebuildIndex()).toMatchObject({ added: [], updated: [], removed: [] });
  });
});

describe('one resolver for read, lint and backlinks', () => {
  const lint = () => handleLint({}, vault, DEFAULT_SCHEMA, links);

  it('treats only real entries of an unmarked index as stale', async () => {
    put(
      'index.md',
      '# Notes\n\n- Remember to write about [[Future]]\n- **[[Gone]]** — bold entry\n',
    );
    expect((await lint()).stale_index_entries).toEqual(['Gone']);
  });

  it('follows bracket titles in page bodies, in both link forms', async () => {
    await wiki.createPage('Array [T]', 'x', undefined, 'wiki/array-t.md');
    put('wiki/one.md', 'See [[Array [T]]].');
    put('wiki/two.md', `See ${links.createLink('Array [T]')}.`);
    put('wiki/three.md', 'See [a site](wiki/nowhere.md) and [[one]] and [[two]] and [[three]].');

    const result = await lint();
    expect(result.broken_links).toEqual([]);
    expect(result.orphan_pages).toEqual([]);
    const deleted = await wiki.deletePage('wiki/array-t.md');
    expect(deleted.brokenLinks.sort()).toEqual(['wiki/one.md', 'wiki/two.md']);
  });

  it('reads a page by any name a link can use', async () => {
    mkdirSync(at('wiki/sub'));
    put('wiki/sub/x.md', 'Body.');
    for (const title of ['x', 'sub/x', 'wiki/sub/x']) {
      expect((await wiki.readPage({ title })).path).toBe('wiki/sub/x.md');
    }
    put('wiki/sub/x.md', page('Other name', 'Body.'));
    expect((await wiki.readPage({ title: 'x' })).path).toBe('wiki/sub/x.md');
    await expect(wiki.readPage({ title: 'x#' })).rejects.toThrow('Page not found');
  });
});

describe('a page reached by another spelling of its path', () => {
  const lint = () => handleLint({}, vault, DEFAULT_SCHEMA, links);

  it.runIf(posixOnly)('keeps one index entry through a linked folder', async () => {
    mkdirSync(at('wiki/real'));
    await wiki.createPage('Given', 'one', 'decision', 'wiki/real/p.md');
    symlinkSync(at('wiki/real'), at('wiki/ln'));

    await wiki.updatePage('wiki/ln/p.md', 'two');
    await wiki.restorePage('wiki/ln/p.md', 1);
    await wiki.deletePage('wiki/ln/p.md');
    expect(await index.read()).toEqual([]);
    const restored = await wiki.restorePage('wiki/real/p.md', 1);

    expect(restored.success).toBe(true);
    expect(await index.read()).toMatchObject([
      { title: 'Given', pageType: 'decision', path: 'wiki/real/p.md' },
    ]);
    expect((await lint()).stale_index_entries).toEqual([]);
  });

  it('indexes a new page under the folder name on disk', async ({ skip }) => {
    mkdirSync(at('wiki/topics'));
    skip(!existsSync(at('wiki/Topics'))); // needs a case-insensitive filesystem

    const created = await wiki.createPage('Given', 'one', 'decision', 'wiki/Topics/p.md');
    expect(created.path).toBe('wiki/topics/p.md');
    await wiki.updatePage(created.path, 'two');
    expect(await index.read()).toMatchObject([{ title: 'Given', path: 'wiki/topics/p.md' }]);
  });

  it('keeps the file name and entry when the case differs', async ({ skip }) => {
    await wiki.createPage('A', 'one', 'decision');
    skip(!existsSync(at('wiki/A.md'))); // needs a case-insensitive filesystem

    await wiki.updatePage('wiki/A.md', 'two');
    expect(readdirSync(at('wiki'))).toEqual(['a.md']);
    expect((await wiki.restorePage('wiki/A.md', 1)).success).toBe(true);
    await wiki.deletePage('wiki/A.md');
    expect(await index.read()).toEqual([]);
    await wiki.restorePage('wiki/A.md', 1);

    expect(readdirSync(at('wiki'))).toEqual(['a.md']);
    expect(await index.read()).toMatchObject([{ path: 'wiki/a.md', pageType: 'decision' }]);
  });
});

describe('an index without markers', () => {
  it.each(['- 📄 ', '- [ ] ', '- Paper: '])(
    'keeps the entry written as "%s[...]"',
    async (lead) => {
      put('wiki/x.md', 'body');
      put('index.md', `# Wiki Index\n\n${lead}[Alpha](wiki/x.md) — s\n- About [[Future]]\n`);

      expect((await index.read()).map((e) => e.title)).toEqual(['Alpha']);
      expect((await wiki.readPage({ title: 'Alpha' })).content).toBe('body');
    },
  );
});

describe('unclosed brackets', () => {
  it.each(['[x ', '[[a'])('are scanned quickly: "%s"', (text) => {
    const start = performance.now();
    links.parseLinks(text.repeat(50_000));
    expect(performance.now() - start).toBeLessThan(1000);
  });
});
