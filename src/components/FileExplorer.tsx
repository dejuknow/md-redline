import { StarIcon } from './icons';
import { useState, useEffect, useLayoutEffect, useCallback, useMemo, useRef } from 'react';
import { flushSync } from 'react-dom';
import { getApiErrorMessage, readJsonResponse, type ApiErrorPayload } from '../lib/http';
import { getParentDir, getPathBasename } from '../lib/path-utils';
import { isBackgroundOpenClick } from '../lib/platform';
import { nameStemRange, nextUntitledName, normalizeNewName } from '../lib/file-actions';
import type { FileActionResult } from '../lib/file-actions';
import { AccessRequest } from './AccessRequest';
import { ExplorerPath } from './ExplorerPath';
import { usePageVisible } from '../hooks/usePageVisible';

interface BrowseResult {
  dir: string;
  parent: string | null;
  /** The folders above `dir` the explorer may go to, outermost first. */
  ancestors?: string[];
  directories: { name: string; path: string }[];
  files: { name: string; path: string }[];
  /** Files that are not markdown. Absent from an older server. */
  otherFiles?: { name: string; path: string }[];
  /** What the folder's own stamp was at this listing, or null when it was still
   *  changing (server/folder-stamp.ts). Absent from an older server. */
  stamp?: string | null;
}

/** `missing`: with a 404, the folder is gone, not only unreadable. */
type BrowseResponse = BrowseResult & ApiErrorPayload & { missing?: boolean };

/**
 * A folder expanded in place: its listing, the root listing generation it was
 * fetched under (`gen`), and the reveal the root listing was fetched for at
 * the time (`tag`). A listing whose `gen` is behind the root's is shown until
 * its refresh lands.
 */
type ChildListing =
  | { status: 'loading'; gen: number; tag: number | null; since: number }
  | { status: 'ok'; data: BrowseResult; gen: number; tag: number | null }
  | { status: 'error'; message: string; gen: number; tag: number | null };

/** Which folders are expanded in place, kept above the panel since it unmounts when hidden. */
export interface ExplorerTreeMemory {
  expanded: string[];
  /** Expanded folders whose "N other files" line is open. */
  otherOpen: string[];
}

/** Indent per level below the folder on screen. */
const INDENT_PX = 12;
/** The chevron's column on a folder row; files beside folders leave it blank. */
const CHEVRON_PX = 16;
const BASE_PAD_PX = 6;
/** A row's icon and the gap after it: where a file's name starts. */
const ICON_COLUMN_PX = 22;

/** The "N other files" line: plain words in the file-name column, no chevron,
 *  so it never reads as a folder. */
const OTHER_LINE_CLASS =
  'w-full text-left pr-3 py-1.5 text-[11px] truncate text-content-muted hover:text-content-secondary hover:bg-tint transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40';

function otherFilesLabel(open: boolean, count: number): string {
  return `${open ? 'Hide' : 'Show'} ${count} other ${count === 1 ? 'file' : 'files'}`;
}

/** Left padding of a row `depth` levels below the folder on screen. */
function rowPad(depth: number, withGutter: boolean): number {
  // A folder with no subfolders keeps the plain 12px.
  if (depth === 0 && !withGutter) return 12;
  return BASE_PAD_PX + depth * INDENT_PX + (withGutter ? CHEVRON_PX : 0);
}

/** The tree key of the `..` row; every other row's key is its path, which is
 *  absolute, so no path takes these. */
const UP_ROW_KEY = 'up:';
/** The tree key of the "N other files" line of `dir`. */
function otherLineKey(dir: string): string {
  return `others:${dir}`;
}

/** Keys the tree takes on a row, pressed with no modifier. */
const TREE_KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End']);

/** The tree's rows, in the order they show. */
function treeRows(list: HTMLElement | null): HTMLElement[] {
  return Array.from(list?.querySelectorAll<HTMLElement>('[role="treeitem"]') ?? []);
}

/** Props every tree row carries: its key, the row it sits under, and where it sits. */
function treeItemProps(
  key: string,
  parent: string | undefined,
  level: number,
  pos: number,
  size: number,
  tabStop: string | null,
) {
  return {
    role: 'treeitem',
    'data-tree-key': key,
    'data-tree-parent': parent,
    'aria-level': level,
    'aria-posinset': pos,
    'aria-setsize': size,
    tabIndex: key === tabStop ? 0 : -1,
  } as const;
}

/**
 * The folders from just below `root` down to `dir`, outermost first, or null
 * when `dir` is not strictly inside `root`.
 */
function foldersBelow(root: string, dir: string): string[] | null {
  const chain: string[] = [];
  let d = dir;
  for (let i = 0; i < 256 && d && d !== root; i++) {
    chain.unshift(d);
    const up = getParentDir(d);
    if (up === d) return null;
    d = up;
  }
  return d === root && chain.length > 0 ? chain : null;
}

const LOADING_INDICATOR_DELAY_MS = 300;

/** How often the server is asked which folders on screen changed (#445). */
const QUIET_PROBE_MS = 400;
/** How often a folder on screen is listed again when that can't be told (#440). */
const QUIET_RELIST_MS = 2000;
/** How often it is when it can: some disks keep no time, or a coarse one, for
 *  when a folder changed. */
const QUIET_SAFETY_MS = 10_000;
/** A quiet re-list that takes longer is given up, so the next folder gets its turn. */
const QUIET_RELIST_TIMEOUT_MS = 5000;
/** The server answers that sooner, with what it has (STAMP_WAIT_MS). */
const QUIET_PROBE_TIMEOUT_MS = 1000;
/** The most folders asked about at once, the server's own limit. */
const MAX_STAMPED_DIRS = 500;

/**
 * The root listing count (`rootGenRef`) each root listing belongs to; a quiet
 * re-list's listing keeps the count of the one it replaced. Requests and the
 * scroll compare the count of the listing on screen (`genOf(data)`), not
 * `rootGenRef`, which a listing bumps before it renders: a render that commits
 * in between must not take the new count for the rows it shows.
 */
const LISTING_GEN = new WeakMap<BrowseResult, number>();
function genOf(listing: BrowseResult | null | undefined): number {
  return listing ? (LISTING_GEN.get(listing) ?? 0) : 0;
}

/** Whether two listings of a folder would draw the same rows. */
function sameListing(a: BrowseResult, b: BrowseResult): boolean {
  const key = (l: BrowseResult) =>
    JSON.stringify([
      l.dir,
      l.parent,
      l.ancestors ?? null,
      l.directories,
      l.files,
      l.otherFiles ?? null,
    ]);
  return key(a) === key(b);
}

const okListing = (entry: ChildListing | undefined) =>
  entry?.status === 'ok' ? entry.data : undefined;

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

/**
 * What the panel took from the app and was still holding when it unmounted: a
 * rename or flash waiting for its reveal (`nonce`; a later one drops it), and a
 * New file waiting for its folder's listing, dropped once the app has moved the
 * panel on from where it was then.
 */
export interface ExplorerPendingRequests {
  rename: { path: string; nonce: number } | null;
  flash: { path: string; nonce: number } | null;
  create: {
    dir: string;
    inPlace: boolean;
    placed: Pick<ExplorerMemory, 'placement' | 'revealNonce'>;
  } | null;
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
  /** Tells the reader what went wrong when the name field is no longer there to. */
  failed: (message: string) => void;
  /** Delete key on a focused row: App confirms and trashes. Absent where the host can't trash (Windows). */
  trash?: (path: string) => void;
}

type FileActionFailure = Extract<FileActionResult, { ok: false }>;

/**
 * What the reader is told when the name field that asked is no longer there to
 * show its error (#454). A lost answer leaves open whether the file was made.
 */
function unseenFailure(kind: NameField['kind'], name: string, failure: FileActionFailure): string {
  const what = failure.uncertain
    ? `${name} may not have been ${kind}d.`
    : `Couldn't ${kind} ${name}.`;
  return `${what} ${failure.error}`;
}

/** `id` tells one opening of the field from the next, so each gets a row of its own. */
type NameField = { id: number } & (
  | { kind: 'create'; dir: string; name: string }
  | { kind: 'rename'; path: string }
);

const FILE_ICON_PATH =
  'M19.5 14.25v-2.625a3.375 3.375 0 00-3.375-3.375h-1.5A1.125 1.125 0 0113.5 7.125v-1.5a3.375 3.375 0 00-3.375-3.375H8.25m2.25 0H5.625c-.621 0-1.125.504-1.125 1.125v17.25c0 .621.504 1.125 1.125 1.125h12.75c.621 0 1.125-.504 1.125-1.125V11.25a9 9 0 00-9-9z';

/** A row that looks like a file row but holds the name field. */
function NameFieldRow({
  initial,
  mode,
  currentName,
  pad = 12,
  onCommit,
  onUnseenFailure,
  onCancel,
}: {
  initial: string;
  /** Left padding, so the field sits where its row did. */
  pad?: number;
  mode: 'create' | 'rename';
  currentName?: string;
  onCommit: (name: string) => Promise<FileActionResult>;
  /** The request failed once this row had gone, with nowhere left to say so. */
  onUnseenFailure: (failure: FileActionFailure, name: string) => void;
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
    const input = inputRef.current;
    if (!input) {
      onUnseenFailure(result, normalizeNewName(name) ?? name);
      return;
    }
    setPending(false);
    setError(result.error);
    input.focus();
  };

  return (
    <div>
      <div
        className="w-full pr-3 py-1.5 text-xs flex items-center gap-2"
        style={{ paddingLeft: pad }}
      >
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
          className="pr-3 pb-1 text-[11px] leading-snug text-danger-text"
          style={{ paddingLeft: pad + 22 }}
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
  /** Favorites get a small filled star at the end of their row. */
  isFavorite?: (path: string) => boolean;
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
  /** Which folders were left expanded in place. */
  treeMemory?: () => ExplorerTreeMemory | null;
  /** Reports each change to the expanded folders. */
  onTreeChange?: (tree: ExplorerTreeMemory) => void;
  /** A rename, flash or New file still waiting when the panel last unmounted. */
  pendingRequests?: () => ExplorerPendingRequests | null;
  /** Reports what is still waiting at unmount, and null once taken back. */
  onPendingRequests?: (pending: ExplorerPendingRequests | null) => void;
  /** New file and rename from the explorer, plus the Delete key. Absent: the feature is off. */
  fileActions?: ExplorerFileActions;
  /** Bumped by the app after an action made elsewhere: re-lists the folder on screen. */
  listingNonce?: number;
  /** Start the name field on this file once a listing containing it lands. */
  renameRequest?: { path: string; nonce: number } | null;
  /** Start the new-file field in this folder (browsing to it first). With
   *  `inPlace`, a folder whose row is on screen opens in place instead. */
  createRequest?: { dir: string; nonce: number; inPlace?: boolean } | null;
  /** The folder on screen while it is deleted, else null: nothing can be made in it. */
  onFolderGone?: (dir: string | null) => void;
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
  isFavorite,
  onActivateOtherFile,
  otherFileHint,
  hideHeader,
  onTrustFolder,
  trustPending,
  grantNonce = 0,
  grantedDir = null,
  memory,
  onRemember,
  treeMemory,
  onTreeChange,
  pendingRequests,
  onPendingRequests,
  fileActions,
  listingNonce = 0,
  renameRequest = null,
  createRequest = null,
  onFolderGone,
  flashRequest = null,
}: Props) {
  const [data, setData] = useState<BrowseResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorKind, setErrorKind] = useState<'access-denied' | 'generic' | null>(null);
  const [accessDeniedDir, setAccessDeniedDir] = useState<string | null>(null);
  // The folder on screen was deleted (#446): its listing is kept for the path
  // above it, and for the folder coming back, but not shown.
  const [goneDir, setGoneDir] = useState<string | null>(null);
  const isGone = data !== null && data.dir === goneDir;
  const goneShown = isGone ? goneDir : null;
  useEffect(() => {
    onFolderGone?.(goneShown);
    return () => onFolderGone?.(null);
  }, [goneShown, onFolderGone]);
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
  const fieldIdRef = useRef(0);
  const [dupFlashPath, setDupFlashPath] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  // The tree is one Tab stop: the row last focused or clicked, else the
  // nearest of its folders still showing, else the open file, else the first
  // row. `lastRowRef` holds that row's key and its folders' keys, innermost first.
  const [tabStop, setTabStop] = useState<string | null>(null);
  const lastRowRef = useRef<{ key: string; above: string[] } | null>(null);
  // The row that has focus, so one that leaves the list while focused (going
  // into a folder, the folder on screen re-listed) hands the focus on.
  const focusedRowRef = useRef<HTMLElement | null>(null);
  // A create, rename or flash request waits for the first listing that lands
  // after it (`afterGen` is the count of the root listing on screen when it
  // arrived, `genOf`), then is
  // served if that listing is its folder or has its file, and dropped either
  // way. A create is also dropped when a listing fails (`failsAfter`). Only a
  // real listing counts, never a quiet re-list (#440), which keeps the count.
  const pendingCreateDirRef = useRef<{
    dir: string;
    afterGen: number;
    failsAfter: number;
    /** Where the app had put the panel when it was asked for. */
    placed: { placement: number; revealNonce: number };
  } | null>(null);
  // A create asked from a folder row: the folder opens in place and the field
  // opens in it once its listing lands, dropped if it fails, the row goes, or
  // the reader closes the folder. The effect that waits runs once before the
  // open or re-list has rendered: `opened` says the folder has been seen open,
  // and `seen` is the listing entry from before, which never counts.
  const pendingCreateInPlaceRef = useRef<{
    dir: string;
    opened: boolean;
    seen: ChildListing | undefined;
    placed: { placement: number; revealNonce: number };
  } | null>(null);
  const failedListingsRef = useRef(0);
  const newFileButtonRef = useRef<HTMLButtonElement | null>(null);
  // A row to focus once it shows (after a rename or create, or a cancelled
  // field), with the count of the root listing on screen when it was asked.
  const pendingFocusRef = useRef<{ path: string; afterGen: number; failsAt: number } | null>(null);
  // The folder row last pressed while it held a new-file field.
  const fieldPressRowRef = useRef<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  // The listing on its way, to ask for again on a refresh instead of cancelling it.
  const inflightRef = useRef<{
    dir?: string;
    forRevealNonce?: number;
    onFail?: () => void;
  } | null>(null);
  // The listing last asked for, to ask for again when it failed with none on screen.
  const lastAskedRef = useRef<{ dir?: string; forRevealNonce?: number } | null>(null);
  // Counts root listings; an expanded folder fetched under an older one is stale.
  const rootGenRef = useRef(0);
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
    inflightRef.current = { dir, forRevealNonce, onFail };
    lastAskedRef.current = { dir, forRevealNonce };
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
    let missing = false;
    try {
      const params = dir ? `?dir=${encodeURIComponent(dir)}` : '';
      const res = await fetch(`/api/browse${params}`, { signal: controller.signal });
      const result = await readJsonResponse<BrowseResponse>(res);
      if (!res.ok || !result) {
        missing = result?.missing === true;
        if (!dir && typeof result?.dir === 'string') {
          refusedDir = result.dir;
          startFolderRefusedRef.current = true;
        }
        throw new Error(getApiErrorMessage(res, result, 'Failed to browse'));
      }
      // A later browse owns the panel now, even if this one's body was read.
      if (abortRef.current !== controller) return;
      rootGenRef.current++;
      LISTING_GEN.set(result, rootGenRef.current);
      setData(result);
      setGoneDir(null);
      dataRevealNonceRef.current = forRevealNonce ?? null;
      rememberRef.current?.({ dir: result.dir, ...placed });
    } catch (err) {
      if (controller.signal.aborted || abortRef.current !== controller) return;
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
      // Not a folder gone to that was missing: the one on screen may still be there.
      if (missing && dir && dataRef.current?.dir === dir) {
        setGoneDir(dir);
        // Its row went with the list; left open it would hold up the re-list.
        setField(null);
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
      if (abortRef.current === controller) {
        inflightRef.current = null;
        if (!controller.signal.aborted) setLoading(false);
      }
    }
  }, []);

  /**
   * Lists the folder on screen again, or, while a listing is on its way, asks
   * for that one again, so a refresh never cancels a reveal's or a
   * navigation's listing.
   */
  const refreshRoot = useCallback(() => {
    const going = inflightRef.current;
    if (going) {
      browse(going.dir, going.forRevealNonce, going.onFail);
      return;
    }
    const shown = dataRef.current;
    const failed = lastAskedRef.current;
    if (shown) browse(shown.dir, dataRevealNonceRef.current ?? undefined);
    else if (failed) browse(failed.dir, failed.forRevealNonce);
  }, [browse]);

  // ── Folders expanded in place ──────────────────────────────────────────
  const scrollToChildOtherRef = useRef<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(
    () => new Set(treeMemory?.()?.expanded ?? []),
  );
  const [childOtherOpen, setChildOtherOpen] = useState<Set<string>>(
    () => new Set(treeMemory?.()?.otherOpen ?? []),
  );
  const [childListings, setChildListings] = useState<Record<string, ChildListing>>({});
  // The latest request per folder; an answer to an older one is dropped.
  const childRequestRef = useRef(new Map<string, { seq: number; gen: number }>());
  const childSeqRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const treeChangeRef = useRef(onTreeChange);
  treeChangeRef.current = onTreeChange;
  useEffect(() => {
    treeChangeRef.current?.({ expanded: [...expanded], otherOpen: [...childOtherOpen] });
  }, [expanded, childOtherOpen]);

  const loadChild = useCallback(async (dir: string, gen: number, tag: number | null) => {
    const seq = ++childSeqRef.current;
    childRequestRef.current.set(dir, { seq, gen });
    setChildListings((prev) =>
      prev[dir]
        ? prev
        : { ...prev, [dir]: { status: 'loading', gen: -1, tag: null, since: Date.now() } },
    );
    let next: ChildListing;
    try {
      const res = await fetch(`/api/browse?dir=${encodeURIComponent(dir)}`);
      const result = await readJsonResponse<BrowseResponse>(res);
      if (res.ok && result) {
        next = { status: 'ok', data: result, gen, tag };
      } else {
        const message =
          res.status === 403
            ? 'No access to this folder'
            : getApiErrorMessage(res, result, 'Could not list this folder');
        next = { status: 'error', message, gen, tag };
      }
    } catch {
      next = { status: 'error', message: 'Could not list this folder', gen, tag };
    }
    if (!mountedRef.current || childRequestRef.current.get(dir)?.seq !== seq) return;
    childRequestRef.current.delete(dir);
    setChildListings((prev) => ({ ...prev, [dir]: next }));
  }, []);

  /** Calls `visit` for each expanded folder whose row is on screen, outermost first. */
  const forEachShownExpanded = useCallback(
    (visit: (dir: string) => void) => {
      if (!data) return;
      const walk = (dirs: { path: string }[]) => {
        for (const d of dirs) {
          if (!expanded.has(d.path)) continue;
          visit(d.path);
          const entry = childListings[d.path];
          if (entry?.status === 'ok') walk(entry.data.directories);
        }
      };
      walk(data.directories);
    },
    [data, expanded, childListings],
  );

  // The one place expanded folders are listed: each one on screen is fetched
  // once per root listing (a navigation, a refresh, a reveal), as it comes
  // into view, tagged with the reveal that root listing was fetched for.
  useEffect(() => {
    const gen = rootGenRef.current;
    const tag = dataRevealNonceRef.current;
    forEachShownExpanded((dir) => {
      if (childListings[dir]?.gen === gen) return;
      if (childRequestRef.current.get(dir)?.gen === gen) return;
      void loadChild(dir, gen, tag);
    });
  }, [forEachShownExpanded, childListings, loadChild]);

  // "Loading…" under an expanded folder only once its own first listing has
  // taken LOADING_INDICATOR_DELAY_MS; a re-render is asked for at the next
  // such moment.
  const [loadingTick, setLoadingTick] = useState(0);
  let nextSlowAt = Infinity;
  forEachShownExpanded((dir) => {
    const entry = childListings[dir];
    if (entry?.status !== 'loading') return;
    const at = entry.since + LOADING_INDICATOR_DELAY_MS;
    if (at > Date.now()) nextSlowAt = Math.min(nextSlowAt, at);
  });
  useEffect(() => {
    if (nextSlowAt === Infinity) return;
    const timer = window.setTimeout(
      () => setLoadingTick((n) => n + 1),
      // A margin, so the render it asks for is past the moment, not a hair before.
      Math.max(0, nextSlowAt - Date.now()) + 5,
    );
    return () => window.clearTimeout(timer);
  }, [nextSlowAt, loadingTick]);

  // ── Quiet re-list (#440) ───────────────────────────────────────────────
  // Files an agent adds, removes or renames show up without a refresh: while
  // the panel is mounted and the page visible, the server is asked every
  // QUIET_PROBE_MS which of the folders shown (the one on screen and every open
  // one) changed since their listing, and those are listed again, one at a
  // time; a listing is swapped in only when it differs. A quiet listing is not a
  // listing landing: it never bumps `rootGenRef` or a child's `gen` and `tag`,
  // so reveals, pending requests and the scroll to the active file do not see
  // it. It stays out of the way of real listings (a folder whose own listing
  // is on its way is skipped, and an answer that lands after the panel moved
  // is dropped) and of the name field (no sweep while it is open). A folder
  // whose quiet listing fails is asked again less and less often.
  const pageVisible = usePageVisible();
  const quietRef = useRef({ field, forEachShownExpanded, childListings, activeFilePath, isGone });
  quietRef.current = { field, forEachShownExpanded, childListings, activeFilePath, isGone };
  const wasHiddenRef = useRef(false);
  // The first fully visible row before a quiet swap, kept where it was after
  // it (WebKit has no CSS scroll anchoring), for the listing that swap set.
  // Several rows, so one the swap removes (the anchor itself deleted or
  // renamed) still leaves another to measure by. The measurement serves every
  // quiet listing set before the next render, and is dropped at the first
  // render of the tree that has none of them (a swap that turned out to
  // change nothing, or one a real listing replaced). While it waits, the
  // browser's own scroll anchoring (Chromium's) is off on the list, so the
  // two do not fight; real listings keep it.
  const anchorRef = useRef<{
    rows: { key: string; offset: number }[];
    scrollTop: number;
    at: number;
    listings: Set<BrowseResult>;
  } | null>(null);
  const releaseAnchor = useCallback(() => {
    anchorRef.current = null;
    listRef.current?.style.removeProperty('overflow-anchor');
  }, []);
  const captureAnchor = useCallback(
    (listing: BrowseResult) => {
      const pending = anchorRef.current;
      // Another quiet listing before the render: one measurement serves both.
      if (pending && performance.now() - pending.at < 100) {
        pending.listings.add(listing);
        return;
      }
      releaseAnchor();
      const list = listRef.current;
      // At the top, a new first row should show, as the browser would do.
      if (!list || list.scrollTop <= 0) return;
      const box = list.getBoundingClientRect();
      const rows = Array.from(
        list.querySelectorAll<HTMLElement>('[role="treeitem"][data-tree-key]'),
      )
        .map((r) => ({ key: r.dataset.treeKey!, offset: r.getBoundingClientRect().top - box.top }))
        .filter((r) => r.offset >= 0 && r.offset < box.height)
        .slice(0, 8);
      if (rows.length === 0) return;
      anchorRef.current = {
        rows,
        scrollTop: list.scrollTop,
        at: performance.now(),
        listings: new Set([listing]),
      };
      list.style.setProperty('overflow-anchor', 'none');
      // A swap that never renders (it changed nothing after all) must not
      // leave the browser's own anchoring off.
      const anchor = anchorRef.current;
      window.setTimeout(() => {
        if (anchorRef.current === anchor) releaseAnchor();
      }, 1000);
    },
    [releaseAnchor],
  );
  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    if (!anchor) return;
    const landed =
      (data !== null && anchor.listings.has(data)) ||
      Object.values(childListings).some((e) => e.status === 'ok' && anchor.listings.has(e.data));
    releaseAnchor();
    if (!landed) return;
    const list = listRef.current;
    // Scrolled since it was measured (a wheel, a key, a smooth scroll still
    // running): the reader is moving the list, so it is left alone.
    if (!list || list.scrollTop !== anchor.scrollTop) return;
    const byKey = new Map(
      Array.from(list.querySelectorAll<HTMLElement>('[role="treeitem"][data-tree-key]')).map(
        (r) => [r.dataset.treeKey!, r],
      ),
    );
    const kept = anchor.rows.find((r) => byKey.has(r.key));
    if (!kept) return;
    const shift =
      byKey.get(kept.key)!.getBoundingClientRect().top -
      list.getBoundingClientRect().top -
      kept.offset;
    if (shift !== 0) list.scrollTo({ top: list.scrollTop + shift });
  }, [data, childListings, releaseAnchor]);

  useEffect(() => {
    if (!pageVisible) {
      wasHiddenRef.current = true;
      return;
    }
    const returning = wasHiddenRef.current;
    wasHiddenRef.current = false;
    const sweep = new AbortController();
    let timer: number | undefined;
    const busy = () => sweep.signal.aborted || quietRef.current.field !== null;
    // A folder whose quiet listing failed (deleted, refused, too slow) waits
    // 1, 3, 7… sweeps before it is asked again, at most about a minute.
    // A real listing of it landing since (a new listing object on screen)
    // ends the wait.
    // A sweep is every QUIET_RELIST_MS, however often the stamps are asked.
    // (Times here are of a clock that is never set back.)
    let sweepNo = 0;
    let sweptAt = performance.now();
    const failing = new Map<string, { fails: number; nextSweep: number; seen: unknown }>();
    const onScreen = (dir: string): object | null | undefined =>
      dir === dataRef.current?.dir ? dataRef.current : quietRef.current.childListings[dir];
    const waiting = (dir: string) => {
      const f = failing.get(dir);
      if (!f) return false;
      if (onScreen(dir) !== f.seen) {
        failing.delete(dir);
        return false;
      }
      return f.nextSweep > sweepNo;
    };
    const outcome = (dir: string, ok: boolean) => {
      if (ok) {
        failing.delete(dir);
        return;
      }
      const fails = (failing.get(dir)?.fails ?? 0) + 1;
      failing.set(dir, {
        fails,
        nextSweep: sweepNo + Math.min(2 ** fails, 30),
        seen: onScreen(dir),
      });
    };
    const shown = (): string[] => {
      const root = dataRef.current;
      if (!root) return [];
      const dirs = [root.dir];
      if (!quietRef.current.isGone) quietRef.current.forEachShownExpanded((d) => dirs.push(d));
      return dirs;
    };
    // Each listing on screen as last confirmed: one that came again unchanged
    // is not swapped in, and brings a stamp of its own.
    const confirmed = new WeakMap<object, { stamp: BrowseResult['stamp']; at: number }>();
    const confirm = (seen: object | null | undefined, stamp: BrowseResult['stamp']) => {
      const entry = { stamp, at: performance.now() };
      if (seen) confirmed.set(seen, entry);
      return entry;
    };
    const listed = (dir: string) => {
      const seen = onScreen(dir);
      const known = seen && confirmed.get(seen);
      if (known) return known;
      const listing =
        dir === dataRef.current?.dir
          ? dataRef.current
          : okListing(quietRef.current.childListings[dir]);
      return confirm(seen, listing?.stamp);
    };
    // Null for any failure: what is on screen stays. A 404 gives its body, which
    // says whether the folder is gone.
    const fetchQuiet = async <T,>(
      url: string,
      wait: number,
      init?: RequestInit,
    ): Promise<T | null> => {
      const request = new AbortController();
      const stop = () => request.abort();
      sweep.signal.addEventListener('abort', stop);
      const deadline = window.setTimeout(stop, wait);
      // A stalled request ends at the deadline even if the fetch never does.
      const aborted = new Promise<never>((_, reject) =>
        request.signal.addEventListener('abort', () => reject(new Error('aborted')), {
          once: true,
        }),
      );
      aborted.catch(() => {});
      try {
        const res = await Promise.race([
          fetch(url, { ...init, signal: request.signal, cache: 'no-store' }),
          aborted,
        ]);
        const result = await Promise.race([readJsonResponse<T>(res), aborted]);
        return res.ok || res.status === 404 ? (result ?? null) : null;
      } catch {
        return null;
      } finally {
        window.clearTimeout(deadline);
        sweep.signal.removeEventListener('abort', stop);
      }
    };
    const listQuiet = async (dir: string) => {
      const result = await fetchQuiet<BrowseResponse>(
        `/api/browse?dir=${encodeURIComponent(dir)}`,
        QUIET_RELIST_TIMEOUT_MS,
      );
      if (result?.missing) return 'gone';
      return result?.dir === dir ? result : null;
    };
    /** The stamps of `dirs` now, or null when the server does not say. */
    const askStamps = async (dirs: string[]) => {
      const answer = await fetchQuiet<{ stamps?: Record<string, string | null> }>(
        '/api/browse/stamps',
        QUIET_PROBE_TIMEOUT_MS,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ dirs }),
        },
      );
      return answer?.stamps ?? null;
    };
    /** The folders `before` lists and `next` does not. */
    const goneFolders = (before: BrowseResult, next: BrowseResult) => {
      const kept = new Set(next.directories.map((d) => d.path));
      return before.directories.map((d) => d.path).filter((p) => !kept.has(p));
    };
    /**
     * `gone` and every folder under them, by the listings' own paths (never a
     * separator): one a listing below lists, or one whose own listing names
     * a folder below as its parent, so a folder whose listing failed does not
     * hide the ones under it.
     */
    const subtree = (listings: Record<string, ChildListing>, gone: string[]) => {
      const out = new Set(gone);
      for (let grew = true; grew; ) {
        grew = false;
        for (const [p, e] of Object.entries(listings)) {
          const below = out.has(p)
            ? e.status === 'ok'
              ? e.data.directories.map((d) => d.path).filter((d) => !out.has(d))
              : []
            : e.status === 'ok' && e.data.parent && out.has(e.data.parent)
              ? [p]
              : [];
          for (const d of below) out.add(d);
          if (below.length > 0) grew = true;
        }
      }
      return out;
    };
    /**
     * Forgets the listings of folders a quiet listing dropped (and of every
     * folder under them), so one deleted and made again is listed afresh,
     * not shown with its old rows. Pure; the listings still on their way for
     * them are dropped by `forgetRequests` when the swap is decided.
     */
    const pruneGone = (prev: Record<string, ChildListing>, gone: string[]) => {
      if (gone.length === 0) return prev;
      const drop = subtree(prev, gone);
      if (!Object.keys(prev).some((p) => drop.has(p))) return prev;
      const out: Record<string, ChildListing> = {};
      for (const [p, e] of Object.entries(prev)) if (!drop.has(p)) out[p] = e;
      return out;
    };
    const forgetRequests = (gone: string[]) => {
      if (gone.length === 0) return;
      for (const p of subtree(quietRef.current.childListings, gone)) {
        childRequestRef.current.delete(p);
      }
    };
    /**
     * Lists again the folders whose stamp says they changed, on a sweep those
     * it can't tell about too, or `all`. False when the server gave no stamps.
     */
    const relist = async (all: boolean): Promise<boolean> => {
      const dirs = shown();
      const stamped = all ? [] : dirs.filter((d) => listed(d).stamp !== undefined && !waiting(d));
      const compared = new Map(stamped.map((d) => [d, onScreen(d)]));
      const stamps =
        stamped.length > 0 && !busy() ? await askStamps(stamped.slice(0, MAX_STAMPED_DIRS)) : null;
      const told = all || stamps !== null;
      // (After the wait, which can outlast the time to the next sweep.)
      const sweeping = all || performance.now() - sweptAt >= QUIET_RELIST_MS;
      if (sweeping) sweepNo++;
      const due = (dir: string) => {
        if (all) return true;
        // Looked for on each sweep, in case it comes back.
        if (quietRef.current.isGone) return sweeping;
        const { stamp, at } = listed(dir);
        // Says nothing about a listing that landed since it was asked.
        const now = compared.get(dir) === onScreen(dir) ? stamps?.[dir] : undefined;
        if (stamp === undefined || now === undefined) return sweeping;
        return stamp === null || now !== stamp || performance.now() - at >= QUIET_SAFETY_MS;
      };
      for (const dir of dirs) {
        if (busy()) return told;
        const root = dataRef.current;
        if (!root) return told;
        if (waiting(dir) || !due(dir)) continue;
        const gen = rootGenRef.current;
        const fails = failedListingsRef.current;
        if (dir === root.dir) {
          if (inflightRef.current) continue;
          const asked = dataRef.current;
          const result = await listQuiet(dir);
          if (busy()) return told;
          const now = dataRef.current;
          // The panel moved on, or a real listing started, failed or landed
          // since: it owns the panel, and this answer counts for nothing.
          if (
            !now ||
            now !== asked ||
            rootGenRef.current !== gen ||
            inflightRef.current ||
            failedListingsRef.current !== fails
          ) {
            continue;
          }
          outcome(dir, result !== null);
          if (!result) continue;
          setGoneDir(result === 'gone' ? dir : null);
          if (result === 'gone') continue;
          if (sameListing(now, result)) {
            confirm(now, result.stamp);
            continue;
          }
          captureAnchor(result);
          LISTING_GEN.set(result, genOf(now));
          // Functional: a failed browse may have queued a cleared listing
          // that has not rendered yet, and must win.
          setData((prev) => (prev === now ? result : prev));
          // Not tied to the swap: if a real listing replaced it, the folders
          // forgotten are listed afresh, which costs a request and no more.
          const gone = goneFolders(now, result);
          if (gone.length > 0) {
            forgetRequests(gone);
            setChildListings((prev) => pruneGone(prev, gone));
          }
          continue;
        }
        const entry = quietRef.current.childListings[dir];
        if (!entry || entry.status === 'loading' || childRequestRef.current.has(dir)) continue;
        // Closed while the stamps were asked: a slow one would hold up the rest.
        if (!shown().includes(dir)) continue;
        const result = await listQuiet(dir);
        if (busy()) return told;
        // Still the same listing, and the folder still shown (not closed, nor
        // under a folder that closed or dropped it), with no real listing of
        // it since: otherwise this answer counts for nothing.
        if (
          rootGenRef.current !== gen ||
          childRequestRef.current.has(dir) ||
          quietRef.current.childListings[dir] !== entry ||
          !shown().includes(dir)
        ) {
          continue;
        }
        // An open folder that is gone leaves with its parent's listing.
        if (result === 'gone' || !result) {
          outcome(dir, false);
          continue;
        }
        outcome(dir, true);
        if (entry.status === 'ok' && sameListing(entry.data, result)) {
          confirm(entry, result.stamp);
          continue;
        }
        captureAnchor(result);
        // A folder on the way to the active file that failed to list and now
        // lists: a scroll still owed to it is not paid by a quiet listing (it
        // may come a minute later), so it is called off.
        const active = quietRef.current.activeFilePath;
        const shownRoot = dataRef.current;
        const onTheWay =
          !!active &&
          !!shownRoot &&
          !!foldersBelow(shownRoot.dir, getParentDir(active))?.includes(dir);
        if (entry.status !== 'ok' && onTheWay && scrolledForRef.current.gen === genOf(shownRoot)) {
          scrolledForRef.current = { ...scrolledForRef.current, found: true, missing: false };
        }
        const gone = entry.status === 'ok' ? goneFolders(entry.data, result) : [];
        forgetRequests(gone);
        setChildListings((prev) => {
          if (prev[dir] !== entry) return prev;
          const next = {
            ...prev,
            [dir]: { status: 'ok' as const, data: result, gen: entry.gen, tag: entry.tag },
          };
          return pruneGone(next, gone);
        });
      }
      return told;
    };
    const loop = async (all = false) => {
      const began = performance.now();
      const last = sweepNo;
      let told = false;
      try {
        told = await relist(all);
      } catch (err) {
        // Never the end of re-listing: the next sweep is still scheduled.
        console.error('[explorer] quiet re-list failed:', err);
      } finally {
        const ended = performance.now();
        if (sweepNo !== last) sweptAt = ended;
        // A large folder that keeps changing is listed at every probe: rest for
        // a few times what that took.
        const rest = told
          ? Math.min((ended - began) * 4, QUIET_RELIST_MS)
          : sweptAt + QUIET_RELIST_MS - ended;
        if (!sweep.signal.aborted) timer = window.setTimeout(loop, Math.max(QUIET_PROBE_MS, rest));
      }
    };
    // Back from hidden: catch up at once. A new mount has just listed.
    if (returning) void loop(true);
    else timer = window.setTimeout(loop, QUIET_PROBE_MS);
    return () => {
      sweep.abort();
      window.clearTimeout(timer);
    };
  }, [pageVisible, captureAnchor]);

  // Opening an expanded folder's other files by click brings the first into view.
  useEffect(() => {
    const dir = scrollToChildOtherRef.current;
    if (!dir || !childOtherOpen.has(dir)) return;
    scrollToChildOtherRef.current = null;
    const row = Array.from(
      listRef.current?.querySelectorAll<HTMLElement>('[data-first-other-of]') ?? [],
    ).find((el) => el.dataset.firstOtherOf === dir);
    row?.scrollIntoView({ block: 'nearest' });
  }, [childOtherOpen]);

  // Settles the Tab stop from the rows now showing, whenever what draws them
  // changes. A focused row that went with them hands the focus to it, unless
  // a name field is taking the focus.
  useLayoutEffect(() => {
    const rows = treeRows(listRef.current);
    const keys = new Set(rows.map((r) => r.dataset.treeKey));
    const last = lastRowRef.current;
    const want =
      [last?.key, ...(last?.above ?? []), activeFilePath ?? undefined].find((k) => keys.has(k)) ??
      rows[0]?.dataset.treeKey ??
      null;
    setTabStop((prev) => (prev === want ? prev : want));
    const lost = focusedRowRef.current;
    if (!lost || lost.isConnected) return;
    focusedRowRef.current = null;
    const active = document.activeElement;
    if (field || (active && active !== document.body)) return;
    rows.find((r) => r.dataset.treeKey === want)?.focus({ preventScroll: true });
  }, [data, isGone, expanded, childListings, childOtherOpen, otherOpen, field, activeFilePath]);

  /** Remembers `row` as the tree's Tab stop, with the rows it sits under. */
  const rememberRow = useCallback((row: HTMLElement) => {
    const above: string[] = [];
    // A row's group follows the row it sits under.
    let el: Element | null | undefined = row;
    while ((el = el.closest('[role="group"]')?.previousElementSibling)) {
      if (el.getAttribute('role') !== 'treeitem') break;
      above.push((el as HTMLElement).dataset.treeKey!);
    }
    lastRowRef.current = { key: row.dataset.treeKey!, above };
    setTabStop(row.dataset.treeKey!);
  }, []);

  /** The row an event happened on, when it is one of the tree's. */
  const eventRow = (e: React.SyntheticEvent): HTMLElement | null => {
    const row = (e.target as Element).closest?.<HTMLElement>('[role="treeitem"]');
    return row && listRef.current?.contains(row) ? row : null;
  };

  /**
   * The tree keys: Up and Down step through the rows showing, Home and End go
   * to the first and last, Right opens a closed folder or steps to an open
   * one's first row, Left closes an open folder or steps to the one above. An
   * "N other files" line works as a folder. Keys with a modifier are left to
   * the app (Alt+Left is Back), and keys in the name field to the text.
   */
  const onTreeKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || !TREE_KEYS.has(e.key)) return;
    const row = e.target as HTMLElement;
    if (row.getAttribute('role') !== 'treeitem' || !listRef.current?.contains(row)) return;
    e.preventDefault();
    const rows = treeRows(listRef.current);
    const at = rows.indexOf(row);
    const open = row.getAttribute('aria-expanded');
    let next: HTMLElement | undefined;
    if (e.key === 'ArrowDown') next = rows[at + 1];
    else if (e.key === 'ArrowUp') next = rows[at - 1];
    else if (e.key === 'Home') next = rows[0];
    else if (e.key === 'End') next = rows[rows.length - 1];
    else if (e.key === 'ArrowRight') {
      // A click with no count opens or closes, as Enter does.
      if (open === 'false') row.click();
      else if (open === 'true' && rows[at + 1]?.dataset.treeParent === row.dataset.treeKey)
        next = rows[at + 1];
    } else if (open === 'true') {
      row.click();
    } else {
      const parent = row.dataset.treeParent;
      if (parent) next = rows.find((r) => r.dataset.treeKey === parent);
    }
    if (!next) return;
    next.focus({ preventScroll: true });
    next.scrollIntoView?.({ block: 'nearest' });
  };

  /**
   * Before `row` closes by click: a row of its own that had focus would go
   * with it, so the focus moves up to `row`.
   */
  const keepFocusOnClose = (row: HTMLElement) => {
    const group = row.nextElementSibling;
    if (group?.getAttribute('role') === 'group' && group.contains(document.activeElement)) {
      row.focus({ preventScroll: true });
    }
  };

  /** Has the scheduler list `dir` afresh, keeping its old rows until then. */
  const relistChild = useCallback((dir: string) => {
    // A first listing still on its way is forgotten, answer and all, so it
    // cannot sit as "loading".
    setChildListings((prev) => {
      const entry = prev[dir];
      if (!entry) return prev;
      if (entry.status === 'loading') {
        const next = { ...prev };
        delete next[dir];
        return next;
      }
      return entry.gen === -1 ? prev : { ...prev, [dir]: { ...entry, gen: -1 } };
    });
    childRequestRef.current.delete(dir);
  }, []);

  const toggleExpanded = useCallback(
    (dir: string) => {
      setExpanded((prev) => {
        const next = new Set(prev);
        if (next.has(dir)) next.delete(dir);
        else next.add(dir);
        return next;
      });
      // Opening always lists the folder afresh.
      relistChild(dir);
    },
    [relistChild],
  );

  /** The listing of `dir` as on screen: the folder on screen, or an expanded folder shown. */
  const listingFor = useCallback(
    (dir: string): BrowseResult | null => {
      if (!data) return null;
      if (dir === data.dir) return data;
      let found: BrowseResult | null = null;
      forEachShownExpanded((d) => {
        const entry = childListings[d];
        if (d === dir && entry?.status === 'ok') found = entry.data;
      });
      return found;
    },
    [data, childListings, forEachShownExpanded],
  );
  const listingForRef = useRef(listingFor);
  listingForRef.current = listingFor;
  /** Whether `dir`'s own row is on screen, in the folder on screen or an expanded one. */
  const folderRowShown = useCallback(
    (dir: string) => !!listingFor(getParentDir(dir))?.directories.some((d) => d.path === dir),
    [listingFor],
  );
  const folderRowShownRef = useRef(folderRowShown);
  folderRowShownRef.current = folderRowShown;
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const childListingsRef = useRef(childListings);
  childListingsRef.current = childListings;

  const revealPathRef = useRef(revealPath);
  revealPathRef.current = revealPath;
  // A reveal served in place: the folder on screen stays, and the folders down
  // to the file are expanded. `chain` runs from just below `root` to the file's
  // folder.
  const inPlaceRevealRef = useRef<{
    nonce: number;
    root: string;
    chain: string[];
    /** Failed listings before it began; one more spends it. */
    failsAt: number;
  } | null>(null);
  // The reveal the effect below last acted on, so a later placement does not
  // serve an older pending reveal in place again.
  const handledRevealRef = useRef<number | null>(null);
  // The placement a pending reveal came with: a later one (a file opened from
  // outside, an opened folder) moves the panel on and spends it.
  const revealPlacementRef = useRef<number | null>(null);
  // The reveal that fell back to listing the file's own folder.
  const revealFallbackRef = useRef<number | null>(null);

  useEffect(() => {
    // A reveal of a file below the folder on screen, while the panel shows
    // it, opens the folders down to the file instead of leaving this folder.
    // A hidden panel (no listing yet) goes to the file's folder as before.
    const shown = dataRef.current;
    const target = revealPathRef.current;
    const newReveal = revealNonce !== handledRevealRef.current;
    handledRevealRef.current = revealNonce;
    if (newReveal) revealPlacementRef.current = placement;
    if (shown && target && newReveal && revealNonce !== consumedRevealRef.current) {
      const chain = foldersBelow(shown.dir, getParentDir(target));
      if (chain) {
        inPlaceRevealRef.current = {
          nonce: revealNonce,
          root: shown.dir,
          chain,
          failsAt: failedListingsRef.current,
        };
        setExpanded((prev) => {
          if (chain.every((d) => prev.has(d))) return prev;
          const next = new Set(prev);
          for (const d of chain) next.add(d);
          return next;
        });
        browse(shown.dir, revealNonce);
        return () => {
          abortRef.current?.abort();
        };
      }
    }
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

  // Pending rename and flash requests wait for the reveal they came with.
  // One that came with no reveal of a file waits for the next listing instead.
  type PendingRequest = {
    path: string;
    nonce: number;
    failsAfter: number;
    /** The root listing count when it arrived. */
    afterGen: number;
  };
  const pendingRenameRef = useRef<PendingRequest | null>(null);
  const pendingFlashRef = useRef<PendingRequest | null>(null);
  // The app drops a request once this panel has taken it, and the panel
  // unmounts whenever it is hidden, so a request still waiting for its
  // reveal, or a New file for its folder, is handed up at unmount and taken
  // back at the next mount. The counts it was measured against start again
  // with this mount. Declared before the effects that read these refs, so they
  // see it at mount, and after the one that lists the panel's folder.
  const pendingRequestsRef = useRef(pendingRequests);
  pendingRequestsRef.current = pendingRequests;
  const onPendingRequestsRef = useRef(onPendingRequests);
  onPendingRequestsRef.current = onPendingRequests;
  useEffect(() => {
    const kept = pendingRequestsRef.current?.();
    if (kept) {
      const resume = (r: { path: string; nonce: number } | null): PendingRequest | null =>
        r && { ...r, failsAfter: failedListingsRef.current, afterGen: genOf(dataRef.current) };
      pendingRenameRef.current = resume(kept.rename);
      pendingFlashRef.current = resume(kept.flash);
      const { create } = kept;
      const now = placedRef.current;
      if (
        create?.placed.placement === now.placement &&
        create.placed.revealNonce === now.revealNonce
      ) {
        const { dir, placed } = create;
        if (create.inPlace) {
          // The folders left open come back open (`treeMemory`).
          pendingCreateInPlaceRef.current = { dir, opened: true, seen: undefined, placed };
        } else {
          pendingCreateDirRef.current = {
            dir,
            afterGen: genOf(dataRef.current),
            failsAfter: failedListingsRef.current,
            placed,
          };
          // One that cannot be listed any more leaves the panel where it was.
          const back = inflightRef.current;
          if (back && back.dir !== dir) {
            browse(dir, undefined, () => browse(back.dir, back.forRevealNonce, back.onFail));
          }
        }
      }
      onPendingRequestsRef.current?.(null);
    }
    const renameRef = pendingRenameRef;
    const flashRef = pendingFlashRef;
    const createRef = pendingCreateDirRef;
    const createInPlaceRef = pendingCreateInPlaceRef;
    return () => {
      // Only one whose reveal is still on its way: one waiting for the next
      // listing goes with the panel, as before.
      const keep = (r: PendingRequest | null) =>
        r && r.nonce !== consumedRevealRef.current ? { path: r.path, nonce: r.nonce } : null;
      const rename = keep(renameRef.current);
      const flash = keep(flashRef.current);
      // Not one the reader has left for another folder, still being listed.
      const waiting = createInPlaceRef.current ?? createRef.current;
      const home = waiting === createRef.current ? waiting?.dir : dataRef.current?.dir;
      const going = inflightRef.current?.dir;
      const left = !!going && !!home && going !== home;
      const create =
        waiting && !left
          ? {
              dir: waiting.dir,
              inPlace: waiting === createInPlaceRef.current,
              placed: waiting.placed,
            }
          : null;
      onPendingRequestsRef.current?.(rename || flash || create ? { rename, flash, create } : null);
    };
  }, [browse]);

  /** A reveal ended: serve or drop the requests that waited for it. */
  const settleRequests = useCallback((nonce: number, found: BrowseResult | null) => {
    const rename = pendingRenameRef.current;
    if (rename && rename.nonce === nonce) {
      pendingRenameRef.current = null;
      if (found?.files.some((f) => f.path === rename.path)) {
        setField({ id: ++fieldIdRef.current, kind: 'rename', path: rename.path });
      }
    }
    const flash = pendingFlashRef.current;
    if (flash && flash.nonce === nonce) {
      pendingFlashRef.current = null;
      if (found?.files.some((f) => f.path === flash.path)) setDupFlashPath(flash.path);
    }
  }, []);

  /**
   * Where a pending reveal stands: the listing of the revealed file's folder,
   * fetched for this reveal ('ready'); not yet ('wait'); or a folder on the
   * way down that is gone or refused ('fallback').
   */
  const revealProgress = useCallback(
    (
      nonce: number,
      fileDir: string,
    ):
      | { kind: 'ready'; listing: BrowseResult }
      | { kind: 'wait' }
      | { kind: 'fallback' }
      | { kind: 'abandon' }
      | { kind: 'adopt'; chain: string[] } => {
      if (!data) return { kind: 'wait' };
      if (revealPlacementRef.current !== placedRef.current.placement) return { kind: 'abandon' };
      const rootFresh = dataRevealNonceRef.current === nonce;
      if (data.dir === fileDir)
        return rootFresh ? { kind: 'ready', listing: data } : { kind: 'wait' };
      const inPlace = inPlaceRevealRef.current?.nonce === nonce ? inPlaceRevealRef.current : null;
      if (!inPlace) {
        // A panel that came back mid-reveal resumed the folder it was served
        // in: carry on in place from there. Any other listing (a later
        // placement, or the fallback's own listing still on its way) leaves
        // the reveal waiting for its folder, as before.
        if (!rootFresh || revealFallbackRef.current === nonce) return { kind: 'wait' };
        const chain = foldersBelow(data.dir, fileDir);
        return chain ? { kind: 'adopt', chain } : { kind: 'wait' };
      }
      // The reader went elsewhere, or the listing for it failed: spent.
      if (inPlace.root !== data.dir || failedListingsRef.current !== inPlace.failsAt) {
        return { kind: 'abandon' };
      }
      if (!rootFresh) return { kind: 'wait' };
      let parent: BrowseResult = data;
      for (const dir of inPlace.chain) {
        if (!parent.directories.some((d) => d.path === dir)) return { kind: 'fallback' };
        // The reader closed a folder on the way: they moved on.
        if (!expanded.has(dir)) return { kind: 'abandon' };
        const entry = childListings[dir];
        if (!entry || entry.tag !== nonce || entry.gen !== rootGenRef.current) {
          return { kind: 'wait' };
        }
        if (entry.status === 'error') return { kind: 'fallback' };
        if (entry.status !== 'ok') return { kind: 'wait' };
        parent = entry.data;
      }
      return { kind: 'ready', listing: parent };
    },
    // `error` re-runs it when a listing fails.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [data, expanded, childListings, error],
  );

  // The last root listing (by count, `rootGenRef`) and active file the panel
  // scrolled for: opening a folder or a folder's listing landing must not pull
  // the list back to the active file, and neither must a quiet re-list (#440),
  // which swaps `data` but keeps the count. While the active file's row waits
  // on an open folder's listing, the scroll stays owed.
  const scrolledForRef = useRef<{
    gen: number;
    active: string | null;
    found: boolean;
    /** The active file's folder was listed without it (written just now). */
    missing?: boolean;
  }>({ gen: -1, active: null, found: false });

  // Keep the open file visible when the listing changes or a reveal lands, so
  // it is not stranded below the fold in a long directory. A revealed file that
  // is not the active one gets a brief flash so the eye can find it. A reveal
  // is served only by a listing of the file's folder fetched for it, so a row
  // in an older listing cannot spend it.
  useEffect(() => {
    if (!data) return;
    const revealPending = revealNonce !== consumedRevealRef.current;
    if (revealPending && revealPath) {
      const progress = revealProgress(revealNonce, getParentDir(revealPath));
      if (progress.kind === 'adopt') {
        inPlaceRevealRef.current = {
          nonce: revealNonce,
          root: data.dir,
          chain: progress.chain,
          failsAt: failedListingsRef.current,
        };
        setExpanded((prev) => {
          if (progress.chain.every((d) => prev.has(d))) return prev;
          const next = new Set(prev);
          for (const d of progress.chain) next.add(d);
          return next;
        });
        return;
      }
      if (progress.kind === 'fallback') {
        // A folder on the way is not listed (a dot folder, gone, refused):
        // list the file's own folder, as a reveal of a hidden panel does.
        if (revealFallbackRef.current !== revealNonce) {
          revealFallbackRef.current = revealNonce;
          inPlaceRevealRef.current = null;
          browse(getParentDir(revealPath), revealNonce);
        }
      } else if (progress.kind === 'abandon') {
        consumedRevealRef.current = revealNonce;
        onRevealConsumed?.(revealNonce);
        settleRequests(revealNonce, null);
      } else if (progress.kind === 'ready') {
        consumedRevealRef.current = revealNonce;
        onRevealConsumed?.(revealNonce);
        settleRequests(revealNonce, progress.listing);
        const row = revealFileRef.current;
        if (row && progress.listing.files.some((f) => f.path === revealPath)) {
          row.scrollIntoView({ block: 'nearest' });
          setFlashPath(revealPath === activeFilePath ? null : revealPath);
          scrolledForRef.current = {
            gen: genOf(data),
            active: activeFilePath,
            found: true,
          };
          return;
        }
        // The file's folder arrived without it (deleted, filtered out): the
        // reveal is spent, so it cannot fire if that row appears later.
      }
    }
    const last = scrolledForRef.current;
    const row = activeFileRef.current;
    // A file opened before its folder's listing had it (an agent wrote it a
    // moment ago) is scrolled to once a quiet listing brings its row in.
    const arrived = !!last.missing && !!row;
    if (last.gen === genOf(data) && last.active === activeFilePath && last.found && !arrived) {
      // Its folder closed: opening it again is the reader's own move.
      if (last.missing && activeFilePath && !listingForRef.current(getParentDir(activeFilePath))) {
        scrolledForRef.current = { ...last, missing: false };
      }
      return;
    }
    // Owed only while the file sits in open folders whose listing is on its
    // way; opening a closed folder that holds it is the reader's own move.
    const chain =
      !row && activeFilePath && data ? foldersBelow(data.dir, getParentDir(activeFilePath)) : null;
    const owed =
      !!chain &&
      chain.every((d) => expanded.has(d)) &&
      chain.some((d) => childListings[d]?.status !== 'ok');
    const missing =
      !row && !owed && !!activeFilePath && !!listingForRef.current(getParentDir(activeFilePath));
    scrolledForRef.current = { gen: genOf(data), active: activeFilePath, found: !owed, missing };
    row?.scrollIntoView({ block: 'nearest' });
  }, [
    data,
    childListings,
    expanded,
    activeFilePath,
    revealPath,
    revealNonce,
    onRevealConsumed,
    revealProgress,
    settleRequests,
    browse,
  ]);

  const dataRef = useRef(data);
  dataRef.current = data;

  // The setting was switched off: an open field goes, and does not come back
  // when it is switched on again.
  useEffect(() => {
    if (fileActions) return;
    setField(null);
    pendingCreateInPlaceRef.current = null;
    pendingCreateDirRef.current = null;
    pendingRenameRef.current = null;
    pendingFlashRef.current = null;
  }, [fileActions]);

  // A field belongs to the folder it was opened in; once that folder is no
  // longer on screen (another folder listed, or it was collapsed) it goes, and
  // so does a rename field whose file is no longer listed (deleted or moved on
  // disk), which would otherwise stay open with nothing on screen to close it.
  useEffect(() => {
    if (!data) return;
    setField((f) => {
      if (!f) return f;
      const home = f.kind === 'create' ? f.dir : getParentDir(f.path);
      const listing = listingFor(home);
      if (!listing) return null;
      if (f.kind === 'rename' && !listing.files.some((x) => x.path === f.path)) return null;
      return f;
    });
  }, [data, listingFor]);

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
    pendingCreateInPlaceRef.current = null;
    if (dataRef.current?.dir === createRequest.dir) {
      openCreateField(createRequest.dir);
      return;
    }
    if (createRequest.inPlace && folderRowShownRef.current(createRequest.dir)) {
      const { dir } = createRequest;
      const open = expandedRef.current.has(dir);
      const entry = childListingsRef.current[dir];
      if (open && entry?.status === 'ok' && entry.gen === rootGenRef.current) {
        openCreateField(dir);
        return;
      }
      // A closed folder opens; an open one that failed to list is asked again.
      if (!open) toggleExpanded(dir);
      else if (entry?.status === 'error') relistChild(dir);
      pendingCreateInPlaceRef.current = {
        dir,
        opened: open,
        seen: entry,
        placed: placedRef.current,
      };
      return;
    }
    pendingCreateDirRef.current = {
      dir: createRequest.dir,
      afterGen: genOf(dataRef.current),
      failsAfter: failedListingsRef.current,
      placed: placedRef.current,
    };
    browse(createRequest.dir);
  }, [createRequest, browse, toggleExpanded, relistChild]);
  // A field the reader opens meanwhile (a rename, New file elsewhere) wins
  // over an in-place create still waiting for its folder.
  useEffect(() => {
    if (field) pendingCreateInPlaceRef.current = null;
  }, [field]);
  useEffect(() => {
    if (!renameRequest || renameRequest.nonce === lastRenameNonceRef.current) return;
    lastRenameNonceRef.current = renameRequest.nonce;
    const { path } = renameRequest;
    pendingRenameRef.current = null;
    if (listingForRef.current(getParentDir(path))?.files.some((f) => f.path === path)) {
      setField({ id: ++fieldIdRef.current, kind: 'rename', path });
      return;
    }
    // Otherwise it waits for the reveal it came with, or the next listing.
    const nonce = placedRef.current.revealNonce;
    pendingRenameRef.current = {
      path,
      nonce,
      failsAfter: failedListingsRef.current,
      afterGen: genOf(dataRef.current),
    };
  }, [renameRequest]);
  useEffect(() => {
    if (!flashRequest || flashRequest.nonce === lastFlashNonceRef.current) return;
    lastFlashNonceRef.current = flashRequest.nonce;
    setDupFlashPath(null);
    const { path } = flashRequest;
    pendingFlashRef.current = null;
    if (listingForRef.current(getParentDir(path))?.files.some((f) => f.path === path)) {
      setDupFlashPath(path);
      return;
    }
    const nonce = placedRef.current.revealNonce;
    pendingFlashRef.current = {
      path,
      nonce,
      failsAfter: failedListingsRef.current,
      afterGen: genOf(dataRef.current),
    };
  }, [flashRequest]);
  useEffect(() => {
    if (listingNonce === lastListingNonceRef.current) return;
    lastListingNonceRef.current = listingNonce;
    refreshRoot();
  }, [listingNonce, refreshRoot]);
  // Applies whatever request is waiting once the listing on screen has its target.
  useEffect(() => {
    const create = pendingCreateDirRef.current;
    if (create !== null && failedListingsRef.current !== create.failsAfter) {
      pendingCreateDirRef.current = null;
    } else if (create !== null && data && create.afterGen !== genOf(data)) {
      pendingCreateDirRef.current = null;
      if (create.dir === data.dir) openCreateField(create.dir);
    }
    // A request whose reveal failed or was replaced by a newer one is dropped.
    for (const ref of [pendingRenameRef, pendingFlashRef]) {
      const pending = ref.current;
      if (
        pending &&
        (failedListingsRef.current !== pending.failsAfter ||
          pending.nonce !== placedRef.current.revealNonce)
      ) {
        ref.current = null;
      }
    }
    if (!data) return;
    // No reveal of a file on its way: the next listing decides.
    const revealing =
      revealPathRef.current !== undefined &&
      placedRef.current.revealNonce !== consumedRevealRef.current;
    if (!revealing) {
      for (const ref of [pendingRenameRef, pendingFlashRef]) {
        const pending = ref.current;
        if (pending && pending.afterGen !== genOf(data)) {
          settleRequests(pending.nonce, listingFor(getParentDir(pending.path)));
        }
      }
    }
    focusPendingRow();
  }, [
    data,
    childListings,
    error,
    flashRequest,
    renameRequest,
    createRequest,
    listingFor,
    settleRequests,
  ]);
  // An in-place create opens its field once a fresh listing of its folder lands.
  useEffect(() => {
    const inPlace = pendingCreateInPlaceRef.current;
    if (inPlace !== null && !rowOnItsWay(inPlace.dir)) {
      const entry = childListings[inPlace.dir];
      const open = expanded.has(inPlace.dir);
      if (open) inPlace.opened = true;
      // Only a listing of the current root listing, asked for since the open,
      // counts (an older one has gen -1 or an older gen).
      const landed =
        open &&
        entry &&
        entry !== inPlace.seen &&
        entry.status !== 'loading' &&
        entry.gen === rootGenRef.current;
      if ((!open && inPlace.opened) || !folderRowShown(inPlace.dir)) {
        pendingCreateInPlaceRef.current = null;
      } else if (landed) {
        pendingCreateInPlaceRef.current = null;
        if (entry.status === 'ok') openCreateField(inPlace.dir);
      }
    }
    /**
     * Taken back after the panel was hidden, it waits for the listings down to
     * its row. A folder above it that is closed, gone or failed ends the wait.
     */
    function rowOnItsWay(dir: string): boolean {
      if (!data) return !error;
      for (const d of foldersBelow(data.dir, getParentDir(dir)) ?? []) {
        if (!expanded.has(d) || !folderRowShown(d)) return false;
        const status = childListings[d]?.status ?? 'loading';
        if (status !== 'ok') return status === 'loading';
      }
      return false;
    }
    // `error` re-runs it when a listing fails.
  }, [data, childListings, expanded, folderRowShown, error]);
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

  // The top level of the tree: the .. row, the folders, the files, the other files line.
  const rootFirst = data?.parent ? 2 : 1;
  const rootSize = data
    ? rootFirst - 1 + data.directories.length + data.files.length + (otherCount > 0 ? 1 : 0)
    : 0;
  const rootOtherKey = otherLineKey(data?.dir ?? '');
  // The other files line up with the markdown files above them.
  const rootPad = rowPad(0, (data?.directories.length ?? 0) > 0);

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
          {fileActions && !isGone && (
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

      {isGone && (
        <div
          role="status"
          className="flex-1 flex items-center justify-center text-xs text-danger px-3 text-center"
        >
          Directory not found
        </div>
      )}

      {/* File listing */}
      {data && !isGone && (
        <div
          ref={listRef}
          role="tree"
          aria-label={`Files in ${crumbLabel(data.dir)}`}
          className="flex-1 overflow-y-auto py-1"
          onKeyDown={onTreeKeyDown}
          onFocus={(e) => {
            const row = eventRow(e);
            if (!row) return;
            focusedRowRef.current = row;
            rememberRow(row);
          }}
          onBlur={(e) => {
            const row = e.target as HTMLElement;
            if (row !== focusedRowRef.current) return;
            // A row unmounted with focus may blur as it goes; it stays
            // recorded for the effect that hands the focus on.
            queueMicrotask(() => {
              if (row.isConnected && focusedRowRef.current === row) focusedRowRef.current = null;
            });
          }}
          onClick={(e) => {
            const row = eventRow(e);
            if (row) rememberRow(row);
          }}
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
              {...treeItemProps(UP_ROW_KEY, undefined, 1, 1, rootSize, tabStop)}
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
          {data.directories.map((dir, i) =>
            renderDirRow(dir, 0, undefined, rootFirst + i, rootSize),
          )}

          {/* The new file's name field, after the folders */}
          {fileActions && field?.kind === 'create' && field.dir === data.dir && (
            <NameFieldRow
              key={`name-field-${field.id}`}
              mode="create"
              initial={field.name}
              pad={rowPad(0, data.directories.length > 0)}
              onCommit={(name) => commitField(fileActions.create(field.dir, name))}
              onUnseenFailure={(f, name) => fileActions.failed(unseenFailure('create', name, f))}
              onCancel={() => {
                setField(null);
                newFileButtonRef.current?.focus();
              }}
            />
          )}

          {/* Files */}
          {data.files.map((file, i) =>
            renderFileRow(
              file,
              0,
              data.directories.length > 0,
              undefined,
              rootFirst + data.directories.length + i,
              rootSize,
            ),
          )}

          {/* Empty state */}
          {data.directories.length === 0 && data.files.length === 0 && otherCount === 0 && (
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
                {...treeItemProps(rootOtherKey, undefined, 1, rootSize, rootSize, tabStop)}
                aria-expanded={otherOpen}
                onClick={(e) => {
                  const next = !otherOpen;
                  if (!next) keepFocusOnClose(e.currentTarget);
                  scrollToOtherRef.current = next;
                  setOtherOpen(next);
                  writeOtherFilesOpen(next);
                }}
                style={{ paddingLeft: rootPad + ICON_COLUMN_PX }}
                className={`${OTHER_LINE_CLASS} mt-1`}
              >
                {otherFilesLabel(otherOpen, otherCount)}
              </button>
              {otherOpen && (
                <div role="group">
                  {data.otherFiles!.map((f, i) =>
                    renderOtherRow(f, i === 0, rootOtherKey, 2, i + 1, otherCount, rootPad),
                  )}
                </div>
              )}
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

  /** Opens the new-file field in `dir` (the folder on screen or an open one), named once, now. */
  function openCreateField(dir: string) {
    const files = listingForRef.current(dir)?.files ?? [];
    setField({
      id: ++fieldIdRef.current,
      kind: 'create',
      dir,
      name: nextUntitledName(files.map((f) => f.name)),
    });
  }

  function folderRow(dir: string): HTMLElement | undefined {
    return Array.from(
      listRef.current?.querySelectorAll<HTMLElement>('[data-folder-path]') ?? [],
    ).find((el) => el.dataset.folderPath === dir);
  }

  function focusPendingRow() {
    const focus = pendingFocusRef.current;
    if (focus === null) return;
    const row = Array.from(
      listRef.current?.querySelectorAll<HTMLElement>('[data-file-path]') ?? [],
    ).find((el) => el.dataset.filePath === focus.path);
    if (row) {
      pendingFocusRef.current = null;
      row.focus();
      return;
    }
    // Not there once the listing it waited for landed (moved away, its folder
    // closed): forgotten, so a file of that name made later, which a quiet
    // re-list brings in, does not take the focus.
    // The listing it waited for failed: forgotten too.
    if (failedListingsRef.current !== focus.failsAt) {
      pendingFocusRef.current = null;
      return;
    }
    const root = dataRef.current;
    if (!root || genOf(root) === focus.afterGen) return;
    const home = getParentDir(focus.path);
    if (home !== root.dir && listingForRef.current(home)) {
      // An open folder re-lists after the root does: wait for its listing.
      const entry = quietRef.current.childListings[home];
      if (entry && entry.gen !== rootGenRef.current) return;
    }
    pendingFocusRef.current = null;
  }

  /** Runs an action; on success closes the field and re-lists the folder on screen. */
  async function commitField(
    request: Promise<FileActionResult>,
    focusResult = false,
  ): Promise<FileActionResult> {
    const openedWith = field;
    const result = await request;
    if (result.ok) {
      // Only the field this commit came from; a newer one stays open.
      setField((f) => (f === openedWith ? null : f));
      if (focusResult) {
        pendingFocusRef.current = {
          path: result.path,
          afterGen: genOf(dataRef.current),
          failsAt: failedListingsRef.current,
        };
      }
      // Re-lists the folder on screen, and with it every expanded folder.
      refreshRoot();
    }
    return result;
  }

  /**
   * A folder row. A click opens or closes it in place; the second click of a
   * double-click goes into it instead (leaving it as it was), as the folder
   * menu's Open in Explorer does.
   */
  function renderDirRow(
    dir: { name: string; path: string },
    depth: number,
    parent: string | undefined,
    pos: number,
    size: number,
  ) {
    const isOpen = expanded.has(dir.path);
    // A name field in this folder or below it (a new file there, or a rename
    // of a file there): closing the folder backs out of it (#449).
    const fieldDir =
      field?.kind === 'create'
        ? field.dir
        : field?.kind === 'rename'
          ? getParentDir(field.path)
          : null;
    const holdsField =
      isOpen &&
      fieldDir !== null &&
      (fieldDir === dir.path || foldersBelow(dir.path, fieldDir) !== null);
    return (
      <div key={dir.path}>
        <button
          type="button"
          data-folder-path={dir.path}
          {...treeItemProps(dir.path, parent, depth + 1, pos, size, tabStop)}
          aria-expanded={isOpen}
          onMouseDown={(e) => {
            // The press must not blur the field, which would commit it (create
            // the file, or save the rename); the click that closes the folder
            // cancels it.
            const backsOut = e.button === 0 && !e.ctrlKey && holdsField;
            fieldPressRowRef.current = backsOut ? dir.path : null;
            if (backsOut) e.preventDefault();
          }}
          onClick={(e) => {
            const pressed = fieldPressRowRef.current === dir.path;
            fieldPressRowRef.current = null;
            if (pressed && e.detail > 0 && holdsField) {
              // Gone before the row takes focus, so no blur commits it.
              flushSync(() => setField(null));
              e.currentTarget.focus();
            }
            // The chevron only ever opens and closes, however fast it is clicked.
            const onChevron = (e.target as Element).closest?.('[data-chevron]');
            if (e.detail === 2 && !onChevron) {
              toggleExpanded(dir.path);
              browse(dir.path);
            } else if (e.detail <= 1 || onChevron) {
              if (isOpen) keepFocusOnClose(e.currentTarget);
              toggleExpanded(dir.path);
            }
          }}
          onKeyDown={(e) => {
            openMenuFromKey(e, { type: 'directory', path: dir.path, name: dir.name });
          }}
          onContextMenu={(e) => {
            if (!onCtxMenu) return;
            e.preventDefault();
            if (trailsKeyMenu()) return;
            onCtxMenu({ type: 'directory', path: dir.path, name: dir.name, ...menuAnchor(e) });
          }}
          title={`Double-click to open ${dir.name}`}
          className="w-full text-left pr-3 py-1.5 text-xs flex items-center gap-2 select-none hover:bg-tint transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40"
          style={{ paddingLeft: BASE_PAD_PX + depth * INDENT_PX }}
        >
          <span
            data-chevron
            className="shrink-0 -mr-2 flex items-center justify-center text-content-secondary"
            style={{ width: CHEVRON_PX }}
            aria-hidden
          >
            <svg
              className={`w-3.5 h-3.5 transition-transform ${isOpen ? 'rotate-90' : ''}`}
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={2.25}
            >
              <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
            </svg>
          </span>
          <svg
            className="w-3.5 h-3.5 text-warning shrink-0"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
            strokeWidth={2}
            aria-hidden
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              d="M2.25 12.75V12A2.25 2.25 0 014.5 9.75h15A2.25 2.25 0 0121.75 12v.75m-8.69-6.44l-2.12-2.12a1.5 1.5 0 00-1.061-.44H4.5A2.25 2.25 0 002.25 6v12a2.25 2.25 0 002.25 2.25h15A2.25 2.25 0 0021.75 18V9a2.25 2.25 0 00-2.25-2.25h-5.379a1.5 1.5 0 01-1.06-.44z"
            />
          </svg>
          <span className="text-content truncate">{dir.name}</span>
        </button>
        {isOpen && renderChildren(dir.path, depth + 1)}
      </div>
    );
  }

  /** What an expanded folder holds, one level below its row. */
  function renderChildren(dir: string, depth: number) {
    const listing = childListings[dir];
    const note = (text: string, tone: 'muted' | 'danger' = 'muted') => (
      <div
        className={`py-1.5 pr-3 text-[11px] ${tone === 'danger' ? 'text-danger' : 'text-content-muted'}`}
        style={{ paddingLeft: rowPad(depth, true) }}
      >
        {text}
      </div>
    );
    if (!listing) return null;
    if (listing.status === 'loading') {
      // Said only once it is slow, as the folder on screen does.
      return Date.now() - listing.since >= LOADING_INDICATOR_DELAY_MS ? note('Loading…') : null;
    }
    if (listing.status === 'error') return note(listing.message, 'danger');
    const { directories, files, otherFiles = [] } = listing.data;
    const othersOpen = childOtherOpen.has(dir);
    const level = depth + 1;
    const size = directories.length + files.length + (otherFiles.length > 0 ? 1 : 0);
    const lineKey = otherLineKey(dir);
    return (
      <div role="group">
        {directories.map((d, i) => renderDirRow(d, depth, dir, i + 1, size))}
        {fileActions && field?.kind === 'create' && field.dir === dir && (
          <NameFieldRow
            key={`name-field-${field.id}`}
            mode="create"
            initial={field.name}
            pad={rowPad(depth, true)}
            onCommit={(name) => commitField(fileActions.create(dir, name))}
            onUnseenFailure={(f, name) => fileActions.failed(unseenFailure('create', name, f))}
            onCancel={() => {
              setField(null);
              folderRow(dir)?.focus();
            }}
          />
        )}
        {files.map((f, i) => renderFileRow(f, depth, true, dir, directories.length + i + 1, size))}
        {directories.length === 0 &&
          files.length === 0 &&
          otherFiles.length === 0 &&
          !(field?.kind === 'create' && field.dir === dir) &&
          note('Empty folder')}
        {otherFiles.length > 0 && (
          <>
            <button
              type="button"
              {...treeItemProps(lineKey, dir, level, size, size, tabStop)}
              aria-expanded={othersOpen}
              onClick={(e) => {
                if (othersOpen) keepFocusOnClose(e.currentTarget);
                if (!othersOpen) scrollToChildOtherRef.current = dir;
                setChildOtherOpen((prev) => {
                  const next = new Set(prev);
                  if (next.has(dir)) next.delete(dir);
                  else next.add(dir);
                  return next;
                });
              }}
              style={{ paddingLeft: rowPad(depth, true) + ICON_COLUMN_PX }}
              className={OTHER_LINE_CLASS}
            >
              {otherFilesLabel(othersOpen, otherFiles.length)}
            </button>
            {othersOpen && (
              <div role="group">
                {otherFiles.map((f, i) =>
                  renderOtherRow(
                    f,
                    false,
                    lineKey,
                    level + 1,
                    i + 1,
                    otherFiles.length,
                    rowPad(depth, true),
                    i === 0 ? dir : undefined,
                  ),
                )}
              </div>
            )}
          </>
        )}
      </div>
    );
  }

  function renderFileRow(
    file: { name: string; path: string },
    depth: number,
    gutter: boolean,
    parent: string | undefined,
    pos: number,
    size: number,
  ) {
    const isActive = file.path === activeFilePath;
    if (fileActions && field?.kind === 'rename' && field.path === file.path) {
      return (
        <NameFieldRow
          key={`name-field-${field.id}`}
          mode="rename"
          initial={file.name}
          currentName={file.name}
          pad={rowPad(depth, gutter)}
          onCommit={(name) => commitField(fileActions.rename(file.path, name), true)}
          onUnseenFailure={(f) => fileActions.failed(unseenFailure('rename', file.name, f))}
          onCancel={() => {
            setField(null);
            pendingFocusRef.current = {
              path: file.path,
              afterGen: genOf(dataRef.current),
              failsAt: failedListingsRef.current,
            };
            requestAnimationFrame(() => focusPendingRow());
          }}
        />
      );
    }
    return (
      <button
        data-file-path={file.path}
        {...treeItemProps(file.path, parent, depth + 1, pos, size, tabStop)}
        aria-current={isActive ? 'true' : undefined}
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
          if (openMenuFromKey(e, { type: 'file', path: file.path, name: file.name })) return;
          if (!fileActions || field) return;
          if (e.key === 'F2') {
            e.preventDefault();
            setField({ id: ++fieldIdRef.current, kind: 'rename', path: file.path });
          } else if (
            (e.key === 'Delete' || (e.key === 'Backspace' && e.metaKey)) &&
            fileActions.trash
          ) {
            e.preventDefault();
            fileActions.trash(file.path);
          }
        }}
        style={{ paddingLeft: rowPad(depth, gutter) }}
        className={`w-full text-left pr-3 py-1.5 text-xs flex items-center gap-2 transition-colors ${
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
        {isFavorite?.(file.path) && (
          <span className="ml-auto flex shrink-0 items-center" title="Favorite">
            <StarIcon
              filled
              className={`w-3 h-3 ${isActive ? 'text-primary-text' : 'text-content-muted'}`}
            />
            <span className="sr-only">, favorite</span>
          </span>
        )}
      </button>
    );
  }

  /** `firstOf`: the expanded folder this row is the first other file of. */
  function renderOtherRow(
    file: { name: string; path: string },
    first: boolean,
    line: string,
    level: number,
    pos: number,
    size: number,
    pad: number,
    firstOf?: string,
  ) {
    return (
      <button
        key={file.path}
        {...treeItemProps(file.path, line, level, pos, size, tabStop)}
        ref={first ? firstOtherRef : undefined}
        data-first-other-of={firstOf}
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
        style={{ paddingLeft: pad }}
        className={`w-full text-left pr-3 py-1.5 text-xs flex items-center gap-2 text-content-muted hover:bg-tint hover:text-content-secondary focus-visible:bg-tint focus-visible:text-content-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40 transition-colors`}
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
