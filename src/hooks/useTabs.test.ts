// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import {
  applyLoadedTabState,
  applyPendingTabState,
  findAccessDeniedTabs,
  isAccessDeniedError,
  moveTabInOrder,
  saveStateOf,
  useTabs,
  type TabState,
} from './useTabs';

function makeTab(path: string, overrides: Partial<TabState> = {}): TabState {
  return {
    filePath: path,
    rawMarkdown: '',
    isLoading: true,
    error: null,
    errorKind: null,
    lastSaved: null,
    ...overrides,
  };
}

describe('applyLoadedTabState', () => {
  it('migrates a requested tab to the canonical loaded path', () => {
    const requestedPath = '/tmp/link.md';
    const loadedPath = '/tmp/real.md';
    const prevData = new Map([[requestedPath, makeTab(requestedPath)]]);
    const result = applyLoadedTabState(
      prevData,
      [requestedPath],
      requestedPath,
      requestedPath,
      loadedPath,
      '# Loaded\n',
      new Date('2026-03-30T00:00:00.000Z'),
    );

    expect(result.tabOrder).toEqual([loadedPath]);
    expect(result.activeFilePath).toBe(loadedPath);
    expect(result.tabData.has(requestedPath)).toBe(false);
    expect(result.tabData.get(loadedPath)).toMatchObject({
      filePath: loadedPath,
      rawMarkdown: '# Loaded\n',
      isLoading: false,
      error: null,
    });
  });

  it('deduplicates when the canonical path is already open', () => {
    const requestedPath = '/tmp/link.md';
    const loadedPath = '/tmp/real.md';
    const prevData = new Map<string, TabState>([
      [loadedPath, makeTab(loadedPath, { rawMarkdown: '# Existing\n', isLoading: false })],
      [requestedPath, makeTab(requestedPath)],
    ]);
    const result = applyLoadedTabState(
      prevData,
      [loadedPath, requestedPath],
      requestedPath,
      requestedPath,
      loadedPath,
      '# Updated\n',
      new Date('2026-03-30T00:00:00.000Z'),
    );

    expect(result.tabOrder).toEqual([loadedPath]);
    expect(result.activeFilePath).toBe(loadedPath);
    expect(result.tabData.size).toBe(1);
    // The open tab keeps its own content, which may be newer than a response
    // read while a save was on its way.
    expect(result.tabData.get(loadedPath)?.rawMarkdown).toBe('# Existing\n');
    expect(result.keptExisting).toBe(true);
  });

  it('fills an aliased tab that is still loading with the response', () => {
    const requestedPath = '/tmp/link.md';
    const loadedPath = '/tmp/real.md';
    const prevData = new Map<string, TabState>([
      [loadedPath, makeTab(loadedPath)],
      [requestedPath, makeTab(requestedPath)],
    ]);
    const result = applyLoadedTabState(
      prevData,
      [loadedPath, requestedPath],
      loadedPath,
      requestedPath,
      loadedPath,
      '# Loaded\n',
      new Date(),
    );

    expect(result.tabData.get(loadedPath)?.rawMarkdown).toBe('# Loaded\n');
    expect(result.tabData.get(loadedPath)?.isLoading).toBe(false);
    expect(result.keptExisting).toBe(false);
  });
});

describe('applyPendingTabState', () => {
  it('preserves session-restore order and active tab for a fast load response', () => {
    const firstPath = '/tmp/first.md';
    const secondPath = '/tmp/second.md';
    const withBackgroundTab = applyPendingTabState(new Map(), [], null, firstPath, false);
    const withActiveTab = applyPendingTabState(
      withBackgroundTab.tabData,
      withBackgroundTab.tabOrder,
      withBackgroundTab.activeFilePath,
      secondPath,
      true,
    );

    const loaded = applyLoadedTabState(
      withActiveTab.tabData,
      withActiveTab.tabOrder,
      withActiveTab.activeFilePath,
      secondPath,
      secondPath,
      '# Second\n',
      new Date('2026-03-30T00:00:00.000Z'),
    );

    expect(loaded.tabOrder).toEqual([firstPath, secondPath]);
    expect(loaded.activeFilePath).toBe(secondPath);
    expect(loaded.tabData.get(secondPath)).toMatchObject({
      filePath: secondPath,
      rawMarkdown: '# Second\n',
      isLoading: false,
      error: null,
    });
  });
});

describe('applyPendingTabState — extended', () => {
  it('sets isLoading and empty markdown on new pending tab', () => {
    const path = '/tmp/new.md';
    const result = applyPendingTabState(new Map(), [], null, path, true);

    const tab = result.tabData.get(path)!;
    expect(tab.isLoading).toBe(true);
    expect(tab.rawMarkdown).toBe('');
    expect(tab.error).toBeNull();
    expect(tab.lastSaved).toBeNull();
  });

  it('activate=true sets the new path as activeFilePath', () => {
    const existing = '/tmp/existing.md';
    const newPath = '/tmp/new.md';
    const prevData = new Map([[existing, makeTab(existing, { isLoading: false })]]);
    const result = applyPendingTabState(prevData, [existing], existing, newPath, true);

    expect(result.activeFilePath).toBe(newPath);
    expect(result.tabOrder).toEqual([existing, newPath]);
  });

  it('activate=false preserves previous activeFilePath', () => {
    const existing = '/tmp/existing.md';
    const newPath = '/tmp/bg.md';
    const prevData = new Map([[existing, makeTab(existing, { isLoading: false })]]);
    const result = applyPendingTabState(prevData, [existing], existing, newPath, false);

    expect(result.activeFilePath).toBe(existing);
    expect(result.tabOrder).toEqual([existing, newPath]);
  });

  it('appends to the end of tabOrder', () => {
    const a = '/tmp/a.md';
    const b = '/tmp/b.md';
    const c = '/tmp/c.md';

    let state = applyPendingTabState(new Map(), [], null, a, true);
    state = applyPendingTabState(state.tabData, state.tabOrder, state.activeFilePath, b, false);
    state = applyPendingTabState(state.tabData, state.tabOrder, state.activeFilePath, c, false);

    expect(state.tabOrder).toEqual([a, b, c]);
  });
});

describe('applyLoadedTabState — extended', () => {
  it('same-path load updates content in place without modifying order', () => {
    const path = '/tmp/file.md';
    const prevData = new Map([[path, makeTab(path)]]);
    const result = applyLoadedTabState(
      prevData,
      [path],
      path,
      path,
      path,
      '# Content\n',
      new Date(),
    );

    expect(result.tabOrder).toEqual([path]);
    expect(result.activeFilePath).toBe(path);
    expect(result.tabData.get(path)).toMatchObject({
      rawMarkdown: '# Content\n',
      isLoading: false,
    });
  });

  it('preserves position in order when re-keying a tab', () => {
    const a = '/tmp/a.md';
    const link = '/tmp/link.md';
    const real = '/tmp/real.md';
    const c = '/tmp/c.md';

    const prevData = new Map<string, TabState>([
      [a, makeTab(a, { isLoading: false })],
      [link, makeTab(link)],
      [c, makeTab(c, { isLoading: false })],
    ]);

    const result = applyLoadedTabState(
      prevData,
      [a, link, c],
      link,
      link,
      real,
      '# Real\n',
      new Date(),
    );

    // 'real' should replace 'link' in position index 1
    expect(result.tabOrder).toEqual([a, real, c]);
    expect(result.tabData.has(link)).toBe(false);
    expect(result.tabData.get(real)?.rawMarkdown).toBe('# Real\n');
  });

  it('does not change activeFilePath when a non-active tab is re-keyed', () => {
    const active = '/tmp/active.md';
    const link = '/tmp/link.md';
    const real = '/tmp/real.md';

    const prevData = new Map<string, TabState>([
      [active, makeTab(active, { isLoading: false })],
      [link, makeTab(link)],
    ]);

    const result = applyLoadedTabState(
      prevData,
      [active, link],
      active,
      link,
      real,
      '# Content\n',
      new Date(),
    );

    // activeFilePath should remain 'active', not switch to 'real'
    expect(result.activeFilePath).toBe(active);
  });

  it('updates activeFilePath when the active tab is re-keyed', () => {
    const link = '/tmp/link.md';
    const real = '/tmp/real.md';
    const other = '/tmp/other.md';

    const prevData = new Map<string, TabState>([
      [link, makeTab(link)],
      [other, makeTab(other, { isLoading: false })],
    ]);

    const result = applyLoadedTabState(
      prevData,
      [link, other],
      link,
      link,
      real,
      '# Content\n',
      new Date(),
    );

    expect(result.activeFilePath).toBe(real);
  });

  it('sets lastSaved on loaded tab', () => {
    const path = '/tmp/file.md';
    const savedAt = new Date('2026-01-15T12:00:00.000Z');
    const prevData = new Map([[path, makeTab(path)]]);
    const result = applyLoadedTabState(prevData, [path], path, path, path, '# Content\n', savedAt);

    expect(result.tabData.get(path)?.lastSaved).toEqual(savedAt);
  });
});

describe('TabState dirty flag', () => {
  it('defaults to undefined (not dirty) on new tabs', () => {
    const path = '/tmp/test.md';
    const result = applyPendingTabState(new Map(), [], null, path, true);
    expect(result.tabData.get(path)?.dirty).toBeUndefined();
  });

  it('is preserved through applyLoadedTabState', () => {
    const path = '/tmp/test.md';
    const prevData = new Map([[path, makeTab(path, { dirty: true })]]);
    const result = applyLoadedTabState(prevData, [path], path, path, path, '# content', new Date());
    // applyLoadedTabState creates a new TabState without dirty, so it should be undefined
    expect(result.tabData.get(path)?.dirty).toBeUndefined();
  });

  it('can be cleared by spreading dirty:false over a dirty tab', () => {
    // This pattern is used by onExternalChange: external SSE content should
    // NOT mark the tab dirty since the content already matches disk.
    const path = '/tmp/test.md';
    const tab = makeTab(path, { dirty: true, rawMarkdown: '# old' });
    const updated = { ...tab, rawMarkdown: '# new', dirty: false };
    expect(updated.dirty).toBe(false);
    expect(updated.rawMarkdown).toBe('# new');
  });
});

describe('saveStateOf', () => {
  it('is saving while a write for the file is queued or in flight', () => {
    expect(saveStateOf(makeTab('/a.md', { dirty: true }), 1)).toBe('saving');
  });

  it('is failed when the last write errored and the edit never reached disk', () => {
    expect(saveStateOf(makeTab('/a.md', { dirty: true, error: 'conflict' }), 0)).toBe('failed');
  });

  it('is saved once the write landed', () => {
    expect(saveStateOf(makeTab('/a.md', { dirty: false, isLoading: false }), 0)).toBe('saved');
  });

  // A load error leaves nothing unsaved: the content shown is what is on disk.
  it('does not treat a load error as a failed save', () => {
    expect(saveStateOf(makeTab('/a.md', { error: 'Access denied' }), 0)).toBe('saved');
  });

  it('is saved for a file that is not open', () => {
    expect(saveStateOf(undefined, 0)).toBe('saved');
  });
});

describe('TabState errorKind', () => {
  it('applyPendingTabState initializes errorKind to null', () => {
    const result = applyPendingTabState(new Map(), [], null, '/tmp/x.md', true);
    expect(result.tabData.get('/tmp/x.md')?.errorKind).toBeNull();
  });

  it('applyLoadedTabState clears errorKind on success', () => {
    const path = '/tmp/x.md';
    const prevData = new Map<string, TabState>([
      [path, makeTab(path, { error: 'Access denied', errorKind: 'access-denied' })],
    ]);
    const result = applyLoadedTabState(
      prevData,
      [path],
      path,
      path,
      path,
      '# Loaded\n',
      new Date(),
    );
    expect(result.tabData.get(path)?.error).toBeNull();
    expect(result.tabData.get(path)?.errorKind).toBeNull();
  });
});

describe('isAccessDeniedError', () => {
  it('returns true for an Error whose message starts with "Access denied"', () => {
    expect(isAccessDeniedError(new Error('Access denied: path outside allowed directories'))).toBe(
      true,
    );
  });

  it('returns false for an Error with an unrelated message', () => {
    expect(isAccessDeniedError(new Error('File not found or not readable'))).toBe(false);
  });

  it('returns false for non-Error values', () => {
    expect(isAccessDeniedError('Access denied: foo')).toBe(false);
    expect(isAccessDeniedError(undefined)).toBe(false);
    expect(isAccessDeniedError(null)).toBe(false);
    expect(isAccessDeniedError({ message: 'Access denied: foo' })).toBe(false);
  });
});

describe('findAccessDeniedTabs', () => {
  it('returns paths of tabs whose errorKind is access-denied', () => {
    const tabs = new Map<string, TabState>([
      ['/a.md', makeTab('/a.md', { error: 'Access denied', errorKind: 'access-denied' })],
      ['/b.md', makeTab('/b.md', { error: 'Not found', errorKind: 'generic' })],
      ['/c.md', makeTab('/c.md', { error: null, errorKind: null, isLoading: false })],
      ['/d.md', makeTab('/d.md', { error: 'Access denied', errorKind: 'access-denied' })],
    ]);
    expect(findAccessDeniedTabs(tabs)).toEqual(['/a.md', '/d.md']);
  });

  it('returns an empty array when no tabs are access-denied', () => {
    const tabs = new Map<string, TabState>([
      ['/a.md', makeTab('/a.md', { error: 'Not found', errorKind: 'generic' })],
    ]);
    expect(findAccessDeniedTabs(tabs)).toEqual([]);
  });

  it('returns an empty array for an empty map', () => {
    expect(findAccessDeniedTabs(new Map())).toEqual([]);
  });
});

describe('useTabs: external content hooks', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubFetch(responses: Array<{ path?: string; content: string; mtime?: number }>) {
    const queue = [...responses];
    const fetchMock = vi.fn(async (url: string) => {
      const next = queue.shift() ?? responses[responses.length - 1];
      const path = next.path ?? decodeURIComponent(String(url).split('path=')[1] ?? '');
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ path, content: next.content, mtime: next.mtime ?? 1 }),
      } as unknown as Response;
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it('routes reloaded content through onExternalContent before storing it', async () => {
    // Reload is the third way external content reaches a tab, and the one that
    // catches up on a reply both watchers missed. Skipping the hook here is
    // how the unread mark for that reply gets lost.
    stubFetch([{ content: '# before\n' }, { content: '# after\n' }]);
    const onExternalContent = vi.fn(() => '# after, stamped\n');
    const { result } = renderHook(() => useTabs({ onExternalContent }));

    await act(async () => {
      await result.current.openTab('/notes.md');
    });
    await act(async () => {
      await result.current.reloadFile();
    });

    expect(onExternalContent).toHaveBeenCalledWith('/notes.md', '# before\n', '# after\n', 1);
    await waitFor(() => expect(result.current.rawMarkdown).toBe('# after, stamped\n'));
  });

  it('reports a server-resolved path so path-keyed state can move with the tab', async () => {
    stubFetch([{ path: '/private/tmp/notes.md', content: '# loaded\n' }]);
    const onPathResolved = vi.fn();
    const { result } = renderHook(() => useTabs({ onPathResolved }));

    await act(async () => {
      await result.current.openTab('/tmp/notes.md');
    });

    expect(onPathResolved).toHaveBeenCalledWith('/tmp/notes.md', '/private/tmp/notes.md');
  });

  it('stays quiet when the path came back unchanged', async () => {
    stubFetch([{ content: '# loaded\n' }]);
    const onPathResolved = vi.fn();
    const { result } = renderHook(() => useTabs({ onPathResolved }));

    await act(async () => {
      await result.current.openTab('/notes.md');
    });

    expect(onPathResolved).not.toHaveBeenCalled();
  });
});

describe('useTabs save state', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function jsonResponse(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }

  // Two writes queued for one file: the first lands, the second fails. The
  // first must not mark the file clean while the second is still out, or the
  // failure reads as saved and a handoff goes out without the edit on disk.
  it('reports a failed save when the newest of two queued writes fails', async () => {
    const path = '/tmp/doc.md';
    const puts: Array<(res: Response) => void> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: RequestInit) => {
        if (init?.method === 'PUT') {
          return new Promise<Response>((resolve) => puts.push(resolve));
        }
        return Promise.resolve(jsonResponse(200, { path, content: '# Doc\n', mtime: 1 }));
      }),
    );
    const { result } = renderHook(() => useTabs());
    await act(() => result.current.openTab(path));

    act(() => {
      result.current.setRawMarkdown('first');
      result.current.saveFile('first');
      result.current.setRawMarkdown('second');
      result.current.saveFile('second');
    });
    expect(result.current.getSaveState(path)).toBe('saving');

    await waitFor(() => expect(puts).toHaveLength(1));
    await act(async () => {
      puts[0](jsonResponse(200, { success: true, path, mtime: 2 }));
    });
    await waitFor(() => expect(puts).toHaveLength(2));
    await act(async () => {
      puts[1](jsonResponse(500, { error: 'disk full' }));
      await result.current.whenSaved();
    });

    expect(result.current.getSaveState(path)).toBe('failed');
  });
});

describe('useTabs: flushSaves', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** GET answers at once; each PUT waits until the test releases it. */
  function stubHeldSaves() {
    const held: Array<{ body: { content: string }; release: (status?: number) => void }> = [];
    const fetchMock = vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
      if (init?.method === 'PUT') {
        const body = JSON.parse(init.body ?? '{}') as { content: string };
        const status = await new Promise<number>((resolve) => {
          held.push({ body, release: (s = 200) => resolve(s) });
        });
        return {
          ok: status === 200,
          status,
          text: async () =>
            JSON.stringify(status === 200 ? { mtime: 2 } : { error: 'File was modified' }),
        } as unknown as Response;
      }
      const path = decodeURIComponent(String(url).split('path=')[1] ?? '');
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ path, content: '# loaded\n', mtime: 1 }),
      } as unknown as Response;
    });
    vi.stubGlobal('fetch', fetchMock);
    return held;
  }

  async function settle() {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  }

  it('waits for a save queued during the flush', async () => {
    const held = stubHeldSaves();
    const { result } = renderHook(() => useTabs());
    await act(async () => {
      await result.current.openTab('/notes.md');
    });

    let flushed: unknown = null;
    await act(async () => {
      result.current.saveFileAt('/notes.md', 'one');
      void result.current.flushSaves('/notes.md').then((r) => (flushed = r));
      await settle();
    });
    expect(held).toHaveLength(1);

    // A second save lands while the flush is waiting on the first.
    await act(async () => {
      result.current.saveFileAt('/notes.md', 'two');
      held[0].release();
      await settle();
    });
    expect(flushed).toBeNull();
    expect(held).toHaveLength(2);
    expect(held[1].body.content).toBe('two');

    await act(async () => {
      held[1].release();
      await settle();
    });
    expect(flushed).toEqual({ ok: true });
  });

  it('fails with the tab error when the last save failed', async () => {
    const held = stubHeldSaves();
    const { result } = renderHook(() => useTabs());
    await act(async () => {
      await result.current.openTab('/notes.md');
    });
    let flushed: unknown = null;
    await act(async () => {
      result.current.saveFileAt('/notes.md', 'one');
      void result.current.flushSaves('/notes.md').then((r) => (flushed = r));
      await settle();
      held[0].release(409);
      await settle();
    });
    expect(flushed).toEqual({ ok: false, error: 'File was modified' });
  });

  it('answers at once with nothing queued', async () => {
    stubHeldSaves();
    const { result } = renderHook(() => useTabs());
    await act(async () => {
      await result.current.openTab('/notes.md');
    });
    await expect(result.current.flushSaves('/notes.md')).resolves.toEqual({ ok: true });
  });
});

// All saves share one queue, so a write to one file can wait behind a slow
// write to another. These pin what the waiting write checks against (#263).
describe('useTabs: a queued save and the file on disk', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const A = '/tmp/a.md';
  const B = '/tmp/b.md';

  // A stand-in for the server: GETs read `disk`, and a PUT is refused with a
  // 409 when its expectedMtime is more than 1ms off the file's, the same rule
  // the real one applies. Each write moves the mtime by 100 so the tolerance
  // never blurs two writes together. A PUT to `slowPath` waits for `release`.
  // After `holdGet(path)`, a GET of that path reads the file at once but
  // answers only after `releaseGet`, like a read that reaches the server
  // before a write and comes back after it.
  function stubDisk(slowPath: string, afterWrite?: (path: string) => void) {
    let slowGetPath: string | undefined;
    const disk = new Map<string, { content: string; mtime: number }>([
      [A, { content: '# A\n', mtime: 1000 }],
      [B, { content: '# B\n', mtime: 2000 }],
    ]);
    const puts: Array<{ path: string; content: string; expectedMtime?: number }> = [];
    let release: () => void = () => {};
    const slowGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let releaseGet: () => void = () => {};
    const getGate = new Promise<void>((resolve) => {
      releaseGet = resolve;
    });
    const gets: string[] = [];
    // Other spellings of a path, which the server answers under the real one.
    const aliases = new Map<string, string>();
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === 'PUT') {
          const body = JSON.parse(String(init.body)) as {
            path: string;
            content: string;
            expectedMtime?: number;
          };
          puts.push(body);
          if (body.path === slowPath) await slowGate;
          const file = disk.get(body.path)!;
          if (body.expectedMtime != null && Math.abs(file.mtime - body.expectedMtime) > 1) {
            return json(409, {
              error: 'File was modified externally. Reload to see the latest version.',
              code: 'CONFLICT',
              currentContent: file.content,
              mtime: file.mtime,
            });
          }
          const mtime = file.mtime + 100;
          disk.set(body.path, { content: body.content, mtime });
          afterWrite?.(body.path);
          return json(200, { success: true, path: body.path, mtime });
        }
        const asked = decodeURIComponent(String(url).split('path=')[1] ?? '');
        gets.push(asked);
        const path = aliases.get(asked) ?? asked;
        const found = disk.get(path);
        if (!found) return json(404, { error: 'File not found', code: 'NOT_FOUND' });
        const file = { ...found };
        if (asked === slowGetPath) await getGate;
        return json(200, { path, content: file.content, mtime: file.mtime });
      }),
    );
    return {
      disk,
      puts,
      gets,
      aliases,
      release: () => release(),
      holdGet: (path: string) => {
        slowGetPath = path;
      },
      releaseGet: () => releaseGet(),
    };
  }

  async function openBoth(onSaveError?: (msg: string) => void) {
    const hook = renderHook(() => useTabs({ onSaveError }));
    await act(() => hook.result.current.openTab(B));
    await act(() => hook.result.current.openTab(A));
    return hook;
  }

  // What the file watcher does when an agent writes the file: the tab takes
  // the new content and mtime as clean.
  function agentWrites(
    r: { current: ReturnType<typeof useTabs> },
    disk: Map<string, { content: string; mtime: number }>,
    content: string,
  ) {
    const mtime = disk.get(A)!.mtime + 100;
    disk.set(A, { content, mtime });
    act(() => r.current.updateTab(A, { rawMarkdown: content, mtime, dirty: false }));
  }

  it('turns a change on disk made while the save waited into a conflict', async () => {
    const { disk, puts, release } = stubDisk(B);
    const onSaveError = vi.fn();
    const { result } = await openBoth(onSaveError);

    act(() => {
      result.current.saveFileAt(B, '# B edited\n');
      result.current.saveFileAt(A, '# A with my comment\n');
    });
    agentWrites(result, disk, '# A rewritten by the agent\n');

    await act(async () => {
      release();
      await result.current.whenSaved();
    });

    // The save went out against the mtime its content was read at, not the
    // one the tab picked up while it waited, so the agent's text survives.
    expect(puts.find((p) => p.path === A)?.expectedMtime).toBe(1000);
    expect(disk.get(A)!.content).toBe('# A rewritten by the agent\n');
    expect(onSaveError).toHaveBeenCalledWith(
      'File was modified externally. Reload to see the latest version.',
    );
    expect(result.current.getTabSnapshot(A)?.error).toBe(
      'File was modified externally. Reload to see the latest version.',
    );
  });

  it('still chains two queued saves to one file behind a slow save to another', async () => {
    const { disk, puts, release } = stubDisk(B);
    const onSaveError = vi.fn();
    const { result } = await openBoth(onSaveError);

    act(() => {
      result.current.saveFileAt(B, '# B edited\n');
      result.current.saveFileAt(A, '# A one\n');
      result.current.saveFileAt(A, '# A one two\n');
    });

    await act(async () => {
      release();
      await result.current.whenSaved();
    });

    // Both were queued at 1000, but the second builds on the first, so it
    // checks against the mtime the first one wrote.
    expect(puts.filter((p) => p.path === A).map((p) => p.expectedMtime)).toEqual([1000, 1100]);
    expect(disk.get(A)!.content).toBe('# A one two\n');
    expect(onSaveError).not.toHaveBeenCalled();
  });

  it('lets a save made on top of the agent change through after the stale one conflicts', async () => {
    const { disk, puts, release } = stubDisk(B);
    const onSaveError = vi.fn();
    const { result } = await openBoth(onSaveError);

    act(() => {
      result.current.saveFileAt(B, '# B edited\n');
      result.current.saveFileAt(A, '# A with my comment\n');
    });
    agentWrites(result, disk, '# A rewritten by the agent\n');
    act(() => {
      result.current.saveFileAt(A, '# A rewritten by the agent, plus a reply\n');
    });

    await act(async () => {
      release();
      await result.current.whenSaved();
    });

    expect(puts.filter((p) => p.path === A).map((p) => p.expectedMtime)).toEqual([1000, 1100]);
    expect(onSaveError).toHaveBeenCalledTimes(1);
    expect(disk.get(A)!.content).toBe('# A rewritten by the agent, plus a reply\n');
    expect(result.current.getTabSnapshot(A)?.error).toBeNull();
  });

  it('follows a write made outside the queue that kept the tab content', async () => {
    // The reply-timestamp backfill writes the tab's own content back to disk
    // outside the queue. A save queued before it builds on that same content,
    // so it checks against the mtime the backfill wrote.
    const { disk, puts, release } = stubDisk(B);
    const onSaveError = vi.fn();
    const { result } = await openBoth(onSaveError);

    act(() => {
      result.current.saveFileAt(B, '# B edited\n');
      result.current.saveFileAt(A, '# A with my comment\n');
    });
    disk.set(A, { content: '# A\n', mtime: 1100 });
    act(() => result.current.noteOwnWrite(A, 1000, 1100));

    await act(async () => {
      release();
      await result.current.whenSaved();
    });

    expect(result.current.getTabSnapshot(A)?.mtime).toBe(1200);
    expect(puts.find((p) => p.path === A)?.expectedMtime).toBe(1100);
    expect(onSaveError).not.toHaveBeenCalled();
  });

  it('keeps the mtime of a change that reached the tab before the save was answered', async () => {
    // The save lands, an agent writes the file, and the watcher hands the tab
    // the agent's text and mtime, all before the save's response comes back.
    // The response's mtime is the save's own write, older than what the tab
    // now shows: taking it would pair the agent's text with the wrong mtime,
    // and the next comment on that text would conflict.
    const hook: { r?: { current: ReturnType<typeof useTabs> } } = {};
    const { disk, puts } = stubDisk('', (path) => {
      if (path === A && hook.r) agentWrites(hook.r, disk, '# A, then the agent\n');
    });
    const onSaveError = vi.fn();
    const { result } = await openBoth(onSaveError);
    hook.r = result;

    await act(async () => {
      result.current.saveFileAt(A, '# A with my comment\n');
      await result.current.whenSaved();
    });
    hook.r = undefined;
    expect(result.current.getTabSnapshot(A)?.mtime).toBe(1200);

    await act(async () => {
      result.current.saveFileAt(A, '# A, then the agent, plus a reply\n');
      await result.current.whenSaved();
    });
    expect(puts.filter((p) => p.path === A).map((p) => p.expectedMtime)).toEqual([1000, 1200]);
    expect(onSaveError).not.toHaveBeenCalled();
  });

  it('keeps a save that was in flight when the file was reloaded (#270)', async () => {
    // The reload's read used to go out at once, land before the save wrote,
    // and hand the tab the old text with the old mtime. The save's answer
    // then moved that mtime forward, so the next comment saved over the
    // first one without a conflict.
    const { disk, puts, release } = stubDisk(A);
    const onSaveError = vi.fn();
    const { result } = await openBoth(onSaveError);

    await act(async () => {
      result.current.updateTab(A, { rawMarkdown: '# A\nfirst\n', dirty: true });
      result.current.saveFileAt(A, '# A\nfirst\n');
    });
    // The write has reached the server and is held there, unanswered.
    expect(puts.map((p) => p.path)).toEqual([A]);
    let reload: Promise<void> = Promise.resolve();
    act(() => {
      reload = result.current.reloadFile();
    });
    await act(async () => {
      release();
      await reload;
    });
    expect(result.current.getTabSnapshot(A)?.rawMarkdown).toBe('# A\nfirst\n');

    await act(async () => {
      const shown = result.current.getTabSnapshot(A)!.rawMarkdown;
      result.current.saveFileAt(A, `${shown}second\n`);
      await result.current.whenSaved();
    });
    expect(disk.get(A)!.content).toBe('# A\nfirst\nsecond\n');
    expect(onSaveError).not.toHaveBeenCalled();
  });

  it('keeps a comment saved while a reload waited behind an earlier save', async () => {
    // The reload waits for the first save, but the second comment is queued
    // before its read goes out, so it waits for that one too and shows both.
    const { disk, release } = stubDisk(A);
    const onSaveError = vi.fn();
    const { result } = await openBoth(onSaveError);

    act(() => {
      result.current.updateTab(A, { rawMarkdown: '# A\nfirst\n', dirty: true });
      result.current.saveFileAt(A, '# A\nfirst\n');
    });
    let reload: Promise<void> = Promise.resolve();
    act(() => {
      reload = result.current.reloadFile();
    });
    act(() => {
      result.current.updateTab(A, { rawMarkdown: '# A\nfirst\nsecond\n', dirty: true });
      result.current.saveFileAt(A, '# A\nfirst\nsecond\n');
    });
    await act(async () => {
      release();
      await reload;
    });
    expect(result.current.getTabSnapshot(A)?.rawMarkdown).toBe('# A\nfirst\nsecond\n');
    expect(result.current.getTabSnapshot(A)?.isLoading).toBe(false);

    await act(async () => {
      const shown = result.current.getTabSnapshot(A)!.rawMarkdown;
      result.current.saveFileAt(A, `${shown}third\n`);
      await result.current.whenSaved();
    });
    expect(disk.get(A)!.content).toBe('# A\nfirst\nsecond\nthird\n');
    expect(onSaveError).not.toHaveBeenCalled();
  });

  it('keeps a comment whose save failed while a reload waited for it', async () => {
    // The user reloads while a comment is saving, and the file moved on, so
    // the save is refused. The reload was asked for before that was known, so
    // it leaves the comment and its error in the tab rather than replacing
    // them with the file: a hand-off then sees the failure, and a second
    // reload is the explicit way to discard it.
    const { disk, release } = stubDisk(A);
    const onSaveError = vi.fn();
    const { result } = await openBoth(onSaveError);

    act(() => {
      result.current.updateTab(A, { rawMarkdown: '# A\nfirst\n', dirty: true });
      result.current.saveFileAt(A, '# A\nfirst\n');
    });
    let reload: Promise<void> = Promise.resolve();
    act(() => {
      reload = result.current.reloadFile();
    });
    disk.set(A, { content: '# A rewritten by the agent\n', mtime: 1050 });
    await act(async () => {
      release();
      await reload;
    });

    expect(disk.get(A)!.content).toBe('# A rewritten by the agent\n');
    expect(onSaveError).toHaveBeenCalledTimes(1);
    const tab = result.current.getTabSnapshot(A)!;
    expect(tab.rawMarkdown).toBe('# A\nfirst\n');
    expect(tab.dirty).toBe(true);
    expect(tab.error).toBe('File was modified externally. Reload to see the latest version.');
    expect(tab.isLoading).toBe(false);

    await act(() => result.current.reloadFile());
    expect(result.current.getTabSnapshot(A)?.rawMarkdown).toBe('# A rewritten by the agent\n');
    expect(result.current.getTabSnapshot(A)?.error).toBeNull();
  });

  it('reads again when a comment is saved while the reload is out', async () => {
    // The read reached the server before the comment's write did. Shown, its
    // text would lack the comment while the write's answer moved the mtime.
    const { disk, gets, holdGet, releaseGet } = stubDisk('');
    const onSaveError = vi.fn();
    const { result } = await openBoth(onSaveError);
    holdGet(A);
    gets.length = 0;

    let reload: Promise<void> = Promise.resolve();
    act(() => {
      reload = result.current.reloadFile();
    });
    await act(async () => {
      result.current.updateTab(A, { rawMarkdown: '# A\nfirst\n', dirty: true });
      result.current.saveFileAt(A, '# A\nfirst\n');
      await result.current.whenSaved();
    });
    await act(async () => {
      releaseGet();
      await reload;
    });

    expect(gets).toEqual([A, A]);
    expect(result.current.getTabSnapshot(A)?.rawMarkdown).toBe('# A\nfirst\n');
    await act(async () => {
      const shown = result.current.getTabSnapshot(A)!.rawMarkdown;
      result.current.saveFileAt(A, `${shown}second\n`);
      await result.current.whenSaved();
    });
    expect(disk.get(A)!.content).toBe('# A\nfirst\nsecond\n');
    expect(onSaveError).not.toHaveBeenCalled();
  });

  it.each([
    ['in front', 'openTab'],
    ['in the background', 'openTabInBackground'],
  ] as const)(
    'keeps a save that was in flight when the file was closed and opened again %s',
    async (_where, open) => {
      // The open's read used to go out at once and land before the save
      // wrote, giving the new tab the old text with the old mtime. The save's
      // answer then moved that mtime forward, so the next comment saved over
      // the first one without a conflict.
      const { disk, puts, release } = stubDisk(A);
      const onSaveError = vi.fn();
      const { result } = await openBoth(onSaveError);

      await act(async () => {
        result.current.updateTab(A, { rawMarkdown: '# A\nfirst\n', dirty: true });
        result.current.saveFileAt(A, '# A\nfirst\n');
      });
      // The write has reached the server and is held there, unanswered.
      expect(puts.map((p) => p.path)).toEqual([A]);
      act(() => result.current.closeTab(A));
      let opened: Promise<void> = Promise.resolve();
      act(() => {
        opened = result.current[open](A);
      });
      expect(result.current.getTabSnapshot(A)?.isLoading).toBe(true);
      await act(async () => {
        release();
        await opened;
      });
      expect(result.current.getTabSnapshot(A)).toMatchObject({
        rawMarkdown: '# A\nfirst\n',
        isLoading: false,
        mtime: 1100,
      });

      await act(async () => {
        const shown = result.current.getTabSnapshot(A)!.rawMarkdown;
        result.current.saveFileAt(A, `${shown}second\n`);
        await result.current.whenSaved();
      });
      expect(disk.get(A)!.content).toBe('# A\nfirst\nsecond\n');
      expect(onSaveError).not.toHaveBeenCalled();
    },
  );

  it('opens a file again from disk when its save failed after the tab closed', async () => {
    // The closed tab took its unsaved comment with it, so the new tab shows
    // the file as it is rather than waiting on, or keeping, that failure.
    const { disk, release, holdGet, releaseGet } = stubDisk(A);
    const onSaveError = vi.fn();
    const { result } = await openBoth(onSaveError);

    act(() => {
      result.current.updateTab(A, { rawMarkdown: '# A\nfirst\n', dirty: true });
      result.current.saveFileAt(A, '# A\nfirst\n');
    });
    act(() => result.current.closeTab(A));
    disk.set(A, { content: '# A rewritten by the agent\n', mtime: 1050 });
    holdGet(A);
    let opened: Promise<void> = Promise.resolve();
    act(() => {
      opened = result.current.openTab(A);
    });
    await act(async () => {
      release();
      await result.current.whenSaved();
    });
    // The refused write was the closed tab's, so the new one, still loading,
    // shows no error for it.
    expect(result.current.getTabSnapshot(A)).toMatchObject({ isLoading: true, error: null });
    await act(async () => {
      releaseGet();
      await opened;
    });

    expect(onSaveError).toHaveBeenCalledTimes(1);
    expect(result.current.getTabSnapshot(A)).toMatchObject({
      rawMarkdown: '# A rewritten by the agent\n',
      mtime: 1050,
      isLoading: false,
      error: null,
    });
  });

  it('keeps a save that was in flight when the file was opened again under another path', async () => {
    // The save is keyed by the real path and the open asks for a symlink to
    // it, so nothing is pending under the path asked for. The read says which
    // file it was, and is made again once that file's write lands.
    const { disk, gets, aliases, release } = stubDisk(A);
    const onSaveError = vi.fn();
    const { result } = await openBoth(onSaveError);
    const link = '/tmp/link-to-a.md';
    aliases.set(link, A);

    act(() => {
      result.current.updateTab(A, { rawMarkdown: '# A\nfirst\n', dirty: true });
      result.current.saveFileAt(A, '# A\nfirst\n');
    });
    act(() => result.current.closeTab(A));
    gets.length = 0;
    let opened: Promise<void> = Promise.resolve();
    act(() => {
      opened = result.current.openTab(link);
    });
    await act(async () => {
      await vi.waitFor(() => expect(gets).toEqual([link]));
      release();
      await opened;
    });
    expect(gets).toEqual([link, link]);
    expect(result.current.getTabSnapshot(A)).toMatchObject({
      rawMarkdown: '# A\nfirst\n',
      mtime: 1100,
    });

    await act(async () => {
      const shown = result.current.getTabSnapshot(A)!.rawMarkdown;
      result.current.saveFileAt(A, `${shown}second\n`);
      await result.current.whenSaved();
    });
    expect(disk.get(A)!.content).toBe('# A\nfirst\nsecond\n');
    expect(onSaveError).not.toHaveBeenCalled();
  });

  it('reads again under another path when the save landed before the answer was read', async () => {
    // The server read the file before the write, but the write settled before
    // the read's answer came back, so nothing is pending by then.
    const { disk, gets, aliases, release, holdGet, releaseGet } = stubDisk(A);
    const { result } = await openBoth();
    const link = '/tmp/link-to-a.md';
    aliases.set(link, A);

    act(() => {
      result.current.updateTab(A, { rawMarkdown: '# A\nfirst\n', dirty: true });
      result.current.saveFileAt(A, '# A\nfirst\n');
    });
    act(() => result.current.closeTab(A));
    holdGet(link);
    gets.length = 0;
    let opened: Promise<void> = Promise.resolve();
    act(() => {
      opened = result.current.openTab(link);
    });
    await act(async () => {
      await vi.waitFor(() => expect(gets).toEqual([link]));
      release();
      await result.current.whenSaved();
    });
    expect(disk.get(A)!.content).toBe('# A\nfirst\n');
    await act(async () => {
      releaseGet();
      await opened;
    });

    expect(gets).toEqual([link, link]);
    expect(result.current.getTabSnapshot(A)).toMatchObject({
      rawMarkdown: '# A\nfirst\n',
      mtime: 1100,
    });
  });

  it('opens a link to a file already open without waiting for its saves', async () => {
    // The open keeps the tab already there and drops its own read, so there
    // is nothing for the read to wait for.
    const { gets, aliases, release } = stubDisk(A);
    const { result } = await openBoth();
    const link = '/tmp/link-to-a.md';
    aliases.set(link, A);

    act(() => {
      result.current.updateTab(A, { rawMarkdown: '# A\nfirst\n', dirty: true });
      result.current.saveFileAt(A, '# A\nfirst\n');
    });
    gets.length = 0;
    await act(() => result.current.openTabInBackground(link));

    expect(gets).toEqual([link]);
    expect(result.current.getTabSnapshot(link)).toBeUndefined();
    expect(result.current.tabs.map((t) => t.filePath)).toEqual([B, A]);
    expect(result.current.getTabSnapshot(A)?.rawMarkdown).toBe('# A\nfirst\n');
    await act(async () => {
      release();
      await result.current.whenSaved();
    });
  });

  it('shows the load-error card when the open fails after waiting for a save', async () => {
    // The save lands while the new tab loads. Its answer is the closed tab's,
    // so the new tab keeps no lastSaved, which is what puts up the card.
    const { disk, release } = stubDisk(A, (path) => disk.delete(path));
    const { result } = await openBoth();

    act(() => {
      result.current.updateTab(A, { rawMarkdown: '# A\nfirst\n', dirty: true });
      result.current.saveFileAt(A, '# A\nfirst\n');
    });
    act(() => result.current.closeTab(A));
    let opened: Promise<void> = Promise.resolve();
    act(() => {
      opened = result.current.openTab(A);
    });
    await act(async () => {
      release();
      await opened;
    });

    expect(result.current.getTabSnapshot(A)).toMatchObject({
      isLoading: false,
      lastSaved: null,
      error: 'File not found',
    });
  });

  it("opens a file without waiting for another file's save", async () => {
    const { release, gets } = stubDisk(B);
    const { result } = await openBoth();

    act(() => {
      result.current.saveFileAt(B, '# B edited\n');
    });
    act(() => result.current.closeTab(A));
    gets.length = 0;
    await act(() => result.current.openTab(A));

    expect(gets).toEqual([A]);
    expect(result.current.getTabSnapshot(A)?.isLoading).toBe(false);
    await act(async () => {
      release();
      await result.current.whenSaved();
    });
  });

  it('drops an open that was closed while it waited for a save', async () => {
    const { gets, release } = stubDisk(A);
    const { result } = await openBoth();

    act(() => {
      result.current.updateTab(A, { rawMarkdown: '# A\nfirst\n', dirty: true });
      result.current.saveFileAt(A, '# A\nfirst\n');
    });
    act(() => result.current.closeTab(A));
    let opened: Promise<void> = Promise.resolve();
    act(() => {
      opened = result.current.openTab(A);
    });
    act(() => result.current.closeTab(A));
    gets.length = 0;
    await act(async () => {
      release();
      await opened;
    });

    expect(gets).toEqual([]);
    expect(result.current.getTabSnapshot(A)).toBeUndefined();
  });

  it("never holds another file's save while a reload is out", async () => {
    const { disk, holdGet, releaseGet } = stubDisk('');
    const { result } = await openBoth();
    holdGet(A);

    let reload: Promise<void> = Promise.resolve();
    act(() => {
      reload = result.current.reloadFile();
    });
    await act(async () => {
      result.current.saveFileAt(B, '# B edited\n');
      await result.current.whenSaved();
    });
    expect(disk.get(B)!.content).toBe('# B edited\n');

    await act(async () => {
      releaseGet();
      await reload;
    });
  });

  it('judges replies against the text the tab held when the reload went out', async () => {
    // A watcher change that lands during the read skips reply marking because
    // the tab is loading, so the reload must still see the reply as new.
    const onExternalContent = vi.fn((_p: string, _prior: string, next: string) => next);
    const { disk, holdGet, releaseGet } = stubDisk('');
    const { result } = renderHook(() => useTabs({ onExternalContent }));
    await act(() => result.current.openTab(A));
    holdGet(A);

    disk.set(A, { content: '# A\nreply\n', mtime: 1100 });
    let reload: Promise<void> = Promise.resolve();
    act(() => {
      reload = result.current.reloadFile();
    });
    act(() =>
      result.current.updateTab(A, { rawMarkdown: '# A\nreply\n', mtime: 1100, dirty: false }),
    );
    await act(async () => {
      releaseGet();
      await reload;
    });

    expect(onExternalContent).toHaveBeenLastCalledWith(A, '# A\n', '# A\nreply\n', 1100);
  });

  it("keeps the first read's text as the reply baseline when the reload reads again", async () => {
    // Pass one goes out and the tab is loading. A watcher installs an agent
    // reply, which it does not mark while the tab loads, and the reader saves
    // a comment, so pass one is thrown away. Pass two must still judge the
    // reply against the text from before it arrived.
    const onExternalContent = vi.fn((_p: string, _prior: string, next: string) => next);
    const { disk, holdGet, releaseGet } = stubDisk('');
    const { result } = renderHook(() => useTabs({ onExternalContent }));
    await act(() => result.current.openTab(A));
    holdGet(A);

    let reload: Promise<void> = Promise.resolve();
    act(() => {
      reload = result.current.reloadFile();
    });
    disk.set(A, { content: '# A\nreply\n', mtime: 1100 });
    act(() =>
      result.current.updateTab(A, { rawMarkdown: '# A\nreply\n', mtime: 1100, dirty: false }),
    );
    await act(async () => {
      result.current.saveFileAt(A, '# A\nreply\nmine\n');
      await result.current.whenSaved();
    });
    await act(async () => {
      releaseGet();
      await reload;
    });

    expect(onExternalContent).toHaveBeenLastCalledWith(A, '# A\n', '# A\nreply\nmine\n', 1200);
  });

  it("waits only for the reloaded file's own writes", async () => {
    // A's write lands, then B's is held. The reload of A must not wait on B.
    const { disk, gets, release } = stubDisk(B);
    const { result } = await openBoth();
    gets.length = 0;

    act(() => {
      result.current.saveFileAt(A, '# A\nfirst\n');
      result.current.saveFileAt(B, '# B edited\n');
    });
    await act(() => result.current.reloadFile());
    expect(gets).toEqual([A]);
    expect(result.current.getTabSnapshot(A)?.rawMarkdown).toBe('# A\nfirst\n');
    expect(disk.get(B)!.content).toBe('# B\n');

    await act(async () => {
      release();
      await result.current.whenSaved();
    });
  });

  it('moves the tab to a write outside the queue only from the mtime it was made against', async () => {
    const { disk } = stubDisk('');
    const { result } = await openBoth();

    disk.set(A, { content: '# A\n', mtime: 1100 });
    act(() => result.current.noteOwnWrite(A, 1000, 1100));
    expect(result.current.getTabSnapshot(A)?.mtime).toBe(1100);

    // An agent's change reached the tab after a backfill was sent: the
    // backfill's answer is older than the tab and must not replace it.
    agentWrites(result, disk, '# A rewritten by the agent\n');
    act(() => result.current.noteOwnWrite(A, 1100, 1150));
    expect(result.current.getTabSnapshot(A)?.mtime).toBe(1200);

    // A write sent without an mtime skipped the check, so it always lands.
    act(() => result.current.noteOwnWrite(A, undefined, 1300));
    expect(result.current.getTabSnapshot(A)?.mtime).toBe(1300);
  });
});

describe('useTabs: reopen closed tab', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // Every GET answers with the path asked for, except the paths in `missing`,
  // which answer 404 the way the server does for a file deleted since.
  function stubFiles(missing = new Set<string>()) {
    const fetchMock = vi.fn(async (url: string) => {
      const path = decodeURIComponent(String(url).split('path=')[1] ?? '');
      if (missing.has(path)) {
        return new Response(JSON.stringify({ error: `File not found: ${path}` }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ path, content: `# ${path}\n`, mtime: 1 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  async function openAll(paths: string[]) {
    const hook = renderHook(() => useTabs());
    for (const path of paths) {
      await act(() => hook.result.current.openTab(path));
    }
    return hook;
  }

  const order = (r: { current: ReturnType<typeof useTabs> }) =>
    r.current.tabs.map((t) => t.filePath);

  async function reopen(r: { current: ReturnType<typeof useTabs> }) {
    let reopened = false;
    await act(async () => {
      reopened = r.current.reopenClosedTab();
    });
    await waitFor(() => expect(r.current.tabs.every((t) => !t.isLoading)).toBe(true));
    return reopened;
  }

  it('has nothing to reopen before any tab closes', async () => {
    stubFiles();
    const { result } = await openAll(['/a.md']);
    expect(result.current.canReopenClosedTab).toBe(false);
    let reopened = true;
    act(() => {
      reopened = result.current.reopenClosedTab();
    });
    expect(reopened).toBe(false);
    expect(order(result)).toEqual(['/a.md']);
  });

  it('reopens a single closed tab at its old index and activates it', async () => {
    stubFiles();
    const { result } = await openAll(['/a.md', '/b.md', '/c.md']);
    act(() => result.current.closeTab('/b.md'));
    expect(order(result)).toEqual(['/a.md', '/c.md']);
    expect(result.current.canReopenClosedTab).toBe(true);

    expect(await reopen(result)).toBe(true);
    expect(order(result)).toEqual(['/a.md', '/b.md', '/c.md']);
    expect(result.current.activeFilePath).toBe('/b.md');
    expect(result.current.rawMarkdown).toBe('# /b.md\n');
    expect(result.current.canReopenClosedTab).toBe(false);
  });

  it('reopens single closes newest first', async () => {
    stubFiles();
    const { result } = await openAll(['/a.md', '/b.md', '/c.md', '/d.md']);
    act(() => result.current.closeTab('/c.md'));
    act(() => result.current.closeTab('/a.md'));
    expect(order(result)).toEqual(['/b.md', '/d.md']);

    await reopen(result);
    expect(order(result)).toEqual(['/a.md', '/b.md', '/d.md']);
    await reopen(result);
    expect(order(result)).toEqual(['/a.md', '/b.md', '/c.md', '/d.md']);
  });

  it('clamps the index when the strip has fewer tabs than before', async () => {
    stubFiles();
    const { result } = await openAll(['/a.md', '/b.md', '/c.md']);
    act(() => result.current.closeTab('/c.md'));
    act(() => result.current.closeTab('/a.md'));
    act(() => result.current.closeTab('/b.md'));
    // Reopen b (index 1) into an empty strip: it lands at 0.
    await reopen(result);
    expect(order(result)).toEqual(['/b.md']);
  });

  it('restores Close Others one tab at a time, back in place', async () => {
    stubFiles();
    const { result } = await openAll(['/a.md', '/b.md', '/c.md', '/d.md']);
    act(() => result.current.closeOtherTabs('/b.md'));
    expect(order(result)).toEqual(['/b.md']);

    await reopen(result);
    expect(order(result)).toEqual(['/a.md', '/b.md']);
    expect(result.current.activeFilePath).toBe('/a.md');
    await reopen(result);
    expect(order(result)).toEqual(['/a.md', '/b.md', '/c.md']);
    await reopen(result);
    expect(order(result)).toEqual(['/a.md', '/b.md', '/c.md', '/d.md']);
    expect(result.current.canReopenClosedTab).toBe(false);
  });

  it('restores Close All one tab at a time, back in place', async () => {
    stubFiles();
    const { result } = await openAll(['/a.md', '/b.md', '/c.md']);
    act(() => result.current.closeAllTabs());
    expect(order(result)).toEqual([]);

    await reopen(result);
    expect(order(result)).toEqual(['/a.md']);
    await reopen(result);
    await reopen(result);
    expect(order(result)).toEqual(['/a.md', '/b.md', '/c.md']);
    expect(result.current.activeFilePath).toBe('/c.md');
  });

  it('restores Close Tabs to the Right one tab at a time, back in place', async () => {
    stubFiles();
    const { result } = await openAll(['/a.md', '/b.md', '/c.md', '/d.md']);
    act(() => result.current.closeTabsToRight('/b.md'));
    expect(order(result)).toEqual(['/a.md', '/b.md']);

    await reopen(result);
    expect(order(result)).toEqual(['/a.md', '/b.md', '/c.md']);
    await reopen(result);
    expect(order(result)).toEqual(['/a.md', '/b.md', '/c.md', '/d.md']);
  });

  it('records nothing when Close Tabs to the Right has nothing to close', async () => {
    stubFiles();
    const { result } = await openAll(['/a.md', '/b.md']);
    act(() => result.current.closeTabsToRight('/b.md'));
    expect(result.current.canReopenClosedTab).toBe(false);
  });

  it('forgets a closed tab once it is opened again some other way', async () => {
    stubFiles();
    const { result } = await openAll(['/a.md', '/b.md', '/c.md']);
    act(() => result.current.closeTab('/b.md'));
    act(() => result.current.closeTab('/a.md'));
    await act(() => result.current.openTab('/a.md'));
    expect(order(result)).toEqual(['/c.md', '/a.md']);

    // The next reopen skips a.md, which is open, and brings back b.md.
    expect(await reopen(result)).toBe(true);
    expect(order(result)).toEqual(['/c.md', '/b.md', '/a.md']);
    expect(result.current.activeFilePath).toBe('/b.md');
    expect(result.current.canReopenClosedTab).toBe(false);
  });

  it('forgets a closed tab opened again in the background', async () => {
    stubFiles();
    const { result } = await openAll(['/a.md', '/b.md']);
    act(() => result.current.closeTab('/a.md'));
    await act(() => result.current.openTabInBackground('/a.md'));
    expect(result.current.canReopenClosedTab).toBe(false);
  });

  it('switches to a closed path that is open again under another spelling', async () => {
    // /link.md resolves to /real.md. Opening /link.md again only learns it is
    // /real.md once the load answers, so the closed entry for /real.md goes
    // then, and a reopen has nothing left to do.
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const asked = decodeURIComponent(String(url).split('path=')[1] ?? '');
        const path = asked === '/link.md' ? '/real.md' : asked;
        return new Response(JSON.stringify({ path, content: `# ${path}\n`, mtime: 1 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );
    const { result } = await openAll(['/a.md', '/link.md']);
    expect(order(result)).toEqual(['/a.md', '/real.md']);
    act(() => result.current.closeTab('/real.md'));
    expect(result.current.canReopenClosedTab).toBe(true);
    await act(() => result.current.openTab('/link.md'));
    expect(order(result)).toEqual(['/a.md', '/real.md']);
    expect(result.current.canReopenClosedTab).toBe(false);
  });

  it('keeps one entry per path, the newest', async () => {
    stubFiles();
    const { result } = await openAll(['/a.md', '/b.md']);
    act(() => result.current.closeTab('/a.md'));
    await act(() => result.current.openTab('/a.md'));
    act(() => result.current.closeTab('/a.md'));

    await reopen(result);
    expect(order(result)).toEqual(['/b.md', '/a.md']);
    expect(result.current.canReopenClosedTab).toBe(false);
  });

  it('keeps only the 20 most recent closes', async () => {
    stubFiles();
    const paths = Array.from({ length: 25 }, (_, i) => `/f${i}.md`);
    const { result } = await openAll(paths);
    for (const path of paths) {
      act(() => result.current.closeTab(path));
    }

    const reopened: string[] = [];
    while (result.current.canReopenClosedTab) {
      await reopen(result);
      reopened.push(result.current.activeFilePath!);
    }
    expect(reopened).toEqual(paths.slice(5).reverse());
  });

  it('puts a file deleted since it closed in the missing-file error state', async () => {
    const missing = new Set<string>();
    stubFiles(missing);
    const { result } = await openAll(['/a.md', '/gone.md']);
    expect(result.current.tabs[1].error).toBeNull();
    act(() => result.current.closeTab('/gone.md'));
    missing.add('/gone.md');

    expect(await reopen(result)).toBe(true);
    expect(order(result)).toEqual(['/a.md', '/gone.md']);
    expect(result.current.activeFilePath).toBe('/gone.md');
    expect(result.current.error).toMatch(/File not found/);
    expect(result.current.errorKind).toBe('generic');
  });
});

describe('moveTabInOrder', () => {
  const order = ['/a.md', '/b.md', '/c.md', '/d.md'];

  it('moves a tab right and left', () => {
    expect(moveTabInOrder(order, '/a.md', 2)).toEqual(['/b.md', '/c.md', '/a.md', '/d.md']);
    expect(moveTabInOrder(order, '/d.md', 0)).toEqual(['/d.md', '/a.md', '/b.md', '/c.md']);
  });

  it('clamps an index past either end', () => {
    expect(moveTabInOrder(order, '/b.md', 99)).toEqual(['/a.md', '/c.md', '/d.md', '/b.md']);
    expect(moveTabInOrder(order, '/c.md', -1)).toEqual(['/c.md', '/a.md', '/b.md', '/d.md']);
  });

  it('returns the same array when nothing moves', () => {
    expect(moveTabInOrder(order, '/b.md', 1)).toBe(order);
    expect(moveTabInOrder(order, '/a.md', -1)).toBe(order);
    expect(moveTabInOrder(order, '/missing.md', 0)).toBe(order);
  });
});

describe('useTabs: moveTab', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function openAll(paths: string[]) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const path = decodeURIComponent(String(url).split('path=')[1] ?? '');
        return new Response(JSON.stringify({ path, content: `# ${path}\n`, mtime: 1 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );
    const hook = renderHook(() => useTabs());
    for (const path of paths) {
      await act(() => hook.result.current.openTab(path));
    }
    return hook;
  }

  it('reorders the tabs and keeps the active tab active', async () => {
    const { result } = await openAll(['/a.md', '/b.md', '/c.md']);
    expect(result.current.activeFilePath).toBe('/c.md');

    act(() => result.current.moveTab('/c.md', 0));
    expect(result.current.tabs.map((t) => t.filePath)).toEqual(['/c.md', '/a.md', '/b.md']);
    expect(result.current.activeFilePath).toBe('/c.md');

    act(() => result.current.moveTab('/a.md', 2));
    expect(result.current.tabs.map((t) => t.filePath)).toEqual(['/c.md', '/b.md', '/a.md']);
    expect(result.current.activeFilePath).toBe('/c.md');
  });

  it('puts a closed tab back where it sat in the new order', async () => {
    const { result } = await openAll(['/a.md', '/b.md', '/c.md']);
    act(() => result.current.moveTab('/a.md', 2));
    act(() => result.current.closeTab('/a.md'));
    await act(async () => {
      result.current.reopenClosedTab();
    });
    await waitFor(() => expect(result.current.tabs.every((t) => !t.isLoading)).toBe(true));
    expect(result.current.tabs.map((t) => t.filePath)).toEqual(['/b.md', '/c.md', '/a.md']);
  });
});

describe('useTabs: retrying a tab that never loaded', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const notFound = () =>
    ({
      ok: false,
      status: 404,
      text: async () => JSON.stringify({ error: 'File not found or not readable' }),
    }) as unknown as Response;
  const found = (path: string) =>
    ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ path, content: '# back\n', mtime: 1 }),
    }) as unknown as Response;

  it('keeps the error up while the retry runs, and clears it once the file loads', async () => {
    let release!: (res: Response) => void;
    const held = new Promise<Response>((resolve) => (release = resolve));
    const fetchMock = vi.fn().mockResolvedValueOnce(notFound()).mockReturnValueOnce(held);
    vi.stubGlobal('fetch', fetchMock);
    const { result } = renderHook(() => useTabs());

    await act(async () => {
      await result.current.openTab('/notes/gone.md');
    });
    expect(result.current.errorKind).toBe('generic');

    let retry!: Promise<void>;
    act(() => {
      retry = result.current.retryLoad('/notes/gone.md');
    });
    expect(result.current.isLoading).toBe(true);
    expect(result.current.error).toBe('File not found or not readable');
    expect(result.current.errorKind).toBe('generic');

    await act(async () => {
      release(found('/notes/gone.md'));
      await retry;
    });
    expect(result.current.error).toBeNull();
    expect(result.current.errorKind).toBeNull();
    expect(result.current.rawMarkdown).toBe('# back\n');
  });

  it('re-keys the tab when the retry answers under another path', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(notFound()).mockResolvedValueOnce(found('/real/gone.md')),
    );
    const onPathResolved = vi.fn();
    const { result } = renderHook(() => useTabs({ onPathResolved }));

    await act(async () => {
      await result.current.openTab('/link/gone.md');
    });
    // Reload file on a tab that never loaded takes the same first-load path.
    await act(async () => {
      await result.current.reloadFile();
    });

    expect(onPathResolved).toHaveBeenCalledWith('/link/gone.md', '/real/gone.md');
    expect(result.current.activeFilePath).toBe('/real/gone.md');
    expect(result.current.tabs.map((t) => t.filePath)).toEqual(['/real/gone.md']);
  });
});
