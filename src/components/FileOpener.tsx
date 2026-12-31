import { useState, useEffect, useLayoutEffect, useRef, useCallback } from 'react';
import type { RecentFile } from '../hooks/useRecentFiles';
import type { FavoriteFile } from '../hooks/useFavoriteFiles';
import { getApiErrorMessage, readJsonResponse, type ApiErrorPayload } from '../lib/http';
import { FolderIcon, StarIcon } from './icons';
import { classifyTypedPath, FOLDER_NOT_SAVED } from '../lib/pick-folder';
import { isMarkdownHostPath } from '../lib/markdown-path';
import { isApplePlatform } from '../lib/platform';

interface Props {
  open: boolean;
  onClose: () => void;
  onOpenFile: (path: string) => void;
  /** The Open folder row: the app asks for a folder and shows it in the explorer. */
  onOpenFolder: () => void;
  /** A typed path that turned out to be a folder. */
  onOpenFolderPath: (path: string) => void;
  /** Favorites, newest first. */
  favoriteFiles: FavoriteFile[];
  /** Recent files, without the favorites. */
  recentFiles: RecentFile[];
  /**
   * The path a favorite was sent under `path` was stored as, when the server stored
   * another spelling (a symlink followed). Lets selection follow the file.
   */
  canonicalFavoritePath?: (path: string) => string;
  activeFilePath: string | null;
  onToggleFavorite: (path: string) => void;
  onRemoveRecent: (path: string) => void;
  onClearRecent: () => void;
  /** The system picker's pick was opened, and its folder allowed. */
  onFolderAllowed?: () => void;
  /** Called after the opener closes when the system picker's pick is refused or fails. */
  onError?: (message: string) => void;
  /**
   * The server's platform from `/api/platform`, null until known. A typed path
   * the server cannot classify is judged by this host's separators.
   */
  hostPlatform?: string | null;
}

type PickFileResponse = {
  path?: string;
  /** False: its folder is trusted only until md-redline stops. */
  saved?: boolean;
  cancelled?: boolean;
} & ApiErrorPayload;

function looksLikeDirectPath(value: string): boolean {
  return (
    value.startsWith('/') ||
    value.startsWith('~/') ||
    value.startsWith('~\\') ||
    value.startsWith('./') ||
    value.startsWith('.\\') ||
    value.startsWith('../') ||
    value.startsWith('..\\') ||
    /^[a-zA-Z]:[\\/]/.test(value) ||
    value.startsWith('\\\\')
  );
}

function filterFiles<T extends { name: string; path: string }>(files: T[], query: string): T[] {
  if (!query) return files;
  const q = query.toLowerCase();
  return files.filter((f) => f.name.toLowerCase().includes(q) || f.path.toLowerCase().includes(q));
}

interface FileRow {
  path: string;
  name: string;
  favorite: boolean;
}

/** The file rows in list order: favorites, then recent ones. */
function fileRows(favorites: FavoriteFile[], recent: RecentFile[], query: string): FileRow[] {
  return [
    ...filterFiles(favorites, query).map((f) => ({ path: f.path, name: f.name, favorite: true })),
    ...filterFiles(recent, query).map((f) => ({ path: f.path, name: f.name, favorite: false })),
  ];
}

// Items: "Open file…" at 0, "Open folder…" at 1, then the filtered favorites
// and recent files. Every file row's index goes through RECENT_OFFSET.
const SYSTEM_INDEX = 0;
const FOLDER_INDEX = 1;
const RECENT_OFFSET = 2;

/**
 * Where selection lands after the query changes. A name query that matches
 * files selects the first match (a favorite match first, else the most recent
 * one), so Enter opens it. An empty query, a query with no match, or a typed path keeps the system
 * picker row selected; a typed path opens directly on Enter anyway.
 */
function initialIndexFor(rows: FileRow[], query: string): number {
  const trimmed = query.trim();
  if (!trimmed || looksLikeDirectPath(trimmed)) return SYSTEM_INDEX;
  return rows.length > 0 ? RECENT_OFFSET : SYSTEM_INDEX;
}

export function FileOpener({
  open,
  onClose,
  onOpenFile,
  onOpenFolder,
  onOpenFolderPath,
  favoriteFiles,
  recentFiles,
  canonicalFavoritePath,
  activeFilePath,
  onToggleFavorite,
  onRemoveRecent,
  onClearRecent,
  onFolderAllowed,
  onError,
  hostPlatform = null,
}: Props) {
  const isApple = isApplePlatform();
  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [isKeyboardNav, setIsKeyboardNav] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const filtered = fileRows(favoriteFiles, recentFiles, query);
  const favoriteCount = filtered.filter((r) => r.favorite).length;
  const itemCount = filtered.length + RECENT_OFFSET;

  // Adding or removing a favorite moves a row to the other group, and again if the
  // server refuses the change. Selection follows the file wherever it goes
  // until the reader moves it, so Enter and the favorite key go on acting on it.
  const followPathRef = useRef<string | null>(null);
  const stopFollowing = () => {
    followPathRef.current = null;
  };
  useEffect(() => {
    const path = followPathRef.current;
    if (path === null) return;
    const stored = canonicalFavoritePath?.(path) ?? path;
    const index = filtered.findIndex((r) => r.path === path || r.path === stored);
    if (index < 0) {
      // Gone from the list: land on a row that opens nothing by itself.
      followPathRef.current = null;
      setSelectedIndex(SYSTEM_INDEX);
      return;
    }
    const next = index + RECENT_OFFSET;
    setSelectedIndex((i) => (i === next ? i : next));
  }, [filtered, canonicalFavoritePath]);
  const toggleFavorite = useCallback(
    (path: string) => {
      followPathRef.current = path;
      onToggleFavorite(path);
    },
    [onToggleFavorite],
  );

  const removeRecent = (path: string) => {
    // The row that takes its place is selected (see pickedRef below).
    stopFollowing();
    onRemoveRecent(path);
  };

  useEffect(() => {
    if (open) {
      setQuery('');
      followPathRef.current = null;
      setSelectedIndex(0);
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [open]);

  // The classification of a typed path in flight. Closing the opener or a
  // newer Enter aborts it, so a late answer never opens anything.
  const classifyRef = useRef<AbortController | null>(null);
  useEffect(() => {
    if (!open) classifyRef.current?.abort();
  }, [open]);
  useEffect(() => () => classifyRef.current?.abort(), []);
  // A typed path is still being classified when the user edits the query or
  // takes another action: the late answer must not open the old path.
  const cancelClassify = useCallback(() => {
    classifyRef.current?.abort();
    classifyRef.current = null;
  }, []);

  // The lists can change under an open opener: another file is opened from
  // outside and goes to the top of Recent, or a row is removed. Selection stays
  // on its file rather than its position, so Enter opens the file the reader
  // picked. Once that file is gone, the row that took its place is selected.
  const pickedRef = useRef<{ index: number; query: string; path: string | null }>({
    index: SYSTEM_INDEX,
    query: '',
    path: null,
  });
  useLayoutEffect(() => {
    const picked = pickedRef.current;
    const path = filtered[selectedIndex - RECENT_OFFSET]?.path ?? null;
    const listChanged =
      selectedIndex === picked.index && query === picked.query && path !== picked.path;
    // A toggled file is followed above, under either spelling of its path.
    if (listChanged && picked.path !== null && followPathRef.current === null) {
      const index = filtered.findIndex((r) => r.path === picked.path);
      if (index >= 0) {
        setSelectedIndex(index + RECENT_OFFSET);
        return;
      }
    }
    if (selectedIndex >= itemCount) {
      setSelectedIndex(filtered.length > 0 ? itemCount - 1 : SYSTEM_INDEX);
      return;
    }
    pickedRef.current = { index: selectedIndex, query, path };
  }, [filtered, selectedIndex, query, itemCount]);

  useEffect(() => {
    if (!listRef.current) return;
    const selected = listRef.current.querySelector('[data-selected="true"]');
    selected?.scrollIntoView({ block: 'nearest' });
  }, [selectedIndex]);

  const handleOpen = useCallback(
    (path: string) => {
      cancelClassify();
      onOpenFile(path);
      onClose();
    },
    [cancelClassify, onOpenFile, onClose],
  );

  const handleOpenFolder = useCallback(() => {
    cancelClassify();
    onOpenFolder();
    onClose();
  }, [cancelClassify, onOpenFolder, onClose]);

  const handleTypedPath = useCallback(
    async (path: string) => {
      cancelClassify();
      const controller = new AbortController();
      classifyRef.current = controller;
      let kind: 'folder' | 'file';
      try {
        kind = await classifyTypedPath(path, controller.signal, hostPlatform);
      } catch {
        // The server could not be asked: judge by the extension, as the
        // classifier does for a refused folder.
        kind = isMarkdownHostPath(path, hostPlatform) ? 'file' : 'folder';
      }
      if (controller.signal.aborted || classifyRef.current !== controller) return;
      if (kind === 'folder') {
        onOpenFolderPath(path);
        onClose();
      } else {
        handleOpen(path);
      }
    },
    [cancelClassify, handleOpen, onOpenFolderPath, onClose, hostPlatform],
  );

  const handleSystemPicker = useCallback(async () => {
    cancelClassify();
    const fallback = 'Failed to open system file picker';
    // Close first: this overlay sits above the toast layer and would cover the error.
    const fail = (message: string) => {
      onClose();
      onError?.(message);
    };
    try {
      // POST, not GET: see the note on the pick-folder call in App.tsx.
      const res = await fetch('/api/pick-file', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      const data = await readJsonResponse<PickFileResponse>(res);
      if (!res.ok || !data) {
        fail(getApiErrorMessage(res, data, fallback));
        return;
      }
      // A cancelled pick (the user closed the picker) is silent.
      if (data.path) {
        handleOpen(data.path);
        onFolderAllowed?.();
        if (data.saved === false) onError?.(FOLDER_NOT_SAVED);
      }
    } catch {
      fail(fallback);
    }
  }, [cancelClassify, handleOpen, onClose, onError, onFolderAllowed]);

  const handleSelect = useCallback(
    (index: number) => {
      if (index === SYSTEM_INDEX) {
        handleSystemPicker();
      } else if (index === FOLDER_INDEX) {
        handleOpenFolder();
      } else if (index >= RECENT_OFFSET && index - RECENT_OFFSET < filtered.length) {
        handleOpen(filtered[index - RECENT_OFFSET].path);
      }
    },
    [filtered, handleOpen, handleOpenFolder, handleSystemPicker],
  );

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown' || (e.key === 'j' && e.ctrlKey)) {
      e.preventDefault();
      setIsKeyboardNav(true);
      stopFollowing();
      setSelectedIndex((i) => (i + 1) % itemCount);
    } else if (e.key === 'ArrowUp' || (e.key === 'k' && e.ctrlKey)) {
      e.preventDefault();
      setIsKeyboardNav(true);
      stopFollowing();
      setSelectedIndex((i) => (i - 1 + itemCount) % itemCount);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (query.trim() && looksLikeDirectPath(query.trim())) {
        // Looks like a path: open it directly, as a folder or a file
        void handleTypedPath(query.trim());
      } else {
        handleSelect(selectedIndex);
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (
      // The letter typed; the physical key only when the layout types no
      // Latin letter there (Cyrillic, Greek), so Dvorak's Cmd+E is not taken.
      (e.key.toLowerCase() === 'd' || (!/^[a-z]$/i.test(e.key) && e.code === 'KeyD')) &&
      (isApple ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) &&
      !e.altKey &&
      !e.shiftKey
    ) {
      // Add or remove the selected file from Favorites: Cmd+D on Apple platforms (Ctrl+D
      // there stays the text field's delete forward), Ctrl+D elsewhere. A
      // held key toggles once.
      e.preventDefault();
      if (e.repeat) return;
      const row = filtered[selectedIndex - RECENT_OFFSET];
      if (row) toggleFavorite(row.path);
    } else if (
      // Remove the selected file from Recent: Shift+Delete, which on a Mac's
      // own keyboard is the key that types Backspace. With text in the field
      // both go on deleting it. A held key removes one file.
      e.shiftKey &&
      (e.key === 'Delete' || (isApple && e.key === 'Backspace')) &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.altKey &&
      query === ''
    ) {
      e.preventDefault();
      if (e.repeat) return;
      const row = filtered[selectedIndex - RECENT_OFFSET];
      if (row && !row.favorite) removeRecent(row.path);
    }
  };

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[100] flex items-start justify-center pt-[15vh]"
      onClick={onClose}
    >
      <div className="absolute inset-0 bg-black/40 overlay-backdrop-enter" />

      <div
        className="relative w-full max-w-lg bg-surface-raised rounded-xl shadow-2xl border border-border overflow-hidden overlay-panel-enter"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Input */}
        <div className="flex items-center px-4 border-b border-border">
          <svg
            className="w-4 h-4 text-content-muted shrink-0"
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
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => {
              // Every edit re-selects the best match, even after the arrow
              // keys or the mouse moved selection somewhere else.
              cancelClassify();
              stopFollowing();
              setQuery(e.target.value);
              setSelectedIndex(
                initialIndexFor(
                  fileRows(favoriteFiles, recentFiles, e.target.value),
                  e.target.value,
                ),
              );
            }}
            onKeyDown={handleKeyDown}
            placeholder="File path or name..."
            className="flex-1 px-3 py-3 text-sm bg-transparent text-content focus:outline-none placeholder:text-content-muted"
          />
          <kbd className="text-[10px] px-1.5 py-0.5 rounded border border-border-subtle text-content-muted bg-surface">
            esc
          </kbd>
        </div>

        {/* List */}
        <div ref={listRef} className="max-h-96 overflow-y-auto py-1">
          {/* Actions */}
          <div className={filtered.length > 0 ? 'border-b border-border-subtle mb-1' : ''}>
            <button
              data-selected={selectedIndex === SYSTEM_INDEX}
              onClick={handleSystemPicker}
              onMouseMove={() => {
                if (isKeyboardNav) setIsKeyboardNav(false);
                else {
                  stopFollowing();
                  setSelectedIndex(SYSTEM_INDEX);
                }
              }}
              className={`w-full text-left px-4 py-2.5 flex items-center gap-3 text-sm transition-colors ${
                selectedIndex === SYSTEM_INDEX
                  ? 'bg-primary-bg text-primary-text'
                  : 'text-content hover:bg-tint'
              }`}
            >
              <svg
                className={`w-4 h-4 shrink-0 ${selectedIndex === SYSTEM_INDEX ? 'text-primary-text' : 'text-content-muted'}`}
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={2}
                aria-hidden="true"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M6.75 3.75h6.75l4.5 4.5v12H6.75zM13.5 3.75v4.5h4.5"
                />
              </svg>
              Open file…
            </button>
            <button
              data-selected={selectedIndex === FOLDER_INDEX}
              onClick={handleOpenFolder}
              onMouseMove={() => {
                if (isKeyboardNav) setIsKeyboardNav(false);
                else {
                  stopFollowing();
                  setSelectedIndex(FOLDER_INDEX);
                }
              }}
              className={`w-full text-left px-4 py-2.5 flex items-center gap-3 text-sm transition-colors ${
                selectedIndex === FOLDER_INDEX
                  ? 'bg-primary-bg text-primary-text'
                  : 'text-content hover:bg-tint'
              }`}
            >
              <FolderIcon
                className={`w-4 h-4 shrink-0 ${selectedIndex === FOLDER_INDEX ? 'text-primary-text' : 'text-content-muted'}`}
                strokeWidth={2}
              />
              Open folder…
            </button>
          </div>

          {/* Favorites, then recent files */}
          {filtered.map((file, i) => {
            const itemIndex = i + RECENT_OFFSET;
            const isSelected = itemIndex === selectedIndex;
            const isActive = file.path === activeFilePath;
            const actionClass = `w-6 h-6 inline-flex items-center justify-center rounded transition-opacity hover:bg-tint ${
              isSelected
                ? 'opacity-100 text-primary-text/70 hover:text-primary-text'
                : 'opacity-0 group-hover:opacity-100 text-content-muted hover:text-content'
            }`;
            const groupHeader =
              i === 0 && file.favorite ? (
                <div className="px-4 pt-2 pb-1">
                  <span className="text-[10px] font-semibold text-content-secondary uppercase tracking-wider">
                    Favorites
                  </span>
                </div>
              ) : i === favoriteCount ? (
                <div className="px-4 pt-2 pb-1 flex items-center justify-between">
                  <span className="text-[10px] font-semibold text-content-secondary uppercase tracking-wider">
                    Recent
                  </span>
                  {/* Clear empties the whole list, so it hides while a query
                      shows only some of it. */}
                  {!query && (
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        onClearRecent();
                      }}
                      className="text-[10px] text-content-secondary hover:text-danger transition-colors"
                    >
                      Clear
                    </button>
                  )}
                </div>
              ) : null;
            return (
              <div key={file.path}>
                {groupHeader}
                <div className="group relative">
                  <button
                    data-selected={isSelected}
                    onClick={() => handleOpen(file.path)}
                    onMouseMove={() => {
                      if (isKeyboardNav) setIsKeyboardNav(false);
                      else if (followPathRef.current !== file.path) {
                        stopFollowing();
                        setSelectedIndex(itemIndex);
                      }
                    }}
                    className={`w-full text-left pl-4 ${file.favorite ? 'pr-11' : 'pr-[4.5rem]'} py-2 flex items-center gap-3 transition-colors ${
                      isSelected ? 'bg-primary-bg text-primary-text' : 'text-content hover:bg-tint'
                    }`}
                  >
                    <svg
                      className={`w-4 h-4 shrink-0 ${isSelected ? 'text-primary-text' : 'text-content-muted'}`}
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
                    <div className="flex-1 min-w-0">
                      <div className="text-sm font-medium truncate">
                        {file.name}
                        {isActive && (
                          <span
                            className={`ml-2 text-[10px] font-normal ${isSelected ? 'text-primary-text/70' : 'text-content-muted'}`}
                          >
                            active
                          </span>
                        )}
                      </div>
                      <div
                        className={`text-xs truncate ${isSelected ? 'text-primary-text/60' : 'text-content-muted'}`}
                      >
                        {file.path}
                      </div>
                    </div>
                  </button>
                  {/* Keep focus in the input, so the keys go on working. */}
                  <div className="absolute right-3 top-1/2 -translate-y-1/2 flex items-center gap-0.5">
                    <button
                      type="button"
                      tabIndex={-1}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleFavorite(file.path);
                      }}
                      aria-label={
                        file.favorite
                          ? `Remove ${file.name} from Favorites`
                          : `Add ${file.name} to Favorites`
                      }
                      title={`${file.favorite ? 'Remove from Favorites' : 'Add to Favorites'} (${isApple ? '⌘D' : 'Ctrl+D'})`}
                      className={actionClass}
                    >
                      <StarIcon className="w-3.5 h-3.5" filled={file.favorite} />
                    </button>
                    {!file.favorite && (
                      <button
                        type="button"
                        tabIndex={-1}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={(e) => {
                          e.stopPropagation();
                          removeRecent(file.path);
                        }}
                        aria-label={`Remove ${file.name} from Recent`}
                        title={`Remove from Recent (${isApple ? '⇧⌫' : 'Shift+Delete'})`}
                        className={actionClass}
                      >
                        <svg
                          className="w-3 h-3"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth={2.25}
                          strokeLinecap="round"
                          aria-hidden="true"
                        >
                          <path d="M6 6l12 12M18 6L6 18" />
                        </svg>
                      </button>
                    )}
                  </div>
                </div>
              </div>
            );
          })}

          {/* Empty state when filtering yields no results */}
          {filtered.length === 0 && query && !looksLikeDirectPath(query) && (
            <div className="px-4 py-6 text-center text-sm text-content-muted">
              No matching files
            </div>
          )}

          {/* Path hint when typing a path */}
          {query && looksLikeDirectPath(query) && (
            <div className="px-4 py-3 text-xs text-content-muted border-b border-border-subtle">
              Press{' '}
              <kbd className="px-1 py-0.5 rounded border border-border-subtle bg-surface text-[10px]">
                Enter
              </kbd>{' '}
              to open <span className="text-content font-medium">{query}</span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
