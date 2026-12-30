import type { BigIntStats } from 'fs';

/** A change this recent can still be followed by one with the same time. */
const SAME_TICK_MS = 100;

/**
 * Tells one state of a folder's listing from the next without reading it: its
 * times move when an entry is added, removed or renamed, and not when a file in
 * it is written. Both times, since a tool that copies a folder's times with it
 * (`rsync -a`, `tar`) puts the first one back and cannot the second. `roots`
 * is how many folders the server may read, since a listing names the ones above
 * it that it may.
 */
export function folderStamp(stats: BigIntStats, roots: number): string {
  return `${stats.mtimeNs}:${stats.ctimeNs}:${roots}`;
}

/**
 * The stamp to hand out with a listing read just after `stats`, or null while
 * the folder is changing: a clock tick is 15 ms on Windows, so another entry
 * could come after the listing and leave the stamp as it was.
 */
export function listingStamp(stats: BigIntStats, roots: number, now = Date.now()): string | null {
  const recent = [stats.mtimeMs, stats.ctimeMs].some(
    (at) => Math.abs(now - Number(at)) < SAME_TICK_MS,
  );
  return recent ? null : folderStamp(stats, roots);
}

/**
 * Reads the stamps of folders one at a time, for `waitMs` at most, and leaves
 * out those it did not get to. A read that takes longer (a network share that
 * stopped answering) can't be called off and holds one of the four threads all
 * file access shares, so no other is started until it ends.
 */
export function createStampReader(read: (dir: string) => Promise<string | null>, waitMs: number) {
  let late = 0;
  return async (dirs: string[]): Promise<Record<string, string | null>> => {
    const stamps: Record<string, string | null> = {};
    let timer: ReturnType<typeof setTimeout> | undefined;
    const enough = new Promise<undefined>((done) => {
      timer = setTimeout(() => done(undefined), waitMs);
    });
    for (const dir of new Set(dirs)) {
      if (late > 0) break;
      const reading = read(dir).catch(() => null);
      const stamp = await Promise.race([reading, enough]);
      if (stamp === undefined) {
        late++;
        void reading.then(() => late--);
        break;
      }
      stamps[dir] = stamp;
    }
    clearTimeout(timer);
    return stamps;
  };
}
