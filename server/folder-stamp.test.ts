import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BigIntStats } from 'fs';
import { createStampReader, folderStamp, listingStamp } from './folder-stamp';

const NOW = 1_800_000_000_000;
const stats = (mtime: number, ctime = mtime) =>
  ({
    mtimeMs: BigInt(mtime),
    ctimeMs: BigInt(ctime),
    mtimeNs: BigInt(mtime) * 1_000_000n,
    ctimeNs: BigInt(ctime) * 1_000_000n,
  }) as BigIntStats;

describe('listingStamp', () => {
  it('is the stamp of a folder at rest', () => {
    const at = stats(NOW - 5000);
    expect(listingStamp(at, 'a', NOW)).toBe(folderStamp(at, 'a'));
  });

  it('is null for a folder that changed just now, by either time', () => {
    expect(listingStamp(stats(NOW - 50), 'a', NOW)).toBeNull();
    expect(listingStamp(stats(NOW - 5000, NOW - 50), 'a', NOW)).toBeNull();
  });

  it('is another one once the server may open other folders', () => {
    // A listing names the folders above it that may be read.
    expect(folderStamp(stats(NOW), 'b')).not.toBe(folderStamp(stats(NOW), 'a'));
  });
});

describe('createStampReader', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('answers for every folder, null for one it can not read', async () => {
    const reader = createStampReader(
      (dir) => (dir === '/gone' ? Promise.reject(new Error('ENOENT')) : Promise.resolve(dir + '!')),
      300,
    );
    expect(await reader(['/a', '/gone', '/a', '/b'])).toEqual({
      '/a': '/a!',
      '/gone': null,
      '/b': '/b!',
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('answers all who ask at once', async () => {
    const reader = createStampReader((dir) => Promise.resolve(dir + '!'), 300);
    const all = { '/a': '/a!', '/b': '/b!' };
    expect(await Promise.all([reader(['/a', '/b']), reader(['/a', '/b'])])).toEqual([all, all]);
  });

  it('starts no other read while one hangs, whoever asks, then answers again', async () => {
    let wake = () => {};
    const read = vi.fn((dir: string) =>
      dir === '/share'
        ? new Promise<string>((done) => (wake = () => done('s')))
        : Promise.resolve('1'),
    );
    const reader = createStampReader(read, 300);
    // Several windows, all before the first one's time is up.
    const answers = [reader(['/a', '/share', '/b'])];
    await vi.advanceTimersByTimeAsync(100);
    answers.push(reader(['/share', '/b']), reader(['/b', '/share']));
    await vi.advanceTimersByTimeAsync(300);
    expect(await Promise.all(answers)).toEqual([{ '/a': '1' }, {}, {}]);
    const later = reader(['/a', '/share']);
    await vi.advanceTimersByTimeAsync(300);
    expect(await later).toEqual({});
    expect(read.mock.calls).toEqual([['/a'], ['/share']]);
    wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(await reader(['/a'])).toEqual({ '/a': '1' });
  });
});
