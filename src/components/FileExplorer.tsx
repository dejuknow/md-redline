import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { getApiErrorMessage, readJsonResponse, type ApiErrorPayload } from '../lib/http';
import { getParentDir, getPathBasename } from '../lib/path-utils';
import { isBackgroundOpenClick } from '../lib/platform';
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
  hideHeader,
  onTrustFolder,
  trustPending,
  grantNonce = 0,
  grantedDir = null,
  memory,
  onRemember,
}: Props) {
  const [data, setData] = useState<BrowseResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorKind, setErrorKind] = useState<'access-denied' | 'generic' | null>(null);
  const [accessDeniedDir, setAccessDeniedDir] = useState<string | null>(null);
  const [flashPath, setFlashPath] = useState<string | null>(null);
  const [otherOpen, setOtherOpen] = useState(readOtherFilesOpen);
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
      if (onFail) {
        onFail();
        return;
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
            if ((await onTrustFolder!(accessDeniedDir!)) && !startFolder) {
              browse(accessDeniedDir!);
            }
          }}
        />
      )}
      {error && !data && !showAccessRequest && (
        <div className="flex-1 flex items-center justify-center text-xs text-danger px-3 text-center">
          <span className="break-all">{error}</span>
        </div>
      )}

      {/* File listing */}
      {data && (
        <div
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
              onContextMenu={(e) => {
                if (!onCtxMenu) return;
                e.preventDefault();
                onCtxMenu({
                  type: 'directory',
                  path: dir.path,
                  name: dir.name,
                  x: e.clientX,
                  y: e.clientY,
                });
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

          {/* Files */}
          {data.files.map((file) => {
            const isActive = file.path === activeFilePath;
            return (
              <button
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
                  onCtxMenu({
                    type: 'file',
                    path: file.path,
                    name: file.name,
                    x: e.clientX,
                    y: e.clientY,
                  });
                }}
                className={`w-full text-left px-3 py-1.5 text-xs flex items-center gap-2 transition-colors ${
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

          {/* Other files: shown quietly, never opened as a tab */}
          {(data.otherFiles?.length ?? 0) > 0 && (
            <div>
              <button
                type="button"
                aria-expanded={otherOpen}
                onClick={() => {
                  const next = !otherOpen;
                  setOtherOpen(next);
                  writeOtherFilesOpen(next);
                }}
                className="w-full text-left px-3 py-1.5 text-xs flex items-center gap-2 text-content-muted hover:bg-tint transition-colors"
              >
                <svg
                  className={`w-3.5 h-3.5 shrink-0 transition-transform ${otherOpen ? 'rotate-90' : ''}`}
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeWidth={2}
                >
                  <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
                </svg>
                <span>Other files ({data.otherFiles?.length})</span>
              </button>
              {otherOpen &&
                data.otherFiles?.map((file) => (
                  <button
                    key={file.path}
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
                    className="w-full text-left pl-7 pr-3 py-1.5 text-xs flex items-center gap-2 text-content-muted hover:bg-tint transition-colors"
                    title={file.path}
                  >
                    <svg
                      className="w-3.5 h-3.5 shrink-0"
                      fill="none"
                      viewBox="0 0 24 24"
                      stroke="currentColor"
                      strokeWidth={2}
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        d="M15.75 6.75v10.5a4.5 4.5 0 11-9 0V5.25a3 3 0 116 0v10.5a1.5 1.5 0 11-3 0V6.75"
                      />
                    </svg>
                    <span className="truncate">{file.name}</span>
                  </button>
                ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
