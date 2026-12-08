// Packs the built package, installs it without the lockfile (as npx users do),
// and checks that the CLI works over stdio and HTTP. Run `npm run build` first.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
const dir = mkdtempSync(join(tmpdir(), 'llm-wiki-mcp-'));
const vault = join(dir, 'vault');
const cli = join(dir, 'node_modules/llm-wiki-mcp/dist/cli.js');
const children = [];

const initialize = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test-install', version: '1.0.0' },
  },
};

function start(...args) {
  const child = spawn(process.execPath, [cli, '--vault', vault, ...args], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stderr.pipe(process.stderr);
  children.push(child);
  return child;
}

async function testStdio() {
  const child = start();
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
  const receive = async () => {
    const { value, done } = await lines.next();
    assert(!done, 'server exited before replying');
    return JSON.parse(value);
  };

  send(initialize);
  assert.equal((await receive()).result.serverInfo.version, version);
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const { tools } = (await receive()).result;
  assert(tools.some((tool) => tool.name === 'wiki_create_page'));
}

async function testHttp() {
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));

  const child = start(
    ...['--transport', 'http', '--port', String(port)],
    ...['--allowed-host', 'wiki.example.com', '--allowed-host', 'other.example.com'],
  );
  await new Promise((resolve, reject) => {
    child.stderr.on('data', (data) => String(data).includes('running (http)') && resolve());
    child.once('exit', () => reject(new Error('HTTP server exited early')));
  });
  const url = `http://127.0.0.1:${port}/mcp`;
  const post = (message, headers = {}) =>
    fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...headers,
      },
      body: JSON.stringify(message),
    });

  // fetch cannot set the Host header
  const statusFor = (headers) =>
    new Promise((resolve, reject) => {
      request(url, { headers }, (res) => resolve(res.resume().statusCode))
        .on('error', reject)
        .end();
    });
  // Without a session, an accepted request gets 400 and a rejected one 403
  assert.equal(await statusFor({}), 400);
  assert.equal(await statusFor({ host: `localhost:${port}` }), 400);
  assert.equal(await statusFor({ host: 'wiki.example.com' }), 400);
  assert.equal(
    await statusFor({ host: 'other.example.com', origin: 'https://other.example.com' }),
    400,
  );
  assert.equal(await statusFor({ host: 'evil.example' }), 403);
  assert.equal(await statusFor({ origin: 'https://evil.example' }), 403);

  // Invalid JSON must not stop the server
  const invalid = await fetch(url, { method: 'POST', body: '{' });
  assert.equal(invalid.status, 400);

  const response = await post(initialize);
  assert.equal(response.status, 200);
  assert((await response.text()).includes(`"version":"${version}"`));
  const session = { 'mcp-session-id': response.headers.get('mcp-session-id') };
  await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, session);
  const list = await post({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, session);
  assert((await list.text()).includes('wiki_create_page'));

  const closed = await fetch(url, { method: 'DELETE', headers: session });
  assert.equal(closed.status, 200);
  const afterClose = await post({ jsonrpc: '2.0', id: 3, method: 'tools/list' }, session);
  assert.equal(afterClose.status, 400);
}

const timeout = setTimeout(() => {
  console.error('Timed out after 2 minutes');
  children.forEach((child) => child.kill());
  process.exit(1);
}, 120_000);

try {
  execFileSync('npm', ['pack', '--ignore-scripts', '--pack-destination', dir], { stdio: 'inherit' });
  writeFileSync(join(dir, 'package.json'), '{"private":true}');
  execFileSync('npm', ['install', '--no-audit', '--no-fund', `./llm-wiki-mcp-${version}.tgz`], {
    cwd: dir,
    stdio: 'inherit',
  });
  const run = (...args) => execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
  assert.equal(run('--version').trim(), version);
  run('init', vault);
  await testStdio();
  await testHttp();
  console.log(`Fresh install of llm-wiki-mcp ${version} works over stdio and HTTP`);
} finally {
  clearTimeout(timeout);
  children.forEach((child) => child.kill());
  rmSync(dir, { recursive: true, force: true });
}
