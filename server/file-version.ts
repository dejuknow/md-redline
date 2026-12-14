import { createHash, randomBytes } from 'crypto';
import { mkdir, readFile } from 'fs/promises';
import { dirname, join } from 'path';
import { acquireFileLock } from '../bin/file-lock.js';
import { atomicWriteFile, errorCode, retryTransient } from './fs-retry';

/** Wide enough for any millisecond timestamp, so boots sort as text. */
const BOOT_TIME_DIGITS = 15;

/** The latest start time that still fits in BOOT_TIME_DIGITS. */
const BOOT_TIME_MAX = 10 ** BOOT_TIME_DIGITS - 1;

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
 *
 * The start time begins as `now`, and the server's boot sequence moves it on
 * with `startAt(claimBootTime(...))` before it answers any request, so a
 * process started after another sorts later even when the wall clock went
 * back in between (#400).
 */
export function createVersionClock(now: number = Date.now()) {
  const suffix = randomBytes(6).toString('hex');
  const stamp = (time: number) => `${String(time).padStart(BOOT_TIME_DIGITS, '0')}-${suffix}`;
  let startedAt = now;
  let boot = stamp(now);
  let seq = 0;
  return {
    get boot() {
      return boot;
    },
    get startedAt() {
      return startedAt;
    },
    next: () => ++seq,
    /**
     * Moves the start time later, never earlier, so a stamp already handed
     * out still sorts before every stamp after it.
     */
    startAt(time: number): void {
      if (!Number.isSafeInteger(time) || time <= startedAt || time > BOOT_TIME_MAX) return;
      startedAt = time;
      boot = stamp(time);
    },
  };
}

/** Where the last server start time is kept, shared by every port. */
export function bootClockPath(homeDir: string): string {
  return join(homeDir, '.md-redline', 'boot-clock');
}

/** The start time in the file, or null when there is no usable one. */
async function readLastBoot(path: string): Promise<number | null> {
  let raw: string;
  try {
    raw = await retryTransient(() => readFile(path, 'utf8'));
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return null;
    throw err;
  }
  const text = raw.trim();
  // At BOOT_TIME_MAX there is no later stamp to give, so it counts as no
  // record and is replaced, rather than ending the guarantee for good.
  if (!/^\d{1,15}$/.test(text) || Number(text) >= BOOT_TIME_MAX) {
    console.warn(`[boot] ${path} does not hold a usable start time; starting from the clock`);
    return null;
  }
  return Number(text);
}

/**
 * How long startup waits for its start time before it starts from the clock.
 * Past the lock's own retries (60 attempts of 25 to 50 ms, about 3 s at
 * worst), for a home on a network or synced folder whose reads can stall
 * rather than fail.
 */
export const BOOT_CLAIM_DEADLINE_MS = 5_000;

/**
 * This server process's start time: `floor` (the clock's own start time), or
 * one past the last start time any server under this home recorded, whichever
 * is later, recorded in turn for the next one. Taken under the file's
 * cross-process lock, so two servers starting at once (on two ports) cannot
 * write the shared record back to an earlier time.
 *
 * `time` settles once the write back is done, so the next start sees the
 * boot this server hands out, and `recorded` once the lock is released.
 * Never fails and never holds startup past `deadlineMs`: then `time` is the
 * claimed time if the record was read by then (its write still finishing),
 * else `floor`, which a read that answers later records, only over an
 * earlier record. A record missing or unreadable starts from `floor`. A write
 * that fails still hands startup the claimed time, which sorts after the
 * last server's; only the next start loses this guarantee.
 */
export function startBootClaim(
  homeDir: string,
  floor: number,
  { deadlineMs = BOOT_CLAIM_DEADLINE_MS }: { deadlineMs?: number } = {},
): { time: Promise<number>; recorded: Promise<void> } {
  const path = bootClockPath(homeDir);
  let claimed: number | null = null;
  let settledAt: number | null = null;
  let resolveTime!: (time: number) => void;
  const time = new Promise<number>((resolve) => (resolveTime = resolve));
  const settle = (value: number): void => {
    if (settledAt !== null) return;
    settledAt = value;
    clearTimeout(timer);
    resolveTime(value);
  };
  const timer = setTimeout(() => {
    console.warn(
      claimed === null
        ? `[boot] ${path} did not answer in ${deadlineMs}ms; starting from the clock`
        : `[boot] recording this server's start time in ${path} is taking over ${deadlineMs}ms`,
    );
    settle(claimed ?? floor);
  }, deadlineMs);
  timer.unref?.();
  /** The time to record: the claim, or what startup already went on with. */
  const read = (value: number): number => (claimed = settledAt ?? value);
  return { time, recorded: recordBootTime(path, floor, read, settle) };
}

/** `startBootClaim`'s time alone, for startup. */
export function claimBootTime(
  homeDir: string,
  floor: number,
  options?: { deadlineMs?: number },
): Promise<number> {
  return startBootClaim(homeDir, floor, options).time;
}

async function recordBootTime(
  path: string,
  floor: number,
  read: (claimed: number) => number,
  settle: (time: number) => void,
): Promise<void> {
  let release: (() => Promise<void>) | null = null;
  try {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    release = await acquireFileLock(path);
    const last = await readLastBoot(path);
    const record = read(last === null ? floor : Math.max(floor, last + 1));
    if (last === null || record > last) {
      try {
        await atomicWriteFile(path, `${record}\n`);
      } catch (err) {
        console.warn(`[boot] could not record this server's start time in ${path}:`, err);
      }
    }
    settle(record);
  } catch (err) {
    console.warn(`[boot] could not claim a start time from ${path}; starting from the clock:`, err);
    settle(floor);
  } finally {
    await release?.().catch(() => {});
  }
}

/** Thrown from a save's pre-rename check when the file is not the expected version. */
export class VersionConflict extends Error {
  readonly current: { content: string; rev: string; mtime: number } | null;
  constructor(current: { content: string; rev: string; mtime: number } | null) {
    super('File was modified externally. Reload to see the latest version.');
    this.current = current;
  }
}
