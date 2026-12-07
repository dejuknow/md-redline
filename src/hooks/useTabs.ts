import { useState, useCallback, useMemo, useRef } from 'react';
import { getApiErrorMessage, readJsonResponse, type ApiErrorPayload } from '../lib/http';

export interface TabState {
  filePath: string;
  rawMarkdown: string;
  isLoading: boolean;
  error: string | null;
  errorKind: 'access-denied' | 'generic' | null;
  lastSaved: Date | null;
  /** Server-reported mtime (ms since epoch) for conflict detection */
  mtime?: number;
  /** True when local content has not yet been successfully saved to disk */
  dirty?: boolean;
  /**
   * The document is open in the live editor. Transient, like the diff
   * overlay: never persisted, and a fresh tab starts in reading mode.
   */
  editMode?: boolean;
}

export type SaveState = 'saving' | 'saved' | 'failed';

/**
 * Whether a tab's latest edit is on disk. A handoff gates on this, since the
 * agent reads the file, not the tab: a comment still saving, or one whose
 * write failed (a conflict, a server error), would be missing from what the
 * agent sees. A load error is not a failed save; nothing local is unwritten.
 */
export function saveStateOf(tab: TabState | undefined, pendingSaves: number): SaveState {
  if (pendingSaves > 0) return 'saving';
  if (tab?.dirty && tab.error) return 'failed';
  return 'saved';
}

/** How many closed tabs Reopen Closed Tab remembers. */
export const MAX_CLOSED_TABS = 20;

/** A closed tab Reopen Closed Tab can bring back, at the index it had. */
export interface ClosedTab {
  path: string;
  index: number;
}

/**
 * Puts tabs just closed at the front of the closed list, newest first. A path
 * already in the list keeps only its newest entry, and the list keeps the
 * MAX_CLOSED_TABS most recent.
 */
export function recordClosedTabs(prev: ClosedTab[], closedNewestFirst: ClosedTab[]): ClosedTab[] {
  if (closedNewestFirst.length === 0) return prev;
  const closedPaths = new Set(closedNewestFirst.map((t) => t.path));
  return [...closedNewestFirst, ...prev.filter((t) => !closedPaths.has(t.path))].slice(
    0,
    MAX_CLOSED_TABS,
  );
}

/**
 * The closed-list entries for a batch close, given the removed tabs' paths and
 * original indices in strip order. The leftmost counts as newest, so repeated
 * reopens bring them back in ascending index order and each one lands back in
 * its old slot.
 */
function batchClosedTabs(order: string[], removed: (path: string) => boolean): ClosedTab[] {
  const out: ClosedTab[] = [];
  order.forEach((path, index) => {
    if (removed(path)) out.push({ path, index });
  });
  return out;
}

interface PendingTabUpdate {
  tabData: Map<string, TabState>;
  tabOrder: string[];
  activeFilePath: string | null;
}

function findTabKey(tabData: Map<string, TabState>, path: string): string | null {
  if (tabData.has(path)) return path;
  for (const [key, tab] of tabData) {
    if (tab.filePath === path) return key;
  }
  return null;
}

/**
 * The order with `path` moved to `toIndex`, clamped to the ends. The same
 * array when nothing would change (the path is not open, or is already
 * there), so a caller can skip the state update.
 */
export function moveTabInOrder(order: string[], path: string, toIndex: number): string[] {
  const from = order.indexOf(path);
  if (from === -1) return order;
  const to = Math.max(0, Math.min(Math.trunc(toIndex), order.length - 1));
  if (to === from) return order;
  const next = order.filter((p) => p !== path);
  next.splice(to, 0, path);
  return next;
}

export function isAccessDeniedError(err: unknown): boolean {
  return err instanceof Error && err.message.startsWith('Access denied');
}

export function findAccessDeniedTabs(tabData: Map<string, TabState>): string[] {
  const out: string[] = [];
  for (const [, tab] of tabData) {
    if (tab.errorKind === 'access-denied') out.push(tab.filePath);
  }
  return out;
}

interface LoadedTabUpdate {
  tabData: Map<string, TabState>;
  tabOrder: string[];
  activeFilePath: string | null;
  /** The path resolved to a tab already open and loaded, which kept its own
   *  content: the response's mtime is not that content's either. */
  keptExisting: boolean;
}

type FileResponse = {
  path: string;
  content: string;
  mtime?: number;
} & ApiErrorPayload;

type SaveFileResponse = {
  success: boolean;
  path: string;
  mtime?: number;
} & ApiErrorPayload;

type ConflictResponse = {
  error: string;
  code: 'CONFLICT';
  currentContent: string;
  mtime: number;
} & ApiErrorPayload;

export function applyPendingTabState(
  prevData: Map<string, TabState>,
  prevOrder: string[],
  prevActiveFilePath: string | null,
  path: string,
  activate: boolean,
  /** Where to insert the tab, clamped to the strip; appends when omitted. */
  index?: number,
): PendingTabUpdate {
  const nextData = new Map(prevData);
  nextData.set(path, {
    filePath: path,
    rawMarkdown: '',
    isLoading: true,
    error: null,
    errorKind: null,
    lastSaved: null,
  });
  const nextOrder = [...prevOrder];
  const at =
    index === undefined ? nextOrder.length : Math.max(0, Math.min(index, nextOrder.length));
  nextOrder.splice(at, 0, path);
  return {
    tabData: nextData,
    tabOrder: nextOrder,
    activeFilePath: activate ? path : prevActiveFilePath,
  };
}

export function applyLoadedTabState(
  prevData: Map<string, TabState>,
  prevOrder: string[],
  prevActiveFilePath: string | null,
  requestedPath: string,
  loadedPath: string,
  content: string,
  savedAt: Date,
): LoadedTabUpdate {
  const nextData = new Map(prevData);
  const loadedTabState: TabState = {
    filePath: loadedPath,
    rawMarkdown: content,
    isLoading: false,
    error: null,
    errorKind: null,
    lastSaved: savedAt,
  };

  if (requestedPath === loadedPath) {
    nextData.set(loadedPath, loadedTabState);
    return {
      tabData: nextData,
      tabOrder: prevOrder,
      activeFilePath: prevActiveFilePath,
      keptExisting: false,
    };
  }

  const nextOrder = prevOrder.filter((path) => path !== requestedPath);
  const existing = nextData.get(loadedPath);
  const hasLoadedPath = existing !== undefined;
  // A path that resolves to a tab already open and loaded (a symlink to it)
  // only drops its own provisional tab. The open tab's content may be newer
  // than this response, read while a save was on its way (the tab stays on
  // screen and editable while a background open loads); the watcher brings
  // any later change from disk.
  const keptExisting = hasLoadedPath && !existing.isLoading && existing.error === null;

  nextData.delete(requestedPath);
  if (!keptExisting) {
    nextData.set(loadedPath, hasLoadedPath ? { ...existing, ...loadedTabState } : loadedTabState);
  }

  if (!hasLoadedPath) {
    const requestedIndex = prevOrder.indexOf(requestedPath);
    nextOrder.splice(requestedIndex === -1 ? nextOrder.length : requestedIndex, 0, loadedPath);
  }

  return {
    tabData: nextData,
    tabOrder: nextOrder,
    activeFilePath: prevActiveFilePath === requestedPath ? loadedPath : prevActiveFilePath,
    keptExisting,
  };
}

export function useTabs(options?: {
  onSaveError?: (msg: string) => void;
  /**
   * Applied to content that arrives from disk on an explicit reload, before it
   * lands in the tab. Reload is a third way external content reaches a tab
   * (alongside the two watchers), so it has to run the same arriving-reply
   * bookkeeping. Returns the content to store.
   */
  onExternalContent?: (
    path: string,
    priorContent: string,
    content: string,
    mtime?: number,
  ) => string;
  /**
   * Fired when the server resolves the path we asked for into a different real
   * path, so state keyed by the requested path can move with the tab.
   */
  onPathResolved?: (requestedPath: string, loadedPath: string) => void;
  /**
   * Offered a save the server refused because the file changed on disk, with
   * the file's current text and mtime. Returning true takes it over: the tab
   * still records the failure (a hand-off refuses on it), but no error toast
   * is raised. Edit mode uses it to hold both versions for the reader.
   */
  onSaveConflict?: (path: string, disk: { content: string; mtime: number }) => boolean;
  /**
   * True while edits to the file are held back from disk (see App's
   * editConflicts). A queued write that reaches the front then is not sent;
   * the text stays in the tab.
   */
  isWriteHeld?: (path: string) => boolean;
  /**
   * True while typing in the file still waits out edit mode's save debounce.
   * A save that lands then leaves the tab dirty: that typing is not on disk.
   */
  hasPendingEdit?: (path: string) => boolean;
}) {
  const onSaveError = options?.onSaveError;
  const onSaveConflictRef = useRef(options?.onSaveConflict);
  onSaveConflictRef.current = options?.onSaveConflict;
  const isWriteHeldRef = useRef(options?.isWriteHeld);
  isWriteHeldRef.current = options?.isWriteHeld;
  const hasPendingEditRef = useRef(options?.hasPendingEdit);
  hasPendingEditRef.current = options?.hasPendingEdit;
  // Held in refs so a caller passing inline callbacks doesn't churn the
  // identity of every callback below them.
  const onExternalContentRef = useRef(options?.onExternalContent);
  onExternalContentRef.current = options?.onExternalContent;
  const onPathResolvedRef = useRef(options?.onPathResolved);
  onPathResolvedRef.current = options?.onPathResolved;
  const [tabOrder, setTabOrder] = useState<string[]>([]);
  const [tabData, setTabData] = useState<Map<string, TabState>>(new Map());
  const [activeFilePath, setActiveFilePath] = useState<string | null>(null);
  // Recently closed tabs, newest first. In memory only: a reload forgets them.
  const [closedTabs, setClosedTabs] = useState<ClosedTab[]>([]);

  // Use refs to avoid closures depending on state (which changes every render)
  const tabDataRef = useRef(tabData);
  tabDataRef.current = tabData;
  const tabOrderRef = useRef(tabOrder);
  tabOrderRef.current = tabOrder;
  const activeFilePathRef = useRef(activeFilePath);
  activeFilePathRef.current = activeFilePath;
  const closedTabsRef = useRef(closedTabs);
  closedTabsRef.current = closedTabs;
  const loadRequestIdsRef = useRef(new Map<string, number>());
  const nextLoadRequestIdRef = useRef(1);
  const abortControllersRef = useRef(new Map<string, AbortController>());
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve());
  // Writes queued or in flight per path, for getSaveState. Counted rather
  // than flagged because the queue can hold several writes for one file.
  const pendingSavesRef = useRef(new Map<string, number>());
  // Mtime moves made by this tab's own writes, per path, kept only while a
  // write for that path is queued: from the mtime a write checked against to
  // the one it produced. A queued write follows these from the mtime its
  // content was read at, and nothing else, so a change on disk from anywhere
  // else leaves it on its old mtime and the server refuses it.
  const ownWritesRef = useRef(new Map<string, Map<number | undefined, number>>());
  // Per path: how many writes were ever queued, and how many failed. A read
  // compares them across its own wait and round trip (see readSettled).
  const saveSeqRef = useRef(new Map<string, number>());
  const saveFailuresRef = useRef(new Map<string, number>());
  // Per path: the newest write queued for it, so a read waits for the file's
  // own writes and not for every file's.
  const lastSaveRef = useRef(new Map<string, Promise<void>>());

  /**
   * Resolves once none of this tab's own writes to `path` are queued or in
   * flight, failed or not. Waiting on the queue does not join it, so other
   * files' saves never wait on the caller.
   */
  const waitForOwnWrites = useCallback(async (path: string) => {
    while (pendingSavesRef.current.get(path)) {
      await (lastSaveRef.current.get(path) ?? saveQueueRef.current);
    }
  }, []);

  /**
   * A first load's read of `path`, sent once the file's own writes have landed.
   * A closed tab's save is still in the queue, and a read that reached the
   * server before it wrote gave the reopened tab the old text with the old
   * mtime. The save's answer then moved that mtime forward (noteOwnWrite), so
   * the next comment saved over the first one without a conflict (#280).
   *
   * Writes are keyed by the path the server resolved, and a file can be opened
   * again under another spelling (a symlink, /tmp for /private/tmp). The read
   * says which file it was, so when writes to that one were out as it went,
   * it is made again once they land. Not when that file is already open and
   * loaded: the open then keeps that tab and drops this read (keptExisting).
   * The tab is new and still loading, so nothing queues another write for it
   * meanwhile.
   */
  const readForLoad = useCallback(
    async (path: string, signal: AbortSignal) => {
      const read = async () => {
        if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
        const res = await fetch(`/api/file?path=${encodeURIComponent(path)}`, { signal });
        return { res, data: await readJsonResponse<FileResponse>(res) };
      };
      // Only when a write is out, so an ordinary open sends its read at once.
      if (pendingSavesRef.current.get(path)) await waitForOwnWrites(path);
      // Taken as the read goes out: a write that settles before its answer is
      // parsed could still have landed after the server read the file.
      const pendingAtSend = new Set(pendingSavesRef.current.keys());
      const first = await read();
      const resolved = first.data?.path;
      if (!resolved || resolved === path || !pendingAtSend.has(resolved)) return first;
      const open = tabDataRef.current.get(resolved);
      if (open && !open.isLoading && open.error === null) return first;
      await waitForOwnWrites(resolved);
      return read();
    },
    [waitForOwnWrites],
  );

  const setTabDataState = useCallback(
    (updater: Map<string, TabState> | ((prev: Map<string, TabState>) => Map<string, TabState>)) => {
      const next = typeof updater === 'function' ? updater(tabDataRef.current) : updater;
      tabDataRef.current = next;
      setTabData(next);
    },
    [],
  );

  const setTabOrderState = useCallback((updater: string[] | ((prev: string[]) => string[])) => {
    const next = typeof updater === 'function' ? updater(tabOrderRef.current) : updater;
    tabOrderRef.current = next;
    setTabOrder(next);
  }, []);

  const setActiveFilePathState = useCallback(
    (updater: string | null | ((prev: string | null) => string | null)) => {
      const next = typeof updater === 'function' ? updater(activeFilePathRef.current) : updater;
      activeFilePathRef.current = next;
      setActiveFilePath(next);
    },
    [],
  );

  const setClosedTabsState = useCallback((next: ClosedTab[]) => {
    closedTabsRef.current = next;
    setClosedTabs(next);
  }, []);

  const rememberClosedTabs = useCallback(
    (closedNewestFirst: ClosedTab[]) => {
      setClosedTabsState(recordClosedTabs(closedTabsRef.current, closedNewestFirst));
    },
    [setClosedTabsState],
  );

  // A path opened again by any route is no longer closed. Without this, its
  // entry would make Reopen Closed Tab spend a press switching to a tab that
  // is already there, and keep offering a reopen with nothing behind it.
  const forgetClosedTab = useCallback(
    (path: string) => {
      const prev = closedTabsRef.current;
      if (prev.some((t) => t.path === path)) {
        setClosedTabsState(prev.filter((t) => t.path !== path));
      }
    },
    [setClosedTabsState],
  );

  const startLoadRequest = useCallback((path: string) => {
    const requestId = nextLoadRequestIdRef.current++;
    loadRequestIdsRef.current.set(path, requestId);
    return requestId;
  }, []);

  const isCurrentLoadRequest = useCallback((path: string, requestId: number) => {
    return loadRequestIdsRef.current.get(path) === requestId;
  }, []);

  const finishLoadRequest = useCallback((path: string, requestId: number) => {
    if (loadRequestIdsRef.current.get(path) === requestId) {
      loadRequestIdsRef.current.delete(path);
    }
  }, []);

  const cancelLoadRequest = useCallback((path: string) => {
    loadRequestIdsRef.current.delete(path);
    abortControllersRef.current.get(path)?.abort();
    abortControllersRef.current.delete(path);
  }, []);

  const updateTab = useCallback(
    (path: string, updates: Partial<TabState>) => {
      setTabDataState((prev) => {
        const next = new Map(prev);
        const tabKey = findTabKey(next, path);
        const existing = tabKey ? next.get(tabKey) : undefined;
        if (existing) {
          next.set(tabKey!, { ...existing, ...updates });
        }
        return next;
      });
    },
    [setTabDataState],
  );

  const applyLoadedResponse = useCallback(
    (requestedPath: string, loadedPath: string, content: string) => {
      if (requestedPath !== loadedPath) {
        onPathResolvedRef.current?.(requestedPath, loadedPath);
        forgetClosedTab(loadedPath);
      }
      const next = applyLoadedTabState(
        tabDataRef.current,
        tabOrderRef.current,
        activeFilePathRef.current,
        requestedPath,
        loadedPath,
        content,
        new Date(),
      );
      setTabDataState(next.tabData);
      setTabOrderState(next.tabOrder);
      setActiveFilePathState(next.activeFilePath);
      return next.keptExisting;
    },
    [forgetClosedTab, setActiveFilePathState, setTabDataState, setTabOrderState],
  );

  const openTabAt = useCallback(
    async (path: string, index?: number) => {
      forgetClosedTab(path);
      const existingPath = findTabKey(tabDataRef.current, path);
      // If already open, just switch to it
      if (existingPath) {
        setActiveFilePathState(existingPath);
        return;
      }

      const next = applyPendingTabState(
        tabDataRef.current,
        tabOrderRef.current,
        activeFilePathRef.current,
        path,
        true,
        index,
      );
      setTabDataState(next.tabData);
      setTabOrderState(next.tabOrder);
      setActiveFilePathState(next.activeFilePath);
      const requestId = startLoadRequest(path);
      abortControllersRef.current.get(path)?.abort();
      const controller = new AbortController();
      abortControllersRef.current.set(path, controller);

      // Fetch file content
      try {
        const { res, data } = await readForLoad(path, controller.signal);
        if (!res.ok || !data) {
          throw new Error(getApiErrorMessage(res, data, 'Failed to load file'));
        }
        if (!isCurrentLoadRequest(path, requestId)) return;
        const kept = applyLoadedResponse(path, data.path, data.content);
        if (!kept && data.mtime != null) updateTab(data.path, { mtime: data.mtime });
        finishLoadRequest(path, requestId);
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        if (!isCurrentLoadRequest(path, requestId)) return;
        const errorKind: TabState['errorKind'] = isAccessDeniedError(err)
          ? 'access-denied'
          : 'generic';
        setTabDataState((prev) => {
          const next = new Map(prev);
          const existing = next.get(path);
          if (existing) {
            next.set(path, {
              ...existing,
              isLoading: false,
              error: err instanceof Error ? err.message : 'Failed to load file',
              errorKind,
            });
          }
          return next;
        });
        finishLoadRequest(path, requestId);
      } finally {
        // Compare-and-delete: only clear the slot if it still holds OUR
        // controller. A racing openTab(samePath) may have already installed
        // a fresh controller — deleting it here would orphan that load.
        if (abortControllersRef.current.get(path) === controller) {
          abortControllersRef.current.delete(path);
        }
      }
    },
    [
      applyLoadedResponse,
      readForLoad,
      finishLoadRequest,
      forgetClosedTab,
      isCurrentLoadRequest,
      setActiveFilePathState,
      setTabDataState,
      setTabOrderState,
      startLoadRequest,
      updateTab,
    ],
  );

  const openTab = useCallback((path: string) => openTabAt(path), [openTabAt]);

  const openTabInBackground = useCallback(
    async (path: string) => {
      forgetClosedTab(path);
      // If already open, do nothing (don't switch)
      if (findTabKey(tabDataRef.current, path)) return;

      const next = applyPendingTabState(
        tabDataRef.current,
        tabOrderRef.current,
        activeFilePathRef.current,
        path,
        false,
      );
      setTabDataState(next.tabData);
      setTabOrderState(next.tabOrder);
      const requestId = startLoadRequest(path);
      abortControllersRef.current.get(path)?.abort();
      const controller = new AbortController();
      abortControllersRef.current.set(path, controller);

      try {
        const { res, data } = await readForLoad(path, controller.signal);
        if (!res.ok || !data) {
          throw new Error(getApiErrorMessage(res, data, 'Failed to load file'));
        }
        if (!isCurrentLoadRequest(path, requestId)) return;
        const kept = applyLoadedResponse(path, data.path, data.content);
        if (!kept && data.mtime != null) updateTab(data.path, { mtime: data.mtime });
        finishLoadRequest(path, requestId);
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        if (!isCurrentLoadRequest(path, requestId)) return;
        const errorKind: TabState['errorKind'] = isAccessDeniedError(err)
          ? 'access-denied'
          : 'generic';
        setTabDataState((prev) => {
          const next = new Map(prev);
          const existing = next.get(path);
          if (existing) {
            next.set(path, {
              ...existing,
              isLoading: false,
              error: err instanceof Error ? err.message : 'Failed to load file',
              errorKind,
            });
          }
          return next;
        });
        finishLoadRequest(path, requestId);
      } finally {
        if (abortControllersRef.current.get(path) === controller) {
          abortControllersRef.current.delete(path);
        }
      }
    },
    [
      applyLoadedResponse,
      readForLoad,
      finishLoadRequest,
      forgetClosedTab,
      isCurrentLoadRequest,
      setTabDataState,
      setTabOrderState,
      startLoadRequest,
      updateTab,
    ],
  );

  const closeTab = useCallback(
    (path: string) => {
      const tabKey = findTabKey(tabDataRef.current, path) ?? path;
      cancelLoadRequest(tabKey);
      const currentOrder = tabOrderRef.current;
      const idx = currentOrder.indexOf(tabKey);
      const remaining = currentOrder.filter((p) => p !== tabKey);
      if (idx !== -1) rememberClosedTabs([{ path: tabKey, index: idx }]);

      setTabOrderState(remaining);
      // If closing the active tab, switch to an adjacent one
      setActiveFilePathState((currentActive) => {
        if (tabKey !== currentActive) return currentActive;
        if (remaining.length === 0) return null;
        return remaining[Math.min(idx, remaining.length - 1)];
      });
      setTabDataState((prev) => {
        const next = new Map(prev);
        next.delete(tabKey);
        return next;
      });
    },
    [
      cancelLoadRequest,
      rememberClosedTabs,
      setActiveFilePathState,
      setTabDataState,
      setTabOrderState,
    ],
  );

  const closeOtherTabs = useCallback(
    (keepPath: string) => {
      const keepKey = findTabKey(tabDataRef.current, keepPath) ?? keepPath;
      rememberClosedTabs(batchClosedTabs(tabOrderRef.current, (p) => p !== keepKey));
      for (const path of tabDataRef.current.keys()) {
        if (path !== keepKey) cancelLoadRequest(path);
      }
      setTabOrderState((prev) => prev.filter((p) => p === keepKey));
      setActiveFilePathState(keepKey);
      setTabDataState((prev) => {
        const next = new Map<string, TabState>();
        const kept = prev.get(keepKey);
        if (kept) next.set(keepKey, kept);
        return next;
      });
    },
    [
      cancelLoadRequest,
      rememberClosedTabs,
      setActiveFilePathState,
      setTabDataState,
      setTabOrderState,
    ],
  );

  const closeAllTabs = useCallback(() => {
    rememberClosedTabs(batchClosedTabs(tabOrderRef.current, () => true));
    for (const controller of abortControllersRef.current.values()) {
      controller.abort();
    }
    abortControllersRef.current.clear();
    loadRequestIdsRef.current.clear();
    setTabOrderState([]);
    setTabDataState(new Map());
    setActiveFilePathState(null);
  }, [rememberClosedTabs, setActiveFilePathState, setTabDataState, setTabOrderState]);

  const closeTabsToRight = useCallback(
    (path: string) => {
      const currentOrder = tabOrderRef.current;
      const tabKey = findTabKey(tabDataRef.current, path) ?? path;
      const idx = currentOrder.indexOf(tabKey);
      if (idx === -1) return;

      const kept = currentOrder.slice(0, idx + 1);
      const removed = currentOrder.slice(idx + 1);
      rememberClosedTabs(removed.map((p, i) => ({ path: p, index: idx + 1 + i })));

      setTabOrderState(kept);
      setActiveFilePathState((currentActive) => {
        if (currentActive && kept.includes(currentActive)) return currentActive;
        return tabKey;
      });
      if (removed.length > 0) {
        for (const removedPath of removed) cancelLoadRequest(removedPath);
        setTabDataState((prevData) => {
          const nextData = new Map(prevData);
          for (const p of removed) nextData.delete(p);
          return nextData;
        });
      }
    },
    [
      cancelLoadRequest,
      rememberClosedTabs,
      setActiveFilePathState,
      setTabDataState,
      setTabOrderState,
    ],
  );

  /**
   * Brings back the most recently closed tab at the index it had (clamped to
   * the strip) and activates it. Opening a path by any other route drops its
   * entry, so the switch openTabAt does for an open path is only a fallback
   * (two spellings of one file). A batch close comes back one tab per call. Returns false when
   * there is nothing to reopen. A file deleted since it closed loads into the
   * same error state as any missing file.
   */
  const reopenClosedTab = useCallback((): boolean => {
    const [entry, ...rest] = closedTabsRef.current;
    if (!entry) return false;
    setClosedTabsState(rest);
    void openTabAt(entry.path, entry.index);
    return true;
  }, [openTabAt, setClosedTabsState]);

  const canReopenClosedTab = closedTabs.length > 0;
  /** canReopenClosedTab read live, for callers outside a render. */
  const hasClosedTab = useCallback(() => closedTabsRef.current.length > 0, []);

  const switchTab = useCallback(
    (path: string) => {
      const existingPath = findTabKey(tabDataRef.current, path);
      if (existingPath) setActiveFilePathState(existingPath);
    },
    [setActiveFilePathState],
  );

  // Drag a tab, or move it a step with the keyboard. Only the order changes:
  // the active tab stays the active tab wherever it lands.
  const moveTab = useCallback(
    (path: string, toIndex: number) => {
      const tabKey = findTabKey(tabDataRef.current, path) ?? path;
      const current = tabOrderRef.current;
      const next = moveTabInOrder(current, tabKey, toIndex);
      if (next !== current) setTabOrderState(next);
    },
    [setTabOrderState],
  );

  const activeTab = activeFilePath ? (tabData.get(activeFilePath) ?? null) : null;

  const tabs = useMemo(
    () => tabOrder.map((p) => tabData.get(p)).filter((t): t is TabState => !!t),
    [tabOrder, tabData],
  );

  // Active tab delegates
  const rawMarkdown = activeTab?.rawMarkdown ?? '';
  const isLoading = activeTab?.isLoading ?? false;
  const error = activeTab?.error ?? null;
  const errorKind = activeTab?.errorKind ?? null;
  const filePath = activeTab?.filePath ?? '';

  const isTabDirty = useCallback((path: string): boolean => {
    const key = findTabKey(tabDataRef.current, path) ?? path;
    return tabDataRef.current.get(key)?.dirty === true;
  }, []);

  const setRawMarkdown = useCallback(
    (content: string) => {
      // Read the active file path from a ref so this callback always sees
      // the current tab — not the tab that was active when the callback
      // was last memoized. Without this, Cmd-Tabbing while typing can
      // route an edit into the previously-active tab.
      const current = activeFilePathRef.current;
      if (current) updateTab(current, { rawMarkdown: content, dirty: true });
    },
    [updateTab],
  );

  /**
   * Takes the mtime a write of the tab's own content produced: `fromMtime` is
   * the one the write was checked against, `toMtime` the one it left. Only
   * writes that keep the tab's content belong here, since a queued save
   * carries that content plus its own edits and may follow the move.
   *
   * The tab takes the new mtime only while it still holds `fromMtime`. A
   * change that reached the tab while the write was out (an agent's edit,
   * through the watcher) is newer than the write, and its mtime goes with the
   * text the tab now shows.
   */
  const noteOwnWrite = useCallback(
    (path: string, fromMtime: number | undefined, toMtime: number) => {
      setTabDataState((prev) => {
        const tabKey = findTabKey(prev, path);
        const existing = tabKey ? prev.get(tabKey) : undefined;
        // A write sent without an mtime was never checked, so there is no
        // older state of the tab for it to be stale against.
        const tabMovedOn = fromMtime !== undefined && existing?.mtime !== fromMtime;
        if (!existing || tabMovedOn || existing.mtime === toMtime) return prev;
        const next = new Map(prev);
        next.set(tabKey!, { ...existing, mtime: toMtime });
        return next;
      });
      if (fromMtime === toMtime) return;
      // Nothing queued for the file means nothing holds an older mtime: the
      // next save reads the tab's.
      if (!pendingSavesRef.current.get(path)) return;
      let moves = ownWritesRef.current.get(path);
      if (!moves) {
        moves = new Map();
        ownWritesRef.current.set(path, moves);
      }
      moves.set(fromMtime, toMtime);
    },
    [setTabDataState],
  );

  const saveFileAt = useCallback(
    (path: string, content: string, { requireBase = false }: { requireBase?: boolean } = {}) => {
      // Queue saves so rapid edits don't race: each save waits for the
      // previous one to finish. Saves to different files share the queue, so
      // a save can wait behind another file's, and the file can change on
      // disk in that time (#263). The mtime is read now, with the content it
      // goes with, and followed at run time only through this tab's own
      // writes. Read at run time instead, it could be the mtime of an agent's
      // edit, and this save would overwrite that edit without a conflict.
      const baseMtime = tabDataRef.current.get(path)?.mtime;
      const pending = pendingSavesRef.current;
      pending.set(path, (pending.get(path) ?? 0) + 1);
      saveSeqRef.current.set(path, (saveSeqRef.current.get(path) ?? 0) + 1);
      const countFailure = () =>
        saveFailuresRef.current.set(path, (saveFailuresRef.current.get(path) ?? 0) + 1);
      // The answer goes to the tab this save came from. A tab that has never
      // loaded is a newer one, opened after that tab closed: its first read
      // waits for this save (readForLoad), so the answer reaches it while it
      // loads. A lastSaved from here would hide its load-error card should
      // that read fail, and an error from here is about text it never held.
      const updateOwnTab = (updates: Partial<TabState>) => {
        const key = findTabKey(tabDataRef.current, path);
        if (key && !tabDataRef.current.get(key)!.lastSaved) return;
        updateTab(path, updates);
      };
      saveQueueRef.current = saveQueueRef.current.then(async () => {
        let currentMtime = baseMtime;
        const moves = ownWritesRef.current.get(path);
        // Bounded by the number of moves, in case two ever loop.
        for (let i = moves?.size ?? 0; i > 0 && moves!.has(currentMtime); i--) {
          currentMtime = moves!.get(currentMtime);
        }
        try {
          // Held: the reader is choosing between this text and the disk's.
          // Unchecked: a write with no version to check could go over
          // anything, so a caller that must not (edit mode, whose tab may have
          // closed since the keystroke) does not send one. Inside the try, so
          // the finally still takes it off the pending count.
          if (isWriteHeldRef.current?.(path) || (requireBase && baseMtime == null)) {
            countFailure();
            return;
          }
          const res = await fetch('/api/file', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              path,
              content,
              expectedMtime: currentMtime,
            }),
          });
          if (res.status === 409) {
            const conflict = await readJsonResponse<ConflictResponse>(res);
            const msg = conflict?.error || 'File was modified externally. Reload to see changes.';
            countFailure();
            updateOwnTab({ error: msg });
            const taken =
              typeof conflict?.currentContent === 'string' &&
              typeof conflict.mtime === 'number' &&
              onSaveConflictRef.current?.(path, {
                content: conflict.currentContent,
                mtime: conflict.mtime,
              });
            if (!taken) onSaveError?.(msg);
            return;
          }
          const data = await readJsonResponse<SaveFileResponse>(res);
          if (!res.ok || !data) {
            throw new Error(getApiErrorMessage(res, data, 'Failed to save file'));
          }
          // A newer write for this file is still queued, so the tab holds
          // text this one did not carry: it stays dirty until that write
          // lands. Clearing it here let a failure of the newer write read as
          // saved, since a failure only sets `error`.
          const newerWriteQueued =
            (pending.get(path) ?? 0) > 1 || hasPendingEditRef.current?.(path) === true;
          if (data.mtime != null) noteOwnWrite(path, currentMtime, data.mtime);
          updateOwnTab({
            lastSaved: new Date(),
            error: null,
            ...(newerWriteQueued ? {} : { dirty: false }),
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Failed to save file';
          countFailure();
          updateOwnTab({ error: msg });
          onSaveError?.(msg);
        } finally {
          const left = (pending.get(path) ?? 1) - 1;
          if (left > 0) pending.set(path, left);
          else {
            pending.delete(path);
            ownWritesRef.current.delete(path);
            lastSaveRef.current.delete(path);
          }
        }
      });
      lastSaveRef.current.set(path, saveQueueRef.current);
    },
    [updateTab, onSaveError, noteOwnWrite],
  );

  /**
   * Resolves once every save queued so far, and any queued while waiting, has
   * finished. Fails with the tab's error when the last save of `path` did not
   * land, so a caller about to act on what is on disk knows it is not there.
   */
  const flushSaves = useCallback(
    async (path: string): Promise<{ ok: true } | { ok: false; error: string }> => {
      let tail: Promise<void>;
      do {
        tail = saveQueueRef.current;
        await tail;
      } while (tail !== saveQueueRef.current);
      const key = findTabKey(tabDataRef.current, path) ?? path;
      const error = tabDataRef.current.get(key)?.error;
      return error ? { ok: false, error } : { ok: true };
    },
    [],
  );

  const saveFile = useCallback(
    (content: string) => {
      if (!activeFilePath) return;
      saveFileAt(activeFilePath, content);
    },
    [activeFilePath, saveFileAt],
  );

  const getSaveState = useCallback((path: string): SaveState => {
    const key = findTabKey(tabDataRef.current, path) ?? path;
    const pending = pendingSavesRef.current;
    const pendingSaves = (pending.get(key) ?? 0) + (key === path ? 0 : (pending.get(path) ?? 0));
    return saveStateOf(tabDataRef.current.get(key), pendingSaves);
  }, []);

  /** Settles once every write queued so far has finished, failed or not. */
  const whenSaved = useCallback((): Promise<void> => saveQueueRef.current, []);

  const getTabSnapshot = useCallback((path: string): TabState | undefined => {
    // Resolved like updateTab, so a tab keyed apart from its filePath is found.
    return tabDataRef.current.get(findTabKey(tabDataRef.current, path) ?? path);
  }, []);

  /**
   * Reads `path` from disk once none of this tab's own writes to it are queued
   * or in flight, so the text and mtime that come back include them (#270). A
   * read sent while one was still out could land before it wrote: the tab got
   * the old text with the old mtime, the write's answer then moved that mtime
   * forward, and the next comment saved over the write without a conflict.
   *
   * A write queued during the round trip may have landed after the read, so
   * the read is made again once it settles. Resolves null when one of the
   * file's writes failed while this waited: the tab still holds that edit and
   * its error, and a read asked for before the failure was known is no reason
   * to replace them. Waiting on the queue does not join it, so other files'
   * saves never wait on this read.
   */
  const readSettled = useCallback(
    async (
      path: string,
      { signal, onRead }: { signal?: AbortSignal; onRead?: () => void } = {},
    ): Promise<{ res: Response; data: FileResponse | null; priorContent: string } | null> => {
      const failuresAtStart = saveFailuresRef.current.get(path) ?? 0;
      // Taken when the first read goes out and kept across passes. A watcher
      // change that lands while the tab is loading skips reply marking, so a
      // reply it installs during an earlier pass must still be new against
      // this text. The cost: a reply the reader adds between passes reads as
      // arriving too, which is the smaller miss.
      let priorContent: string | undefined;
      // Bounded so a reader who keeps commenting cannot hold the read forever;
      // each pass waits for the writes that interrupted the one before.
      for (let pass = 0; pass < 5; pass++) {
        if (pendingSavesRef.current.get(path)) await waitForOwnWrites(path);
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        if ((saveFailuresRef.current.get(path) ?? 0) !== failuresAtStart) return null;
        const seq = saveSeqRef.current.get(path) ?? 0;
        onRead?.();
        priorContent ??= tabDataRef.current.get(path)?.rawMarkdown ?? '';
        const res = await fetch(`/api/file?path=${encodeURIComponent(path)}`, { signal });
        const data = await readJsonResponse<FileResponse>(res);
        if ((saveSeqRef.current.get(path) ?? 0) === seq) return { res, data, priorContent };
      }
      return null;
    },
    [waitForOwnWrites],
  );

  /**
   * Fetches a tab again through the first-load path, so a server answer under a
   * different canonical path re-keys the tab the way opening it does. Unlike
   * `reloadFile`, which is for a document already on screen.
   *
   * `keepError` leaves the current error up while the request runs, so a
   * surface reporting it (the load-error card) stays put instead of blinking
   * out and back on a retry that fails again.
   */
  const refetchTab = useCallback(
    async (path: string, { keepError }: { keepError: boolean }) => {
      const requestId = startLoadRequest(path);
      abortControllersRef.current.get(path)?.abort();
      const controller = new AbortController();
      abortControllersRef.current.set(path, controller);
      updateTab(
        path,
        keepError ? { isLoading: true } : { isLoading: true, error: null, errorKind: null },
      );
      try {
        const { res, data } = await readForLoad(path, controller.signal);
        if (!res.ok || !data) {
          throw new Error(getApiErrorMessage(res, data, 'Failed to load file'));
        }
        if (!isCurrentLoadRequest(path, requestId)) return;
        const kept = applyLoadedResponse(path, data.path, data.content);
        if (!kept && data.mtime != null) updateTab(data.path, { mtime: data.mtime });
        finishLoadRequest(path, requestId);
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        if (!isCurrentLoadRequest(path, requestId)) return;
        const errorKind: TabState['errorKind'] = isAccessDeniedError(err)
          ? 'access-denied'
          : 'generic';
        updateTab(path, {
          isLoading: false,
          error: err instanceof Error ? err.message : 'Failed to load file',
          errorKind,
        });
        finishLoadRequest(path, requestId);
      } finally {
        if (abortControllersRef.current.get(path) === controller) {
          abortControllersRef.current.delete(path);
        }
      }
    },
    [
      applyLoadedResponse,
      readForLoad,
      finishLoadRequest,
      isCurrentLoadRequest,
      startLoadRequest,
      updateTab,
    ],
  );

  const reloadFile = useCallback(async () => {
    if (!activeFilePath) return;
    const path = activeFilePath;
    // A tab that never loaded has no document to keep on screen. Retry it as a
    // first load instead: that re-keys it if the server answers under another
    // path, and keeps its error card up rather than blanking the page.
    if (!tabDataRef.current.get(path)?.lastSaved) {
      await refetchTab(path, { keepError: true });
      return;
    }
    try {
      const read = await readSettled(path, {
        onRead: () => updateTab(path, { isLoading: true, error: null }),
      });
      if (!read) {
        updateTab(path, { isLoading: false });
        return;
      }
      const { res, data, priorContent } = read;
      if (!res.ok || !data) {
        throw new Error(getApiErrorMessage(res, data, 'Failed to reload file'));
      }
      // A reply can reach the client for the first time here: the tab was
      // hidden, and both the SSE stream and the visibility-restore fetch
      // missed it. Without this hook that reply would never be marked unread.
      const content =
        onExternalContentRef.current?.(path, priorContent, data.content, data.mtime) ??
        data.content;
      updateTab(path, {
        rawMarkdown: content,
        isLoading: false,
        lastSaved: new Date(),
        error: null,
        errorKind: null,
        mtime: data.mtime,
        // The tab now shows what is on disk, so nothing local is unsaved. A
        // stale flag would make a later load error read as a failed save.
        dirty: false,
      });
    } catch (err) {
      updateTab(path, {
        isLoading: false,
        error: err instanceof Error ? err.message : 'Failed to reload file',
        errorKind: isAccessDeniedError(err) ? 'access-denied' : 'generic',
      });
    }
  }, [activeFilePath, updateTab, readSettled, refetchTab]);

  const retryAllAccessDenied = useCallback(async () => {
    // Clear the error so each tab re-enters the loading state. Not through
    // openTab, which short-circuits when the tab already exists.
    for (const path of findAccessDeniedTabs(tabDataRef.current)) {
      await refetchTab(path, { keepError: false });
    }
  }, [refetchTab]);

  /** Try a tab whose first load failed again, keeping its error up meanwhile. */
  const retryLoad = useCallback(
    (path: string) => refetchTab(path, { keepError: true }),
    [refetchTab],
  );

  return {
    tabs,
    activeTab,
    activeFilePath,
    filePath,
    rawMarkdown,
    setRawMarkdown,
    updateTab,
    isLoading,
    error,
    errorKind,
    isTabDirty,
    openTab,
    openTabInBackground,
    closeTab,
    closeOtherTabs,
    closeAllTabs,
    closeTabsToRight,
    reopenClosedTab,
    canReopenClosedTab,
    hasClosedTab,
    switchTab,
    moveTab,
    saveFile,
    saveFileAt,
    noteOwnWrite,
    getSaveState,
    whenSaved,
    flushSaves,
    getTabSnapshot,
    reloadFile,
    readSettled,
    retryAllAccessDenied,
    retryLoad,
  };
}
