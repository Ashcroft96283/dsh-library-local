/**
 * Small atomic-file helper shared by plugin settings and encrypted sync
 * snapshots. The library store keeps its own copy so its original behavior
 * stays independently testable.
 */
import { open, mkdir, rename, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { dirname } from 'node:path';

const delay = (ms) => new Promise(resolveDelay => setTimeout(resolveDelay, ms));

function transientWindowsError(error) {
  return process.platform === 'win32' && error && ['EACCES', 'EBUSY', 'EPERM'].includes(error.code);
}

async function renameWithRetry(from, to) {
  let wait = 20;
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      if (!transientWindowsError(error) || attempt >= 8) throw error;
      await delay(wait);
      wait = Math.min(wait * 2, 200);
    }
  }
}

export async function writeAtomic(target, data) {
  await mkdir(dirname(target), { recursive: true });
  const temp = `${target}.${process.pid}.${randomBytes(5).toString('hex')}.tmp`;
  let handle;
  try {
    handle = await open(temp, 'wx', 0o600);
    await handle.writeFile(data);
    try { await handle.sync(); } catch { /* fsync is best-effort on Windows */ }
    await handle.close();
    handle = undefined;
    await renameWithRetry(temp, target);
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}
