import { describe, expect, it } from 'vitest';
import { createBoundedLookups, NoAnswerError } from './bounded-lookups';

const never = () => new Promise<string>(() => {});
const tick = () => new Promise((r) => setTimeout(r, 0));

describe('createBoundedLookups', () => {
  it('passes answers and failures on', async () => {
    const lookup = createBoundedLookups({ atOnce: 2, giveUpAt: Date.now() + 5000 });
    expect(await lookup(async () => 'text')).toBe('text');
    await expect(
      lookup(async () => {
        throw new Error('gone');
      }),
    ).rejects.toThrow('gone');
    // A failure gives its place back like an answer does.
    expect(await Promise.all([1, 2, 3].map((n) => lookup(async () => n)))).toEqual([1, 2, 3]);
  });

  it('has no more going at once than it may', async () => {
    const lookup = createBoundedLookups({ atOnce: 2, giveUpAt: Date.now() + 5000 });
    let going = 0;
    let most = 0;
    const answers = await Promise.all(
      Array.from({ length: 7 }, (_, n) =>
        lookup(async () => {
          most = Math.max(most, ++going);
          await tick();
          going--;
          return n;
        }),
      ),
    );
    expect(answers).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(most).toBe(2);
  });

  it('stops waiting when the time is up, and starts nothing more', async () => {
    const lookup = createBoundedLookups({ atOnce: 2, giveUpAt: Date.now() + 60 });
    let started = 0;
    const asked = Array.from({ length: 4 }, () =>
      lookup(() => {
        started++;
        return never();
      }),
    );
    for (const answer of asked) await expect(answer).rejects.toBeInstanceOf(NoAnswerError);
    expect(started).toBe(2);
    await expect(lookup(async () => 'text')).rejects.toBeInstanceOf(NoAnswerError);
    expect(started).toBe(2);
  });

  it('keeps the place of a lookup that is stuck until it is over', async () => {
    const lookup = createBoundedLookups({ atOnce: 1, giveUpAt: Date.now() + 60 });
    let wake!: () => void;
    const stuck = lookup(() => new Promise<void>((r) => (wake = r)));
    let started = false;
    const next = lookup(async () => {
      started = true;
    });
    await expect(stuck).rejects.toBeInstanceOf(NoAnswerError);
    await expect(next).rejects.toBeInstanceOf(NoAnswerError);
    wake();
    await tick();
    expect(started).toBe(false);
  });
});
