import { stat, utimes } from 'fs/promises';

/**
 * How far apart two mtimes must be for the editor's conflict check
 * (`PUT /api/file`) to tell them apart: it treats mtimes within 1 ms as the
 * same version.
 */
export const SAME_VERSION_MS = 1;

/**
 * After a server-side rewrite of a file, make sure its mtime moved past the
 * window in which the conflict check would take it for the version before.
 * Two writes can land within a millisecond (a save, then the follow-up
 * hand-back), and an editor still holding the first version's mtime would then
 * pass the check and overwrite the second write without a conflict.
 */
export async function ensureMtimeMoved(path: string, beforeMs: number): Promise<void> {
  const after = await stat(path);
  if (Math.abs(after.mtimeMs - beforeMs) > SAME_VERSION_MS) return;
  await utimes(path, after.atime, new Date(Math.floor(beforeMs) + SAME_VERSION_MS + 1));
}
