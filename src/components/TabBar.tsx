import {
  useState,
  useRef,
  useEffect,
  useLayoutEffect,
  useCallback,
  useMemo,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import type { TabState } from '../hooks/useTabs';
import { useButtonMenu } from '../hooks/useButtonMenu';
import { useKeepInWindow } from '../hooks/useKeepInWindow';
import { getPathBasename, tabDisambiguators } from '../lib/path-utils';

interface Tab {
  filePath: string;
  error: string | null;
  errorKind?: TabState['errorKind'];
  editMode?: boolean;
  /** Set once the file has loaded in this tab. */
  lastSaved?: Date | null;
}

// A tab waiting on a folder permission is not a failed tab, so its marker is
// neutral. Red stays for the errors the user cannot resolve by answering a
// prompt. Muted rather than faint: this dot is the only signal a background
// denied tab gets, and faint sits under the 3:1 non-text contrast minimum.
function errorDotClass(tab: Tab): string {
  return tab.errorKind === 'access-denied' ? 'bg-content-muted' : 'bg-danger';
}

// The mark is small and unlabelled, so the tab's tooltip has to carry the meaning.
const EDIT_LABEL = 'Edit mode';

function tabTitle(tab: Tab): string {
  const lines = [tab.filePath];
  if (tab.editMode) lines.push(EDIT_LABEL);
  if (tab.error) {
    lines.push(
      tab.errorKind !== 'access-denied'
        ? `Failed to load: ${tab.error}`
        : tab.lastSaved
          ? 'Folder no longer allowed'
          : 'Folder not allowed yet',
    );
  }
  return lines.join('\n');
}

/**
 * "This file has resolved comments" (#160): a check in the resolved green, the
 * same meaning as the density strip's resolved ticks. Not a number, because a
 * number on a tab reads as work left, and outline against fill was all that
 * told it apart from the open count. Drawn beside an open count too, so a file
 * with both still turns up when scanning the tabs for resolved comments. The
 * count is in the tooltip and, through the hidden text, the tab's accessible
 * name. Its ink is held to 3:1 on every tab surface by theme-contrast.test.
 */
// A tab left in edit mode types into the file, and the Read | Edit control
// only speaks for the active tab, so each tab carries its own mark, in the
// colour of that control's Edit. Leads the name, so truncation and the
// hover close button never hide it. The words are in the tab's tooltip and,
// after the name, in its accessible name (EditModeText). Both views edit, so
// the mark is the same in each.
function EditingMark() {
  return (
    <span data-tab-editing="" className="shrink-0 inline-flex text-primary-text" aria-hidden="true">
      <svg
        className="w-3 h-3"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M10.5 2.5l3 3-8 8H2.5v-3z" />
        <path d="M8.5 4.5l3 3" />
      </svg>
    </span>
  );
}

function EditModeText() {
  return <span className="sr-only">, {EDIT_LABEL}</span>;
}

function ResolvedMark({ count }: { count: number }) {
  const label = `${count} resolved`;
  return (
    <span data-resolved-mark title={label} className="shrink-0 inline-flex text-success-text">
      <svg
        className="w-3 h-3"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.25"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M3.5 8.5l3 3 6-7" />
      </svg>
      <span className="sr-only">{label}</span>
    </span>
  );
}

/** How far a press must travel before it drags its tab rather than clicking it. */
export const TAB_DRAG_THRESHOLD = 5;

/** Inside this many pixels of the strip's ends, a drag scrolls an overflowing strip. */
const TAB_DRAG_EDGE = 32;

/**
 * Where a dragged tab would land: the number of other tabs whose middle sits
 * left of the dragged tab's middle. `others` are the remaining tabs' slots in
 * strip order. A swap moves the passed neighbour a whole tab away, so its
 * middle jumps clear of the pointer and the order cannot flicker back.
 */
export function tabDropIndex(
  others: ReadonlyArray<{ left: number; width: number }>,
  draggedCenter: number,
): number {
  let index = 0;
  for (const slot of others) {
    if (slot.left + slot.width / 2 < draggedCenter) index++;
  }
  return index;
}

interface TabDrag {
  path: string;
  /** The pointer that pressed: another one (a finger, a pen) leaves the drag alone. */
  pointerId: number;
  startX: number;
  /** Where in the tab the pointer took hold, from its left edge. */
  grabOffset: number;
  lastX: number;
  active: boolean;
}

export interface TabContextMenuInfo {
  filePath: string;
  x: number;
  y: number;
}

interface Props {
  tabs: Tab[];
  activeFilePath: string | null;
  commentCounts: Map<string, number>;
  resolvedCommentCounts?: Map<string, number>;
  /** Files in a shown review; their tabs carry a crimson line along the top. */
  reviewFilePaths?: Set<string>;
  onSwitchTab: (path: string) => void;
  onCloseTab: (path: string) => void;
  /** A tab was dragged to a new position, counted in the strip's tab order. */
  onMoveTab?: (path: string, toIndex: number) => void;
  onOpenFile: () => void;
  onTabContextMenu?: (info: TabContextMenuInfo) => void;
}

/**
 * The narrowest the tab row gets before the strip moves its controls to a row
 * of their own: one tab at its 112px floor beside the row's own buttons (open
 * file, 36px, and the tab list with a two-digit count, 44px). The active tab,
 * which is up to 200px and does not shrink with the others, caps itself at
 * the scrollport instead (--tabs-port).
 */
export const TAB_ROW_MIN_WIDTH = 192;

/** The page's corner radius (App's data-doc-page-surface). */
const PAGE_CORNER = 10;

// Drawn inside the document panel's top row; the row background and its
// bottom rule belong to the strip, not to this component. It sits after the
// tabs' scrollport rather than inside it, so a tab can never scroll under it.
// The button stops 1px short of the bottom so the strip's rule keeps running
// under it; the hover fill is on an inner chip.
// A short hairline at a tab's left edge. Inactive tabs have no fill, so
// these mark where each one ends, and the open-file button reads as the cell
// after the last tab rather than a control floating on the frame. None touches
// the active tab, whose border already draws its edges.
const tabSeparatorClass =
  'before:absolute before:-left-px before:top-1/2 before:-translate-y-1/2 before:h-4 before:w-px before:bg-content-muted/35';

// A review's tabs: a short crimson line inside the tab's top edge, inset from
// its rounded corners so it reads as a straight mark, not a bent rail.
const tabInReviewClass =
  'after:absolute after:top-0 after:left-2.5 after:right-2.5 after:h-0.5 after:rounded-b-full after:bg-primary';

const tabActionButtonClassStrip =
  'group/open flex self-stretch mb-px w-9 items-center justify-center shrink-0 text-content-muted transition-colors hover:text-content';

export function TabBar({
  tabs,
  activeFilePath,
  commentCounts,
  resolvedCommentCounts,
  reviewFilePaths,
  onSwitchTab,
  onCloseTab,
  onMoveTab,
  onOpenFile,
  onTabContextMenu,
}: Props) {
  const badgeTextClass = 'text-[12px] px-1.5';
  // Unseen, it sits over the badge or the name's end. With a mouse the
  // pointer hovers it into view on the way; on a touch screen there is no
  // hover, so it takes no taps there and a tap on the badge switches tabs
  // (close by middle-click or the tab's menu instead).
  const renderClose = (tab: Tab, position: string) => (
    <span
      role="button"
      onClick={(e) => {
        e.stopPropagation();
        onCloseTab(tab.filePath);
      }}
      className={`${position} rounded opacity-0 [@media(hover:none)]:pointer-events-none group-hover:opacity-100 focus-visible:opacity-100 transition-opacity hover:text-content`}
      aria-label={`Close ${getPathBasename(tab.filePath)}`}
      tabIndex={-1}
    >
      <svg
        className="w-3 h-3"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={2}
      >
        <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
      </svg>
    </span>
  );
  const tabsViewportRef = useRef<HTMLDivElement>(null);
  const tabsContentRef = useRef<HTMLDivElement>(null);
  const tabButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const viewportWidthRef = useRef(-1);
  // Read inside scrollActiveTabIntoView so that callback keeps a stable
  // identity and the resize observer below survives tab switches.
  const activeFilePathRef = useRef(activeFilePath);
  activeFilePathRef.current = activeFilePath;
  // Two open files with the same name each show the folder that tells them
  // apart; the full path stays in the tooltip.
  const folderLabels = useMemo(() => tabDisambiguators(tabs.map((t) => t.filePath)), [tabs]);
  const {
    open: tabListOpen,
    close: closeTabList,
    closeToButton: closeTabListToButton,
    ref: tabListRef,
    buttonRef: tabListButtonRef,
    menuRef: tabListMenuRef,
    onButtonClick: onTabListClick,
    onMenuKeyDown: onTabListKeyDown,
  } = useButtonMenu();
  useKeepInWindow(tabListOpen, tabListMenuRef, tabListRef, { fitBelow: true });
  const [isOverflowing, setIsOverflowing] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  // Whether the strip starts on the page's left edge. A desktop shell pads it
  // (--window-inset-left) to clear its window controls in focus mode and on
  // the collapsed rail, and then no tab stands on the page's corner, so the
  // page keeps that corner rounded (#251).
  const [atPageEdge, setAtPageEdge] = useState(true);
  // Whether the active tab reaches over the row's left end, where the page's
  // corner is: the first tab at rest, or whichever one is scrolled there.
  const [activeAtRowStart, setActiveAtRowStart] = useState(false);

  const updateTabOverflow = useCallback(() => {
    const viewport = tabsViewportRef.current;
    if (!viewport) return;
    // The room the scrollport has, for the active tab to cap itself at: it
    // does not shrink with the others, so in a scrollport narrower than it, a
    // long name would be cut mid-word instead of ending in an ellipsis. The
    // row less its buttons, not the scrollport's own width: the scrollport is
    // sized to the tabs, so its width would follow the capped tab down and
    // never let it grow back. Not laid out yet (0) leaves the last value.
    const row = viewport.parentElement;
    if (row) {
      let room = row.getBoundingClientRect().width;
      for (const child of row.children) {
        if (child !== viewport) room -= child.getBoundingClientRect().width;
      }
      if (room > 0) tabsContentRef.current?.style.setProperty('--tabs-port', `${room}px`);
    }

    // Judged as if the tab list's button were not there: the room it takes must
    // not be what keeps it up once the window widens enough for the tabs.
    // The smaller margin while it is up keeps rounding from flipping the two.
    const listButton = tabListRef.current?.getBoundingClientRect().width ?? 0;
    const over = viewport.scrollWidth - viewport.clientWidth - listButton;
    setIsOverflowing(over > (listButton > 0 ? 0.5 : 1));
  }, [tabListRef]);

  // The tab's place in the row, not its rect, which a drag moves with the
  // pointer.
  const updateActiveAtRowStart = useCallback(() => {
    const viewport = tabsViewportRef.current;
    const activePath = activeFilePathRef.current;
    const tab = activePath ? tabButtonRefs.current.get(activePath) : null;
    const left = tab && viewport ? tab.offsetLeft - viewport.scrollLeft : 0;
    setActiveAtRowStart(!!tab && left < PAGE_CORNER && left + tab.offsetWidth > 0);
  }, []);

  // The inset only changes with a resize, which the observer below reports, so
  // this stays off the scroll path. A value that does not parse (no strip
  // around the bar) counts as no inset. A wrapped strip (data-wrapped) has its
  // controls on the row above, and the tab bar reaches back over the inset to
  // the page's edge, so the inset no longer counts.
  const updatePageEdge = useCallback(() => {
    const strip = tabsViewportRef.current?.closest<HTMLElement>('[data-doc-strip]');
    const inset = strip ? parseFloat(getComputedStyle(strip).paddingLeft) : 0;
    setAtPageEdge(!(inset > 0.5) || strip?.dataset.wrapped !== undefined);
  }, []);

  // Bring the active tab into view. The open-file button sits after the
  // scrollport, not inside it, so nothing in the scrollport can cover a tab
  // and it needs no scroll-padding.
  // Reports whether there was a tab to align, so a caller that tracks state
  // across calls can tell an alignment from a no-op.
  const scrollActiveTabIntoView = useCallback(() => {
    const activePath = activeFilePathRef.current;
    const tabButton = activePath ? tabButtonRefs.current.get(activePath) : null;
    if (!tabButton) return false;

    tabButton.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    return true;
  }, []);

  // Whether the whole active tab showed when last looked at, so that one that
  // then grows past the edge (its comment count arrives after the file opens)
  // can be told from one the reader scrolled away from.
  const activeTabShownRef = useRef(false);
  const isActiveTabShown = useCallback(() => {
    const activePath = activeFilePathRef.current;
    const tab = activePath && tabButtonRefs.current.get(activePath)?.getBoundingClientRect();
    const port = tabsViewportRef.current?.getBoundingClientRect();
    return !!tab && !!port && tab.left >= port.left - 1 && tab.right <= port.right + 1;
  }, []);
  // Both observers below go through this, as either can be the first to hear
  // of a tab that grew.
  const keepActiveTabShown = useCallback(() => {
    if (activeTabShownRef.current && !isActiveTabShown()) scrollActiveTabIntoView();
    activeTabShownRef.current = isActiveTabShown();
  }, [isActiveTabShown, scrollActiveTabIntoView]);

  useEffect(() => {
    const viewport = tabsViewportRef.current;
    if (!viewport) return;

    updateTabOverflow();
    updatePageEdge();

    const handleScroll = () => {
      activeTabShownRef.current = isActiveTabShown();
      updateActiveAtRowStart();
    };
    viewport.addEventListener('scroll', handleScroll, { passive: true });

    const resizeObserver =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            // The scrollport keeps narrowing after the active tab was scrolled
            // into view (the tab list's button mounts, the explorer opens, the
            // window resizes), and a scroll position computed against the old
            // width leaves the active tab clipped. Re-align on width changes
            // only, so content growth such as a new comment badge doesn't yank
            // the strip back while the user is looking at another tab.
            // Fractional width, not clientWidth: a sub-pixel settle at the end
            // of the explorer's open animation rounds to the same integer and
            // would skip the last re-align. Record the width only once an
            // alignment actually ran, so a resize that lands before the active
            // tab has mounted gets another chance.
            const width = viewport.getBoundingClientRect().width;
            if (width !== viewportWidthRef.current && scrollActiveTabIntoView()) {
              viewportWidthRef.current = width;
            }
            keepActiveTabShown();
            updateActiveAtRowStart();
            updateTabOverflow();
            updatePageEdge();
          })
        : null;

    resizeObserver?.observe(viewport);
    if (tabsContentRef.current) resizeObserver?.observe(tabsContentRef.current);
    // The strip too: a window inset that comes or goes (focus mode, a zoom
    // change) narrows its content box even when the tabs fit either way, and
    // updatePageEdge re-reads the inset from it.
    const strip = viewport.closest('[data-doc-strip]');
    if (strip) resizeObserver?.observe(strip);
    // And the bar itself: it widens over the inset when the strip wraps, which
    // moves its left edge without resizing the strip or, if the tabs fit
    // either way, the scrollport.
    if (rootRef.current) resizeObserver?.observe(rootRef.current);

    return () => {
      viewport.removeEventListener('scroll', handleScroll);
      resizeObserver?.disconnect();
    };
    // tabs.length is not a stale-closure leftover: rebuilding the observer
    // re-delivers an observation once the tabs arrive, which is the other half
    // of the retry above. The obvious simplification is to move that retry to
    // the alignment effect below, whose stated job it already is. Don't: that
    // effect aligns unconditionally, so every background tab open would pull
    // the strip off whatever the user is reading. Both halves are pinned by
    // TabBar.test.tsx.
  }, [
    tabs.length,
    scrollActiveTabIntoView,
    isActiveTabShown,
    keepActiveTabShown,
    updateActiveAtRowStart,
    updateTabOverflow,
    updatePageEdge,
  ]);

  // The active tab's own growth, which the observer above never hears of: the
  // row it is in keeps the scrollport's width whatever overflows it. A tab that
  // showed whole until then is brought back whole; one the reader scrolled away
  // from stays where it is.
  useEffect(() => {
    const tabButton = activeFilePath ? tabButtonRefs.current.get(activeFilePath) : null;
    if (!tabButton || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      keepActiveTabShown();
      // Its growth can also be what makes the tabs overflow.
      updateTabOverflow();
    });
    observer.observe(tabButton);
    return () => observer.disconnect();
  }, [activeFilePath, tabs.length, keepActiveTabShown, updateTabOverflow]);

  useEffect(() => {
    if (!activeFilePath) return;

    const frame = window.requestAnimationFrame(() => {
      scrollActiveTabIntoView();
      activeTabShownRef.current = isActiveTabShown();
      updateActiveAtRowStart();
      updateTabOverflow();
    });

    return () => window.cancelAnimationFrame(frame);
  }, [
    activeFilePath,
    scrollActiveTabIntoView,
    isActiveTabShown,
    updateActiveAtRowStart,
    updateTabOverflow,
  ]);

  useEffect(() => {
    if (!isOverflowing) closeTabList();
  }, [isOverflowing, closeTabList]);

  // Dragging a tab. Pointer events rather than HTML5 drag and drop: the
  // desktop shell takes native drops for opening files, and a drag image would
  // leave the strip. The order shown while dragging is local and the parent
  // hears once, on release. A drag never changes which tab is active.
  const dragRef = useRef<TabDrag | null>(null);
  const [dragPath, setDragPath] = useState<string | null>(null);
  const [previewOrder, setPreviewOrder] = useState<string[] | null>(null);
  const previewOrderRef = useRef<string[] | null>(null);
  previewOrderRef.current = previewOrder;
  const suppressClickRef = useRef(false);
  // The order about to change came from a drop, which leaves the strip where
  // the reader put it rather than scrolling back to the active tab.
  const droppedRef = useRef(false);
  const autoScrollFrameRef = useRef(0);
  const onMoveTabRef = useRef(onMoveTab);
  onMoveTabRef.current = onMoveTab;
  const tabPathsKey = tabs.map((t) => t.filePath).join('\n');
  const tabPathsRef = useRef<string[]>([]);
  tabPathsRef.current = tabs.map((t) => t.filePath);

  const shownTabs = useMemo(() => {
    if (!previewOrder) return tabs;
    const byPath = new Map(tabs.map((t) => [t.filePath, t]));
    return previewOrder.map((p) => byPath.get(p)).filter((t): t is Tab => !!t);
  }, [tabs, previewOrder]);

  // Before the paint, so switching or reordering tabs never shows one frame of
  // the page's rounded corner under a tab.
  useLayoutEffect(updateActiveAtRowStart, [activeFilePath, shownTabs, updateActiveAtRowStart]);

  // Lays the dragged tab under the pointer, held inside the strip, and moves
  // it to the slot its middle now sits in. Positions are the content row's
  // own (offsetLeft), so they hold while the strip scrolls.
  const followPointer = useCallback(() => {
    const drag = dragRef.current;
    const content = tabsContentRef.current;
    const order = previewOrderRef.current;
    if (!drag?.active || !content || !order) return;
    const button = tabButtonRefs.current.get(drag.path);
    if (!button) return;
    const pointer = drag.lastX - content.getBoundingClientRect().left;
    const maxLeft = Math.max(content.scrollWidth - button.offsetWidth, 0);
    const wanted = pointer - drag.grabOffset;
    const left = Math.max(0, Math.min(wanted, maxLeft));
    button.style.transform = `translateX(${left - button.offsetLeft}px)`;

    const others: { left: number; width: number }[] = [];
    for (const path of order) {
      if (path === drag.path) continue;
      const other = tabButtonRefs.current.get(path);
      if (other) others.push({ left: other.offsetLeft, width: other.offsetWidth });
    }
    // From where the pointer would put the tab, not where it is held: held at
    // the strip's end, its middle only meets the last tab's, and the end slot
    // could never be reached.
    const target = tabDropIndex(others, wanted + button.offsetWidth / 2);
    if (order.indexOf(drag.path) !== target) {
      const next = order.filter((p) => p !== drag.path);
      next.splice(target, 0, drag.path);
      previewOrderRef.current = next;
      setPreviewOrder(next);
    }
  }, []);

  // The dragged tab changed slot: its layout position moved under the
  // transform, so lay it back under the pointer before the frame paints.
  useLayoutEffect(() => {
    if (previewOrder) followPointer();
  }, [previewOrder, followPointer]);

  const endDrag = useCallback((commit: boolean) => {
    const drag = dragRef.current;
    dragRef.current = null;
    cancelAnimationFrame(autoScrollFrameRef.current);
    if (!drag) return;
    const button = tabButtonRefs.current.get(drag.path);
    if (button) button.style.transform = '';
    if (drag.active) {
      // The release ends on the tab it dragged, which would otherwise read it
      // as a click and switch to it. Only that click: one that never comes
      // (released off the tab) must not swallow a later Enter on a tab.
      suppressClickRef.current = true;
      setTimeout(() => {
        suppressClickRef.current = false;
      }, 0);
      const order = previewOrderRef.current;
      const to = order ? order.indexOf(drag.path) : -1;
      if (commit && to !== -1 && to !== tabPathsRef.current.indexOf(drag.path)) {
        droppedRef.current = true;
        onMoveTabRef.current?.(drag.path, to);
      }
    }
    previewOrderRef.current = null;
    setPreviewOrder(null);
    setDragPath(null);
  }, []);

  // Near either end of an overflowing strip, keep scrolling it while the
  // pointer stays there, so a tab can be carried past the tabs out of view.
  const autoScroll = useCallback(() => {
    const step = () => {
      const drag = dragRef.current;
      const viewport = tabsViewportRef.current;
      if (!drag?.active || !viewport) return;
      const rect = viewport.getBoundingClientRect();
      let delta = 0;
      if (drag.lastX < rect.left + TAB_DRAG_EDGE) delta = -8;
      else if (drag.lastX > rect.right - TAB_DRAG_EDGE) delta = 8;
      if (delta !== 0) {
        const before = viewport.scrollLeft;
        viewport.scrollLeft = before + delta;
        if (viewport.scrollLeft !== before) followPointer();
      }
      autoScrollFrameRef.current = requestAnimationFrame(step);
    };
    autoScrollFrameRef.current = requestAnimationFrame(step);
  }, [followPointer]);

  useEffect(() => {
    if (!dragPath) return;
    const onMove = (e: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag || e.pointerId !== drag.pointerId) return;
      // Released before these listeners were in place (a quick click): the
      // press is over, so nothing may start dragging on a later move.
      if ((e.buttons & 1) === 0) {
        endDrag(false);
        return;
      }
      drag.lastX = e.clientX;
      if (!drag.active) {
        if (Math.abs(e.clientX - drag.startX) < TAB_DRAG_THRESHOLD) return;
        drag.active = true;
        const order = tabPathsRef.current.slice();
        previewOrderRef.current = order;
        setPreviewOrder(order);
        autoScroll();
      }
      followPointer();
    };
    const isDragPointer = (e: PointerEvent) => e.pointerId === dragRef.current?.pointerId;
    const onUp = (e: PointerEvent) => {
      if (isDragPointer(e)) endDrag(true);
    };
    const onPointerCancel = (e: PointerEvent) => {
      if (isDragPointer(e)) endDrag(false);
    };
    const onCancel = () => endDrag(false);
    // Escape puts the tab back. Kept to the drag, so it does not also close
    // the find bar or clear a selection.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || !dragRef.current?.active) return;
      e.preventDefault();
      e.stopPropagation();
      endDrag(false);
    };
    // A press that drags must not also select the text it passes over.
    const onSelectStart = (e: Event) => {
      if (dragRef.current?.active) e.preventDefault();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onPointerCancel);
    window.addEventListener('blur', onCancel);
    window.addEventListener('keydown', onKey, true);
    document.addEventListener('selectstart', onSelectStart);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onPointerCancel);
      window.removeEventListener('blur', onCancel);
      window.removeEventListener('keydown', onKey, true);
      document.removeEventListener('selectstart', onSelectStart);
    };
  }, [dragPath, autoScroll, endDrag, followPointer]);

  // A tab opened or closed under a drag: the order being dragged is stale, so
  // drop the drag rather than guess where the change belongs.
  const dragTabsKeyRef = useRef(tabPathsKey);
  useEffect(() => {
    if (dragTabsKeyRef.current !== tabPathsKey && dragRef.current) endDrag(false);
    dragTabsKeyRef.current = tabPathsKey;
  }, [tabPathsKey, endDrag]);

  // The active tab moved within the same set of tabs (Move tab left / right):
  // keep it in view, or a strip that scrolls would carry it out of sight. A
  // tab opening or closing is left to the effects above, which keep a
  // background open from pulling the strip away.
  const prevOrderRef = useRef({ key: tabPathsKey, activeIndex: -1 });
  useEffect(() => {
    const paths = tabPathsKey.split('\n');
    const activeIndex = activeFilePath ? paths.indexOf(activeFilePath) : -1;
    const prev = prevOrderRef.current;
    prevOrderRef.current = { key: tabPathsKey, activeIndex };
    if (prev.key === tabPathsKey) return;
    const dropped = droppedRef.current;
    droppedRef.current = false;
    const sameTabs = prev.key.split('\n').sort().join('\n') === paths.slice().sort().join('\n');
    if (!dropped && sameTabs && activeIndex !== prev.activeIndex) scrollActiveTabIntoView();
  }, [tabPathsKey, activeFilePath, scrollActiveTabIntoView]);

  useEffect(() => () => cancelAnimationFrame(autoScrollFrameRef.current), []);

  const startTabDrag = (e: ReactPointerEvent<HTMLButtonElement>, path: string) => {
    suppressClickRef.current = false;
    // Mouse and pen only: a finger on the strip scrolls it.
    if (!onMoveTab || e.button !== 0 || e.pointerType === 'touch' || tabs.length < 2) return;
    // Not from the close button: it would stay under the pointer the whole
    // drag and take the release as a click, closing the tab just moved.
    if ((e.target as Element).closest?.('[role="button"]')) return;
    const content = tabsContentRef.current;
    const button = e.currentTarget;
    if (!content) return;
    const contentLeft = content.getBoundingClientRect().left;
    dragRef.current = {
      path,
      pointerId: e.pointerId,
      startX: e.clientX,
      grabOffset: e.clientX - contentLeft - button.offsetLeft,
      lastX: e.clientX,
      active: false,
    };
    setDragPath(path);
  };

  return (
    <div
      ref={rootRef}
      // -mb-px lays the row over the strip's bottom rule, so the active
      // tab can cover it and join the page below.
      className="flex-1 self-stretch -mb-px flex items-stretch min-w-0"
    >
      <div className="min-w-0 flex-1 flex items-stretch">
        {/* Sized to the tabs' natural widths (flex-basis auto) and allowed to
            shrink: the tabs then shrink toward their floors before anything
            scrolls, and overflow past the floors is what scrolls. */}
        <div ref={tabsViewportRef} className="min-w-0 h-full overflow-x-auto no-scrollbar">
          {/* Positioned, so it is the tabs' offsetParent: a drag measures the
              tabs in this row's own coordinates, which hold while it scrolls. */}
          <div ref={tabsContentRef} className="relative flex h-full items-end gap-0.5">
            {shownTabs.map((tab, index) => {
              const isActive = tab.filePath === activeFilePath;
              const fileName = getPathBasename(tab.filePath) || tab.filePath;
              const count = commentCounts.get(tab.filePath) ?? 0;
              const resolvedCount = resolvedCommentCounts?.get(tab.filePath) ?? 0;
              const hasMarks = count > 0 || resolvedCount > 0 || !!tab.error;
              const inReview = reviewFilePaths?.has(tab.filePath) ?? false;
              const isDragged = previewOrder !== null && tab.filePath === dragPath;
              return (
                <button
                  key={tab.filePath}
                  ref={(node) => {
                    if (node) tabButtonRefs.current.set(tab.filePath, node);
                    else tabButtonRefs.current.delete(tab.filePath);
                  }}
                  onClick={() => {
                    if (suppressClickRef.current) {
                      suppressClickRef.current = false;
                      return;
                    }
                    onSwitchTab(tab.filePath);
                  }}
                  onPointerDown={(e) => startTabDrag(e, tab.filePath)}
                  onMouseDown={(e) => {
                    if (e.button === 1) {
                      e.preventDefault();
                      onCloseTab(tab.filePath);
                    }
                  }}
                  onContextMenu={(e) => {
                    if (onTabContextMenu) {
                      e.preventDefault();
                      onTabContextMenu({ filePath: tab.filePath, x: e.clientX, y: e.clientY });
                    }
                  }}
                  className={`group relative flex items-center gap-1.5 px-3 leading-none text-[13px] rounded-t-lg transition-colors ${
                    index > 0 &&
                    !isActive &&
                    !isDragged &&
                    shownTabs[index - 1].filePath !== activeFilePath &&
                    !(previewOrder && shownTabs[index - 1].filePath === dragPath)
                      ? tabSeparatorClass
                      : ''
                  } ${inReview ? tabInReviewClass : ''} ${
                    // Lifted over its neighbours while it moves; an inactive
                    // tab takes the strip's own fill so they don't show through.
                    isDragged ? `z-10 cursor-grabbing ${isActive ? '' : 'bg-frame'}` : ''
                  } ${
                    isActive
                      ? 'h-[35px] shrink-0 min-w-[min(112px,var(--tabs-port,112px))] max-w-[min(200px,var(--tabs-port,200px))] bg-surface border border-border border-b-0 text-content font-medium'
                      : 'h-[34px] shrink min-w-[112px] max-w-[200px] border border-transparent border-b-0 text-content-muted hover:text-content'
                  }`}
                  title={tabTitle(tab)}
                  data-tab-in-review={inReview ? '' : undefined}
                  data-tab-dragging={isDragged ? '' : undefined}
                  // The active tab stands on the page's corner, so the page
                  // squares it (index.css) and the two read as one.
                  data-tab-flush={isActive && activeAtRowStart && atPageEdge ? '' : undefined}
                >
                  {/* The name always takes its medium-weight width (an invisible
                      copy drawn by ::after), so a tab is the same size active
                      or not. */}
                  {tab.editMode && <EditingMark />}
                  <span
                    data-label={fileName}
                    className="min-w-0 flex flex-col after:content-[attr(data-label)] after:h-0 after:overflow-hidden after:invisible after:font-medium after:whitespace-nowrap"
                  >
                    <span className="truncate">
                      {fileName}
                      {tab.editMode && <EditModeText />}
                    </span>
                  </span>
                  {folderLabels.has(tab.filePath) && (
                    // Already short (tabDisambiguators keeps it to about 96px),
                    // and it gives way long before the name does: a tab is
                    // found by its file name, so that is the last thing to go.
                    <span
                      data-tab-folder
                      className="min-w-0 max-w-[96px] shrink-[100] -ml-0.5 truncate text-[12px] font-normal text-content-muted"
                    >
                      {folderLabels.get(tab.filePath)}
                    </span>
                  )}
                  {hasMarks ? (
                    // A tab with marks swaps them for its close button on
                    // hover, so the x never lands on half a badge.
                    <span className="relative shrink-0 flex items-center">
                      <span className="flex items-center gap-1.5 group-hover:invisible">
                        {count > 0 && (
                          <span
                            className={`${badgeTextClass} font-medium min-w-[16px] text-center rounded-full shrink-0 ${
                              isActive
                                ? 'bg-primary-bg-strong text-content'
                                : 'bg-surface-inset text-content-secondary'
                            }`}
                          >
                            {count}
                          </span>
                        )}
                        {resolvedCount > 0 && <ResolvedMark count={resolvedCount} />}
                        {tab.error && (
                          <span
                            className={`w-1.5 h-1.5 rounded-full shrink-0 ${errorDotClass(tab)}`}
                          />
                        )}
                      </span>
                      {renderClose(tab, 'absolute inset-0 flex items-center justify-center')}
                    </span>
                  ) : (
                    // No tab keeps room for its close button: on hover it
                    // appears over the name's end, on a patch of the tab's own
                    // fill that fades into the text. Active or not, a tab is
                    // then the width of its name, so switching tabs never
                    // resizes one or moves its neighbours.
                    renderClose(
                      tab,
                      `absolute right-1.5 top-1/2 -translate-y-1/2 p-0.5 ${
                        isActive
                          ? 'bg-surface shadow-[-10px_0_8px_-2px_var(--color-surface)]'
                          : 'bg-frame shadow-[-10px_0_8px_-2px_var(--color-frame)]'
                      }`,
                    )
                  )}
                </button>
              );
            })}
          </div>
        </div>

        <button
          type="button"
          onClick={onOpenFile}
          className={`${tabActionButtonClassStrip} relative ${
            shownTabs.length > 0 && shownTabs[shownTabs.length - 1].filePath !== activeFilePath
              ? tabSeparatorClass
              : ''
          }`}
          title="Open file"
          aria-label="Open file"
        >
          <span className="flex h-[26px] w-[26px] items-center justify-center rounded-md transition-colors group-hover/open:bg-tint">
            <svg
              className="w-4 h-4"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth={2}
            >
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 4.5v15m7.5-7.5h-15" />
            </svg>
          </span>
        </button>

        {isOverflowing && (
          <div ref={tabListRef} className="relative flex items-stretch shrink-0">
            <button
              ref={tabListButtonRef}
              type="button"
              onClick={onTabListClick}
              className={`self-center h-[26px] px-1.5 flex items-center gap-1 shrink-0 rounded-md text-[12px] tabular-nums transition-colors hover:bg-tint hover:text-content-secondary ${
                tabListOpen ? 'bg-surface-inset text-content-secondary' : 'text-content-muted'
              }`}
              title={`Show all ${tabs.length} open tabs`}
              aria-label={`Show all ${tabs.length} open tabs`}
              aria-haspopup="menu"
              aria-expanded={tabListOpen}
              data-testid="tab-list-button"
            >
              {tabs.length}
              <svg
                className="w-3 h-3"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={2}
                aria-hidden="true"
              >
                <path strokeLinecap="round" strokeLinejoin="round" d="m6 9 6 6 6-6" />
              </svg>
            </button>

            {tabListOpen && (
              <div
                ref={tabListMenuRef}
                role="menu"
                aria-label="Open tabs"
                onKeyDown={onTabListKeyDown}
                className="absolute right-0 top-full z-50 mt-1 w-72 max-w-[calc(100vw-16px)] overflow-y-auto overscroll-contain rounded-lg border border-border bg-surface shadow-lg py-1.5"
                data-testid="tab-list-menu"
              >
                {tabs.map((tab) => {
                  const isActive = tab.filePath === activeFilePath;
                  const fileName = getPathBasename(tab.filePath) || tab.filePath;
                  const count = commentCounts.get(tab.filePath) ?? 0;
                  const resolvedCount = resolvedCommentCounts?.get(tab.filePath) ?? 0;
                  return (
                    <button
                      key={tab.filePath}
                      type="button"
                      role="menuitem"
                      aria-current={isActive ? 'true' : undefined}
                      onClick={() => {
                        closeTabListToButton();
                        onSwitchTab(tab.filePath);
                      }}
                      className={`w-full px-3 py-2 flex items-center gap-2 text-left transition-colors ${
                        isActive ? 'bg-surface-inset' : 'hover:bg-tint'
                      }`}
                      title={tabTitle(tab)}
                    >
                      <span
                        className={`w-1.5 h-1.5 rounded-full shrink-0 ${isActive ? 'bg-primary' : 'bg-transparent'}`}
                      />
                      {tab.editMode && <EditingMark />}
                      <span
                        className={`text-xs truncate flex-1 ${isActive ? 'text-content font-medium' : 'text-content'}`}
                      >
                        {fileName}
                        {tab.editMode && <EditModeText />}
                        {folderLabels.has(tab.filePath) && (
                          <span className="ml-1.5 font-normal text-content-muted">
                            {folderLabels.get(tab.filePath)}
                          </span>
                        )}
                      </span>
                      {count > 0 && (
                        <span
                          className={`${badgeTextClass} font-medium min-w-[16px] text-center rounded-full shrink-0 ${
                            isActive
                              ? 'bg-primary-bg-strong text-content'
                              : 'bg-surface-inset text-content-secondary'
                          }`}
                        >
                          {count}
                        </span>
                      )}
                      {resolvedCount > 0 && <ResolvedMark count={resolvedCount} />}
                      {tab.error && (
                        <span
                          className={`w-1.5 h-1.5 rounded-full shrink-0 ${errorDotClass(tab)}`}
                        />
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
