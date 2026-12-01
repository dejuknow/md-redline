import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from 'react';
import { useDismiss } from '../hooks/useDismiss';

const CRUMB =
  'flex h-6 items-center whitespace-nowrap rounded px-1 text-xs text-content-muted hover:text-content-secondary hover:bg-tint transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40';
const ARROW =
  'shrink-0 flex h-6 w-4 items-center justify-center rounded text-xs text-content-muted/60 hover:text-content-secondary hover:bg-tint transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40';
const MENU_ITEM =
  'w-full block truncate px-3 py-1.5 text-left text-xs transition-colors hover:bg-tint';
/** The menus' widest minimum, narrowed to fit a narrower path. */
const MENU_MIN_WIDTH = 160;

export interface PathFolder {
  name: string;
  path: string;
}

/** The menu open under the path: the folded folders, or the folders in one. */
type OpenMenu = { kind: 'more' } | { kind: 'folders'; path: string; left: number };

/**
 * The explorer's folder path: the folder on screen last, each folder above it
 * a button that goes there, and each arrow after a folder a menu of the
 * folders in it, so a sibling of the next one is one pick away. Folders that
 * do not fit fold, outermost first, into a "…" button whose menu lists them;
 * the folder on screen always shows, cut short itself only when nothing else
 * is left to fold.
 */
export function ExplorerPath({
  crumbs,
  label,
  onGo,
  listFolders,
}: {
  /** Outermost first; the last is the folder on screen. */
  crumbs: string[];
  label: (path: string) => string;
  onGo: (path: string) => void;
  /** The folders in a folder, for an arrow's menu. */
  listFolders: (path: string) => Promise<PathFolder[]>;
}) {
  const navRef = useRef<HTMLElement | null>(null);
  const measureRef = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(0);
  // How many folders, from the outermost, sit in the "…" menu.
  const [folded, setFolded] = useState(0);
  const [open, setOpen] = useState<OpenMenu | null>(null);
  // The folders listed for the arrow menu last opened; null while loading.
  const [folders, setFolders] = useState<{
    path: string;
    items: PathFolder[] | null;
    failed?: boolean;
  } | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  // The button that opened the menu, to hand the focus back to on Escape.
  const triggerRef = useRef<HTMLElement | null>(null);
  // A menu opened from the keyboard takes the focus once it has items.
  const focusOnOpenRef = useRef(false);
  // The latest arrow menu request; an earlier one landing late is dropped.
  const requestRef = useRef(0);
  const close = useCallback(() => {
    if (menuRef.current?.contains(document.activeElement)) triggerRef.current?.focus();
    setOpen(null);
  }, []);
  // Every trigger and menu is inside the path, so a press on another arrow
  // switches menus rather than closing and reopening.
  useDismiss(open !== null, navRef, close);

  useLayoutEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    setWidth(nav.clientWidth);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => setWidth(nav.clientWidth));
    observer.observe(nav);
    return () => observer.disconnect();
  }, []);

  // Measured from a hidden copy of the whole path, each folder with the
  // arrow after it, and the "…" with its own.
  useLayoutEffect(() => {
    const measure = measureRef.current;
    if (!measure || width === 0) return;
    const items = Array.from(measure.children) as HTMLElement[];
    const more = items.pop()!.offsetWidth;
    const widths = items.map((el) => el.offsetWidth);
    const total = widths.reduce((a, b) => a + b, 0);
    if (total <= width) {
      setFolded(0);
      return;
    }
    let used = more + widths[widths.length - 1];
    let first = widths.length - 1;
    while (first > 0 && used + widths[first - 1] <= width) {
      first -= 1;
      used += widths[first];
    }
    setFolded(first);
  }, [crumbs, width, label]);

  // Never the folder on screen, whatever a longer path left behind.
  const foldCount = Math.min(folded, Math.max(0, crumbs.length - 1));
  const hidden = crumbs.slice(0, foldCount);
  const shown = crumbs.slice(foldCount);

  // A new folder on screen, a different fit or a resized panel closes any
  // menu: its trigger may be gone or have moved.
  const current = crumbs[crumbs.length - 1];
  useLayoutEffect(() => setOpen(null), [current, foldCount, width]);

  const opened = (e: MouseEvent<HTMLButtonElement>) => {
    triggerRef.current = e.currentTarget;
    // A click from Enter or Space has no pointer behind it.
    focusOnOpenRef.current = e.detail === 0;
  };

  const openFolders = (path: string, e: MouseEvent<HTMLButtonElement>) => {
    if (open?.kind === 'folders' && open.path === path) {
      setOpen(null);
      return;
    }
    opened(e);
    const nav = navRef.current;
    const left = nav
      ? e.currentTarget.getBoundingClientRect().left - nav.getBoundingClientRect().left
      : 0;
    setOpen({ kind: 'folders', path, left });
    setFolders({ path, items: null });
    const request = ++requestRef.current;
    listFolders(path).then(
      (items) => {
        if (requestRef.current === request) setFolders({ path, items });
      },
      () => {
        if (requestRef.current === request) setFolders({ path, items: [], failed: true });
      },
    );
  };

  // Into the menu, on the folder on the path if it lists it, once there is
  // something to focus.
  useLayoutEffect(() => {
    if (!open || !focusOnOpenRef.current) return;
    const items = menuRef.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]');
    if (!items || items.length === 0) return;
    focusOnOpenRef.current = false;
    const checked = menuRef.current?.querySelector<HTMLElement>('[aria-checked="true"]');
    (checked ?? items[0]).focus();
  }, [open, folders]);

  const onMenuKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('[role^="menuitem"]'));
    if (items.length === 0) return;
    const at = items.indexOf(document.activeElement as HTMLElement);
    let next: HTMLElement;
    if (e.key === 'ArrowDown') next = items[(at + 1) % items.length];
    else if (e.key === 'ArrowUp') next = items[(at - 1 + items.length) % items.length];
    else if (e.key === 'Home') next = items[0];
    else if (e.key === 'End') next = items[items.length - 1];
    else return;
    e.preventDefault();
    next.focus();
  };

  // The arrow after a folder, and the folder after it on the path (marked in
  // its menu).
  const arrow = (path: string) => {
    const expanded = open?.kind === 'folders' && open.path === path;
    return (
      <button
        type="button"
        className={`${ARROW} ${expanded ? 'bg-tint text-content-secondary' : ''}`}
        onClick={(e) => openFolders(path, e)}
        aria-label={`Folders in ${label(path)}`}
        aria-haspopup="menu"
        aria-expanded={expanded}
        title={`Folders in ${label(path)}`}
      >
        ›
      </button>
    );
  };

  const menuMinWidth = Math.min(MENU_MIN_WIDTH, width);
  const menuStyle = (left: number) => {
    const clamped = Math.max(0, Math.min(left, width - menuMinWidth));
    return { left: clamped, minWidth: menuMinWidth, maxWidth: width - clamped };
  };
  const MENU =
    'absolute top-full z-50 mt-1 max-h-72 overflow-y-auto rounded-lg border border-border bg-surface shadow-lg py-1';

  let menu = null;
  if (open?.kind === 'more') {
    menu = (
      <div
        ref={menuRef}
        role="menu"
        aria-label="More folders"
        className={MENU}
        style={menuStyle(0)}
        onKeyDown={onMenuKeyDown}
      >
        {hidden.map((path) => (
          <button
            key={path}
            type="button"
            role="menuitem"
            title={path}
            className={`${MENU_ITEM} text-content`}
            onClick={() => {
              setOpen(null);
              onGo(path);
            }}
          >
            {label(path)}
          </button>
        ))}
      </div>
    );
  } else if (open?.kind === 'folders') {
    const next = crumbs[crumbs.indexOf(open.path) + 1];
    const list = folders?.path === open.path ? folders : null;
    menu = (
      <div
        ref={menuRef}
        role="menu"
        aria-label={`Folders in ${label(open.path)}`}
        className={MENU}
        style={menuStyle(open.left)}
        onKeyDown={onMenuKeyDown}
      >
        {!list?.items ? (
          <div className="px-3 py-1.5 text-xs text-content-muted">Loading…</div>
        ) : list.items.length === 0 ? (
          <div className="px-3 py-1.5 text-xs text-content-muted">
            {list.failed ? 'Could not list folders' : 'No folders'}
          </div>
        ) : (
          list.items.map((folder) => (
            <button
              key={folder.path}
              type="button"
              role="menuitemradio"
              aria-checked={folder.path === next}
              title={folder.path}
              className={`${MENU_ITEM} ${
                folder.path === next ? 'font-medium text-content' : 'text-content-secondary'
              }`}
              onClick={() => {
                setOpen(null);
                onGo(folder.path);
              }}
            >
              {folder.name}
            </button>
          ))
        )}
      </div>
    );
  }

  return (
    <nav
      ref={navRef}
      aria-label="Folder path"
      data-explorer-path
      className="relative min-w-0 flex-1 flex items-center"
    >
      <div
        ref={measureRef}
        aria-hidden
        className="invisible absolute left-0 top-0 flex whitespace-nowrap"
      >
        {crumbs.map((path, i) => (
          <span key={path} className="flex shrink-0">
            <span className={CRUMB}>{label(path)}</span>
            {/* The folder on screen has no arrow after it. */}
            {i < crumbs.length - 1 && <span className={ARROW}>›</span>}
          </span>
        ))}
        <span className="flex shrink-0">
          <span className={CRUMB}>…</span>
          <span className={ARROW}>›</span>
        </span>
      </div>

      {hidden.length > 0 && (
        <span className="shrink-0 flex items-center">
          <button
            type="button"
            className={`${CRUMB} ${open?.kind === 'more' ? 'bg-tint text-content' : ''}`}
            onClick={(e) => {
              if (open?.kind !== 'more') opened(e);
              setOpen((o) => (o?.kind === 'more' ? null : { kind: 'more' }));
            }}
            aria-label="More folders"
            aria-haspopup="menu"
            aria-expanded={open?.kind === 'more'}
            title="More folders"
          >
            …
          </button>
          {arrow(hidden[hidden.length - 1])}
        </span>
      )}

      {shown.map((path, i) =>
        i === shown.length - 1 ? (
          <span
            key={path}
            aria-current="location"
            title={path}
            className="min-w-0 truncate px-1 text-xs text-content"
          >
            {label(path)}
          </span>
        ) : (
          <span key={path} className="shrink-0 flex items-center">
            <button type="button" onClick={() => onGo(path)} title={path} className={CRUMB}>
              {label(path)}
            </button>
            {arrow(path)}
          </span>
        ),
      )}

      {menu}
    </nav>
  );
}
