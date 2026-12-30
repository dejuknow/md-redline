import type { BigIntStats } from 'fs';

/** A change this recent can still be followed by one with the same time. */
const SAME_TICK_MS = 100;

/**
 * Tells one state of a folder's listing from the next without reading it: its
 * times move when an entry is added, removed or renamed, and not when a file in
 * it is written. Both times, since a tool that copies a folder's times with it
 * (`rsync -a`, `tar`) puts the first one back and cannot the second.
 */
export function folderStamp(stats: BigIntStats): string {
  return `${stats.mtimeNs}:${stats.ctimeNs}`;
}

/**
 * The stamp to hand out with a listing read just after `stats`, or null while
 * the folder is changing: a clock tick is 15 ms on Windows, so another entry
 * could come after the listing and leave the stamp as it was.
 */
export function listingStamp(stats: BigIntStats, now = Date.now()): string | null {
  const recent = [stats.mtimeMs, stats.ctimeMs].some(
    (at) => Math.abs(now - Number(at)) < SAME_TICK_MS,
  );
  return recent ? null : folderStamp(stats);
}
