import { describe, expect, it, vi } from 'vitest';
import { createTurns, driveOf, NoAnswerError, patienceOf } from './slow-drives';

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
      ['C:\\Users\\sam\\a.md', 'C:'],
      ['\\\\nas\\team\\docs\\a.md', '\\\\nas\\team'],
      // It could be a link to anywhere, which says nothing about its neighbours.
      ['/Users/sam/docs/a.md', '/Users/sam/docs/a.md'],
    ];
    for (const [path, drive] of drives) expect(driveOf(path)).toBe(drive);
  });
});

describe('createTurns', () => {
  /** Work that ends when told to, and what was started and answered so far. */
  function setup() {
    const inTurn = createTurns(2);
    const started: string[] = [];
    const answered: string[] = [];
    const end = new Map<string, () => void>();
    const ask = (path: string) =>
      void inTurn(path, () => {
        started.push(path);
        return new Promise<void>((done) => end.set(path, done));
      }).then(() => answered.push(path));
    return { inTurn, ask, end, started, answered };
  }

  it('passes answers and failures on', async () => {
    const { inTurn } = setup();
    const failing = inTurn('/Volumes/nas/a.md', async () => {
      throw new Error('gone');
    });
    await expect(failing).rejects.toThrow('gone');
    const many = Array.from({ length: 5 }, (_, n) => inTurn('/Volumes/nas/a.md', async () => n));
    expect(await Promise.all(many)).toEqual([0, 1, 2, 3, 4]);
  });

  it('gives a drive one turn at a time, and no more than so many at once', async () => {
    const { ask, end, started, answered } = setup();
    const files = ['/Volumes/nas/a/1', '/Volumes/nas/b/2', '/docs/3', '/docs/4'];
    for (const file of files) ask(file);
    expect(started).toEqual(['/Volumes/nas/a/1', '/docs/3']);
    end.get('/docs/3')!();
    await tick();
    expect(started).toEqual(['/Volumes/nas/a/1', '/docs/3', '/docs/4']);
    end.get('/docs/4')!();
    end.get('/Volumes/nas/a/1')!();
    await tick();
    expect(started.at(-1)).toBe('/Volumes/nas/b/2');
    end.get('/Volumes/nas/b/2')!();
    await tick();
    expect(answered.sort()).toEqual(files.sort());
  });

  it('lets what is called off leave the line at once', async () => {
    const { inTurn, ask, end, started } = setup();
    ask('/Volumes/nas/1');
    const caller = new AbortController();
    const late = vi.fn(async () => 'text');
    const calledOff = inTurn('/Volumes/nas/2', late, caller.signal);
    ask('/Volumes/nas/3');
    caller.abort(new Error('called off'));
    // With the drive still silent.
    await expect(calledOff).rejects.toThrow('called off');
    await expect(inTurn('/Volumes/nas/4', late, caller.signal)).rejects.toThrow('called off');
    end.get('/Volumes/nas/1')!();
    await tick();
    expect(late).not.toHaveBeenCalled();
    expect(started).toEqual(['/Volumes/nas/1', '/Volumes/nas/3']);
  });
});

describe('patienceOf', () => {
  it('passes on what comes in time, and gives up on the rest, which goes on', async () => {
    const waitFor = patienceOf(() => 200);
    expect(await waitFor(tick().then(() => 'text'))).toBe('text');
    await expect(waitFor(Promise.reject(new Error('gone')))).rejects.toThrow('gone');
    let done = false;
    const slow = tick(400).then(() => (done = true));
    await expect(waitFor(slow)).rejects.toBeInstanceOf(NoAnswerError);
    expect(done).toBe(false);
    expect(await slow).toBe(true);
  });

  it('counts what is left when it is asked', async () => {
    let left = 5000;
    const waitFor = patienceOf(() => left);
    expect(await waitFor(tick(20).then(() => 'text'))).toBe('text');
    left = -1;
    await expect(waitFor(tick(500))).rejects.toBeInstanceOf(NoAnswerError);
  });
});
