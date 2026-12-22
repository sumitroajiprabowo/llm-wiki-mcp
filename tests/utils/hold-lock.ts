// Child process for the signal tests: takes the vault lock and never finishes,
// or with "busy" blocks while holding it and keeps running after the release,
// or with "once" writes, then shuts down through its own one-time signal listener.
import { writeSync } from 'node:fs';
import { withVaultLock } from '../../src/utils/vault-lock.js';

const [, , vault, mode] = process.argv;

if (mode === 'once') {
  const alive = setInterval(() => {}, 1_000);
  process.once('SIGTERM', () => {
    setTimeout(() => {
      clearInterval(alive);
      writeSync(1, 'cleaned');
    }, 200);
  });
  await withVaultLock(vault, async () => {});
  writeSync(1, 'locked');
} else
  await withVaultLock(vault, async () => {
    writeSync(1, 'locked');
    if (mode === 'busy') {
      const end = Date.now() + 500;
      while (Date.now() < end);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 60_000));
  });
if (mode !== 'once') setTimeout(() => {}, 5_000);
