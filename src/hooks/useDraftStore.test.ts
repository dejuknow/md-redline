// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';

import { DRAFT_SAVE_DEBOUNCE_MS, DRAFT_SAVE_MAX_WAIT_MS, useDraftStore } from './useDraftStore';
import { deleteTexts, putText, type DraftsFile } from '../../server/draft-texts';
import type { StoredDraft } from '../lib/comment-drafts';

interface Call {
  method: string;
  url: string;
  body: Record<string, unknown> | null;
  init: RequestInit;
}

/** An in-memory stand-in for the drafts routes, with knobs to fail or hold requests. */
function installServer() {
  const stored = new Map<string, StoredDraft>();
  const tombstones: DraftsFile['tombstones'] = {};
  const calls: Call[] = [];
  const state = {
    failures: 0,
    failStatus: 500,
    getFailures: 0,
    rejectFiles: new Set<string>(),
    holdGet: null as null | Promise<void>,
    /** Held until it resolves: the next PUT only. */
    holdNextPut: null as null | Promise<void>,
    /** Held until it resolves: the next delete only. */
    holdNextDelete: null as null | Promise<void>,
  };
  /** Runs one of the server's own decisions on what is stored. */
  const decide = <T>(fn: (data: DraftsFile) => T): T => {
    const data: DraftsFile = { version: 1, drafts: Object.fromEntries(stored), tombstones };
    const result = fn(data);
    stored.clear();
    for (const [id, d] of Object.entries(data.drafts)) stored.set(id, d);
    return result;
  };
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? 'GET';
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    calls.push({ method, url, body, init });
    if (method !== 'GET' && state.failures > 0) {
      state.failures--;
      return json({ error: 'nope' }, state.failStatus);
    }
    if (method === 'GET') {
      if (state.holdGet) await state.holdGet;
      if (state.getFailures > 0) {
        state.getFailures--;
        return json({ error: 'down' }, 500);
      }
      const all = new URL(url, 'http://x').searchParams.getAll('path');
      const paths = all.filter((p) => !state.rejectFiles.has(p));
      return json({
        drafts: [...stored.values()].filter((d) => paths.includes(d.file)),
        skipped: all.filter((p) => state.rejectFiles.has(p)),
      });
    }
    const id = decodeURIComponent(url.split('/')[3]);
    if (method === 'PUT') {
      if (state.holdNextPut) {
        const hold = state.holdNextPut;
        state.holdNextPut = null;
        await hold;
      }
      const { basedOn, ...d } = body as unknown as StoredDraft & { basedOn: string[] };
      if (state.rejectFiles.has(d.file)) return json({ error: 'gone' }, 403);
      const r = decide((data) => putText(data, d, basedOn));
      return json({ applied: r.applied, draft: r.current, other: r.other !== undefined });
    }
    if (state.holdNextDelete) {
      const hold = state.holdNextDelete;
      state.holdNextDelete = null;
      await hold;
    }
    const { rev, basedOn } = body as { rev: number; basedOn: string[] };
    const r = decide((data) => deleteTexts(data, id, rev, basedOn, Date.now()));
    return json({ ok: true, rev: r.rev, other: r.other !== null });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { stored, calls, state, fetchMock };
}

function draft(over: Partial<StoredDraft> = {}): Omit<StoredDraft, 'rev' | 'updatedAt'> {
  return {
    id: 'draft:a',
    // Unique, as in life: it names the draft's text.
    commentId: `c-${(over.id ?? 'draft:a').slice('draft:'.length)}`,
    file: '/docs/a.md',
    author: 'Dennis',
    text: 'hi',
    prefillPristine: false,
    failed: false,
    selection: { text: 'Root', contextBefore: '', contextAfter: '', offset: 0 },
    underDiff: false,
    docHash: 'h',
    createdAt: 1,
    ...over,
  };
}

const flushMicrotasks = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

const advance = async (ms: number) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
};

const writes = (calls: Call[]) => calls.filter((c) => c.method !== 'GET');

let server: ReturnType<typeof installServer>;

beforeEach(() => {
  vi.useFakeTimers();
  server = installServer();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function setup(files: string[] = ['/docs/a.md']) {
  return renderHook(({ files }) => useDraftStore(files), { initialProps: { files } });
}

describe('useDraftStore', () => {
  it('loads drafts for every open file once', async () => {
    server.stored.set('draft:x', { ...draft({ id: 'draft:x' }), rev: 1, updatedAt: 1 });
    const { result, rerender } = setup(['/docs/a.md', '/docs/b.md']);
    await advance(0);
    const gets = () => server.calls.filter((c) => c.method === 'GET');
    expect(gets()).toHaveLength(1);
    expect(gets()[0].url).toContain('path=%2Fdocs%2Fa.md');
    expect(gets()[0].url).toContain('path=%2Fdocs%2Fb.md');
    expect(result.current.draftsFor('/docs/a.md').map((d) => d.id)).toEqual(['draft:x']);

    rerender({ files: ['/docs/a.md', '/docs/b.md', '/docs/c.md'] });
    await advance(0);
    expect(gets()).toHaveLength(2);
    expect(gets()[1].url).toContain('path=%2Fdocs%2Fc.md');
    expect(gets()[1].url).not.toContain('a.md');
  });

  it('debounces typing into one write', async () => {
    const { result } = setup();
    await advance(0);
    act(() => {
      result.current.upsert(draft({ text: 'h' }));
    });
    await advance(100);
    act(() => {
      result.current.upsert(draft({ text: 'he' }));
    });
    await advance(100);
    act(() => {
      result.current.upsert(draft({ text: 'hel' }));
    });
    await advance(DRAFT_SAVE_DEBOUNCE_MS - 1);
    expect(writes(server.calls)).toHaveLength(0);
    await advance(1);
    const w = writes(server.calls);
    expect(w).toHaveLength(1);
    expect(w[0].method).toBe('PUT');
    expect(w[0].body).toMatchObject({ text: 'hel', rev: 3 });
  });

  it('quiet upserts do not re-render, and the debounced write carries the last text', async () => {
    let renders = 0;
    const { result } = renderHook(() => {
      renders += 1;
      return useDraftStore(['/docs/a.md']);
    });
    await advance(0);
    act(() => {
      result.current.upsert(draft({ text: 'h' }));
    });
    const store = result.current;
    const rendersBefore = renders;
    for (const text of ['he', 'hel', 'hell', 'hello']) {
      act(() => {
        result.current.upsert(draft({ text }), { quiet: true });
      });
    }
    expect(renders).toBe(rendersBefore);
    expect(result.current).toBe(store);
    // Readable at once, for a flush, set aside or resume of another draft.
    expect(result.current.get('draft:a')?.text).toBe('hello');

    await advance(DRAFT_SAVE_DEBOUNCE_MS);
    const w = writes(server.calls);
    expect(w).toHaveLength(1);
    expect(w[0].body).toMatchObject({ text: 'hello', rev: 5 });
    expect(renders).toBe(rendersBefore);
  });

  it('a quiet upsert is still sent by __mdrFlushDrafts', async () => {
    const { result } = setup();
    await advance(0);
    act(() => {
      result.current.upsert(draft({ text: 'h' }), { immediate: true });
    });
    await advance(0);
    act(() => {
      result.current.upsert(draft({ text: 'typed just before quit' }), { quiet: true });
    });
    expect(window.__mdrDraftsPending?.()).toBe(1);
    await act(async () => {
      await window.__mdrFlushDrafts?.();
    });
    const w = writes(server.calls);
    expect(w.at(-1)?.body).toMatchObject({ text: 'typed just before quit' });
    expect(window.__mdrDraftsPending?.()).toBe(0);
  });

  it('typing that never pauses is still written every max wait', async () => {
    const { result } = setup();
    await advance(0);
    let n = 0;
    const type = () =>
      act(() => {
        n += 1;
        result.current.upsert(draft({ text: `t${n}` }), { quiet: true });
      });
    // A keystroke every 200 ms, never a debounce-long pause.
    type();
    for (let elapsed = 0; elapsed < DRAFT_SAVE_MAX_WAIT_MS - 200; elapsed += 200) {
      await advance(200);
      type();
    }
    expect(writes(server.calls)).toHaveLength(0);
    await advance(200);
    let w = writes(server.calls);
    expect(w).toHaveLength(1);
    expect(w[0].body).toMatchObject({ text: `t${n}` });

    // The next unsent change starts its own max wait.
    for (let elapsed = 0; elapsed < DRAFT_SAVE_MAX_WAIT_MS; elapsed += 200) {
      type();
      await advance(200);
    }
    w = writes(server.calls);
    expect(w).toHaveLength(2);
    expect(w[1].body).toMatchObject({ text: `t${n}` });
  });

  it('immediate upsert writes at once', async () => {
    const { result } = setup();
    await advance(0);
    act(() => {
      result.current.upsert(draft(), { immediate: true });
    });
    await advance(0);
    expect(writes(server.calls)).toHaveLength(1);
  });

  it('flushes pending writes on pagehide with keepalive', async () => {
    const { result } = setup();
    await advance(0);
    act(() => {
      result.current.upsert(draft());
    });
    expect(writes(server.calls)).toHaveLength(0);
    await act(async () => {
      window.dispatchEvent(new Event('pagehide'));
      await flushMicrotasks();
    });
    const w = writes(server.calls);
    expect(w).toHaveLength(1);
    expect(w[0].init.keepalive).toBe(true);
  });

  it('pagehide sends a write queued behind one in flight at once, with keepalive', async () => {
    const { result } = setup();
    await advance(0);
    let release!: () => void;
    server.state.holdNextPut = new Promise<void>((r) => (release = r));
    act(() => {
      result.current.upsert(draft({ text: 'first' }), { immediate: true });
    });
    await act(async () => {
      await flushMicrotasks();
    });
    expect(writes(server.calls)).toHaveLength(1);
    // Typed while the first write is still on the wire: queued behind it.
    act(() => {
      result.current.upsert(draft({ text: 'newer' }), { quiet: true });
    });
    expect(writes(server.calls)).toHaveLength(1);
    expect(window.__mdrDraftsPending?.()).toBe(1);

    await act(async () => {
      window.dispatchEvent(new Event('pagehide'));
      await flushMicrotasks();
    });
    const w = writes(server.calls);
    expect(w).toHaveLength(2);
    expect(w[1].method).toBe('PUT');
    expect(w[1].body).toMatchObject({ text: 'newer', rev: 2 });
    expect(w[1].init.keepalive).toBe(true);
    expect(server.stored.get('draft:a')?.text).toBe('newer');
    // The first is still on the wire and still counted.
    expect(window.__mdrDraftsPending?.()).toBe(1);

    // It lands last and is left out: the later one names its text.
    await act(async () => {
      release();
      await flushMicrotasks();
    });
    expect(server.stored.get('draft:a')?.text).toBe('newer');
    expect(result.current.get('draft:a')?.text).toBe('newer');
    expect(window.__mdrDraftsPending?.()).toBe(0);
    await advance(5000);
    expect(writes(server.calls)).toHaveLength(2);
  });

  it('__mdrFlushDrafts waits for a superseded write still on the wire', async () => {
    const { result } = setup();
    await advance(0);
    let release!: () => void;
    server.state.holdNextPut = new Promise<void>((r) => (release = r));
    act(() => {
      result.current.upsert(draft({ text: 'first' }), { immediate: true });
    });
    await act(async () => {
      await flushMicrotasks();
    });
    act(() => {
      result.current.upsert(draft({ text: 'newer' }), { quiet: true });
    });
    let settled = false;
    await act(async () => {
      void window.__mdrFlushDrafts!().then(() => (settled = true));
      await flushMicrotasks();
    });
    expect(writes(server.calls)).toHaveLength(2);
    expect(settled).toBe(false);
    expect(window.__mdrDraftsPending?.()).toBe(1);
    await act(async () => {
      release();
      await flushMicrotasks();
    });
    expect(settled).toBe(true);
    expect(window.__mdrDraftsPending?.()).toBe(0);
  });

  it('an Undo does not wait for the delete it undoes, whichever lands first', async () => {
    const { result } = setup();
    await advance(0);
    let d!: StoredDraft;
    act(() => {
      d = result.current.upsert(draft({ text: 'undone' }), { immediate: true });
    });
    await advance(0);
    let release!: () => void;
    server.state.holdNextDelete = new Promise<void>((r) => (release = r));
    act(() => result.current.remove('draft:a'));
    act(() => result.current.restore(d));
    await act(async () => {
      await flushMicrotasks();
    });
    expect(writes(server.calls).map((c) => c.method)).toEqual(['PUT', 'POST', 'PUT']);
    await act(async () => {
      release();
      await flushMicrotasks();
    });
    expect([...server.stored.values()].map((s) => s.text)).toEqual(['undone']);
    expect(result.current.draftsFor('/docs/a.md').map((s) => s.text)).toEqual(['undone']);
    expect(window.__mdrDraftsPending?.()).toBe(0);
  });

  it('remove sends DELETE with the bumped rev and drops it from draftsFor', async () => {
    const { result } = setup();
    await advance(0);
    act(() => {
      result.current.upsert(draft(), { immediate: true });
    });
    await advance(0);
    act(() => {
      result.current.remove('draft:a');
    });
    expect(result.current.draftsFor('/docs/a.md')).toEqual([]);
    expect(result.current.countFor('/docs/a.md')).toBe(0);
    await advance(0);
    const del = writes(server.calls).find((c) => c.method === 'POST');
    expect(del?.url).toBe('/api/comment-drafts/draft%3Aa/delete');
    expect(del?.body).toEqual({ file: '/docs/a.md', rev: 2, basedOn: ['c-a'] });
  });

  it('a failed write retries with backoff and sets saveError after 3 failures; a success clears it', async () => {
    server.state.failures = 3;
    const { result } = setup();
    await advance(0);
    act(() => {
      result.current.upsert(draft(), { immediate: true });
    });
    await advance(0);
    expect(writes(server.calls)).toHaveLength(1);
    expect(result.current.saveError).toBe(false);
    await advance(999);
    expect(writes(server.calls)).toHaveLength(1);
    await advance(1);
    expect(writes(server.calls)).toHaveLength(2);
    await advance(1999);
    expect(writes(server.calls)).toHaveLength(2);
    await advance(1);
    expect(writes(server.calls)).toHaveLength(3);
    expect(result.current.saveError).toBe(true);
    await advance(4000);
    expect(writes(server.calls)).toHaveLength(4);
    expect(result.current.saveError).toBe(false);
    expect(server.stored.has('draft:a')).toBe(true);
  });

  it('restore brings the words back as a new draft, under the name its file has now', async () => {
    const { result } = setup();
    await advance(0);
    let d!: StoredDraft;
    act(() => {
      d = result.current.upsert(draft(), { immediate: true });
    });
    await advance(0);
    act(() => result.current.remove('draft:a'));
    await advance(0);
    act(() => result.current.hold('/docs/a.md'));
    act(() => result.current.release('/docs/a.md', '/docs/b.md'));
    act(() => result.current.restore(d));
    await advance(0);
    const [back] = result.current.draftsFor('/docs/b.md');
    expect(back).toMatchObject({ text: 'hi', selection: d.selection, createdAt: d.createdAt });
    expect(back.id).not.toBe(d.id);
    expect(back.commentId).not.toBe(d.commentId);
    expect(server.stored.get(back.id)).toMatchObject({ text: 'hi', file: '/docs/b.md' });
  });

  it('a load answering after a discard does not bring the draft back', async () => {
    server.stored.set('draft:a', { ...draft(), rev: 1, updatedAt: 1 });
    let release!: () => void;
    server.state.holdGet = new Promise<void>((r) => (release = r));
    const { result } = setup();
    await advance(0);
    // The draft is known locally (created while the load is out) and discarded.
    act(() => {
      result.current.upsert(draft({ text: 'typed' }), { immediate: true });
    });
    act(() => {
      result.current.remove('draft:a');
    });
    release();
    await advance(0);
    expect(result.current.draftsFor('/docs/a.md')).toEqual([]);
  });

  it('a failed delete is retried', async () => {
    const { result } = setup();
    await advance(0);
    act(() => {
      result.current.upsert(draft(), { immediate: true });
    });
    await advance(0);
    server.state.failures = 1;
    act(() => {
      result.current.remove('draft:a');
    });
    await advance(0);
    expect(server.stored.size).toBe(1);
    await advance(1000);
    expect(writes(server.calls).map((c) => c.method)).toEqual(['PUT', 'POST', 'POST']);
    expect(server.stored.size).toBe(0);
  });

  it('a draft deleted while its write is failing sends the delete only', async () => {
    const { result } = setup();
    await advance(0);
    let fail!: () => void;
    server.state.holdNextPut = new Promise<void>((_, reject) => (fail = () => reject(new Error())));
    act(() => {
      result.current.upsert(draft(), { immediate: true });
    });
    await act(async () => {
      await flushMicrotasks();
    });
    act(() => result.current.remove('draft:a'));
    await act(async () => {
      fail();
      await flushMicrotasks();
    });
    await advance(1000);
    const w = writes(server.calls);
    expect(w.map((c) => c.method)).toEqual(['PUT', 'POST']);
    // It may have landed after all: the delete names its text.
    expect(w[1].body?.basedOn).toEqual(['c-a']);
  });

  it('a reworded draft gets a new comment id, one only moved keeps it', async () => {
    const { result } = setup();
    await advance(0);
    const ids: string[] = [];
    act(() => {
      ids.push(result.current.upsert(draft()).commentId);
      ids.push(result.current.upsert(draft({ docHash: 'moved', failed: true })).commentId);
      ids.push(result.current.upsert(draft({ text: 'hi there' })).commentId);
    });
    expect(ids.slice(0, 2)).toEqual(['c-a', 'c-a']);
    expect(ids[2]).not.toBe('c-a');
    expect(result.current.get('draft:a')?.commentId).toBe(ids[2]);
  });

  it('__mdrFlushDrafts sends pending writes and resolves when they settle', async () => {
    const { result } = setup();
    await advance(0);
    act(() => {
      result.current.upsert(draft());
    });
    expect(window.__mdrDraftsPending?.()).toBe(1);
    let settled = false;
    await act(async () => {
      void window.__mdrFlushDrafts!().then(() => (settled = true));
      await flushMicrotasks();
    });
    expect(settled).toBe(true);
    const w = writes(server.calls);
    expect(w).toHaveLength(1);
    expect(w[0].init.keepalive).toBe(true);
    expect(window.__mdrDraftsPending?.()).toBe(0);
  });

  it('a rejected delete stops retrying and does not set saveError', async () => {
    const { result } = setup();
    await advance(0);
    act(() => {
      result.current.upsert(draft(), { immediate: true });
    });
    await advance(0);
    server.state.failures = 100;
    server.state.failStatus = 403;
    act(() => {
      result.current.remove('draft:a');
    });
    await advance(60_000);
    expect(writes(server.calls).filter((c) => c.method === 'POST')).toHaveLength(1);
    expect(result.current.saveError).toBe(false);
    expect(window.__mdrDraftsPending?.()).toBe(0);
    expect(result.current.get('draft:a')).toBeUndefined();
  });

  it('a rejected put keeps the local copy and stops retrying', async () => {
    server.state.failures = 100;
    server.state.failStatus = 409;
    const { result } = setup();
    await advance(0);
    act(() => {
      result.current.upsert(draft(), { immediate: true });
    });
    await advance(60_000);
    expect(writes(server.calls)).toHaveLength(1);
    expect(result.current.get('draft:a')?.text).toBe('hi');
    expect(result.current.saveError).toBe(false);
  });

  it('a 5xx still retries', async () => {
    server.state.failures = 1;
    server.state.failStatus = 503;
    const { result } = setup();
    await advance(0);
    act(() => {
      result.current.upsert(draft(), { immediate: true });
    });
    await advance(1000);
    expect(writes(server.calls)).toHaveLength(2);
    expect(server.stored.has('draft:a')).toBe(true);
  });

  it('one rejected path does not block the other files, and is not retried', async () => {
    server.stored.set('draft:b', {
      ...draft({ id: 'draft:b', file: '/docs/b.md' }),
      rev: 1,
      updatedAt: 1,
    });
    server.state.rejectFiles.add('/docs/gone.md');
    const { result } = setup(['/docs/gone.md', '/docs/b.md']);
    await advance(30_000);
    expect(result.current.draftsFor('/docs/b.md')).toHaveLength(1);
    expect(server.calls.filter((c) => c.method === 'GET')).toHaveLength(1);
  });

  it('two failing loads both get retried', async () => {
    server.stored.set('draft:a', { ...draft(), rev: 1, updatedAt: 1 });
    server.stored.set('draft:b', {
      ...draft({ id: 'draft:b', file: '/docs/b.md' }),
      rev: 1,
      updatedAt: 1,
    });
    server.state.getFailures = 2;
    const { result, rerender } = setup(['/docs/a.md']);
    await advance(0);
    rerender({ files: ['/docs/a.md', '/docs/b.md'] });
    await advance(0);
    expect(result.current.countFor('/docs/a.md')).toBe(0);
    await advance(5000);
    expect(result.current.countFor('/docs/a.md')).toBe(1);
    expect(result.current.countFor('/docs/b.md')).toBe(1);
  });
});

// A rename or a trash fences the file's drafts: nothing naming the old path
// is on the wire while the server moves or drops them, and what was typed
// meanwhile follows the file.
describe('useDraftStore: a file renamed or trashed', () => {
  const A = '/docs/a.md';
  const B = '/docs/b.md';

  /** The server moved the file's drafts, as the rename route does. */
  function serverMoves(from: string, to: string) {
    for (const d of server.stored.values()) {
      if (d.file === from) server.stored.set(d.id, { ...d, file: to });
    }
  }

  it('holds new writes, settles after the one in flight, and sends them to the new file on release', async () => {
    const { result, rerender } = setup([A]);
    await advance(0);
    let release!: () => void;
    server.state.holdNextPut = new Promise<void>((r) => (release = r));
    act(() => {
      result.current.upsert(draft({ text: 'one' }), { immediate: true });
    });
    await act(async () => {
      await flushMicrotasks();
    });
    expect(writes(server.calls)).toHaveLength(1);

    let settled = false;
    act(() => {
      result.current.hold(A);
      result.current.upsert(draft({ text: 'two' }), { immediate: true });
      void result.current.settle(A).then(() => {
        settled = true;
      });
    });
    await act(async () => {
      await flushMicrotasks();
    });
    expect(settled).toBe(false);
    await act(async () => {
      release();
      await flushMicrotasks();
    });
    expect(settled).toBe(true);
    await advance(5000);
    expect(writes(server.calls)).toHaveLength(1);

    serverMoves(A, B);
    act(() => result.current.release(A, B));
    await advance(0);
    const w = writes(server.calls);
    expect(w).toHaveLength(2);
    expect(w[1].body).toMatchObject({ file: B, text: 'two' });
    expect(server.stored.get('draft:a')).toMatchObject({ file: B, text: 'two' });
    expect(result.current.draftsFor(B).map((d) => d.text)).toEqual(['two']);
    expect(result.current.draftsFor(A)).toEqual([]);

    // The new path is read once afresh; the held text, newer than what the
    // server had when it answered, stays.
    rerender({ files: [B] });
    await advance(0);
    const gets = server.calls.filter((c) => c.method === 'GET');
    expect(gets).toHaveLength(2);
    expect(gets[1].url).toContain('path=%2Fdocs%2Fb.md');
    expect(result.current.draftsFor(B).map((d) => d.text)).toEqual(['two']);
  });

  it('reads the new name afresh when the old name answered empty after the move', async () => {
    server.stored.set('draft:a', { ...draft({ text: 'on disk' }), rev: 1, updatedAt: 1 });
    let answer!: () => void;
    server.state.holdGet = new Promise<void>((r) => (answer = r));
    const { result, rerender } = setup([A]);
    await advance(0);
    // The server moves the drafts, then the load of A reads: it finds none.
    serverMoves(A, B);
    await act(async () => {
      answer();
      await flushMicrotasks();
    });
    server.state.holdGet = null;
    expect(result.current.draftsFor(A)).toEqual([]);
    act(() => result.current.hold(A));
    act(() => result.current.release(A, B));
    rerender({ files: [B] });
    await advance(0);
    expect(result.current.draftsFor(B).map((d) => d.text)).toEqual(['on disk']);
    expect(result.current.draftsFor(A)).toEqual([]);
  });

  it('reads the new name afresh when a tab on it was loaded earlier', async () => {
    // B was open once and loaded with nothing; its tab closed, its mark stayed.
    const { result, rerender } = setup([B]);
    await advance(0);
    server.stored.set('draft:a', { ...draft({ text: 'on disk' }), rev: 1, updatedAt: 1 });
    // A opens; its first load is still out when the rename lands.
    let answer!: () => void;
    server.state.holdGet = new Promise<void>((r) => (answer = r));
    rerender({ files: [A] });
    await advance(0);
    act(() => result.current.hold(A));
    serverMoves(A, B);
    server.state.holdGet = null;
    act(() => result.current.release(A, B));
    rerender({ files: [B] });
    await advance(0);
    await act(async () => {
      answer();
      await flushMicrotasks();
    });
    expect(result.current.draftsFor(B).map((d) => d.text)).toEqual(['on disk']);
    expect(result.current.draftsFor(A)).toEqual([]);
  });

  it('keeps local text newer than the fresh read of the new name', async () => {
    server.stored.set('draft:a', { ...draft({ text: 'on disk' }), rev: 1, updatedAt: 1 });
    const { result, rerender } = setup([A]);
    await advance(0);
    expect(result.current.draftsFor(A).map((d) => d.text)).toEqual(['on disk']);
    act(() => result.current.hold(A));
    act(() => {
      result.current.upsert({ ...draft({ text: 'typed during the rename' }) });
    });
    serverMoves(A, B);
    // The fresh read answers before the held write reaches the server.
    let letPut!: () => void;
    server.state.holdNextPut = new Promise<void>((r) => (letPut = r));
    act(() => result.current.release(A, B));
    rerender({ files: [B] });
    await advance(DRAFT_SAVE_MAX_WAIT_MS);
    expect(result.current.draftsFor(B).map((d) => d.text)).toEqual(['typed during the rename']);
    await act(async () => {
      letPut();
      await flushMicrotasks();
    });
    await advance(0);
    expect(server.stored.get('draft:a')).toMatchObject({
      file: B,
      text: 'typed during the rename',
    });
  });

  it('settles at once with nothing in flight', async () => {
    const { result } = setup([A]);
    await advance(0);
    let settled = false;
    act(() => {
      result.current.hold(A);
      void result.current.settle(A).then(() => {
        settled = true;
      });
    });
    await act(async () => {
      await flushMicrotasks();
    });
    expect(settled).toBe(true);
  });

  it('a release without a new name sends what was held to the same file', async () => {
    const { result } = setup([A]);
    await advance(0);
    act(() => {
      result.current.hold(A);
      result.current.upsert(draft({ text: 'kept' }), { immediate: true });
    });
    await advance(5000);
    expect(writes(server.calls)).toHaveLength(0);
    act(() => result.current.release(A));
    await advance(0);
    const w = writes(server.calls);
    expect(w).toHaveLength(1);
    expect(w[0].body).toMatchObject({ file: A, text: 'kept' });
  });

  it('a hold leaves other files alone', async () => {
    const { result } = setup([A, B]);
    await advance(0);
    act(() => {
      result.current.hold(A);
      result.current.upsert(draft({ id: 'draft:b', file: B, text: 'other' }), { immediate: true });
    });
    await advance(0);
    expect(writes(server.calls).map((c) => c.body?.file)).toEqual([B]);
  });

  it('re-sends to the new file a write refused because the old one is gone', async () => {
    const { result } = setup([A]);
    await advance(0);
    act(() => {
      result.current.upsert(draft({ text: 'zero' }), { immediate: true });
    });
    await advance(0);
    expect(server.stored.get('draft:a')?.file).toBe(A);

    let release!: () => void;
    server.state.holdNextPut = new Promise<void>((r) => (release = r));
    act(() => {
      result.current.upsert(draft({ text: 'one' }), { immediate: true });
    });
    await act(async () => {
      await flushMicrotasks();
    });
    // The file is renamed while that write is out: the server moves the
    // stored draft, and the client follows.
    serverMoves(A, B);
    server.state.rejectFiles.add(A);
    act(() => result.current.release(A, B));
    await act(async () => {
      release();
      await flushMicrotasks();
    });
    await advance(0);
    const w = writes(server.calls);
    expect(w.map((c) => c.body?.file)).toEqual([A, A, B]);
    expect(server.stored.get('draft:a')).toMatchObject({ file: B, text: 'one' });
    expect(result.current.get('draft:a')).toMatchObject({ file: B, text: 'one' });
  });

  it('a rename during the first load drops that load and loads the new file', async () => {
    server.stored.set('draft:a', { ...draft({ text: 'on disk' }), rev: 1, updatedAt: 1 });
    // The first load reads the drafts at once and answers only when let go,
    // like a read made on the server before the rename moved them.
    const serve = server.fetchMock;
    let answer!: () => void;
    const late = new Promise<void>((r) => (answer = r));
    let first = true;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
        const res = await serve(input, init);
        if ((init.method ?? 'GET') === 'GET' && first) {
          first = false;
          await late;
        }
        return res;
      }),
    );
    const { result, rerender } = setup([A]);
    await advance(0);
    act(() => result.current.hold(A));
    serverMoves(A, B);
    act(() => result.current.release(A, B));
    rerender({ files: [B] });
    await advance(0);
    const gets = server.calls.filter((c) => c.method === 'GET');
    expect(gets).toHaveLength(2);
    expect(gets[1].url).toContain('path=%2Fdocs%2Fb.md');
    await act(async () => {
      answer();
      await flushMicrotasks();
    });
    expect(result.current.draftsFor(B).map((d) => d.text)).toEqual(['on disk']);
    expect(result.current.draftsFor(A)).toEqual([]);
  });

  describe('Delete all while the drafts are still loading (#293)', () => {
    const onDisk = (over: Partial<StoredDraft> = {}) => ({
      ...draft({ text: 'on disk', ...over }),
      rev: 3,
      updatedAt: 1,
      ...over,
    });

    it('removes them from the page and the server once they arrive', async () => {
      server.stored.set('draft:a', onDisk());
      server.stored.set('draft:b', onDisk({ id: 'draft:b', file: B }));
      let answer!: () => void;
      server.state.holdGet = new Promise<void>((r) => (answer = r));
      const { result } = setup([A, B]);
      await advance(0);
      act(() => result.current.removeUnloaded(A));
      // Written after it: not one of those deleted.
      act(() => {
        result.current.upsert(draft({ id: 'draft:new', text: 'typed since' }), { immediate: true });
      });
      server.stored.set('draft:other', onDisk({ id: 'draft:other', updatedAt: Date.now() + 1 }));
      await act(async () => {
        answer();
        await flushMicrotasks();
      });
      await advance(0);
      expect(
        result.current
          .draftsFor(A)
          .map((d) => d.id)
          .sort(),
      ).toEqual(['draft:new', 'draft:other']);
      expect(server.stored.has('draft:a')).toBe(false);
      expect(server.stored.has('draft:b')).toBe(true);
    });

    it('holds through a load that fails and is retried', async () => {
      server.stored.set('draft:a', onDisk());
      server.state.getFailures = 1;
      const { result } = setup([A]);
      await advance(0);
      act(() => result.current.removeUnloaded(A));
      await advance(5000);
      expect(result.current.draftsFor(A)).toEqual([]);
      expect(server.stored.size).toBe(0);
    });

    it('follows the file through a rename', async () => {
      server.stored.set('draft:a', onDisk());
      let answer!: () => void;
      server.state.holdGet = new Promise<void>((r) => (answer = r));
      const { result, rerender } = setup([A]);
      await advance(0);
      act(() => result.current.removeUnloaded(A));
      act(() => result.current.hold(A));
      serverMoves(A, B);
      act(() => result.current.release(A, B));
      rerender({ files: [B] });
      await act(async () => {
        answer();
        await flushMicrotasks();
      });
      await advance(0);
      expect(result.current.draftsFor(B)).toEqual([]);
      expect(server.stored.size).toBe(0);
    });

    it('follows a rename whose load answers, empty, before the rename does', async () => {
      server.stored.set('draft:a', onDisk());
      let answer!: () => void;
      server.state.holdGet = new Promise<void>((r) => (answer = r));
      const { result, rerender } = setup([A]);
      await advance(0);
      act(() => result.current.removeUnloaded(A));
      act(() => result.current.hold(A));
      serverMoves(A, B);
      await act(async () => {
        answer();
        await flushMicrotasks();
      });
      act(() => result.current.release(A, B));
      rerender({ files: [B] });
      await advance(0);
      expect(result.current.draftsFor(B)).toEqual([]);
      expect(server.stored.size).toBe(0);
    });

    it("leaves the drafts of a file renamed to a cleared file's name alone", async () => {
      server.stored.set('draft:a', onDisk());
      server.state.getFailures = 1;
      const { result, rerender } = setup([B]);
      await advance(0);
      act(() => result.current.removeUnloaded(B));
      // B is closed and gone; A takes its name before its own drafts are in.
      server.state.holdGet = new Promise<void>(() => {});
      rerender({ files: [A] });
      await advance(0);
      act(() => result.current.hold(A));
      serverMoves(A, B);
      server.state.holdGet = null;
      act(() => result.current.release(A, B));
      rerender({ files: [B] });
      await advance(0);
      expect(result.current.draftsFor(B).map((d) => d.text)).toEqual(['on disk']);
    });

    it('says while more may arrive', async () => {
      let answer!: () => void;
      server.state.holdGet = new Promise<void>((r) => (answer = r));
      const { result } = setup([A]);
      await advance(0);
      expect(result.current.isLoading(A)).toBe(true);
      const before = result.current;
      await act(async () => {
        answer();
        await flushMicrotasks();
      });
      expect(result.current.isLoading(A)).toBe(false);
      // The page hears of it, with no draft in the answer too.
      expect(result.current).not.toBe(before);
    });

    it('does nothing once they have loaded', async () => {
      server.stored.set('draft:a', onDisk());
      const { result } = setup([A]);
      await advance(0);
      act(() => result.current.removeUnloaded(A));
      act(() => result.current.release(A, B));
      await advance(5000);
      expect(server.stored.has('draft:a')).toBe(true);
    });
  });

  it('a trash during the first load drops that load', async () => {
    server.stored.set('draft:a', { ...draft({ text: 'on disk' }), rev: 1, updatedAt: 1 });
    let answer!: () => void;
    server.state.holdGet = new Promise<void>((r) => (answer = r));
    const { result } = setup([A]);
    await advance(0);
    act(() => result.current.forgetFile(A));
    await act(async () => {
      answer();
      await flushMicrotasks();
    });
    expect(result.current.draftsFor(A)).toEqual([]);
  });

  it("forgets a trashed file's drafts without writing anything", async () => {
    const { result } = setup([A, B]);
    await advance(0);
    act(() => {
      result.current.upsert(draft({ text: 'unsent' }));
      result.current.upsert(draft({ id: 'draft:b', file: B, text: 'stays' }));
    });
    act(() => result.current.forgetFile(A));
    expect(result.current.draftsFor(A)).toEqual([]);
    expect(result.current.countFor(A)).toBe(0);
    await advance(5000);
    expect(writes(server.calls).map((c) => c.body?.file)).toEqual([B]);
    expect(result.current.draftsFor(B)).toHaveLength(1);
  });
});
