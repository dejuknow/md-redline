import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { getApiErrorMessage, readJsonResponse, type ApiErrorPayload } from '../lib/http';
import { getParentDir, getPathBasename } from '../lib/path-utils';
import { isBackgroundOpenClick } from '../lib/platform';
import { nameStemRange, nextUntitledName, normalizeNewName } from '../lib/file-actions';
import type { FileActionResult } from '../lib/file-actions';
import { AccessRequest } from './AccessRequest';
import { ExplorerPath } from './ExplorerPath';

interface BrowseResult {
  dir: string;
  parent: string | null;
  /** The folders above `dir` the explorer may go to, outermost first. */
  ancestors?: string[];
  directories: { name: string; path: string }[];
  files: { name: string; path: string }[];
  /** Files that are not markdown. Absent from an older server. */
  otherFiles?: { name: string; path: string }[];
}

type BrowseResponse = BrowseResult & ApiErrorPayload;

const LOADING_INDICATOR_DELAY_MS = 300;

const OTHER_FILES_OPEN_KEY = 'md-redline-explorer-other-files-open';

function readOtherFilesOpen(): boolean {
  try {
    return localStorage.getItem(OTHER_FILES_OPEN_KEY) === '1';
  } catch {
    return false;
  }
}

function writeOtherFilesOpen(open: boolean): void {
  try {
    localStorage.setItem(OTHER_FILES_OPEN_KEY, open ? '1' : '0');
  } catch {
    // Storage can be blocked; the group still toggles for this mount.
  }
}

/**
 * Where the reader left the panel, and what had last moved it there (the
 * folder the app pointed it at and the reveal count). The panel unmounts when
 * hidden; on its return it opens here again unless the app has moved it since.
 */
export interface ExplorerMemory {
  dir: string;
  placement: number;
  revealNonce: number;
}

export interface ExplorerContextMenuInfo {
  type: 'file' | 'directory' | 'blank' | 'other';
  path: string;
  name: string;
  x: number;
  y: number;
  /** The menu was asked for from the keyboard: anchor it to the row and focus its first item. */
  viaKeyboard?: boolean;
}

export interface ExplorerFileActions {
  create: (dir: string, name: string) => Promise<FileActionResult>;
  rename: (path: string, name: string) => Promise<FileActionResult>;
  /** Delete key on a focused row: App confirms and trashes. Absent where the host can't trash (Windows). */
  trash?: (path: string) => void;
}

type NameField = { kind: 'create'; dir: string; name: string } | { kind: 'rename'; path: string };

const FILE_ICON_PATH =
  'M19.5 14.25v-2.625a3.375 3.375 0 00-3.375-3.375h-1.5A1.125 1.125 0 0113.5 7.125v-1.5a3.375 3.375 0 00-3.375-3.375H8.25m2.25 0H5.625c-.621 0-1.125.504-1.125 1.125v17.25c0 .621.504 1.125 1.125 1.125h12.75c.621 0 1.125-.504 1.125-1.125V11.25a9 9 0 00-9-9z';

/** A row that looks like a file row but holds the name field. */
function NameFieldRow({
  initial,
  mode,
  currentName,
  onCommit,
  onCancel,
}: {
  initial: string;
  mode: 'create' | 'rename';
  currentName?: string;
  onCommit: (name: string) => Promise<FileActionResult>;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const settledRef = useRef(false);
  const pendingRef = useRef(false);

  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    const [start, end] = nameStemRange(initial);
    input.setSelectionRange(start, end);
  }, [initial]);

  const commit = async () => {
    if (settledRef.current || pendingRef.current) return;
    const name = value.trim();
    const unchanged =
      mode === 'rename' && (name === currentName || normalizeNewName(name) === currentName);
    if (name === '' || unchanged) {
      settledRef.current = true;
      onCancel();
      return;
    }
    pendingRef.current = true;
    setPending(true);
    setError(null);
    const result = await onCommit(name);
    pendingRef.current = false;
    if (result.ok) {
      settledRef.current = true;
      return;
    }
    setPending(false);
    setError(result.error);
    inputRef.current?.focus();
  };

  return (
    <div>
      <div className="w-full px-3 py-1.5 text-xs flex items-center gap-2">
        <svg
          className="w-3.5 h-3.5 shrink-0 text-content-muted"
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
          strokeWidth={2}
          aria-hidden
        >
          <path strokeLinecap="round" strokeLinejoin="round" d={FILE_ICON_PATH} />
        </svg>
        <input
          ref={inputRef}
          type="text"
          aria-label="File name"
          aria-invalid={error ? true : undefined}
          value={value}
          readOnly={pending}
          spellCheck={false}
          autoComplete="off"
          onChange={(e) => {
            setValue(e.target.value);
            if (error) setError(null);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              void commit();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              if (pendingRef.current) return;
              settledRef.current = true;
              onCancel();
            }
          }}
          onBlur={() => {
            // Only a blur inside the window commits. Switching to another
            // window keeps the field open with its text, to finish on return.
            if (document.hasFocus()) void commit();
          }}
          className="min-w-0 flex-1 rounded bg-transparent px-1 py-0.5 -mx-1 text-xs text-content ring-1 ring-border focus:outline-none focus:ring-content-muted"
        />
      </div>
      {error && (
        <div
          role="alert"
          className="pl-[2.125rem] pr-3 pb-1 text-[11px] leading-snug text-danger-text"
        >
          {error}
        </div>
      )}
    </div>
  );
}

interface Props {
  initialDir?: string;
  /** Counts every time the app points the panel at a folder, the same one
   *  again included: each one re-browses `initialDir`. */
  placement?: number;
  /**
   * Bumped by the app on an explicit reveal. Forces a re-browse of `initialDir`
   * even when it did not change, since the user may have navigated the panel
   * somewhere else in the meantime.
   */
  revealNonce?: number;
  /** File to scroll to on a reveal; falls back to the active file. */
  revealPath?: string;
  /**
   * Nonce already consumed by an earlier mount. The panel unmounts whenever the
   * sidebar is toggled, the Outline tab is selected, or focus mode is entered,
   * so consumption has to be owned above this component or a spent reveal
   * re-fires on every remount.
   */
  revealConsumedNonce?: number | null;
  /** Reports the nonce this panel just consumed, so it survives the unmount. */
  onRevealConsumed?: (nonce: number) => void;
  activeFilePath: string | null;
  /** User's home directory; used to tilde-shorten the path in the trust prompt. */
  homeDir?: string;
  onOpenFile: (path: string) => void;
  /** A file opened in a tab behind the one on screen: a middle click or
   *  Cmd/Ctrl-click. Without it, Cmd/Ctrl-click opens the file as a plain
   *  click does, and a middle click does nothing. */
  onOpenFileInBackground?: (path: string) => void;
  onClose: () => void;
  onContextMenu?: (info: ExplorerContextMenuInfo) => void;
  /** A click or Enter on a non-markdown file. Never opens a tab; the app
   *  decides what the file offers (a menu at the row, for now). */
  onActivateOtherFile?: (info: ExplorerContextMenuInfo, viaKeyboard: boolean) => void;
  /** What a click on a non-markdown file does ("Show in Finder"), read out
   *  with the file's name. Left out where a click opens a menu instead. (No
   *  aria-haspopup then: the app's menus carry no menu roles yet.) */
  otherFileHint?: string;
  hideHeader?: boolean;
  /** Resolves true only when a folder was actually granted. */
  onTrustFolder?: (deniedDir: string) => Promise<boolean>;
  /**
   * True while any surface owns the native picker. Shared rather than local so
   * this panel's button does not keep inviting clicks while the document
   * area's dialog is up; a click that lands then is swallowed by the app's
   * re-entrancy guard and spends this panel's retry on a still-denied folder.
   */
  trustPending?: boolean;
  /**
   * Bumped by the app on every completed grant, including grants made from
   * the document area's card. Both surfaces are usually refused by the same
   * folder, so the panel has to re-browse on someone else's grant or it sits
   * on a stale refusal whose only affordance reopens the picker for a folder
   * that is already trusted.
   */
  grantNonce?: number;
  /** The folder the latest grant trusted, reported alongside grantNonce. */
  grantedDir?: string | null;
  /** Where the panel was left, kept above it since it unmounts when hidden. */
  memory?: () => ExplorerMemory | null;
  /** Reports each folder the panel lists. */
  onRemember?: (memory: ExplorerMemory) => void;
  /** New file and rename from the explorer, plus the Delete key. Absent: the feature is off. */
  fileActions?: ExplorerFileActions;
  /** Bumped by the app after an action made elsewhere: re-lists the folder on screen. */
  listingNonce?: number;
  /** Start the name field on this file once a listing containing it lands. */
  renameRequest?: { path: string; nonce: number } | null;
  /** Start the new-file field in this folder (browsing to it first). */
  createRequest?: { dir: string; nonce: number } | null;
  /** Flash this file's row once (a duplicate). */
  flashRequest?: { path: string; nonce: number } | null;
}

export function FileExplorer({
  initialDir,
  placement = 0,
  revealNonce = 0,
  revealPath,
  revealConsumedNonce = null,
  onRevealConsumed,
  activeFilePath,
  homeDir = '',
  onOpenFile,
  onOpenFileInBackground,
  onClose,
  onContextMenu: onCtxMenu,
  onActivateOtherFile,
  otherFileHint,
  hideHeader,
  onTrustFolder,
  trustPending,
  grantNonce = 0,
  grantedDir = null,
  memory,
  onRemember,
  fileActions,
  listingNonce = 0,
  renameRequest = null,
  createRequest = null,
  flashRequest = null,
}: Props) {
  const [data, setData] = useState<BrowseResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorKind, setErrorKind] = useState<'access-denied' | 'generic' | null>(null);
  const [accessDeniedDir, setAccessDeniedDir] = useState<string | null>(null);
  const [flashPath, setFlashPath] = useState<string | null>(null);
  const [otherOpen, setOtherOpen] = useState(readOtherFilesOpen);
  // Set when the reader turns the other files on, so the first of them is
  // scrolled into view once it renders; in a long folder they start below
  // the fold and the toggle would otherwise look like it did nothing.
  const scrollToOtherRef = useRef(false);
  const keyMenuAtRef = useRef(0);
  const firstOtherRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (!otherOpen || !scrollToOtherRef.current) return;
    scrollToOtherRef.current = false;
    firstOtherRef.current?.scrollIntoView({ block: 'nearest' });
  }, [otherOpen]);
  // A local listing usually answers in a few milliseconds, and "Loading..."
  // shown for that long reads as a flicker. It appears only once the first
  // listing has taken longer than LOADING_INDICATOR_DELAY_MS.
  const [loadingIsSlow, setLoadingIsSlow] = useState(false);
  useEffect(() => {
    if (!loading) {
      setLoadingIsSlow(false);
      return;
    }
    const timer = window.setTimeout(() => setLoadingIsSlow(true), LOADING_INDICATOR_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [loading]);

  const [field, setField] = useState<NameField | null>(null);
  const [dupFlashPath, setDupFlashPath] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  // A create, rename or flash request waits for the first listing that lands
  // after it (`after` is the one on screen when it arrived), then is served if
  // that listing is its folder or has its file, and dropped either way. A
  // create is also dropped when a listing fails (`failsAfter`).
  const pendingCreateDirRef = useRef<{
    dir: string;
    after: BrowseResult | null;
    failsAfter: number;
  } | null>(null);
  const failedListingsRef = useRef(0);
  const pendingRenamePathRef = useRef<{ path: string; after: BrowseResult | null } | null>(null);
  const pendingFlashPathRef = useRef<{ path: string; after: BrowseResult | null } | null>(null);
  const newFileButtonRef = useRef<HTMLButtonElement | null>(null);
  const pendingFocusPathRef = useRef<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const activeFileRef = useRef<HTMLButtonElement | null>(null);
  const revealFileRef = useRef<HTMLButtonElement | null>(null);
  // A reveal applies once. The app keeps `revealPath` set after the reveal
  // lands, so without this the revealed row would keep winning every later
  // scroll-into-view and re-flash whenever the active file changed. Seeded from
  // the caller so a remount does not resurrect a spent reveal.
  const consumedRevealRef = useRef<number | null>(revealConsumedNonce);
  // Which reveal the listing in `data` was fetched for. A reveal into the
  // directory already on screen runs the effect below against the stale
  // listing first, and retiring on that would drop a reveal of a file the
  // refresh is about to add.
  const dataRevealNonceRef = useRef<number | null>(null);

  // Whether the refusal on screen is for the server's start folder, which the
  // user never chose. A grant then lists the folder they allowed rather than
  // retrying the start folder, which stays refused when they picked another.
  const startFolderRefusedRef = useRef(false);

  const memoryRef = useRef(memory);
  memoryRef.current = memory;
  const rememberRef = useRef(onRemember);
  rememberRef.current = onRemember;
  const placedRef = useRef({ placement, revealNonce });
  placedRef.current = { placement, revealNonce };

  // `onFail` takes over a failed listing before it shows (a remembered folder
  // gone since, or no longer trusted).
  const browse = useCallback(async (dir?: string, forRevealNonce?: number, onFail?: () => void) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    // What placed the panel when this listing was asked for: a listing that
    // lands after the app has moved the panel on is not where it was left.
    const placed = placedRef.current;

    setLoading(true);
    setError(null);
    setErrorKind(null);
    setAccessDeniedDir(null);
    startFolderRefusedRef.current = false;
    // With no folder asked for, the server browses the folder it started in,
    // and a refusal names that folder so the card below can offer to trust it.
    let refusedDir = dir ?? '';
    try {
      const params = dir ? `?dir=${encodeURIComponent(dir)}` : '';
      const res = await fetch(`/api/browse${params}`, { signal: controller.signal });
      const result = await readJsonResponse<BrowseResponse>(res);
      if (!res.ok || !result) {
        if (!dir && typeof result?.dir === 'string') {
          refusedDir = result.dir;
          startFolderRefusedRef.current = true;
        }
        throw new Error(getApiErrorMessage(res, result, 'Failed to browse'));
      }
      setData(result);
      dataRevealNonceRef.current = forRevealNonce ?? null;
      rememberRef.current?.({ dir: result.dir, ...placed });
    } catch (err) {
      if (controller.signal.aborted) return;
      failedListingsRef.current++;
      if (onFail) {
        onFail();
        return;
      }
      // A folder the app pointed the panel at (a reveal, an opened folder) that
      // cannot be listed must not leave the previous folder's listing on screen
      // under the error, or the Allow card (which needs no listing) never shows.
      // A refresh of the folder already on screen, and in-panel navigation
      // (no reveal nonce), keep the old listing as before.
      if (forRevealNonce !== undefined && dir) {
        setData((prev) => (prev && prev.dir !== dir ? null : prev));
      }
      const msg = err instanceof Error ? err.message : 'Failed to browse';
      setError(msg);
      if (err instanceof Error && err.message.startsWith('Access denied')) {
        setErrorKind('access-denied');
        setAccessDeniedDir(refusedDir);
      } else {
        setErrorKind('generic');
      }
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    // Back where the reader left the panel, unless the app moved it since
    // (a reveal, a file opened from outside).
    const left = memoryRef.current?.();
    const resume =
      left && left.placement === placement && left.revealNonce === revealNonce
        ? left.dir
        : undefined;
    if (resume !== undefined) {
      // A folder gone or refused since falls back to the one the app placed.
      browse(resume, revealNonce, () => browse(initialDir, revealNonce));
    } else {
      browse(initialDir, revealNonce);
    }
    return () => {
      abortRef.current?.abort();
    };
  }, [browse, initialDir, placement, revealNonce]);

  // Retry a refused browse when a grant lands anywhere in the app, which covers
  // the grant made from the document area's card. Gated on this panel actually
  // being refused so an unrelated grant does not re-fetch a healthy listing.
  const deniedDirRef = useRef<string | null>(null);
  deniedDirRef.current = errorKind === 'access-denied' ? accessDeniedDir : null;
  const grantedDirRef = useRef(grantedDir);
  grantedDirRef.current = grantedDir;
  const firstGrantNonceRef = useRef(grantNonce);
  useEffect(() => {
    if (grantNonce === firstGrantNonceRef.current) return;
    const denied = deniedDirRef.current;
    if (denied === null) return;
    const granted = grantedDirRef.current;
    browse(startFolderRefusedRef.current && granted ? granted : denied);
  }, [grantNonce, browse]);

  // Keep the open file visible when the listing changes or a reveal lands, so
  // it is not stranded below the fold in a long directory. A revealed file that
  // is not the active one gets a brief flash so the eye can find it.
  useEffect(() => {
    if (!data) return;
    const revealPending = revealNonce !== consumedRevealRef.current;
    const revealed = revealPending ? revealFileRef.current : null;
    const target = revealed ?? activeFileRef.current;
    target?.scrollIntoView({ block: 'nearest' });
    if (!revealed) {
      // The listing for the revealed file's own directory has arrived without
      // it (deleted, filtered out), so the request is spent. Retiring it here
      // stops a long-dead reveal from firing if that row ever appears later.
      // A listing for some other directory means the browse is still in
      // flight, so the reveal stays pending.
      // Only retire against the listing this reveal actually fetched: the
      // effect also runs against whatever was already on screen, which for a
      // newly created file does not contain it yet.
      const listingIsForThisReveal = dataRevealNonceRef.current === revealNonce;
      if (
        revealPending &&
        revealPath &&
        listingIsForThisReveal &&
        data.dir === getParentDir(revealPath)
      ) {
        consumedRevealRef.current = revealNonce;
        onRevealConsumed?.(revealNonce);
      }
      return;
    }
    consumedRevealRef.current = revealNonce;
    onRevealConsumed?.(revealNonce);
    setFlashPath(revealPath === activeFilePath ? null : (revealPath ?? null));
  }, [data, activeFilePath, revealPath, revealNonce, onRevealConsumed]);

  const dataRef = useRef(data);
  dataRef.current = data;

  // The setting was switched off: an open field goes, and does not come back
  // when it is switched on again.
  useEffect(() => {
    if (!fileActions) setField(null);
  }, [fileActions]);

  // A field belongs to the folder it was opened in; listing another one drops it.
  useEffect(() => {
    if (!data) return;
    setField((f) => {
      if (!f) return f;
      const home = f.kind === 'create' ? f.dir : getParentDir(f.path);
      return home === data.dir ? f : null;
    });
  }, [data]);

  // Requests from the app wait for a listing that can show them. A request
  // already present at mount is fresh (nonces start above 0); the app clears
  // one it has seen served, since this panel unmounts whenever it is hidden.
  const lastCreateNonceRef = useRef(0);
  const lastRenameNonceRef = useRef(0);
  const lastFlashNonceRef = useRef(0);
  const lastListingNonceRef = useRef(listingNonce);
  useEffect(() => {
    if (!createRequest || createRequest.nonce === lastCreateNonceRef.current) return;
    lastCreateNonceRef.current = createRequest.nonce;
    pendingCreateDirRef.current = null;
    if (dataRef.current?.dir === createRequest.dir) {
      openCreateField(createRequest.dir);
      return;
    }
    pendingCreateDirRef.current = {
      dir: createRequest.dir,
      after: dataRef.current,
      failsAfter: failedListingsRef.current,
    };
    browse(createRequest.dir);
  }, [createRequest, browse]);
  useEffect(() => {
    if (!renameRequest || renameRequest.nonce === lastRenameNonceRef.current) return;
    lastRenameNonceRef.current = renameRequest.nonce;
    const shown = dataRef.current;
    if (shown?.files.some((f) => f.path === renameRequest.path)) {
      setField({ kind: 'rename', path: renameRequest.path });
    } else {
      pendingRenamePathRef.current = { path: renameRequest.path, after: shown };
    }
  }, [renameRequest]);
  useEffect(() => {
    if (!flashRequest || flashRequest.nonce === lastFlashNonceRef.current) return;
    lastFlashNonceRef.current = flashRequest.nonce;
    setDupFlashPath(null);
    const shown = dataRef.current;
    if (shown?.files.some((f) => f.path === flashRequest.path)) {
      setDupFlashPath(flashRequest.path);
    } else {
      pendingFlashPathRef.current = { path: flashRequest.path, after: shown };
    }
  }, [flashRequest]);
  useEffect(() => {
    if (listingNonce === lastListingNonceRef.current) return;
    lastListingNonceRef.current = listingNonce;
    const dir = dataRef.current?.dir;
    if (dir) browse(dir);
  }, [listingNonce, browse]);
  // Applies whatever request is waiting once the listing on screen has its target.
  useEffect(() => {
    const create = pendingCreateDirRef.current;
    if (create !== null && failedListingsRef.current !== create.failsAfter) {
      pendingCreateDirRef.current = null;
    } else if (create !== null && data && create.after !== data) {
      pendingCreateDirRef.current = null;
      if (create.dir === data.dir) openCreateField(create.dir);
    }
    if (!data) return;
    const rename = pendingRenamePathRef.current;
    if (rename !== null && rename.after !== data) {
      pendingRenamePathRef.current = null;
      if (data.files.some((f) => f.path === rename.path)) {
        setField({ kind: 'rename', path: rename.path });
      }
    }
    const flash = pendingFlashPathRef.current;
    if (flash !== null && flash.after !== data) {
      pendingFlashPathRef.current = null;
      if (data.files.some((f) => f.path === flash.path)) setDupFlashPath(flash.path);
    }
    focusPendingRow();
  }, [data, error, flashRequest, renameRequest, createRequest]);
  useEffect(() => {
    if (!dupFlashPath) return;
    const timer = window.setTimeout(() => setDupFlashPath(null), 1600);
    return () => window.clearTimeout(timer);
  }, [dupFlashPath]);

  // The flash expires on its own clock. Owning the timer here rather than in
  // the reveal effect above means an interruption (the user opening another
  // file mid-flash) re-arms the timer instead of tearing it down and leaving
  // the row highlighted for good.
  useEffect(() => {
    if (!flashPath) return;
    const timer = window.setTimeout(() => setFlashPath(null), 1600);
    return () => window.clearTimeout(timer);
  }, [flashPath]);

  // One boolean rather than a predicate and its hand-written negation below,
  // which desync into either a blank panel or two stacked error states the
  // moment one of the five terms is edited.
  const showAccessRequest = Boolean(
    error && !data && errorKind === 'access-denied' && onTrustFolder && accessDeniedDir,
  );

  const otherCount = data?.otherFiles?.length ?? 0;

  // The folders in a folder on the path, for the menu under its arrow.
  const listFolders = useCallback(async (dir: string) => {
    const res = await fetch(`/api/browse?dir=${encodeURIComponent(dir)}`);
    const result = await readJsonResponse<BrowseResponse>(res);
    if (!res.ok || !result) throw new Error(getApiErrorMessage(res, result, 'Failed to browse'));
    return result.directories;
  }, []);

  // The path to the folder on screen, each folder above it one click away.
  const crumbs = useMemo(
    () => (data ? [...(data.ancestors ?? (data.parent ? [data.parent] : [])), data.dir] : []),
    [data],
  );
  const crumbLabel = useCallback(
    (path: string) => {
      const home = homeDir.replace(/[\\/]+$/, '');
      return home && path === home ? '~' : getPathBasename(path) || path;
    },
    [homeDir],
  );

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      {/* Header */}
      {!hideHeader && (
        <div className="h-10 border-b border-border flex items-center justify-between pl-1 pr-2 shrink-0">
          <span className="px-2.5 py-1.5 rounded text-xs font-medium text-content truncate">
            Explorer
          </span>
          <button
            onClick={onClose}
            className="shrink-0 p-1 rounded-md text-content-muted hover:text-content-secondary hover:bg-tint transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
            title="Close panel"
            aria-label="Close panel"
          >
            <svg
              className="w-3.5 h-3.5"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth={2}
            >
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>
      )}

      {/* The folder path */}
      {data && (
        <div className="px-1.5 py-1 border-b border-border-subtle flex items-center">
          <ExplorerPath
            crumbs={crumbs}
            label={crumbLabel}
            onGo={(path) => browse(path)}
            listFolders={listFolders}
          />
          {fileActions && (
            <button
              ref={newFileButtonRef}
              type="button"
              onClick={() => openCreateField(data.dir)}
              className="shrink-0 ml-1 p-1 rounded-md text-content-muted hover:text-content-secondary hover:bg-tint transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
              title="New file"
              aria-label="New file"
            >
              <svg
                className="w-3.5 h-3.5"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth={2}
                aria-hidden
              >
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 4.5v15m7.5-7.5h-15" />
              </svg>
            </button>
          )}
        </div>
      )}

      {/* Loading */}
      {loading && loadingIsSlow && !data && (
        <div className="flex-1 flex items-center justify-center text-xs text-content-muted">
          Loading...
        </div>
      )}

      {/* A refused folder is a permission ask, not a failure, so it gets the
          same card as the document area rather than red error text. */}
      {showAccessRequest && (
        <AccessRequest
          variant="panel"
          dir={accessDeniedDir}
          homeDir={homeDir}
          pending={trustPending}
          onAllow={async () => {
            // Only re-browse on an actual grant. A cancelled dialog leaves the
            // folder exactly as refused as it was, so refetching costs a round
            // trip and a card flash that reads like the grant failed.
            // A refused start folder is left to the grant effect above, which
            // lists the folder actually allowed.
            const startFolder = startFolderRefusedRef.current;
            const refused = accessDeniedDir!;
            const placedThen = placedRef.current;
            const granted = await onTrustFolder!(refused);
            // The dialog stays open while the app can move the panel on (a
            // typed folder, a reveal, a drop). The grant counts either way, but
            // only a panel still refused for the same folder under the same
            // placement is listed again.
            const placedNow = placedRef.current;
            const stillHere =
              placedNow.placement === placedThen.placement &&
              placedNow.revealNonce === placedThen.revealNonce &&
              deniedDirRef.current === refused;
            if (granted && !startFolder && stillHere) {
              browse(refused);
            }
          }}
        />
      )}
      {error && !data && !showAccessRequest && (
        <div className="flex-1 flex items-center justify-center text-xs text-danger px-3 text-center">
          <span className="wrap-anywhere">{error}</span>
        </div>
      )}

      {/* File listing */}
      {data && (
        <div
          ref={listRef}
          className="flex-1 overflow-y-auto py-1"
          onContextMenu={(e) => {
            // Fire on blank space — skip if a file/dir button already handled it
            if (!onCtxMenu || !data) return;
            // If the target is inside a button (file/dir item), let that handler take over
            if ((e.target as HTMLElement).closest('button')) return;
            e.preventDefault();
            onCtxMenu({
              type: 'blank',
              path: data.dir,
              name: getPathBasename(data.dir) || data.dir,
              x: e.clientX,
              y: e.clientY,
            });
          }}
        >
          {/* Up to the folder above, first in the list */}
          {data.parent && (
            <button
              onClick={() => browse(data.parent!)}
              // No app menu for it; keep the browser's own from showing.
              onContextMenu={(e) => e.preventDefault()}
              title={`Go up to ${crumbLabel(data.parent)}`}
              aria-label={`Go up to ${crumbLabel(data.parent)}`}
              className="w-full text-left px-3 py-1.5 text-xs flex items-center gap-2 text-content-muted hover:text-content-secondary hover:bg-tint transition-colors"
            >
              <svg
                className="w-3.5 h-3.5 shrink-0"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={2}
                aria-hidden
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M9 14L4 9l5-5M4 9h10a6 6 0 016 6v5"
                />
              </svg>
              <span>..</span>
            </button>
          )}

          {/* Directories */}
          {data.directories.map((dir) => (
            <button
              key={dir.path}
              onClick={() => browse(dir.path)}
              onKeyDown={(e) => {
                openMenuFromKey(e, { type: 'directory', path: dir.path, name: dir.name });
              }}
              onContextMenu={(e) => {
                if (!onCtxMenu) return;
                e.preventDefault();
                if (trailsKeyMenu()) return;
                onCtxMenu({ type: 'directory', path: dir.path, name: dir.name, ...menuAnchor(e) });
              }}
              className="w-full text-left px-3 py-1.5 text-xs flex items-center gap-2 hover:bg-tint transition-colors"
            >
              <svg
                className="w-3.5 h-3.5 text-warning shrink-0"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={2}
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M2.25 12.75V12A2.25 2.25 0 014.5 9.75h15A2.25 2.25 0 0121.75 12v.75m-8.69-6.44l-2.12-2.12a1.5 1.5 0 00-1.061-.44H4.5A2.25 2.25 0 002.25 6v12a2.25 2.25 0 002.25 2.25h15A2.25 2.25 0 0021.75 18V9a2.25 2.25 0 00-2.25-2.25h-5.379a1.5 1.5 0 01-1.06-.44z"
                />
              </svg>
              <span className="text-content truncate">{dir.name}</span>
            </button>
          ))}

          {/* The new file's name field, after the folders */}
          {fileActions && field?.kind === 'create' && field.dir === data.dir && (
            <NameFieldRow
              key="new-file"
              mode="create"
              initial={field.name}
              onCommit={(name) => commitField(fileActions.create(field.dir, name))}
              onCancel={() => {
                setField(null);
                newFileButtonRef.current?.focus();
              }}
            />
          )}

          {/* Files */}
          {data.files.map((file) => {
            const isActive = file.path === activeFilePath;
            if (fileActions && field?.kind === 'rename' && field.path === file.path) {
              return (
                <NameFieldRow
                  key={file.path}
                  mode="rename"
                  initial={file.name}
                  currentName={file.name}
                  onCommit={(name) => commitField(fileActions.rename(file.path, name), true)}
                  onCancel={() => {
                    setField(null);
                    pendingFocusPathRef.current = file.path;
                    requestAnimationFrame(() => focusPendingRow());
                  }}
                />
              );
            }
            return (
              <button
                data-file-path={file.path}
                key={file.path}
                ref={(el) => {
                  // A row can be both the reveal target and the active file, so
                  // claim each ref independently. An either/or ternary left
                  // activeFileRef null for that row, and the effect above then
                  // had nothing to scroll to for the rest of the session.
                  if (file.path === revealPath) revealFileRef.current = el;
                  if (isActive) activeFileRef.current = el;
                }}
                onClick={(e) => {
                  if (onOpenFileInBackground && isBackgroundOpenClick(e)) {
                    onOpenFileInBackground(file.path);
                  } else {
                    onOpenFile(file.path);
                  }
                }}
                // A middle press would start autoscroll on Windows and Linux.
                onMouseDown={(e) => {
                  if (e.button === 1 && onOpenFileInBackground) e.preventDefault();
                }}
                onAuxClick={(e) => {
                  if (e.button !== 1 || !onOpenFileInBackground) return;
                  e.preventDefault();
                  onOpenFileInBackground(file.path);
                }}
                onContextMenu={(e) => {
                  if (!onCtxMenu) return;
                  e.preventDefault();
                  if (trailsKeyMenu()) return;
                  onCtxMenu({ type: 'file', path: file.path, name: file.name, ...menuAnchor(e) });
                }}
                onKeyDown={(e) => {
                  // The menu exists with the setting off; only F2 and Delete need it.
                  if (openMenuFromKey(e, { type: 'file', path: file.path, name: file.name }))
                    return;
                  if (!fileActions || field) return;
                  if (e.key === 'F2') {
                    e.preventDefault();
                    setField({ kind: 'rename', path: file.path });
                  } else if (
                    (e.key === 'Delete' || (e.key === 'Backspace' && e.metaKey)) &&
                    fileActions.trash
                  ) {
                    e.preventDefault();
                    fileActions.trash(file.path);
                  }
                }}
                className={`w-full text-left px-3 py-1.5 text-xs flex items-center gap-2 transition-colors ${
                  file.path === dupFlashPath ? 'explorer-row-flash ' : ''
                }${
                  isActive
                    ? 'bg-primary-bg text-primary-text font-medium'
                    : file.path === flashPath
                      ? 'bg-tint text-content font-medium'
                      : 'text-content hover:bg-tint'
                }`}
                title={file.path}
              >
                <svg
                  className={`w-3.5 h-3.5 shrink-0 ${isActive ? 'text-primary-text' : 'text-content-muted'}`}
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeWidth={2}
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    d="M19.5 14.25v-2.625a3.375 3.375 0 00-3.375-3.375h-1.5A1.125 1.125 0 0113.5 7.125v-1.5a3.375 3.375 0 00-3.375-3.375H8.25m2.25 0H5.625c-.621 0-1.125.504-1.125 1.125v17.25c0 .621.504 1.125 1.125 1.125h12.75c.621 0 1.125-.504 1.125-1.125V11.25a9 9 0 00-9-9z"
                  />
                </svg>
                <span className="truncate">{file.name}</span>
              </button>
            );
          })}

          {/* Empty state */}
          {data.directories.length === 0 && data.files.length === 0 && (
            <div className="px-3 py-6 text-center text-[10px] text-content-muted">
              No markdown files
            </div>
          )}

          {/* The other files, below the markdown so showing them never moves
              a review file, and opened from the line they appear under. */}
          {otherCount > 0 && (
            <>
              <button
                type="button"
                aria-expanded={otherOpen}
                onClick={() => {
                  const next = !otherOpen;
                  scrollToOtherRef.current = next;
                  setOtherOpen(next);
                  writeOtherFilesOpen(next);
                }}
                className="w-full text-left mt-1 px-3 py-1.5 text-[11px] flex items-center gap-2 text-content-muted hover:text-content-secondary hover:bg-tint transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40"
              >
                <svg
                  className={`w-3.5 h-3.5 shrink-0 transition-transform ${otherOpen ? 'rotate-90' : ''}`}
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeWidth={2}
                  aria-hidden
                >
                  <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
                </svg>
                {otherCount} other {otherCount === 1 ? 'file' : 'files'}
              </button>
              {otherOpen && data.otherFiles!.map((f, i) => renderOtherRow(f, i === 0))}
            </>
          )}
        </div>
      )}
    </div>
  );

  /** Where a row's menu goes: the pointer, or the row's bottom-left for a key press. */
  function menuAnchor(e: React.MouseEvent<HTMLElement>): {
    x: number;
    y: number;
    viaKeyboard?: true;
  } {
    const viaKeyboard = e.nativeEvent.button === -1 || (e.clientX === 0 && e.clientY === 0);
    if (!viaKeyboard) return { x: e.clientX, y: e.clientY };
    const rect = e.currentTarget.getBoundingClientRect();
    return { x: rect.left, y: rect.bottom, viaKeyboard: true };
  }

  /**
   * Shift+F10 and the Menu key open the focused row's menu. They are handled
   * here rather than left to the browser's contextmenu event, which Blink may
   * raise with a pointer position and button 0 (so it can't be told from a
   * click) and which a headless or macOS browser may not raise at all. The
   * menu is anchored to the row's bottom-left with its first item focused. The
   * native event that can follow the key is ignored for a moment.
   */
  function openMenuFromKey(
    e: React.KeyboardEvent<HTMLElement>,
    info: { type: 'file' | 'directory'; path: string; name: string },
  ): boolean {
    const isKey = (e.key === 'F10' && e.shiftKey) || e.key === 'ContextMenu';
    if (!isKey || !onCtxMenu) return false;
    e.preventDefault();
    keyMenuAtRef.current = Date.now();
    const rect = e.currentTarget.getBoundingClientRect();
    onCtxMenu({ ...info, x: rect.left, y: rect.bottom, viaKeyboard: true });
    return true;
  }

  /** A native contextmenu that trails a key-opened menu must not open it again. */
  function trailsKeyMenu(): boolean {
    return Date.now() - keyMenuAtRef.current < 400;
  }

  /** Opens the new-file field in `dir` (the folder on screen), named once, now. */
  function openCreateField(dir: string) {
    const files = dataRef.current?.files ?? [];
    setField({ kind: 'create', dir, name: nextUntitledName(files.map((f) => f.name)) });
  }

  function focusPendingRow() {
    const focus = pendingFocusPathRef.current;
    if (focus === null) return;
    const row = Array.from(
      listRef.current?.querySelectorAll<HTMLElement>('[data-file-path]') ?? [],
    ).find((el) => el.dataset.filePath === focus);
    if (row) {
      pendingFocusPathRef.current = null;
      row.focus();
    }
  }

  /** Runs an action; on success closes the field and re-lists the folder on screen. */
  async function commitField(
    request: Promise<FileActionResult>,
    focusResult = false,
  ): Promise<FileActionResult> {
    const result = await request;
    if (result.ok) {
      setField(null);
      if (focusResult) pendingFocusPathRef.current = result.path;
      const dir = dataRef.current?.dir;
      if (dir) browse(dir);
    }
    return result;
  }

  function renderOtherRow(file: { name: string; path: string }, first: boolean) {
    return (
      <button
        key={file.path}
        ref={first ? firstOtherRef : undefined}
        type="button"
        onClick={(e) => {
          if (isBackgroundOpenClick(e)) return;
          // Enter on a button fires a click with detail 0: anchor
          // the menu to the row instead of the (absent) pointer.
          const viaKeyboard = e.detail === 0;
          const rect = e.currentTarget.getBoundingClientRect();
          onActivateOtherFile?.(
            {
              type: 'other',
              path: file.path,
              name: file.name,
              x: viaKeyboard ? rect.left : e.clientX,
              y: viaKeyboard ? rect.bottom : e.clientY,
            },
            viaKeyboard,
          );
        }}
        // A middle press would start autoscroll on Windows and Linux.
        onMouseDown={(e) => {
          if (e.button === 1) e.preventDefault();
        }}
        onAuxClick={(e) => {
          if (e.button === 1) e.preventDefault();
        }}
        onContextMenu={(e) => {
          if (!onCtxMenu) return;
          e.preventDefault();
          onCtxMenu({
            type: 'other',
            path: file.path,
            name: file.name,
            x: e.clientX,
            y: e.clientY,
          });
        }}
        className="w-full text-left px-3 py-1.5 text-xs flex items-center gap-2 text-content-muted hover:bg-tint hover:text-content-secondary focus-visible:bg-tint focus-visible:text-content-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40 transition-colors"
        title={file.path}
        aria-label={otherFileHint ? `${file.name}, ${otherFileHint}` : file.name}
      >
        <svg
          className="w-3.5 h-3.5 shrink-0"
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
          strokeWidth={1.75}
        >
          <path strokeLinecap="round" strokeLinejoin="round" d={otherFileIcon(file.name)} />
        </svg>
        <span className="truncate">{file.name}</span>
      </button>
    );
  }
}

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg|bmp|tiff?|heic|avif|ico)$/i;
const TABLE_EXT = /\.(csv|tsv|xlsx?|numbers|ods)$/i;
const CODE_EXT =
  /\.(json|ya?ml|toml|xml|html?|css|js|jsx|ts|tsx|mjs|cjs|py|rb|go|rs|java|kt|swift|sh|zsh|sql|ini|env)$/i;
const TEXT_EXT = /\.(txt|log|rtf|docx?|pages|pdf)$/i;

/** A line icon for a non-markdown file's kind: image, table, code, text, or a plain page. */
function otherFileIcon(name: string): string {
  if (IMAGE_EXT.test(name))
    return 'M3.75 5.25h16.5v13.5H3.75zM3.75 15.75l4.5-4.5 3.75 3.75 2.25-2.25 6 6M15 9.375a1.125 1.125 0 11-2.25 0 1.125 1.125 0 012.25 0z';
  if (TABLE_EXT.test(name))
    return 'M3.75 5.25h16.5v13.5H3.75zM3.75 9.75h16.5M3.75 14.25h16.5M9.75 9.75v9';
  if (CODE_EXT.test(name))
    return 'M8.25 8.25L4.5 12l3.75 3.75M15.75 8.25L19.5 12l-3.75 3.75M13.5 6l-3 12';
  if (TEXT_EXT.test(name))
    return 'M6.75 3.75h6.75l4.5 4.5v12H6.75zM13.5 3.75v4.5h4.5M9.75 12h4.5M9.75 15h4.5M9.75 18h2.25';
  return 'M6.75 3.75h6.75l4.5 4.5v12H6.75zM13.5 3.75v4.5h4.5';
}
