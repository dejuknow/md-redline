import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FileSync,
  heldKey,
  SAVE_KEPT_CHANGING,
  type DiskVersion,
  type Observation,
  type PutResult,
} from './fileSync';

const P = '/docs/a.md';
const BOOT = 'boot1';

let seq = 0;
const v = (content: string, boot = BOOT): DiskVersion => ({
  content,
  rev: `rev:${content}`,
  seq: ++seq,
  boot,
});

interface Call {
  path: string;
  content: string;
  expectedRev: string | null;
  answer(result: PutResult): Promise<void>;
  /** Answers as the server would for a write that landed now. */
  land(): Promise<DiskVersion>;
}

/** A read or a frame is one just asked for, unless the test says when. */
class Sync extends FileSync {
  override load(path: string, version: DiskVersion, asked = this.mark()) {
    super.load(path, version, asked);
  }
  override observe(path: string, version: Observation, asked = this.mark()) {
    return super.observe(path, version, asked);
  }
}

function setup() {
  const calls: Call[] = [];
  const installs: DiskVersion[] = [];
  const holds: Observation[] = [];
  const failures: string[] = [];
  const wrote: Array<[string, string | null, string]> = [];
  const unplaced = vi.fn();
  const sync = new Sync({
    put: (path, content, expectedRev) =>
      new Promise<PutResult>((resolve) => {
        calls.push({
          path,
          content,
          expectedRev,
          answer: async (result) => {
            resolve(result);
            await flushMicrotasks();
          },
          land: async () => {
            const landed = v(content);
            resolve({ ok: true, rev: landed.rev, seq: landed.seq, boot: landed.boot });
            await flushMicrotasks();
            return landed;
          },
        });
      }),
    hooks: {
      install: (_p, version) => installs.push(version),
      hold: (_p, version) => holds.push(version),
      changed: () => {},
      failed: (_p, message) => failures.push(message),
      wrote: (...write) => wrote.push(write),
      unplaced,
    },
  });
  return { sync, calls, installs, holds, failures, wrote, unplaced };
}

async function flushMicrotasks() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

/** Runs due timers (the write debounce) and the microtasks they start. */
async function tick(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
  await flushMicrotasks();
}

beforeEach(() => {
  vi.useFakeTimers();
  seq = 0;
});
afterEach(() => {
  vi.useRealTimers();
});

describe('FileSync writer', () => {
  it('sends the text current at send time, one write at a time, against the base version', async () => {
    const { sync, calls } = setup();
    const a = v('A');
    sync.load(P, a);
    sync.edit(P, 'A1', { user: true, delay: 300 });
    sync.edit(P, 'A12', { user: true, delay: 300 });
    await tick(300);
    expect(calls.map((c) => [c.content, c.expectedRev])).toEqual([['A12', a.rev]]);
    sync.edit(P, 'A123', { user: true, delay: 300 });
    await tick(300);
    expect(calls).toHaveLength(1); // the first is still out
    expect(sync.saveState(P)).toBe('saving');
    const landed = await calls[0].land();
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({ content: 'A123', expectedRev: landed.rev });
    await calls[1].land();
    expect(sync.saveState(P)).toBe('saved');
    expect(sync.isDirty(P)).toBe(false);
  });

  it('reports a failed write and leaves the edit dirty until the next edit retries', async () => {
    const { sync, calls, failures } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'B', { user: true });
    await tick();
    await calls[0].answer({ ok: false, error: 'disk full' });
    expect(failures).toEqual(['disk full']);
    expect(sync.saveState(P)).toBe('failed');
    expect(await sync.flushAndCheck(P)).toEqual({ ok: false, error: 'disk full' });
    sync.edit(P, 'BC', { user: true });
    await tick();
    expect(calls[1].content).toBe('BC');
    await calls[1].land();
    expect(sync.saveState(P)).toBe('saved');
  });

  it('sends a failed write again on retry, and only a failed one', async () => {
    const { sync, calls } = setup();
    sync.load(P, v('A'));
    sync.retry(P); // nothing failed: nothing to send
    sync.edit(P, 'B', { user: true });
    await tick();
    await calls[0].answer({ ok: false, error: 'disk full' });
    sync.retry(P);
    await tick();
    expect(calls).toHaveLength(2);
    expect(calls[1].content).toBe('B');
    sync.retry(P); // already out again: not sent twice
    await tick();
    expect(calls).toHaveLength(2);
    await calls[1].land();
    expect(sync.saveState(P)).toBe('saved');
    sync.retry(P);
    await tick();
    expect(calls).toHaveLength(2);
  });

  it('leaves a newer edit to its debounce on retry', async () => {
    const { sync, calls } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'B', { user: true });
    await tick();
    await calls[0].answer({ ok: false, error: 'disk full' });
    sync.edit(P, 'BC', { user: true, delay: 300 });
    sync.retry(P);
    await tick();
    expect(calls).toHaveLength(1);
    await tick(300);
    expect(calls[1].content).toBe('BC');
  });

  it('never writes a file it has no version for', async () => {
    const { sync, calls } = setup();
    sync.edit(P, 'B', { user: true });
    await tick();
    expect(calls).toHaveLength(0);
  });
});

describe('FileSync.observe', () => {
  it('ignores a sighting stamped before one already taken (a late read after a save)', async () => {
    const { sync, calls, installs } = setup();
    sync.load(P, v('A'));
    const lateRead = v('A'); // the read went out before the save...
    sync.edit(P, 'U', { user: true });
    await tick();
    await calls[0].land(); // ...and its answer comes back after the save's
    expect(sync.observe(P, { ...lateRead, content: 'A', rev: 'rev:A' })).toBe('ignore');
    expect(sync.textOf(P)).toBe('U');
    expect(installs).toHaveLength(0);
  });

  it('installs a change when nothing of the reader is off disk', () => {
    const { sync, installs } = setup();
    sync.load(P, v('A'));
    const b = v('B');
    expect(sync.observe(P, b)).toBe('install');
    expect(installs).toEqual([b]);
    expect(sync.textOf(P)).toBe('B');
  });

  it('adopts a version equal to the tab text instead of holding it', async () => {
    const { sync, holds } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'B', { user: true, delay: 300 });
    expect(sync.observe(P, v('B'))).toBe('adopt');
    expect(holds).toHaveLength(0);
    expect(sync.isDirty(P)).toBe(false);
  });

  it('holds both versions when typing is off disk, and writes nothing until the reader picks', async () => {
    const { sync, calls, holds } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'A mine', { user: true, delay: 300 });
    const b = v('B agent');
    expect(sync.observe(P, b)).toBe('hold');
    expect(holds).toEqual([b]);
    await tick(300);
    expect(calls).toHaveLength(0);
    expect(sync.textOf(P)).toBe('A mine');
    expect(sync.saveState(P)).toBe('failed');
    expect(sync.isDirty(P)).toBe(true);
  });

  it('holds a change on a tab the reader is not looking at, the same way', () => {
    const { sync } = setup();
    sync.load('/docs/b.md', v('A'));
    sync.edit('/docs/b.md', 'A comment', { user: true });
    expect(sync.observe('/docs/b.md', v('B'))).toBe('hold');
  });

  it('holds on a refused save, whichever of the refusal and the watcher comes first', async () => {
    for (const order of ['409 first', 'watcher first'] as const) {
      const { sync, calls, holds } = setup();
      sync.load(P, v('A'));
      sync.edit(P, 'mine', { user: true });
      await tick();
      const agent = v('agent');
      const refused = { ...agent, seq: ++seq };
      if (order === '409 first') {
        await calls[0].answer({ ok: false, conflict: refused });
        sync.observe(P, agent); // older stamp than the refusal's read
      } else {
        sync.observe(P, agent);
        await calls[0].answer({ ok: false, conflict: refused });
      }
      expect(holds.length).toBeGreaterThanOrEqual(1);
      expect(sync.heldOf(P)).toMatchObject({ content: 'agent' });
      expect(sync.textOf(P)).toBe('mine');
    }
  });

  it('lets go of a hold made while its own save was out, once that save answers', async () => {
    const { sync, calls, installs } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'mine', { user: true });
    await tick();
    // The save lands, an agent then writes, and the watcher's frame for the
    // agent's version beats the save's answer.
    const putSeq = ++seq;
    const agent = v('mine + agent');
    expect(sync.observe(P, agent)).toBe('hold');
    await calls[0].answer({ ok: true, rev: 'rev:mine', seq: putSeq, boot: BOOT });
    expect(sync.heldOf(P)).toBeNull();
    expect(installs).toEqual([agent]);
    expect(sync.isDirty(P)).toBe(false);
  });

  it('keeps that hold when the reader typed again before the answer', async () => {
    const { sync, calls } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'mine', { user: true });
    await tick();
    const putSeq = ++seq;
    sync.observe(P, v('mine + agent'));
    sync.edit(P, 'mine more', { user: true, delay: 300 });
    await calls[0].answer({ ok: true, rev: 'rev:mine', seq: putSeq, boot: BOOT });
    expect(sync.heldOf(P)).toMatchObject({ content: 'mine + agent' });
    expect(sync.textOf(P)).toBe('mine more');
  });

  it('a save made while a derived write is out follows it, and both land (#269)', async () => {
    const { sync, calls, holds, failures } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'A stamped', { user: false });
    await tick();
    sync.edit(P, 'A stamped, with a comment', { user: true });
    await tick();
    expect(calls).toHaveLength(1);
    const stamped = await calls[0].land();
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({
      content: 'A stamped, with a comment',
      expectedRev: stamped.rev,
    });
    await calls[1].land();
    expect(sync.isDirty(P)).toBe(false);
    expect([holds, failures]).toEqual([[], []]);
  });

  it('takes its own write seen before its answer as a landing, not a conflict', async () => {
    const { sync, calls, holds } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'A stamped', { user: false });
    await tick();
    sync.edit(P, 'A stamped + typing', { user: true, delay: 300 });
    // A read sees the derived write on disk before its answer arrives.
    expect(sync.observe(P, v('A stamped'))).toBe('ignore');
    expect(holds).toHaveLength(0);
    await calls[0].land();
    await tick(300);
    expect(calls[1]).toMatchObject({ content: 'A stamped + typing', expectedRev: 'rev:A stamped' });
  });

  it('reports no failure for a write seen landing before its answer was lost', async () => {
    const { sync, calls, failures } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'B', { user: true });
    await tick();
    // The watcher sees the write on disk, then the answer never arrives.
    expect(sync.observe(P, v('B'))).toBe('ignore');
    await calls[0].answer({ ok: false, error: 'Failed to fetch' });
    expect(failures).toEqual([]);
    expect(sync.failureOf(P)).toBeNull();
    expect(sync.saveState(P)).toBe('saved');
    expect(sync.isDirty(P)).toBe(false);
  });

  it('clears an earlier failure when its retry is seen landing and that answer is lost too', async () => {
    const { sync, calls, failures } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'B', { user: true });
    await tick();
    await calls[0].answer({ ok: false, error: 'disk full' });
    expect(sync.failureOf(P)).toBe('disk full');
    sync.retry(P);
    await tick();
    expect(sync.observe(P, v('B'))).toBe('ignore');
    await calls[1].answer({ ok: false, error: 'Failed to fetch' });
    expect(failures).toEqual(['disk full']);
    expect(sync.failureOf(P)).toBeNull();
    expect(sync.saveState(P)).toBe('saved');
    expect(sync.isDirty(P)).toBe(false);
  });

  it('clears the failure when a lost answer is followed by a sighting of the same text', async () => {
    const { sync, calls, failures } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'B', { user: true });
    await tick();
    await calls[0].answer({ ok: false, error: 'Failed to fetch' });
    expect(failures).toEqual(['Failed to fetch']);
    expect(sync.observe(P, v('B'))).toBe('adopt');
    expect(sync.failureOf(P)).toBeNull();
    expect(sync.saveState(P)).toBe('saved');
  });

  it('sends the typing made during a write seen landing, after its answer was lost', async () => {
    const { sync, calls, failures } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'B', { user: true });
    await tick();
    sync.edit(P, 'BC', { user: true, delay: 300 });
    expect(sync.observe(P, v('B'))).toBe('ignore');
    await calls[0].answer({ ok: false, error: 'Failed to fetch' });
    // The landed text was this write's, so it is not a failure; the typing
    // after it goes on its own.
    expect(failures).toEqual([]);
    await tick(300);
    expect(calls[1]).toMatchObject({ content: 'BC', expectedRev: 'rev:B' });
  });

  it('never holds over a derived edit (reply timestamps): the disk change installs', async () => {
    const { sync, calls, installs, holds } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'A stamped', { user: false });
    await tick();
    const b = v('B');
    await calls[0].answer({ ok: false, conflict: b });
    expect(holds).toHaveLength(0);
    expect(installs).toEqual([b]);
  });

  it('drops a hold when the disk goes back to the version the typing was built on', async () => {
    const { sync, calls } = setup();
    const a = v('A');
    sync.load(P, a);
    sync.edit(P, 'A mine', { user: true, delay: 300 });
    sync.observe(P, v('B'));
    expect(sync.heldOf(P)).not.toBeNull();
    sync.observe(P, { ...a, seq: ++seq });
    expect(sync.heldOf(P)).toBeNull();
    await tick(300);
    expect(calls[0]).toMatchObject({ content: 'A mine', expectedRev: a.rev });
  });

  it('drops answers from a server process that has been replaced', async () => {
    const { sync } = setup();
    sync.load(P, v('A', '1-old'));
    const beforeRestart = sync.mark();
    expect(sync.observe(P, v('B', '2-new'))).toBe('install');
    expect(sync.observe(P, { ...v('C', '1-old'), seq: 9999 }, beforeRestart)).toBe('ignore');
    expect(sync.textOf(P)).toBe('B');
  });

  it('holds a deletion while typing is off disk, and stops writing without it', async () => {
    const { sync, calls } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'A mine', { user: true, delay: 300 });
    expect(sync.observe(P, { gone: true, seq: ++seq, boot: BOOT })).toBe('hold');
    expect(heldKey(sync.heldOf(P)!)).toBe('gone');
    await tick(300);
    expect(calls).toHaveLength(0);
  });

  it('a deletion found by a derived write is held once the reader types', async () => {
    const { sync, calls, holds } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'A stamped', { user: false });
    await tick();
    await calls[0].answer({ ok: false, conflict: { gone: true, seq: ++seq, boot: BOOT } });
    expect(sync.heldOf(P)).toBeNull();
    sync.edit(P, 'A stamped mine', { user: true, delay: 300 });
    expect(heldKey(sync.heldOf(P)!)).toBe('gone');
    expect(holds).toHaveLength(1);
    expect(sync.saveState(P)).toBe('failed');
    await tick(300);
    expect(calls).toHaveLength(1);
  });

  it('a deletion with nothing unsaved is known at once, without counting as unsaved', () => {
    const changed: string[] = [];
    const sync = new Sync({
      put: () => new Promise<PutResult>(() => {}),
      hooks: { install: () => {}, hold: () => {}, changed: (p) => changed.push(p) },
    });
    sync.load(P, v('A'));
    changed.length = 0;
    expect(sync.isGoneOnDisk(P)).toBe(false);
    expect(sync.observe(P, { gone: true, seq: ++seq, boot: BOOT })).toBe('ignore');
    // Shown right away, before any typing.
    expect(sync.isGoneOnDisk(P)).toBe(true);
    expect(changed).toEqual([P]);
    // Nothing of the reader's is lost: no hold, no failed save, nothing to wait for.
    expect(sync.heldOf(P)).toBeNull();
    expect(sync.isDirty(P)).toBe(false);
    expect(sync.unsavedPaths()).toEqual([]);
    // Typing then holds the deletion, and it still reads as gone.
    sync.edit(P, 'A mine', { user: true, delay: 300 });
    expect(heldKey(sync.heldOf(P)!)).toBe('gone');
    expect(sync.isGoneOnDisk(P)).toBe(true);
  });

  it('a deleted file that comes back is no longer gone', () => {
    const { sync, installs } = setup();
    sync.load(P, v('A'));
    sync.observe(P, { gone: true, seq: ++seq, boot: BOOT });
    expect(sync.isGoneOnDisk(P)).toBe(true);
    expect(sync.observe(P, v('B'))).toBe('install');
    expect(installs.at(-1)).toMatchObject({ content: 'B' });
    expect(sync.isGoneOnDisk(P)).toBe(false);
  });

  it('a file recreated after a deletion is taken in as usual', async () => {
    const { sync, calls, installs } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'A stamped', { user: false });
    await tick();
    await calls[0].answer({ ok: false, conflict: { gone: true, seq: ++seq, boot: BOOT } });
    expect(sync.observe(P, v('B'))).toBe('install');
    expect(installs.at(-1)).toMatchObject({ content: 'B' });
    sync.edit(P, 'B mine', { user: true, delay: 300 });
    expect(sync.heldOf(P)).toBeNull();
    await tick(300);
    expect(calls[1]).toMatchObject({ content: 'B mine', expectedRev: 'rev:B' });
  });
});

describe('FileSync reader choices', () => {
  it('Keep my edits writes over exactly the version shown, and a newer one is held again', async () => {
    const { sync, calls } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'mine', { user: true, delay: 300 });
    const b = v('B');
    sync.observe(P, b);
    expect(sync.keepMine(P, 'rev:C')).toBe(false); // not the version on screen
    expect(sync.keepMine(P, heldKey(b))).toBe(true);
    await tick();
    expect(calls[0]).toMatchObject({ content: 'mine', expectedRev: b.rev });
    await calls[0].answer({ ok: false, conflict: v('C') });
    expect(sync.heldOf(P)).toMatchObject({ content: 'C' });
  });

  it('Keep my edits over a deletion recreates the file', async () => {
    const { sync, calls } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'mine', { user: true, delay: 300 });
    sync.observe(P, { gone: true, seq: ++seq, boot: BOOT });
    expect(sync.keepMine(P, 'gone')).toBe(true);
    await tick();
    expect(calls[0]).toMatchObject({ content: 'mine', expectedRev: null });
  });

  it('Restore file writes back a deleted file the reader had not edited', async () => {
    const { sync, calls } = setup();
    sync.load(P, v('A'));
    sync.observe(P, { gone: true, seq: ++seq, boot: BOOT });
    expect(sync.keepMine(P, 'rev:A')).toBe(false); // not the deletion on screen
    expect(sync.keepMine(P, 'gone')).toBe(true);
    expect(sync.isGoneOnDisk(P)).toBe(false);
    await tick();
    expect(calls[0]).toMatchObject({ content: 'A', expectedRev: null });
    await calls[0].land();
    expect(sync.isDirty(P)).toBe(false);
    expect(sync.saveState(P)).toBe('saved');
  });

  it('Restore file while a derived write is still out recreates the file once it answers', async () => {
    const { sync, calls } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'A stamped', { user: false });
    await tick();
    expect(calls).toHaveLength(1);
    sync.observe(P, { gone: true, seq: ++seq, boot: BOOT });
    expect(sync.isGoneOnDisk(P)).toBe(true);
    expect(sync.keepMine(P, 'gone')).toBe(true);
    // The write still out is refused: the file is gone, as Restore expects.
    await calls[0].answer({ ok: false, conflict: { gone: true, seq: ++seq, boot: BOOT } });
    expect(sync.heldOf(P)).toBeNull();
    await tick();
    expect(calls[1]).toMatchObject({ content: 'A stamped', expectedRev: null });
  });

  it('a late answer to a write that landed before the deletion does not undo Restore file', async () => {
    const { sync, calls } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'A stamped', { user: false });
    await tick();
    // That write lands on disk now, but its answer is slow.
    const landedSeq = ++seq;
    sync.observe(P, { gone: true, seq: ++seq, boot: BOOT });
    expect(sync.keepMine(P, 'gone')).toBe(true);
    await calls[0].answer({ ok: true, rev: 'rev:A stamped', seq: landedSeq, boot: BOOT });
    await tick();
    // The recreate still goes, and the tab reads as unsaved until it lands.
    expect(calls[1]).toMatchObject({ content: 'A stamped', expectedRev: null });
    expect(sync.unsavedPaths()).toEqual([P]);
    await calls[1].land();
    expect(sync.unsavedPaths()).toEqual([]);
  });

  it('Keep my edits recreates an emptied file once an earlier write is refused', async () => {
    const { sync, calls } = setup();
    sync.load(P, v('A'));
    sync.edit(P, '', { user: true });
    await tick();
    expect(calls).toHaveLength(1);
    sync.observe(P, { gone: true, seq: ++seq, boot: BOOT });
    expect(sync.keepMine(P, 'gone')).toBe(true);
    await calls[0].answer({ ok: false, conflict: { gone: true, seq: ++seq, boot: BOOT } });
    await tick();
    expect(calls[1]).toMatchObject({ content: '', expectedRev: null });
  });

  it('a file created over a recreate, then deleted, is held as the deletion', async () => {
    const { sync, calls } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'mine', { user: true, delay: 300 });
    sync.observe(P, { gone: true, seq: ++seq, boot: BOOT });
    expect(sync.keepMine(P, 'gone')).toBe(true);
    await tick();
    expect(calls[0]).toMatchObject({ content: 'mine', expectedRev: null });
    // Someone else created the file first: the recreate is refused and held.
    await calls[0].answer({ ok: false, conflict: v('B') });
    expect(sync.heldOf(P)).toMatchObject({ content: 'B' });
    // Then deleted it: the notice is about the deletion, not the gone B.
    sync.observe(P, { gone: true, seq: ++seq, boot: BOOT });
    expect(heldKey(sync.heldOf(P)!)).toBe('gone');
  });

  it('Restore file of an empty file chosen while a reload reads still writes it', async () => {
    const { sync, calls } = setup();
    sync.load(P, v(''));
    sync.observe(P, { gone: true, seq: ++seq, boot: BOOT });
    let answerRead!: (v: Observation | null) => void;
    const reload = sync.takeDisk(P, () => new Promise((r) => (answerRead = r)));
    await flushMicrotasks();
    expect(sync.keepMine(P, 'gone')).toBe(true);
    answerRead(null); // the read failed (the file is gone)
    await reload;
    await tick();
    expect(calls[0]).toMatchObject({ content: '', expectedRev: null });
  });

  it('Use the file on disk installs a fresh read and drops the typing it was shown', async () => {
    const { sync, installs } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'mine', { user: true, delay: 300 });
    const b = v('B');
    sync.observe(P, b);
    const c = v('C');
    await expect(sync.takeDisk(P, async () => c, heldKey(b))).resolves.toBe('installed');
    expect(installs).toEqual([c]);
    expect(sync.textOf(P)).toBe('C');
    expect(sync.isDirty(P)).toBe(false);
  });

  it('Use the file on disk takes an answer another reader of the file had first', async () => {
    const { sync } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'mine', { user: true, delay: 300 });
    const b = v('B');
    sync.observe(P, b);
    const again = v('B');
    const read = async () => {
      sync.observe(P, again);
      return again;
    };
    await expect(sync.takeDisk(P, read, heldKey(b))).resolves.toBe('installed');
    expect(sync.textOf(P)).toBe('B');
  });

  it('an edit made right after an install is unsaved work to anyone waiting for the file', async () => {
    const { sync, calls } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'A mine', { user: true, delay: 300 });
    const b = v('B');
    sync.observe(P, b);
    let answerRead!: (v: DiskVersion) => void;
    const taken = sync.takeDisk(
      P,
      () => new Promise((r) => (answerRead = r)),
      heldKey(b),
      (replaced, disk) => {
        expect([replaced, disk]).toEqual([{ base: 'A', unheard: [], local: 'A mine' }, 'B']);
        return () => sync.edit(P, 'B mine', { user: true });
      },
    );
    // Asked for while the read is out, as Duplicate does before it copies.
    let settled = false;
    const idle = sync.whenIdle(P).then(() => (settled = true));
    await Promise.resolve();
    answerRead(v('B'));
    await expect(taken).resolves.toBe('installed');
    await tick();
    expect(settled).toBe(false);
    expect(calls.map((c) => c.content)).toEqual(['B mine']);
    await calls[0].land();
    await idle;
    expect(sync.isDirty(P)).toBe(false);
  });

  it('keeps the reader’s text when what to carry over cannot be worked out', async () => {
    const { sync, installs } = setup();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    sync.load(P, v('A'));
    sync.edit(P, 'A mine', { user: true, delay: 300 });
    const b = v('B');
    sync.observe(P, b);
    const taken = sync.takeDisk(
      P,
      async () => v('C'),
      heldKey(b),
      () => {
        throw new Error('no');
      },
    );
    let settled = false;
    void sync.whenIdle(P).then(() => (settled = true));
    await expect(taken).resolves.toBe('read-failed');
    await tick();
    expect(sync.textOf(P)).toBe('A mine');
    expect(sync.isDirty(P)).toBe(true);
    expect(sync.heldOf(P)).toMatchObject({ content: 'C' });
    expect(settled).toBe(true);
    expect(installs).toHaveLength(0);
    log.mockRestore();
  });

  it('remembers the texts of failed writes until the version they were sent over is gone', async () => {
    const { sync, calls } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'A one', { user: true });
    await tick();
    await calls[0].answer({ ok: false, error: 'Failed to fetch' });
    sync.edit(P, 'A two', { user: true });
    await tick();
    await calls[1].answer({ ok: false, error: 'Failed to fetch' });
    expect(sync.unheardOf(P)).toEqual(['A one', 'A two']);
    // The first had landed: the disk holds it, with an agent's change on top.
    sync.observe(P, v('A one, agent'));
    expect(sync.unheardOf(P)).toEqual(['A one', 'A two']);
    await sync.takeDisk(P, async () => v('A one, agent'));
    expect(sync.unheardOf(P)).toEqual([]);
  });

  it('Use the file on disk keeps everything when the reader types during its read', async () => {
    const { sync, installs } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'mine', { user: true, delay: 300 });
    const b = v('B');
    sync.observe(P, b);
    const result = sync.takeDisk(
      P,
      async () => {
        sync.edit(P, 'mine more', { user: true, delay: 300 });
        return v('C');
      },
      heldKey(b),
    );
    await expect(result).resolves.toBe('typing');
    expect(installs).toHaveLength(0);
    expect(sync.textOf(P)).toBe('mine more');
    expect(sync.heldOf(P)).toMatchObject({ content: 'C' });
  });

  it('Use the file on disk does not install an older read over a newer sighting', async () => {
    const { sync, installs } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'mine', { user: true, delay: 300 });
    const b = v('B');
    sync.observe(P, b);
    const result = sync.takeDisk(
      P,
      async () => {
        const read = v('C');
        sync.observe(P, v('D')); // the watcher reports a newer version first
        return read;
      },
      heldKey(b),
    );
    await expect(result).resolves.toBe('superseded');
    expect(installs).toHaveLength(0);
    expect(sync.heldOf(P)).toMatchObject({ content: 'D' });
  });

  it('Use the file on disk keeps the hold when the read fails, and ignores a stale button', async () => {
    const { sync } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'mine', { user: true, delay: 300 });
    const b = v('B');
    sync.observe(P, b);
    await expect(sync.takeDisk(P, async () => null, heldKey(b))).resolves.toBe('read-failed');
    expect(sync.heldOf(P)).toBe(b);
    await expect(sync.takeDisk(P, async () => v('X'), 'rev:old')).resolves.toBe('stale-choice');
  });

  it('Reload waits for a write still out, so it cannot publish text the reload dropped', async () => {
    const { sync, calls, installs } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'mine', { user: true });
    await tick();
    let readStarted = false;
    const result = sync.takeDisk(P, async () => {
      readStarted = true;
      return v('mine');
    });
    await flushMicrotasks();
    expect(readStarted).toBe(false);
    await calls[0].land();
    await expect(result).resolves.toBe('installed');
    expect(readStarted).toBe(true);
    expect(installs.map((i) => i.content)).toEqual(['mine']);
    expect(calls).toHaveLength(1);
  });

  it('Reload shows a conflict found by a write it waited for instead of discarding the edit', async () => {
    const { sync, calls, installs } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'A comment', { user: true });
    await tick();
    const result = sync.takeDisk(P, async () => v('agent'));
    await calls[0].answer({ ok: false, conflict: v('agent') });
    await expect(result).resolves.toBe('held');
    expect(installs).toHaveLength(0);
    expect(sync.textOf(P)).toBe('A comment');
    expect(sync.heldOf(P)).toMatchObject({ content: 'agent' });
  });

  it('Reload with an edit made during its read raises no conflict when the read is our own write', async () => {
    const { sync, calls, holds } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'first', { user: true });
    await tick();
    const landedPromise = calls[0].land();
    const result = sync.takeDisk(P, async () => {
      sync.edit(P, 'first second', { user: true });
      return v('first');
    });
    await landedPromise;
    await expect(result).resolves.toBe('typing');
    expect(holds).toHaveLength(0);
    await tick();
    expect(calls[1]).toMatchObject({ content: 'first second', expectedRev: 'rev:first' });
  });

  it('Reload sends an edit still in its debounce before reading, instead of dropping it', async () => {
    const { sync, calls, installs } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'A comment', { user: true, delay: 300 });
    const result = sync.takeDisk(P, async () => v('A comment'));
    await flushMicrotasks();
    expect(calls.map((c) => c.content)).toEqual(['A comment']);
    await calls[0].land();
    await expect(result).resolves.toBe('installed');
    expect(installs.map((i) => i.content)).toEqual(['A comment']);
  });

  it('Reload while typing keeps the keystrokes made during the read', async () => {
    const { sync } = setup();
    sync.load(P, v('A'));
    const result = sync.takeDisk(P, async () => {
      sync.edit(P, 'A typed', { user: true, delay: 300 });
      return v('B');
    });
    await expect(result).resolves.toBe('typing');
    expect(sync.textOf(P)).toBe('A typed');
    expect(sync.heldOf(P)).toMatchObject({ content: 'B' });
  });
});

describe('FileSync settling (hand off, decks, drafts)', () => {
  it('a held file settles at once and reports not saved', async () => {
    const { sync } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'mine', { user: true, delay: 300 });
    sync.observe(P, v('B'));
    await sync.whenIdle(P);
    expect(sync.saveState(P)).toBe('failed');
    expect((await sync.flushAndCheck(P)).ok).toBe(false);
  });

  it('flushAndCheck sends typing still in its debounce and waits for it to land', async () => {
    const { sync, calls } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'mine', { user: true, delay: 300 });
    const done = sync.flushAndCheck(P);
    await flushMicrotasks();
    expect(calls).toHaveLength(1);
    await calls[0].land();
    await expect(done).resolves.toEqual({ ok: true });
  });

  it('closing without the edits drops unsent ones and ignores the answer of one still out', async () => {
    const { sync, calls } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'one', { user: true });
    await tick();
    sync.edit(P, 'two', { user: true, delay: 300 });
    sync.close(P, { discard: true });
    await calls[0].land();
    await tick(300);
    expect(calls).toHaveLength(1);
    expect(sync.has(P)).toBe(false);
  });

  it('closing lets a write already out finish, then forgets the file', async () => {
    const { sync, calls } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'one', { user: true });
    await tick();
    sync.close(P);
    const idle = sync.whenIdle(P);
    await calls[0].land();
    await idle;
    expect(sync.has(P)).toBe(false);
    expect(sync.textOf(P)).toBeUndefined();
  });
});

describe('FileSync ordering against late answers', () => {
  it('a write answered after a newer sighting puts that sighting in, not the write', async () => {
    const { sync, calls, installs } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'B', { user: true });
    await tick();
    const landed = v('B'); // the write lands
    const restored = v('A'); // then the agent puts A back, seen before the answer
    expect(sync.observe(P, restored)).toBe('ignore');
    await calls[0].answer({ ok: true, rev: landed.rev, seq: landed.seq, boot: BOOT });
    expect(sync.textOf(P)).toBe('A');
    expect(installs.at(-1)).toMatchObject({ content: 'A' });
    expect(sync.isDirty(P)).toBe(false);
  });

  it('holds that newer sighting instead when the reader typed after the write', async () => {
    const { sync, calls, holds } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'B', { user: true });
    await tick();
    const landed = v('B');
    sync.observe(P, v('A'));
    sync.edit(P, 'B more', { user: true, delay: 300 });
    await calls[0].answer({ ok: true, rev: landed.rev, seq: landed.seq, boot: BOOT });
    expect(holds.at(-1)).toMatchObject({ content: 'A' });
    expect(sync.textOf(P)).toBe('B more');
  });

  it('a sighting of its own write drops a hold that is older than it', async () => {
    const { sync, calls, installs } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'B', { user: true });
    await tick();
    const landed = v('B');
    expect(sync.observe(P, v('C'))).toBe('hold');
    expect(sync.observe(P, v('B'))).toBe('ignore');
    expect(sync.heldOf(P)).toBeNull();
    await calls[0].answer({ ok: true, rev: landed.rev, seq: landed.seq, boot: BOOT });
    expect(sync.heldOf(P)).toBeNull();
    expect(installs).toHaveLength(0);
    expect(sync.textOf(P)).toBe('B');
  });

  it('a read answering before the first load is placed once the load arrives', () => {
    const { sync, installs } = setup();
    const loaded = v('A');
    expect(sync.observe(P, v('B'))).toBe('ignore');
    sync.load(P, loaded);
    expect(sync.textOf(P)).toBe('B');
    expect(installs.map((i) => i.content)).toEqual(['B']);
  });

  it('an older read answering before the first load is dropped', () => {
    const { sync, installs } = setup();
    const early = v('old');
    sync.observe(P, early);
    sync.load(P, v('A'));
    expect(sync.textOf(P)).toBe('A');
    expect(installs).toHaveLength(0);
  });

  it('drops a late answer from the server a reopened tab loaded before a restart', () => {
    const { sync } = setup();
    sync.load(P, v('A', 'boot1'));
    const beforeRestart = sync.mark();
    sync.close(P);
    sync.load(P, v('A', 'boot2'));
    expect(sync.observe(P, { ...v('stale', 'boot1'), seq: 9999 }, beforeRestart)).toBe('ignore');
    expect(sync.observe(P, v('B', 'boot2'))).toBe('install');
  });

  it('Reload keeps an edit whose write failed while it waited', async () => {
    const { sync, calls, installs } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'A comment', { user: true });
    await tick();
    const result = sync.takeDisk(P, async () => v('A'));
    await calls[0].answer({ ok: false, error: 'disk full' });
    await expect(result).resolves.toBe('save-failed');
    expect(installs).toHaveLength(0);
    expect(sync.textOf(P)).toBe('A comment');
    expect(sync.isDirty(P)).toBe(true);
  });
});

describe('FileSync text that ends where the disk is', () => {
  it('typing undone back to the base raises no conflict with a later change', async () => {
    const { sync, calls } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'Ax', { user: true, delay: 300 });
    sync.edit(P, 'A', { user: true, delay: 300 });
    expect(sync.isDirty(P)).toBe(false);
    expect(sync.observe(P, v('B'))).toBe('install');
    await tick(300);
    expect(calls).toHaveLength(0);
  });

  it('typing that ends on the held version takes it as the base', async () => {
    const { sync, calls } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'mine', { user: true, delay: 300 });
    sync.observe(P, v('B'));
    sync.edit(P, 'B', { user: true, delay: 300 });
    expect(sync.heldOf(P)).toBeNull();
    expect(sync.isDirty(P)).toBe(false);
    sync.edit(P, 'B mine', { user: true, delay: 300 });
    await tick(300);
    expect(calls[0]).toMatchObject({ content: 'B mine', expectedRev: 'rev:B' });
  });

  it('typing that ends on the bytes of the write out is saved once that write lands', async () => {
    const { sync, calls } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'B', { user: true });
    await tick();
    sync.edit(P, 'BC', { user: true, delay: 300 });
    sync.edit(P, 'B', { user: true, delay: 300 });
    await tick(300);
    await calls[0].land();
    expect(sync.isDirty(P)).toBe(false);
    expect(sync.saveState(P)).toBe('saved');
    await expect(sync.flushAndCheck(P)).resolves.toEqual({ ok: true });
    expect(calls).toHaveLength(1);
  });
});

describe('FileSync: combinations a second review found', () => {
  it('a version taken in while a write is out makes a later copy of that write news, not an echo', async () => {
    const { sync, calls, installs } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'B', { user: true });
    await tick();
    const landed = v('B');
    sync.edit(P, 'C', { user: true, delay: 300 });
    expect(sync.observe(P, v('C'))).toBe('adopt'); // the agent wrote C too
    expect(sync.observe(P, v('B'))).toBe('install'); // then the agent wrote B
    await calls[0].answer({ ok: true, rev: landed.rev, seq: landed.seq, boot: BOOT });
    await tick(300);
    expect(calls).toHaveLength(1); // C is never sent over the agent's B
    expect(sync.textOf(P)).toBe('B');
    expect(installs.at(-1)).toMatchObject({ content: 'B' });
  });

  it("a derived write's own echo is still a landing while the reader types", async () => {
    const { sync, calls } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'A stamped', { user: false });
    await tick();
    sync.edit(P, 'A stamped mine', { user: true, delay: 300 });
    expect(sync.observe(P, v('A stamped'))).toBe('ignore');
    expect(sync.heldOf(P)).toBeNull();
    await calls[0].land();
    await tick(300);
    expect(calls[1]).toMatchObject({ content: 'A stamped mine', expectedRev: 'rev:A stamped' });
  });

  it('typing undone to the bytes of a write that lands under a newer hold takes that version in', async () => {
    const { sync, calls } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'B', { user: true });
    await tick();
    sync.edit(P, 'Bx', { user: true, delay: 300 });
    sync.edit(P, 'B', { user: true, delay: 300 });
    const landed = v('B');
    expect(sync.observe(P, v('C'))).toBe('hold');
    await calls[0].answer({ ok: true, rev: landed.rev, seq: landed.seq, boot: BOOT });
    expect(sync.heldOf(P)).toBeNull();
    expect(sync.textOf(P)).toBe('C');
    expect(sync.isDirty(P)).toBe(false);
  });

  it('a first load answered by a replaced server takes the newer sighting buffered for it', () => {
    const { sync } = setup();
    const Q = '/docs/q.md';
    sync.load(Q, v('q', 'boot1'));
    const stale = v('A', 'boot1');
    const beforeRestart = sync.mark();
    sync.load('/docs/r.md', v('r', 'boot2')); // the server restarted
    sync.observe(P, v('B', 'boot2'));
    sync.load(P, stale, beforeRestart);
    expect(sync.textOf(P)).toBe('B');
  });

  it('install hands over the text it replaces, and the last version that was on disk', async () => {
    const replaced: (string | undefined)[][] = [];
    const sync = new Sync({
      put: async () => ({ ok: false, error: 'unused' }),
      hooks: {
        install: (_p, _v, prior, base) => replaced.push([prior, base]),
        hold: () => {},
        changed: () => {},
      },
    });
    sync.load(P, v('A'));
    sync.edit(P, 'A, tidied', { user: false, delay: 300 });
    sync.observe(P, v('B'));
    // The reader gives up an edit for what is on disk.
    sync.edit(P, 'B, mine', { user: true, delay: 300 });
    sync.observe(P, v('C'));
    await sync.takeDisk(P, async () => v('C'), 'rev:C');
    expect(replaced.splice(0)).toEqual([
      ['A, tidied', 'A'],
      ['B, mine', 'B'],
    ]);
    // What puts work back on it sees to the rest.
    sync.edit(P, 'C, mine', { user: true, delay: 300 });
    sync.observe(P, v('D'));
    await sync.takeDisk(
      P,
      async () => v('D'),
      'rev:D',
      () => () => {},
    );
    expect(replaced).toEqual([['C, mine', undefined]]);
  });
});

describe('FileSync: settling the newest version first (third review)', () => {
  it('a write landing after a held version drops that hold before comparing texts', async () => {
    const { sync, calls } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'B', { user: true });
    await tick();
    expect(sync.observe(P, v('C'))).toBe('hold');
    sync.edit(P, 'C', { user: true, delay: 300 }); // the reader types the held text
    const landed = v('B'); // the agent put A back and the write then landed B
    await calls[0].answer({ ok: true, rev: landed.rev, seq: landed.seq, boot: BOOT });
    expect(sync.heldOf(P)).toBeNull();
    expect(sync.isDirty(P)).toBe(true); // C is not on disk: B is
    await tick(300);
    expect(calls[1]).toMatchObject({ content: 'C', expectedRev: 'rev:B' });
  });

  it('typing undone while a write is out lets its refusal install the disk version', async () => {
    const { sync, calls, installs } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'B', { user: true });
    await tick();
    sync.edit(P, 'A', { user: true, delay: 300 });
    await calls[0].answer({ ok: false, conflict: v('C') });
    expect(sync.heldOf(P)).toBeNull();
    expect(sync.textOf(P)).toBe('C');
    expect(installs.at(-1)).toMatchObject({ content: 'C' });
  });

  it('orders server processes by when they were asked, not by which answer arrives first', () => {
    const { sync, installs } = setup();
    sync.load(P, v('A', '1-old'));
    const beforeRestart = sync.mark();
    expect(sync.observe(P, v('B', '2-new'))).toBe('install');
    // A late answer from the old process, the first this store sees of it
    // after the new one: stale, and the new process stays current.
    expect(sync.observe(P, v('stale', '1-old'), beforeRestart)).toBe('ignore');
    expect(sync.observe(P, v('C', '2-new'))).toBe('install');
    expect(installs.map((i) => i.content)).toEqual(['B', 'C']);
  });

  it('drops a late answer from an older process once any file saw the newer one', () => {
    const { sync } = setup();
    const Q = '/docs/q.md';
    sync.load(P, v('A', '1-old'));
    const beforeRestart = sync.mark();
    sync.load(Q, v('q', '2-new')); // another file learned of the restart
    expect(sync.observe(P, v('stale', '1-old'), beforeRestart)).toBe('ignore');
    expect(sync.textOf(P)).toBe('A');
  });

  it('a first load and an earlier sighting from two processes are settled by the next read', () => {
    const { sync, unplaced } = setup();
    const atFirst = sync.mark();
    sync.observe(P, v('B', '2-new')); // the first evidence of the restart
    sync.load(P, v('A', '1-old'), atFirst);
    expect(unplaced).toHaveBeenCalledTimes(1);
    expect(sync.observe(P, v('B', '2-new'))).toBe('install');
    expect(sync.textOf(P)).toBe('B');
  });
});

describe('FileSync: refusals and process order (fourth review)', () => {
  it('holds a refusal against typing that matches an older held version', async () => {
    const { sync, calls, installs } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'B', { user: true, delay: 0 });
    await tick();
    expect(sync.observe(P, v('C'))).toBe('hold');
    sync.edit(P, 'C', { user: true, delay: 0 });
    await tick();
    await calls[0].answer({ ok: false, conflict: v('D') });
    expect(sync.heldOf(P)).toMatchObject({ content: 'D' });
    expect(sync.textOf(P)).toBe('C');
    expect(installs.map((i) => i.content)).not.toContain('D');
    expect(sync.isDirty(P)).toBe(true);
  });

  it('puts in a held version once a stale refusal finds the typing undone', async () => {
    const { sync, calls } = setup();
    const stale = v('X');
    sync.load(P, v('A'));
    sync.edit(P, 'B', { user: true, delay: 0 });
    await tick();
    expect(sync.observe(P, v('C'))).toBe('hold');
    sync.edit(P, 'A', { user: true, delay: 0 });
    await tick();
    await calls[0].answer({ ok: false, conflict: stale });
    expect(sync.heldOf(P)).toBeNull();
    expect(sync.textOf(P)).toBe('C');
    expect(sync.isDirty(P)).toBe(false);
  });

  it('sends again when a refusal is older than a sighting of its base from the same process', async () => {
    const { sync, calls, failures, holds } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'B', { user: true, delay: 0 });
    await tick();
    // The disk went to Z (the refusal's read) and back to A, and the frame
    // for A came in before the refusal did: the refusal is older news.
    const refusal = v('Z');
    expect(sync.observe(P, v('A'))).toBe('ignore');
    await calls[0].answer({ ok: false, conflict: refusal });
    await tick();
    expect(failures).toEqual([]);
    expect(holds).toEqual([]);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({ content: 'B', expectedRev: 'rev:A' });
    await calls[1].land();
    expect(sync.saveState(P)).toBe('saved');
    expect(sync.textOf(P)).toBe('B');
  });

  it('sends again only once per edit, then waits for Retry', async () => {
    const { sync, calls, failures } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'B', { user: true, delay: 0 });
    await tick();
    const first = v('Z');
    expect(sync.observe(P, v('A'))).toBe('ignore');
    await calls[0].answer({ ok: false, conflict: first });
    await tick();
    expect(calls).toHaveLength(2);
    // The same race again, for the same edit: no third write on its own.
    const second = v('Z');
    expect(sync.observe(P, v('A'))).toBe('ignore');
    await calls[1].answer({ ok: false, conflict: second });
    await tick();
    expect(calls).toHaveLength(2);
    expect(sync.saveState(P)).toBe('failed');
    expect(failures).toEqual([SAVE_KEPT_CHANGING]);
    expect(sync.textOf(P)).toBe('B');
    sync.retry(P);
    await tick();
    expect(calls).toHaveLength(3);
    await calls[2].land();
    expect(sync.saveState(P)).toBe('saved');
  });

  it('sends again after an earlier failed write when the refusal is older news', async () => {
    const { sync, calls, failures } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'B', { user: true, delay: 0 });
    await tick();
    await calls[0].answer({ ok: false, error: 'Disk full' });
    sync.retry(P);
    await tick();
    expect(calls).toHaveLength(2);
    const refusal = v('Z');
    expect(sync.observe(P, v('A'))).toBe('ignore');
    await calls[1].answer({ ok: false, conflict: refusal });
    await tick();
    expect(calls).toHaveLength(3);
    expect(failures).toEqual(['Disk full']);
    await calls[2].land();
    expect(sync.saveState(P)).toBe('saved');
  });

  it('only notes a deletion refused against typing that was undone meanwhile', async () => {
    const { sync, calls } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'B', { user: true, delay: 0 });
    await tick();
    sync.edit(P, 'A', { user: true, delay: 0 });
    await tick();
    await calls[0].answer({ ok: false, conflict: { gone: true, seq: ++seq, boot: BOOT } });
    expect(sync.heldOf(P)).toBeNull();
    expect(sync.isDirty(P)).toBe(false);
    expect(sync.saveState(P)).toBe('saved');
  });

  it('drops a held version from a replaced process instead of putting it in', async () => {
    const { sync, calls, installs } = setup();
    sync.load(P, v('A', '1-old'));
    sync.edit(P, 'B', { user: true, delay: 0 });
    await tick();
    expect(sync.observe(P, v('C', '1-old'))).toBe('hold');
    sync.edit(P, 'A', { user: true, delay: 0 });
    await tick();
    sync.observe('/docs/q.md', v('q', '2-new'));
    await calls[0].answer({ ok: false, conflict: v('D', '1-old') });
    expect(sync.heldOf(P)).toBeNull();
    expect(sync.textOf(P)).toBe('A');
    expect(installs.map((i) => i.content)).not.toContain('C');
  });

  it('shows a refused recreation of an emptied file as failed, not saved', async () => {
    const { sync, calls } = setup();
    sync.load(P, v('A'));
    sync.edit(P, '', { user: true, delay: 0 });
    await tick();
    await calls[0].answer({ ok: false, conflict: { gone: true, seq: ++seq, boot: BOOT } });
    const held = sync.heldOf(P)!;
    expect(sync.keepMine(P, heldKey(held))).toBe(true);
    await tick();
    expect(calls).toHaveLength(2);
    // Twice with a version older than the deletion: neither is news.
    await calls[1].answer({ ok: false, conflict: { ...v('Z'), seq: 0 } });
    await tick();
    expect(calls).toHaveLength(3);
    await calls[2].answer({ ok: false, conflict: { ...v('Z'), seq: 0 } });
    await tick();
    expect(calls).toHaveLength(3);
    expect(sync.saveState(P)).toBe('failed');
  });

  it('retires an older process once a file with no record yet saw a newer one', () => {
    const { sync } = setup();
    sync.load(P, v('A', '1-old'));
    const beforeRestart = sync.mark();
    expect(sync.observe('/docs/q.md', v('q', '2-new'))).toBe('ignore');
    expect(sync.observe(P, v('late', '1-old'), beforeRestart)).toBe('ignore');
    expect(sync.textOf(P)).toBe('A');
  });

  it('sends again when the refusal is from a process replaced since', async () => {
    const { sync, calls, failures } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'B', { user: true, delay: 0 });
    await tick();
    sync.observe('/docs/q.md', v('q', 'boot2'));
    await calls[0].answer({ ok: false, conflict: v('Z') });
    await tick();
    expect(calls).toHaveLength(2);
    await calls[1].answer({ ok: false, conflict: v('Y', 'boot2') });
    await tick();
    expect(calls).toHaveLength(2);
    expect(failures).toEqual([]);
    expect(sync.heldOf(P)).toMatchObject({ content: 'Y' });
    expect(sync.textOf(P)).toBe('B');
  });
});

// Which server process is the current one is told from what was asked when,
// not from the boots: `boot0` is a restart with the clock set back (#425).
describe.each(['boot0', 'boot2'])('FileSync: a server restarted as %s', (NEXT) => {
  it('takes its answers to what was asked since, and drops the old ones', () => {
    const { sync, installs } = setup();
    sync.load(P, v('A'));
    const beforeRestart = sync.mark();
    expect(sync.observe(P, v('B', NEXT))).toBe('install');
    expect(sync.observe(P, v('A'), beforeRestart)).toBe('ignore');
    expect(sync.observe('/docs/other.md', v('A'), beforeRestart)).toBe('ignore');
    expect(sync.observe(P, v('C', NEXT))).toBe('install');
    expect(installs.map((i) => i.content)).toEqual(['B', 'C']);
  });

  it('counts a save it took, and goes on saving', async () => {
    const { sync, calls, installs, holds } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'B', { user: true, delay: 0 });
    await tick();
    const landed = v('B', NEXT);
    await calls[0].answer({ ok: true, rev: landed.rev, seq: landed.seq, boot: NEXT });
    await tick();
    expect(calls).toHaveLength(1);
    expect(sync.saveState(P)).toBe('saved');
    sync.edit(P, 'C', { user: true, delay: 0 });
    await tick();
    expect(calls[1]).toMatchObject({ content: 'C', expectedRev: 'rev:B' });
    expect(installs).toEqual([]);
    expect(holds).toEqual([]);
  });

  it('holds the version it refused a save over, for the reader to choose', async () => {
    const { sync, calls, failures } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'B', { user: true, delay: 0 });
    await tick();
    const refusal = v('Z', NEXT);
    await calls[0].answer({ ok: false, conflict: refusal });
    await tick();
    expect(calls).toHaveLength(1);
    expect(failures).toEqual([]);
    expect(sync.heldOf(P)).toMatchObject({ content: 'Z' });
    expect(sync.keepMine(P, heldKey(refusal))).toBe(true);
    await tick();
    expect(calls[1]).toMatchObject({ content: 'B', expectedRev: 'rev:Z' });
  });

  it('keeps the edit held when a frame of the old stream comes in late', async () => {
    const { sync, calls } = setup();
    sync.load(P, v('A'));
    const oldStream = sync.mark();
    sync.edit(P, 'mine', { user: true, delay: 0 });
    await tick();
    await calls[0].answer({ ok: false, error: 'Failed to fetch' });
    // The write had landed, and the new process has another writer's text.
    expect(sync.observe(P, v('theirs', NEXT))).toBe('hold');
    expect(sync.observe(P, v('mine'), oldStream)).toBe('ignore');
    expect(sync.heldOf(P)).toMatchObject({ content: 'theirs' });
    expect(sync.isDirty(P)).toBe(true);
    expect(sync.textOf(P)).toBe('mine');
  });

  // Two servers took over while a save was out: the page hears from one of them
  // through another file, then the answer to the save from the other.
  describe('when the answer to a save is from a process that cannot be placed', () => {
    const saveAcrossTwoRestarts = async () => {
      const all = setup();
      const { sync, calls } = all;
      sync.load(P, v('X'));
      const before = sync.mark();
      sync.edit(P, 'Y', { user: true, delay: 0 });
      await tick();
      const other = () => sync.observe('/docs/q.md', v('q', 'other'), before);
      const answer = async () => {
        const landed = v('Y', NEXT);
        await calls[0].answer({ ok: true, rev: landed.rev, seq: landed.seq, boot: NEXT });
      };
      return { ...all, before, other, answer };
    };

    it('does not send it again over text put back since', async () => {
      const { sync, calls, installs, unplaced, other, answer } = await saveAcrossTwoRestarts();
      other();
      await answer();
      await tick();
      expect(calls).toHaveLength(1);
      expect(sync.isDirty(P)).toBe(false);
      expect(unplaced).toHaveBeenCalled();
      expect(sync.observe(P, v('X', NEXT))).toBe('install');
      expect(installs.at(-1)).toMatchObject({ content: 'X' });
    });

    it('nor when that process was heard from before, just as late', async () => {
      const { sync, calls, before, other, answer } = await saveAcrossTwoRestarts();
      other();
      sync.observe('/docs/q.md', v('q', NEXT), before);
      await answer();
      await tick();
      expect(calls).toHaveLength(1);
      expect(sync.isDirty(P)).toBe(false);
    });

    it('sends typing that ends on a version held before the save landed', async () => {
      const { sync, calls, other, answer } = await saveAcrossTwoRestarts();
      expect(sync.observe(P, v('H'))).toBe('hold');
      sync.edit(P, 'H', { user: true, delay: 0 });
      other();
      await answer();
      await tick();
      expect(calls[1]).toMatchObject({ content: 'H', expectedRev: 'rev:Y' });
      expect(sync.observe(P, v('Y', NEXT))).toBe('ignore');
      expect(sync.textOf(P)).toBe('H');
      expect(sync.saveState(P)).toBe('saving');
    });

    it.each(['before', 'after'])(
      'sends typing that ends on text the other one read, heard %s the answer',
      async (when) => {
        const { sync, calls, before, other, answer } = await saveAcrossTwoRestarts();
        sync.edit(P, 'X', { user: true, delay: 300 });
        other();
        const read = () => sync.observe(P, v('X', 'other'), before);
        if (when === 'before') read();
        await answer();
        if (when === 'after') read();
        await tick(300);
        expect(calls[1]).toMatchObject({ content: 'X', expectedRev: 'rev:Y' });
        expect(sync.observe(P, v('Y', NEXT))).toBe('ignore');
        expect(sync.textOf(P)).toBe('X');
      },
    );

    it('has the file read again when it ends a conflict the other one brought', async () => {
      const { sync, before, unplaced, other, answer } = await saveAcrossTwoRestarts();
      other();
      sync.observe('/docs/q.md', v('q', NEXT), before);
      expect(sync.observe(P, v('Z', 'other'))).toBe('hold');
      unplaced.mockClear();
      await answer();
      expect(unplaced).toHaveBeenCalled();
      expect(sync.observe(P, v('Z', 'other'))).toBe('install');
    });

    it('sends nothing of its own over a newer version taken in since', async () => {
      const { sync, calls, other, answer } = await saveAcrossTwoRestarts();
      other();
      expect(sync.observe(P, v('Y', 'other'))).toBe('ignore'); // the save, seen landing
      expect(sync.observe(P, v('Z', 'other'))).toBe('install');
      await answer();
      await tick();
      expect(calls).toHaveLength(1);
      expect(sync.textOf(P)).toBe('Z');
      expect(sync.isDirty(P)).toBe(false);
      expect(sync.observe(P, v('Y', 'other'))).toBe('install');
    });

    it('sends typing that ends on a version the other one brought, for the server to refuse', async () => {
      const { sync, calls, other, answer } = await saveAcrossTwoRestarts();
      other();
      sync.edit(P, 'H', { user: true, delay: 0 });
      expect(sync.observe(P, v('H2', 'other'))).toBe('hold');
      sync.edit(P, 'H2', { user: true, delay: 0 });
      await answer();
      await tick();
      expect(calls).toHaveLength(2);
      expect(calls[1]).toMatchObject({ content: 'H2', expectedRev: 'rev:Y' });
    });
  });

  it('asks again once for a process it cannot place, however much comes from it', () => {
    const { sync, unplaced } = setup();
    sync.load(P, v('A'));
    const before = sync.mark();
    sync.observe('/docs/q.md', v('q', 'other'));
    for (const text of ['B', 'C', 'D']) {
      expect(sync.observe(P, v(text, NEXT), before)).toBe('ignore');
    }
    expect(unplaced).toHaveBeenCalledTimes(1);
    // The replaced one's late words are no news either.
    expect(sync.observe(P, v('late'), before)).toBe('ignore');
    expect(unplaced).toHaveBeenCalledTimes(1);
    expect(sync.observe(P, v('B', NEXT))).toBe('install');
  });

  it('drops a read asked of a process in between that answers after it, and asks again', () => {
    const { sync, unplaced } = setup();
    sync.load(P, v('A'));
    const beforeRestart = sync.mark();
    expect(sync.observe(P, v('B', NEXT))).toBe('install');
    expect(unplaced).not.toHaveBeenCalled();
    expect(sync.observe(P, v('between', 'boot00'), beforeRestart)).toBe('ignore');
    expect(sync.observe(P, v('between', 'boot11'), beforeRestart)).toBe('ignore');
    expect(unplaced).toHaveBeenCalledTimes(2);
    expect(sync.observe(P, v('C', NEXT))).toBe('install');
    expect(unplaced).toHaveBeenCalledTimes(2);
  });

  it('asks again when the page met the old process after asking the new one', () => {
    const { sync, unplaced } = setup();
    const atOpen = sync.mark();
    sync.load(P, v('A'), atOpen); // the old process's answer, handled first
    expect(sync.observe(P, v('B', NEXT), atOpen)).toBe('ignore');
    expect(unplaced).toHaveBeenCalledTimes(1);
    expect(sync.observe(P, v('B', NEXT))).toBe('install');
  });

  it('does not go back to the old process for a sighting kept from before its first load', () => {
    const { sync } = setup();
    sync.load('/docs/q.md', v('q'));
    const beforeRestart = sync.mark();
    const loaded = v('A');
    sync.observe(P, v('A2'), beforeRestart);
    sync.observe('/docs/q.md', v('q2', NEXT));
    const stream = sync.mark();
    sync.load(P, loaded, beforeRestart);
    expect(sync.observe(P, v('B', NEXT), stream)).toBe('install');
  });

  // The page asked for the file before it first heard from the process it
  // trusts, so whether the answer's process came before or after is not known.
  describe('with a first load that cannot be placed', () => {
    const load = () => {
      const all = setup();
      const beforeRestart = all.sync.mark();
      all.sync.load('/docs/q.md', v('q'));
      all.sync.load(P, v('A', NEXT), beforeRestart);
      return all;
    };

    it.each([BOOT, NEXT])('saves over it once, with the answer from %s', async (from) => {
      const { sync, calls, failures } = load();
      expect(sync.textOf(P)).toBe('A');
      sync.edit(P, 'B', { user: true, delay: 0 });
      await tick();
      const landed = v('B', from);
      await calls[0].answer({ ok: true, rev: landed.rev, seq: landed.seq, boot: from });
      await tick();
      expect(calls).toHaveLength(1);
      expect(sync.saveState(P)).toBe('saved');
      expect(failures).toEqual([]);
      expect(sync.observe(P, v('C', from))).toBe('install');
    });

    it.each([BOOT, NEXT])('holds the refusal of a save over it from %s', async (from) => {
      const { sync, calls } = load();
      sync.edit(P, 'B', { user: true, delay: 0 });
      await tick();
      await calls[0].answer({ ok: false, conflict: v('Z', from) });
      await tick();
      expect(calls).toHaveLength(1);
      expect(sync.heldOf(P)).toMatchObject({ content: 'Z' });
    });

    it.each([BOOT, NEXT])('reloads from %s', async (from) => {
      const { sync } = load();
      expect(await sync.takeDisk(P, async () => v('Z', from))).toBe('installed');
      expect(sync.textOf(P)).toBe('Z');
    });
  });
});

describe('leaving the page', () => {
  it('lists a file as unsaved from its first keystroke until its write lands', async () => {
    const { sync, calls } = setup();
    sync.load(P, v('A'));
    expect(sync.unsavedPaths()).toEqual([]);
    sync.edit(P, 'A1', { user: true, delay: 300 });
    expect(sync.unsavedPaths()).toEqual([P]);
    sync.flushAll();
    await flushMicrotasks();
    expect(calls).toHaveLength(1); // sent now, without waiting out the debounce
    expect(sync.unsavedPaths()).toEqual([P]);
    await calls[0].land();
    expect(sync.unsavedPaths()).toEqual([]);
  });

  it('keeps a held or failed file unsaved, and a closed tab only while its write is out', async () => {
    const { sync, calls } = setup();
    const a = v('A');
    sync.load(P, a);
    sync.edit(P, 'A1', { user: true });
    await tick();
    await calls[0].answer({ ok: false, conflict: v('B') });
    expect(sync.heldOf(P)).not.toBeNull();
    expect(sync.unsavedPaths()).toEqual([P]);

    const Q = '/docs/q.md';
    sync.load(Q, v('Q'));
    sync.edit(Q, 'Q1', { user: true });
    await tick();
    sync.close(Q);
    expect(sync.unsavedPaths()).toContain(Q);
    await calls[1].land();
    expect(sync.unsavedPaths()).not.toContain(Q);
  });
});

describe('FileSync fence (rename and trash)', () => {
  const Q = '/docs/renamed.md';

  it('keeps edits made while held, sends nothing, and sends them once on release', async () => {
    const { sync, calls } = setup();
    sync.load(P, v('A'));
    sync.hold(P);
    sync.edit(P, 'A1', { user: true, delay: 0 });
    await tick(1000);
    expect(calls).toHaveLength(0);
    expect(sync.isDirty(P)).toBe(true);
    expect(sync.hasUnsavedUserEdits(P)).toBe(true);
    expect(sync.textOf(P)).toBe('A1');
    // Held is not busy: a wait for writes already out does not wait on it.
    expect(sync.isBusy(P)).toBe(false);
    await sync.whenIdle(P);
    sync.release(P);
    await tick();
    expect(calls.map((c) => [c.path, c.content])).toEqual([[P, 'A1']]);
    await calls[0].land();
    await tick(1000);
    expect(calls).toHaveLength(1);
    expect(sync.isDirty(P)).toBe(false);
  });

  it('stops a debounce already running when the hold starts', async () => {
    const { sync, calls } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'A1', { user: true, delay: 300 });
    sync.hold(P);
    await tick(1000);
    expect(calls).toHaveLength(0);
    sync.release(P);
    await tick();
    expect(calls.map((c) => c.content)).toEqual(['A1']);
  });

  it('does not send a follow-up write while held after the write in flight lands', async () => {
    const { sync, calls } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'A1', { user: true });
    await tick();
    expect(calls).toHaveLength(1);
    sync.hold(P);
    sync.edit(P, 'A12', { user: true });
    const landed = await calls[0].land();
    await tick(1000);
    expect(calls).toHaveLength(1);
    sync.release(P);
    await tick();
    expect(calls[1]).toMatchObject({ path: P, content: 'A12', expectedRev: landed.rev });
  });

  it('moves a held record: release under the new path sends once there, on the same base', async () => {
    const { sync, calls } = setup();
    const a = v('A');
    sync.load(P, a);
    sync.hold(P);
    sync.edit(P, 'A1', { user: true });
    sync.rename(P, Q);
    expect(sync.has(P)).toBe(false);
    expect(sync.has(Q)).toBe(true);
    expect(sync.isDirty(Q)).toBe(true);
    await tick(1000);
    expect(calls).toHaveLength(0);
    sync.release(Q);
    await tick();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ path: Q, content: 'A1', expectedRev: a.rev });
  });

  it('re-arms a debounce under the new path, so the write is not lost to the old one', async () => {
    const { sync, calls } = setup();
    const a = v('A');
    sync.load(P, a);
    sync.edit(P, 'A1', { user: true, delay: 300 });
    sync.rename(P, Q);
    await tick(1000);
    expect(calls.map((c) => [c.path, c.content, c.expectedRev])).toEqual([[Q, 'A1', a.rev]]);
  });

  it('refuses to move a record while a write to the old path is in flight', async () => {
    const { sync, calls } = setup();
    sync.load(P, v('A'));
    sync.edit(P, 'A1', { user: true });
    await tick();
    expect(calls).toHaveLength(1);
    expect(() => sync.rename(P, Q)).toThrow();
    expect(sync.has(P)).toBe(true);
    expect(sync.has(Q)).toBe(false);
    await calls[0].land();
    expect(() => sync.rename(P, Q)).not.toThrow();
    expect(sync.has(Q)).toBe(true);
  });

  it('replaces a record already under the new path', async () => {
    const { sync, calls } = setup();
    sync.load(Q, v('old Q'));
    sync.edit(Q, 'old Q edited', { user: true, delay: 300 });
    sync.load(P, v('A'));
    sync.rename(P, Q);
    expect(sync.textOf(Q)).toBe('A');
    await tick(1000);
    expect(calls).toHaveLength(0);
  });

  it('a release with nothing held or due sends nothing', async () => {
    const { sync, calls } = setup();
    sync.load(P, v('A'));
    sync.hold(P);
    sync.release(P);
    sync.release('/docs/never-opened.md');
    await tick(1000);
    expect(calls).toHaveLength(0);
  });

  it('moves a hold with no record behind it, so a release under the new path lifts it', async () => {
    const { sync, calls } = setup();
    sync.hold(P);
    sync.rename(P, Q);
    sync.release(Q);
    // A new file at the old path saves.
    sync.load(P, v('new at P'));
    sync.edit(P, 'P1', { user: true, delay: 0 });
    await tick();
    expect(calls.map((c) => [c.path, c.content])).toEqual([[P, 'P1']]);
    await calls[0].land();
    // So does the file at the new path, which had no record when released.
    sync.load(Q, v('Q'));
    sync.edit(Q, 'Q1', { user: true, delay: 0 });
    await tick();
    expect(calls.map((c) => [c.path, c.content])).toEqual([
      [P, 'P1'],
      [Q, 'Q1'],
    ]);
  });

  it('moveHold moves only the hold, leaving records where they are', async () => {
    const { sync, calls } = setup();
    sync.load(Q, v('Q'));
    sync.hold(P);
    sync.moveHold(P, Q);
    expect(sync.has(Q)).toBe(true);
    sync.edit(Q, 'Q1', { user: true });
    await tick();
    expect(calls).toHaveLength(0);
    sync.release(Q);
    await tick();
    expect(calls.map((c) => [c.path, c.content])).toEqual([[Q, 'Q1']]);
  });

  it('a discarding close drops the hold with the record', async () => {
    const { sync, calls } = setup();
    sync.load(P, v('A'));
    sync.hold(P);
    sync.edit(P, 'A1', { user: true });
    sync.close(P, { discard: true });
    sync.load(P, v('A again'));
    sync.edit(P, 'A2', { user: true });
    await tick();
    expect(calls.map((c) => c.content)).toEqual(['A2']);
  });
});

describe('FileSync: what the reader changed on disk (wrote)', () => {
  it('tells the text each landed write replaced, and nothing for one that failed', async () => {
    const { sync, calls, wrote } = setup();
    sync.load(P, v('one'));
    sync.edit(P, 'two', { user: true });
    await tick();
    expect(wrote).toEqual([]);
    await calls[0].land();
    expect(wrote).toEqual([[P, 'one', 'two']]);

    sync.edit(P, 'three', { user: true });
    await tick();
    await calls[1].answer({ ok: false, error: 'EIO' });
    sync.edit(P, 'four', { user: true });
    await tick();
    await calls[2].land();
    expect(wrote.slice(1)).toEqual([[P, 'two', 'four']]);
  });

  it("does not take an agent's write, or one refused for it, for the reader's", async () => {
    const { sync, calls, wrote } = setup();
    sync.load(P, v('one'));
    sync.observe(P, v('agent'));
    sync.edit(P, 'mine', { user: true });
    await tick();
    await calls[0].answer({ ok: false, conflict: v('agent again') });
    expect(wrote).toEqual([]);
    // Keep my edits: now it goes over that version.
    expect(sync.keepMine(P, 'rev:agent again')).toBe(true);
    await tick();
    await calls[1].land();
    expect(wrote).toEqual([[P, 'agent again', 'mine']]);
  });

  it('tells of a write whose tab closed while it was out', async () => {
    const { sync, calls, wrote } = setup();
    sync.load(P, v('one'));
    sync.edit(P, 'two', { user: true });
    await tick();
    sync.close(P);
    await calls[0].land();
    expect(wrote).toEqual([[P, 'one', 'two']]);
  });

  it('has nothing before a file the reader put back', async () => {
    const { sync, calls, wrote } = setup();
    sync.load(P, v('one'));
    sync.observe(P, { gone: true, seq: ++seq, boot: BOOT });
    expect(sync.keepMine(P, 'gone')).toBe(true);
    await tick();
    await calls[0].land();
    expect(wrote).toEqual([[P, null, 'one']]);
  });

  it.each(['before', 'after'])(
    'tells once of a write that landed but lost its answer, seen on disk %s it failed',
    async (when) => {
      const { sync, calls, wrote } = setup();
      sync.load(P, v('one'));
      sync.edit(P, 'two', { user: true });
      await tick();
      const lost = () => calls[0].answer({ ok: false, error: 'Failed to fetch' });
      if (when === 'after') await lost();
      sync.observe(P, v('two'));
      if (when === 'before') await lost();
      expect(wrote).toEqual([[P, 'one', 'two']]);
    },
  );
});

describe('FileSync: a text on its way to disk (sending)', () => {
  it('is told before the write, with the text it goes over', async () => {
    const order: string[] = [];
    const sync = new Sync({
      put: async (_p, content) => {
        order.push(`put ${content}`);
        return { ok: false, error: 'EIO' };
      },
      hooks: {
        install: () => {},
        hold: () => {},
        changed: () => {},
        sending: (_p, before, after) => {
          order.push(`${before} > ${after}`);
          return undefined;
        },
      },
    });
    sync.load(P, v('one'));
    sync.edit(P, 'two', { user: true });
    await tick();
    expect(order).toEqual(['one > two', 'put two']);
    // Over a deleted file there is nothing it takes the place of.
    sync.observe(P, { gone: true, seq: ++seq, boot: BOOT });
    sync.keepMine(P, 'gone');
    await tick();
    expect(order.slice(2)).toEqual(['put two']);
  });

  it('is taken back when it did not land', async () => {
    const back: string[] = [];
    let answer: PutResult;
    const sync = new Sync({
      put: async () => answer,
      hooks: {
        install: () => {},
        hold: () => {},
        changed: () => {},
        sending: (_p, before, after) => () => back.push(`${before} > ${after}`),
      },
    });
    const send = async (text: string, result: PutResult) => {
      answer = result;
      sync.edit(P, text, { user: true });
      await tick();
      return back.splice(0);
    };
    sync.load(P, v('one'));
    expect(await send('two', { ok: false, error: 'EIO' })).toEqual(['one > two']);
    // The disk has it after all: that try landed, and only its answer was lost.
    expect(await send('two!', { ok: false, conflict: v('two!') })).toEqual([]);
    expect(await send('three', { ok: false, conflict: v('agent') })).toEqual(['two! > three']);
  });
});

describe('FileSync.diskTextOf', () => {
  it('is the newest text on disk, not the text the tab holds', async () => {
    const { sync, calls } = setup();
    expect(sync.diskTextOf(P)).toBeUndefined();
    sync.load(P, v('one'));
    sync.edit(P, 'mine', { user: true });
    await tick();
    expect(sync.diskTextOf(P)).toBe('one');
    await calls[0].answer({ ok: false, conflict: v('agent') });
    expect(sync.diskTextOf(P)).toBe('agent');
    sync.observe(P, { gone: true, seq: ++seq, boot: BOOT });
    expect(sync.diskTextOf(P)).toBeUndefined();
  });
});
