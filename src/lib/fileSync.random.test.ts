import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FileSync, isGone, type Mark, type Observation, type PutResult } from './fileSync';

/**
 * Plays a page against a server, an agent and a reader, one step at a time in a
 * random order: a request can be handled and answered late, a watch frame can
 * wait, and the server can restart at any point. The rules in fileSync.ts are
 * about orders like these, and ones written by hand missed some. A failure
 * names its seed, which plays the same run again.
 */

const RUNS = 20_000;
const P = '/docs/p.md';
const OTHER = '/docs/other.md';

/** A small seeded generator (mulberry32). */
function seeded(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Frame = { path: string; version: Observation } | 'connected' | 'cut';

let timers = new Map<number, () => void>();
beforeEach(() => {
  let id = 0;
  timers = new Map();
  vi.stubGlobal('setTimeout', (fn: () => void) => {
    timers.set(++id, fn);
    return id;
  });
  vi.stubGlobal('clearTimeout', (timer: number) => timers.delete(timer));
});
afterEach(() => vi.unstubAllGlobals());

async function play(seed: number) {
  const random = seeded(seed);
  const pick = <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)];
  timers.clear();

  // The disk and the server that reads it.
  const disk = new Map<string, string | null>([
    [P, 'first'],
    [OTHER, 'other'],
  ]);
  const everOnDisk = ['first'];
  let server = 0;
  let seq = 0;
  let names = 0;
  const stamp = () => ({ seq: ++seq, boot: `server ${server}` });
  const versionOf = (path: string): Observation => {
    const content = disk.get(path) ?? null;
    return content === null
      ? { gone: true, ...stamp() }
      : { content, rev: `rev:${content}`, ...stamp() };
  };
  const write = (content: string | null) => {
    disk.set(P, content);
    if (content !== null) everOnDisk.push(content);
    if (stream?.server === server) stream.frames.push({ path: P, version: versionOf(P) });
  };

  // What is on its way: requests, first handled and then answered, and the
  // watch stream's frames, which stay in order.
  type Request = { handle: () => void; answer: (() => void) | null };
  let requests: Request[] = [];
  const request = <T>(handle: () => T, answered: (answer: T) => void) => {
    const r: Request = {
      answer: null,
      handle: () => {
        const answer = handle();
        r.answer = () => answered(answer);
      },
    };
    requests.push(r);
  };
  let stream: { server: number; asked: Mark; frames: Frame[] } | null = null;
  let connecting: Mark | null = null;
  let askAgain = false;

  // The page.
  const lost: string[] = [];
  let typed: string | null = null;
  const seen = ['first'];
  const sync = new FileSync({
    put: (path, content, expectedRev) =>
      new Promise<PutResult>((resolve) => {
        request<PutResult>(() => {
          const now = disk.get(path) ?? null;
          if ((now === null ? null : `rev:${now}`) !== expectedRev) {
            return { ok: false, conflict: versionOf(path) };
          }
          write(content);
          return { ok: true, rev: `rev:${content}`, ...stamp() };
        }, resolve);
      }),
    hooks: {
      install: (_path, version, prior) => {
        seen.push(version.content);
        // Typing may only be replaced once it was on disk.
        if (prior === typed && !everOnDisk.includes(prior)) lost.push(prior);
      },
      hold: () => {},
      changed: () => {},
      unplaced: () => (askAgain = true),
    },
  });
  const read = (path: string) => {
    const asked = sync.mark();
    request(
      () => versionOf(path),
      (version) => sync.observe(path, version, asked),
    );
  };
  const connect = () => {
    stream = null;
    connecting = sync.mark();
  };
  const type = (text: string) => {
    typed = text;
    seen.push(text);
    sync.edit(P, text, { user: true, delay: 1 });
  };

  /** What can happen next: something on its way arrives or, with `more`, something new. */
  const steps = (more: boolean) => {
    const next: Array<() => void> = requests.map((r) => () => {
      if (!r.answer) return r.handle();
      requests = requests.filter((other) => other !== r);
      r.answer();
    });
    for (const [id, fire] of timers) {
      next.push(() => {
        timers.delete(id);
        fire();
      });
    }
    if (connecting !== null) {
      const asked = connecting;
      next.push(() => {
        stream = { server, asked, frames: ['connected'] };
        connecting = null;
      });
    }
    const open = stream;
    if (open?.frames.length) {
      next.push(() => {
        const frame = open.frames.shift()!;
        if (frame === 'cut') connect();
        else if (frame === 'connected') [P, OTHER].forEach(read);
        else sync.observe(frame.path, frame.version, open.asked);
      });
    }
    if (askAgain) {
      next.push(() => {
        askAgain = false;
        connect();
      });
    }
    if (!more) return next;
    next.push(() => write(`agent ${++names}`));
    next.push(() => write(pick(everOnDisk)));
    if (random() < 0.05) next.push(() => write(null));
    if (random() < 0.8) next.push(() => read(OTHER));
    next.push(() => {
      server++;
      if (stream) {
        stream.server = -1;
        stream.frames.push('cut');
      }
    });
    if (sync.has(P)) {
      next.push(() => type(`typed ${++names}`));
      if (random() < 0.15) next.push(() => type(pick(seen)));
    }
    return next;
  };
  const step = async (more: boolean) => {
    const next = steps(more);
    if (!next.length) return false;
    pick(next)();
    for (let i = 0; i < 12; i++) await Promise.resolve();
    return true;
  };

  const atLoad = sync.mark();
  request(
    () => versionOf(P),
    (version) => {
      if (!isGone(version)) sync.load(P, version, atLoad);
    },
  );
  connect();
  for (let i = 0; i < 45; i++) await step(true);
  let left = 600;
  while (left-- && (await step(false)));

  // Everything has arrived: the page is in step with the disk, or says why not.
  const held = sync.heldOf(P);
  const shown = held ? (isGone(held) ? null : held.content) : (sync.textOf(P) ?? null);
  const knows =
    !sync.has(P) ||
    sync.failureOf(P) !== null ||
    (sync.isGoneOnDisk(P) ? disk.get(P) === null : shown === disk.get(P));
  return { lost, settled: left >= 0, knows };
}

it('keeps the reader’s typing and ends in step with the disk, whatever order things come in', async () => {
  for (let seed = 1; seed <= RUNS; seed++) {
    expect({ seed, ...(await play(seed)) }).toEqual({ seed, lost: [], settled: true, knows: true });
  }
}, 60_000);
