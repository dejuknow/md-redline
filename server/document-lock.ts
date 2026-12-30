import { createHash } from 'crypto';
import { mkdir } from 'fs/promises';
import { join } from 'path';

import { acquireFileLock } from '../bin/file-lock.js';

/** A change takes milliseconds, so an older lock was left by a server that was
 *  killed. Shorter than the wait for a lock (LOCK_MAX_WAIT_MS), so what it
 *  leaves behind holds up one save, and only for this long. */
const STALE_MS = 1_000;
const RETRY_MS = 5;

/** Under the user's folder and not beside the document, whose folder may be
 *  synced, watched or under version control. */
export const documentLocksPath = (homeDir: string) => join(homeDir, '.md-redline', 'locks');

/**
 * Makes one change to a document at a time across every mdr server of this user
 * (#332). `key` names the document (fileLockKey of its real path).
 *
 * The queue in `withFileLock` only knows its own process: two servers could
 * both find a file as they had read it, and the second to replace it then
 * dropped what the first had just written. A writer that takes no lock (an
 * editor, an agent) is still caught by the version check before each replace.
 *
 * That check is also why a slow holder may lose the lock, and why `fn` runs
 * when it can't be had (the folder is not writable, say): a save that fails
 * loses more than the moment it guards.
 */
export function createDocumentLock(homeDir: string) {
  const dir = documentLocksPath(homeDir);
  return async <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    let release: (() => Promise<void>) | undefined;
    try {
      await mkdir(dir, { recursive: true });
      const name = createHash('sha256').update(key).digest('hex').slice(0, 32);
      release = await acquireFileLock(join(dir, name), { staleMs: STALE_MS, retryMs: RETRY_MS });
    } catch (err) {
      console.warn(`[SAVE] writing without the lock other mdr servers wait for (${key}):`, err);
    }
    try {
      return await fn();
    } finally {
      await release?.();
    }
  };
}
