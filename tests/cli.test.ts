import { spawnSync } from 'node:child_process';
import { Server, type ServerResponse } from 'node:http';
import { Duplex, Readable } from 'node:stream';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/server';
import { buildSync } from 'esbuild';
import { expect, it, vi } from 'vitest';

// Exercise the current sources even when npm test runs before npm run build.
const cli = buildSync({
  entryPoints: ['src/cli.ts'],
  bundle: true,
  format: 'esm',
  packages: 'external',
  platform: 'node',
  write: false,
}).outputFiles[0].text;
// The bundle goes through stdin: it is too long for a Windows command line
const args = ['--input-type=module', '-', 'cli'];

it('rejects unknown flags before starting a server in the current directory', () => {
  const result = spawnSync(process.execPath, [...args, '--vualt', 'somewhere'], {
    cwd: import.meta.dirname,
    input: cli,
    encoding: 'utf8',
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(/unknown option.*--vualt/i);
  expect(result.stderr).not.toContain('running');
});

async function getServer() {
  vi.resetModules();
  const listen = vi.spyOn(Server.prototype, 'listen').mockReturnThis();
  const argv = process.argv;
  try {
    process.argv = ['node', 'cli', '--transport', 'http'];
    await import('../src/cli.js');
    await vi.waitFor(() => expect(listen).toHaveBeenCalledOnce());
    return listen.mock.contexts[0] as Server;
  } finally {
    process.argv = argv;
    listen.mockRestore();
  }
}

it('limits the HTTP body before parsing, including chunked requests', async () => {
  const server = await getServer();
  async function post(chunks: Buffer[], headers = {}) {
    const req = Object.assign(Readable.from(chunks), {
      method: 'POST',
      url: '/mcp',
      headers: { host: 'localhost', ...headers },
    });
    const status = await new Promise<number>((resolve) => {
      let status: number;
      server.emit('request', req, {
        writeHead(code: number) {
          status = code;
        },
        end() {
          resolve(status);
        },
      });
    });
    await vi.waitFor(() => expect(req.readableEnded).toBe(true), { timeout: 300 });
    return status;
  }

  const limit = 1024 * 1024;
  expect(await post([Buffer.alloc(limit)])).toBe(400);
  expect.soft(await post([], { 'content-length': String(limit + 1) })).toBe(413);
  expect(await post([Buffer.alloc(limit), Buffer.from('x'), Buffer.alloc(65536)])).toBe(413);
});

// Feed HTTP bytes to Node's parser without opening a listening port.
function request(server: Server, method: string, sessionId?: string, body = '') {
  let response = '';
  const socket = new Duplex({
    read() {},
    write(chunk, _, done) {
      response += chunk.toString();
      done();
    },
  });
  const started = new Promise<ServerResponse>((resolve) => {
    server.once('request', (_, res) => resolve(res));
  });
  server.emit('connection', socket);
  socket.push(
    [
      `${method} /mcp HTTP/1.1`,
      'Host: localhost',
      'Connection: close',
      'Content-Type: application/json',
      'Accept: application/json, text/event-stream',
      `Content-Length: ${Buffer.byteLength(body)}`,
      ...(sessionId ? [`Mcp-Session-Id: ${sessionId}`] : []),
      '',
      '',
    ].join('\r\n'),
  );
  return {
    socket,
    started,
    async finish() {
      const res = await started;
      const closed = new Promise<void>((resolve) => res.once('close', resolve));
      if (body) socket.push(body);
      await closed;
      socket.destroy();
      return response;
    },
    response: () => response,
  };
}

async function initialize(server: Server) {
  const init = await request(
    server,
    'POST',
    undefined,
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: LATEST_PROTOCOL_VERSION,
        clientInfo: { name: 'test', version: '1' },
        capabilities: {},
      },
    }),
  ).finish();
  const id = /mcp-session-id: ([^\r\n]+)/i.exec(init)?.[1];
  expect(id, init).toBeTruthy();
  return id;
}

const ping = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' });

it('returns the usual unknown-session response if DELETE races an upload', async () => {
  const server = await getServer();
  const id = await initialize(server);
  const pending = request(server, 'POST', id, ping);
  await pending.started;
  expect(await request(server, 'DELETE', id).finish()).toContain('HTTP/1.1 200');
  expect(await pending.finish()).toContain('Invalid session');
});

it('closes a session after 30 idle minutes, excluding pending requests and open streams', async () => {
  const server = await getServer();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const idle = 30 * 60 * 1000;
  try {
    const id = await initialize(server);
    const upload = request(server, 'POST', id, ping);
    await upload.started;
    await vi.advanceTimersByTimeAsync(idle + 1);
    expect(await upload.finish()).toContain('HTTP/1.1 200');

    const stream = request(server, 'GET', id);
    await vi.waitFor(() => expect(stream.response()).toContain('HTTP/1.1 200'));
    await vi.advanceTimersByTimeAsync(idle + 1);
    expect(await request(server, 'POST', id, ping).finish()).toContain('HTTP/1.1 200');
    stream.socket.destroy();
    await vi.advanceTimersByTimeAsync(idle - 1000);
    expect(await request(server, 'POST', id, ping).finish()).toContain('HTTP/1.1 200');
    await vi.advanceTimersByTimeAsync(idle);
    const expired = await request(server, 'POST', id, ping).finish();
    // 404 tells an MCP client to start a new session
    expect(expired).toContain('HTTP/1.1 404');
    expect(expired).toContain('Invalid session');
  } finally {
    vi.useRealTimers();
    server.close();
  }
});
