import { describe, it, expect, vi } from 'vitest';
import { safePath } from '../../src/utils/safe-path.js';

vi.mock(
  'node:path',
  async (importOriginal) => (await importOriginal<typeof import('node:path')>()).win32,
);

describe('safePath on Windows', () => {
  it('accepts a path inside the vault', () => {
    expect(safePath('C:\\vault', 'wiki/page.md')).toBe('C:\\vault\\wiki\\page.md');
  });

  it.each(['..\\outside.md', '../vault-other/page.md', 'D:\\page.md', 'C:\\Windows\\page.md'])(
    'rejects %s',
    (path) => {
      expect(() => safePath('C:\\vault', path)).toThrow('Path must be within the vault');
    },
  );
});
