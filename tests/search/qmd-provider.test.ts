import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { QmdProvider } from '../../src/search/qmd-provider.js';

const TEST_DIR = join(import.meta.dirname, '../fixtures/qmd-test');
const WIKI_DIR = join(TEST_DIR, 'wiki');
const options = { maxResults: 5, wikiDir: WIKI_DIR };

/** Creates a provider whose qmd command returns the given files. */
function withResults(...files: string[]) {
  const results = files.map((file) => ({
    file,
    title: 'file-name',
    score: 0.5,
    snippet: '@@ -4,2 @@ (3 before, 0 after)\n\nFrom qmd.',
  }));
  return new QmdProvider(async () => JSON.stringify(results));
}

beforeEach(() => {
  mkdirSync(join(WIKI_DIR, 'topics'), { recursive: true });
  writeFileSync(join(WIKI_DIR, 'topics/page.md'), '---\ntitle: My Page\n---\nSoftmax.');
  writeFileSync(join(TEST_DIR, 'outside.md'), 'Softmax.');
});
afterEach(() => {
  rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('QmdProvider', () => {
  it('returns only existing pages of this wiki, relative to the wiki folder', async () => {
    const provider = withResults(
      '../outside.md',
      './topics/deleted.md',
      'qmd://other/page.md',
      './topics/page.md',
      join(WIKI_DIR, 'topics/page.md'),
    );
    const page = { path: 'topics/page.md', title: 'My Page', snippet: 'From qmd.', score: 1 };
    expect(await provider.search('softmax', options)).toEqual([page]);
    expect(await provider.search('softmax', { ...options, maxResults: 1 })).toEqual([page]);
  });

  it('merges in pages that qmd has not indexed yet, by rank', async () => {
    writeFileSync(join(WIKI_DIR, 'new.md'), '---\ntitle: Softmax\n---\nNew.');
    writeFileSync(join(WIKI_DIR, 'old.md'), 'Softmax softmax.');
    const provider = withResults('./topics/page.md', './old.md');
    const search = async (maxResults: number) =>
      (await provider.search('softmax', { ...options, maxResults })).map((r) => [r.path, r.score]);
    const merged = [
      ['topics/page.md', 1],
      ['new.md', 1],
      ['old.md', 0.5],
    ];
    expect(await search(5)).toEqual(merged);
    expect(await search(2)).toEqual(merged.slice(0, 2));
  });

  it.each([
    ['finds nothing in this wiki', withResults('../outside.md')],
    ['fails', new QmdProvider(() => Promise.reject(new Error('qmd failed')))],
    ['prints something else', new QmdProvider(async () => 'No results found.')],
  ])('uses simple search when qmd %s', async (_name, provider) => {
    const results = await provider.search('softmax', options);
    expect(results.map((r) => [r.path, r.snippet])).toEqual([['topics/page.md', 'Softmax.']]);
  });

  it('lists a page once when qmd spells its name differently', async ({ skip }) => {
    // Only case-insensitive filesystems (macOS, Windows) resolve the old spelling
    skip(!existsSync(join(WIKI_DIR, 'topics/PAGE.md')));
    const results = await withResults('./topics/PAGE.md').search('softmax', options);
    expect(results.map((r) => r.path)).toEqual(['topics/page.md']);
  });

  it('filters by tags and type, and finds matches far down in the qmd results', async () => {
    writeFileSync(join(WIKI_DIR, 'match.md'), '---\ntype: Concept\ntags: [ISP]\n---\nOther.');
    writeFileSync(join(WIKI_DIR, 'broken.md'), '---\ntags: [isp\n---\nSoftmax.');
    const files = ['./broken.md', ...Array<string>(500).fill('./topics/page.md'), './match.md'];
    // Like qmd, return no more results than the given limit
    const provider = new QmdProvider(async (args) => {
      const limit = Number(args[args.indexOf('-n') + 1]);
      return JSON.stringify(files.slice(0, limit).map((file) => ({ file })));
    });
    const search = async (filters: { tags?: string[]; type?: string }) =>
      (await provider.search('softmax', { ...options, maxResults: 1, ...filters })).map(
        (r) => r.path,
      );
    expect(await search({ tags: ['isp'] })).toEqual(['match.md']);
    expect(await search({ type: 'concept' })).toEqual(['match.md']);
    expect(await search({ tags: ['isp'], type: 'source' })).toEqual([]);
  });

  it('passes the query as one argument, even when it looks like an option', async () => {
    let args: string[] = [];
    const provider = new QmdProvider(async (a) => {
      args = a;
      return '[]';
    });
    await provider.search('--help me', options);
    expect(args.slice(-2)).toEqual(['--', '--help me']);
  });
});
