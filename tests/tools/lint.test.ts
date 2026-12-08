import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { handleLint } from '../../src/tools/lint.js';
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
    const result = await handleLint({ scope: 'full' }, TEST_DIR, DEFAULT_SCHEMA, linkResolver);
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
    const result = await handleLint({ scope: 'full' }, TEST_DIR, DEFAULT_SCHEMA, linkResolver);
    expect(result.broken_links).toContainEqual({ from: 'wiki/linker.md', to: 'Nonexistent Page' });
  });

  it('detects pages without frontmatter', async () => {
    writeFileSync(join(WIKI_DIR, 'no-fm.md'), '# No Frontmatter\n\nJust content.', 'utf-8');
    const linkResolver = new LinkResolver('wikilink', 'wiki');
    const result = await handleLint({ scope: 'full' }, TEST_DIR, DEFAULT_SCHEMA, linkResolver);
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
    const result = await handleLint({}, TEST_DIR, DEFAULT_SCHEMA, linkResolver);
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
    const result = await handleLint({}, TEST_DIR, DEFAULT_SCHEMA, linkResolver);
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
    const result = await handleLint({}, TEST_DIR, DEFAULT_SCHEMA, linkResolver);
    expect(result.broken_links).toEqual([{ from: 'wiki/a.md', to: 'Gone' }]);
    expect(result.orphan_pages).toEqual(['wiki/a.md']);
  });
});
