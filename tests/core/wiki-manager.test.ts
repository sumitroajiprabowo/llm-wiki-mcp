// tests/core/wiki-manager.test.ts
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { WikiManager } from '../../src/core/wiki-manager.js';
import { LinkResolver } from '../../src/core/link-resolver.js';
import { IndexManager } from '../../src/core/index-manager.js';
import { LogManager } from '../../src/core/log-manager.js';
import { loadSchema } from '../../src/config/schema-loader.js';
import { DEFAULT_SCHEMA } from '../../src/config/types.js';
import { mkdirSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const TEST_DIR = join(import.meta.dirname, '../fixtures/wiki-test');

beforeEach(() => {
  mkdirSync(join(TEST_DIR, 'wiki'), { recursive: true });
});

afterEach(() => {
  rmSync(TEST_DIR, { recursive: true, force: true });
});

function createManager() {
  const linkResolver = new LinkResolver('wikilink', 'wiki');
  const indexManager = new IndexManager(TEST_DIR, linkResolver);
  const logManager = new LogManager(TEST_DIR);
  return new WikiManager(TEST_DIR, DEFAULT_SCHEMA, linkResolver, indexManager, logManager);
}

describe('WikiManager', () => {
  it('creates a page with frontmatter', async () => {
    const manager = createManager();
    const content = `---
title: Attention Mechanism
type: concept
tags: [deep-learning]
created: 2026-04-06
---

# Attention Mechanism

A core mechanism in transformers.`;

    const result = await manager.createPage('Attention Mechanism', content, 'concept');
    expect(result.success).toBe(true);
    expect(result.path).toBe('wiki/attention-mechanism.md');

    const filePath = join(TEST_DIR, 'wiki/attention-mechanism.md');
    expect(existsSync(filePath)).toBe(true);

    const saved = readFileSync(filePath, 'utf-8');
    expect(saved).toContain('# Attention Mechanism');
  });

  it('reads a page by path', async () => {
    const manager = createManager();
    const content = `---
title: Test Page
type: concept
tags: []
created: 2026-04-06
---

# Test Page

Content here.`;

    await manager.createPage('Test Page', content, 'concept');
    const page = await manager.readPage({ path: 'wiki/test-page.md' });
    expect(page.frontmatter.title).toBe('Test Page');
    expect(page.content).toContain('Content here.');
  });

  it('reads a page by title', async () => {
    const manager = createManager();
    const content = `---
title: Find Me
type: entity
tags: []
created: 2026-04-06
---

Found!`;

    await manager.createPage('Find Me', content, 'entity');
    const page = await manager.readPage({ title: 'Find Me' });
    expect(page.content).toContain('Found!');
  });

  it('updates a page', async () => {
    const manager = createManager();
    const original = `---
title: Mutable
type: concept
tags: []
created: 2026-04-06
---

Version 1.`;

    await manager.createPage('Mutable', original, 'concept');

    const updated = `---
title: Mutable
type: concept
tags: [updated]
created: 2026-04-06
updated: 2026-04-06
---

Version 2.`;

    const result = await manager.updatePage('wiki/mutable.md', updated);
    expect(result.success).toBe(true);

    const page = await manager.readPage({ path: 'wiki/mutable.md' });
    expect(page.content).toContain('Version 2.');
  });

  it('deletes a page and reports broken links', async () => {
    const manager = createManager();

    const pageA = `---
title: Page A
type: concept
tags: []
created: 2026-04-06
---

Links to [[Page B]].`;

    const pageB = `---
title: Page B
type: concept
tags: []
created: 2026-04-06
---

Standalone page.`;

    await manager.createPage('Page A', pageA, 'concept');
    await manager.createPage('Page B', pageB, 'concept');

    const result = await manager.deletePage('wiki/page-b.md');
    expect(result.success).toBe(true);
    expect(result.brokenLinks).toContain('wiki/page-a.md');
    expect(existsSync(join(TEST_DIR, 'wiki/page-b.md'))).toBe(false);
  });

  it('rejects duplicate page creation', async () => {
    const manager = createManager();
    const content = `---
title: Dup
type: concept
tags: []
created: 2026-04-06
---

Content.`;

    await manager.createPage('Dup', content, 'concept');
    const result = await manager.createPage('Dup', content, 'concept');
    expect(result.success).toBe(false);
    expect(result.message).toContain('already exists');
  });

  it('keeps the index in sync when a page is updated', async () => {
    const manager = createManager();
    const index = new IndexManager(TEST_DIR, new LinkResolver('wikilink', 'wiki'));
    await manager.createPage('Old', '---\ntitle: Old\n---\nOld summary.', 'concept');
    await manager.createPage('Second', 'Second summary.', 'concept');

    await manager.updatePage('./wiki/old.md', '---\ntitle: New\ntype: entity\n---\nNew summary.');
    await manager.updatePage('wiki/second.md', 'Changed summary.');
    expect(await index.read()).toEqual([
      { title: 'Second', path: 'wiki/second.md', pageType: 'concept', summary: 'Changed summary.' },
      { title: 'New', path: 'wiki/old.md', pageType: 'entity', summary: 'New summary.' },
    ]);
  });

  it('adds an unindexed wiki page on update', async () => {
    const manager = createManager();
    const index = new IndexManager(TEST_DIR, new LinkResolver('wikilink', 'wiki'));
    writeFileSync(join(TEST_DIR, 'wiki/by-hand.md'), 'Draft.');
    await manager.updatePage('wiki/by-hand.md', 'Text.');
    expect((await index.read()).map((e) => [e.title, e.path])).toEqual([
      ['by-hand', 'wiki/by-hand.md'],
    ]);
  });

  it('removes the index entry when the delete path is not normalized', async () => {
    const manager = createManager();
    const index = new IndexManager(TEST_DIR, new LinkResolver('wikilink', 'wiki'));
    await manager.createPage('Gone', 'Text.');
    await manager.deletePage('./wiki/gone.md');
    expect(await index.read()).toEqual([]);
  });

  it('supports a wiki folder written as ./wiki/ in the schema', async () => {
    writeFileSync(join(TEST_DIR, '.wiki-schema.yaml'), 'paths:\n  wiki: ./wiki/\n');
    writeFileSync(join(TEST_DIR, 'wiki/old.md'), 'Text.');
    writeFileSync(
      join(TEST_DIR, 'index.md'),
      '# Wiki Index\n\n## Other\n\n- [[Old]] — Text. <!-- path: ./wiki//old.md -->\n',
    );
    const schema = loadSchema(TEST_DIR);
    const linkResolver = new LinkResolver('wikilink', schema.paths.wiki);
    const index = new IndexManager(TEST_DIR, linkResolver);
    const log = new LogManager(TEST_DIR);
    const manager = new WikiManager(TEST_DIR, schema, linkResolver, index, log);

    expect((await manager.createPage('New', 'Text.')).path).toBe('wiki/new.md');
    await manager.updatePage('wiki/old.md', 'Changed.');
    expect((await index.read()).map((e) => [e.path, e.summary])).toEqual([
      ['wiki/old.md', 'Changed.'],
      ['wiki/new.md', 'Text.'],
    ]);
  });

  it('reports links by file name on delete, but not links to another page', async () => {
    const manager = createManager();
    await manager.createPage('Intro', '---\ntitle: Intro\n---\n[[Intro]]');
    await manager.createPage('Graph Theory', '[[Graph Theory]]', undefined, 'wiki/topics/intro.md');
    await manager.createPage('Other', '[[intro]]');
    await manager.createPage('By path', '[[topics/intro]]');
    expect((await manager.deletePage('wiki/topics/intro.md')).brokenLinks).toEqual([
      'wiki/by-path.md',
    ]);
    expect((await manager.deletePage('wiki/intro.md')).brokenLinks).toEqual(['wiki/other.md']);
  });
});
