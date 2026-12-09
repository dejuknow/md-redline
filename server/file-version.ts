import { createHash, randomBytes } from 'crypto';

/** Wide enough for any millisecond timestamp, so boots sort as text. */
const BOOT_TIME_DIGITS = 15;

/**
 * A version of a file's text, named by its exact bytes. The editor saves
 * against the version its text was built on (`PUT /api/file` with
 * `expectedRev`), so a change on disk refuses the save whatever happened to
 * the file's mtime: writes that keep it, two writes inside one tick.
 */
export function revOf(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex');
}

/**
 * The order in which the server saw a file's versions. Every version the
 * server hands out (a read, a save's answer, a refused save, a watcher frame)
 * is stamped inside that file's lock, so a later stamp never carries older
 * text. `boot` names this server process and orders processes by when they
 * started: it leads with the start time, zero-padded, so a later process's
 * boot sorts after an earlier one's as plain text. A tab orders stamps from
 * two processes by that, never by which answer happened to arrive first.
 */
export function createVersionClock(now: number = Date.now()) {
  const boot = `${String(now).padStart(BOOT_TIME_DIGITS, '0')}-${randomBytes(6).toString('hex')}`;
  let seq = 0;
  return { boot, next: () => ++seq };
}

/** Thrown from a save's pre-rename check when the file is not the expected version. */
export class VersionConflict extends Error {
  readonly current: { content: string; rev: string; mtime: number } | null;
  constructor(current: { content: string; rev: string; mtime: number } | null) {
    super('File was modified externally. Reload to see the latest version.');
    this.current = current;
  }
}
