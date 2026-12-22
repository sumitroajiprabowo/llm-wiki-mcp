import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { build } from 'tsup';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { withVaultLock } from '../../src/utils/vault-lock.js';

const fixtures = join(import.meta.dirname, '../fixtures');
let vault: string;
let lock: string;

beforeEach(() => {
  mkdirSync(fixtures, { recursive: true });
  vault = mkdtempSync(join(fixtures, 'lock-'));
  lock = join(vault, '.llm-wiki/lock');
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(vault, { recursive: true, force: true });
});

it('records the owner while held, and releases after success and failure', async () => {
  await withVaultLock(vault, async () => {
    const owner = JSON.parse(readFileSync(lock, 'utf8'));
    expect(owner).toMatchObject({ pid: process.pid, hostname: hostname() });
    expect(owner.token).toBeTruthy();
    expect(Date.parse(owner.time)).not.toBeNaN();
  });
  expect(existsSync(lock)).toBe(false);

  const failed = withVaultLock(vault, async () => {
    throw new Error('failed inside');
  });
  await expect(failed).rejects.toThrow('failed inside');
  expect(existsSync(lock)).toBe(false);
});

it('runs concurrent calls in one process one at a time, but allows nested calls', async () => {
  const events: string[] = [];
  const run = (name: string) =>
    withVaultLock(vault, async () => {
      events.push(name);
      await new Promise((resolve) => setTimeout(resolve, 5));
      await withVaultLock(vault, async () => events.push(name));
    });
  await Promise.all([run('a'), run('b')]);
  expect(events).toEqual(['a', 'a', 'b', 'b']);
});

it('does not remove a lock that now belongs to someone else', async () => {
  const other = JSON.stringify({ token: 'other' });
  await withVaultLock(vault, async () => writeFileSync(lock, other));
  expect(readFileSync(lock, 'utf8')).toBe(other);
});

it.each([
  ['no', { pid: 2147483647, hostname: hostname() }],
  ['yes', { pid: process.pid, hostname: hostname() }],
  ['unknown', { pid: process.pid, hostname: 'another-computer' }],
])('gives up after 10 s and reports an owner with alive: %s', async (alive, owner) => {
  mkdirSync(join(vault, '.llm-wiki'));
  const content = JSON.stringify({ ...owner, token: 'old', time: 'earlier' });
  writeFileSync(lock, content);
  vi.useFakeTimers();
  const operation = vi.fn();
  const failure = withVaultLock(vault, operation).catch((err: Error) => err.message);
  await vi.advanceTimersByTimeAsync(10_000);
  const message = await failure;
  expect(message).toContain(lock);
  expect(message).toContain(`pid ${owner.pid} on ${owner.hostname}`);
  expect(message).toContain(`alive: ${alive}`);
  expect(operation).not.toHaveBeenCalled();
  expect(readFileSync(lock, 'utf8')).toBe(content);
});

// Windows ends the process without running any handlers
it.skipIf(process.platform === 'win32').each(['SIGINT', 'SIGTERM'] as const)(
  'releases the lock on %s and still ends with that signal',
  async (signal) => {
    await build({
      entry: ['tests/utils/hold-lock.ts'],
      outDir: vault,
      format: ['esm'],
      config: false,
      silent: true,
    });
    const child = spawn(process.execPath, [join(vault, 'hold-lock.js'), vault]);
    const exit = once(child, 'exit');
    await once(child.stdout, 'data');
    expect(existsSync(lock)).toBe(true);
    child.kill(signal);
    expect(await exit).toEqual([null, signal]);
    expect(existsSync(lock)).toBe(false);
  },
  30_000,
);

it('keeps the lock when the host handles the signal itself', async () => {
  const host = vi.fn();
  process.on('SIGTERM', host);
  try {
    await withVaultLock(vault, async () => {
      process.emit('SIGTERM', 'SIGTERM');
      expect(existsSync(lock)).toBe(true);
    });
  } finally {
    process.off('SIGTERM', host);
  }
  expect(host).toHaveBeenCalled();
  expect(existsSync(lock)).toBe(false);
});

// An uncontended write never returns to the event loop, so the signal is still queued at release
it.skipIf(process.platform === 'win32')(
  'does not lose a signal that arrives during a write',
  async () => {
    await build({
      entry: ['tests/utils/hold-lock.ts'],
      outDir: vault,
      format: ['esm'],
      config: false,
      silent: true,
    });
    const child = spawn(process.execPath, [join(vault, 'hold-lock.js'), vault, 'busy']);
    const exit = once(child, 'exit');
    await once(child.stdout, 'data');
    child.kill('SIGTERM');
    expect(await exit).toEqual([null, 'SIGTERM']);
    expect(existsSync(lock)).toBe(false);
  },
  30_000,
);

it.skipIf(process.platform === 'win32')(
  'lets a one-time signal listener of the host finish',
  async () => {
    await build({
      entry: ['tests/utils/hold-lock.ts'],
      outDir: vault,
      format: ['esm'],
      config: false,
      silent: true,
    });
    const child = spawn(process.execPath, [join(vault, 'hold-lock.js'), vault, 'once']);
    const exit = once(child, 'exit');
    let output = '';
    child.stdout.on('data', (data) => (output += data));
    await once(child.stdout, 'data');
    child.kill('SIGTERM');
    expect(await exit).toEqual([0, null]);
    expect(output).toBe('lockedcleaned');
  },
  30_000,
);
