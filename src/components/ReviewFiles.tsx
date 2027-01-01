import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useButtonMenu } from '../hooks/useButtonMenu';
import { useKeepInWindow } from '../hooks/useKeepInWindow';
import type { ReviewFile } from '../lib/elsewhere-in-review';

interface ReviewFilesProps {
  files: readonly ReviewFile[];
  /** The file on screen, marked when it is one of these. */
  activeFilePath: string | null;
  onOpen: (path: string) => void;
  /** The files take no clicks: another review's row was under the pointer a moment ago. */
  inert?: boolean;
  /** Told when the menu that stands in for a list too wide to show opens or closes. */
  onMenuOpenChange?: (open: boolean) => void;
}

/** What a file's count says in words: a closed or unread file may have some this page cannot see. */
function spokenCount(open: ReviewFile['open']): string {
  if (open === 'closed') return 'tab closed';
  if (open === 'unread') return 'could not be read';
  if (open === 'opening') return 'opening';
  if (open === 0) return 'no open comments';
  return `${open} open comment${open === 1 ? '' : 's'}`;
}

/** Everything a file's button or menu item says, the same in both. */
function fileProps({ path, name, folder, open }: ReviewFile, activeFilePath: string | null) {
  const count = spokenCount(open);
  return {
    title: `${path}\n${count[0].toUpperCase()}${count.slice(1)}`,
    'aria-label': `${name}${folder ? ` in ${folder}` : ''}, ${count}`,
    'aria-current': path === activeFilePath ? ('true' as const) : undefined,
  };
}

function FileText({ file }: { file: ReviewFile }) {
  return (
    <>
      <span className="min-w-0 truncate">{file.name}</span>
      {file.folder && (
        <span className="min-w-0 max-w-[96px] shrink-[100] truncate text-[12px] text-content-secondary">
          {file.folder}
        </span>
      )}
    </>
  );
}

const openCount = ({ open }: ReviewFile) => (typeof open === 'number' && open > 0 ? open : null);

/** Room for the "Review files (12)" button, with a little to spare. */
const MENU_WIDTH = 140;
/** Below this not even "Files" can be read, so the row goes without. */
const LEAST_WIDTH = 48;
/** The row's gap before the files, kept inside the slot so it goes when they do. */
const GAP = 8;

const CONTROL =
  'h-6 shrink-0 flex items-center gap-1.5 px-2 rounded-md border text-[13px] text-content whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-content';
const CONTROL_REST = 'border-control-border hover:bg-tint';

/**
 * The files of the review in the docked row, each a button that goes to it,
 * with its open comments as its tab counts them. They stay one row: when the
 * list does not fit in what the row's status and actions leave, one "Review
 * files (3)" button takes its place and opens them as a menu.
 *
 * The slot's width never depends on what it shows (it starts at the button's
 * width and takes what is left), so the choice cannot flip back and forth.
 */
export function ReviewFiles({
  files,
  activeFilePath,
  onOpen: onOpenProp,
  inert = false,
  onMenuOpenChange,
}: ReviewFilesProps) {
  const onOpen = (path: string) => {
    if (!inert) onOpenProp(path);
  };
  const slotRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [show, setShow] = useState<'list' | 'menu' | 'short-menu' | 'none'>('list');
  const fits = show === 'list';
  const measure = useCallback(() => {
    const slot = slotRef.current;
    const list = listRef.current;
    // Not laid out (hidden during start-up, or no layout at all): keep what shows.
    if (!slot || !list || list.offsetWidth === 0) return;
    const room = slot.clientWidth - GAP;
    setShow(
      list.offsetWidth <= room
        ? 'list'
        : room >= MENU_WIDTH
          ? 'menu'
          : room >= LEAST_WIDTH
            ? 'short-menu'
            : 'none',
    );
  }, []);
  // After every render, before paint: a name or a count may have changed.
  useLayoutEffect(measure);
  useLayoutEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    if (slotRef.current) observer.observe(slotRef.current);
    if (listRef.current) observer.observe(listRef.current);
    return () => observer.disconnect();
  }, [measure]);

  return (
    <div
      ref={slotRef}
      data-row-files
      // header-fit.ts reads the basis as the least the row needs here, so the
      // actions fold before the button is squeezed. In a page narrower than
      // even that, the status and then the button give way, never Send.
      style={{ flexBasis: MENU_WIDTH + GAP, marginLeft: -GAP }}
      className={`relative grow shrink min-w-0 flex items-center ${inert ? 'pointer-events-none' : ''}`}
    >
      {/* Still laid out while the menu stands in, to know when it fits again.
          Invisible, so nothing in it can be reached. */}
      <div
        style={fits ? { marginLeft: GAP } : undefined}
        className={fits ? '' : 'absolute inset-0 overflow-hidden invisible'}
      >
        <div
          ref={listRef}
          role="group"
          aria-label="Files in this review"
          aria-disabled={inert || undefined}
          className="w-max flex items-center gap-1.5"
        >
          {files.map((file) => (
            <button
              key={file.path}
              type="button"
              {...fileProps(file, activeFilePath)}
              onClick={() => onOpen(file.path)}
              className={`${CONTROL} max-w-[220px] ${
                file.path === activeFilePath ? 'border-primary bg-surface' : CONTROL_REST
              }`}
            >
              <FileText file={file} />
              {openCount(file) !== null && (
                <span className="shrink-0 tabular-nums text-content-secondary">
                  {openCount(file)}
                </span>
              )}
            </button>
          ))}
        </div>
      </div>
      {(show === 'menu' || show === 'short-menu') && (
        <FilesMenu
          short={show === 'short-menu'}
          files={files}
          activeFilePath={activeFilePath}
          onOpen={onOpen}
          onMenuOpenChange={onMenuOpenChange}
        />
      )}
    </div>
  );
}

function FilesMenu({
  files,
  activeFilePath,
  onOpen,
  onMenuOpenChange,
  short,
}: ReviewFilesProps & { short: boolean }) {
  const { open, closeToButton, ref, buttonRef, menuRef, onButtonClick, onMenuKeyDown } =
    useButtonMenu();
  useKeepInWindow(open, menuRef, ref);
  const onOpenChangeRef = useRef(onMenuOpenChange);
  onOpenChangeRef.current = onMenuOpenChange;
  useEffect(() => {
    if (!open) return;
    onOpenChangeRef.current?.(true);
    return () => onOpenChangeRef.current?.(false);
  }, [open]);

  return (
    <div ref={ref} style={{ marginLeft: GAP }} className="relative min-w-0">
      <button
        ref={buttonRef}
        type="button"
        className={`${CONTROL} max-w-full ${open ? 'border-control-border bg-tint' : CONTROL_REST}`}
        onClick={onButtonClick}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Review files (${files.length})`}
      >
        <span className="min-w-0 truncate">
          {short ? 'Files' : 'Review files'} ({files.length})
        </span>
        <svg
          className="w-3 h-3 shrink-0"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={2}
          aria-hidden
        >
          <path strokeLinecap="round" strokeLinejoin="round" d="m6 15 6-6 6 6" />
        </svg>
      </button>
      {open && (
        <div
          ref={menuRef}
          role="menu"
          onKeyDown={onMenuKeyDown}
          aria-label="Files in this review"
          className="absolute left-0 bottom-full z-50 mb-1 w-max min-w-56 max-w-[min(360px,calc(100vw-32px))] max-h-[calc(100vh-7rem)] overflow-y-auto overscroll-contain rounded-lg border border-border bg-surface shadow-lg py-1"
        >
          {files.map((file) => (
            <button
              key={file.path}
              type="button"
              role="menuitem"
              {...fileProps(file, activeFilePath)}
              onClick={() => {
                closeToButton();
                onOpen(file.path);
              }}
              className={`w-full flex items-center gap-1.5 px-3 py-1.5 text-left text-[13px] text-content transition-colors ${
                file.path === activeFilePath ? 'bg-surface-inset font-medium' : 'hover:bg-tint'
              }`}
            >
              <FileText file={file} />
              <span className="ml-auto pl-3 shrink-0 font-normal tabular-nums text-content-secondary">
                {openCount(file) ?? (typeof file.open === 'string' && FILE_STATE[file.open])}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

const FILE_STATE = {
  closed: 'Tab closed',
  unread: 'Could not be read',
  opening: 'Opening',
} as const;
