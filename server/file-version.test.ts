import { existsSync } from 'fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { acquireFileLock } from '../bin/file-lock.js';
import { bootClockPath, createVersionClock, startBootClaim } from './file-version';

/** Holds the record's write back while set, for a write slower than the deadline. */
const slowWrite = vi.hoisted(() => ({ until: null as Promise<void> | null }));
vi.mock('./fs-retry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./fs-retry')>();
  return {
    ...actual,
    atomicWriteFile: async (...args: Parameters<typeof actual.atomicWriteFile>) => {
      if (slowWrite.until) await slowWrite.until;
      return actual.atomicWriteFile(...args);
    },
  };
});

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function scratchHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'mdr-boot-clock-'));
  dirs.push(dir);
  return dir;
}

async function recorded(home: string): Promise<string> {
  return (await readFile(bootClockPath(home), 'utf8')).trim();
}

const T = Date.UTC(2026, 11, 14, 12, 0, 0);

/** A claim's time, once it has also written its record and let go of the lock. */
async function claim(home: string, floor: number): Promise<number> {
  const { time, recorded } = startBootClaim(home, floor);
  await recorded;
  return time;
}

describe('createVersionClock', () => {
  it('orders processes by start time as text, whatever the random suffix', () => {
    const earlier = createVersionClock(9_999);
    const later = createVersionClock(10_000);
    expect(later.boot > earlier.boot).toBe(true);
    expect(earlier.startedAt).toBe(9_999);
  });

  it('counts versions within one process', () => {
    const clock = createVersionClock(T);
    expect(clock.next()).toBe(1);
    expect(clock.next()).toBe(2);
  });

  it('moves its start time later, never earlier, and keeps counting', () => {
    const clock = createVersionClock(T);
    const first = clock.boot;
    clock.next();
    clock.startAt(T - 60_000);
    expect(clock.boot).toBe(first);
    clock.startAt(T + 5);
    expect(clock.startedAt).toBe(T + 5);
    expect(clock.boot > first).toBe(true);
    // Same process, same suffix: only the time moved.
    expect(clock.boot.split('-')[1]).toBe(first.split('-')[1]);
    expect(clock.next()).toBe(2);
  });

  it('ignores a start time that is not a whole number or does not fit the stamp', () => {
    const clock = createVersionClock(T);
    const first = clock.boot;
    clock.startAt(T + 0.5);
    clock.startAt(Number.NaN);
    clock.startAt(10 ** 15);
    expect(clock.boot).toBe(first);
  });
});

describe('startBootClaim', () => {
  it('starts from the clock on a first start, and records it', async () => {
    const home = await scratchHome();
    expect(await claim(home, T)).toBe(T);
    expect(await recorded(home)).toBe(String(T));
  });

  it('hands startup its time only once the record holds it', async () => {
    const home = await scratchHome();
    await claim(home, T);
    const next = startBootClaim(home, T - 60_000);
    const time = await next.time;
    expect(time).toBe(T + 1);
    expect(await recorded(home)).toBe(String(time));
    await next.recorded;
  });

  it('sorts a restart with the clock set back after the server before it (#400)', async () => {
    const home = await scratchHome();
    const first = createVersionClock(T);
    first.startAt(await claim(home, first.startedAt));

    // The next server starts a minute earlier by the wall clock.
    const second = createVersionClock(T - 60_000);
    second.startAt(await claim(home, second.startedAt));

    expect(second.startedAt).toBe(T + 1);
    expect(second.boot > first.boot).toBe(true);
    expect(await recorded(home)).toBe(String(T + 1));
  });

  it('starts from the clock when it is past the record', async () => {
    const home = await scratchHome();
    await claim(home, T);
    expect(await claim(home, T + 60_000)).toBe(T + 60_000);
  });

  it('gives servers starting at once distinct times and records the latest', async () => {
    const home = await scratchHome();
    const warn = vi.spyOn(console, 'warn');
    const times = await Promise.all(Array.from({ length: 3 }, () => claim(home, T)));
    // A claim that could not take the lock in time would warn and fall back.
    expect(warn).not.toHaveBeenCalled();
    expect(new Set(times).size).toBe(3);
    expect(await recorded(home)).toBe(String(Math.max(...times)));
  });

  it('starts from the clock over a record that holds no time, and replaces it', async () => {
    const home = await scratchHome();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await mkdir(join(home, '.md-redline'), { recursive: true });
    await writeFile(bootClockPath(home), 'not a time\n');
    expect(await claim(home, T)).toBe(T);
    expect(await recorded(home)).toBe(String(T));
  });

  it('replaces a record with no later stamp left to give', async () => {
    const home = await scratchHome();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await mkdir(join(home, '.md-redline'), { recursive: true });
    await writeFile(bootClockPath(home), `${10 ** 15 - 1}\n`);
    expect(await claim(home, T)).toBe(T);
    expect(await recorded(home)).toBe(String(T));
  });

  it('starts from the clock when the record does not answer in time, and records that time', async () => {
    const home = await scratchHome();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await mkdir(join(home, '.md-redline'), { recursive: true });
    await writeFile(bootClockPath(home), `${T - 60_000}\n`);
    // Another holder keeps the record busy past the deadline.
    const release = await acquireFileLock(bootClockPath(home));
    const startedAt = performance.now();
    const late = startBootClaim(home, T, { deadlineMs: 50 });
    expect(await late.time).toBe(T);
    expect(performance.now() - startedAt).toBeLessThan(1_000);
    expect(warn).toHaveBeenCalled();
    await release();
    // The late claim gets the lock now and records the time startup used.
    await late.recorded;
    expect(await recorded(home)).toBe(String(T));
  });

  it('hands startup the claimed time when only the write outlasts the deadline', async () => {
    const home = await scratchHome();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await mkdir(join(home, '.md-redline'), { recursive: true });
    await writeFile(bootClockPath(home), `${T}\n`);
    let finishWrite!: () => void;
    slowWrite.until = new Promise((resolve) => (finishWrite = resolve));
    try {
      const next = startBootClaim(home, T - 60_000, { deadlineMs: 50 });
      expect(await next.time).toBe(T + 1);
      expect(warn).toHaveBeenCalled();
      finishWrite();
      await next.recorded;
      expect(await recorded(home)).toBe(String(T + 1));
    } finally {
      slowWrite.until = null;
    }
  });

  it('a late claim never writes over a later record', async () => {
    const home = await scratchHome();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await mkdir(join(home, '.md-redline'), { recursive: true });
    await writeFile(bootClockPath(home), `${T + 60_000}\n`);
    const release = await acquireFileLock(bootClockPath(home));
    const late = startBootClaim(home, T, { deadlineMs: 50 });
    expect(await late.time).toBe(T);
    await release();
    await late.recorded;
    expect(await recorded(home)).toBe(String(T + 60_000));
  });

  it('never fails startup when the record cannot be read', async () => {
    const home = await scratchHome();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // A folder where the record should be: reading it fails with EISDIR.
    await mkdir(bootClockPath(home), { recursive: true });
    expect(await claim(home, T)).toBe(T);
    expect(warn).toHaveBeenCalled();
  });

  it('never fails startup when the home cannot hold the record', async () => {
    const home = await scratchHome();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // A file where the .md-redline folder should be.
    await writeFile(join(home, '.md-redline'), '');
    expect(await claim(home, T)).toBe(T);
    expect(warn).toHaveBeenCalled();
    expect(existsSync(`${bootClockPath(home)}.lock`)).toBe(false);
  });
});
