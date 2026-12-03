import { getParentDir } from './path-utils';

/**
 * The closest folder at or above `dir` that the explorer can open, by asking
 * `status` (an `/api/browse` status) for each in turn. A 404 or 400 (gone, or
 * no longer a folder) moves up one level. Anything else ends the walk: a 2xx is
 * the answer, while a refusal (403, which past a deleted root means the walk
 * has left the allowed folders), a server error or no answer at all returns
 * null, so the caller opens nothing rather than a folder that shows an error
 * and then gets remembered.
 */
export async function nearestExistingFolder(
  dir: string,
  status: (dir: string) => Promise<number>,
): Promise<string | null> {
  let current = dir;
  for (let i = 0; i < 64; i++) {
    const code = await status(current);
    if (code >= 200 && code < 300) return current;
    if (code !== 404 && code !== 400) return null;
    const parent = getParentDir(current);
    if (!parent || parent === current) return null;
    current = parent;
  }
  return null;
}
