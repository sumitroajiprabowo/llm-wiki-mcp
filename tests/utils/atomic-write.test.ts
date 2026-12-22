import fs from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { atomicWrite } from '../../src/utils/atomic-write.js';

// Lets a test make a single file system call fail
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    renameSync: vi.fn(actual.renameSync),
    linkSync: vi.fn(actual.linkSync),
  };
});

const { renameSync, linkSync } = await import('node:fs');
const fixtures = join(import.meta.dirname, '../fixtures');
const platform = process.platform;
let dir: string;
let file: string;

function failure(code: string): Error {
  return Object.assign(new Error(code), { code });
}

beforeEach(() => {
  fs.mkdirSync(fixtures, { recursive: true });
  dir = fs.mkdtempSync(join(fixtures, 'atomic-'));
  file = join(dir, 'page.md');
  fs.writeFileSync(file, 'old');
});

afterEach(() => {
  Object.defineProperty(process, 'platform', { value: platform });
  vi.mocked(renameSync).mockClear();
  fs.rmSync(dir, { recursive: true, force: true });
});

it.skipIf(platform === 'win32')('writes through a symlink and keeps the file mode', async () => {
  fs.chmodSync(file, 0o640);
  const link = join(dir, 'link.md');
  fs.symlinkSync('page.md', link);
  await atomicWrite(link, 'new');
  expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
  expect(fs.readFileSync(file, 'utf8')).toBe('new');
  expect(fs.statSync(file).mode & 0o777).toBe(0o640);
});

it.skipIf(platform === 'win32' || process.getuid?.() === 0)(
  'does not replace a read-only file',
  async () => {
    fs.chmodSync(file, 0o444);
    await expect(atomicWrite(file, 'new')).rejects.toMatchObject({ code: 'EACCES' });
    expect(fs.readFileSync(file, 'utf8')).toBe('old');
  },
);

it('keeps the old file and removes the temp file when the rename fails', async () => {
  vi.mocked(renameSync).mockImplementationOnce(() => {
    throw failure('EIO');
  });
  await expect(atomicWrite(file, 'new')).rejects.toThrow('EIO');
  expect(fs.readFileSync(file, 'utf8')).toBe('old');
  expect(fs.readdirSync(dir)).toEqual(['page.md']);
});

it.each(['EPERM', 'EACCES'])('retries a rename that fails with %s on Windows', async (code) => {
  Object.defineProperty(process, 'platform', { value: 'win32' });
  const fail = () => {
    throw failure(code);
  };
  vi.mocked(renameSync).mockImplementationOnce(fail).mockImplementationOnce(fail);
  await atomicWrite(file, 'new');
  expect(fs.readFileSync(file, 'utf8')).toBe('new');
});

it('stops retrying on Windows after a few attempts', async () => {
  Object.defineProperty(process, 'platform', { value: 'win32' });
  for (let i = 0; i < 5; i++) {
    vi.mocked(renameSync).mockImplementationOnce(() => {
      throw failure('EPERM');
    });
  }
  await expect(atomicWrite(file, 'new')).rejects.toThrow('EPERM');
  expect(renameSync).toHaveBeenCalledTimes(5);
  expect(fs.readdirSync(dir)).toEqual(['page.md']);
});

it('creates without overwriting, also when hard links are not supported', async () => {
  const unsupported = () => {
    throw failure('EPERM');
  };
  await expect(atomicWrite(file, 'new', { exclusive: true })).rejects.toThrow('EEXIST');
  vi.mocked(linkSync).mockImplementationOnce(unsupported);
  await expect(atomicWrite(file, 'new', { exclusive: true })).rejects.toThrow('EEXIST');
  expect(fs.readFileSync(file, 'utf8')).toBe('old');

  vi.mocked(linkSync).mockImplementationOnce(unsupported);
  await atomicWrite(join(dir, 'other.md'), 'new', { exclusive: true });
  expect(fs.readFileSync(join(dir, 'other.md'), 'utf8')).toBe('new');
  expect(fs.readdirSync(dir).sort()).toEqual(['other.md', 'page.md']);
});

it.skipIf(process.platform === 'win32')('creates the target of a dangling symlink', async () => {
  const link = join(dir, 'log.md');
  fs.symlinkSync('target.md', link);
  await atomicWrite(link, 'entry');
  expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
  expect(fs.readFileSync(join(dir, 'target.md'), 'utf8')).toBe('entry');
});

it.skipIf(process.platform === 'win32')('follows a chain of dangling symlinks', async () => {
  const link = join(dir, 'log.md');
  fs.symlinkSync('second.md', link);
  fs.symlinkSync('target.md', join(dir, 'second.md'));
  await atomicWrite(link, 'entry');
  expect(fs.lstatSync(join(dir, 'second.md')).isSymbolicLink()).toBe(true);
  expect(fs.readFileSync(join(dir, 'target.md'), 'utf8')).toBe('entry');
});
