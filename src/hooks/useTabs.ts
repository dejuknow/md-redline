import { useState, useCallback, useMemo, useRef } from 'react';
import type { WatchedNotice } from './useFileWatcher';
import { getApiErrorMessage, readJsonResponse, type ApiErrorPayload } from '../lib/http';
import {
  FileSync,
  type DiskVersion,
  type Mark,
  type Observation,
  type PutResult,
  type ReplacedText,
} from '../lib/fileSync';
import { ReadTurns, type HowToRead } from '../lib/read-turns';

export interface TabState {
  filePath: string;
  /**
   * Names this open of the tab: new each time a tab opens, kept when a rename
   * moves it to another path. The live editor is keyed by it, so a rename
   * does not remount the editor and its undo history survives.
   */
  instanceId: number;
  rawMarkdown: string;
  isLoading: boolean;
  error: string | null;
  /** 'too-large': a file on screen that grew past the size the server reads. */
  errorKind: 'access-denied' | 'too-large' | 'generic' | null;
  /**
   * When a load error on a tab that kept its document was raised
   * (`performance.now()`). Only a read that started after it may clear it, so
   * an older read answering late does not hide a newer failure.
   */
  errorAt?: number;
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

let lastInstanceId = 0;

/** How long a failed reload's Retry waits on its read before giving up. */
export const RETRY_READ_TIMEOUT_MS = 15_000;

type ReadFailure = Pick<TabState, 'error' | 'errorKind'>;

/** What a loaded tab's notice says of a read that did not get the file. */
function readFailure({
  accessDenied,
  tooLarge,
  driveError,
}: Omit<DiskRead, 'version'>): ReadFailure {
  // A refused folder shows the ask for it (Allow), not a Retry that would be
  // refused again; a file too large has neither, since nothing here shrinks it.
  if (accessDenied) return { error: accessDenied, errorKind: 'access-denied' };
  if (tooLarge) return { error: 'This file is now too large to show', errorKind: 'too-large' };
  return { error: driveError ?? 'Failed to reload file', errorKind: 'generic' };
}

/**
 * A read of a file from disk: its version, or null when the read failed, with
 * the server's message when it refused the file's folder.
 */
interface DiskRead {
  version: DiskVersion | null;
  accessDenied?: string;
  /** The file is there but past the size the server reads. */
  tooLarge?: boolean;
  /** What the server says of a drive that fails. */
  driveError?: string;
}

/** A fresh TabState.instanceId. */
function nextInstanceId(): number {
  return ++lastInstanceId;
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
/**
 * renameTab's refusal when a tab with unsaved edits is already open on the
 * new path: two buffers must not merge. Its other refusals (a write or a
 * reload of the old path still out) are plain errors, for a caller that can
 * wait and try again.
 */
export class DestinationTabDirtyError extends Error {
  readonly path: string;
  constructor(path: string) {
    super(`A tab with unsaved changes is already open on ${path}.`);
    this.name = 'DestinationTabDirtyError';
    this.path = path;
  }
}

export function moveTabInOrder(order: string[], path: string, toIndex: number): string[] {
  const from = order.indexOf(path);
  if (from === -1) return order;
  const to = Math.max(0, Math.min(Math.trunc(toIndex), order.length - 1));
  if (to === from) return order;
  const next = order.filter((p) => p !== path);
  next.splice(to, 0, path);
  return next;
}

/** Whether an error the server worded is about the drive a file is on, not the file. */
export function isDriveError(message: string): boolean {
  return message.startsWith('The drive gave an error');
}

export function isAccessDeniedError(err: unknown): boolean {
  return err instanceof Error && err.message.startsWith('Access denied');
}

/**
 * A load error on a tab that kept its document which a read that got the
 * file shows to be over, the server reading it again: a failed reload, or
 * one refused for its folder (access since given back by any route).
 */
export function isReloadError(tab: Pick<TabState, 'errorKind' | 'lastSaved'>): boolean {
  return !!tab.lastSaved && tab.errorKind !== null;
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
  rev?: string;
  seq?: number;
  boot?: string;
} & ApiErrorPayload;

type SaveFileResponse = {
  success: boolean;
  path: string;
  mtime?: number;
  rev?: string;
  seq?: number;
  boot?: string;
} & ApiErrorPayload;

type ConflictResponse = {
  error: string;
  code: 'CONFLICT';
  currentContent?: string;
  mtime?: number;
  rev?: string;
  seq?: number;
  boot?: string;
  gone?: boolean;
} & ApiErrorPayload;

/** A read's answer as a version of the file, or null when it lacks one. */
export function versionOf(data: FileResponse | null | undefined): DiskVersion | null {
  if (
    !data ||
    typeof data.content !== 'string' ||
    typeof data.rev !== 'string' ||
    typeof data.seq !== 'number' ||
    typeof data.boot !== 'string'
  ) {
    return null;
  }
  return {
    content: data.content,
    rev: data.rev,
    seq: data.seq,
    boot: data.boot,
    mtime: data.mtime,
  };
}

/** PUT /api/file against the version the text was built on (null: the file must not exist). */
async function putFile(
  path: string,
  content: string,
  expectedRev: string | null,
): Promise<PutResult> {
  try {
    const res = await fetch('/api/file', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        path,
        content,
        ...(expectedRev != null ? { expectedRev } : { expectedAbsent: true }),
      }),
    });
    if (res.status === 409) {
      const c = await readJsonResponse<ConflictResponse>(res);
      if (c && typeof c.seq === 'number' && typeof c.boot === 'string') {
        if (c.gone) return { ok: false, conflict: { gone: true, seq: c.seq, boot: c.boot } };
        if (typeof c.currentContent === 'string' && typeof c.rev === 'string') {
          return {
            ok: false,
            conflict: {
              content: c.currentContent,
              rev: c.rev,
              seq: c.seq,
              boot: c.boot,
              mtime: c.mtime,
            },
          };
        }
      }
      return {
        ok: false,
        error: c?.error || 'File was modified externally. Reload to see changes.',
      };
    }
    const data = await readJsonResponse<SaveFileResponse>(res);
    if (!res.ok || !data || typeof data.rev !== 'string' || typeof data.seq !== 'number') {
      return { ok: false, error: getApiErrorMessage(res, data, 'Failed to save file') };
    }
    return { ok: true, rev: data.rev, seq: data.seq, boot: data.boot ?? '', mtime: data.mtime };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Failed to save file' };
  }
}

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
    instanceId: nextInstanceId(),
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
  /** The loaded path's tab holds a live sync record (it loaded before this answer came). */
  liveRecord = false,
): LoadedTabUpdate {
  const nextData = new Map(prevData);
  const loadedTabState: TabState = {
    filePath: loadedPath,
    // The tab this answer fills keeps its open's id.
    instanceId: prevData.get(requestedPath)?.instanceId ?? nextInstanceId(),
    rawMarkdown: content,
    isLoading: false,
    error: null,
    errorKind: null,
    lastSaved: savedAt,
  };

  if (requestedPath === loadedPath) {
    const existing = nextData.get(loadedPath);
    // The tab filled in while this read was out (a symlink to it answered
    // first) and its record now holds the reader's edits or a failed save.
    // This older read only counts as a sighting of the file.
    if (liveRecord && existing) {
      if (existing.isLoading) {
        nextData.set(loadedPath, { ...existing, isLoading: false, error: null, errorKind: null });
      }
      return {
        tabData: nextData,
        tabOrder: prevOrder,
        activeFilePath: prevActiveFilePath,
        keptExisting: true,
      };
    }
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
  // any later change from disk. A tab whose save failed still holds the
  // reader's edits, so it is kept too.
  const keptExisting =
    hasLoadedPath && (liveRecord || (!existing.isLoading && existing.error === null));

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
   * Text from disk replaces a tab's (see FileSync's `install` hook): the tab
   * had nothing of the reader's off disk. Runs synchronously. Without it the
   * text goes into the tab as is.
   */
  onDiskInstall?: (path: string, version: DiskVersion, prior: string, base?: string) => void;
  /** The file changed on disk while the reader's edits were off it. */
  onDiskHold?: (path: string, version: Observation) => void;
  /** Every open file has to be asked for again (see FileSyncHooks.unplaced). */
  onUnplaced?: () => void;
  /** The reader's text is about to be sent (see FileSyncHooks.sending). */
  onSending?: (path: string, before: string, after: string) => (() => void) | undefined;
  /** The reader's text replaced `before` on disk (see FileSyncHooks.wrote). */
  onWrote?: (path: string, before: string | null, after: string) => void;
  /**
   * Fired when the server resolves the path we asked for into a different real
   * path, so state keyed by the requested path can move with the tab.
   */
  onPathResolved?: (requestedPath: string, loadedPath: string) => void;
}) {
  const onSaveError = options?.onSaveError;
  const onSaveErrorRef = useRef(onSaveError);
  onSaveErrorRef.current = onSaveError;
  // Held in refs so a caller passing inline callbacks doesn't churn the
  // identity of every callback below them.
  const onDiskInstallRef = useRef(options?.onDiskInstall);
  onDiskInstallRef.current = options?.onDiskInstall;
  const onDiskHoldRef = useRef(options?.onDiskHold);
  onDiskHoldRef.current = options?.onDiskHold;
  const onUnplacedRef = useRef(options?.onUnplaced);
  onUnplacedRef.current = options?.onUnplaced;
  const onSendingRef = useRef(options?.onSending);
  onSendingRef.current = options?.onSending;
  const onWroteRef = useRef(options?.onWrote);
  onWroteRef.current = options?.onWrote;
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
  // Bumped per tab instance by each explicit Reload, so a Retry still out
  // for that tab knows to stand down (and one for another tab does not).
  const reloadGenRef = useRef(new Map<number, number>());
  // Per tab instance, when the latest read that got the file began. A read
  // that fails says the server cannot read the file only if no read begun
  // after it has got it since (two Reloads, the older answering last).
  const goodReadRef = useRef(new Map<number, number>());
  const abortControllersRef = useRef(new Map<string, AbortController>());
  const [reads] = useState(
    () =>
      new ReadTurns(
        (path) => path === activeFilePathRef.current,
        async (path, signal) => {
          const res = await fetch(`/api/file?path=${encodeURIComponent(path)}`, { signal });
          return { res, data: await readJsonResponse<FileResponse & ApiErrorPayload>(res) };
        },
      ),
  );
  // Re-renders readers of the save state (Saving…/Saved, the conflict
  // notice) when the sync store reports a visible change.
  const [, setSyncVersion] = useState(0);
  // Assigned below, once updateTab exists; the store only calls its hooks
  // after a load, long after this render.
  const syncHooksRef = useRef<{
    installed(path: string, version: DiskVersion): void;
    changed(path: string): void;
    saved(path: string): void;
    failed(path: string, message: string): void;
  } | null>(null);
  const syncRef = useRef<FileSync | null>(null);
  syncRef.current ??= new FileSync({
    put: putFile,
    hooks: {
      install: (path, version, prior, base) => {
        if (onDiskInstallRef.current) onDiskInstallRef.current(path, version, prior, base);
        else syncHooksRef.current?.installed(path, version);
      },
      hold: (path, version) => onDiskHoldRef.current?.(path, version),
      changed: (path) => syncHooksRef.current?.changed(path),
      saved: (path) => syncHooksRef.current?.saved(path),
      sending: (path, before, after) => onSendingRef.current?.(path, before, after),
      wrote: (path, before, after) => onWroteRef.current?.(path, before, after),
      failed: (path, message) => syncHooksRef.current?.failed(path, message),
      unplaced: () => onUnplacedRef.current?.(),
    },
  });
  const sync = syncRef.current;

  /**
   * Resolves once none of this tab's own writes to `path` are in flight or
   * due, failed or not. Other files' saves never wait on the caller.
   */
  const waitForOwnWrites = useCallback((path: string) => sync.whenIdle(path), [sync]);

  /**
   * A first load's read of `path`, sent once the file's own writes have landed.
   * A closed tab's save is still in the queue, and a read that reached the
   * server before it wrote gave the reopened tab the old text with the old
   * mtime. The save's answer then moved that mtime forward (noteOwnWrite), so
   * the next comment saved over the first one without a conflict (#280).
   *
   * Writes are keyed by the path the server resolved, and a file can be opened
   * again under another spelling (a symlink, /tmp for /private/tmp). The read
   * says which file it was, so when writes to that one were out as it went
   * (one that settles before the answer is parsed could still have landed after
   * the server read the file), it is made again once they land. Not when that
   * file is already open and
   * loaded: the open then keeps that tab and drops this read (keptExisting).
   * The tab is new and still loading, so nothing queues another write for it
   * meanwhile.
   */
  const readForLoad = useCallback(
    async (path: string, signal: AbortSignal) => {
      // Only when a write is out, so an ordinary open sends its read at once.
      if (sync.isBusy(path)) await waitForOwnWrites(path);
      for (;;) {
        let asked = sync.mark();
        let writing = new Set<string>();
        const onSend = () => {
          asked = sync.mark();
          writing = new Set(sync.busyPaths());
        };
        const answer = { ...(await reads.read(path, onSend, { signal })), asked };
        const resolved = answer.data?.path;
        if (!resolved || resolved === path || !writing.has(resolved)) return answer;
        const open = tabDataRef.current.get(resolved);
        if (open && !open.isLoading && open.error === null) return answer;
        await waitForOwnWrites(resolved);
      }
    },
    [reads, sync, waitForOwnWrites],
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
      reads.next();
    },
    [reads],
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

  const cancelLoadRequest = useCallback(
    (path: string) => {
      loadRequestIdsRef.current.delete(path);
      abortControllersRef.current.get(path)?.abort();
      abortControllersRef.current.delete(path);
      reads.closed(path);
    },
    [reads],
  );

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
        sync.has(loadedPath),
      );
      setTabDataState(next.tabData);
      setTabOrderState(next.tabOrder);
      setActiveFilePathState(next.activeFilePath);
      return next.keptExisting;
    },
    [forgetClosedTab, setActiveFilePathState, setTabDataState, setTabOrderState, sync],
  );

  /**
   * A first load's answer starts the file's sync record. One that turned out
   * to be a tab already open (a symlink to it) is only a sighting of the
   * file for that tab's record. `asked`: see FileSync.mark.
   */
  const loadedVersion = useCallback(
    (data: FileResponse, kept: boolean, asked: Mark) => {
      const version = versionOf(data);
      if (kept) {
        if (version) sync.observe(data.path, version, asked);
        return;
      }
      if (data.mtime != null) updateTab(data.path, { mtime: data.mtime });
      if (version) sync.load(data.path, version, asked);
    },
    [sync, updateTab],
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
        const { res, data, asked } = await readForLoad(path, controller.signal);
        if (!res.ok || !data) {
          throw new Error(getApiErrorMessage(res, data, 'Failed to load file'));
        }
        if (!isCurrentLoadRequest(path, requestId)) return;
        const kept = applyLoadedResponse(path, data.path, data.content);
        loadedVersion(data, kept, asked);
        finishLoadRequest(path, requestId);
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        if (!isCurrentLoadRequest(path, requestId)) return;
        // The tab filled in meanwhile (a symlink to it answered first): a late
        // failure of this read must not cover it, or a failed save's notice,
        // with a load error.
        if (sync.has(path)) {
          finishLoadRequest(path, requestId);
          return;
        }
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
      finishLoadRequest,
      sync,
      forgetClosedTab,
      isCurrentLoadRequest,
      loadedVersion,
      readForLoad,
      setActiveFilePathState,
      setTabDataState,
      setTabOrderState,
      startLoadRequest,
    ],
  );

  const openTab = useCallback((path: string) => openTabAt(path), [openTabAt]);

  /** Resolves with the path the file loaded under, or null when nothing loaded. */
  const openTabInBackground = useCallback(
    async (path: string, index?: number): Promise<string | null> => {
      forgetClosedTab(path);
      // If already open, do nothing (don't switch)
      if (findTabKey(tabDataRef.current, path)) return null;

      const next = applyPendingTabState(
        tabDataRef.current,
        tabOrderRef.current,
        activeFilePathRef.current,
        path,
        false,
        index,
      );
      setTabDataState(next.tabData);
      setTabOrderState(next.tabOrder);
      const requestId = startLoadRequest(path);
      abortControllersRef.current.get(path)?.abort();
      const controller = new AbortController();
      abortControllersRef.current.set(path, controller);

      try {
        const { res, data, asked } = await readForLoad(path, controller.signal);
        if (!res.ok || !data) {
          throw new Error(getApiErrorMessage(res, data, 'Failed to load file'));
        }
        if (!isCurrentLoadRequest(path, requestId)) return null;
        const kept = applyLoadedResponse(path, data.path, data.content);
        loadedVersion(data, kept, asked);
        finishLoadRequest(path, requestId);
        return data.path;
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return null;
        if (!isCurrentLoadRequest(path, requestId)) return null;
        // The tab filled in meanwhile (a symlink to it answered first): a late
        // failure of this read must not cover it, or a failed save's notice,
        // with a load error.
        if (sync.has(path)) {
          finishLoadRequest(path, requestId);
          return null;
        }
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
        return null;
      } finally {
        if (abortControllersRef.current.get(path) === controller) {
          abortControllersRef.current.delete(path);
        }
      }
    },
    [
      applyLoadedResponse,
      finishLoadRequest,
      sync,
      forgetClosedTab,
      isCurrentLoadRequest,
      loadedVersion,
      readForLoad,
      setTabDataState,
      setTabOrderState,
      startLoadRequest,
    ],
  );

  /**
   * `forget`: the file is gone for good (moved to the Trash), so the close
   * leaves no closed-tab entry and drops any the path already had. `discard`:
   * its unsent edits are dropped rather than sent.
   */
  const closeTab = useCallback(
    (
      path: string,
      { forget = false, discard = false }: { forget?: boolean; discard?: boolean } = {},
    ) => {
      const tabKey = findTabKey(tabDataRef.current, path) ?? path;
      cancelLoadRequest(tabKey);
      sync.close(tabKey, { discard });
      const currentOrder = tabOrderRef.current;
      const idx = currentOrder.indexOf(tabKey);
      const remaining = currentOrder.filter((p) => p !== tabKey);
      if (forget) forgetClosedTab(tabKey);
      else if (idx !== -1) rememberClosedTabs([{ path: tabKey, index: idx }]);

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
      forgetClosedTab,
      rememberClosedTabs,
      setActiveFilePathState,
      setTabDataState,
      setTabOrderState,
      sync,
    ],
  );

  const closeOtherTabs = useCallback(
    (keepPath: string) => {
      const keepKey = findTabKey(tabDataRef.current, keepPath) ?? keepPath;
      rememberClosedTabs(batchClosedTabs(tabOrderRef.current, (p) => p !== keepKey));
      for (const path of tabDataRef.current.keys()) {
        if (path !== keepKey) {
          cancelLoadRequest(path);
          sync.close(path);
        }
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
      sync,
    ],
  );

  const closeAllTabs = useCallback(() => {
    rememberClosedTabs(batchClosedTabs(tabOrderRef.current, () => true));
    for (const controller of abortControllersRef.current.values()) {
      controller.abort();
    }
    abortControllersRef.current.clear();
    loadRequestIdsRef.current.clear();
    for (const path of tabDataRef.current.keys()) {
      reads.closed(path);
      sync.close(path);
    }
    setTabOrderState([]);
    setTabDataState(new Map());
    setActiveFilePathState(null);
  }, [reads, rememberClosedTabs, setActiveFilePathState, setTabDataState, setTabOrderState, sync]);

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
        for (const removedPath of removed) {
          cancelLoadRequest(removedPath);
          sync.close(removedPath);
        }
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
      sync,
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

  /**
   * The file under `from` was renamed to `to`: its tab moves there in place
   * (same slot, same instanceId, text and sync record), the active tab
   * follows, and closed-tab entries for `from` now name `to`. Keys are taken
   * as given, so a rename that changes only case re-keys too.
   *
   * A tab already open under `to` (opened while the rename was out) is closed
   * first when it has nothing unsaved, leaving no closed-tab entry. When it
   * has, this throws DestinationTabDirtyError and changes nothing: two
   * buffers must not merge. It also throws a plain Error, changing nothing,
   * while a write to `from` or a reload of it is out (FileSync.rename).
   *
   * A tab still loading has nothing to keep: it closes and opens again at
   * `to`, in the same slot.
   */
  const renameTab = useCallback(
    (from: string, to: string) => {
      if (from === to) return;
      const data = tabDataRef.current;
      const tab = data.get(from);
      const atTo = data.get(to);
      if (tab && atTo && (sync.isDirty(to) || atTo.dirty === true)) {
        throw new DestinationTabDirtyError(to);
      }
      // Still on its first load: no text or record to carry. (A reload shows
      // as loading too, but keeps its record, and FileSync.rename refuses
      // while its read is out.)
      const hasRecord = sync.has(from);
      const fresh = tab !== undefined && tab.isLoading && !hasRecord;
      // Throws while a write to `from` is out, before anything has changed.
      // With no record to move (no tab, or one that never loaded), only a
      // hold on `from` moves, so it is lifted by a release under `to`.
      if (hasRecord) sync.rename(from, to);
      else sync.moveHold(from, to);

      const closedBefore = closedTabsRef.current;
      const rewritten = closedBefore.map((t) => (t.path === from ? { ...t, path: to } : t));
      // One entry per path, the newest; none for a path that is open.
      const seen = new Set<string>(tab ? [to] : []);
      const closedNext = rewritten.filter((t) => {
        if (seen.has(t.path)) return false;
        seen.add(t.path);
        return true;
      });
      if (
        closedNext.length !== closedBefore.length ||
        closedNext.some((t, i) => t !== closedBefore[i])
      ) {
        setClosedTabsState(closedNext);
      }
      if (!tab) return;

      if (atTo) {
        cancelLoadRequest(to);
        // Replaced by the rename above when `from` had a record to move;
        // otherwise closed here, or it would outlive its tab under `to`.
        if (!hasRecord) sync.close(to);
      }
      const order = tabOrderRef.current.filter((p) => p !== to);
      const index = order.indexOf(from);
      const wasActive = activeFilePathRef.current === from || activeFilePathRef.current === to;

      if (fresh) {
        cancelLoadRequest(from);
        sync.close(from);
        const nextData = new Map(data);
        nextData.delete(from);
        nextData.delete(to);
        setTabDataState(nextData);
        setTabOrderState(order.filter((p) => p !== from));
        if (wasActive) void openTabAt(to, index);
        else void openTabInBackground(to, index);
        return;
      }

      const nextData = new Map(data);
      nextData.delete(from);
      nextData.set(to, { ...tab, filePath: to });
      setTabDataState(nextData);
      setTabOrderState(order.map((p) => (p === from ? to : p)));
      if (wasActive) setActiveFilePathState(to);

      reads.closed(from);
      const requestId = loadRequestIdsRef.current.get(from);
      loadRequestIdsRef.current.delete(from);
      if (requestId !== undefined) loadRequestIdsRef.current.set(to, requestId);
      const controller = abortControllersRef.current.get(from);
      abortControllersRef.current.delete(from);
      if (controller) abortControllersRef.current.set(to, controller);
    },
    [
      cancelLoadRequest,
      openTabAt,
      openTabInBackground,
      reads,
      setActiveFilePathState,
      setClosedTabsState,
      setTabDataState,
      setTabOrderState,
      sync,
    ],
  );

  /** Holds `path`'s writes for a rename or a trash; see FileSync.hold. */
  const holdFile = useCallback(
    (path: string) => sync.hold(findTabKey(tabDataRef.current, path) ?? path),
    [sync],
  );

  /** Lifts holdFile; anything typed meanwhile is sent. */
  const releaseFile = useCallback(
    (path: string) => sync.release(findTabKey(tabDataRef.current, path) ?? path),
    [sync],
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

  const isTabDirty = useCallback(
    (path: string): boolean => {
      const key = findTabKey(tabDataRef.current, path) ?? path;
      return sync.isDirty(key) || tabDataRef.current.get(key)?.dirty === true;
    },
    [sync],
  );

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

  // The store's view of each file, mirrored into its tab: `dirty` (the close
  // guards and handoff read it) and the time of the last landed write. A held
  // conflict and a failed write are not tab errors (those mean the file did
  // not load, which turns editing off): App shows both from the store.
  syncHooksRef.current = {
    // Without an onDiskInstall the text goes into the tab as is.
    installed: (path, version) => {
      const key = findTabKey(tabDataRef.current, path);
      // A load error with a time is cleared only by a read begun after it
      // (observeDisk): this version may come from an older read.
      const timed = key ? tabDataRef.current.get(key)?.errorAt !== undefined : false;
      updateTab(path, {
        rawMarkdown: version.content,
        ...(version.mtime != null ? { mtime: version.mtime } : {}),
        dirty: false,
        ...(timed ? {} : { error: null }),
      });
    },
    changed: (path) => {
      const key = findTabKey(tabDataRef.current, path);
      const tab = key ? tabDataRef.current.get(key) : undefined;
      const dirty = sync.isDirty(path);
      if (tab && (tab.dirty ?? false) !== dirty) updateTab(path, { dirty });
      setSyncVersion((n) => n + 1);
    },
    saved: (path) => {
      const key = findTabKey(tabDataRef.current, path);
      if (!key) return;
      // A write landing says nothing about reads: a failed reload stays up
      // until a read gets the file (observeDisk).
      const timed = tabDataRef.current.get(key)?.errorAt !== undefined;
      updateTab(path, {
        lastSaved: new Date(),
        ...(timed ? {} : { error: null }),
        dirty: sync.isDirty(path),
      });
    },
    failed: (path, message) => {
      if (!findTabKey(tabDataRef.current, path)) return;
      updateTab(path, { dirty: true });
      onSaveErrorRef.current?.(message);
    },
  };

  /**
   * The tab's text for `path` is now `content`; it goes to disk through the
   * file's one writer (see FileSync). `derived` is text the app made itself
   * (reply timestamps), which never counts as the reader's edit. `delay`
   * debounces the write (typing). A file with no loaded version is never
   * written.
   */
  const saveFileAt = useCallback(
    (
      path: string,
      content: string,
      { derived = false, delay = 0 }: { derived?: boolean; delay?: number } = {},
    ) => {
      const key = findTabKey(tabDataRef.current, path) ?? path;
      sync.edit(key, content, { user: !derived, delay });
    },
    [sync],
  );

  /**
   * Sends anything due for `path` now, waits for its writes, and says whether
   * the reader's text is on disk: not while a conflict is held or a write
   * failed.
   */
  const flushSaves = useCallback(
    (path: string): Promise<{ ok: true } | { ok: false; error: string }> =>
      sync.flushAndCheck(findTabKey(tabDataRef.current, path) ?? path),
    [sync],
  );

  const saveFile = useCallback(
    (content: string) => {
      if (!activeFilePath) return;
      saveFileAt(activeFilePath, content);
    },
    [activeFilePath, saveFileAt],
  );

  const getSaveState = useCallback(
    (path: string): SaveState => sync.saveState(findTabKey(tabDataRef.current, path) ?? path),
    [sync],
  );

  /** Whether `path` is known to be deleted or moved; resolved like getSaveState. */
  const isGoneOnDisk = useCallback(
    (path: string): boolean => sync.isGoneOnDisk(findTabKey(tabDataRef.current, path) ?? path),
    [sync],
  );

  /** The text of `path` on disk, as far as is known; resolved like getSaveState. */
  const diskTextOf = useCallback(
    (path: string) => sync.diskTextOf(findTabKey(tabDataRef.current, path) ?? path),
    [sync],
  );

  /**
   * Why the last write to `path` failed, or null, and whether a version from
   * disk is held beside the edits (a write is not sent until the reader
   * chooses); resolved like getSaveState.
   */
  const getSaveFailure = useCallback(
    (path: string): { message: string; held: boolean } | null => {
      const key = findTabKey(tabDataRef.current, path) ?? path;
      const message = sync.failureOf(key);
      return message ? { message, held: sync.heldOf(key) !== null } : null;
    },
    [sync],
  );

  /** Sends a failed write to `path` again now; resolved like getSaveState. */
  const retrySave = useCallback(
    (path: string): void => sync.retry(findTabKey(tabDataRef.current, path) ?? path),
    [sync],
  );

  /**
   * Settles once no file, or none of `paths`, has a write in flight or due
   * (held or failed counts as settled). Resolved like getSaveState.
   */
  const whenSaved = useCallback(
    async (paths?: readonly string[]): Promise<void> => {
      if (!paths) return sync.whenAllIdle();
      await Promise.all(
        paths.map((path) => sync.whenIdle(findTabKey(tabDataRef.current, path) ?? path)),
      );
    },
    [sync],
  );

  const getTabSnapshot = useCallback((path: string): TabState | undefined => {
    // Resolved like updateTab, so a tab keyed apart from its filePath is found.
    return tabDataRef.current.get(findTabKey(tabDataRef.current, path) ?? path);
  }, []);

  /**
   * Reads `path` from disk as a version of the file, or null when the read
   * failed. A refusal of the file's folder (403 "Access denied") comes with
   * the server's message: a reload then asks for the folder, since reading
   * again cannot help. `onSend` runs as the read goes out, which can be later,
   * and more than once (see ReadTurns).
   */
  const readDisk = useCallback(
    async (path: string, onSend: () => void, how?: HowToRead): Promise<DiskRead> => {
      const { res, data } = await reads.read(path, onSend, how);
      if (!res.ok) {
        const refusal = new Error(getApiErrorMessage(res, data, 'Failed to reload file'));
        return res.status === 403 && isAccessDeniedError(refusal)
          ? { version: null, accessDenied: refusal.message }
          : {
              version: null,
              tooLarge: res.status === 413,
              driveError: isDriveError(refusal.message) ? refusal.message : undefined,
            };
      }
      return { version: versionOf(data) };
    },
    [reads],
  );

  /**
   * The file changed on disk but the server could not read it (it grew past the
   * size limit), so a tab showing its document is behind and says so. A read
   * begun after `since` that gets the file clears it. What the tab learned after
   * `since` stands. A tab still loading, or whose load failed, has its own
   * answer.
   */
  const noteUnreadable = useCallback(
    (path: string, since = performance.now()) => {
      const key = findTabKey(tabDataRef.current, path);
      const tab = key ? tabDataRef.current.get(key) : undefined;
      if (!key || !tab?.lastSaved) return;
      if ((goodReadRef.current.get(tab.instanceId) ?? -Infinity) > since) return;
      if (tab.error && (tab.errorAt ?? -Infinity) > since) return;
      updateTab(key, {
        ...readFailure({ tooLarge: true }),
        errorAt: since,
      });
    },
    [updateTab],
  );

  /**
   * The watcher's word that `path` grew too large to read. One passed on the way
   * by a version that fits is old news.
   */
  const noteTooLarge = useCallback(
    ({ path, asked, ...stamp }: WatchedNotice) => {
      const key = findTabKey(tabDataRef.current, path);
      if (key && sync.isNews(key, stamp, asked)) noteUnreadable(path);
    },
    [sync, noteUnreadable],
  );

  /**
   * Reads `path` from disk as a version of the file, or null when the read
   * failed. What to do with it is the store's call (`observeDisk`). A file too
   * large to read is noted on its tab here: a page that was hidden when it grew
   * got no word of it from the watcher. Not when a version came in meanwhile:
   * the watcher is on, and would say so if the file had grown after that.
   * `onSend`: see `readDisk`.
   */
  const readVersion = useCallback(
    async (path: string, onSend: () => void, signal?: AbortSignal): Promise<DiskVersion | null> => {
      const newest = () => sync.headOf(findTabKey(tabDataRef.current, path) ?? path);
      let startedAt = performance.now();
      let atStart = newest();
      const { version, tooLarge } = await readDisk(
        path,
        () => {
          startedAt = performance.now();
          atStart = newest();
          onSend();
        },
        { signal, whileOpen: true },
      );
      if (tooLarge && !signal?.aborted && newest() === atStart) noteUnreadable(path, startedAt);
      return version;
    },
    [sync, readDisk, noteUnreadable],
  );

  /** Hands a sighting of the file on disk to the store; see FileSync.observe. */
  const observeDisk = useCallback(
    (path: string, version: Observation, asked: Mark, readStartedAt?: number) => {
      const key = findTabKey(tabDataRef.current, path) ?? path;
      const result = sync.observe(key, version, asked);
      // A read that started after a load error, and got the file, means the
      // server reads it again: the error on a tab still showing its document
      // is stale, and its notice has no dismiss. Only such a read: an older
      // one answering late says nothing about a newer failure, and a watcher
      // frame carries no start.
      const tab = tabDataRef.current.get(key);
      if (readStartedAt !== undefined && tab && !('gone' in version)) {
        const good = goodReadRef.current.get(tab.instanceId) ?? -Infinity;
        goodReadRef.current.set(tab.instanceId, Math.max(good, readStartedAt));
      }
      if (
        readStartedAt !== undefined &&
        // errorKind, not error: taking in a new version clears only the text.
        tab &&
        isReloadError(tab) &&
        !('gone' in version) &&
        readStartedAt > (tab.errorAt ?? -Infinity)
      ) {
        updateTab(key, { error: null, errorKind: null, errorAt: undefined });
      }
      return result;
    },
    [sync, updateTab],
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
        const { res, data, asked } = await readForLoad(path, controller.signal);
        if (!res.ok || !data) {
          throw new Error(getApiErrorMessage(res, data, 'Failed to load file'));
        }
        if (!isCurrentLoadRequest(path, requestId)) return;
        const kept = applyLoadedResponse(path, data.path, data.content);
        loadedVersion(data, kept, asked);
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
          errorAt: performance.now(),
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
      loadedVersion,
    ],
  );

  /**
   * Reload: the file on disk replaces the tab's text, edits not on disk
   * included (the reader asked for the disk). A write still out lands first,
   * and typing made while the read is out is kept, with the read held beside
   * it (see FileSync.takeDisk). With `shownKey`, only while that held version
   * is still the one held: the reader's "Use the file on disk". `carry` is
   * FileSync.takeDisk's.
   */
  const takeDisk = useCallback(
    async (
      path: string,
      shownKey?: string,
      carry?: (replaced: ReplacedText, disk: string) => () => void,
    ) => {
      const key = findTabKey(tabDataRef.current, path) ?? path;
      const instanceId = tabDataRef.current.get(key)?.instanceId;
      let readAt: number | undefined;
      let startedAt = performance.now();
      let failed = readFailure({});
      const result = await sync.takeDisk(
        key,
        (onSend) => {
          readAt = startedAt = performance.now();
          const sent = () => {
            readAt = startedAt = performance.now();
            onSend();
          };
          return readDisk(key, sent, { whileOpen: true })
            .catch((): DiskRead => ({ version: null }))
            .then(({ version, ...failure }) => {
              if (!version) readAt = undefined;
              failed = readFailure(failure);
              return version;
            });
        },
        shownKey,
        carry,
      );
      // The read got the file: an earlier failed reload on this tab is over
      // (the install keeps it, not knowing when its read began).
      const tab = tabDataRef.current.get(key);
      const sameTab = tab !== undefined && tab.instanceId === instanceId;
      if (readAt !== undefined && result !== 'stale-choice' && sameTab) {
        const good = goodReadRef.current.get(tab.instanceId) ?? -Infinity;
        goodReadRef.current.set(tab.instanceId, Math.max(good, readAt));
        if (isReloadError(tab) && readAt > (tab.errorAt ?? -Infinity)) {
          updateTab(key, { error: null, errorKind: null, errorAt: undefined });
        }
      }
      // A read begun after this one has got the file since: this failure is
      // old news.
      const outrun = sameTab && (goodReadRef.current.get(tab.instanceId) ?? -Infinity) > startedAt;
      if (result === 'read-failed' && !outrun) {
        updateTab(key, { ...failed, errorAt: performance.now() });
      }
      return result;
    },
    [sync, readDisk, updateTab],
  );

  const reloadFile = useCallback(async () => {
    if (!activeFilePath) return;
    const path = activeFilePath;
    // A tab that never loaded has no document to keep on screen. Retry it as a
    // first load instead: that re-keys it if the server answers under another
    // path, and keeps its error card up rather than blanking the page.
    if (!tabDataRef.current.get(path)?.lastSaved || !sync.has(path)) {
      await refetchTab(path, { keepError: true });
      return;
    }
    // An explicit Reload decides: a Retry still out must not answer over it.
    const reloadInstance = tabDataRef.current.get(path)?.instanceId;
    if (reloadInstance !== undefined) {
      reloadGenRef.current.set(reloadInstance, (reloadGenRef.current.get(reloadInstance) ?? 0) + 1);
    }
    updateTab(path, { isLoading: true, error: null, errorKind: null, errorAt: undefined });
    const result = await takeDisk(path);
    // The tab closed meanwhile (and may be open again, loading on its own):
    // this reload has nothing left to act on.
    if (result === 'stale-choice') return;
    updateTab(path, { isLoading: false });
  }, [activeFilePath, sync, takeDisk, updateTab, refetchTab]);

  /**
   * Reads a loaded tab's file again behind the page, after a reload failed.
   * Unlike `reloadFile` it never replaces the tab's text: the read goes to the
   * store like a watcher sighting, so a file that changed is taken in when
   * nothing is unsaved and held beside the edits (the conflict choices) when
   * something is. The error stays up until the read answers, so the notice
   * does not blink out and back on a retry that fails again. The tab keeps its
   * text even when FileSync does not track it (rare): the read then only tells
   * whether the server reads the file again. `noteRefusal`: a tab with nothing
   * wrong so far also says when its folder is refused.
   */
  const rereadTab = useCallback(
    async (path: string, { noteRefusal = false } = {}) => {
      const key = findTabKey(tabDataRef.current, path) ?? path;
      const instanceId = tabDataRef.current.get(key)?.instanceId;
      const genOf = () =>
        instanceId === undefined ? 0 : (reloadGenRef.current.get(instanceId) ?? 0);
      const gen = genOf();
      let startedAt = performance.now();
      let asked = sync.mark();
      const onSend = () => {
        startedAt = performance.now();
        asked = sync.mark();
      };
      // A read that hangs would leave Retry spinning: give up like a failure.
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), RETRY_READ_TIMEOUT_MS);
      const { version, ...failure } = await readDisk(key, onSend, {
        signal: controller.signal,
        whileOpen: true,
      })
        .catch((): DiskRead => ({ version: null }))
        .finally(() => clearTimeout(timer));
      // A failed read leaves the error up. A tab closed meanwhile, or closed
      // and opened again (a new instance, with its own load), is not this one;
      // a Reload run meanwhile has the say. A newer error stays: observeDisk
      // clears only one raised before this read started.
      const tab = tabDataRef.current.get(key);
      if (!tab || tab.instanceId !== instanceId) return;
      if (genOf() !== gen) return;
      if (!version) {
        // The notice follows what this read ran into, unless a newer failure is
        // up or a read begun since got the file.
        const failed = readFailure(failure);
        const outrun = (goodReadRef.current.get(tab.instanceId) ?? -Infinity) > startedAt;
        if (
          !outrun &&
          (isReloadError(tab) || (noteRefusal && failed.errorKind === 'access-denied')) &&
          tab.errorKind !== failed.errorKind &&
          (tab.errorAt ?? -Infinity) < startedAt
        ) {
          updateTab(key, { ...failed, errorAt: performance.now() });
        }
        return;
      }
      observeDisk(key, version, asked, startedAt);
    },
    [sync, readDisk, observeDisk, updateTab],
  );

  /** Retry from a failed reload's page notice. */
  const retryReload = useCallback(async () => {
    if (!activeFilePath) return;
    if (tabDataRef.current.get(activeFilePath)?.lastSaved) {
      await rereadTab(activeFilePath);
      return;
    }
    // A tab that never loaded has no text to keep: a first load again. Bounded
    // like the read above, so Retrying... always ends.
    await Promise.race([
      refetchTab(activeFilePath, { keepError: true }),
      new Promise<void>((resolve) => setTimeout(resolve, RETRY_READ_TIMEOUT_MS)),
    ]);
  }, [activeFilePath, refetchTab, rereadTab]);

  /** Every tab waiting on a folder, or just the one of `only`, once one has been allowed. */
  const retryAccessDenied = useCallback(
    async (only?: string) => {
      for (const path of findAccessDeniedTabs(tabDataRef.current)) {
        if (only !== undefined && path !== only) continue;
        // One that loaded before the folder went away keeps its text and edits.
        if (tabDataRef.current.get(path)?.lastSaved) {
          await rereadTab(path);
          // Edits that could not be written while the folder was refused. Not beside
          // a version from disk: those wait for the reader's choice.
          const waiting = getSaveFailure(path);
          const stillRefused = tabDataRef.current.get(path)?.errorKind === 'access-denied';
          if (waiting && !waiting.held && !stillRefused) retrySave(path);
        }
        // Clear the error so the tab re-enters the loading state. Not through
        // openTab, which short-circuits when the tab already exists.
        else await refetchTab(path, { keepError: false });
      }
    },
    [refetchTab, rereadTab, getSaveFailure, retrySave],
  );

  /**
   * After a trusted folder was removed (#412): every tab showing a document reads its
   * file again, so one in that folder says it lost access. Texts and edits stay.
   */
  const recheckAccess = useCallback(async () => {
    const loaded = [...tabDataRef.current].filter(([, tab]) => tab.lastSaved);
    await Promise.all(loaded.map(([path]) => rereadTab(path, { noteRefusal: true })));
  }, [rereadTab]);

  /**
   * The server says the folder of `path` is not a trusted one any more. Taken at its
   * word: a read could wait on a drive that is asleep. Once it is allowed again the
   * watch stream says so, and the tab reads the file (`retryAccessDenied`).
   */
  const noteRefused = useCallback(
    (path: string) => {
      const key = findTabKey(tabDataRef.current, path) ?? path;
      const tab = tabDataRef.current.get(key);
      if (!tab?.lastSaved) return;
      // Dated now even when it is up already: a read begun before must not clear it.
      const refusal = readFailure({
        accessDenied: 'Access denied: path outside allowed directories',
      });
      updateTab(key, { ...refusal, errorAt: performance.now() });
    },
    [updateTab],
  );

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
    renameTab,
    holdFile,
    releaseFile,
    reopenClosedTab,
    canReopenClosedTab,
    hasClosedTab,
    switchTab,
    moveTab,
    saveFile,
    saveFileAt,
    getSaveState,
    getSaveFailure,
    retrySave,
    whenSaved,
    flushSaves,
    isGoneOnDisk,
    diskTextOf,
    getTabSnapshot,
    reloadFile,
    retryReload,
    noteTooLarge,
    takeDisk,
    readVersion,
    observeDisk,
    fileSync: sync,
    retryAccessDenied,
    recheckAccess,
    noteRefused,
    retryLoad,
  };
}
