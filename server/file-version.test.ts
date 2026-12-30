import { describe, expect, it } from 'vitest';
import { createVersionClock } from './file-version';

describe('createVersionClock', () => {
  it('counts versions within one process', () => {
    const clock = createVersionClock();
    expect([clock.next(), clock.next(), clock.next()]).toEqual([1, 2, 3]);
  });

  it('names each process apart, even two started in the same millisecond', () => {
    expect(createVersionClock(10_000).boot).not.toBe(createVersionClock(10_000).boot);
  });

  it('sorts by start time as text, for a page opened before an upgrade', () => {
    expect(createVersionClock(9_999).boot < createVersionClock(10_000).boot).toBe(true);
  });
});
