import type { BigIntStats } from 'fs';

/** A change this recent can still be followed by one with the same time. */
const SAME_TICK_MS = 100;

/**
 * Tells one state of a folder's listing from the next without reading it: its
 * times move when an entry is added, removed or renamed, and not when a file in
 * it is written. Both times, since a tool that copies a folder's times with it
 * (`rsync -a`, `tar`) puts the first one back and cannot the second. `access`
 * stands for the folders the server may open, since a listing names the ones above
 * it that it may.
 */
export function folderStamp(stats: BigIntStats, access: string): string {
  return `${stats.mtimeNs}:${stats.ctimeNs}:${access}`;
}

/**
 * The stamp to hand out with a listing read just after `stats`, or null while
 * the folder is changing: a clock tick is 15 ms on Windows, so another entry
 * could come after the listing and leave the stamp as it was.
 */
export function listingStamp(stats: BigIntStats, access: string, now = Date.now()): string | null {
  const recent = [stats.mtimeMs, stats.ctimeMs].some(
    (at) => Math.abs(now - Number(at)) < SAME_TICK_MS,
  );
  return recent ? null : folderStamp(stats, access);
}

/**
 * Reads the stamps of folders, for `waitMs` at most, and leaves out those it did
 * not get to. One is read at a time, whoever asks: a read of a network share
 * that stopped answering can't be called off, and holds one of the four threads
 * all file access shares.
 */
export function createStampReader(read: (dir: string) => Promise<string | null>, waitMs: number) {
  let out: Promise<unknown> | null = null;
  return async (dirs: string[]): Promise<Record<string, string | null>> => {
    const stamps: Record<string, string | null> = {};
    let timer: ReturnType<typeof setTimeout> | undefined;
    let over = false;
    const enough = new Promise<void>((done) => {
      timer = setTimeout(() => {
        over = true;
        done();
      }, waitMs);
    });
    for (const dir of new Set(dirs)) {
      while (out && !over) await Promise.race([out, enough]);
      if (over) break;
      const reading = read(dir)
        .catch(() => null)
        .then((stamp) => {
          out = null;
          // Too late: the answer is on its way without it.
          if (!over) stamps[dir] = stamp;
        });
      out = reading;
      await Promise.race([reading, enough]);
    }
    clearTimeout(timer);
    return stamps;
  };
}
