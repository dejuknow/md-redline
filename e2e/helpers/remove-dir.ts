import { rm } from 'fs/promises';

/**
 * Delete a test's folder. A save made last in a test can still be running when
 * the test ends, and its temp file can land while the folder is being emptied
 * (ENOTEMPTY). Retrying lets that write finish first. Not rmSync: on Node 22
 * its retries don't empty the folder again, so they fail the same way.
 */
export async function removeDir(dir: string) {
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
