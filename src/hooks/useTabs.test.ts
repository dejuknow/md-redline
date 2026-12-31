// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import {
  applyLoadedTabState,
  applyPendingTabState,
  DestinationTabDirtyError,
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
    instanceId: 0,
    rawMarkdown: '',
    isLoading: true,
    error: null,
    errorKind: null,
    lastSaved: null,
    ...overrides,
  };
}

const TOO_LARGE = 'This file is now too large to show';
const DRIVE_ERROR = 'The drive gave an error. Check that it is connected, then try again.';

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

/** A version stamp for test answers: rev names the text, seq orders answers. */
let testSeq = 0;
let testBoot = 'b';
const stamp = (content: string) => ({ rev: `r:${content}`, seq: ++testSeq, boot: testBoot });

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
        text: async () =>
          JSON.stringify({
            path,
            content: next.content,
            mtime: next.mtime ?? 1,
            ...stamp(next.content),
          }),
      } as unknown as Response;
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it('hands reloaded content to onDiskInstall, which owns putting it in the tab', async () => {
    // Reload is one more way disk text reaches a tab, and the one that
    // catches up on a reply both watchers missed. Skipping the hook here is
    // how the unread mark for that reply gets lost.
    stubFetch([{ content: '# before\n' }, { content: '# after\n' }]);
    const onDiskInstall = vi.fn();
    const { result } = renderHook(() => useTabs({ onDiskInstall }));

    await act(async () => {
      await result.current.openTab('/notes.md');
    });
    await act(async () => {
      await result.current.reloadFile();
    });

    expect(onDiskInstall).toHaveBeenCalledWith(
      '/notes.md',
      expect.objectContaining({ content: '# after\n', rev: 'r:# after\n' }),
      '# before\n',
      '# before\n',
    );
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

  // The first write lands, the second fails. The first must not mark the file
  // clean while the second is still to come, or the failure reads as saved
  // and a handoff goes out without the edit on disk.
  it('reports a failed save when the newer of two writes fails', async () => {
    const path = '/tmp/doc.md';
    const puts: Array<(res: Response) => void> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: RequestInit) => {
        if (init?.method === 'PUT') {
          return new Promise<Response>((resolve) => puts.push(resolve));
        }
        return Promise.resolve(
          jsonResponse(200, { path, content: '# Doc\n', mtime: 1, ...stamp('# Doc\n') }),
        );
      }),
    );
    const { result } = renderHook(() => useTabs());
    await act(() => result.current.openTab(path));

    act(() => {
      result.current.setRawMarkdown('first');
      result.current.saveFile('first');
    });
    expect(result.current.getSaveState(path)).toBe('saving');
    await waitFor(() => expect(puts).toHaveLength(1));
    act(() => {
      result.current.setRawMarkdown('second');
      result.current.saveFile('second');
    });
    await act(async () => {
      puts[0](jsonResponse(200, { success: true, path, mtime: 2, ...stamp('first') }));
    });
    expect(result.current.getSaveState(path)).toBe('saving');
    await waitFor(() => expect(puts).toHaveLength(2));
    await act(async () => {
      puts[1](jsonResponse(500, { error: 'disk full' }));
      await result.current.whenSaved();
    });

    expect(result.current.getSaveState(path)).toBe('failed');
    expect(result.current.isTabDirty(path)).toBe(true);
  });

  it('whenSaved for named files settles while another file is still saving', async () => {
    const path = '/tmp/doc.md';
    const other = '/tmp/other.md';
    const puts = new Map<string, (res: Response) => void>();
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        if (init?.method === 'PUT') {
          const to = (JSON.parse(String(init.body)) as { path: string }).path;
          return new Promise<Response>((resolve) => puts.set(to, resolve));
        }
        const opened = url.includes(encodeURIComponent(other)) ? other : path;
        return Promise.resolve(
          jsonResponse(200, { path: opened, content: '# Doc\n', mtime: 1, ...stamp('# Doc\n') }),
        );
      }),
    );
    const { result } = renderHook(() => useTabs());
    await act(() => result.current.openTab(path));
    await act(() => result.current.openTab(other));
    act(() => {
      result.current.saveFileAt(path, 'mine');
      result.current.saveFileAt(other, 'stuck');
    });
    await waitFor(() => expect(puts.size).toBe(2));

    const named = vi.fn();
    const all = vi.fn();
    void result.current.whenSaved([path]).then(named);
    void result.current.whenSaved().then(all);
    await act(async () => {
      puts.get(path)!(jsonResponse(200, { success: true, path, mtime: 2, ...stamp('mine') }));
    });
    await waitFor(() => expect(named).toHaveBeenCalled());
    expect(all).not.toHaveBeenCalled();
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
            JSON.stringify(
              status === 200
                ? { mtime: 2, ...stamp(body.content) }
                : { error: 'File was modified' },
            ),
        } as unknown as Response;
      }
      const path = decodeURIComponent(String(url).split('path=')[1] ?? '');
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({ path, content: '# loaded\n', mtime: 1, ...stamp('# loaded\n') }),
      } as unknown as Response;
    });
    vi.stubGlobal('fetch', fetchMock);
    return held;
  }

  async function settle() {
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
  }

  it('waits for a save made during the flush', async () => {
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

    // A second save comes in while the flush is waiting on the first.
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

  it('fails with the error when the last save failed', async () => {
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
      held[0].release(500);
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

// Each file has one writer, which sends the tab's current text against the
// version of the file it was built on. These pin how its writes meet the
// file on disk.
describe('useTabs: saves and the file on disk', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const A = '/tmp/a.md';
  const B = '/tmp/b.md';

  // A stand-in for the server: GETs read `disk`, and a PUT is refused with a
  // 409 when its expectedRev is not the file's, the same rule the real one
  // applies. Every answer carries an order stamp. A PUT to `slowPath` waits
  // for `release`. After `holdGet(path)`, a GET of that path reads the file
  // at once but answers only after `releaseGet`, like a read that reaches the
  // server before a write and comes back after it. A GET under /asleep, or of a
  // path in `asleep`, never answers.
  function stubDisk(slowPath: string, afterWrite?: (path: string) => void) {
    let slowGetPath: string | undefined;
    const disk = new Map<string, { content: string; mtime: number }>([
      [A, { content: '# A\n', mtime: 1000 }],
      [B, { content: '# B\n', mtime: 2000 }],
    ]);
    const puts: Array<{ path: string; content: string; expectedRev?: string }> = [];
    let release: () => void = () => {};
    const slowGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let releaseGet: () => void = () => {};
    const getGate = new Promise<void>((resolve) => {
      releaseGet = resolve;
    });
    const gets: string[] = [];
    const asleep = new Set<string>();
    const unanswered = new Set<string>();
    let failPuts = false;
    let putGate = Promise.resolve();
    // Paths whose folder the server no longer reads: it answers 403.
    const refused = new Set<string>();
    // Paths that grew past what the server reads: it answers 413.
    const tooLarge = new Set<string>();
    // Paths on a drive that gives errors: it answers 503.
    const failing = new Set<string>();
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
            expectedRev?: string;
          };
          puts.push(body);
          if (body.path === slowPath) await slowGate;
          await putGate;
          if (failPuts) return json(500, { error: 'disk full' });
          const file = disk.get(body.path);
          if (!file) return json(409, { code: 'CONFLICT', gone: true, seq: ++testSeq, boot: 'b' });
          if (body.expectedRev != null && body.expectedRev !== `r:${file.content}`) {
            return json(409, {
              error: 'File was modified externally. Reload to see the latest version.',
              code: 'CONFLICT',
              currentContent: file.content,
              mtime: file.mtime,
              ...stamp(file.content),
            });
          }
          const mtime = file.mtime + 100;
          disk.set(body.path, { content: body.content, mtime });
          const answer = { success: true, path: body.path, mtime, ...stamp(body.content) };
          afterWrite?.(body.path);
          return json(200, answer);
        }
        const asked = decodeURIComponent(String(url).split('path=')[1] ?? '');
        gets.push(asked);
        if (asked.startsWith('/asleep/') || asleep.has(asked)) {
          unanswered.add(asked);
          return new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener('abort', () => {
              unanswered.delete(asked);
              reject(new DOMException('Aborted', 'AbortError'));
            });
          });
        }
        const path = aliases.get(asked) ?? asked;
        const found = disk.get(path);
        // Read at once, answered (found or not) only after the gate.
        const answer = found ? { path, ...found, ...stamp(found.content) } : null;
        if (asked === slowGetPath) await getGate;
        if (refused.has(path)) {
          return json(403, { error: `Access denied: ${path} is outside the allowed folders` });
        }
        if (tooLarge.has(path)) return json(413, { error: 'File too large' });
        if (failing.has(path)) return json(503, { error: DRIVE_ERROR });
        if (!answer) return json(404, { error: 'File not found', code: 'NOT_FOUND' });
        return json(200, answer);
      }),
    );
    return {
      disk,
      tooLarge,
      failing,
      puts,
      gets,
      asleep,
      unanswered,
      aliases,
      refused,
      release: () => release(),
      holdGet: (path: string) => {
        slowGetPath = path;
      },
      releaseGet: () => releaseGet(),
      failPuts: (on: boolean) => {
        failPuts = on;
      },
      /** Has the PUTs from here on wait for what it returns to be called. */
      holdPuts: () => {
        let letGo!: () => void;
        putGate = new Promise((resolve) => (letGo = resolve));
        return letGo;
      },
    };
  }

  async function openBoth(onSaveError?: (msg: string) => void) {
    const hook = renderHook(() => useTabs({ onSaveError }));
    await act(() => hook.result.current.openTab(B));
    await act(() => hook.result.current.openTab(A));
    return hook;
  }

  // An agent writes the file and the watcher reports it.
  function agentWrites(
    r: { current: ReturnType<typeof useTabs> },
    disk: Map<string, { content: string; mtime: number }>,
    content: string,
  ) {
    const mtime = disk.get(A)!.mtime + 100;
    disk.set(A, { content, mtime });
    act(() => {
      r.current.observeDisk(A, { content, mtime, ...stamp(content) }, r.current.fileSync.mark());
    });
  }

  it('holds a change on disk made while the save was out, and keeps both versions', async () => {
    const { disk, puts, release } = stubDisk(A);
    const onSaveError = vi.fn();
    const { result } = await openBoth(onSaveError);

    act(() => {
      result.current.saveFileAt(A, '# A with my comment\n');
    });
    await waitFor(() => expect(puts).toHaveLength(1));
    agentWrites(result, disk, '# A rewritten by the agent\n');

    await act(async () => {
      release();
      await result.current.whenSaved();
    });

    expect(puts[0].expectedRev).toBe('r:# A\n');
    expect(disk.get(A)!.content).toBe('# A rewritten by the agent\n');
    expect(result.current.fileSync.textOf(A)).toBe('# A with my comment\n');
    expect(result.current.fileSync.heldOf(A)).toMatchObject({
      content: '# A rewritten by the agent\n',
    });
    expect(result.current.getSaveState(A)).toBe('failed');
    expect(result.current.isTabDirty(A)).toBe(true);
    // A conflict is not a failed write: the page notice offers both versions.
    expect(onSaveError).not.toHaveBeenCalled();
  });

  it("does not wait behind another file's slow save, and builds each write on the last", async () => {
    const { disk, puts, release } = stubDisk(B);
    const onSaveError = vi.fn();
    const { result } = await openBoth(onSaveError);

    act(() => {
      result.current.saveFileAt(B, '# B edited\n');
      result.current.saveFileAt(A, '# A one\n');
    });
    await act(() => result.current.flushSaves(A));
    await act(async () => {
      result.current.saveFileAt(A, '# A one two\n');
      await result.current.flushSaves(A);
    });

    expect(puts.filter((p) => p.path === A).map((p) => p.expectedRev)).toEqual([
      'r:# A\n',
      'r:# A one\n',
    ]);
    expect(disk.get(A)!.content).toBe('# A one two\n');
    expect(disk.get(B)!.content).toBe('# B\n');
    await act(async () => {
      release();
      await result.current.whenSaved();
    });
    expect(disk.get(B)!.content).toBe('# B edited\n');
    expect(onSaveError).not.toHaveBeenCalled();
  });

  it('saves on top of an agent change the tab took in', async () => {
    const { disk, puts } = stubDisk('');
    const onSaveError = vi.fn();
    const { result } = await openBoth(onSaveError);

    agentWrites(result, disk, '# A rewritten by the agent\n');
    expect(result.current.getTabSnapshot(A)?.rawMarkdown).toBe('# A rewritten by the agent\n');
    await act(async () => {
      result.current.saveFileAt(A, '# A rewritten by the agent, plus a reply\n');
      await result.current.whenSaved();
    });

    expect(puts.map((p) => p.expectedRev)).toEqual(['r:# A rewritten by the agent\n']);
    expect(disk.get(A)!.content).toBe('# A rewritten by the agent, plus a reply\n');
    expect(onSaveError).not.toHaveBeenCalled();
  });

  it('writes derived text (reply stamps) without ever making it a conflict', async () => {
    const { disk } = stubDisk('');
    const onSaveError = vi.fn();
    const { result } = await openBoth(onSaveError);

    act(() => {
      result.current.saveFileAt(A, '# A stamped\n', { derived: true });
    });
    // An agent writes before the derived write goes out: it is refused, and
    // the agent's text is taken in instead of being held.
    agentWrites(result, disk, '# A from the agent\n');
    await act(() => result.current.whenSaved());

    expect(result.current.fileSync.heldOf(A)).toBeNull();
    expect(result.current.getTabSnapshot(A)?.rawMarkdown).toBe('# A from the agent\n');
    expect(onSaveError).not.toHaveBeenCalled();
  });

  it('takes in an agent change seen before its own save answered, once that answer comes', async () => {
    // The save lands, an agent writes the file, and the watcher reports the
    // agent's text, all before the save's answer comes back.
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
    expect(result.current.fileSync.heldOf(A)).toBeNull();
    expect(result.current.getTabSnapshot(A)?.rawMarkdown).toBe('# A, then the agent\n');

    await act(async () => {
      result.current.saveFileAt(A, '# A, then the agent, plus a reply\n');
      await result.current.whenSaved();
    });
    expect(puts.map((p) => p.expectedRev)).toEqual(['r:# A\n', 'r:# A, then the agent\n']);
    expect(onSaveError).not.toHaveBeenCalled();
  });

  it('keeps a save that was in flight when the file was reloaded (#270)', async () => {
    const { disk, puts, release } = stubDisk(A);
    const onSaveError = vi.fn();
    const { result } = await openBoth(onSaveError);

    await act(async () => {
      result.current.updateTab(A, { rawMarkdown: '# A\nfirst\n', dirty: true });
      result.current.saveFileAt(A, '# A\nfirst\n');
    });
    await waitFor(() => expect(puts.map((p) => p.path)).toEqual([A]));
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
    const { disk, puts, release } = stubDisk(A);
    const onSaveError = vi.fn();
    const { result } = await openBoth(onSaveError);

    act(() => {
      result.current.updateTab(A, { rawMarkdown: '# A\nfirst\n', dirty: true });
      result.current.saveFileAt(A, '# A\nfirst\n');
    });
    await waitFor(() => expect(puts).toHaveLength(1));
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
      await result.current.whenSaved();
    });
    expect(result.current.getTabSnapshot(A)?.rawMarkdown).toBe('# A\nfirst\nsecond\n');
    expect(result.current.getTabSnapshot(A)?.isLoading).toBe(false);
    expect(result.current.fileSync.heldOf(A)).toBeNull();
    expect(disk.get(A)!.content).toBe('# A\nfirst\nsecond\n');
    expect(onSaveError).not.toHaveBeenCalled();
  });

  it('keeps a comment whose save was refused while a reload waited for it', async () => {
    // The reader reloads while a comment is saving, and the file moved on,
    // so the save is refused. The reload was asked for before that was known,
    // so it shows the conflict rather than dropping the comment; a second
    // reload is the explicit way to take the file.
    const { disk, puts, release } = stubDisk(A);
    const onSaveError = vi.fn();
    const { result } = await openBoth(onSaveError);

    act(() => {
      result.current.updateTab(A, { rawMarkdown: '# A\nfirst\n', dirty: true });
      result.current.saveFileAt(A, '# A\nfirst\n');
    });
    await waitFor(() => expect(puts).toHaveLength(1));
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
    const tab = result.current.getTabSnapshot(A)!;
    expect(tab.rawMarkdown).toBe('# A\nfirst\n');
    expect(tab.dirty).toBe(true);
    expect(tab.isLoading).toBe(false);
    expect(result.current.fileSync.heldOf(A)).toMatchObject({
      content: '# A rewritten by the agent\n',
    });

    await act(() => result.current.reloadFile());
    expect(result.current.getTabSnapshot(A)?.rawMarkdown).toBe('# A rewritten by the agent\n');
    expect(result.current.fileSync.heldOf(A)).toBeNull();
    expect(result.current.isTabDirty(A)).toBe(false);
  });

  it('holds a comment saved while a reload is out until the read is back', async () => {
    const { disk, gets, holdGet, releaseGet } = stubDisk('');
    const onSaveError = vi.fn();
    const { result } = await openBoth(onSaveError);
    holdGet(A);
    gets.length = 0;

    let reload: Promise<void> = Promise.resolve();
    act(() => {
      reload = result.current.reloadFile();
    });
    // Saved while the read is out: the write waits for the reload, so it
    // cannot land under it, and the read (taken before it) is no news.
    act(() => {
      result.current.updateTab(A, { rawMarkdown: '# A\nfirst\n', dirty: true });
      result.current.saveFileAt(A, '# A\nfirst\n');
    });
    await act(async () => {
      releaseGet();
      await reload;
      await result.current.whenSaved();
    });

    expect(result.current.getTabSnapshot(A)?.rawMarkdown).toBe('# A\nfirst\n');
    expect(result.current.fileSync.heldOf(A)).toBeNull();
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
      const { disk, puts, release } = stubDisk(A);
      const onSaveError = vi.fn();
      const { result } = await openBoth(onSaveError);

      await act(async () => {
        result.current.updateTab(A, { rawMarkdown: '# A\nfirst\n', dirty: true });
        result.current.saveFileAt(A, '# A\nfirst\n');
      });
      await waitFor(() => expect(puts.map((p) => p.path)).toEqual([A]));
      act(() => result.current.closeTab(A));
      let opened: Promise<unknown> = Promise.resolve();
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

  it('opens a file again from disk when its save was refused after the tab closed', async () => {
    // The closed tab took its unsaved comment with it (closing asked first),
    // so the new tab shows the file as it is.
    const { disk, puts, release, holdGet, releaseGet } = stubDisk(A);
    const { result } = await openBoth();

    act(() => {
      result.current.updateTab(A, { rawMarkdown: '# A\nfirst\n', dirty: true });
      result.current.saveFileAt(A, '# A\nfirst\n');
    });
    await waitFor(() => expect(puts).toHaveLength(1));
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
    expect(result.current.getTabSnapshot(A)).toMatchObject({ isLoading: true, error: null });
    await act(async () => {
      releaseGet();
      await opened;
    });

    expect(result.current.getTabSnapshot(A)).toMatchObject({
      rawMarkdown: '# A rewritten by the agent\n',
      mtime: 1050,
      isLoading: false,
      error: null,
    });
    expect(result.current.fileSync.heldOf(A)).toBeNull();
  });

  it('keeps a save that was in flight when the file was opened again under another path', async () => {
    const { disk, gets, aliases, release } = stubDisk(A);
    const onSaveError = vi.fn();
    const { result } = await openBoth(onSaveError);
    const link = '/tmp/link-to-a.md';
    aliases.set(link, A);

    act(() => {
      result.current.updateTab(A, { rawMarkdown: '# A\nfirst\n', dirty: true });
      result.current.saveFileAt(A, '# A\nfirst\n');
    });
    await waitFor(() => expect(result.current.fileSync.isBusy(A)).toBe(true));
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

  // Reads wait in line behind those of a drive that does not answer (#573), so
  // what a read is judged by has to be as of its sending.
  describe('a read that waited in line', () => {
    afterEach(() => {
      testBoot = 'b';
    });

    /** Tabs whose reads never answer, one more than go out. The return value closes them. */
    async function fillLine(result: { current: ReturnType<typeof useTabs> }) {
      await act(async () => {
        for (let i = 0; i < 4; i++) void result.current.openTabInBackground(`/asleep/${i}.md`);
      });
      return () =>
        act(async () => {
          for (let i = 0; i < 4; i++) result.current.closeTab(`/asleep/${i}.md`);
        });
    }

    it('waits for a save under another path that began meanwhile', async () => {
      const { gets, aliases, release } = stubDisk(A);
      const { result } = await openBoth();
      const link = '/tmp/link-to-a.md';
      aliases.set(link, A);
      const makeRoom = await fillLine(result);
      let opened!: Promise<string | null>;
      act(() => {
        opened = result.current.openTabInBackground(link);
      });
      act(() => {
        result.current.updateTab(A, { rawMarkdown: '# A\nfirst\n', dirty: true });
        result.current.saveFileAt(A, '# A\nfirst\n');
      });
      await waitFor(() => expect(result.current.fileSync.isBusy(A)).toBe(true));
      act(() => result.current.closeTab(A));
      expect(gets).not.toContain(link);
      await makeRoom();
      expect(gets).toContain(link);
      await act(async () => {
        release();
        await opened;
      });
      expect(result.current.getTabSnapshot(A)!.rawMarkdown).toBe('# A\nfirst\n');
    });

    it('waits again when another such save began before it could be made again', async () => {
      const { gets, aliases, holdPuts } = stubDisk('');
      const { result } = await openBoth();
      const link = '/tmp/link-to-a.md';
      aliases.set(link, A);
      const saveAndClose = async (text: string) => {
        act(() => {
          result.current.updateTab(A, { rawMarkdown: text, dirty: true });
          result.current.saveFileAt(A, text);
        });
        await waitFor(() => expect(result.current.fileSync.isBusy(A)).toBe(true));
        act(() => result.current.closeTab(A));
      };
      const letFirst = holdPuts();
      await saveAndClose('# A\nfirst\n');
      let opened!: Promise<string | null>;
      act(() => {
        opened = result.current.openTabInBackground(link);
      });
      await vi.waitFor(() => expect(gets.filter((path) => path === link)).toHaveLength(1));
      const makeRoom = await fillLine(result);
      await act(async () => letFirst());
      // The read is to be made again, and waits in line.
      await act(() => result.current.openTab(A));
      const letSecond = holdPuts();
      await saveAndClose('# A\nfirst\nsecond\n');
      expect(gets.filter((path) => path === link)).toHaveLength(1);
      await makeRoom();
      await vi.waitFor(() => expect(gets.filter((path) => path === link)).toHaveLength(2));
      await act(async () => {
        letSecond();
        await opened;
      });
      expect(result.current.getTabSnapshot(A)!.rawMarkdown).toBe('# A\nfirst\nsecond\n');
    });

    it('is not made once its tab is closed', async () => {
      const { gets } = stubDisk('');
      const { result } = await openBoth();
      const makeRoom = await fillLine(result);
      gets.length = 0;
      act(() => {
        void result.current.recheckAccess();
        result.current.readVersion(B, () => {}).catch(() => {});
        result.current.closeTab(B);
      });
      await makeRoom();
      expect(gets).toEqual([A]);
    });

    it('ends with its tab, a Reload and a check alike, and with a rename', async () => {
      const { asleep, unanswered, disk } = stubDisk('');
      const { result } = await openBoth();
      asleep.add(A).add(B);
      act(() => {
        void result.current.reloadFile();
        result.current.readVersion(B, () => {}).catch(() => {});
      });
      expect([...unanswered].sort()).toEqual([A, B]);
      await act(async () => result.current.closeTab(A));
      expect([...unanswered]).toEqual([B]);
      const to = '/tmp/renamed.md';
      disk.set(to, disk.get(B)!);
      await act(async () => {
        result.current.renameTab(B, to);
      });
      expect([...unanswered]).toEqual([]);
      expect(result.current.getTabSnapshot(to)!.rawMarkdown).toBe('# B\n');
    });

    it('is not begun for a tab closed while a save was still out', async () => {
      const { gets, holdPuts } = stubDisk('');
      const { result } = await openBoth();
      const letGo = holdPuts();
      act(() => {
        result.current.updateTab(A, { rawMarkdown: '# A\nmore\n', dirty: true });
        result.current.saveFileAt(A, '# A\nmore\n');
      });
      await waitFor(() => expect(result.current.fileSync.isBusy(A)).toBe(true));
      gets.length = 0;
      let reloaded!: Promise<void>;
      act(() => {
        reloaded = result.current.reloadFile();
        result.current.closeTab(A);
      });
      await act(async () => {
        letGo();
        await reloaded;
      });
      expect(gets).toEqual([]);
    });

    it('clears a failure from before it was sent', async () => {
      const { gets } = stubDisk('');
      const { result } = await openBoth();
      const makeRoom = await fillLine(result);
      gets.length = 0;
      act(() => {
        void result.current.recheckAccess();
      });
      act(() =>
        result.current.updateTab(B, {
          error: 'Failed to reload file',
          errorKind: 'generic',
          errorAt: performance.now(),
        }),
      );
      expect(gets).not.toContain(B);
      await makeRoom();
      expect(gets).toContain(B);
      expect(result.current.getTabSnapshot(B)!.error).toBeNull();
    });

    it('is not taken for an answer to something asked of an earlier server', async () => {
      const { disk } = stubDisk('');
      const { result } = await openBoth();
      const makeRoom = await fillLine(result);
      let taken!: Promise<unknown>;
      act(() => {
        taken = result.current.takeDisk(B);
      });
      // The server restarts, is heard from, and restarts again.
      testBoot = 'c';
      agentWrites(result, disk, '# A, later\n');
      testBoot = 'd';
      disk.set(B, { content: '# B, later\n', mtime: 3000 });
      await makeRoom();
      expect(await taken).toBe('installed');
      expect(result.current.getTabSnapshot(B)!.rawMarkdown).toBe('# B, later\n');
    });
  });

  it('reports a failed save, and whether the disk changed beside it, through getSaveFailure', async () => {
    const { disk, failPuts } = stubDisk('');
    const { result } = await openBoth();
    expect(result.current.getSaveFailure(A)).toBeNull();
    failPuts(true);
    await act(async () => {
      result.current.saveFileAt(A, '# A\nmine\n');
      await result.current.whenSaved();
    });
    expect(result.current.getSaveFailure(A)).toMatchObject({ held: false });
    agentWrites(result, disk, '# A rewritten by the agent\n');
    // Retry has nothing to send now: the reader chooses on the page first.
    expect(result.current.getSaveFailure(A)).toMatchObject({ held: true });
  });

  it('keeps the edits of a tab whose save failed when a link to it opens', async () => {
    const { disk, aliases, failPuts } = stubDisk('');
    const onSaveError = vi.fn();
    const { result } = await openBoth(onSaveError);
    const link = '/tmp/link-to-a.md';
    aliases.set(link, A);
    failPuts(true);
    await act(async () => {
      result.current.updateTab(A, { rawMarkdown: '# A\nmine\n', dirty: true });
      result.current.saveFileAt(A, '# A\nmine\n');
      await result.current.whenSaved();
    });
    expect(onSaveError).toHaveBeenCalled();
    expect(result.current.fileSync.failureOf(A)).toBeTruthy();
    expect(result.current.getTabSnapshot(A)?.error).toBeNull();

    await act(() => result.current.openTab(link));
    expect(result.current.getTabSnapshot(A)?.rawMarkdown).toBe('# A\nmine\n');
    expect(result.current.fileSync.textOf(A)).toBe('# A\nmine\n');
    expect(result.current.isTabDirty(A)).toBe(true);
    expect(disk.get(A)!.content).toBe('# A\n');
  });

  it('keeps the edits made after a link filled the tab when its own first read lands late', async () => {
    const { disk, aliases, holdGet, releaseGet, failPuts } = stubDisk('');
    const onSaveError = vi.fn();
    const { result } = renderHook(() => useTabs({ onSaveError }));
    const link = '/tmp/link-to-a.md';
    aliases.set(link, A);
    holdGet(A);
    let opening: Promise<void> = Promise.resolve();
    act(() => {
      opening = result.current.openTab(A);
    });
    await act(() => result.current.openTabInBackground(link));
    expect(result.current.getTabSnapshot(A)?.rawMarkdown).toBe('# A\n');
    failPuts(true);
    await act(async () => {
      result.current.updateTab(A, { rawMarkdown: '# A\nmine\n', dirty: true });
      result.current.saveFileAt(A, '# A\nmine\n');
      await result.current.whenSaved();
    });
    expect(onSaveError).toHaveBeenCalled();

    await act(async () => {
      releaseGet();
      await opening;
    });
    expect(result.current.getTabSnapshot(A)?.rawMarkdown).toBe('# A\nmine\n');
    expect(result.current.getTabSnapshot(A)?.isLoading).toBe(false);
    expect(result.current.fileSync.textOf(A)).toBe('# A\nmine\n');
    expect(result.current.isTabDirty(A)).toBe(true);
    expect(disk.get(A)!.content).toBe('# A\n');
  });

  it('keeps a tab a link filled when its own first read fails late', async () => {
    const { disk, aliases, holdGet, releaseGet } = stubDisk('');
    const { result } = renderHook(() => useTabs());
    const link = '/tmp/link-to-a.md';
    aliases.set(link, A);
    const a = disk.get(A)!;
    disk.delete(A);
    holdGet(A);
    let opening: Promise<void> = Promise.resolve();
    act(() => {
      opening = result.current.openTab(A); // reads "not found", answers later
    });
    disk.set(A, a);
    await act(() => result.current.openTabInBackground(link));
    expect(result.current.getTabSnapshot(A)?.rawMarkdown).toBe('# A\n');
    await act(async () => {
      releaseGet();
      await opening;
    });
    expect(result.current.getTabSnapshot(A)?.error).toBeNull();
    expect(result.current.getTabSnapshot(A)?.rawMarkdown).toBe('# A\n');
  });

  it('keeps the edits of a reloading tab when a link to it answers meanwhile', async () => {
    const { disk, aliases, release, holdGet, releaseGet, failPuts } = stubDisk(A);
    const { result } = await openBoth();
    const link = '/tmp/link-to-a.md';
    aliases.set(link, A);
    holdGet(link);
    let linking: Promise<unknown> = Promise.resolve();
    act(() => {
      linking = result.current.openTabInBackground(link);
    });
    act(() => {
      result.current.updateTab(A, { rawMarkdown: '# A\nmine\n', dirty: true });
      result.current.saveFileAt(A, '# A\nmine\n');
    });
    await waitFor(() => expect(result.current.fileSync.isBusy(A)).toBe(true));
    let reloading: Promise<void> = Promise.resolve();
    act(() => {
      reloading = result.current.reloadFile();
    });
    await act(async () => {
      releaseGet();
      await linking;
    });
    failPuts(true);
    await act(async () => {
      release();
      await reloading;
    });
    expect(result.current.getTabSnapshot(A)?.rawMarkdown).toBe('# A\nmine\n');
    expect(result.current.fileSync.textOf(A)).toBe('# A\nmine\n');
    expect(result.current.isTabDirty(A)).toBe(true);
    expect(disk.get(A)!.content).toBe('# A\n');
  });

  it('Reload keeps an edit whose save failed while the reload waited for it', async () => {
    const { disk, release, failPuts } = stubDisk(A);
    const { result } = await openBoth();
    act(() => {
      result.current.updateTab(A, { rawMarkdown: '# A\nmine\n', dirty: true });
      result.current.saveFileAt(A, '# A\nmine\n');
    });
    await waitFor(() => expect(result.current.fileSync.isBusy(A)).toBe(true));
    let reloading: Promise<void> = Promise.resolve();
    act(() => {
      reloading = result.current.reloadFile();
    });
    failPuts(true);
    await act(async () => {
      release();
      await reloading;
    });
    expect(result.current.getTabSnapshot(A)).toMatchObject({
      rawMarkdown: '# A\nmine\n',
      isLoading: false,
    });
    expect(result.current.fileSync.failureOf(A)).toBeTruthy();
    expect(result.current.getTabSnapshot(A)?.error).toBeNull();
    expect(result.current.isTabDirty(A)).toBe(true);
    expect(disk.get(A)!.content).toBe('# A\n');
  });

  it('a reload whose tab closed while it read does nothing more', async () => {
    const { gets, holdGet, releaseGet } = stubDisk('');
    const { result } = await openBoth();
    holdGet(A);
    gets.length = 0;
    let reloading: Promise<void> = Promise.resolve();
    act(() => {
      reloading = result.current.reloadFile();
    });
    await waitFor(() => expect(gets).toEqual([A]));
    act(() => result.current.closeTab(A));
    await act(async () => {
      releaseGet();
      await reloading;
    });
    expect(gets).toEqual([A]);
    expect(result.current.tabs.map((t) => t.filePath)).toEqual([B]);
  });

  it('opens a link to a file already open without waiting for its saves', async () => {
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
    const { disk, puts, release } = stubDisk(A, (path) => disk.delete(path));
    const { result } = await openBoth();

    act(() => {
      result.current.updateTab(A, { rawMarkdown: '# A\nfirst\n', dirty: true });
      result.current.saveFileAt(A, '# A\nfirst\n');
    });
    await waitFor(() => expect(puts).toHaveLength(1));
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
    const { gets, puts, release } = stubDisk(A);
    const { result } = await openBoth();

    act(() => {
      result.current.updateTab(A, { rawMarkdown: '# A\nfirst\n', dirty: true });
      result.current.saveFileAt(A, '# A\nfirst\n');
    });
    await waitFor(() => expect(puts).toHaveLength(1));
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
      await result.current.flushSaves(B);
    });
    expect(disk.get(B)!.content).toBe('# B edited\n');

    await act(async () => {
      releaseGet();
      await reload;
    });
  });

  it("waits only for the reloaded file's own writes", async () => {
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

  it('Retry after a failed reload never replaces unsaved edits: a newer disk version is held', async () => {
    const { disk, failPuts } = stubDisk('');
    const onSaveError = vi.fn();
    const { result } = await openBoth(onSaveError);
    failPuts(true);
    act(() => {
      result.current.updateTab(A, { rawMarkdown: '# A\nmine\n', dirty: true });
      result.current.saveFileAt(A, '# A\nmine\n');
    });
    await waitFor(() => expect(onSaveError).toHaveBeenCalled());
    disk.set(A, { content: '# A by the agent\n', mtime: 1100 });
    act(() =>
      result.current.updateTab(A, { error: 'Failed to reload file', errorKind: 'generic' }),
    );

    await act(() => result.current.retryReload());

    const tab = result.current.getTabSnapshot(A)!;
    expect(tab.rawMarkdown).toBe('# A\nmine\n');
    expect(tab.error).toBeNull();
    expect(tab.errorKind).toBeNull();
    expect(result.current.fileSync.heldOf(A)).toMatchObject({ content: '# A by the agent\n' });
  });

  it('Retry that fails again leaves the error and the text alone', async () => {
    const { disk } = stubDisk('');
    const { result } = await openBoth();
    act(() =>
      result.current.updateTab(A, { error: 'Failed to reload file', errorKind: 'generic' }),
    );
    disk.delete(A);

    await act(() => result.current.retryReload());

    const tab = result.current.getTabSnapshot(A)!;
    expect(tab.error).toBe('Failed to reload file');
    expect(tab.rawMarkdown).toBe('# A\n');
  });

  it('Retry with nothing unsaved takes in a newer version', async () => {
    const { disk } = stubDisk('');
    const { result } = await openBoth();
    act(() =>
      result.current.updateTab(A, { error: 'Failed to reload file', errorKind: 'generic' }),
    );
    disk.set(A, { content: '# A by the agent\n', mtime: 1100 });

    await act(() => result.current.retryReload());

    const tab = result.current.getTabSnapshot(A)!;
    expect(tab.rawMarkdown).toBe('# A by the agent\n');
    expect(tab.error).toBeNull();
    expect(tab.errorKind).toBeNull();
  });

  it('a read started after a failed reload clears it; an older read or a watcher frame does not', async () => {
    const { disk } = stubDisk('');
    const { result } = await openBoth();
    const failedAt = performance.now();
    act(() =>
      result.current.updateTab(A, {
        error: 'Failed to reload file',
        errorKind: 'generic',
        errorAt: failedAt,
      }),
    );
    const file = disk.get(A)!;
    const version = { ...file, ...stamp(file.content) };
    const asked = result.current.fileSync.mark();
    // A watcher frame (no start) and a read begun before the failure.
    act(() => {
      result.current.observeDisk(A, version, asked);
      result.current.observeDisk(A, version, asked, failedAt - 1);
    });
    expect(result.current.getTabSnapshot(A)!.error).toBe('Failed to reload file');
    // The server answers again: a background read begun after it.
    act(() => {
      result.current.observeDisk(A, version, result.current.fileSync.mark(), failedAt + 1);
    });
    const tab = result.current.getTabSnapshot(A)!;
    expect(tab.error).toBeNull();
    expect(tab.errorKind).toBeNull();
    expect(tab.rawMarkdown).toBe('# A\n');
  });

  it('a Reload on a drive that gives an error says that, and keeps the document', async () => {
    const { failing } = stubDisk('');
    const { result } = await openBoth();
    act(() => result.current.switchTab(A));
    failing.add(A);
    await act(() => result.current.reloadFile());
    const failed = { error: DRIVE_ERROR, errorKind: 'generic', rawMarkdown: '# A\n' };
    expect(result.current.getTabSnapshot(A)).toMatchObject(failed);
  });

  // #357: the watcher said the file changed but is too large to read.
  it('a file too large to read says so until a later read gets it', async () => {
    const { disk } = stubDisk('');
    const { result } = await openBoth();
    const word = { seq: ++testSeq, boot: 'b', asked: result.current.fileSync.mark() };
    act(() => {
      result.current.noteTooLarge({ path: A, ...word });
      result.current.noteTooLarge({ path: '/no/such/tab.md', ...word });
    });
    const failed = result.current.getTabSnapshot(A)!;
    expect(failed).toMatchObject({ error: TOO_LARGE, errorKind: 'too-large' });
    expect(failed.rawMarkdown).toBe('# A\n');
    expect(result.current.getTabSnapshot('/no/such/tab.md')).toBeUndefined();
    const file = disk.get(A)!;
    act(() => {
      result.current.observeDisk(
        A,
        { ...file, ...stamp(file.content) },
        result.current.fileSync.mark(),
        performance.now() + 1,
      );
    });
    expect(result.current.getTabSnapshot(A)!.error).toBeNull();
  });

  // The page was hidden when the file grew, so no watcher frame said so.
  it('a background read of a file grown too large says so, unless a newer version came in', async () => {
    const { disk, tooLarge, holdGet, releaseGet } = stubDisk('');
    const { result } = await openBoth();
    tooLarge.add(A);
    await act(async () => {
      expect(await result.current.readVersion(A, () => {})).toBeNull();
    });
    expect(result.current.getTabSnapshot(A)).toMatchObject({
      error: TOO_LARGE,
      rawMarkdown: '# A\n',
    });

    // Small again: a read gets it while an older one, still on its way, says 413.
    const file = disk.get(A)!;
    holdGet(A);
    await act(async () => {
      const old = result.current.readVersion(A, () => {});
      await new Promise((resolve) => setTimeout(resolve, 5));
      result.current.observeDisk(
        A,
        { ...file, ...stamp(file.content) },
        result.current.fileSync.mark(),
        performance.now(),
      );
      await new Promise((resolve) => setTimeout(resolve, 5));
      releaseGet();
      await old;
    });
    expect(result.current.getTabSnapshot(A)!.error).toBeNull();

    // The same with the watcher's word for it, which carries no read's start.
    await act(async () => {
      const old = result.current.readVersion(A, () => {});
      agentWrites(result, disk, '# A, small again\n');
      await old;
    });
    expect(result.current.getTabSnapshot(A)!.error).toBeNull();
  });

  it.each(['the same server', 'a server since replaced'])(
    'a late word from %s that a file is too large gives way to the text taken in since',
    async (from) => {
      const { disk } = stubDisk('');
      const { result } = await openBoth();
      const { fileSync, observeDisk, noteTooLarge } = result.current;
      const late = { path: A, seq: ++testSeq, boot: 'b', asked: fileSync.mark() };
      const file = disk.get(A)!;
      const boot = from === 'the same server' ? 'b' : 'b2';
      act(() => {
        observeDisk(A, { ...file, ...stamp(file.content), boot }, fileSync.mark());
        noteTooLarge(late);
      });
      expect(result.current.getTabSnapshot(A)!.error).toBeNull();
      const word = { path: A, seq: ++testSeq, boot, asked: fileSync.mark() };
      act(() => noteTooLarge(word));
      expect(result.current.getTabSnapshot(A)!.error).toBe(TOO_LARGE);
    },
  );

  it('Reload and Retry say a file is too large too, and clear it once it fits', async () => {
    const { tooLarge } = stubDisk('');
    const { result } = await openBoth();
    const tab = () => result.current.getTabSnapshot(A)!;
    tooLarge.add(A);
    await act(() => result.current.takeDisk(A));
    expect(tab()).toMatchObject({ error: TOO_LARGE, errorKind: 'too-large', rawMarkdown: '# A\n' });

    act(() =>
      result.current.updateTab(A, { error: 'Failed to reload file', errorKind: 'generic' }),
    );
    await act(() => result.current.retryReload());
    expect(tab()).toMatchObject({ error: TOO_LARGE, errorKind: 'too-large' });

    tooLarge.delete(A);
    await act(() => result.current.retryReload());
    expect(tab()).toMatchObject({ error: null, errorKind: null });
  });

  it('a read that says a file is too large leaves a newer failure up', async () => {
    const { tooLarge, holdGet, releaseGet } = stubDisk('');
    const { result } = await openBoth();
    tooLarge.add(A);
    holdGet(A);
    await act(async () => {
      const old = result.current.readVersion(A, () => {});
      result.current.updateTab(A, {
        error: 'Access denied',
        errorKind: 'access-denied',
        errorAt: performance.now() + 1,
      });
      releaseGet();
      await old;
    });
    expect(result.current.getTabSnapshot(A)!.error).toBe('Access denied');
  });

  it('an older read bringing changed text takes it in but leaves a newer failure up', async () => {
    const { disk } = stubDisk('');
    const { result } = await openBoth();
    const failedAt = performance.now();
    act(() =>
      result.current.updateTab(A, {
        error: 'Failed to reload file',
        errorKind: 'generic',
        errorAt: failedAt,
      }),
    );
    disk.set(A, { content: '# A by the agent\n', mtime: 1100 });
    const file = disk.get(A)!;
    act(() => {
      result.current.observeDisk(
        A,
        { ...file, ...stamp(file.content) },
        result.current.fileSync.mark(),
        failedAt - 1,
      );
    });
    const tab = result.current.getTabSnapshot(A)!;
    expect(tab.rawMarkdown).toBe('# A by the agent\n');
    expect(tab.error).toBe('Failed to reload file');
  });

  it('Retry keeps the text of a loaded tab FileSync does not track', async () => {
    const { disk } = stubDisk('');
    const { result } = await openBoth();
    act(() => {
      result.current.fileSync.close(A, { discard: true });
      result.current.updateTab(A, {
        rawMarkdown: '# A\nmine\n',
        error: 'Failed to reload file',
        errorKind: 'generic',
        errorAt: performance.now(),
      });
    });
    disk.set(A, { content: '# A by the agent\n', mtime: 1100 });

    await act(() => result.current.retryReload());

    const tab = result.current.getTabSnapshot(A)!;
    expect(tab.rawMarkdown).toBe('# A\nmine\n');
    expect(tab.error).toBeNull();
  });

  it('taking the file on disk clears a reload failure raised before its read', async () => {
    const { disk } = stubDisk('');
    const { result } = await openBoth();
    act(() =>
      result.current.updateTab(A, {
        error: 'Failed to reload file',
        errorKind: 'generic',
        errorAt: performance.now(),
      }),
    );
    disk.set(A, { content: '# A by the agent\n', mtime: 1100 });

    await act(() => result.current.takeDisk(A));

    const tab = result.current.getTabSnapshot(A)!;
    expect(tab.rawMarkdown).toBe('# A by the agent\n');
    expect(tab.error).toBeNull();
    expect(tab.errorKind).toBeNull();
    expect(tab.errorAt).toBeUndefined();
  });

  it('a save landing leaves a failed reload up: it says nothing about reads', async () => {
    stubDisk('');
    const { result } = await openBoth();
    act(() =>
      result.current.updateTab(A, {
        error: 'Failed to reload file',
        errorKind: 'generic',
        errorAt: performance.now(),
      }),
    );
    await act(async () => {
      result.current.saveFileAt(A, '# A\nmine\n');
      await result.current.flushSaves(A);
    });

    const tab = result.current.getTabSnapshot(A)!;
    expect(tab.lastSaved).not.toBeNull();
    expect(tab.error).toBe('Failed to reload file');
    expect(tab.errorKind).toBe('generic');
  });

  it('an older Reload failing after a newer one got the file leaves no error', async () => {
    stubDisk('');
    const { result } = await openBoth();
    const stubbed = globalThis.fetch;
    let failFirst: () => void = () => {};
    const firstHeld = new Promise<void>((resolve) => {
      failFirst = resolve;
    });
    let held = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (!init?.method && !held && String(url).includes('/api/file')) {
          held = true;
          await firstHeld;
          throw new TypeError('network down');
        }
        return stubbed(url, init);
      }),
    );
    let first: Promise<void> = Promise.resolve();
    act(() => {
      first = result.current.reloadFile();
    });
    await act(() => result.current.reloadFile());
    await act(async () => {
      failFirst();
      await first;
    });

    const tab = result.current.getTabSnapshot(A)!;
    expect(tab.error).toBeNull();
    expect(tab.errorKind).toBeNull();
  });

  it('a Retry answering after a newer failure leaves that failure up', async () => {
    const { holdGet, releaseGet } = stubDisk('');
    const { result } = await openBoth();
    act(() =>
      result.current.updateTab(A, { error: 'Failed to reload file', errorKind: 'generic' }),
    );
    holdGet(A);
    let retry: Promise<void> = Promise.resolve();
    act(() => {
      retry = result.current.retryReload();
    });
    // A newer reload fails while the Retry's read is out.
    act(() =>
      result.current.updateTab(A, {
        error: 'Failed to reload file',
        errorKind: 'generic',
        errorAt: performance.now(),
      }),
    );
    await act(async () => {
      releaseGet();
      await retry;
    });
    expect(result.current.getTabSnapshot(A)!.error).toBe('Failed to reload file');
  });

  it('a Reload refused with 403 asks for the folder, keeps the text, and Allow reloads the tab', async () => {
    const { disk, refused } = stubDisk('');
    const { result } = await openBoth();
    refused.add(A);

    await act(() => result.current.reloadFile());

    let tab = result.current.getTabSnapshot(A)!;
    expect(tab.errorKind).toBe('access-denied');
    expect(tab.error).toMatch(/^Access denied/);
    expect(tab.rawMarkdown).toBe('# A\n');
    expect(tab.isLoading).toBe(false);

    // The folder is allowed again and the file changed meanwhile: Allow
    // retries the tab and takes in the file.
    refused.delete(A);
    disk.set(A, { content: '# A by the agent\n', mtime: 1100 });
    await act(() => result.current.retryAccessDenied());

    tab = result.current.getTabSnapshot(A)!;
    expect(tab.error).toBeNull();
    expect(tab.errorKind).toBeNull();
    expect(tab.isLoading).toBe(false);
    expect(tab.rawMarkdown).toBe('# A by the agent\n');
  });

  it('Allow keeps unsaved edits, the newer file held beside them, and the notice until the read answers', async () => {
    const { disk, refused, failPuts, holdGet, releaseGet } = stubDisk('');
    const onSaveError = vi.fn();
    const { result } = await openBoth(onSaveError);
    failPuts(true);
    act(() => {
      result.current.updateTab(A, { rawMarkdown: '# A\nmine\n', dirty: true });
      result.current.saveFileAt(A, '# A\nmine\n');
    });
    await waitFor(() => expect(onSaveError).toHaveBeenCalled());
    act(() =>
      result.current.updateTab(A, {
        error: 'Access denied',
        errorKind: 'access-denied',
        errorAt: performance.now(),
      }),
    );
    refused.delete(A);
    disk.set(A, { content: '# A by the agent\n', mtime: 1100 });
    holdGet(A);

    let allowed!: Promise<void>;
    act(() => {
      allowed = result.current.retryAccessDenied();
    });
    const waiting = result.current.getTabSnapshot(A)!;
    expect(waiting.errorKind).toBe('access-denied');
    expect(waiting.isLoading).toBe(false);
    await act(async () => {
      releaseGet();
      await allowed;
    });

    const tab = result.current.getTabSnapshot(A)!;
    expect(tab.rawMarkdown).toBe('# A\nmine\n');
    expect(tab.errorKind).toBeNull();
    expect(result.current.fileSync.heldOf(A)).toMatchObject({ content: '# A by the agent\n' });
  });

  // A folder removed in Settings (#412).
  it('recheckAccess marks only the open files whose folder is refused now, and keeps their text', async () => {
    const { disk, refused } = stubDisk('');
    const { result } = await openBoth();
    refused.add(A);
    disk.set(B, { content: '# B by the agent\n', mtime: 2100 });

    await act(() => result.current.recheckAccess());

    const lost = result.current.getTabSnapshot(A)!;
    expect(lost.errorKind).toBe('access-denied');
    expect(lost.rawMarkdown).toBe('# A\n');
    expect(lost.isLoading).toBe(false);
    const other = result.current.getTabSnapshot(B)!;
    expect(other.error).toBeNull();
    expect(other.rawMarkdown).toBe('# B by the agent\n');
  });

  it('noteRefused marks one file without reading it, until it is allowed again', async () => {
    const { disk } = stubDisk('');
    const { result } = await openBoth();
    const asked = vi.mocked(fetch).mock.calls.length;
    act(() => result.current.noteRefused(B));
    expect(result.current.getTabSnapshot(A)!.errorKind).toBeNull();
    const lost = result.current.getTabSnapshot(B)!;
    expect(lost).toMatchObject({ errorKind: 'access-denied', rawMarkdown: '# B\n' });
    expect(vi.mocked(fetch).mock.calls).toHaveLength(asked);

    disk.set(B, { content: '# B by the agent\n', mtime: 2100 });
    await act(() => result.current.retryAccessDenied(B));
    expect(result.current.getTabSnapshot(B)!).toMatchObject({
      errorKind: null,
      rawMarkdown: '# B by the agent\n',
    });
  });

  it('noteRefused holds against a read that began before it', async () => {
    const { disk } = stubDisk('');
    const { result } = await openBoth();
    act(() => result.current.noteRefused(B));
    disk.set(B, { content: '# B by the agent\n', mtime: 2100 });
    // Allowed again, and removed again while the tab reads the file.
    await act(async () => {
      const read = result.current.retryAccessDenied(B);
      result.current.noteRefused(B);
      await read;
    });
    expect(result.current.getTabSnapshot(B)!.errorKind).toBe('access-denied');
  });

  it('recheckAccess says nothing about a file it could not read for another reason', async () => {
    const { disk } = stubDisk('');
    const { result } = await openBoth();
    disk.delete(A);
    await act(() => result.current.recheckAccess());
    expect(result.current.getTabSnapshot(A)!.errorKind).toBeNull();
  });

  it('Allow sends an edit that could not be saved meanwhile again', async () => {
    const { disk, refused, failPuts, puts } = stubDisk('');
    const onSaveError = vi.fn();
    const { result } = await openBoth(onSaveError);
    refused.add(A);
    await act(() => result.current.recheckAccess());
    failPuts(true);
    act(() => {
      result.current.updateTab(A, { rawMarkdown: '# A\nmine\n', dirty: true });
      result.current.saveFileAt(A, '# A\nmine\n');
    });
    await waitFor(() => expect(result.current.getSaveFailure(A)).not.toBeNull());

    failPuts(false);
    // Still refused: nothing is sent.
    const before = puts.length;
    await act(() => result.current.retryAccessDenied());
    expect(puts).toHaveLength(before);

    refused.delete(A);
    await act(() => result.current.retryAccessDenied());
    await waitFor(() => expect(disk.get(A)!.content).toBe('# A\nmine\n'));
    expect(result.current.getSaveFailure(A)).toBeNull();
    expect(result.current.getTabSnapshot(A)!.errorKind).toBeNull();
  });

  it('Allow never replaces the text of a loaded tab FileSync does not track, or one under another path', async () => {
    const { disk, aliases } = stubDisk('');
    const { result } = await openBoth();
    act(() => {
      result.current.fileSync.close(A, { discard: true });
      result.current.updateTab(A, {
        rawMarkdown: '# A\nmine\n',
        error: 'Access denied',
        errorKind: 'access-denied',
        errorAt: performance.now(),
      });
    });
    disk.set('/real/a.md', { content: '# A by the agent\n', mtime: 1100 });
    aliases.set(A, '/real/a.md');

    await act(() => result.current.retryAccessDenied());

    const tab = result.current.getTabSnapshot(A)!;
    expect(tab.rawMarkdown).toBe('# A\nmine\n');
    expect(tab.errorKind).toBeNull();
    expect(result.current.getTabSnapshot('/real/a.md')).toBeUndefined();
  });

  it('a read that fails another way after Allow says the reload failed, with Retry', async () => {
    const { disk } = stubDisk('');
    const { result } = await openBoth();
    act(() =>
      result.current.updateTab(A, {
        error: 'Access denied',
        errorKind: 'access-denied',
        errorAt: performance.now(),
      }),
    );
    disk.delete(A);

    await act(() => result.current.retryAccessDenied());

    const tab = result.current.getTabSnapshot(A)!;
    expect(tab.error).toBe('Failed to reload file');
    expect(tab.errorKind).toBe('generic');
    expect(tab.rawMarkdown).toBe('# A\n');
  });

  it('a Retry refused with 403 turns the failed reload into the ask for the folder', async () => {
    const { refused } = stubDisk('');
    const { result } = await openBoth();
    act(() =>
      result.current.updateTab(A, {
        error: 'Failed to reload file',
        errorKind: 'generic',
        errorAt: performance.now(),
      }),
    );
    refused.add(A);

    await act(() => result.current.retryReload());

    const tab = result.current.getTabSnapshot(A)!;
    expect(tab.errorKind).toBe('access-denied');
    expect(tab.error).toMatch(/^Access denied/);
    expect(tab.rawMarkdown).toBe('# A\n');
  });

  it('a read that gets the file after a refused reload clears the ask for the folder', async () => {
    const { disk, refused } = stubDisk('');
    const { result } = await openBoth();
    refused.add(A);
    await act(() => result.current.reloadFile());
    expect(result.current.getTabSnapshot(A)!.errorKind).toBe('access-denied');

    // Access came back by another route, and an agent wrote the file: App's
    // own read (after a watcher frame, or on coming back to the window) gets it.
    refused.delete(A);
    disk.set(A, { content: '# A by the agent\n', mtime: 1100 });
    const startedAt = performance.now();
    const version = await result.current.readVersion(A, () => {});
    act(() => {
      result.current.observeDisk(A, version!, result.current.fileSync.mark(), startedAt);
    });

    const tab = result.current.getTabSnapshot(A)!;
    expect(tab.rawMarkdown).toBe('# A by the agent\n');
    expect(tab.error).toBeNull();
    expect(tab.errorKind).toBeNull();
  });

  it('taking the file on disk clears a refused reload raised before its read', async () => {
    const { refused } = stubDisk('');
    const { result } = await openBoth();
    refused.add(A);
    await act(() => result.current.reloadFile());
    expect(result.current.getTabSnapshot(A)!.errorKind).toBe('access-denied');

    refused.delete(A);
    await act(() => result.current.takeDisk(A));

    const tab = result.current.getTabSnapshot(A)!;
    expect(tab.error).toBeNull();
    expect(tab.errorKind).toBeNull();
  });

  it('a Reload of a file gone from disk (404) still reports a failed reload', async () => {
    const { disk } = stubDisk('');
    const { result } = await openBoth();
    disk.delete(A);

    await act(() => result.current.reloadFile());

    const tab = result.current.getTabSnapshot(A)!;
    expect(tab.errorKind).toBe('generic');
    expect(tab.error).toBe('Failed to reload file');
    expect(tab.rawMarkdown).toBe('# A\n');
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

describe('useTabs: files on a drive that does not answer', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** A server whose /asleep never answers. How many reads are out, now and at most. */
  function halfAsleep() {
    const kept = { out: 0, most: 0 };
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        const path = new URL(url, 'http://localhost').searchParams.get('path')!;
        kept.out += 1;
        kept.most = Math.max(kept.most, kept.out);
        if (!path.startsWith('/asleep/')) {
          return new Promise((resolve) => setTimeout(resolve, 1)).then(() => {
            kept.out -= 1;
            return {
              ok: true,
              status: 200,
              text: async () =>
                JSON.stringify({ path, content: `# ${path}\n`, mtime: 1, ...stamp(path) }),
            } as unknown as Response;
          });
        }
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () => {
            kept.out -= 1;
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      }),
    );
    return kept;
  }

  it('leaves room for the file on screen, and for other requests', async () => {
    const kept = halfAsleep();
    const { result } = renderHook(() => useTabs());
    await act(async () => {
      for (let i = 0; i < 8; i++) void result.current.openTabInBackground(`/asleep/${i}.md`);
    });
    expect(kept.out).toBe(3);

    await act(async () => {
      await result.current.openTab('/notes/plan.md');
    });
    expect(result.current.rawMarkdown).toBe('# /notes/plan.md\n');
    expect(kept.out).toBe(3);

    // Reading a tab again takes a turn too.
    await act(async () => {
      await result.current.reloadFile();
    });
    const urls = vi.mocked(fetch).mock.calls.map(([url]) => String(url));
    expect(urls.filter((url) => url.includes('plan.md'))).toHaveLength(2);
    expect(kept).toEqual({ out: 3, most: 3 });
  });

  it('reads a waiting tab at once when it is shown', async () => {
    halfAsleep();
    const { result } = renderHook(() => useTabs());
    await act(async () => {
      for (let i = 0; i < 4; i++) void result.current.openTabInBackground(`/asleep/${i}.md`);
      void result.current.openTabInBackground('/notes/plan.md');
    });
    await act(async () => {
      result.current.switchTab('/notes/plan.md');
    });
    await waitFor(() => expect(result.current.rawMarkdown).toBe('# /notes/plan.md\n'));
  });

  it('gives a closed tab’s place to the next', async () => {
    const kept = halfAsleep();
    const { result } = renderHook(() => useTabs());
    await act(async () => {
      for (let i = 0; i < 4; i++) void result.current.openTabInBackground(`/asleep/${i}.md`);
    });
    for (const left of [3, 2, 1, 0]) {
      expect(kept.out).toBe(Math.min(left + 1, 3));
      await act(async () => {
        result.current.closeTab(`/asleep/${left}.md`);
      });
      expect(kept.out).toBe(left);
    }
  });
});

// A rename moves a tab to its new path in place: the same slot, the same
// editor (instanceId), the same text and sync record, so a later save goes to
// the new path against the version it was built on.
describe('useTabs: renaming and forgetting a file', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /**
   * GETs answer `# <path>` with an order stamp, except `slowPath`, which waits
   * for `releaseSlow`. PUTs are recorded and land.
   */
  function stubFiles(slowPath?: string) {
    const puts: Array<{ path: string; content: string; expectedRev?: string }> = [];
    const gets: string[] = [];
    let releaseSlow: () => void = () => {};
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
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
            expectedRev?: string;
          };
          puts.push(body);
          return json(200, { success: true, path: body.path, mtime: 2, ...stamp(body.content) });
        }
        const path = decodeURIComponent(String(url).split('path=')[1] ?? '');
        gets.push(path);
        if (path === slowPath) await slowGate;
        const content = `# ${path}\n`;
        return json(200, { path, content, mtime: 1, ...stamp(content) });
      }),
    );
    return { puts, gets, releaseSlow: () => releaseSlow() };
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

  async function settle() {
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
  }

  it('gives every open its own instanceId and keeps it once the file loads', async () => {
    stubFiles();
    const { result } = await openAll(['/a.md', '/b.md']);
    const [a, b] = result.current.tabs;
    expect(typeof a.instanceId).toBe('number');
    expect(a.instanceId).not.toBe(b.instanceId);
    act(() => result.current.closeTab('/a.md'));
    await act(() => result.current.openTab('/a.md'));
    expect(result.current.tabs[1].instanceId).not.toBe(a.instanceId);
  });

  it('re-keys the active tab in place, keeping its text, edit mode and editor', async () => {
    const { puts } = stubFiles();
    const { result } = await openAll(['/a.md', '/b.md', '/c.md']);
    act(() => result.current.switchTab('/b.md'));
    act(() => result.current.updateTab('/b.md', { editMode: true }));
    const before = result.current.tabs[1];

    act(() => result.current.renameTab('/b.md', '/z.md'));

    expect(order(result)).toEqual(['/a.md', '/z.md', '/c.md']);
    expect(result.current.activeFilePath).toBe('/z.md');
    expect(result.current.rawMarkdown).toBe('# /b.md\n');
    expect(result.current.activeTab?.editMode).toBe(true);
    expect(result.current.activeTab?.instanceId).toBe(before.instanceId);
    expect(result.current.isTabDirty('/z.md')).toBe(false);
    expect(result.current.fileSync.has('/b.md')).toBe(false);
    expect(result.current.fileSync.has('/z.md')).toBe(true);

    await act(async () => {
      result.current.saveFileAt('/z.md', '# edited\n');
      await settle();
    });
    expect(puts).toEqual([{ path: '/z.md', content: '# edited\n', expectedRev: 'r:# /b.md\n' }]);
  });

  it('re-keys a tab whose name changes only in case', async () => {
    stubFiles();
    const { result } = await openAll(['/dir/Spec.md', '/dir/other.md']);
    act(() => result.current.renameTab('/dir/Spec.md', '/dir/spec.md'));
    expect(order(result)).toEqual(['/dir/spec.md', '/dir/other.md']);
    expect(result.current.getTabSnapshot('/dir/spec.md')?.rawMarkdown).toBe('# /dir/Spec.md\n');
    expect(result.current.fileSync.has('/dir/spec.md')).toBe(true);
    expect(result.current.fileSync.has('/dir/Spec.md')).toBe(false);
  });

  it('does nothing when the paths are the same', async () => {
    stubFiles();
    const { result } = await openAll(['/a.md', '/b.md']);
    const tabs = result.current.tabs;
    act(() => result.current.renameTab('/a.md', '/a.md'));
    expect(result.current.tabs).toBe(tabs);
  });

  it('refuses to land on an open tab with unsaved edits, and changes nothing', async () => {
    stubFiles();
    const { result } = await openAll(['/a.md', '/b.md']);
    act(() => result.current.saveFileAt('/b.md', 'typed', { delay: 300 }));
    expect(result.current.isTabDirty('/b.md')).toBe(true);
    expect(() => result.current.renameTab('/a.md', '/b.md')).toThrow(DestinationTabDirtyError);
    expect(order(result)).toEqual(['/a.md', '/b.md']);
    expect(result.current.fileSync.has('/a.md')).toBe(true);
    expect(result.current.fileSync.textOf('/b.md')).toBe('typed');
    // Its debounce must not reach a later test's server.
    act(() => result.current.closeTab('/b.md', { discard: true }));
  });

  it('closes a clean tab already open on the new path first, without a closed-tab entry', async () => {
    stubFiles();
    const { result } = await openAll(['/a.md', '/b.md', '/c.md']);
    act(() => result.current.renameTab('/a.md', '/b.md'));
    expect(order(result)).toEqual(['/b.md', '/c.md']);
    expect(result.current.getTabSnapshot('/b.md')?.rawMarkdown).toBe('# /a.md\n');
    expect(result.current.fileSync.textOf('/b.md')).toBe('# /a.md\n');
    expect(result.current.canReopenClosedTab).toBe(false);
  });

  it('refuses while a write to the old path is out', async () => {
    let releasePut: () => void = () => {};
    const gate = new Promise<void>((resolve) => (releasePut = resolve));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === 'PUT') {
          await gate;
          const body = JSON.parse(String(init.body)) as { path: string; content: string };
          return new Response(
            JSON.stringify({ success: true, path: body.path, mtime: 2, ...stamp(body.content) }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        const path = decodeURIComponent(String(url).split('path=')[1] ?? '');
        return new Response(JSON.stringify({ path, content: 'x', mtime: 1, ...stamp('x') }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );
    const { result } = await openAll(['/a.md']);
    await act(async () => {
      result.current.saveFileAt('/a.md', 'typed');
      await settle();
    });
    let thrown: unknown;
    try {
      result.current.renameTab('/a.md', '/b.md');
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown).not.toBeInstanceOf(DestinationTabDirtyError);
    expect(order(result)).toEqual(['/a.md']);
    await act(async () => {
      releasePut();
      await settle();
    });
  });

  it('refuses while a reload of the old path is reading, with an error that is not the dirty-destination one', async () => {
    stubFiles();
    const { result } = await openAll(['/a.md']);
    let releaseRead: () => void = () => {};
    const read = new Promise<null>((resolve) => (releaseRead = () => resolve(null)));
    let taking!: Promise<unknown>;
    act(() => {
      taking = result.current.fileSync.takeDisk('/a.md', () => read);
    });
    let thrown: unknown;
    try {
      result.current.renameTab('/a.md', '/b.md');
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown).not.toBeInstanceOf(DestinationTabDirtyError);
    expect(order(result)).toEqual(['/a.md']);
    expect(result.current.fileSync.has('/a.md')).toBe(true);
    // Once the read is back the path is idle, and the rename goes through.
    let idle = false;
    void result.current.fileSync.whenIdle('/a.md').then(() => (idle = true));
    await act(async () => {
      releaseRead();
      await taking;
      await settle();
    });
    expect(idle).toBe(true);
    act(() => result.current.renameTab('/a.md', '/b.md'));
    expect(order(result)).toEqual(['/b.md']);
  });

  it('rewrites closed-tab entries for the old path', async () => {
    stubFiles();
    const { result } = await openAll(['/a.md', '/b.md', '/c.md']);
    act(() => result.current.closeTab('/b.md'));
    act(() => result.current.renameTab('/b.md', '/y.md'));
    await act(async () => {
      result.current.reopenClosedTab();
    });
    await waitFor(() => expect(result.current.tabs.every((t) => !t.isLoading)).toBe(true));
    expect(order(result)).toEqual(['/a.md', '/y.md', '/c.md']);
  });

  it('closes a tab still loading and opens it again at the new path, in the same slot', async () => {
    const { releaseSlow, gets } = stubFiles('/slow.md');
    const { result } = await openAll(['/a.md', '/c.md']);
    act(() => result.current.switchTab('/a.md'));
    act(() => {
      void result.current.openTabInBackground('/slow.md');
    });
    act(() => result.current.moveTab('/slow.md', 1));
    expect(order(result)).toEqual(['/a.md', '/slow.md', '/c.md']);

    act(() => result.current.renameTab('/slow.md', '/fast.md'));
    await waitFor(() => expect(result.current.tabs.every((t) => !t.isLoading)).toBe(true));
    expect(order(result)).toEqual(['/a.md', '/fast.md', '/c.md']);
    expect(result.current.activeFilePath).toBe('/a.md');
    expect(result.current.getTabSnapshot('/fast.md')?.rawMarkdown).toBe('# /fast.md\n');
    expect(gets).toContain('/fast.md');

    // The old read answering late changes nothing.
    await act(async () => {
      releaseSlow();
      await settle();
    });
    expect(order(result)).toEqual(['/a.md', '/fast.md', '/c.md']);
    expect(result.current.canReopenClosedTab).toBe(false);
  });

  it('a forgetting close leaves nothing to reopen and drops an earlier entry for the path', async () => {
    stubFiles();
    const { result } = await openAll(['/a.md', '/b.md', '/c.md']);
    act(() => result.current.closeTab('/c.md'));
    act(() => result.current.closeTab('/c.md', { forget: true }));
    act(() => result.current.closeTab('/a.md', { forget: true }));
    expect(order(result)).toEqual(['/b.md']);
    expect(result.current.activeFilePath).toBe('/b.md');
    expect(result.current.canReopenClosedTab).toBe(false);
  });

  it('a discarding close sends none of the unsent edits', async () => {
    const { puts } = stubFiles();
    const { result } = await openAll(['/a.md', '/b.md']);
    act(() => result.current.saveFileAt('/a.md', 'typed', { delay: 300 }));
    act(() => result.current.closeTab('/a.md', { discard: true }));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 400));
    });
    expect(puts).toEqual([]);
    expect(result.current.fileSync.has('/a.md')).toBe(false);
  });

  it('moves a hold on a file with no tab, so a new file at the old path still saves', async () => {
    const { puts } = stubFiles();
    const { result } = renderHook(() => useTabs());
    act(() => {
      result.current.holdFile('/a.md');
      result.current.renameTab('/a.md', '/b.md');
      result.current.releaseFile('/b.md');
    });
    await act(() => result.current.openTab('/a.md'));
    await act(() => result.current.openTab('/b.md'));
    await act(async () => {
      result.current.saveFileAt('/a.md', 'new file');
      result.current.saveFileAt('/b.md', 'renamed file');
      await settle();
    });
    expect(puts.map((p) => [p.path, p.content])).toEqual([
      ['/a.md', 'new file'],
      ['/b.md', 'renamed file'],
    ]);
  });

  it('closes the record of a clean tab on the new path when the renamed tab never loaded', async () => {
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const path = decodeURIComponent(String(url).split('path=')[1] ?? '');
        if (path === '/broken.md') return json(404, { error: 'File not found' });
        const content = `# ${path}\n`;
        return json(200, { path, content, mtime: 1, ...stamp(content) });
      }),
    );
    const { result } = await openAll(['/broken.md', '/b.md']);
    expect(result.current.getTabSnapshot('/broken.md')?.error).toMatch(/not found/);
    expect(result.current.fileSync.has('/b.md')).toBe(true);

    act(() => result.current.renameTab('/broken.md', '/b.md'));
    expect(order(result)).toEqual(['/b.md']);
    // The tab now under /b.md is the one that never loaded: the old tab's
    // record must not be left behind as if it were its own.
    expect(result.current.fileSync.has('/b.md')).toBe(false);
    expect(result.current.canReopenClosedTab).toBe(false);
  });

  it("holds and releases a file's writes by its tab", async () => {
    const { puts } = stubFiles();
    const { result } = await openAll(['/a.md']);
    await act(async () => {
      result.current.holdFile('/a.md');
      result.current.saveFileAt('/a.md', 'typed');
      await settle();
    });
    expect(puts).toEqual([]);
    expect(result.current.isTabDirty('/a.md')).toBe(true);
    await act(async () => {
      result.current.releaseFile('/a.md');
      await settle();
    });
    expect(puts.map((p) => [p.path, p.content])).toEqual([['/a.md', 'typed']]);
  });
});
