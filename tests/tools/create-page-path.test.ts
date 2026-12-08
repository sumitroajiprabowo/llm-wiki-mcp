import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { handleCreatePage } from '../../src/tools/create-page.js';
import { handleDeletePage } from '../../src/tools/delete-page.js';
import { handleIngest } from '../../src/tools/ingest.js';
import { handleLint } from '../../src/tools/lint.js';
import { handleReadPage } from '../../src/tools/read-page.js';
import { SimpleProvider } from '../../src/search/simple-provider.js';
import { WikiManager } from '../../src/core/wiki-manager.js';
import { LinkResolver } from '../../src/core/link-resolver.js';
import { IndexManager } from '../../src/core/index-manager.js';
import { LogManager } from '../../src/core/log-manager.js';
import { DEFAULT_SCHEMA } from '../../src/config/types.js';

const TEST_DIR = join(import.meta.dirname, '../fixtures/create-page-path-test');
const PATH = 'wiki/topics/ml/attention.md';

function createServices(linkStyle: 'wikilink' | 'markdown' = 'wikilink') {
  const linkResolver = new LinkResolver(linkStyle, 'wiki');
  const indexManager = new IndexManager(TEST_DIR, linkResolver);
  const wikiManager = new WikiManager(
    TEST_DIR,
    DEFAULT_SCHEMA,
    linkResolver,
    indexManager,
    new LogManager(TEST_DIR),
  );
  return { wikiManager, linkResolver, indexManager };
}

const page = (title: string, body = 'Body.') =>
  `---\ntitle: ${title}\ntype: concept\n---\n\n${body}`;

beforeEach(() => {
  mkdirSync(join(TEST_DIR, 'wiki'), { recursive: true });
});
afterEach(() => {
  rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('wiki_create_page with path', () => {
  it('makes a page in a subfolder visible to every tool', async () => {
    const { wikiManager, linkResolver, indexManager } = createServices();
    const created = await handleCreatePage(
      {
        title: 'Attention Mechanism',
        content: page('Attention Mechanism', 'Softmax.'),
        path: PATH,
      },
      wikiManager,
    );
    expect(created).toMatchObject({ success: true, path: PATH });
    await handleCreatePage(
      { title: 'Intro', content: page('Intro', '[[Attention Mechanism]]') },
      wikiManager,
    );

    expect((await handleReadPage({ title: 'attention mechanism' }, wikiManager)).path).toBe(PATH);
    expect((await indexManager.read()).map((e) => e.path)).toContain(PATH);

    const results = await new SimpleProvider().search('softmax', {
      maxResults: 5,
      wikiDir: join(TEST_DIR, 'wiki'),
    });
    expect(results.map((r) => r.path)).toEqual(['topics/ml/attention.md']);

    const lint = await handleLint({}, TEST_DIR, DEFAULT_SCHEMA, linkResolver);
    expect(lint).toMatchObject({
      broken_links: [],
      stale_index_entries: [],
      orphan_pages: ['wiki/intro.md'],
    });

    mkdirSync(join(TEST_DIR, 'raw'));
    writeFileSync(join(TEST_DIR, 'raw/a.md'), 'source');
    const ingest = await handleIngest({ source_path: 'raw/a.md' }, TEST_DIR, DEFAULT_SCHEMA);
    expect(ingest.existing_pages).toContain(PATH);

    const deleted = await handleDeletePage({ path: PATH }, wikiManager);
    expect(deleted).toMatchObject({ success: true, brokenLinks: ['wiki/intro.md'] });
    expect((await indexManager.read()).map((e) => e.path)).toEqual(['wiki/intro.md']);
  });

  it.each([
    ['outside the vault', '../outside.md', 'within the vault'],
    ['outside the wiki folder', 'raw/page.md', 'inside the wiki folder'],
    ['outside the wiki folder after normalizing', 'wiki/../index.md', 'inside the wiki folder'],
    ['a similarly named folder', 'wiki-other/page.md', 'inside the wiki folder'],
    ['without .md', 'wiki/page.txt', 'end with .md'],
    ['an empty path', '', 'inside the wiki folder'],
    ['a hidden folder', 'wiki/.obsidian/page.md', 'hidden names'],
    ['characters that break the index', 'wiki/a --> b.md', 'hidden names'],
  ])('rejects %s', async (_name, path, message) => {
    const { wikiManager } = createServices();
    await expect(
      handleCreatePage({ title: 'Page', content: page('Page'), path }, wikiManager),
    ).rejects.toThrow(message);
    expect(wikiManager.listWikiFiles()).toEqual([]);
  });

  it('rejects a symlinked folder', async () => {
    const { wikiManager } = createServices();
    mkdirSync(join(TEST_DIR, 'outside'));
    symlinkSync(join(TEST_DIR, 'outside'), join(TEST_DIR, 'wiki/link'), 'junction');
    await expect(
      handleCreatePage(
        { title: 'Page', content: page('Page'), path: 'wiki/link/sub/page.md' },
        wikiManager,
      ),
    ).rejects.toThrow('symlinked folder');
    expect(existsSync(join(TEST_DIR, 'outside/sub'))).toBe(false);
  });

  it('never overwrites a file', async () => {
    const { wikiManager } = createServices();
    await handleCreatePage({ title: 'One', content: page('One'), path: PATH }, wikiManager);
    const result = await handleCreatePage(
      { title: 'Two', content: page('Two'), path: PATH },
      wikiManager,
    );
    expect(result.success).toBe(false);
    expect(readFileSync(join(TEST_DIR, PATH), 'utf-8')).toBe(page('One'));
  });

  it('rejects a duplicate title, with or without a path', async () => {
    const { wikiManager } = createServices();
    await handleCreatePage({ title: 'One', content: page('One'), path: PATH }, wikiManager);
    for (const path of [undefined, 'wiki/other.md']) {
      const result = await handleCreatePage(
        { title: 'one', content: page('one'), path },
        wikiManager,
      );
      expect(result).toMatchObject({ success: false, path: PATH });
    }
    expect(wikiManager.listWikiFiles()).toEqual([PATH]);
  });

  it('reads the right page when another page uses its default file name', async () => {
    const { wikiManager } = createServices();
    await handleCreatePage({ title: 'C', content: page('C') }, wikiManager);
    await handleCreatePage(
      { title: 'C++', content: page('C++'), path: 'wiki/cpp.md' },
      wikiManager,
    );
    expect((await handleReadPage({ title: 'C++' }, wikiManager)).path).toBe('wiki/cpp.md');
    expect((await handleReadPage({ title: 'C' }, wikiManager)).path).toBe('wiki/c.md');
  });

  it('finds a page without a frontmatter title through the index', async () => {
    const { wikiManager } = createServices();
    await handleCreatePage({ title: 'Plain', content: 'No frontmatter.', path: PATH }, wikiManager);
    expect((await handleReadPage({ title: 'Plain' }, wikiManager)).path).toBe(PATH);
  });

  it('still creates pages when another page has invalid frontmatter', async () => {
    const { wikiManager } = createServices();
    writeFileSync(join(TEST_DIR, 'wiki/broken.md'), '---\ntitle: [unclosed\n---\n');
    const result = await handleCreatePage({ title: 'New', content: page('New') }, wikiManager);
    expect(result.success).toBe(true);
  });

  it('links to the real path in a markdown-style index', async () => {
    const { wikiManager, indexManager } = createServices('markdown');
    const path = 'wiki/my topics/page (draft).md';
    await handleCreatePage({ title: 'Page', content: page('Page'), path }, wikiManager);
    expect(readFileSync(join(TEST_DIR, 'index.md'), 'utf-8')).toContain(
      '[Page](wiki/my%20topics/page%20%28draft%29.md)',
    );
    expect((await indexManager.read())[0].path).toBe(path);
  });
});
