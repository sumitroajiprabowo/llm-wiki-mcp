import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_SCHEMA } from '../../src/config/types.js';
import { LinkResolver } from '../../src/core/link-resolver.js';
import { handleLint } from '../../src/tools/lint.js';
import { parseNewPage, parsePage } from '../../src/utils/parse-page.js';

const vault = join(import.meta.dirname, '../fixtures/lint-integrity');
const links = new LinkResolver('wikilink', 'wiki');

beforeEach(() => {
  mkdirSync(join(vault, 'wiki'), { recursive: true });
});
afterEach(() => {
  rmSync(vault, { recursive: true, force: true });
});

const nested = `---
a: &a [long-text]
b: &b [*a,*a,*a,*a,*a,*a,*a,*a,*a,*a]
c: &c [*b,*b,*b,*b,*b,*b,*b,*b,*b,*b]
d: &d [*c,*c,*c,*c,*c,*c,*c,*c,*c,*c]
e: &e [*d,*d,*d,*d,*d,*d,*d,*d,*d,*d]
tags: [*e,*e,*e,*e,*e,*e,*e,*e,*e,*e]
---
Body`;

it.each([nested, '---\ntags: &a [*a]\n---\n'])(
  'reports excessive or cyclic aliases in lint and refuses writes',
  async (raw) => {
    writeFileSync(join(vault, 'wiki/bad.md'), raw);
    const report = await handleLint({}, vault, DEFAULT_SCHEMA, links);
    expect(report.invalid_frontmatter).toEqual([
      { path: 'wiki/bad.md', error: expect.stringMatching(/alias/i) },
    ]);
    expect(() => parseNewPage(raw)).toThrow(/Invalid frontmatter: .*alias/i);
    expect(parsePage(raw).data).toEqual({});
  },
);

it('keeps small YAML aliases usable', () => {
  const page = parseNewPage('---\ntags: &tags [a, b]\ncopy: *tags\n---\n');
  expect(page.data.copy).toEqual(['a', 'b']);
});

it('resolves live index titles and checks only entry links for staleness', async () => {
  writeFileSync(join(vault, 'wiki/file.md'), '---\ntitle: Page Name\n---\n');
  writeFileSync(join(vault, 'wiki/other.md'), '[[index name|Alias]] [[Deleted]]');
  writeFileSync(
    join(vault, 'index.md'),
    [
      '# Wiki Index',
      '- [[Index Name]] — See [[Summary Link]] <!-- path: wiki/file.md -->',
      '- [[Deleted]] — See [[Another]] <!-- path: wiki/gone.md -->',
      '- [[By hand]]',
    ].join('\n'),
  );

  const report = await handleLint({}, vault, DEFAULT_SCHEMA, links);
  expect(report).toMatchObject({
    orphan_pages: ['wiki/other.md'],
    broken_links: [{ from: 'wiki/other.md', to: 'Deleted' }],
    missing_pages: ['Deleted'],
    stale_index_entries: ['Deleted', 'By hand'],
  });
});

it('skips page links that point outside the wiki during lint', async () => {
  const target = join(vault, 'outside.md');
  writeFileSync(target, '[[Outside Content]]');
  symlinkSync(target, join(vault, 'wiki/link.md'));
  const report = await handleLint({}, vault, DEFAULT_SCHEMA, links);
  expect(report.broken_links).toEqual([]);
  expect(report.orphan_pages).toEqual([]);
});

it('still decodes hand-written Markdown paths and ignores web links in the index', async () => {
  writeFileSync(join(vault, 'wiki/my page.md'), 'Body');
  writeFileSync(
    join(vault, 'index.md'),
    [
      '- [My Page](wiki/my%20page.md#part) — [More](wiki/summary.md)',
      '- [Web](https://example.com/page.md)',
      '- [Gone](wiki/gone.md)',
    ].join('\n'),
  );
  const report = await handleLint({}, vault, DEFAULT_SCHEMA, new LinkResolver('markdown', 'wiki'));
  expect(report.stale_index_entries).toEqual(['Gone']);
});

it('treats index path comments as literal filenames, including # and percent escapes', async () => {
  writeFileSync(join(vault, 'wiki/a b.md'), 'Different file');
  writeFileSync(
    join(vault, 'index.md'),
    '- [[C#]] <!-- path: wiki/c#.md -->\n- [[Encoded]] <!-- path: wiki/a%20b.md -->',
  );
  const report = await handleLint({}, vault, DEFAULT_SCHEMA, links);
  expect(report.stale_index_entries).toEqual(['C#', 'Encoded']);
});

it('ignores index links outside the wiki folder', async () => {
  mkdirSync(join(vault, 'raw'));
  writeFileSync(join(vault, 'raw/n.md'), 'Source');
  writeFileSync(join(vault, 'index.md'), '- [src](raw/n.md)\n- [other](wiki-other/n.md)');
  const report = await handleLint({}, vault, DEFAULT_SCHEMA, links);
  expect(report.stale_index_entries).toEqual([]);
});

it('checks asterisk bullets without treating summary links as entries', async () => {
  writeFileSync(join(vault, 'index.md'), '* [[Gone]] — See [[Summary]]');
  const report = await handleLint({}, vault, DEFAULT_SCHEMA, links);
  expect(report.stale_index_entries).toEqual(['Gone']);
});
