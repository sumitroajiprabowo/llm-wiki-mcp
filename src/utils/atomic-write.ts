import { randomUUID } from 'node:crypto';
import {
  accessSync,
  constants,
  copyFileSync,
  closeSync,
  fchmodSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

/** On Windows, a file that another process has open can briefly refuse to be replaced or removed. */
export function isWindowsBusy(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES');
}

export async function retryWhileBusy(operation: () => void): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      return operation();
    } catch (err) {
      if (attempt >= 5 || !isWindowsBusy(err)) throw err;
      await delay(10 * attempt);
    }
  }
}

/** Puts the finished temp file in place, failing with EEXIST if the target already exists. */
function publishNew(temp: string, target: string): void {
  try {
    linkSync(temp, target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw err;
    // Some file systems, such as exFAT, have no hard links
    copyFileSync(temp, target, constants.COPYFILE_EXCL);
  }
}

/** The file that a rewrite of `path` must replace, which may not exist yet. */
function followLink(path: string, depth = 0): string {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) return path;
  try {
    return realpathSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    if (depth === 40) throw err;
    return followLink(resolve(dirname(path), readlinkSync(path)), depth + 1);
  }
}

/** Publish a complete file in one step, following existing links only for rewrites. */
export async function atomicWrite(
  path: string,
  content: string | Buffer,
  options: { exclusive?: boolean } = {},
): Promise<void> {
  const target = options.exclusive ? path : followLink(path);
  const existing = options.exclusive ? undefined : statSync(target, { throwIfNoEntry: false });
  // A rename would also replace a file that the user made read-only
  if (existing) accessSync(target, constants.W_OK);
  const mode = existing ? existing.mode & 0o7777 : undefined;
  const temp = join(dirname(target), `.${randomUUID()}.tmp`);
  const fd = openSync(temp, 'wx', mode);
  let renamed = false;
  try {
    try {
      writeFileSync(fd, content);
      if (mode !== undefined) fchmodSync(fd, mode);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (options.exclusive) {
      publishNew(temp, target);
    } else {
      await retryWhileBusy(() => renameSync(temp, target));
      renamed = true;
    }
  } finally {
    if (!renamed) {
      try {
        unlinkSync(temp);
      } catch {
        // A leftover temp file is hidden, and must not mask the result of the write
      }
    }
  }
}
