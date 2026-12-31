import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReadTurns, type HowToRead } from './read-turns';

/** Reads that answer when told to, and end when their request is ended. */
function drive() {
  const sent: string[] = [];
  const out = new Map<string, () => void>();
  const read = (path: string, signal: AbortSignal) =>
    new Promise<string>((resolve, reject) => {
      sent.push(path);
      out.set(path, () => {
        out.delete(path);
        resolve(`text of ${path}`);
      });
      signal.addEventListener('abort', () => {
        out.delete(path);
        reject(new DOMException('Aborted', 'AbortError'));
      });
    });
  return {
    sent,
    read,
    waitingFor: () => [...out.keys()].sort(),
    answer: (p: string) => out.get(p)!(),
  };
}

describe('ReadTurns', () => {
  let shown: string;
  let turns: ReadTurns<string>;
  let files: ReturnType<typeof drive>;
  const take = (path: string, how?: HowToRead, onSend = () => {}) => turns.read(path, onSend, how);
  const show = (path: string) => {
    shown = path;
    turns.next();
  };
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  beforeEach(() => {
    vi.useFakeTimers();
    shown = '';
    files = drive();
    turns = new ReadTurns((path) => path === shown, files.read);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('reads three files at once, and the next as one of them answers', async () => {
    const reads = ['a', 'b', 'c', 'd', 'e'].map((path) => take(path));
    expect(files.sent).toEqual(['a', 'b', 'c']);
    files.answer('b');
    await pass(0);
    expect(files.sent).toEqual(['a', 'b', 'c', 'd']);
    for (const path of ['a', 'c', 'd']) files.answer(path);
    await pass(0);
    files.answer('e');
    expect(await Promise.all(reads)).toEqual(['a', 'b', 'c', 'd', 'e'].map((p) => `text of ${p}`));
    expect(files.sent).toHaveLength(5);
  });

  it('reads the file on screen at once, whatever is out', async () => {
    const asleep = ['a', 'b', 'c'].map((path) => take(path));
    shown = 'd';
    const read = take('d');
    await pass(0);
    expect(files.waitingFor()).toEqual(['b', 'c', 'd']);
    files.answer('d');
    expect(await read).toBe('text of d');
    // The one that made room is read again, and its caller never knew.
    await pass(0);
    expect(files.waitingFor()).toEqual(['a', 'b', 'c']);
    for (const path of ['a', 'b', 'c']) files.answer(path);
    expect(await Promise.all(asleep)).toEqual(['text of a', 'text of b', 'text of c']);
  });

  it('reads a waiting file at once when it comes on screen', async () => {
    for (const path of ['a', 'b', 'c', 'd', 'e']) void take(path);
    show('e');
    await pass(0);
    expect(files.waitingFor()).toEqual(['b', 'c', 'e']);
  });

  it('never has the file on screen make room', async () => {
    shown = 'a';
    for (const path of ['a', 'b', 'c', 'd', 'e', 'f']) void take(path);
    for (let i = 0; i < 60; i++) {
      await pass(10_000);
      expect(files.waitingFor()).toContain('a');
    }
    expect(files.sent.filter((path) => path === 'a')).toHaveLength(1);
  });

  it('has only one read of the file on screen keep its turn', async () => {
    shown = 'a';
    for (const path of ['a', 'a', 'a', 'b']) void take(path);
    expect(files.sent).toEqual(['a', 'a', 'a']);
    await pass(5000);
    expect(files.sent).toEqual(['a', 'a', 'a', 'b']);
  });

  it('lets a newer read of a file overtake a stuck one', async () => {
    shown = 'a';
    void take('a');
    const newer = take('a');
    files.answer('a');
    expect(await newer).toBe('text of a');
  });

  it('has reads that take long make room for a file never read', async () => {
    for (const path of ['a', 'b', 'c']) void take(path);
    await pass(2000);
    const read = take('d');
    await pass(2900);
    expect(files.sent).toEqual(['a', 'b', 'c']);
    await pass(200);
    expect(files.waitingFor()).toEqual(['b', 'c', 'd']);
    files.answer('d');
    expect(await read).toBe('text of d');
  });

  it('leaves reads be while none waits', async () => {
    for (const path of ['a', 'b', 'c']) void take(path);
    await pass(3_600_000);
    expect(files.sent).toEqual(['a', 'b', 'c']);
  });

  it('gives each file its turn, less often as time goes on', async () => {
    for (const path of ['a', 'b', 'c', 'd', 'e', 'f', 'g']) void take(path);
    await pass(60_000);
    const first = files.sent.length;
    expect(new Set(files.sent).size).toBe(7);
    await pass(3_600_000);
    const times = [...'abcdefg'].map((path) => files.sent.filter((sent) => sent === path).length);
    expect(Math.max(...times) - Math.min(...times)).toBeLessThanOrEqual(2);
    // Three of them every 40 seconds.
    expect(files.sent.length - first).toBeLessThan(300);
  });

  it('answers all once the drive wakes', async () => {
    const reads = [...'abcdefg'].map((path) => take(path));
    await pass(600_000);
    const done = Promise.all(reads);
    while (files.waitingFor().length > 0) {
      files.answer(files.waitingFor()[0]);
      await pass(0);
    }
    expect(await done).toEqual([...'abcdefg'].map((path) => `text of ${path}`));
  });

  it('ends a read whose caller called it off, out or waiting', async () => {
    const [out, waits] = [new AbortController(), new AbortController()];
    const first = take('a', { signal: out.signal });
    for (const path of ['b', 'c']) void take(path);
    const last = take('d', { signal: waits.signal });
    void take('e');
    waits.abort();
    await expect(last).rejects.toMatchObject({ name: 'AbortError' });
    out.abort();
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    await pass(0);
    expect(files.sent).toEqual(['a', 'b', 'c', 'e']);
  });

  it('does not send a read called off beforehand', async () => {
    await expect(take('a', { signal: AbortSignal.abort() })).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(files.sent).toEqual([]);
  });

  it('hands on what goes wrong with a read, and goes on to the next', async () => {
    const sent: string[] = [];
    turns = new ReadTurns(
      () => false,
      (path) => {
        sent.push(path);
        return path === 'a'
          ? Promise.reject(new Error('Backend unavailable'))
          : new Promise<string>(() => {});
      },
    );
    const failing = take('a');
    await expect(failing).rejects.toThrow('Backend unavailable');
    for (const path of ['b', 'c', 'd']) void take(path);
    expect(sent).toEqual(['a', 'b', 'c', 'd']);
  });

  it('answers all who asked for a waiting file with one read, sent after they asked', async () => {
    for (const path of ['a', 'b', 'c']) void take(path);
    const [first, second] = [vi.fn(), vi.fn()];
    const reads = [take('d', {}, first), take('d', {}, second)];
    expect(first).not.toHaveBeenCalled();
    files.answer('a');
    await pass(0);
    expect(files.waitingFor()).toEqual(['b', 'c', 'd']);
    files.answer('d');
    expect(await Promise.all(reads)).toEqual(['text of d', 'text of d']);
    expect(files.sent.filter((path) => path === 'd')).toHaveLength(1);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('tells a caller each time its read is sent', async () => {
    const onSend = vi.fn();
    void take('a', {}, onSend);
    for (const path of ['b', 'c', 'd']) void take(path);
    expect(onSend).toHaveBeenCalledTimes(1);
    await pass(5000);
    files.answer('b');
    await pass(0);
    expect(onSend).toHaveBeenCalledTimes(2);
  });

  it('asks at once when the file on screen is asked for again, for both who asked', async () => {
    shown = 'a';
    const reads = [take('a')];
    for (const path of ['b', 'c', 'd', 'e']) void take(path);
    reads.push(take('a'));
    await pass(0);
    expect(files.sent).toEqual(['a', 'b', 'c', 'a']);
    files.answer('a');
    expect(await Promise.all(reads)).toEqual(['text of a', 'text of a']);
  });

  it('reads a file again within 40 seconds, however often its drive was silent', async () => {
    for (const path of ['a', 'b', 'c', 'd']) void take(path);
    await pass(3_600_000);
    for (let i = 0; i < 8; i++) {
      const before = files.sent.length;
      await pass(40_000);
      expect(files.sent.length).toBeGreaterThan(before);
    }
  });

  it('ends the reads of a closed file that are of no use then, and only those', async () => {
    const [check, other] = [take('a', { whileOpen: true }), take('b', { whileOpen: true })];
    const load = take('c');
    const waits = take('d', { whileOpen: true });
    const kept = take('d');
    turns.closed('a');
    turns.closed('c');
    turns.closed('d');
    await expect(check).rejects.toMatchObject({ name: 'AbortError' });
    await expect(waits).rejects.toMatchObject({ name: 'AbortError' });
    await pass(0);
    expect(files.waitingFor()).toEqual(['b', 'c', 'd']);
    for (const path of ['b', 'c', 'd']) files.answer(path);
    expect(await Promise.all([other, load, kept])).toEqual(['text of b', 'text of c', 'text of d']);
  });

  it('keeps its promises in any order of asking, showing, closing and sleeping', async () => {
    for (let seed = 1; seed <= 40; seed++) {
      let state = seed;
      const random = (below: number) => {
        state = (state * 48271) % 2147483647;
        return state % below;
      };
      const paths = [...'abcdefgh'];
      const asleep = new Set<string>();
      const wakes = new Map<string, Set<() => void>>();
      let out = 0;
      shown = 'a';
      turns = new ReadTurns(
        (path) => path === shown,
        async (path, signal) => {
          out += 1;
          expect(out, `seed ${seed}`).toBeLessThanOrEqual(3);
          try {
            if (asleep.has(path)) {
              await new Promise<void>((resolve, reject) => {
                wakes.set(path, (wakes.get(path) ?? new Set()).add(resolve));
                signal.addEventListener('abort', () => reject(new Error('aborted')));
              });
            }
            return path;
          } finally {
            out -= 1;
          }
        },
      );
      const wake = (path: string) => {
        asleep.delete(path);
        for (const resolve of wakes.get(path) ?? []) resolve();
        wakes.delete(path);
      };
      let open = 0;
      const ask = (path: string, whileOpen: boolean) => {
        open += 1;
        const read = turns.read(path, () => {}, { whileOpen });
        const settled = { yet: false };
        read
          .then((got) => expect(got).toBe(path))
          .catch((err) => expect(err).toMatchObject({ name: 'AbortError' }))
          .finally(() => {
            settled.yet = true;
            open -= 1;
          });
        return settled;
      };
      for (let step = 0; step < 60; step++) {
        const path = paths[random(paths.length)];
        const what = random(10);
        if (what < 4) ask(path, random(2) === 0);
        else if (what < 6) asleep.add(path);
        else if (what === 6) wake(path);
        else if (what === 7) turns.closed(path);
        else if (what === 8) show(path);
        else await pass(random(30_000));
        // The file on screen is there at once if its drive is awake.
        if (!asleep.has(shown)) {
          const read = ask(shown, false);
          await pass(0);
          expect(read.yet, `seed ${seed}, step ${step}`).toBe(true);
        }
      }
      // One drive awake among sleeping ones is found out; all, once all wake.
      paths.forEach((path) => asleep.add(path));
      const late = ask('h', false);
      await pass(60_000);
      wake('h');
      await pass(400_000);
      expect(late.yet, `seed ${seed}`).toBe(true);
      paths.forEach(wake);
      await pass(400_000);
      expect(open, `seed ${seed}`).toBe(0);
    }
  });
});
