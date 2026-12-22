import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { SimpleProvider } from '../../src/search/simple-provider.js';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const TEST_DIR = join(import.meta.dirname, '../fixtures/search-test/wiki');

beforeEach(() => {
  mkdirSync(TEST_DIR, { recursive: true });

  writeFileSync(
    join(TEST_DIR, 'attention.md'),
    `---
title: Attention Mechanism
---

# Attention Mechanism

Attention allows the model to focus on relevant parts of the input sequence.
It is a key component of the Transformer architecture.`,
    'utf-8',
  );

  writeFileSync(
    join(TEST_DIR, 'transformer.md'),
    `---
title: Transformer Architecture
---

# Transformer Architecture

The Transformer uses self-attention and feed-forward layers.
It was introduced in the paper "Attention Is All You Need".`,
    'utf-8',
  );

  writeFileSync(
    join(TEST_DIR, 'bert.md'),
    `---
title: BERT
---

# BERT

Bidirectional Encoder Representations from Transformers.
BERT uses masked language modeling for pre-training.`,
    'utf-8',
  );
});

afterEach(() => {
  rmSync(join(TEST_DIR, '..'), { recursive: true, force: true });
});

describe('SimpleProvider', () => {
  const provider = new SimpleProvider();

  it('is always available', async () => {
    expect(await provider.available()).toBe(true);
  });

  it('searches for a term and returns ranked results', async () => {
    const results = await provider.search('attention', {
      maxResults: 10,
      wikiDir: TEST_DIR,
    });

    expect(results.length).toBeGreaterThanOrEqual(2);
    expect(results[0].title).toBe('Attention Mechanism');
  });

  it('respects maxResults', async () => {
    const results = await provider.search('transformer', {
      maxResults: 1,
      wikiDir: TEST_DIR,
    });
    expect(results).toHaveLength(1);
  });

  it('returns empty for no matches', async () => {
    const results = await provider.search('quantum computing', {
      maxResults: 10,
      wikiDir: TEST_DIR,
    });
    expect(results).toHaveLength(0);
  });

  describe('tags and ranking', () => {
    const writePage = (path: string, frontmatter: string, body = 'Nothing here.') =>
      writeFileSync(join(TEST_DIR, path), `---\n${frontmatter}\n---\n\n${body}\n`, 'utf-8');
    const search = (query: string) => provider.search(query, { maxResults: 10, wikiDir: TEST_DIR });
    const searchPaths = async (query: string) => (await search(query)).map((r) => r.path);

    it.each([
      ['a list', 'tags: [isp, FreeRADIUS]'],
      ['a string', 'tags: isp, freeradius'],
      ['a list with other values', 'tags: [null, 2026, 2026-01-01, { a: b }, freeradius]'],
    ])('finds a term that is only in tags given as %s', async (_, tags) => {
      writePage('tagged.md', `title: Tagged\n${tags}`);
      expect(await searchPaths('radius')).toEqual(['tagged.md']);
    });

    it('finds a numeric tag', async () => {
      writePage('tagged.md', 'title: Tagged\ntags: [2026]');
      expect(await searchPaths('2026')).toEqual(['tagged.md']);
    });

    it.each([
      ['missing', 'title: Radius'],
      ['empty', 'title: Radius\ntags:'],
      ['an object', 'title: Radius\ntags: { a: b }'],
      ['invalid YAML', 'title: Radius\ntags: [a'],
    ])('does not fail when tags are %s', async (_, frontmatter) => {
      writePage('page.md', frontmatter);
      expect(await searchPaths('radius')).toEqual(['page.md']);
    });

    it('ranks title, then tag, then body matches, however often the body repeats', async () => {
      writePage('a-body.md', 'title: Body', 'radius '.repeat(50));
      writePage('b-tag.md', 'title: Tag\ntags: [radius]');
      writePage('c-title.md', 'title: Radius');
      expect(await searchPaths('radius')).toEqual(['c-title.md', 'b-tag.md', 'a-body.md']);
    });

    it('does not cap scores, so strong matches do not tie', async () => {
      writePage('a.md', 'title: Radius', 'radius '.repeat(5));
      writePage('b.md', 'title: Radius', 'radius '.repeat(20));
      const results = await search('radius');
      expect(results.map((r) => r.path)).toEqual(['b.md', 'a.md']);
      expect(results[1].score).toBeGreaterThan(1);
      expect(results[0].score).toBeGreaterThan(results[1].score);
    });

    it('orders equal scores by path', async () => {
      // Folder listing puts a/page.md before a-b.md, but "-" sorts before "/"
      mkdirSync(join(TEST_DIR, 'a'));
      for (const path of ['b.md', 'a/page.md', 'a-b.md', 'Z.md']) {
        writePage(path, 'title: Radius');
      }
      expect(await searchPaths('radius')).toEqual(['Z.md', 'a-b.md', 'a/page.md', 'b.md']);
    });

    it('ranks body matches of every term above a tag match of one term', async () => {
      writePage('a.md', 'title: A', 'red blue green gold '.repeat(4));
      writePage('b.md', 'title: B\ntags: [red]');
      expect(await searchPaths('red blue green gold')).toEqual(['a.md', 'b.md']);
    });

    it('ties pages whose term counts are swapped', async () => {
      writePage('a.md', 'title: red', 'red red blue');
      writePage('b.md', 'title: red', 'red blue blue');
      expect(await searchPaths('red blue')).toEqual(['a.md', 'b.md']);
    });

    it('ties pages whose counts for four terms are permuted', async () => {
      const body = (counts: number[]) =>
        ['red', 'blue', 'green', 'gold'].map((term, i) => `${term} `.repeat(counts[i])).join('');
      writePage('a.md', 'title: X', body([255, 1, 2, 14]));
      writePage('b.md', 'title: X', body([14, 2, 1, 255]));
      expect(await searchPaths('red blue green gold')).toEqual(['a.md', 'b.md']);
    });

    it('does not tie large counts that differ by one', async () => {
      writePage('a.md', 'title: X', 'red '.repeat(31795));
      writePage('b.md', 'title: X', 'red '.repeat(31796));
      expect(await searchPaths('red')).toEqual(['b.md', 'a.md']);
    });

    it('ranks a heading match above a plain body match, but ignores comments in code', async () => {
      writePage('a-body.md', 'title: A', 'Intro\n\nThe radius setup.');
      writePage('b-code.md', 'title: B', '```sh\n# radius setup\n```');
      writePage('c-heading.md', 'title: C', '## Radius\n\nThe other setup.');
      expect((await searchPaths('radius'))[0]).toBe('c-heading.md');
      const [, second, third] = await search('radius');
      expect(second.score / third.score).toBeLessThan(1.5);
    });

    it('gives a rare term more weight than a common one', async () => {
      for (let i = 0; i < 5; i++) writePage(`common${i}.md`, 'title: X', 'server '.repeat(9));
      writePage('rare.md', 'title: X', 'kerberos and other words');
      expect((await searchPaths('server kerberos'))[0]).toBe('rare.md');
    });

    it.each([
      ['title', (word: string, rest: string) => [`title: ${word}${rest}`, 'Nothing.']],
      ['tags', (word: string) => [`title: X\ntags: [${word}]`, 'Nothing.']],
      ['headings', (word: string, rest: string) => ['title: X', `# ${word}${rest}`]],
      ['body', (word: string, rest: string) => ['title: X', `${word}${rest}`]],
    ])('ranks a whole word above part of a word in %s', async (_, page) => {
      const [front, body] = page('freeradius', '');
      writePage('a-part.md', front, body);
      // The exact page is at a disadvantage: the word is once in a very long text
      const [exactFront, exactBody] = page('radius', ' filler'.repeat(2000));
      writePage('b-word.md', exactFront, exactBody);
      expect(await searchPaths('radius')).toEqual(['b-word.md', 'a-part.md']);
    });

    it('never ranks many partial body matches above one whole word', async () => {
      writePage('a-part.md', 'title: X', 'freeradius '.repeat(5000));
      writePage('b-word.md', 'title: X', `radius${' filler'.repeat(5000)}`);
      expect(await searchPaths('radius')).toEqual(['b-word.md', 'a-part.md']);
    });

    it.each([
      ['C++', 'Written in C++.'],
      ['.*(', 'Matches .*( here.'],
      ['路由', '家用路由器配置'],
      ['ПРИВЕТ', 'привет, мир'],
      ['हिन्दी', 'यह हिन्दी है'],
      ['cafe\u0301', 'The caf\u00e9.'],
      ['(radius)', 'Uses radius.'],
    ])('finds %s', async (query, body) => {
      writePage('page.md', 'title: X', body);
      const [result] = await search(query);
      expect(result.path).toBe('page.md');
      expect(result.snippet).toBe(body.normalize('NFC'));
    });

    it('ignores term order, letter case and repeated terms', async () => {
      writePage('a.md', 'title: Red', 'red blue green');
      writePage('b.md', 'title: Blue', 'blue gold red red');
      writePage('c.md', 'title: Green', 'evergreen gold bluebird');
      const expected = await search('red blue green gold');
      expect(await search('Gold green BLUE red')).toEqual(expected);
      expect(await search('gold red green red blue')).toEqual(expected);
    });

    it('shows the most relevant term in the snippet', async () => {
      writePage('page.md', 'title: X', `The start. ${'the word '.repeat(50)}then Kerberos.`);
      writePage('other.md', 'title: Y', 'the');
      const [result] = await search('the kerberos');
      expect(result.path).toBe('page.md');
      expect(result.snippet).toContain('then Kerberos.');
    });

    it('shows the start of the body when only the title matches', async () => {
      writePage('page.md', 'title: Radius', 'About something else.');
      expect((await search('radius'))[0].snippet).toBe('About something else.');
    });

    it('skips a page that cannot be read', async ({ skip }) => {
      skip(process.platform === 'win32' || process.getuid?.() === 0);
      writePage('a.md', 'title: Radius');
      writePage('b.md', 'title: Radius');
      chmodSync(join(TEST_DIR, 'a.md'), 0);
      expect(await searchPaths('radius')).toEqual(['b.md']);
    });

    it('does not treat a rare word as common because it is part of other words', async () => {
      writePage('art.md', 'title: Art', 'About paintings.');
      for (let i = 0; i < 8; i++) {
        writePage(`server${i}.md`, `title: Server ${i}`, 'Start the party.');
      }
      expect((await searchPaths('art server'))[0]).toBe('art.md');
    });

    it('ranks one whole word in a long body above partial matches in every field', async () => {
      const partial = 'title: FreeRADIUS\ntags: [freeradius]';
      writePage('a-part.md', partial, `# FreeRADIUS\n\n${'freeradius '.repeat(500)}`);
      writePage('b-body.md', 'title: B', `radius${' filler'.repeat(20_000)}`);
      expect(await searchPaths('radius')).toEqual(['b-body.md', 'a-part.md']);
    });

    it('finds a whole word right after an emoji', async () => {
      writePage('a-part.md', 'title: X', 'freeradius');
      writePage('b-word.md', 'title: X', `⚠️radius${' filler'.repeat(500)}`);
      expect(await searchPaths('radius')).toEqual(['b-word.md', 'a-part.md']);
    });

    it('accepts a very long term', async () => {
      const word = 'a'.repeat(40_000);
      writePage('page.md', 'title: X', word);
      expect(await searchPaths(word)).toEqual(['page.md']);
      expect(await searchPaths(`${word}b`)).toEqual([]);
    });

    it('limits the number of terms in the same way for every term order', async () => {
      const words = Array.from({ length: 200 }, (_, i) => `word${i + 100}`);
      words.forEach((word, i) => writePage(`${i}.md`, 'title: X', word));
      const paths = async (terms: string[]) =>
        (await provider.search(terms.join(' '), { maxResults: 500, wikiDir: TEST_DIR })).map(
          (r) => r.path,
        );
      const found = await paths(words);
      expect(found).toHaveLength(64);
      expect(await paths([...words].reverse())).toEqual(found);
    });

    it.each([
      ['many fence lines', '```js\n'.repeat(100_000)],
      ['one long run of backticks', '`'.repeat(600_000)],
      ['a long heading with a lone CR', `# ${' '.repeat(100_000)}\r x`],
      ['a long heading with a line separator', `# ${' '.repeat(100_000)}\u2028 x`],
      ['a long run of backticks with a lone CR', `${'`'.repeat(100_000)}\r x`],
      [
        'many runs of different lengths',
        Array.from({ length: 1000 }, (_, i) => '`'.repeat(i)).join('\n'),
      ],
    ])('stays fast on a page with %s', async (_, body) => {
      writePage('page.md', 'title: Radius', body);
      const start = performance.now();
      expect(await searchPaths('radius')).toEqual(['page.md']);
      expect(performance.now() - start).toBeLessThan(2000);
    });

    it.each([
      ['a longer fence', '````md\n```\n# radius\n```\n````'],
      ['an unclosed fence', '```sh\n# radius'],
      ['a fence in a list item', '- ```sh\n  # radius\n  ```'],
    ])('does not count comments in %s as headings', async (_, code) => {
      writePage('a-code.md', 'title: X', code);
      writePage('b-heading.md', 'title: X', `# radius\n\n${'other '.repeat(20)}`);
      expect(await searchPaths('radius')).toEqual(['b-heading.md', 'a-code.md']);
    });

    it('counts headings after a closed fence in a list item', async () => {
      writePage('a-body.md', 'title: X', '- ```sh\n  ls\n  ```\n\nradius');
      writePage('b-heading.md', 'title: X', '- ```sh\n  ls\n  ```\n\n# radius');
      expect(await searchPaths('radius')).toEqual(['b-heading.md', 'a-body.md']);
    });

    it.each(['İstanbul', 'i̇stanbul', 'istanbul', 'I\u0307STANBUL'])(
      'finds İstanbul as a whole word with %s',
      async (query) => {
        writePage('a.md', 'title: X', `${'İ '.repeat(100)}then İstanbul city.`);
        writePage('b.md', 'title: X', 'i̇stanbul');
        const results = await search(query);
        expect(results.map((r) => r.path).sort()).toEqual(['a.md', 'b.md']);
        const snippet = results.find((r) => r.path === 'a.md')?.snippet;
        expect(snippet).toMatch(/^İ .*then İstanbul city\.$/);
        // 50 characters before the match, less a space at the start
        expect(snippet).toHaveLength(49 + 'İstanbul city.'.length);
      },
    );

    it('ignores the form of a Greek final sigma', async () => {
      writePage('page.md', 'title: X', 'οδος');
      expect(await searchPaths('ΟΔΟΣ')).toEqual(['page.md']);
      expect(await searchPaths('οδοσ')).toEqual(['page.md']);
    });

    it('searches symbols as they are written, but not for a variation selector', async () => {
      writePage('a.md', 'title: X', 'Warning ⚠️ here');
      writePage('b.md', 'title: X', 'Love ❤️ here');
      expect(await searchPaths('❤️')).toEqual(['b.md']);
      expect(await searchPaths('\uFE0F')).toEqual([]);
      expect(await searchPaths('❤️ warning')).toEqual(['a.md']);
    });

    describe('filters', () => {
      const filter = async (filters: { tags?: string[]; type?: string }, maxResults = 10) =>
        (await provider.search('radius', { maxResults, wikiDir: TEST_DIR, ...filters })).map(
          (r) => r.path,
        );

      beforeEach(() => {
        writePage('a.md', 'title: Radius\ntype: concept\ntags: [isp, aaa]');
        writePage('b.md', 'title: B\ntype: Source\ntags: ISP, notes', 'radius');
        writePage('c.md', 'title: Radius\ntags: { a: b }\ntype: [concept]');
        writePage('d.md', 'title: Radius\ntags: [isp');
        writeFileSync(join(TEST_DIR, 'e.md'), 'radius');
        writePage('f.md', 'title: F\ntype: 2026\ntags: [2026, ispx]', 'radius');
      });

      it.each([
        [{ tags: ['isp'] }, ['a.md', 'b.md']],
        [{ tags: ['Isp', 'AAA'] }, ['a.md']],
        [{ tags: ['notes', 'aaa'] }, []],
        [{ tags: ['2026'] }, ['f.md']],
        [{ type: 'CONCEPT' }, ['a.md']],
        [{ type: 'source', tags: ['notes'] }, ['b.md']],
        [{ type: '2026' }, ['f.md']],
      ])('keeps only pages that match %o', async (filters, expected) => {
        expect(await filter(filters)).toEqual(expected);
      });

      it('splits tags at commas only when they are one string', async () => {
        writePage('g.md', 'title: G\ntags: ["paris, france", x]', 'radius');
        expect(await filter({ tags: ['paris'] })).toEqual([]);
        expect(await filter({ tags: ['Paris, France', 'x'] })).toEqual(['g.md']);
      });

      it('ignores an empty tag list', async () => {
        expect(await filter({ tags: [] })).toHaveLength(6);
      });

      it('filters before limiting the number of results', async () => {
        expect(await filter({ type: 'source' }, 1)).toEqual(['b.md']);
      });
    });
  });
});
