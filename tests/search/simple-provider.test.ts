import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { SimpleProvider } from '../../src/search/simple-provider.js';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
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
      writePage('c-title.md', 'title: FreeRADIUS');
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

    it('ranks a tag match above body matches of every term', async () => {
      writePage('a.md', 'title: A', 'red blue green gold '.repeat(4));
      writePage('b.md', 'title: B\ntags: [red]');
      expect(await searchPaths('red blue green gold')).toEqual(['b.md', 'a.md']);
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
  });
});
