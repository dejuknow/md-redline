import { describe, expect, it } from 'vitest';
import { createBoundedLookups, driveOf, NoAnswerError } from './bounded-lookups';

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

describe('driveOf', () => {
  it('goes by the name of the path', () => {
    const drives = [
      ['/Volumes/Team share/a/b.md', '/Volumes/Team share'],
      ['/mnt/nas/a/b.md', '/mnt/nas'],
      ['/media/sam/USB/a.md', '/media/sam/USB'],
      ['/run/media/sam/USB/a.md', '/run/media/sam/USB'],
      ['/Users/sam/Library/CloudStorage/Box/a/b.md', '/Users/sam/Library/CloudStorage/Box'],
      ['/Users/sam/Library/Mobile Documents/x/b.md', '/Users/sam/Library/Mobile Documents'],
      ['/Users/sam/docs/a.md', '/Users/sam/docs'],
      ['/a.md', '/'],
      ['C:\\Users\\sam\\a.md', 'C:'],
      ['\\\\nas\\team\\docs\\a.md', '\\\\nas\\team'],
    ];
    for (const [path, drive] of drives) expect(driveOf(path)).toBe(drive);
  });
});

describe('createBoundedLookups', () => {
  /** Work that ends when told to, and what was started and answered so far. */
  function setup(opts: { atOnce?: number; patienceMs?: number; lateMs?: number } = {}) {
    const lookup = createBoundedLookups({
      atOnce: 2,
      patienceMs: 60_000,
      lateMs: 30,
      ...opts,
    });
    const started: string[] = [];
    const answers: Record<string, string> = {};
    const end = new Map<string, () => void>();
    const ask = (path: string) =>
      lookup(path, () => {
        started.push(path);
        return new Promise<string>((done) => end.set(path, () => done('text')));
      }).then(
        (text) => (answers[path] = text),
        (err) => (answers[path] = (err as Error).name),
      );
    const read = (path: string) => lookup(path, async () => 'text');
    return { lookup, ask, read, end, started, answers };
  }
  const all = (files: string[], answer: string) =>
    Object.fromEntries(files.map((file) => [file, answer]));

  it('passes answers and failures on', async () => {
    const { lookup, read } = setup();
    expect(await read('/docs/a.md')).toBe('text');
    const failing = lookup('/docs/a.md', async () => {
      throw new Error('gone');
    });
    await expect(failing).rejects.toThrow('gone');
    const many = Array.from({ length: 5 }, (_, n) => lookup('/docs/a.md', async () => n));
    expect(await Promise.all(many)).toEqual([0, 1, 2, 3, 4]);
  });

  it('asks a drive one thing at a time, and no more than so many drives at once', async () => {
    const { ask, end, started, answers } = setup();
    const files = ['/Volumes/nas/a/1', '/Volumes/nas/b/2', '/docs/3', '/notes/4'];
    for (const file of files) void ask(file);
    expect(started).toEqual(['/Volumes/nas/a/1', '/docs/3']);
    end.get('/docs/3')!();
    await tick();
    expect(started).toEqual(['/Volumes/nas/a/1', '/docs/3', '/notes/4']);
    end.get('/notes/4')!();
    end.get('/Volumes/nas/a/1')!();
    await tick();
    expect(started.at(-1)).toBe('/Volumes/nas/b/2');
    end.get('/Volumes/nas/b/2')!();
    await tick();
    expect(answers).toEqual(all(files, 'text'));
  });

  it('gives up on a drive that does not answer, until it does, and not on the others', async () => {
    const { ask, read, started, answers, end } = setup({ patienceMs: 30, lateMs: 1000 });
    const silent = ['/Volumes/a/1', '/Volumes/a/2'];
    for (const file of silent) void ask(file);
    expect(await read('/docs/3')).toBe('text');
    await tick(60);
    expect(answers).toEqual(all(silent, 'NoAnswerError'));
    expect(started).toEqual(['/Volumes/a/1']);
    await expect(read('/Volumes/a/4')).rejects.toBeInstanceOf(NoAnswerError);
    expect(await read('/docs/5')).toBe('text');
    // It has woken up. What was given up on is still done, in its turn.
    end.get('/Volumes/a/1')!();
    await tick();
    expect(started).toEqual(silent);
    end.get('/Volumes/a/2')!();
    await tick();
    expect(answers).toEqual(all(silent, 'NoAnswerError'));
    expect(await read('/Volumes/a/4')).toBe('text');
  });

  it('counts stuck calls, so that they never take more threads than it may', async () => {
    const { ask, read, started, answers } = setup({ patienceMs: 30, lateMs: 1000 });
    const silent = ['/Volumes/a/1', '/Volumes/b/2', '/Volumes/c/3'];
    for (const file of silent) void ask(file);
    await tick(60);
    expect(answers).toEqual(all(silent, 'NoAnswerError'));
    await expect(read('/docs/4')).rejects.toBeInstanceOf(NoAnswerError);
    expect(started).toEqual(['/Volumes/a/1', '/Volumes/b/2']);
  });

  it('gives slow answers no more time than it has for everything together', async () => {
    const { lookup } = setup({ patienceMs: 120 });
    const slow = () => lookup('/Volumes/nas/a.md', () => tick(50));
    const asked = await Promise.allSettled([slow(), slow(), slow(), slow()]);
    expect(asked.map((a) => a.status)).toEqual(['fulfilled', 'fulfilled', 'rejected', 'rejected']);
  });

  it('gives all that is asked after that a little more, once', async () => {
    const { read, lookup } = setup({ patienceMs: 0, lateMs: 60 });
    expect(await read('/docs/a.md')).toBe('text');
    await tick(80);
    let done = false;
    const late = lookup('/docs/a.md', async () => (done = true));
    await expect(late).rejects.toBeInstanceOf(NoAnswerError);
    expect(done).toBe(true);
  });
});
