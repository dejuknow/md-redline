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
  function setup(opts: { atOnce?: number; patienceMs?: number } = {}) {
    const lookup = createBoundedLookups({ atOnce: 2, patienceMs: 60_000, ...opts });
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
    return { lookup, ask, end, started, answers };
  }

  it('passes answers and failures on', async () => {
    const { lookup } = setup();
    expect(await lookup('/docs/a.md', async () => 'text')).toBe('text');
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
    expect(answers).toEqual(Object.fromEntries(files.map((file) => [file, 'text'])));
  });

  it('gives up on a drive that does not answer, and goes on with the others', async () => {
    const { lookup, ask, started, answers, end } = setup({ patienceMs: 40 });
    const silent = ['/Volumes/a/1', '/Volumes/a/2', '/Volumes/b/3'];
    for (const file of silent) void ask(file);
    // Both turns are taken, so this one waits until the two are given up on.
    expect(await lookup('/docs/4', async () => 'text')).toBe('text');
    await tick(20);
    expect(answers).toEqual(Object.fromEntries(silent.map((file) => [file, 'NoAnswerError'])));
    expect(started).toEqual(['/Volumes/a/1', '/Volumes/b/3']);
    await expect(lookup('/Volumes/a/5', async () => 'text')).rejects.toBeInstanceOf(NoAnswerError);
    // Late answers change nothing.
    end.get('/Volumes/a/1')!();
    await tick();
    expect(answers['/Volumes/a/1']).toBe('NoAnswerError');
    await expect(lookup('/Volumes/a/5', async () => 'text')).rejects.toBeInstanceOf(NoAnswerError);
    expect(await lookup('/docs/6', async () => 'text')).toBe('text');
  });

  it('counts the waits of a drive together', async () => {
    const { lookup } = setup({ patienceMs: 120 });
    const slow = () => lookup('/Volumes/nas/a.md', () => tick(50));
    const asked = await Promise.allSettled([slow(), slow(), slow(), slow()]);
    expect(asked.map((a) => a.status)).toEqual(['fulfilled', 'fulfilled', 'rejected', 'rejected']);
  });
});
