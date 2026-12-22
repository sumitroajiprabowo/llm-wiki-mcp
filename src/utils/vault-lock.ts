import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { dirname, resolve } from 'node:path';
import { isWindowsBusy, retryWhileBusy } from './atomic-write.js';

interface Owner {
  token: string;
  pid: number;
  hostname: string;
  time: string;
}

// Index and log writes inside a page operation share its lock. Independent
// requests in the same process still have to acquire the file exclusively.
const current = new AsyncLocalStorage<string>();
const held = new Map<string, string>();

function readOwner(path: string): Owner | undefined {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

function describeOwner(path: string): string {
  const owner = readOwner(path);
  if (!owner) return 'unknown owner (unreadable lock)';
  let alive = 'unknown';
  if (owner.hostname === hostname() && Number.isSafeInteger(owner.pid) && owner.pid > 0) {
    try {
      process.kill(owner.pid, 0);
      alive = 'yes';
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ESRCH') alive = 'no';
      if (code === 'EPERM') alive = 'yes';
    }
  }
  return `pid ${owner.pid} on ${owner.hostname} since ${owner.time}, alive: ${alive}`;
}

function release(path: string, token: string): void {
  held.delete(path);
  if (readOwner(path)?.token === token) unlinkSync(path);
}

function releaseAll(): void {
  for (const [path, token] of held) {
    try {
      release(path, token);
    } catch {
      // Best effort during shutdown. Never remove a lock we can't verify.
    }
  }
}

function onSignal(signal: NodeJS.Signals): void {
  // A host with its own listener decides when to stop, so the write keeps its lock
  if (process.listenerCount(signal) > 1) return;
  releaseAll();
  // Restore Node's default behavior
  process.off(signal, onSignal);
  process.kill(process.pid, signal);
}

let listening = false;

/**
 * The handlers stay for the life of the process. A write can finish without returning
 * to the event loop, so a handler removed on release would lose a signal that arrived.
 */
function listen(): void {
  if (listening) return;
  listening = true;
  process.on('exit', releaseAll);
  // First in line, so that one-time host listeners are still there to be counted
  process.prependListener('SIGINT', onSignal);
  process.prependListener('SIGTERM', onSignal);
}

function prepareDirectory(dir: string): void {
  if (!lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir, { recursive: true });
  if (lstatSync(dir).isSymbolicLink()) throw new Error(`Refusing symlink: ${dir}`);
  try {
    writeFileSync(resolve(dir, '.gitignore'), '*\n', { flag: 'wx' });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }
}

/** Creates the lock file, or throws if it exists. Never leaves an incomplete lock behind. */
function acquire(path: string, owner: Owner): void {
  const fd = openSync(path, 'wx');
  try {
    writeFileSync(fd, JSON.stringify(owner));
  } catch (err) {
    closeSync(fd);
    unlinkSync(path);
    throw err;
  }
  closeSync(fd);
}

/** Serialize vault mutations without reclaiming locks, even from a dead process. */
export async function withVaultLock<T>(vault: string, operation: () => Promise<T>): Promise<T> {
  const path = resolve(vault, '.llm-wiki', 'lock');
  const token = current.getStore();
  if (token && held.get(path) === token) return operation();

  prepareDirectory(dirname(path));
  listen();
  const deadline = Date.now() + 10_000;
  const owner: Owner = { token: randomUUID(), pid: process.pid, hostname: hostname(), time: '' };
  for (;;) {
    owner.time = new Date().toISOString();
    try {
      acquire(path, owner);
      break;
    } catch (err) {
      const exists = (err as NodeJS.ErrnoException).code === 'EEXIST';
      const remaining = deadline - Date.now();
      // Windows denies access to a lock that is just being removed
      if (!exists && (remaining <= 0 || !isWindowsBusy(err))) throw err;
      if (remaining <= 0) {
        throw new Error(
          `Timed out waiting for ${path}, held by ${describeOwner(path)}. ` +
            'If that process no longer runs, delete the lock file',
          { cause: err },
        );
      }
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(10 + Math.random() * 30, remaining)),
      );
    }
  }

  held.set(path, owner.token);
  try {
    return await current.run(owner.token, operation);
  } finally {
    await retryWhileBusy(() => release(path, owner.token));
  }
}
