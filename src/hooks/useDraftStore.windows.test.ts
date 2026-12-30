// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';

import { useDraftStore } from './useDraftStore';
import { deleteTexts, putText, type DraftsFile } from '../../server/draft-texts';
import { newDraftIds, type StoredDraft } from '../lib/comment-drafts';

// More than one window with the same file open (#284): several copies of the
// hook against the server's own decisions, over a network that can hold,
// reorder and lose requests and answers.

const A = '/docs/a.md';

/** One request on its way. Nothing happens to it until the test says so. */
interface Flight {
  method: string;
  url: string;
  body: Record<string, unknown> | null;
  /** The server has handled it: its answer is on the way back. */
  handled: boolean;
  /** The request reaches the server, or one that answers `instead`. */
  arrive(instead?: unknown): void;
  /** The answer reaches the page. */
  answer(): void;
  /** The connection breaks: before `arrive` the server never sees it. */
  lose(): void;
}

let data: DraftsFile;
let flights: Flight[];
/** Requests are handled and answered at once. */
let online: boolean;
/** The server cannot read the drafts of these. */
let unreadable: Set<string>;

function handle(method: string, url: string, body: Record<string, unknown> | null): unknown {
  if (method === 'GET') {
    const paths = new URL(url, 'http://x').searchParams.getAll('path');
    const drafts = Object.values(data.drafts).filter((d) => paths.includes(d.file));
    return {
      drafts: drafts.filter((d) => !unreadable.has(d.file)),
      skipped: paths.filter((p) => unreadable.has(p)),
    };
  }
  if (method === 'PUT') {
    const { basedOn, ...d } = body as unknown as StoredDraft & { basedOn: string[] };
    const r = putText(data, d, basedOn);
    return { applied: r.applied, draft: r.current, other: r.other !== undefined };
  }
  const id = decodeURIComponent(url.split('/')[3]);
  const { rev, basedOn } = body as { rev: number; basedOn: string[] };
  const r = deleteTexts(data, id, rev, basedOn, 0);
  return { ok: true, rev: r.rev, other: r.other !== null };
}

beforeEach(() => {
  vi.useFakeTimers();
  data = { version: 1, drafts: {}, tombstones: {} };
  flights = [];
  online = true;
  unreadable = new Set();
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      const url = String(input);
      const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
      return new Promise<Response>((resolve, reject) => {
        let result = '';
        const flight: Flight = {
          method,
          url,
          body,
          handled: false,
          arrive: (instead) => {
            if (flight.handled) return;
            flight.handled = true;
            result = JSON.stringify(instead ?? handle(method, url, body));
          },
          answer: () => {
            flight.arrive();
            flights.splice(flights.indexOf(flight), 1);
            resolve(new Response(result, { headers: { 'content-type': 'application/json' } }));
          },
          lose: () => {
            flights.splice(flights.indexOf(flight), 1);
            reject(new TypeError('Failed to fetch'));
          },
        };
        flights.push(flight);
        if (online) flight.answer();
      });
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Lets answers and due timers through. */
const pass = (ms = 0) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

type Window = ReturnType<typeof openWindow>;

function openWindow(files: string[] = [A]) {
  const hook = renderHook(({ files }) => useDraftStore(files), { initialProps: { files } });
  const store = () => hook.result.current;
  const all = () => store().draftsFor(files[0]);
  const find = (text: string) => {
    const d = all().find((x) => x.text === text);
    if (!d) throw new Error(`no draft "${text}", only ${all().map((x) => x.text)}`);
    return d;
  };
  /** A change to a draft, sent at once. Later than whatever came before it. */
  const change = (d: StoredDraft, over: Partial<StoredDraft>) => {
    let next!: StoredDraft;
    vi.setSystemTime(Date.now() + 1);
    act(() => {
      next = store().upsert({ ...d, ...over }, { immediate: true });
    });
    return next;
  };
  return {
    ...hook,
    store,
    all,
    find,
    change,
    texts: () =>
      all()
        .map((d) => d.text)
        .sort(),
    write: (text: string) =>
      change(
        {
          ...newDraftIds(),
          file: files[0],
          author: 'Sam',
          text,
          prefillPristine: false,
          failed: false,
          selection: { text: 'Root', contextBefore: '', contextAfter: '', offset: 0 },
          underDiff: false,
          docHash: 'h',
          rev: 0,
          createdAt: 1,
          updatedAt: 1,
        },
        {},
      ),
    reword: (from: string, to: string) => change(find(from), { text: to }),
    move: (text: string, docHash: string) => change(find(text), { docHash }),
    remove: (text: string) => act(() => store().remove(find(text).id)),
    refresh: () => act(() => store().refresh()),
  };
}

const stored = () =>
  Object.values(data.drafts)
    .map((d) => d.text)
    .sort();

/** Two windows that both show the stored draft X. */
async function two(): Promise<[Window, Window]> {
  const a = openWindow();
  await pass();
  a.write('X');
  await pass();
  const b = openWindow();
  await pass();
  expect(b.texts()).toEqual(['X']);
  return [a, b];
}

/** What a page opened now would show. */
async function reloaded(): Promise<string[]> {
  const w = openWindow();
  await pass();
  const texts = w.texts();
  w.unmount();
  return texts;
}

describe('two windows on one draft', () => {
  it('both reword it: both texts are kept, and neither window loses its own', async () => {
    const [a, b] = await two();
    const id = b.find('X').id;
    a.reword('X', 'Y');
    b.reword('X', 'Z');
    await pass();
    expect(stored()).toEqual(['Y', 'Z']);
    expect(b.texts()).toEqual(['Y', 'Z']);
    // The draft B has open is still B's: the other came in beside it.
    expect(b.store().get(id)?.text).toBe('Z');
    a.refresh();
    await pass();
    expect(a.texts()).toEqual(['Y', 'Z']);
    // From here on each goes on from what it shows.
    a.reword('Z', 'Z2');
    b.reword('Y', 'Y2');
    await pass();
    expect(stored()).toEqual(['Y2', 'Z2']);
  });

  it('one posts or discards it, the other had reworded it: the new text stays', async () => {
    const [a, b] = await two();
    b.reword('X', 'Y');
    await pass();
    a.remove('X');
    await pass();
    expect(stored()).toEqual(['Y']);
    // And the one that posted is told of it.
    expect(a.texts()).toEqual(['Y']);
  });

  it('one posts or discards it while the other types: the new text is stored', async () => {
    const [a, b] = await two();
    a.remove('X');
    await pass();
    b.reword('X', 'Y');
    await pass();
    expect(await reloaded()).toEqual(['Y']);
    expect(b.texts()).toEqual(['Y']);
  });

  it('one moves it, the other rewords it: the new text wins, in either order', async () => {
    const [a, b] = await two();
    a.move('X', 'moved');
    b.reword('X', 'Y');
    await pass();
    expect(stored()).toEqual(['Y']);

    a.refresh();
    await pass();
    b.reword('Y', 'Z');
    await pass();
    a.move('Y', 'moved again');
    await pass();
    expect(stored()).toEqual(['Z']);
    expect(a.texts()).toEqual(['Z']);
  });

  it('a write whose answer was lost does not bring back what was discarded since', async () => {
    const [a, b] = await two();
    online = false;
    a.reword('X', 'Y');
    flights[0].arrive();
    flights[0].lose();
    online = true;
    b.refresh();
    await pass();
    b.remove('Y');
    await pass();
    expect(stored()).toEqual([]);
    // A sends Y again after a second.
    await pass(1000);
    expect(stored()).toEqual([]);
    expect(a.texts()).toEqual([]);
  });

  it('both move it: the later move is the one kept, and shown in both', async () => {
    const [a, b] = await two();
    const id = b.find('X').id;
    a.move('X', 'here');
    b.move('X', 'there');
    await pass();
    expect(Object.values(data.drafts).map((d) => d.docHash)).toEqual(['there']);
    a.refresh();
    await pass();
    expect(a.find('X').docHash).toBe('there');
    // And the other way round, with the older count of changes.
    a.move('X', 'third');
    a.move('X', 'fourth');
    await pass();
    b.move('X', 'last');
    await pass();
    expect(b.store().get(id)?.docHash).toBe('last');
    expect(Object.values(data.drafts).map((d) => d.docHash)).toEqual(['last']);
  });

  it('a box closed untouched does not undo what the other window did', async () => {
    const [a, b] = await two();
    a.move('X', 'moved');
    await pass();
    const before = Object.values(data.drafts);
    // What closing the composer does: writes the record as it is.
    b.change(b.find('X'), {});
    await pass(5000);
    expect(Object.values(data.drafts)).toEqual(before);
  });

  it('a discard sent past a write still out takes that text too', async () => {
    const [a] = await two();
    online = false;
    a.reword('X', 'Y');
    a.remove('Y');
    act(() => a.store().flush());
    const [put, del] = flights;
    expect([put.method, del.method]).toEqual(['PUT', 'POST']);
    del.answer();
    put.answer();
    await pass();
    expect(stored()).toEqual([]);
    expect(a.texts()).toEqual([]);
  });

  it('a late answer does not bring back what was discarded since', async () => {
    const [a, b] = await two();
    a.reword('X', 'Y');
    await pass();
    online = false;
    b.reword('X', 'Z');
    const [late] = flights;
    late.arrive();
    online = true;
    a.remove('Y');
    await pass();
    b.refresh();
    await pass();
    expect(b.texts()).toEqual(['Z']);
    // It says there were other words. There are none by now.
    late.answer();
    await pass();
    expect(b.texts()).toEqual(['Z']);
  });

  it('two moves within one millisecond: the second is the one stored', async () => {
    const [a] = await two();
    act(() => {
      a.store().upsert({ ...a.find('X'), docHash: 'word' }, { immediate: true });
      a.store().upsert({ ...a.find('X'), docHash: 'paragraph' }, { immediate: true });
    });
    await pass();
    expect(Object.values(data.drafts).map((d) => d.docHash)).toEqual(['paragraph']);
  });

  it('two moves in one millisecond, one per window: both show the one stored', async () => {
    const [a, b] = await two();
    const at = (w: Window, offset: number) => {
      const d = w.find('X');
      const selection = { ...d.selection, offset };
      act(() => void w.store().upsert({ ...d, selection }, { immediate: true }));
    };
    at(a, 5);
    at(b, 9);
    await pass();
    const [d] = Object.values(data.drafts);
    expect(d.selection.offset).toBe(5);
    expect(b.find('X').selection.offset).toBe(5);
    expect(a.find('X').selection.offset).toBe(5);
  });

  it("writes and deletes name the server's id, for a server that goes by it", async () => {
    const [a, b] = await two();
    const id = b.find('X').id;
    a.reword('X', 'Y');
    await pass();
    b.refresh();
    await pass();
    expect(b.find('Y').id).not.toBe(id);
    online = false;
    b.reword('Y', 'Z');
    expect(flights[0].url).toContain(encodeURIComponent(id));
    expect(flights[0].body?.id).toBe(id);
    flights[0].answer();
    await pass();
    expect(b.texts()).toEqual(['Z']);
    b.remove('Z');
    expect(flights[0].url).toContain(encodeURIComponent(id));
  });

  it('a server older than the page that already has the words has them', async () => {
    const [a] = await two();
    online = false;
    const y = a.reword('X', 'Y');
    flights[0].arrive();
    flights[0].lose();
    await pass(1000);
    // It goes by `rev`, and refuses an equal one with the record it holds.
    flights[0].arrive({ applied: false, draft: { ...y } });
    flights[0].answer();
    online = true;
    await pass();
    expect(a.store().get(y.id)?.text).toBe('Y');
    a.refresh();
    await pass();
    expect(a.texts()).toEqual(['Y']);
  });

  it('Undo after the other window reworded it brings back a second draft', async () => {
    const [a, b] = await two();
    const removed = a.find('X');
    a.remove('X');
    await pass();
    b.reword('X', 'Y');
    await pass();
    act(() => a.store().restore(removed));
    await pass();
    expect(await reloaded()).toEqual(['X', 'Y']);
  });
});

describe('reading the drafts again', () => {
  it('a window that gets the focus shows what the other did', async () => {
    const [a, b] = await two();
    a.write('other');
    a.reword('X', 'Y');
    await pass();
    expect(b.texts()).toEqual(['X']);
    act(() => void window.dispatchEvent(new Event('focus')));
    await pass();
    expect(b.texts()).toEqual(['Y', 'other']);
    a.remove('Y');
    a.remove('other');
    await pass();
    act(() => void window.dispatchEvent(new Event('focus')));
    await pass();
    expect(b.texts()).toEqual([]);
  });

  it('does not re-render when nothing changed', async () => {
    const [, b] = await two();
    const before = b.store();
    b.refresh();
    await pass();
    expect(b.store()).toBe(before);
  });

  it('takes a new place of the same words', async () => {
    const [a, b] = await two();
    const id = b.find('X').id;
    a.move('X', 'moved');
    await pass();
    b.refresh();
    await pass();
    expect(b.store().get(id)?.docHash).toBe('moved');
  });

  it('keeps words that are not stored yet', async () => {
    const [a, b] = await two();
    a.remove('X');
    await pass();
    act(() => {
      b.store().upsert({ ...b.find('X'), text: 'typing' });
    });
    b.refresh();
    await pass();
    expect(b.texts()).toEqual(['typing']);
    await pass(5000);
    expect(stored()).toEqual(['typing']);
  });

  it('keeps words stored after the read was made', async () => {
    const [, b] = await two();
    online = false;
    b.refresh();
    const [read] = flights;
    read.arrive();
    online = true;
    b.write('since');
    await pass();
    read.answer();
    await pass();
    expect(b.texts()).toEqual(['X', 'since']);
  });

  it('does not bring back what was discarded after the read was made', async () => {
    const [, b] = await two();
    online = false;
    b.refresh();
    const [read] = flights;
    read.arrive();
    online = true;
    b.remove('X');
    await pass();
    read.answer();
    await pass();
    expect(b.texts()).toEqual([]);
  });

  it('goes by the newest read only', async () => {
    const [a, b] = await two();
    online = false;
    b.refresh();
    const [older] = flights;
    older.arrive();
    a.write('new');
    flights.at(-1)!.answer();
    b.refresh();
    const newer = flights.at(-1)!;
    newer.answer();
    await pass();
    expect(b.texts()).toEqual(['X', 'new']);
    older.answer();
    await pass();
    expect(b.texts()).toEqual(['X', 'new']);
  });

  it('a tab opened again shows what became of its drafts meanwhile', async () => {
    const [a, b] = await two();
    b.rerender({ files: [] });
    a.reword('X', 'Y');
    await pass();
    b.rerender({ files: [A] });
    await pass();
    expect(b.texts()).toEqual(['Y']);
  });

  it('a file renamed in the other window has its draft under the new name', async () => {
    const [, b] = await two();
    b.rerender({ files: [] });
    for (const d of Object.values(data.drafts)) d.file = '/docs/new.md';
    b.rerender({ files: ['/docs/new.md'] });
    await pass();
    expect(
      b
        .store()
        .draftsFor('/docs/new.md')
        .map((d) => d.text),
    ).toEqual(['X']);
    expect(b.texts()).toEqual([]);
  });

  it('a file put back from the Trash shows a draft the server still has', async () => {
    const [, b] = await two();
    act(() => b.store().forgetFile(A));
    b.rerender({ files: [] });
    await pass();
    b.rerender({ files: [A] });
    await pass();
    expect(b.texts()).toEqual(['X']);
  });

  it('takes nothing for gone when the server could not read them', async () => {
    const [, b] = await two();
    unreadable.add(A);
    b.refresh();
    await pass();
    expect(b.texts()).toEqual(['X']);
  });

  it('is dropped by a rename or a trash of the file meanwhile', async () => {
    const [, b] = await two();
    online = false;
    b.refresh();
    const [read] = flights;
    // Read after the server moved the drafts, before this page heard.
    for (const d of Object.values(data.drafts)) d.file = '/docs/new.md';
    read.arrive();
    act(() => b.store().hold(A));
    read.answer();
    await pass();
    expect(b.texts()).toEqual(['X']);
  });

  it('nor does one of the new name, made before the file had it', async () => {
    const B = '/docs/b.md';
    const [, b] = await two();
    // A tab on the new name is open already, with no file there.
    b.rerender({ files: [A, B] });
    await pass();
    const id = b.find('X').id;
    act(() => b.store().hold(A));
    online = false;
    b.refresh();
    const [read] = flights;
    expect(read.url).toContain('b.md');
    read.arrive();
    for (const d of Object.values(data.drafts)) d.file = B;
    act(() => b.store().release(A, B));
    read.answer();
    await pass();
    expect(b.store().get(id)?.text).toBe('X');
  });

  it('a draft discarded there while its renamed file loads does not come back', async () => {
    const B = '/docs/b.md';
    const [a, b] = await two();
    const x = b.find('X');
    act(() => b.store().hold(A));
    b.move('X', 'moved');
    for (const d of Object.values(data.drafts)) d.file = B;
    online = false;
    act(() => b.store().release(A, B));
    b.rerender({ files: [B] });
    const [move, load] = flights;
    expect([move.method, load.method]).toEqual(['PUT', 'GET']);
    load.arrive();
    online = true;
    deleteTexts(data, x.id, 9, [x.commentId], 0);
    move.answer();
    await pass();
    expect(b.store().draftsFor(B)).toEqual([]);
    load.answer();
    await pass();
    expect(b.store().draftsFor(B)).toEqual([]);
    a.unmount();
  });

  it('words of another window heard of during a trash show once it is called off', async () => {
    const [a, b] = await two();
    a.reword('X', 'Y');
    await pass();
    online = false;
    b.remove('X');
    act(() => b.store().hold(A));
    online = true;
    flights[0].answer();
    await pass();
    expect(b.texts()).toEqual([]);
    act(() => b.store().release(A));
    await pass();
    expect(b.texts()).toEqual(['Y']);
  });

  it('a read that fails is made again', async () => {
    const [a, b] = await two();
    a.reword('X', 'Y');
    await pass();
    online = false;
    b.remove('X');
    flights[0].answer();
    await pass();
    expect(flights.map((f) => f.method)).toEqual(['GET']);
    flights[0].lose();
    await pass();
    expect(b.texts()).toEqual([]);
    online = true;
    await pass(5000);
    expect(b.texts()).toEqual(['Y']);
  });

  it('a draft whose file was renamed there, and renamed back, returns', async () => {
    const [, b] = await two();
    for (const d of Object.values(data.drafts)) d.file = '/docs/new.md';
    b.refresh();
    await pass();
    expect(b.texts()).toEqual([]);
    for (const d of Object.values(data.drafts)) d.file = A;
    b.refresh();
    await pass();
    expect(b.texts()).toEqual(['X']);
  });
});

/** A small seeded generator (mulberry32), so a failing run can be repeated. */
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('any order of events', () => {
  // A text is live until a reader, in a window that shows it, types over it,
  // posts it or discards it. Once every request has got through, the live
  // texts are what is stored, no more and no less.
  const RUNS = 150;
  const STEPS = 45;

  it.each(Array.from({ length: 10 }, (_, i) => i))(
    'stores exactly what is live (%i)',
    async (n) => {
      for (let run = 0; run < RUNS / 10; run++) {
        const seed = n * 100_000 + run;
        const log: string[] = [];
        try {
          await play(seed, log);
        } catch (err) {
          throw new Error(`seed ${seed}\n${log.join('\n')}\n${String(err)}`, { cause: err });
        } finally {
          cleanup();
        }
      }
    },
  );

  async function play(seed: number, log: string[]) {
    const rand = random(seed);
    const pick = <T>(list: readonly T[]): T => list[Math.floor(rand() * list.length)];
    data = { version: 1, drafts: {}, tombstones: {} };
    flights = [];
    online = false;
    const live = new Map<string, string>();
    /** Where each text was last put, by any window. */
    const places = new Map<string, string>();
    const windows: (Window & { name: string; removed: StoredDraft | null; held: boolean })[] = [];
    let named = 0;
    let typed = 0;
    // A page that is gone cannot send again: what is out when one closes is
    // not lost any more.
    const safe = new Set<Flight>();
    const open = () => {
      windows.push({ ...openWindow(), name: `w${++named}`, removed: null, held: false });
    };
    open();
    if (rand() < 0.8) open();

    const step = () => {
      const w = pick(windows);
      const drafts = w.all();
      const d = drafts.length > 0 ? pick(drafts) : null;
      const say = (what: string) => log.push(`${w.name} ${what}`);
      const r = rand();
      if (r < 0.06 || (!d && r < 0.3)) {
        const next = w.write(`t${++typed}`);
        live.set(next.commentId, next.text);
        say(`writes ${next.text}`);
      } else if (d && r < 0.3) {
        const text = `t${++typed}`;
        let next!: StoredDraft;
        const immediate = rand() < 0.4;
        act(() => {
          next = w.store().upsert({ ...d, text }, { immediate, quiet: rand() < 0.5 });
        });
        live.delete(d.commentId);
        live.set(next.commentId, text);
        places.set(next.commentId, d.docHash);
        say(`rewords ${d.text} to ${text}`);
      } else if (d && r < 0.35) {
        w.change(d, { docHash: `h${++typed}` });
        places.set(d.commentId, `h${typed}`);
        say(`moves ${d.text}`);
      } else if (d && r < 0.42) {
        act(() => w.store().remove(d.id));
        live.delete(d.commentId);
        w.removed = d;
        say(`removes ${d.text}`);
      } else if (w.removed && r < 0.45) {
        const before = new Set(w.all().map((x) => x.id));
        act(() => w.store().restore(w.removed!));
        w.removed = null;
        const back = w.all().find((x) => !before.has(x.id))!;
        live.set(back.commentId, back.text);
        places.set(back.commentId, back.docHash);
        say(`undoes: ${back.text}`);
      } else if (r < 0.52) {
        w.refresh();
        say('reads again');
      } else if (r < 0.55) {
        act(() => w.store().flush());
        say('flushes');
      } else if (r < 0.58 && windows.length < 3) {
        open();
        log.push(`${windows.at(-1)!.name} opens`);
      } else if (r < 0.61 && windows.length > 1 && !w.held) {
        w.unmount();
        windows.splice(windows.indexOf(w), 1);
        for (const f of flights) safe.add(f);
        say('closes');
      } else if (r < 0.64) {
        // A trash or a rename that is called off.
        act(() => (w.held ? w.store().release(A) : w.store().hold(A)));
        w.held = !w.held;
        say(w.held ? 'holds its writes' : 'lets them go');
      } else if (flights.length > 0) {
        const f = pick(flights);
        const what = `${f.method} ${String(f.body?.text ?? f.body?.basedOn ?? '')}`;
        const q = rand();
        if (q < 0.3 && !f.handled) {
          f.arrive();
          log.push(`  arrives: ${what}`);
        } else if (q < 0.45 && (f.handled || !safe.has(f))) {
          log.push(`  lost ${f.handled ? 'answer' : 'request'}: ${what}`);
          f.lose();
        } else {
          f.answer();
          log.push(`  answered: ${what}`);
        }
      }
    };

    // Another window's words never take the place of what a draft id shows.
    let shown = new Map<string, string>();
    const snapshot = () => {
      const now = new Map<string, string>();
      for (const w of windows) for (const d of w.all()) now.set(`${w.name} ${d.id}`, d.text);
      return now;
    };
    for (let i = 0; i < STEPS; i++) {
      shown = snapshot();
      await pass(rand() < 0.3 ? Math.floor(rand() * 2500) : 1);
      for (const [key, text] of snapshot()) {
        if (shown.has(key)) expect(text, `${key} changed under the reader`).toBe(shown.get(key));
      }
      step();
    }

    // Everything gets through.
    online = true;
    for (const w of windows) if (w.held) act(() => w.store().release(A));
    for (let i = 0; i < 6; i++) {
      for (const f of [...flights]) f.answer();
      await pass(10_000);
    }
    expect(flights).toHaveLength(0);
    const expected = [...live.values()].sort();
    expect(stored()).toEqual(expected);
    for (const d of Object.values(data.drafts)) {
      expect(d.docHash, d.text).toBe(places.get(d.commentId) ?? 'h');
    }
    for (const w of windows) {
      w.refresh();
      await pass();
      expect(w.texts(), w.name).toEqual(expected);
      expect(w.store().saveError).toBe(false);
    }
  }
});
