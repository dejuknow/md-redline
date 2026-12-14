import { createHash, randomBytes } from 'crypto';
import { mkdir, open, readdir, unlink } from 'fs/promises';
import { join } from 'path';
import { errorCode, retryTransient } from './fs-retry';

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

/**
 * Where server start times are kept, shared by every port: one empty file per
 * start, named by its time. A start is claimed by creating its file, which
 * fails if another server already took that time, so no lock is needed and
 * nothing is ever rewritten: a server that stalls and resumes late can only
 * add an earlier entry, never take a later one away.
 */
export function bootClockDir(homeDir: string): string {
  return join(homeDir, '.md-redline', 'boots');
}

const BOOT_ENTRY = /^\d{1,15}$/;

/**
 * How many taken times a claim steps past before it gives up and goes on
 * unrecorded. Only a safety net against a folder that answers every create as
 * taken: the deadline already bounds how long startup waits.
 */
const BOOT_CLAIM_ATTEMPTS = 1_000;

/** The latest start time recorded in `dir`, or null when there is none. */
async function latestBoot(dir: string): Promise<number | null> {
  let latest: number | null = null;
  for (const name of await retryTransient(() => readdir(dir))) {
    if (!BOOT_ENTRY.test(name)) continue;
    const time = Number(name);
    // At BOOT_TIME_MAX there is no later stamp to give: not counted.
    if (time < BOOT_TIME_MAX && (latest === null || time > latest)) latest = time;
  }
  return latest;
}

/** Creates the entry for `time`; false when another server already has it. */
async function takeBootEntry(dir: string, time: number): Promise<boolean> {
  try {
    await (await retryTransient(() => open(join(dir, String(time)), 'wx', 0o600))).close();
    return true;
  } catch (err) {
    if (errorCode(err) === 'EEXIST') return false;
    throw err;
  }
}

/**
 * How many of the latest entries pruning keeps. A claim that listed the folder
 * and stalled may still create a name it chose then: keeping the recent ones
 * means such a name is still taken, rather than freed for it to reuse, unless
 * this many more servers start while it stalls.
 */
const BOOT_ENTRIES_KEPT = 256;

/**
 * Drops all but the latest BOOT_ENTRIES_KEPT entries, and any at
 * BOOT_TIME_MAX, which latestBoot never counts. Best effort.
 */
async function pruneBootEntries(dir: string): Promise<void> {
  try {
    const times = (await readdir(dir))
      .filter((name) => BOOT_ENTRY.test(name))
      .map(Number)
      .sort((a, b) => b - a);
    const usable = times.filter((time) => time < BOOT_TIME_MAX);
    const dropped = [
      ...times.filter((time) => time >= BOOT_TIME_MAX),
      ...usable.slice(BOOT_ENTRIES_KEPT),
    ];
    for (const time of dropped) {
      await unlink(join(dir, String(time))).catch(() => {});
    }
  } catch {
    // A folder that cannot be listed now is listed again at the next start.
  }
}

/**
 * How long startup waits for its start time before it starts from the clock,
 * for a home on a network or synced folder whose calls can stall rather than
 * fail.
 */
export const BOOT_CLAIM_DEADLINE_MS = 5_000;

/**
 * This server process's start time: `floor` (the clock's own start time), or
 * one past the latest start any server under this home recorded, whichever is
 * later, recorded in turn for the next one (see bootClockDir). Two servers
 * starting at once (on two ports) get different times.
 *
 * `time` settles once this start's entry exists, so the next start sees the
 * boot this server hands out, and `recorded` once old entries are pruned.
 * Never fails and never holds startup past `deadlineMs`: then `time` is the
 * claimed time if the entries were listed by then (its entry still being
 * created), else `floor`, which a listing that answers later records. With
 * the folder missing it starts from `floor`; unreadable, from the latest time
 * it knew to be free (`floor` if it never listed it). An entry that cannot be
 * created still hands startup the claimed time, which sorts after the last
 * server's; only the next start loses this guarantee.
 */
export function startBootClaim(
  homeDir: string,
  floor: number,
  { deadlineMs = BOOT_CLAIM_DEADLINE_MS }: { deadlineMs?: number } = {},
): { time: Promise<number>; recorded: Promise<void> } {
  const dir = bootClockDir(homeDir);
  // The time startup would go on with right now: `floor` until the folder is
  // listed, then the earliest time not known to be taken.
  let proposed = floor;
  let listed = false;
  let settledAt: number | null = null;
  let resolveTime!: (time: number) => void;
  const time = new Promise<number>((resolve) => (resolveTime = resolve));
  const claim: BootClaim = {
    propose(value, fromListing) {
      if (fromListing) listed = true;
      proposed = value;
      return settledAt ?? value;
    },
    settle(value) {
      if (settledAt !== null) return;
      settledAt = value;
      clearTimeout(timer);
      resolveTime(value);
    },
    settled: () => settledAt !== null,
  };
  const timer = setTimeout(() => {
    console.warn(
      listed
        ? `[boot] recording this server's start time in ${dir} is taking over ${deadlineMs}ms`
        : `[boot] ${dir} did not answer in ${deadlineMs}ms; starting from the clock`,
    );
    claim.settle(proposed);
  }, deadlineMs);
  timer.unref?.();
  return { time, recorded: recordBootTime(dir, floor, claim) };
}

interface BootClaim {
  /** Offers `value` to startup; returns the time to record (an earlier settled one wins). */
  propose(value: number, fromListing?: boolean): number;
  settle(value: number): void;
  settled(): boolean;
}

/** `startBootClaim`'s time alone, for startup. */
export function claimBootTime(
  homeDir: string,
  floor: number,
  options?: { deadlineMs?: number },
): Promise<number> {
  return startBootClaim(homeDir, floor, options).time;
}

async function recordBootTime(dir: string, floor: number, claim: BootClaim): Promise<void> {
  // The earliest time this start may still take: past the latest entry seen,
  // and past every time found taken.
  let next = floor;
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    for (let attempt = 0; attempt < BOOT_CLAIM_ATTEMPTS; attempt++) {
      const last = await latestBoot(dir);
      if (last !== null) next = Math.max(next, last + 1);
      const record = claim.propose(next, true);
      // A claim past its deadline records the time startup went on with,
      // unless a later entry already covers it.
      if (last !== null && record <= last) return;
      let taken: boolean;
      try {
        taken = await takeBootEntry(dir, record);
      } catch (err) {
        console.warn(`[boot] could not record this server's start time in ${dir}:`, err);
        claim.settle(record);
        return;
      }
      if (taken) {
        claim.settle(record);
        await pruneBootEntries(dir);
        return;
      }
      // Another server has this exact time: nothing more to do for a start
      // already going on with it, else step past it.
      if (claim.settled()) return;
      next = record + 1;
      claim.propose(next);
    }
    console.warn(`[boot] every start time tried in ${dir} was taken; going on unrecorded`);
    claim.settle(next);
  } catch (err) {
    console.warn(`[boot] could not claim a start time from ${dir}:`, err);
    claim.settle(next);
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
