import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReadTurns } from './read-turns';

/** Reads that answer when told to, and end when their request is ended. */
function drive() {
  const sent: string[] = [];
  const out = new Map<string, () => void>();
  const read = (path: string) => (signal: AbortSignal) =>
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
  let turns: ReadTurns;
  let files: ReturnType<typeof drive>;
  const take = (path: string, signal?: AbortSignal) => turns.take(path, files.read(path), signal);
  const show = (path: string) => {
    shown = path;
    turns.next();
  };
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  beforeEach(() => {
    vi.useFakeTimers();
    shown = '';
    turns = new ReadTurns((path) => path === shown);
    files = drive();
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

  it('gives each file its turn, ever less often', async () => {
    for (const path of ['a', 'b', 'c', 'd', 'e', 'f', 'g']) void take(path);
    await pass(60_000);
    const first = files.sent.length;
    expect(new Set(files.sent).size).toBe(7);
    await pass(3_600_000);
    const times = [...'abcdefg'].map((path) => files.sent.filter((sent) => sent === path).length);
    expect(Math.max(...times) - Math.min(...times)).toBeLessThanOrEqual(2);
    // An hour asleep is no hour of asking.
    expect(files.sent.length - first).toBeLessThan(60);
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
    const first = take('a', out.signal);
    for (const path of ['b', 'c']) void take(path);
    const last = take('d', waits.signal);
    void take('e');
    waits.abort();
    await expect(last).rejects.toMatchObject({ name: 'AbortError' });
    out.abort();
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    await pass(0);
    expect(files.sent).toEqual(['a', 'b', 'c', 'e']);
  });

  it('does not send a read called off beforehand', async () => {
    await expect(take('a', AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
    expect(files.sent).toEqual([]);
  });

  it('hands on what goes wrong with a read, and goes on to the next', async () => {
    const failing = turns.take('a', () => Promise.reject(new Error('Backend unavailable')));
    await expect(failing).rejects.toThrow('Backend unavailable');
    for (const path of ['b', 'c', 'd']) void take(path);
    expect(files.sent).toEqual(['b', 'c', 'd']);
  });
});
