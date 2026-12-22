// tests/core/index-manager.test.ts
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { IndexManager } from '../../src/core/index-manager.js';
import { LinkResolver } from '../../src/core/link-resolver.js';
import { mkdirSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const TEST_DIR = join(import.meta.dirname, '../fixtures/index-test');

beforeEach(() => {
  mkdirSync(TEST_DIR, { recursive: true });
});

afterEach(() => {
  rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('IndexManager', () => {
  const linkResolver = new LinkResolver('wikilink', 'wiki');

  it('creates index.md and adds an entry', async () => {
    const manager = new IndexManager(TEST_DIR, linkResolver);
    await manager.addEntry({
      title: 'Attention Mechanism',
      path: 'wiki/attention-mechanism.md',
      pageType: 'concept',
      summary: 'Core mechanism for focusing on relevant input',
    });

    const content = readFileSync(join(TEST_DIR, 'index.md'), 'utf-8');
    expect(content).toContain('# Wiki Index');
    expect(content).toContain('## Concepts');
    expect(content).toContain('[[Attention Mechanism]]');
    expect(content).toContain('Core mechanism for focusing on relevant input');
  });

  it('groups entries by page type', async () => {
    const manager = new IndexManager(TEST_DIR, linkResolver);
    await manager.addEntry({
      title: 'Attention',
      path: 'wiki/attention.md',
      pageType: 'concept',
      summary: 'A concept',
    });
    await manager.addEntry({
      title: 'Vaswani',
      path: 'wiki/vaswani.md',
      pageType: 'entity',
      summary: 'A researcher',
    });

    const content = readFileSync(join(TEST_DIR, 'index.md'), 'utf-8');
    const conceptsPos = content.indexOf('## Concepts');
    const entitiesPos = content.indexOf('## Entities');
    expect(conceptsPos).toBeGreaterThan(-1);
    expect(entitiesPos).toBeGreaterThan(-1);
  });

  it('removes an entry by path', async () => {
    const manager = new IndexManager(TEST_DIR, linkResolver);
    await manager.addEntry({
      title: 'To Remove',
      path: 'wiki/to-remove.md',
      pageType: 'concept',
      summary: 'Will be removed',
    });
    await manager.removeEntry('wiki/to-remove.md');

    const content = readFileSync(join(TEST_DIR, 'index.md'), 'utf-8');
    expect(content).not.toContain('To Remove');
  });

  it('reads all entries', async () => {
    const manager = new IndexManager(TEST_DIR, linkResolver);
    await manager.addEntry({
      title: 'Page A',
      path: 'wiki/page-a.md',
      pageType: 'source',
      summary: 'Summary A',
    });
    await manager.addEntry({
      title: 'Page B',
      path: 'wiki/page-b.md',
      pageType: 'concept',
      summary: 'Summary B',
    });

    const entries = await manager.read();
    expect(entries).toHaveLength(2);
    expect(entries[0].title).toBe('Page A');
    expect(entries[1].title).toBe('Page B');
  });

  it('keeps custom page types in their own section', async () => {
    const manager = new IndexManager(TEST_DIR, linkResolver);
    const entries = [
      { title: 'Use SQLite', path: 'wiki/use-sqlite.md', pageType: 'decision', summary: 'Why.' },
      { title: 'Misc', path: 'wiki/misc.md', pageType: 'other', summary: '' },
    ];
    for (const entry of entries) await manager.addEntry(entry);

    const content = readFileSync(join(TEST_DIR, 'index.md'), 'utf-8');
    expect(content.match(/^## .+$/gm)).toEqual(['## Decision', '## Other']);
    expect(await manager.read()).toEqual(entries);
  });

  it.each(['wikilink', 'markdown'] as const)(
    'does not change dashes and # when the %s index is saved again',
    async (linkStyle) => {
      const manager = new IndexManager(TEST_DIR, new LinkResolver(linkStyle, 'wiki'));
      const entry = {
        title: 'Paris — Notes',
        path: 'wiki/paris#1.md',
        pageType: 'concept',
        summary: 'City — capital <!-- path: x -->',
      };
      await manager.addEntry(entry);
      await manager.rebuild(await manager.read());
      await manager.rebuild(await manager.read());
      expect(await manager.read()).toEqual([entry]);
      if (linkStyle === 'markdown') {
        expect(readFileSync(join(TEST_DIR, 'index.md'), 'utf-8')).toContain('(wiki/paris%231.md)');
      }
    },
  );

  it('keeps entries with unusual titles or hand-written text', async () => {
    const manager = new IndexManager(TEST_DIR, linkResolver);
    writeFileSync(
      join(TEST_DIR, 'index.md'),
      '# Wiki Index\n\n## Concepts\n\n- [[Arrays [1]]] — A. <!-- path: wiki/arrays-1.md -->\n- See [[By hand]] for more\n',
    );
    await manager.addEntry({
      title: 'Odd type',
      path: 'wiki/odd.md',
      pageType: 'constructor',
      summary: '',
    });
    expect((await manager.read()).map((e) => [e.path, e.pageType, e.summary])).toEqual([
      ['wiki/arrays-1.md', 'concept', 'A.'],
      ['wiki/odd.md', 'constructor', ''],
    ]);
    expect(readFileSync(join(TEST_DIR, 'index.md'), 'utf-8')).toContain(
      '- See [[By hand]] for more',
    );
  });

  it.each(['wikilink', 'markdown'] as const)(
    'keeps titles with special characters when the %s index is saved again',
    async (linkStyle) => {
      const manager = new IndexManager(TEST_DIR, new LinkResolver(linkStyle, 'wiki'));
      const titles = ['Array[0]', 'A | B', 'a]b', '[x', 'C:\\dir', 'C:\\[x]\\', 'Plain'];
      const entries = titles.map((title, i) => ({
        title,
        path: `wiki/${i}.md`,
        pageType: 'concept',
        summary: 'See [[Other]] and [x](y.md)',
      }));
      for (const entry of entries) await manager.addEntry(entry);
      await manager.rebuild(await manager.read());
      expect(await manager.read()).toEqual(entries);
    },
  );

  it('repairs entries that older versions wrote without escaping', async () => {
    writeFileSync(
      join(TEST_DIR, 'index.md'),
      '## Concepts\n- [[Array[0]]] — A. <!-- path: wiki/a.md -->\n- [Map[x]](wiki/b.md) — B. <!-- path: wiki/b.md -->\n',
    );
    const manager = new IndexManager(TEST_DIR, linkResolver);
    expect((await manager.read()).map((e) => [e.title, e.path, e.summary])).toEqual([
      ['Array[0]', 'wiki/a.md', 'A.'],
      ['Map[x]', 'wiki/b.md', 'B.'],
    ]);
  });

  it('writes a title with a line break on one line', async () => {
    const manager = new IndexManager(TEST_DIR, linkResolver);
    await manager.addEntry({
      title: 'A\nB',
      path: 'wiki/a-b.md',
      pageType: 'concept',
      summary: '',
    });
    expect((await manager.read()).map((e) => e.title)).toEqual(['A B']);
  });

  it.each(['wikilink', 'markdown'] as const)(
    'keeps hand-written web links across rewrites (%s)',
    async (linkStyle) => {
      writeFileSync(
        join(TEST_DIR, 'index.md'),
        '# Wiki Index\n\n- [web](https://e.com/x)\n- [Foo](https://e.com/Foo_(bar)) — parens\n',
      );
      const manager = new IndexManager(TEST_DIR, new LinkResolver(linkStyle, 'wiki'));
      for (const title of ['One', 'Two']) {
        await manager.addEntry({
          title,
          path: `wiki/${title}.md`,
          pageType: 'concept',
          summary: title,
        });
      }

      const content = readFileSync(join(TEST_DIR, 'index.md'), 'utf-8');
      expect(content).toContain(
        '- [web](https://e.com/x)\n- [Foo](https://e.com/Foo_(bar)) — parens\n',
      );
    },
  );

  it.each(['https://e.com/a_(b_(c))', 'https://e.com/a(b', 'wiki/a(b.md'])(
    'keeps an entry whose address has unusual parentheses: %s',
    async (url) => {
      writeFileSync(join(TEST_DIR, 'index.md'), `# Wiki Index\n\n- [Odd](${url}) — odd\n`);
      const manager = new IndexManager(TEST_DIR, linkResolver);
      const odd = expect.objectContaining({ path: url, summary: 'odd' });
      expect(await manager.read()).toContainEqual(odd);
      await manager.addEntry({
        title: 'One',
        path: 'wiki/one.md',
        pageType: 'concept',
        summary: 'One',
      });

      expect(readFileSync(join(TEST_DIR, 'index.md'), 'utf-8')).toContain(
        `- [Odd](${url}) — odd\n`,
      );
    },
  );
});
