import { useEffect, useRef } from 'react';
import type { RecentFile } from '../hooks/useRecentFiles';
import { getParentDir, middleTruncatePath, tildeShortenPath } from '../lib/path-utils';
import { isApplePlatform } from '../lib/platform';
import { timeAgo } from '../lib/time-ago';
import { AppLogo } from './AppLogo';
import { PinIcon } from './icons';
import type { PinnedFile } from '../hooks/usePinnedFiles';

interface Props {
  /** Pinned files, newest pin first. */
  pinnedFiles: PinnedFile[];
  /** Recent files, without the pinned ones. */
  recentFiles: RecentFile[];
  /** The path a pin sent under `path` was stored as (see FileOpener). */
  canonicalPinPath?: (path: string) => string;
  homeDir?: string;
  /** True when the left panel is open, so the card can point at the Explorer. */
  explorerShown: boolean;
  onOpenPicker: () => void;
  onOpenRecent: (path: string) => void;
  onTogglePin: (path: string) => void;
  onRemoveRecent: (path: string) => void;
  onClearRecent: () => void;
  onOpenPalette: () => void;
  onOpenShortcuts: () => void;
}

const MAX_SHOWN = 5;

const WEEK_MS = 7 * 86_400_000;

/** "12m ago" for the last week, then a short date ("Nov 28"). */
function openedLabel(openedAt: string): string | null {
  const then = new Date(openedAt);
  if (Number.isNaN(then.getTime())) return null;
  if (Date.now() - then.getTime() < WEEK_MS) return timeAgo(openedAt);
  const sameYear = then.getFullYear() === new Date().getFullYear();
  return then.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
  });
}

const hintButtonClass =
  'h-7 px-2 inline-flex items-center gap-2 rounded-md text-[12px] text-content-muted hover:text-content hover:bg-tint transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40';

const rowActionInlineClass =
  'w-6 h-6 inline-flex items-center justify-center rounded text-content-muted hover:text-content hover:bg-tint opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40';

const rowActionClass = `absolute right-1.5 top-1/2 -translate-y-1/2 ${rowActionInlineClass}`;

const kbdClass =
  'px-1 rounded border border-border-subtle bg-surface font-sans text-[11px] leading-[16px] text-content-muted';

/**
 * What the page shows with no file open: how to open one, plus the last few
 * files so picking up where you left off is one click.
 */
export function NoFileOpen({
  pinnedFiles,
  recentFiles,
  canonicalPinPath,
  homeDir = '',
  explorerShown,
  onOpenPicker,
  onOpenRecent,
  onTogglePin,
  onRemoveRecent,
  onClearRecent,
  onOpenPalette,
  onOpenShortcuts,
}: Props) {
  const isMac = isApplePlatform();
  const openKeys = isMac ? '⌘O' : 'Ctrl+O';
  const paletteKeys = isMac ? '⌘K' : 'Ctrl+K';
  const recent = recentFiles.slice(0, MAX_SHOWN);
  const listRef = useRef<HTMLUListElement>(null);
  const openButtonRef = useRef<HTMLButtonElement>(null);
  // Removing a row unmounts the focused remove button. Focus goes to the row
  // that takes its place (or the one above, or Open file) so the keyboard
  // keeps its place.
  const refocusRowRef = useRef<number | null>(null);
  useEffect(() => {
    const index = refocusRowRef.current;
    if (index === null) return;
    refocusRowRef.current = null;
    const rows = listRef.current?.querySelectorAll<HTMLButtonElement>('[data-recent-row]');
    const target = rows?.[Math.min(index, rows.length - 1)];
    (
      target ?? document.querySelector<HTMLButtonElement>('[data-testid="no-file-open-button"]')
    )?.focus();
  }, [recentFiles]);
  // Pinning or unpinning moves the row to the other list, which unmounts the
  // focused button. From the keyboard, focus goes to the same file's pin
  // button in its new place, so Enter again undoes it.
  const refocusPinRef = useRef<string | null>(null);
  useEffect(() => {
    const path = refocusPinRef.current;
    if (path === null) return;
    refocusPinRef.current = null;
    const button = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[data-no-file-open-pin]'),
    ).find((b) => {
      const at = b.dataset.noFileOpenPin;
      return at === path || at === canonicalPinPath?.(path);
    });
    (button ?? openButtonRef.current)?.focus();
  }, [pinnedFiles, recentFiles, canonicalPinPath]);
  const togglePinFrom = (e: React.MouseEvent, path: string) => {
    // Only from the keyboard (no click count): a mouse click leaves focus alone.
    if (e.detail === 0) refocusPinRef.current = path;
    onTogglePin(path);
  };

  return (
    <div
      data-testid="no-file-open"
      className="absolute inset-0 z-20 overflow-y-auto bg-surface flex justify-center px-6 pt-[16vh] pb-8"
    >
      <div className="w-full max-w-md flex flex-col items-center">
        <AppLogo className="w-14 h-16 text-content-muted" />

        <h2 className="mt-5 text-[15px] font-semibold text-content">No file open</h2>

        <button
          type="button"
          ref={openButtonRef}
          onClick={onOpenPicker}
          data-testid="no-file-open-button"
          title={explorerShown ? 'Or pick one from the Explorer' : undefined}
          className="mt-4 inline-flex items-center gap-2.5 pl-3.5 pr-2 py-1.5 rounded-lg border border-border bg-surface text-[13px] font-medium text-content shadow-sm hover:bg-surface-inset transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
        >
          Open file…
          <kbd className={kbdClass} aria-hidden="true">
            {openKeys}
          </kbd>
        </button>

        {/* Where the app teaches its two other shortcuts: with no document
            open there is room, and nothing else to do yet. */}
        <div className="mt-3 flex items-center gap-1">
          <button
            type="button"
            onClick={onOpenPalette}
            data-palette-hint
            className={hintButtonClass}
          >
            Command palette
            <kbd className={kbdClass} aria-hidden="true">
              {paletteKeys}
            </kbd>
          </button>
          <button
            type="button"
            onClick={onOpenShortcuts}
            data-shortcuts-hint
            className={hintButtonClass}
          >
            Keyboard shortcuts
            <kbd className={kbdClass} aria-hidden="true">
              ?
            </kbd>
          </button>
        </div>

        {pinnedFiles.length > 0 && (
          <div className="mt-12 w-full">
            <div className="px-1 mb-1.5">
              <span className="text-[11px] font-medium uppercase tracking-wide text-content-muted">
                Pinned
              </span>
            </div>
            <ul className="-mx-1">
              {pinnedFiles.map((file) => (
                <li key={file.path} className="group relative">
                  <button
                    type="button"
                    onClick={() => onOpenRecent(file.path)}
                    title={file.path}
                    data-pinned-row
                    className="w-full min-w-0 flex items-center gap-2.5 px-2 py-1.5 pr-9 rounded-md text-left group-hover:bg-tint transition-colors focus-visible:outline-none focus-visible:bg-tint"
                  >
                    <FileGlyph />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[13px] text-content">{file.name}</span>
                      <span className="block truncate text-[11px] leading-4 text-content-muted">
                        {middleTruncatePath(tildeShortenPath(getParentDir(file.path), homeDir), 48)}
                      </span>
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={(e) => togglePinFrom(e, file.path)}
                    data-no-file-open-pin={file.path}
                    aria-label={`Unpin ${file.name}`}
                    title="Unpin"
                    className={rowActionClass}
                  >
                    <PinIcon className="w-3.5 h-3.5" filled />
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}

        {recent.length > 0 && (
          <div className={`${pinnedFiles.length > 0 ? 'mt-6' : 'mt-12'} w-full`}>
            <div className="px-1 mb-1.5 flex items-baseline justify-between">
              <span className="text-[11px] font-medium uppercase tracking-wide text-content-muted">
                Recent
              </span>
              <button
                type="button"
                onClick={() => {
                  // The list and this button go away; Open file keeps the
                  // keyboard's place.
                  openButtonRef.current?.focus();
                  onClearRecent();
                }}
                data-testid="no-file-open-clear-recent"
                className="text-[11px] text-content-muted hover:text-content hover:underline underline-offset-2 rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
              >
                Clear
              </button>
            </div>
            {/* No box and no dividers: rows tint on hover, and the time
                gives way to a remove button. */}
            <ul ref={listRef} className="-mx-1">
              {recent.map((file, index) => {
                const opened = openedLabel(file.openedAt);
                return (
                  <li key={file.path} className="group relative">
                    <button
                      type="button"
                      onClick={() => onOpenRecent(file.path)}
                      title={file.path}
                      data-recent-row
                      className="w-full min-w-0 flex items-center gap-2.5 px-2 py-1.5 rounded-md text-left group-hover:bg-tint transition-colors focus-visible:outline-none focus-visible:bg-tint"
                    >
                      <FileGlyph />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13px] text-content">{file.name}</span>
                        <span className="block truncate text-[11px] leading-4 text-content-muted">
                          {middleTruncatePath(
                            tildeShortenPath(getParentDir(file.path), homeDir),
                            48,
                          )}
                        </span>
                      </span>
                      {/* Holds the row's right edge for the remove button, so
                          the name never runs under it. */}
                      <span className="shrink-0 min-w-[3.25rem] pl-3 text-right text-[11px] text-content-muted group-hover:invisible group-focus-within:invisible">
                        {opened}
                      </span>
                    </button>
                    <span className="absolute right-1.5 top-1/2 -translate-y-1/2 flex items-center gap-0.5">
                      <button
                        type="button"
                        onClick={(e) => togglePinFrom(e, file.path)}
                        data-no-file-open-pin={file.path}
                        aria-label={`Pin ${file.name}`}
                        title="Pin"
                        className={rowActionInlineClass}
                      >
                        <PinIcon className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          // Only from the keyboard (no click count): a mouse
                          // click on a row's × leaves focus alone.
                          if (e.detail === 0) {
                            refocusRowRef.current = index;
                          }
                          onRemoveRecent(file.path);
                        }}
                        aria-label={`Remove ${file.name} from Recent`}
                        title="Remove from Recent"
                        className={rowActionInlineClass}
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
                    </span>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}

function FileGlyph() {
  return (
    <svg
      className="w-3.5 h-3.5 shrink-0 text-content-faint"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      aria-hidden="true"
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5Z"
      />
      <path strokeLinecap="round" strokeLinejoin="round" d="M14 3v5h5" />
    </svg>
  );
}
