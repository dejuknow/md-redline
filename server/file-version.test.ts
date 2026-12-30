import { readdirSync } from 'fs';
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bootClockDir, createVersionClock, startBootClaim } from './file-version';

/**
 * Stalls the next readdir or open of the boot folder until released, and says
 * when a call has reached it, so a deadline test never races real I/O.
 */
const stall = vi.hoisted(() => {
  type Gate = { reached: Promise<void>; release: () => void; hold: Promise<void>; hit: () => void };
  const gates: Partial<Record<'readdir' | 'open', Gate>> = {};
  /** Answers for the next listings of the boot folder: a listing, or a failure. */
  const listings: (string[] | 'fail')[] = [];
  return {
    gates,
    listings,
    arm(call: 'readdir' | 'open') {
      let hit!: () => void;
      let release!: () => void;
      const gate: Gate = {
        reached: new Promise<void>((resolve) => (hit = resolve)),
        hold: new Promise<void>((resolve) => (release = resolve)),
        hit: () => hit(),
        release: () => release(),
      };
      gates[call] = gate;
      return gate;
    },
    async pass(call: 'readdir' | 'open', path: unknown) {
      const gate = gates[call];
      if (!gate || !String(path).includes(`${'.md-redline'}`)) return;
      delete gates[call];
      gate.hit();
      await gate.hold;
    },
  };
});
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return {
    ...actual,
    readdir: async (...args: Parameters<typeof actual.readdir>) => {
      await stall.pass('readdir', args[0]);
      if (String(args[0]).includes('.md-redline') && stall.listings.length > 0) {
        const answer = stall.listings.shift()!;
        if (answer === 'fail') throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
        return answer;
      }
      return actual.readdir(...args);
    },
    open: async (...args: Parameters<typeof actual.open>) => {
      await stall.pass('open', args[0]);
      return actual.open(...args);
    },
  };
});

const dirs: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const gate of Object.values(stall.gates)) gate?.release();
  stall.listings.length = 0;
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function scratchHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'mdr-boot-clock-'));
  dirs.push(dir);
  return dir;
}

/** The start times recorded under `home`, oldest first. */
function entries(home: string): number[] {
  return readdirSync(bootClockDir(home))
    .map(Number)
    .sort((a, b) => a - b);
}

async function seed(home: string, ...times: (number | string)[]): Promise<void> {
  await mkdir(bootClockDir(home), { recursive: true });
  for (const time of times) await writeFile(join(bootClockDir(home), String(time)), '');
}

const T = Date.UTC(2026, 11, 14, 12, 0, 0);

// These tests write real files, and a CI disk can hang for seconds: a Windows
// runner once took 12 s over four small files, where the same race takes 5 ms
// (#447). What a slow disk does to a start has tests of its own, with a stall.
const SLOW_DISK_MS = 60_000;
vi.setConfig({ testTimeout: SLOW_DISK_MS });

/** A claim's time, once it has also recorded it and pruned older entries. */
async function claim(home: string, floor: number): Promise<number> {
  const { time, recorded } = startBootClaim(home, floor, { deadlineMs: SLOW_DISK_MS });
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
    expect(entries(home)).toEqual([T]);
  });

  it('hands startup its time only once its entry exists', async () => {
    const home = await scratchHome();
    await claim(home, T);
    const next = startBootClaim(home, T - 60_000);
    const time = await next.time;
    expect(time).toBe(T + 1);
    expect(entries(home)).toContain(time);
    await next.recorded;
    expect(entries(home)).toEqual([T, T + 1]);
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
  });

  it('starts from the clock when it is past the latest entry', async () => {
    const home = await scratchHome();
    await claim(home, T);
    expect(await claim(home, T + 60_000)).toBe(T + 60_000);
    expect(entries(home)).toEqual([T, T + 60_000]);
  });

  it('gives servers starting at once distinct times and keeps the latest', async () => {
    const home = await scratchHome();
    const warn = vi.spyOn(console, 'warn');
    const times = await Promise.all(Array.from({ length: 4 }, () => claim(home, T)));
    expect(warn).not.toHaveBeenCalled();
    expect(new Set(times).size).toBe(4);
    expect(entries(home).at(-1)).toBe(Math.max(...times));
  });

  it('steps past a time another server takes between listing and creating', async () => {
    const home = await scratchHome();
    await seed(home, T);
    const gate = stall.arm('open');
    const next = startBootClaim(home, T - 60_000);
    await gate.reached;
    // Another server takes T + 1 first.
    await writeFile(join(bootClockDir(home), String(T + 1)), '');
    gate.release();
    expect(await next.time).toBe(T + 2);
    await next.recorded;
    expect(entries(home)).toEqual([T, T + 1, T + 2]);
  });

  it('a server that resumes late cannot take a later entry away', async () => {
    const home = await scratchHome();
    await seed(home, T);
    const gate = stall.arm('open');
    // This server listed T and stalls before creating T + 1...
    const stalled = startBootClaim(home, T - 60_000, { deadlineMs: 60_000 });
    await gate.reached;
    // ...while another starts with the clock ahead, and serves.
    expect(await claim(home, T + 3_600_000)).toBe(T + 3_600_000);
    gate.release();
    expect(await stalled.time).toBe(T + 1);
    await stalled.recorded;
    // The next start, with the clock set back again, still sorts last.
    expect(await claim(home, T - 120_000)).toBe(T + 3_600_001);
  });

  it('a stalled start cannot reuse a time a later start has taken', async () => {
    const home = await scratchHome();
    await seed(home, T);
    const gate = stall.arm('open');
    // This start listed T and stalls before creating T + 1...
    const stalled = startBootClaim(home, T - 60_000, { deadlineMs: 60_000 });
    await gate.reached;
    // ...while two more start and take T + 1 and T + 2.
    expect(await claim(home, T - 60_000)).toBe(T + 1);
    expect(await claim(home, T - 60_000)).toBe(T + 2);
    gate.release();
    expect(await stalled.time).toBe(T + 3);
    await stalled.recorded;
  });

  it('steps past taken times even while the listing lags behind', async () => {
    const home = await scratchHome();
    await seed(home, T, T + 1, T + 2);
    stall.listings.push([String(T)], [String(T)], [String(T)]);
    expect(await claim(home, T - 60_000)).toBe(T + 3);
  });

  it('goes on past a taken time when listing again fails', async () => {
    const home = await scratchHome();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await seed(home, T, T + 1);
    stall.listings.push([String(T)], 'fail');
    expect(await claim(home, T - 60_000)).toBe(T + 2);
  });

  it('steps past many taken times before the deadline, recording its own', async () => {
    const home = await scratchHome();
    const warn = vi.spyOn(console, 'warn');
    await seed(home, ...Array.from({ length: 21 }, (_, i) => T + i));
    stall.listings.push(...Array.from({ length: 20 }, () => [String(T)]));
    expect(await claim(home, T - 60_000)).toBe(T + 21);
    expect(entries(home).at(-1)).toBe(T + 21);
    expect(warn).not.toHaveBeenCalled();
  });

  it('a stalled start keeps its distance from many later starts', async () => {
    const home = await scratchHome();
    await seed(home, T);
    const gate = stall.arm('open');
    const stalled = startBootClaim(home, T - 60_000, { deadlineMs: 60_000 });
    await gate.reached;
    for (let i = 1; i <= 40; i++) expect(await claim(home, T - 60_000)).toBe(T + i);
    gate.release();
    expect(await stalled.time).toBe(T + 41);
    await stalled.recorded;
  });

  it('keeps only the latest entries', async () => {
    const home = await scratchHome();
    await seed(home, ...Array.from({ length: 300 }, (_, i) => T + i));
    expect(await claim(home, T)).toBe(T + 300);
    const kept = entries(home);
    expect(kept).toHaveLength(256);
    expect(kept[0]).toBe(T + 45);
    expect(kept.at(-1)).toBe(T + 300);
  });

  it('ignores names that are not start times, and one with no later stamp left', async () => {
    const home = await scratchHome();
    await seed(home, 'notes.txt', `${10 ** 15 - 1}`, T);
    expect(await claim(home, T - 60_000)).toBe(T + 1);
    // Pruning drops the one past the last stamp, and leaves other names alone.
    expect(readdirSync(bootClockDir(home)).sort()).toEqual([String(T), String(T + 1), 'notes.txt']);
  });

  it('starts from the clock when the folder does not answer in time, and records that time', async () => {
    const home = await scratchHome();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await seed(home, T - 60_000);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const gate = stall.arm('readdir');
    const late = startBootClaim(home, T, { deadlineMs: 5_000 });
    await gate.reached;
    vi.advanceTimersByTime(5_000);
    expect(await late.time).toBe(T);
    expect(warn).toHaveBeenCalled();
    gate.release();
    // The late listing records the time startup used.
    await late.recorded;
    expect(entries(home)).toEqual([T - 60_000, T]);
  });

  it('a late listing never adds over a later entry', async () => {
    const home = await scratchHome();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await seed(home, T + 60_000);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const gate = stall.arm('readdir');
    const late = startBootClaim(home, T, { deadlineMs: 5_000 });
    await gate.reached;
    vi.advanceTimersByTime(5_000);
    expect(await late.time).toBe(T);
    gate.release();
    await late.recorded;
    expect(entries(home)).toEqual([T + 60_000]);
  });

  it('hands startup the claimed time when only creating its entry outlasts the deadline', async () => {
    const home = await scratchHome();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await seed(home, T);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const gate = stall.arm('open');
    const next = startBootClaim(home, T - 60_000, { deadlineMs: 5_000 });
    await gate.reached;
    vi.advanceTimersByTime(5_000);
    expect(await next.time).toBe(T + 1);
    expect(warn).toHaveBeenCalled();
    gate.release();
    await next.recorded;
    expect(entries(home)).toEqual([T, T + 1]);
  });

  it('never fails startup when the folder cannot be listed', async () => {
    const home = await scratchHome();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // A file where the folder should be.
    await mkdir(join(home, '.md-redline'), { recursive: true });
    await writeFile(bootClockDir(home), '');
    expect(await claim(home, T)).toBe(T);
    expect(warn).toHaveBeenCalled();
  });

  it('never fails startup when the home cannot hold the folder', async () => {
    const home = await scratchHome();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // A file where the .md-redline folder should be.
    await writeFile(join(home, '.md-redline'), '');
    expect(await claim(home, T)).toBe(T);
    expect(warn).toHaveBeenCalled();
  });
});
