import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { handleLint } from '../../src/tools/lint.js';
import { IndexManager } from '../../src/core/index-manager.js';
import { LinkResolver } from '../../src/core/link-resolver.js';
import { DEFAULT_SCHEMA } from '../../src/config/types.js';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const TEST_DIR = join(import.meta.dirname, '../fixtures/lint-test');
const WIKI_DIR = join(TEST_DIR, 'wiki');

beforeEach(() => {
  mkdirSync(WIKI_DIR, { recursive: true });
});
afterEach(() => {
  rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('wiki_lint handler', () => {
  it('detects orphan pages (no inbound links)', async () => {
    writeFileSync(
      join(WIKI_DIR, 'page-a.md'),
      '---\ntitle: Page A\ntype: concept\n---\n\nSee [[Page B]].',
      'utf-8',
    );
    writeFileSync(
      join(WIKI_DIR, 'page-b.md'),
      '---\ntitle: Page B\ntype: concept\n---\n\nLinked from A.',
      'utf-8',
    );
    writeFileSync(
      join(WIKI_DIR, 'page-c.md'),
      '---\ntitle: Page C\ntype: concept\n---\n\nAll alone.',
      'utf-8',
    );

    const linkResolver = new LinkResolver('wikilink', 'wiki');
    const result = await handleLint(TEST_DIR, DEFAULT_SCHEMA, linkResolver);
    expect(result.orphan_pages).toContain('wiki/page-a.md');
    expect(result.orphan_pages).toContain('wiki/page-c.md');
    expect(result.orphan_pages).not.toContain('wiki/page-b.md');
  });

  it('detects broken links', async () => {
    writeFileSync(
      join(WIKI_DIR, 'linker.md'),
      '---\ntitle: Linker\ntype: concept\n---\n\nSee [[Nonexistent Page]].',
      'utf-8',
    );
    const linkResolver = new LinkResolver('wikilink', 'wiki');
    const result = await handleLint(TEST_DIR, DEFAULT_SCHEMA, linkResolver);
    expect(result.broken_links).toContainEqual({ from: 'wiki/linker.md', to: 'Nonexistent Page' });
  });

  it('detects pages without frontmatter', async () => {
    writeFileSync(join(WIKI_DIR, 'no-fm.md'), '# No Frontmatter\n\nJust content.', 'utf-8');
    const linkResolver = new LinkResolver('wikilink', 'wiki');
    const result = await handleLint(TEST_DIR, DEFAULT_SCHEMA, linkResolver);
    expect(result.pages_without_frontmatter).toContain('wiki/no-fm.md');
  });

  it('understands headings, aliases in tables, and attachments in wikilinks', async () => {
    writeFileSync(
      join(WIKI_DIR, 'a.md'),
      '---\ntitle: A\n---\n[[B#Usage]] [[C#]] [[#Local]] ![[image.png]] [[paper.pdf]] [[Gone#Part]]\n| [[D\\|alias]] |',
      'utf-8',
    );
    for (const title of ['B', 'C#', 'D']) {
      const file = `${title.replace('#', 'sharp')}.md`;
      writeFileSync(join(WIKI_DIR, file), `---\ntitle: "${title}"\n---\n`, 'utf-8');
    }
    const linkResolver = new LinkResolver('wikilink', 'wiki');
    const result = await handleLint(TEST_DIR, DEFAULT_SCHEMA, linkResolver);
    expect(result.broken_links).toEqual([{ from: 'wiki/a.md', to: 'Gone' }]);
    expect(result.orphan_pages).toEqual(['wiki/a.md']);
  });

  it('checks markdown links by path and ignores links outside the wiki', async () => {
    mkdirSync(join(WIKI_DIR, 'sub'));
    writeFileSync(
      join(WIKI_DIR, 'a.md'),
      '---\ntitle: A\n---\n[from root](wiki/b.md) [relative](sub/my%20page.md#part "Tip") [B](wiki/gone.md) [web](https://example.com/x.md) [top](#top) ![image](raw/assets/x.png)',
      'utf-8',
    );
    writeFileSync(join(WIKI_DIR, 'b.md'), '---\ntitle: B\n---\n', 'utf-8');
    writeFileSync(join(WIKI_DIR, 'sub/my page.md'), '---\ntitle: C\n---\n[up](../b.md)', 'utf-8');
    const linkResolver = new LinkResolver('markdown', 'wiki');
    const result = await handleLint(TEST_DIR, DEFAULT_SCHEMA, linkResolver);
    expect(result.broken_links).toEqual([{ from: 'wiki/a.md', to: 'wiki/gone.md' }]);
    expect(result.orphan_pages).toEqual(['wiki/a.md']);
  });

  it('resolves wikilinks by file name, path, and in any case', async () => {
    mkdirSync(join(WIKI_DIR, 'topics'));
    const links = [
      '[[machine-learning]]',
      '[[neural NETS]]',
      '[[topics/graphs#Part]]',
      '[[Wiki/topics/Trees.md]]',
      '[[Gone]]',
    ];
    const pages = {
      'a.md': `---\ntitle: A\n---\n${links.join(' ')}`,
      'machine-learning.md': '---\ntitle: Machine Learning\n---\n',
      'nn.md': '---\ntitle: Neural Nets\n---\n',
      'topics/graphs.md': '---\ntitle: Graph Theory\n---\n',
      'topics/trees.md': '---\ntitle: Tree Structures\n---\n',
    };
    for (const [file, content] of Object.entries(pages)) {
      writeFileSync(join(WIKI_DIR, file), content);
    }
    const linkResolver = new LinkResolver('wikilink', 'wiki');
    const result = await handleLint(TEST_DIR, DEFAULT_SCHEMA, linkResolver);
    expect(result.broken_links).toEqual([{ from: 'wiki/a.md', to: 'Gone' }]);
    expect(result.orphan_pages).toEqual(['wiki/a.md']);
  });

  it('reports required fields that are missing or empty', async () => {
    const pages = {
      'complete.md': '---\ntitle: A\ntype: concept\ntags: [x]\ncreated: 2026-01-01\n---\n',
      'empty.md': '---\ntitle: B\ntype: concept\ntags: []\ncreated:\n---\n',
      'indexed.md': '---\ntitle: C\n---\n',
      'custom.md': '---\ntitle: D\ntype: custom\n---\n',
      'plain.md': 'No frontmatter.',
    };
    for (const [file, content] of Object.entries(pages)) {
      writeFileSync(join(WIKI_DIR, file), content);
    }
    writeFileSync(
      join(TEST_DIR, 'index.md'),
      '# Wiki Index\n\n## Sources\n\n- [[C]] — c <!-- path: wiki/indexed.md -->\n',
    );
    const linkResolver = new LinkResolver('wikilink', 'wiki');
    const byType = [
      { path: 'wiki/empty.md', fields: ['tags', 'created'] },
      { path: 'wiki/indexed.md', fields: ['type', 'source_path', 'created'] },
    ];
    const result = await handleLint(TEST_DIR, DEFAULT_SCHEMA, linkResolver);
    expect(result.missing_fields).toEqual(byType);

    const strict = { ...DEFAULT_SCHEMA, tags: { required: true } };
    expect((await handleLint(TEST_DIR, strict, linkResolver)).missing_fields).toEqual([
      { path: 'wiki/custom.md', fields: ['tags'] },
      byType[0],
      { path: 'wiki/indexed.md', fields: [...byType[1].fields, 'tags'] },
      { path: 'wiki/plain.md', fields: ['tags'] },
    ]);
  });

  it('handles a page type without settings, and prefers the exact type name', async () => {
    writeFileSync(join(WIKI_DIR, 'bare.md'), '---\ntype: bare\n---\n');
    writeFileSync(join(WIKI_DIR, 'note.md'), '---\ntype: note\ntitle: N\n---\n');
    const schema = {
      ...DEFAULT_SCHEMA,
      pageTypes: {
        bare: null as never,
        Note: { requiredFields: ['owner'] },
        note: { requiredFields: ['title'] },
      },
    };
    const linkResolver = new LinkResolver('wikilink', 'wiki');
    expect((await handleLint(TEST_DIR, schema, linkResolver)).missing_fields).toEqual([]);
  });

  it('checks an empty or capitalised type, and pages without frontmatter', async () => {
    const page = (name: string, content: string) =>
      writeFileSync(join(TEST_DIR, 'wiki', name), content);
    page('capital.md', '---\ntitle: C\ntype: Concept\ntags: [a]\n---\n');
    page('empty.md', '---\ntitle: E\ntype: ""\ntags: [a]\n---\n');
    page('plain.md', '# Plain');
    const linkResolver = new LinkResolver('wikilink', 'wiki');
    await new IndexManager(TEST_DIR, linkResolver).addEntry({
      path: 'wiki/empty.md',
      title: 'Empty',
      summary: '',
      pageType: 'concept',
    });
    const strict = { ...DEFAULT_SCHEMA, tags: { required: true } };
    const { missing_fields } = await handleLint(TEST_DIR, strict, linkResolver);
    expect(missing_fields).toEqual(
      expect.arrayContaining([
        { path: 'wiki/capital.md', fields: ['created'] },
        { path: 'wiki/empty.md', fields: ['type', 'created'] },
        { path: 'wiki/plain.md', fields: ['tags'] },
      ]),
    );
  });
});
