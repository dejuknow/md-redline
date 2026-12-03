import { getParentDir } from './path-utils';

/**
 * The closest folder at or above `dir` that still exists, by asking `status`
 * for each in turn. Only a 404 counts as gone: a refused folder (403) is still
 * there, and the explorer has its own card for asking to read it. Stops at the
 * root, or after a generous number of steps, and returns the last folder asked.
 */
export async function nearestExistingFolder(
  dir: string,
  status: (dir: string) => Promise<number>,
): Promise<string> {
  let current = dir;
  for (let i = 0; i < 64; i++) {
    if ((await status(current)) !== 404) return current;
    const parent = getParentDir(current);
    if (!parent || parent === current) return current;
    current = parent;
  }
  return current;
}
