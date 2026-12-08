import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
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
    const page = { path: 'topics/page.md', title: 'My Page', snippet: 'From qmd.', score: 0.5 };
    expect(await provider.search('softmax', options)).toEqual([page, page]);
    expect(await provider.search('softmax', { ...options, maxResults: 1 })).toEqual([page]);
  });

  it.each([
    ['finds nothing in this wiki', withResults('../outside.md')],
    ['fails', new QmdProvider(() => Promise.reject(new Error('qmd failed')))],
    ['prints something else', new QmdProvider(async () => 'No results found.')],
  ])('uses simple search when qmd %s', async (_name, provider) => {
    const results = await provider.search('softmax', options);
    expect(results.map((r) => [r.path, r.snippet])).toEqual([['topics/page.md', 'Softmax.']]);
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
