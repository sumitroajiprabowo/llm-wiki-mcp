import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type BaseContext,
  InMemoryTransport,
  LATEST_PROTOCOL_VERSION,
  Protocol,
  WebStandardStreamableHTTPServerTransport,
} from '@modelcontextprotocol/server';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createServer } from '../../src/server.js';
import { DEFAULT_SCHEMA } from '../../src/config/types.js';
import { handleIngest } from '../../src/tools/ingest.js';
import { handleInit } from '../../src/tools/init.js';
import { visibleFile } from '../../src/tools/read-page.js';

// A request-only MCP client using the SDK's JSON-RPC implementation.
class ToolClient extends Protocol<BaseContext> {
  protected buildContext(ctx: BaseContext) {
    return ctx;
  }
  protected assertCapabilityForMethod() {}
  protected assertNotificationCapability() {}
  protected assertRequestHandlerCapability() {}

  call(name: string, args: Record<string, unknown>) {
    return this.request({ method: 'tools/call', params: { name, arguments: args } });
  }
}

let vaultPath: string;
let client: ToolClient;
let instructions: string | undefined;

beforeEach(async () => {
  vaultPath = mkdtempSync(join(tmpdir(), 'wiki-mcp-'));
  mkdirSync(join(vaultPath, 'wiki'));
  await connect();
});

async function connect() {
  const server = await createServer({ vaultPath });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await server.connect(remote);
  client = new ToolClient();
  await client.connect(local);
  ({ instructions } = await client.request({
    method: 'initialize',
    params: {
      protocolVersion: LATEST_PROTOCOL_VERSION,
      clientInfo: { name: 'test', version: '1' },
      capabilities: {},
    },
  }));
  await client.notification({ method: 'notifications/initialized' });
}

async function callJson(name: string, args: Record<string, unknown>) {
  const result = await client.call(name, args);
  const text = (result.content[0] as { text: string }).text;
  expect(result.isError, text).toBeFalsy();
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(256 * 1024);
  return JSON.parse(text);
}

afterEach(async () => {
  await client.close();
  rmSync(vaultPath, { recursive: true, force: true });
});

it('reads by title and by create and search paths when the wiki is the vault root', async () => {
  await client.close();
  writeFileSync(join(vaultPath, '.wiki-schema.yaml'), 'paths: { wiki: "." }');
  await connect();
  const title = 'Page';
  const content = '---\ntitle: Page\n---\nneedle';
  const created = await callJson('wiki_create_page', { title, content });
  const search = await callJson('wiki_search', { query: 'needle' });
  const hit = search.results.find((r: { path: string }) => r.path === 'page.md');
  for (const lookup of [{ path: created.path }, { path: hit.path }, { title }]) {
    expect((await callJson('wiki_read_page', lookup)).content).toBe(content);
  }
});

it('uses the new settings right after wiki_init', async () => {
  await callJson('wiki_init', { path: vaultPath, linkStyle: 'markdown' });
  await callJson('wiki_create_page', { title: 'Page', content: '---\ntitle: Page\n---\n' });
  expect(readFileSync(join(vaultPath, 'index.md'), 'utf-8')).toContain('[Page](wiki/page.md)');
  const source = await callJson('wiki_ingest', { source_path: 'wiki/page.md' });
  expect(source.schema.linkStyle).toBe('markdown');
});

it('reports a successful wiki_init even when the session vault cannot be reloaded', async () => {
  writeFileSync(join(vaultPath, '.wiki-schema.yaml'), 'paths: [');
  const other = await callJson('wiki_init', { path: join(vaultPath, 'other') });
  expect(other.created).toContain('index.md');
  expect(other.warning).toContain('Kept the previous settings');
});

it('still accepts the removed scope option of wiki_lint', async () => {
  expect(await callJson('wiki_lint', { scope: 'recent' })).toHaveProperty('orphan_pages');
});

it('marks both unsuccessful results and thrown errors as tools/call errors', async () => {
  const page = { title: 'Page', content: '# Page' };
  expect((await client.call('wiki_create_page', page)).isError).toBeFalsy();
  const duplicate = await client.call('wiki_create_page', page);
  expect(duplicate.isError).toBe(true);
  expect(duplicate.content).toMatchObject([{ text: expect.stringContaining('already exists') }]);

  const path = 'wiki/missing.md';
  for (const name of ['wiki_update_page', 'wiki_delete_page', 'wiki_read_page']) {
    const result = await client.call(name, { path, content: 'new' });
    expect(result.isError).toBe(true);
    expect(result.content).toMatchObject([{ text: expect.stringContaining('not found') }]);
  }
});

it('advertises read-only and destructive annotations on all fifteen tools', async () => {
  const { tools } = await client.request({ method: 'tools/list' });
  expect(tools).toHaveLength(15);
  for (const { name, annotations } of tools) {
    expect(annotations, name).toMatchObject({
      readOnlyHint: [
        'wiki_read_page',
        'wiki_list',
        'wiki_backlinks',
        'wiki_search',
        'wiki_lint',
        'wiki_ingest',
        'wiki_page_history',
      ].includes(name),
      destructiveHint: [
        'wiki_delete_page',
        'wiki_update_page',
        'wiki_edit_page',
        'wiki_restore_page',
        'wiki_purge_history',
        'wiki_rebuild_index',
      ].includes(name),
    });
  }
});

it('clamps max_results above 100', async () => {
  for (let i = 0; i < 101; i++) {
    writeFileSync(join(vaultPath, 'wiki', `${i}.md`), 'needle');
  }
  const result = await callJson('wiki_search', { query: 'needle', max_results: 101 });
  expect(result.results).toHaveLength(100);
});

it.each([-1, 0, 1.5])(
  'rejects max_results of %s unless it is a positive integer',
  async (max_results) => {
    const result = await client.call('wiki_search', { query: 'test', max_results });
    expect(result.isError).toBe(true);
  },
);

it('filters wiki_search by tags and type', async () => {
  writeFileSync(join(vaultPath, 'wiki', 'a.md'), '---\ntype: concept\ntags: [isp]\n---\nneedle');
  writeFileSync(join(vaultPath, 'wiki', 'b.md'), '---\ntype: source\ntags: [isp]\n---\nneedle');
  const query = { query: 'needle', tags: [' ISP '], type: 'Source' };
  const { results } = await callJson('wiki_search', query);
  expect(results.map((r: { path: string }) => r.path)).toEqual(['wiki/b.md']);
});

it.each([{ tags: 'isp' }, { tags: [1] }, { tags: [' '] }, { type: '' }, { type: 1 }])(
  'rejects invalid wiki_search filters %o',
  async (filters) => {
    const result = await client.call('wiki_search', { query: 'needle', ...filters });
    expect(result.isError).toBe(true);
  },
);

it.each([
  ['wiki_read_page', { path: 'wiki/large.md' }],
  ['wiki_ingest', { source_path: 'wiki/large.md' }],
] as const)('enforces the output limit on %s', async (name, args) => {
  // The file fits, but escaped newlines push the JSON over the limit.
  writeFileSync(join(vaultPath, 'wiki/large.md'), '[[Missing]]\n'.repeat(21000));
  const result = await client.call(name, args);
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result.content).length).toBeLessThan(1024);
  expect(result.content).toMatchObject([{ text: expect.stringMatching(/exceeds.*limit/i) }]);
});

it('keeps the source and reports omitted existing pages for large vaults', async () => {
  const source_path = 'source.txt';
  writeFileSync(join(vaultPath, source_path), 'source');
  for (let i = 0; i < 4500; i++) {
    writeFileSync(join(vaultPath, 'wiki', `${'文'.repeat(20)}-${i}.md`), '');
  }
  const result = await callJson('wiki_ingest', { source_path });
  expect(result.content).toBe('source');
  expect(result.existing_pages.length).toBeGreaterThan(0);
  expect(result.existing_pages_omitted).toBeGreaterThan(0);
  expect(result.existing_pages.length + result.existing_pages_omitted).toBe(4500);
}, 30_000); // writing and reading 4500 files is slow on Windows

it('truncates large lint lists and reports omitted counts', async () => {
  writeFileSync(join(vaultPath, 'wiki/large.md'), '[[Missing]]\n'.repeat(21000));
  const result = await callJson('wiki_lint', {});
  expect(result.broken_links.length).toBeGreaterThan(0);
  expect(result.broken_links_omitted).toBeGreaterThan(0);
  expect(result.broken_links.length + result.broken_links_omitted).toBe(21000);
  expect(result.missing_pages).toEqual(['Missing']);
});

it('allows linked wiki and raw roots but confines file links to their visible contents', async () => {
  const external = mkdtempSync(join(tmpdir(), 'wiki-storage-'));
  try {
    await client.close();
    writeFileSync(join(vaultPath, '.wiki-schema.yaml'), 'paths: { wiki: notes, raw: sources }');
    for (const dir of ['notes', 'sources']) {
      mkdirSync(join(external, dir));
      symlinkSync(join(external, dir), join(vaultPath, dir), 'dir');
    }
    await connect();
    writeFileSync(join(external, 'notes/page.md'), 'page');
    mkdirSync(join(external, 'sources/docs'));
    symlinkSync('docs', join(external, 'sources/alias'), 'dir');
    writeFileSync(join(external, 'sources/docs/a.md'), 'source');
    expect((await callJson('wiki_read_page', { path: 'notes/page.md' })).content).toBe('page');
    expect((await callJson('wiki_ingest', { source_path: 'sources/alias/a.md' })).content).toBe(
      'source',
    );

    writeFileSync(join(external, 'notes/.hidden.md'), 'secret');
    symlinkSync('.hidden.md', join(external, 'notes/hidden.md'));
    symlinkSync('../sources/docs/a.md', join(external, 'notes/outside.md'));
    for (const path of ['notes/hidden.md', 'notes/outside.md']) {
      expect((await client.call('wiki_read_page', { path })).isError).toBe(true);
    }
  } finally {
    rmSync(external, { recursive: true, force: true });
  }
});

it('ingests from linked folders under raw without exposing hidden targets or external file links', async () => {
  const external = mkdtempSync(join(tmpdir(), 'raw-storage-'));
  try {
    mkdirSync(join(vaultPath, 'raw'));
    mkdirSync(join(external, '.private'));
    writeFileSync(join(external, 'a.md'), 'source');
    writeFileSync(join(external, '.private/a.md'), 'secret');
    symlinkSync(external, join(vaultPath, 'raw/articles'), 'dir');
    symlinkSync(join(external, '.private'), join(vaultPath, 'raw/private'), 'dir');
    symlinkSync(join(external, 'a.md'), join(vaultPath, 'raw/file.md'));
    const source = await callJson('wiki_ingest', { source_path: 'raw/articles/a.md' });
    expect(source.content).toBe('source');
    for (const source_path of ['raw/private/a.md', 'raw/file.md']) {
      expect((await client.call('wiki_ingest', { source_path })).isError).toBe(true);
    }
  } finally {
    rmSync(external, { recursive: true, force: true });
  }
});

it('rejects a wiki root linked into a hidden folder', async () => {
  await client.close();
  writeFileSync(join(vaultPath, '.wiki-schema.yaml'), 'paths: { wiki: notes }');
  mkdirSync(join(vaultPath, '.private'));
  writeFileSync(join(vaultPath, '.private/page.md'), 'secret');
  symlinkSync('.private', join(vaultPath, 'notes'), 'dir');
  await connect();
  expect((await client.call('wiki_read_page', { path: 'notes/page.md' })).isError).toBe(true);
});

it('only returns visible Markdown files by path or title', async () => {
  mkdirSync(join(vaultPath, '.private'));
  for (const path of ['notes.txt', '.secret.md', '.private/page.md', 'wiki/public.md']) {
    writeFileSync(join(vaultPath, path), 'example');
  }
  writeFileSync(join(vaultPath, 'outside.md'), 'outside');
  symlinkSync('../outside.md', join(vaultPath, 'wiki/outside.md'));
  symlinkSync('../notes.txt', join(vaultPath, 'wiki/alias.md'));
  for (const path of [
    'notes.txt',
    '.secret.md',
    '.private/page.md',
    'wiki/alias.md',
    'wiki/outside.md',
  ]) {
    expect.soft((await client.call('wiki_read_page', { path })).isError, path).toBe(true);
  }
  expect.soft((await client.call('wiki_read_page', { title: 'Alias' })).isError).toBe(true);
  expect((await client.call('wiki_read_page', { path: 'wiki/public.md' })).isError).toBeFalsy();
});

it('accepts normalized and absolute paths within the vault for ingest and read', async () => {
  mkdirSync(join(vaultPath, 'raw'));
  writeFileSync(join(vaultPath, 'raw/a.md'), 'source');
  writeFileSync(join(vaultPath, 'wiki/page.md'), 'page');
  for (const source_path of ['./raw/a.md', join(vaultPath, 'raw/a.md')]) {
    expect((await callJson('wiki_ingest', { source_path })).content).toBe('source');
  }
  for (const path of ['wiki/./page.md', 'wiki/../wiki/page.md', join(vaultPath, 'wiki/page.md')]) {
    expect((await callJson('wiki_read_page', { path })).content).toBe('page');
  }
});

it('rejects hidden sources even through a symlink', async () => {
  mkdirSync(join(vaultPath, '.private'));
  writeFileSync(join(vaultPath, '.private/source.txt'), 'secret');
  writeFileSync(join(vaultPath, '.env'), 'secret');
  symlinkSync('.env', join(vaultPath, 'source.txt'));
  for (const source_path of [
    '.env',
    './.env',
    join(vaultPath, '.env'),
    '.private/source.txt',
    'source.txt',
  ]) {
    const result = await client.call('wiki_ingest', { source_path });
    expect.soft(result.isError, source_path).toBe(true);
  }
});

it('distinguishes NUL bytes from invalid UTF-8 and accepts Unicode text', async () => {
  const source_path = 'source.txt';
  const file = join(vaultPath, source_path);
  writeFileSync(file, 'café 日本語');
  expect((await client.call('wiki_ingest', { source_path })).isError).toBeFalsy();
  for (const [data, message] of [
    [Buffer.from('text\0more'), /binary/i],
    [Buffer.from([0x63, 0x61, 0x66, 0xe9]), /not valid UTF-8 text/i],
  ] as const) {
    writeFileSync(file, data);
    const result = await client.call('wiki_ingest', { source_path });
    expect(result.isError).toBe(true);
    expect(result.content).toMatchObject([{ text: expect.stringMatching(message) }]);
  }
});

it('restricts HTTP initialization to the configured vault while allowing local initialization elsewhere', async () => {
  const server = await createServer({ vaultPath });
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: () => 'test-session',
    enableJsonResponse: true,
  });
  await server.connect(transport);

  async function post(id: number, method: string, params: object) {
    const response = await transport.handleRequest(
      new Request('http://localhost/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          ...(transport.sessionId ? { 'mcp-session-id': transport.sessionId } : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      }),
    );
    expect(response.status).toBe(200);
    return (await response.json()).result;
  }

  try {
    await post(1, 'initialize', {
      protocolVersion: LATEST_PROTOCOL_VERSION,
      clientInfo: { name: 'test', version: '1' },
      capabilities: {},
    });
    const path = join(vaultPath, 'other');
    const denied = await post(2, 'tools/call', { name: 'wiki_init', arguments: { path } });
    expect(denied.isError).toBe(true);
    expect(existsSync(path)).toBe(false);
    const allowed = await post(3, 'tools/call', {
      name: 'wiki_init',
      arguments: { path: vaultPath },
    });
    expect(allowed.isError).toBeFalsy();
    expect(existsSync(join(vaultPath, '.wiki-schema.yaml'))).toBe(true);

    expect((await client.call('wiki_init', { path })).isError).toBeFalsy();
    expect(existsSync(join(path, '.wiki-schema.yaml'))).toBe(true);
  } finally {
    await server.close();
  }
});

it.each(['raw', '.wiki-schema.yaml', 'index.md', 'log.md'])(
  'does not redirect initialization through a %s symlink',
  async (name) => {
    const path = join(vaultPath, 'configured');
    mkdirSync(path);
    const target = name === 'raw' ? vaultPath : join(vaultPath, 'outside');
    symlinkSync(target, join(path, name));
    await expect(handleInit({ path }, path)).rejects.toThrow(/symlink/i);
    expect(existsSync(join(vaultPath, 'assets'))).toBe(false);
    expect(existsSync(join(vaultPath, 'outside'))).toBe(false);
  },
);

it('rejects an oversized source before decoding it', async () => {
  const source_path = 'large.txt';
  writeFileSync(join(vaultPath, source_path), Buffer.alloc(256 * 1024 + 1));
  await expect(handleIngest({ source_path }, vaultPath, DEFAULT_SCHEMA)).rejects.toThrow(
    /exceeds.*limit/i,
  );
});

it('reads and ingests from configured folders with hidden names', async () => {
  const paths = { ...DEFAULT_SCHEMA.paths, wiki: '.wiki', raw: '.raw' };
  mkdirSync(join(vaultPath, '.wiki'), { recursive: true });
  mkdirSync(join(vaultPath, '.raw'), { recursive: true });
  writeFileSync(join(vaultPath, '.wiki/p.md'), 'page');
  writeFileSync(join(vaultPath, '.raw/a.md'), 'source');
  writeFileSync(join(vaultPath, '.wiki/.secret.md'), 'secret');

  expect(visibleFile(vaultPath, '.wiki/p.md', paths)).toContain('p.md');
  expect(visibleFile(vaultPath, '.raw/a.md', paths)).toContain('a.md');
  expect(() => visibleFile(vaultPath, '.wiki/.secret.md', paths)).toThrow(/hidden/);
});

it('follows a link from raw to a visible file elsewhere in the vault', async () => {
  mkdirSync(join(vaultPath, 'raw'), { recursive: true });
  mkdirSync(join(vaultPath, 'sources'), { recursive: true });
  writeFileSync(join(vaultPath, 'sources/s.md'), 'source');
  writeFileSync(join(vaultPath, '.env'), 'secret');
  symlinkSync('../sources/s.md', join(vaultPath, 'raw/s.md'));
  symlinkSync('../.env', join(vaultPath, 'raw/env.md'));

  expect(visibleFile(vaultPath, 'raw/s.md', DEFAULT_SCHEMA.paths)).toContain('s.md');
  expect(() => visibleFile(vaultPath, 'raw/env.md', DEFAULT_SCHEMA.paths)).toThrow(/hidden/);
});

it('checks expected_hash and returns hashes through the tools', async () => {
  const { path, hash } = await callJson('wiki_create_page', { title: 'Hash', content: 'First' });
  expect(await callJson('wiki_read_page', { path })).toMatchObject({ hash });
  await callJson('wiki_update_page', { path, content: 'Second', expected_hash: hash });

  for (const [tool, args] of [
    ['wiki_update_page', { path, content: 'Third', expected_hash: hash }],
    ['wiki_delete_page', { path, expected_hash: hash }],
  ] as const) {
    const result = await client.call(tool, args);
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toMatch(/read the page again/i);
  }
  expect((await callJson('wiki_read_page', { path })).content).toBe('Second');
});

it('edits part of a page and tells the model to prefer that', async () => {
  const { path, hash } = await callJson('wiki_create_page', { title: 'Edit', content: 'a\nb\n' });
  const args = { path, old_text: 'b', new_text: '', expected_hash: hash };
  const edited = await callJson('wiki_edit_page', args);
  const appended = await callJson('wiki_edit_page', { path, append: 'c' });
  expect(appended.hash).not.toBe(edited.hash);
  const page = await callJson('wiki_read_page', { path });
  expect(page).toMatchObject({ content: 'a\n\nc', hash: appended.hash });

  for (const [edit, message] of [
    [{ old_text: 'missing', new_text: 'x' }, /not found/],
    [{ old_text: '\n', new_text: 'x' }, /more than once/],
    [{ old_text: 'a', new_text: 'x', append: 'y' }, /either/],
    [{ append: 'x', expected_hash: hash }, /read the page again/i],
  ] as const) {
    const result = await client.call('wiki_edit_page', { path, ...edit });
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toMatch(message);
  }
  expect((await callJson('wiki_read_page', { path })).hash).toBe(appended.hash);
  expect(instructions).toContain('wiki_edit_page');
});

it('takes either a path or all: true to purge history', async () => {
  for (const args of [{}, { path: 'wiki/a.md', all: true }]) {
    expect((await client.call('wiki_purge_history', args)).isError).toBe(true);
  }
  expect((await client.call('wiki_purge_history', { all: true })).isError).toBeFalsy();
});

/** Writes pages below the wiki folder. */
function writePages(pages: Record<string, string>, wiki = 'wiki') {
  for (const [path, content] of Object.entries(pages)) {
    mkdirSync(join(vaultPath, wiki, path, '..'), { recursive: true });
    writeFileSync(join(vaultPath, wiki, path), content);
  }
}

it('lists pages by path with title, type and tags, also when a page is damaged', async () => {
  writePages({
    'b.md': '---\ntitle: " Bee "\ntype: " concept "\ntags: isp, Core,\n---\n',
    'a/z.md': '---\ntitle: 2026\ntags: [isp, 5]\n---\n',
    'B.x.md': 'No frontmatter',
    'broken.md': '---\ntitle: [\n---\n',
    'odd.md': '---\ntitle: " "\ntype: [concept]\ntags: { a: b }\n---\n',
    'locked.md': '---\ntitle: Locked\n---\n',
  });
  chmodSync(join(vaultPath, 'wiki/locked.md'), 0);
  // Windows and root can still read the file
  let locked = 'locked';
  try {
    readFileSync(join(vaultPath, 'wiki/locked.md'));
    locked = 'Locked';
  } catch {
    // expected
  }

  expect(await callJson('wiki_list', {})).toEqual({
    total: 6,
    pages: [
      { path: 'wiki/B.x.md', title: 'B.x', tags: [] },
      { path: 'wiki/a/z.md', title: '2026', tags: ['isp', '5'] },
      { path: 'wiki/b.md', title: 'Bee', type: 'concept', tags: ['isp', 'Core'] },
      { path: 'wiki/broken.md', title: 'broken', tags: [] },
      { path: 'wiki/locked.md', title: locked, tags: [] },
      { path: 'wiki/odd.md', title: 'odd', tags: [] },
    ],
  });
  expect(existsSync(join(vaultPath, '.llm-wiki'))).toBe(false);
});

it('shortens huge titles, types and tags so that paging goes on', async () => {
  const huge = '😀'.repeat(100_000);
  const tags = Array.from({ length: 1000 }, (_, i) => `${i}${huge.slice(0, 1000)}`);
  writePages({
    'a.md': '',
    'b.md': `---\ntitle: ${huge}\ntype: ${huge}\ntags: [${tags}]\n---\n`,
    'c.md': '',
  });
  const result = await callJson('wiki_list', { offset: 1 });
  expect(result).not.toHaveProperty('pages_omitted');
  expect(result.pages.map((p: { path: string }) => p.path)).toEqual(['wiki/b.md', 'wiki/c.md']);
  const [page] = result.pages;
  expect(page).toMatchObject({ title: '😀'.repeat(200), type: '😀'.repeat(200) });
  expect(page.tags).toHaveLength(50);
  expect(page.tags[0]).toBe(`0${'😀'.repeat(199)}`);
});

it('filters wiki_list like wiki_search and counts all matches', async () => {
  for (const name of ['a', 'b', 'c']) {
    writePages({ [`${name}.md`]: '---\ntype: Concept\ntags: [ISP, core]\n---\nneedle' });
  }
  writePages({
    'd.md': '---\ntype: source\ntags: [isp, core]\n---\nneedle',
    'e.md': '---\ntype: concept\ntags: [isp]\n---\nneedle',
  });
  const filters = { tags: [' isp ', 'CORE'], type: 'concept' };
  const paths = (list: { path: string }[]) => list.map((page) => page.path);

  const all = await callJson('wiki_list', filters);
  const { results } = await callJson('wiki_search', { query: 'needle', ...filters });
  expect(paths(all.pages)).toEqual(['wiki/a.md', 'wiki/b.md', 'wiki/c.md']);
  expect(paths(results).sort()).toEqual(paths(all.pages));

  const second = await callJson('wiki_list', { ...filters, limit: 1, offset: 1 });
  expect(second.total).toBe(3);
  expect(paths(second.pages)).toEqual(['wiki/b.md']);
  expect(await callJson('wiki_list', { ...filters, offset: 3 })).toEqual({ total: 3, pages: [] });
});

it('finds and pages backlinks the way wiki_delete_page reports them', async () => {
  writePages({
    'target.md': '---\ntitle: The Target\n---\n[[The Target]]',
    'c.md': 'See [[the target|this]]',
    'topics/b.md': '[[target#Part]]',
    'a.md': '[[The Target]] and [[The Target]]',
    'code.md': '`[[The Target]]`',
  });
  const path = 'wiki/target.md';
  const backlinks = ['wiki/a.md', 'wiki/c.md', 'wiki/topics/b.md'];
  expect(await callJson('wiki_backlinks', { path })).toEqual({ total: 3, backlinks });
  expect(await callJson('wiki_backlinks', { path, limit: 1, offset: 1 })).toEqual({
    total: 3,
    backlinks: ['wiki/c.md'],
  });
  expect(await callJson('wiki_backlinks', { path: 'wiki/a.md' })).toEqual({
    total: 0,
    backlinks: [],
  });
  expect(existsSync(join(vaultPath, '.llm-wiki'))).toBe(false);
  const deleted = await callJson('wiki_delete_page', { path });
  expect(deleted.brokenLinks.sort()).toEqual(backlinks);
});

it('lists pages and Markdown backlinks when the wiki is the vault root', async () => {
  await client.close();
  writeFileSync(join(vaultPath, '.wiki-schema.yaml'), 'linkStyle: markdown\npaths: { wiki: "." }');
  await connect();
  writePages(
    {
      'index.md': '[Page](page.md)',
      'log.md': '',
      'page.md': '',
      'sub/one.md': '[Page](../page.md)',
      'two.md': '[Page](page.md)',
    },
    '.',
  );
  const { total, pages } = await callJson('wiki_list', {});
  expect(total).toBe(3);
  expect(pages.map((p: { path: string }) => p.path)).toEqual(['page.md', 'sub/one.md', 'two.md']);
  for (const path of ['page.md', './page.md']) {
    expect((await callJson('wiki_backlinks', { path })).backlinks).toEqual([
      'sub/one.md',
      'two.md',
    ]);
  }
});

it.each([
  ['wiki/missing.md', /Page not found: wiki\/missing\.md/],
  ['wiki/dir.md', /Page not found: wiki\/dir\.md/],
  ['../outside.md', /within the vault/],
  ['raw/source.md', /Only \.md pages in the wiki folder/],
])('rejects wiki_backlinks for %s', async (path, message) => {
  writePages({ 'source.md': '' }, 'raw');
  mkdirSync(join(vaultPath, 'wiki/dir.md'));
  const result = await client.call('wiki_backlinks', { path });
  expect(result.isError).toBe(true);
  expect((result.content[0] as { text: string }).text).toMatch(message);
});

it('caps the paging limit and rejects invalid paging values', async () => {
  for (let i = 0; i < 501; i++) {
    writeFileSync(join(vaultPath, 'wiki', `${i}.md`), i ? '[[0]]' : '');
  }
  const path = 'wiki/0.md';
  expect((await callJson('wiki_list', {})).pages).toHaveLength(100);
  expect((await callJson('wiki_list', { limit: 1000 })).pages).toHaveLength(500);
  expect((await callJson('wiki_backlinks', { path })).backlinks).toHaveLength(100);
  for (const paging of [{ limit: 0 }, { limit: 1.5 }, { offset: -1 }, { offset: 0.5 }]) {
    expect((await client.call('wiki_list', paging)).isError).toBe(true);
    expect((await client.call('wiki_backlinks', { path, ...paging })).isError).toBe(true);
  }
});
