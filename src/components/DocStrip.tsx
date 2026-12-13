import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useElementNarrowerThan } from '../hooks/useElementNarrowerThan';
import { useDismiss } from '../hooks/useDismiss';
import { getPrimaryModifierLabel, isApplePlatform } from '../lib/platform';
import type { ViewMode } from '../lib/view-mode';
import { TAB_ROW_MIN_WIDTH } from './TabBar';

export interface DocStripProps {
  /** The tab bar, rendered in its strip look. */
  tabs: React.ReactNode;
  viewMode: ViewMode;
  onViewModeChange: (mode: ViewMode) => void;
  hasDiffSnapshot: boolean;
  diffEnabled: boolean;
  diffPending?: boolean;
  diffChunkCount: number;
  onDiffToggle: () => void;
  /** Why the diff toggle can't be used now (editing in the raw view, where
   *  the source editor draws no diff); disables it with this as its title. */
  diffUnavailableReason?: string;
  searchActive: boolean;
  onSearch: () => void;
  /** `announce` asks App to confirm with a toast, which says what was copied
   * (the document without its comment markers); the button's checkmark only
   * says that something was. */
  onCopyDocument: (announce?: boolean) => void;
  copyFeedback: boolean;
  /** The comments split button (see CommentsButton). */
  comments: React.ReactNode;
  /** Hand off, last in the row; null while a review owns sending. */
  handOff?: React.ReactNode;
  /**
   * False with no file open: the controls all act on a document, so the strip
   * shows only the tabs' row (its open-file button) and the page shows how to
   * open one (NoFileOpen).
   */
  hasDocument?: boolean;
  /**
   * Copies a prompt asking an agent to critique this file into a Focus deck.
   * Labeled, unlike the view icons, so the way into decisions is visible, and
   * quiet beside Hand off, which stays the primary action.
   */
  onCritique?: () => void;
  /**
   * What the Critique button does now, for its tooltip, and how many
   * decisions it opens: a critique waiting for the reader, or cards left for
   * later. With no count it copies the prompt.
   */
  critiqueTitle?: string;
  critiqueCount?: number;
  /** While focus mode is on, the strip's last control is the way out. */
  focusMode?: boolean;
  onExitFocus?: () => void;
  /** Replaces "Exit focus" while a critique deck is open (its progress). */
  focusLabel?: string;
  /** The button's title in that case ("Leave critique"). */
  focusTitle?: string;
  /** Edit mode is on for this tab, in either view. */
  liveEdit?: boolean;
  /**
   * Present when the edit toggle should render at all. It edits the view
   * on screen: the rendered document, or the source in the raw view.
   */
  onLiveEditToggle?: () => void;
  /** Why the control is disabled, or undefined when it is enabled. */
  liveEditDisabledReason?: string;
  /** While editing: a save in flight, or one that just landed. Null otherwise. */
  editSaveState?: 'saving' | 'saved' | 'failed' | null;
  /** The save slot's failed icon was clicked: show the corner notice again. */
  onShowSaveFailure?: () => void;
}

const critiqueIcon = (
  // Balance scales: the critique hands the reader judgments to weigh.
  <svg
    fill="none"
    viewBox="0 0 24 24"
    stroke="currentColor"
    strokeWidth={2}
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="m16 16 3-8 3 8c-.87.65-1.92 1-3 1s-2.13-.35-3-1Z" />
    <path d="m2 16 3-8 3 8c-.87.65-1.92 1-3 1s-2.13-.35-3-1Z" />
    <path d="M7 21h10" />
    <path d="M12 3v18" />
    <path d="M3 7h2c2 0 5-1 7-2 2 1 5 2 7 2h2" />
  </svg>
);

/** Under this strip width, the View menu's button reads "View" instead of the current view's icon. */
const NARROW_STRIP_WIDTH = 600;

const iconButtonClass = (pressed: boolean) =>
  `h-6 w-7 flex items-center justify-center rounded-md transition-colors ${
    pressed ? 'bg-tint text-content' : 'text-content-muted hover:text-content hover:bg-tint'
  }`;

// The edit toggle: plain like the comments button beside it (muted at rest,
// the pressed tint while on, no accent: crimson is for the review actions;
// the toolbar keeps its one outline for Critique and Hand off). A fixed width holds "Edit" and "Done" alike, so
// the row never moves when it flips, and its content starts at the left, so
// the pencil stays put while the word changes.
const editToggleClass = (pressed: boolean) =>
  `h-6 w-[4.25rem] pl-2 flex items-center justify-start gap-1.5 rounded-md text-[13px] font-medium whitespace-nowrap transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
    pressed ? 'bg-tint text-content' : 'text-content-muted hover:text-content hover:bg-tint'
  }`;

const pencilIcon = (
  <svg
    className="h-4 w-4 shrink-0"
    fill="none"
    viewBox="0 0 24 24"
    stroke="currentColor"
    strokeWidth={1.9}
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M21.17 6.81a1 1 0 0 0-3.98-3.99L3.84 16.17a2 2 0 0 0-.5.83l-1.32 4.35a.5.5 0 0 0 .62.62l4.35-1.32a2 2 0 0 0 .83-.5z" />
    <path d="m15 5 4 4" />
  </svg>
);

const saveIcon = (state: 'saving' | 'saved' | 'failed') => (
  <svg
    className="h-3.5 w-3.5"
    fill="none"
    viewBox="0 0 24 24"
    stroke="currentColor"
    strokeWidth={2}
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    {state === 'saving' ? (
      <>
        <circle cx="12" cy="12" r="9" />
        <path d="M12 7v5l3 2" />
      </>
    ) : state === 'failed' ? (
      <>
        <circle cx="12" cy="12" r="9" />
        <path d="M12 7.5v5" />
        <path d="M12 16.5h.01" />
      </>
    ) : (
      <path d="M20 6 9 17l-5-5" />
    )}
  </svg>
);

const menuItemClass =
  'w-full flex items-center gap-2 px-3 py-1.5 text-left text-[13px] text-content transition-colors hover:bg-tint disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent';

function RenderedIcon() {
  return (
    <svg
      className="w-4 h-4"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.3}
    >
      <path d="M4 2h5.5L12 4.5V14H4z" strokeLinejoin="round" />
      <path d="M6 7.5h4M6 10h4" strokeLinecap="round" />
    </svg>
  );
}

function RawIcon() {
  return (
    <svg
      className="w-4 h-4"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.3}
    >
      <path
        d="M5.5 4.5L2 8l3.5 3.5M10.5 4.5L14 8l-3.5 3.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function DiffIcon() {
  return (
    <svg
      className="w-3.5 h-3.5"
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={2}
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M7.5 21L3 16.5m0 0L7.5 12M3 16.5h13.5m0-13.5L21 7.5m0 0L16.5 12M21 7.5H7.5"
      />
    </svg>
  );
}

function CopyIcon({ done }: { done: boolean }) {
  return done ? (
    <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12.75l6 6 9-13.5" />
    </svg>
  ) : (
    <svg
      className="w-4 h-4"
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={1.8}
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M15.666 3.888A2.25 2.25 0 0013.5 2.25h-3c-1.03 0-1.9.693-2.166 1.638m7.332 0c.055.194.084.4.084.612v0a.75.75 0 01-.75.75H9.75a.75.75 0 01-.75-.75v0c0-.212.03-.418.084-.612m7.332 0c.646.049 1.288.11 1.927.184 1.1.128 1.907 1.077 1.907 2.185V19.5a2.25 2.25 0 01-2.25 2.25H6.75A2.25 2.25 0 014.5 19.5V6.257c0-1.108.806-2.057 1.907-2.185a48.208 48.208 0 011.927-.184"
      />
    </svg>
  );
}

/**
 * The document panel's top row, on the frame: the open tabs on the left, the
 * active one attached to the page below like a folder tab (it is drawn over
 * the page's top edge, hence z-10), and the document's controls on the right:
 * find, Copy document, a View menu (rendered or raw, diff), the comments split button,
 * Critique, then Hand off. The controls stay few so the tabs keep the width,
 * and stay in this one row so reading keeps the height; the tabs scroll in
 * their own region, so the controls never cover a tab.
 *
 * Every control keeps the title, aria-label and test id it had in the old
 * panel toolbar; e2e specs and screen readers find them by those. When the
 * strip gets narrow, the menu button reads "View".
 */
export function DocStrip({
  tabs,
  viewMode,
  onViewModeChange,
  hasDiffSnapshot,
  diffEnabled,
  diffPending,
  diffChunkCount,
  onDiffToggle,
  diffUnavailableReason,
  searchActive,
  onSearch,
  onCopyDocument,
  copyFeedback,
  comments,
  handOff,
  hasDocument = true,
  onCritique,
  critiqueTitle = 'Copies a prompt that has your agent critique this doc',
  critiqueCount,
  focusMode = false,
  onExitFocus,
  focusLabel,
  focusTitle,
  liveEdit = false,
  onLiveEditToggle,
  liveEditDisabledReason,
  editSaveState = null,
  onShowSaveFailure,
}: DocStripProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  // Not measured yet counts as wide: render the wide layout until we know better.
  // The content box: a desktop shell's inset is padding the controls can't
  // use, and counting it would fold the view switch at a different width from
  // the one where the controls wrap, so a few px of resize could unwrap them.
  const narrow = useElementNarrowerThan(rootRef, NARROW_STRIP_WIDTH, 'content');
  const tabsRowRef = useRef<HTMLDivElement>(null);
  const controlsRef = useRef<HTMLDivElement>(null);
  const showControls = hasDocument || (focusMode && !!onExitFocus);
  // Whether the controls sit on a row above the tabs. Read off the layout
  // rather than predicted, and used only inside the tabs row (see below), so
  // it can never feed back into where the row breaks.
  const [wrapped, setWrapped] = useState(false);
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    // Publishes the strip's height on the app root as --doc-strip-height, so a
    // desktop shell can line the collapsed rail up with the page's top edge
    // however many rows the strip has wrapped to.
    const appRoot = root.closest<HTMLElement>('[data-app-root]');
    const publishHeight = () => {
      appRoot?.style.setProperty('--doc-strip-height', `${root.getBoundingClientRect().height}px`);
    };
    publishHeight();
    if (typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const tabsRow = tabsRowRef.current;
      const controls = controlsRef.current;
      setWrapped(
        !!tabsRow &&
          !!controls &&
          tabsRow.getBoundingClientRect().top > controls.getBoundingClientRect().top + 1,
      );
    };
    const update = () => {
      measure();
      publishHeight();
    };
    update();
    // The rows too: the controls can move onto or off the tabs' row at the
    // same total height (when they had wrapped their own buttons), which
    // resizes the rows but not the strip.
    const observer = new ResizeObserver(update);
    observer.observe(root);
    if (tabsRowRef.current) observer.observe(tabsRowRef.current);
    if (controlsRef.current) observer.observe(controlsRef.current);
    return () => {
      observer.disconnect();
      appRoot?.style.removeProperty('--doc-strip-height');
    };
  }, [showControls]);

  const [viewMenuOpen, setViewMenuOpen] = useState(false);
  const viewMenuRef = useRef<HTMLDivElement>(null);
  const viewButtonRef = useRef<HTMLButtonElement>(null);
  const viewMenuListRef = useRef<HTMLDivElement>(null);
  // Which item takes the focus once the menu opens: the standard menu button,
  // so the arrows work from the moment it opens.
  const focusOnOpenRef = useRef<'first' | 'last' | null>(null);

  // A layout change, or the controls leaving with the last file, closes the
  // menu; left open, it would come back with the next file.
  useEffect(() => {
    setViewMenuOpen(false);
  }, [narrow, hasDocument]);

  // Closes on a press or focus outside, and on Escape unless another overlay
  // (the command palette, a dialog) is open and owns it. The selection's
  // Escape, which runs first, already counts an open menu as owning the key
  // and leaves the selection and any draft alone.
  const closeViewMenu = useCallback(() => setViewMenuOpen(false), []);
  // Escape, Tab and choosing an item put the focus back on the View button,
  // but only from inside the menu. A mouse pick leaves the focus where it was,
  // so a comment box being typed in keeps it (WebKit never focuses a clicked
  // button, and the desktop app is WebKit).
  const closeViewMenuToButton = useCallback(() => {
    setViewMenuOpen(false);
    if (viewMenuListRef.current?.contains(document.activeElement)) {
      viewButtonRef.current?.focus();
    }
  }, []);
  useDismiss(viewMenuOpen, viewMenuRef, closeViewMenu, { onEscape: closeViewMenuToButton });

  const viewMenuItems = () =>
    Array.from(
      viewMenuListRef.current?.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]') ?? [],
    ).filter((el) => !el.disabled);
  const focusViewMenuItem = (which: 'first' | 'last') => {
    const items = viewMenuItems();
    (which === 'first' ? items[0] : items[items.length - 1])?.focus();
  };
  useLayoutEffect(() => {
    const which = focusOnOpenRef.current;
    if (!viewMenuOpen || !which) return;
    focusOnOpenRef.current = null;
    const items = Array.from(
      viewMenuListRef.current?.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]') ?? [],
    ).filter((el) => !el.disabled);
    (which === 'first' ? items[0] : items[items.length - 1])?.focus();
  }, [viewMenuOpen]);
  const openViewMenu = (which: 'first' | 'last') => {
    if (viewMenuOpen) {
      focusViewMenuItem(which);
      return;
    }
    focusOnOpenRef.current = which;
    setViewMenuOpen(true);
  };
  const onViewButtonKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    // Enter and Space open through the click that follows; only a keyboard
    // open moves the focus into the menu.
    if (e.key === 'Enter' || e.key === ' ') {
      if (!viewMenuOpen) focusOnOpenRef.current = 'first';
      return;
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    openViewMenu(e.key === 'ArrowDown' ? 'first' : 'last');
  };
  const onViewMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Tab') {
      // Not prevented: the focus moves on from the button, as from any
      // closed menu button.
      closeViewMenuToButton();
      return;
    }
    const items = viewMenuItems();
    if (items.length === 0) return;
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    let next: HTMLButtonElement;
    if (e.key === 'ArrowDown') next = items[(at + 1) % items.length];
    else if (e.key === 'ArrowUp') next = items[(at - 1 + items.length) % items.length];
    else if (e.key === 'Home') next = items[0];
    else if (e.key === 'End') next = items[items.length - 1];
    else return;
    e.preventDefault();
    next.focus();
  };

  const modLabel = getPrimaryModifierLabel();
  const isRaw = viewMode === 'raw';

  // The button that changes the view carries the action-shaped title the old
  // single toggle had ("View raw markdown" / "Switch to rendered view"); the
  // segment already showing names the current view instead.
  const renderedLabel = isRaw ? 'Switch to rendered view' : 'Rendered view';
  const rawLabel = isRaw ? 'Raw markdown' : 'View raw markdown';
  const diffLabel = diffUnavailableReason
    ? diffUnavailableReason
    : !hasDiffSnapshot
      ? 'Show diff. Available after a handoff, or once an agent saves a copy before editing.'
      : diffEnabled
        ? 'Hide diff'
        : 'Show diff';
  const searchLabel = `Find in document (${modLabel}+F)`;
  const copyLabel = copyFeedback ? 'Copied!' : 'Copy document (comment markers stripped)';

  const liveEditPressed = liveEdit;
  const liveEditReason = liveEditDisabledReason;
  const liveEditTitle =
    liveEditReason ?? `${liveEdit ? 'Done editing' : 'Edit document'} (${modLabel}+Shift+E)`;
  // A labelled button rather than an icon: the editor draws the document
  // exactly like the rendered view, so the button is what says which mode is
  // on. The pencil stays in both states; the word says what a click does.
  const liveEditControl = onLiveEditToggle && (
    <button
      type="button"
      data-testid="live-edit-toggle"
      className={editToggleClass(liveEditPressed)}
      onClick={onLiveEditToggle}
      disabled={Boolean(liveEditReason)}
      // Its words change with the state, so it is an action, not a pressed
      // toggle (a toggle keeps one name); the names hold the visible word.
      aria-label={liveEditPressed ? 'Done editing' : 'Edit document'}
      data-editing={liveEditPressed || undefined}
      title={liveEditTitle}
    >
      {pencilIcon}
      <span>{liveEditPressed ? 'Done' : 'Edit'}</span>
    </button>
  );
  // A fixed 16px slot left of the toggle, there whenever the toggle is, so
  // entering edit mode adds no width (a row that wraps would wrap there).
  // While editing it is empty for a quick save, a clock once one takes a
  // while, and a check for a moment once it lands. Left of the toggle, in a
  // row aligned right, so its icons move nothing. The words go to a live
  // region that is always there, so screen readers hear each change.
  // A failed save (of any open file) shows in or out of edit mode, and with
  // editing off, until a write lands: it is what stays once the corner notice
  // is dismissed, and a click brings the notice back.
  const shownSave =
    editSaveState === 'failed' ? 'failed' : liveEditPressed ? (editSaveState ?? null) : null;
  const saveLabel =
    shownSave === 'saving'
      ? 'Saving…'
      : shownSave === 'saved'
        ? 'Saved'
        : shownSave === 'failed'
          ? "Couldn't save"
          : '';
  const saveState =
    shownSave === 'failed' ? (
      <button
        type="button"
        data-testid="save-state"
        data-state="failed"
        className="h-6 w-4 flex items-center justify-center rounded text-danger hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
        onClick={onShowSaveFailure}
        aria-label="Couldn't save. Show details"
        title="Couldn't save. Show details"
      >
        {saveIcon('failed')}
      </button>
    ) : (
      onLiveEditToggle && (
        <span
          data-testid="save-state"
          data-state={shownSave ?? 'idle'}
          className="h-6 w-4 flex items-center justify-center text-content-muted"
          title={saveLabel || undefined}
          aria-hidden="true"
        >
          {shownSave && saveIcon(shownSave)}
        </span>
      )
    );
  const saveAnnouncer = onLiveEditToggle && (
    <span data-testid="save-status" className="sr-only" aria-live="polite">
      {saveLabel}
    </span>
  );

  const setView = (mode: ViewMode) => {
    if (mode !== viewMode) onViewModeChange(mode);
  };

  const diffCount = diffChunkCount > 0 && (
    <span className="text-[12px] tabular-nums text-content-muted">{diffChunkCount}</span>
  );
  const diffPendingDot = diffPending && !diffEnabled && (
    <span className="absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full bg-content-secondary animate-pulse" />
  );

  const searchButton = (
    <button
      type="button"
      className={iconButtonClass(searchActive)}
      onClick={onSearch}
      aria-label={searchLabel}
      aria-pressed={searchActive}
      title={searchLabel}
    >
      <svg
        className="w-4 h-4"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.4}
      >
        <circle cx="7" cy="7" r="4.5" />
        <path d="M10.5 10.5L14 14" strokeLinecap="round" />
      </svg>
    </button>
  );

  // Its own button, not an item in the View menu: copying is not a way of
  // viewing, and a menu that reads "View" made it hard to find.
  const copyButton = (
    <button
      type="button"
      data-testid="copy-button"
      className={iconButtonClass(false)}
      onClick={() => onCopyDocument(true)}
      aria-label="Copy document without comment markers"
      title={copyLabel}
    >
      <CopyIcon done={copyFeedback} />
    </button>
  );

  const viewMenu = (
    <div ref={viewMenuRef} className="relative">
      <button
        type="button"
        className={`relative h-6 flex items-center rounded-md transition-colors ${
          narrow ? 'pl-2 pr-1.5 gap-1 text-[13px] font-medium' : 'pl-1.5 pr-1 gap-0.5'
        } ${
          viewMenuOpen
            ? 'bg-tint text-content'
            : narrow
              ? 'text-content-secondary hover:text-content hover:bg-tint'
              : 'text-content-muted hover:text-content hover:bg-tint'
        }`}
        ref={viewButtonRef}
        onClick={() => {
          if (viewMenuOpen) {
            focusOnOpenRef.current = null;
            setViewMenuOpen(false);
          } else setViewMenuOpen(true);
        }}
        onKeyDown={onViewButtonKeyDown}
        aria-label="View options"
        title={
          narrow
            ? 'View options'
            : isRaw
              ? 'Raw markdown. View and diff'
              : 'Rendered. View and diff'
        }
        aria-haspopup="menu"
        aria-expanded={viewMenuOpen}
      >
        {narrow ? (
          <>
            View
            <svg
              className="w-3 h-3"
              viewBox="0 0 14 14"
              fill="none"
              stroke="currentColor"
              strokeWidth={1.4}
            >
              <path d="M3.5 5.5L7 9l3.5-3.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </>
        ) : (
          <>
            {isRaw ? <RawIcon /> : <RenderedIcon />}
            <svg
              className="w-3 h-3"
              viewBox="0 0 14 14"
              fill="none"
              stroke="currentColor"
              strokeWidth={1.4}
            >
              <path d="M3.5 5.5L7 9l3.5-3.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </>
        )}
        {diffPendingDot}
      </button>
      {viewMenuOpen && (
        <div
          ref={viewMenuListRef}
          role="menu"
          aria-label="View options"
          onKeyDown={onViewMenuKeyDown}
          className="absolute right-0 top-full z-50 mt-1 w-56 rounded-lg border border-border bg-surface shadow-lg py-1"
        >
          {
            <>
              <button
                type="button"
                role="menuitemradio"
                aria-checked={!isRaw}
                className={menuItemClass}
                onClick={() => {
                  setView('rendered');
                  closeViewMenuToButton();
                }}
                aria-label={renderedLabel}
                title={renderedLabel}
              >
                <RenderedIcon />
                <span className="flex-1">Rendered</span>
                {!isRaw && <span aria-hidden="true">&#10003;</span>}
              </button>
              <button
                type="button"
                role="menuitemradio"
                aria-checked={isRaw}
                className={menuItemClass}
                onClick={() => {
                  setView('raw');
                  closeViewMenuToButton();
                }}
                aria-label={rawLabel}
                title={rawLabel}
              >
                <RawIcon />
                <span className="flex-1">Raw markdown</span>
                {isRaw && <span aria-hidden="true">&#10003;</span>}
              </button>
              <div className="my-1 h-px bg-border-subtle" aria-hidden="true" />
            </>
          }
          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked={diffEnabled}
            disabled={!hasDiffSnapshot || Boolean(diffUnavailableReason)}
            className={`${menuItemClass} relative`}
            onClick={() => {
              onDiffToggle();
              closeViewMenuToButton();
            }}
            aria-label={diffLabel}
            title={diffLabel}
          >
            <DiffIcon />
            <span className="flex-1">{diffEnabled ? 'Hide diff' : 'Show diff'}</span>
            {diffCount}
          </button>
        </div>
      )}
    </div>
  );

  return (
    // Wraps in reverse: when the tabs' floor and the controls don't fit on one
    // row, the controls move to a row of their own above the tabs, so the
    // tabs stay on the page's top edge and keep room for at least one tab.
    <div
      ref={rootRef}
      data-doc-strip
      data-wrapped={wrapped || undefined}
      className="relative z-10 min-h-[34px] flex flex-wrap-reverse items-end gap-x-0.5 pr-0.5 shrink-0"
      // No inset of its own: the first tab sits flush with the page's left
      // edge. A desktop shell's window inset still applies.
      style={{ paddingLeft: 'var(--window-inset-left, 0px)' }}
    >
      <div
        ref={tabsRowRef}
        data-strip-tabs
        // A desktop shell's inset clears its window controls on the top row.
        // Once the controls take that row, the tabs below have nothing to
        // clear, so the tab bar reaches back over the inset to the page's
        // edge. The row itself keeps the inset, so where the strip breaks
        // never depends on whether it has broken.
        className={`flex-1 basis-0 h-[34px] flex items-end ${
          wrapped ? '[&>*]:ml-[calc(var(--window-inset-left,0px)*-1)]' : ''
        }`}
        style={{ minWidth: `min(${TAB_ROW_MIN_WIDTH}px, 100%)` }}
      >
        {tabs}
      </div>

      {showControls && (
        <div
          ref={controlsRef}
          data-strip-controls
          className="ml-auto max-w-full min-h-[34px] shrink-0 flex flex-wrap items-center justify-end"
        >
          {hasDocument && (
            <div
              // Wraps its own buttons only when even a row to itself is too
              // narrow for them.
              className="min-w-0 max-w-full flex flex-wrap items-center justify-end gap-1 pl-2"
              data-testid="panel-toolbar"
            >
              {saveAnnouncer}
              {saveState}
              {liveEditControl}
              {narrow ? (
                <>
                  {viewMenu}
                  {searchButton}
                  {copyButton}
                </>
              ) : (
                <>
                  {searchButton}
                  {copyButton}
                  {viewMenu}
                </>
              )}

              {/* No rule here: an empty cell doubles the row's gap (4px to
              8px) so the reading tools and the comments button read apart. */}
              <span aria-hidden="true" />
              {comments}
              {/* The toolbar's one rule: every control is plain (a grey tint
              means on) except Critique and Hand off, the two ways to give the
              document to your agent. They are one joined group inside the
              strip's only outline. Critique's word is crimson and Hand off fills
              in crimson, so Hand off leads once there are comments to send,
              and Critique leads while Hand off is faded. No tint on Critique:
              a tinted half beside a faded one reads as a toggle, not a pair. */}
              {/* Under 600px both words go to screen readers only, so the pair
              folds to icons and counts, still one click each. */}
              <div
                className={`ml-1 flex items-center ${narrow ? '[&_[data-agent-label]]:sr-only' : ''}`}
              >
                {onCritique && (
                  <button
                    type="button"
                    data-triage-button
                    title={critiqueTitle}
                    onClick={onCritique}
                    className={`h-6 flex items-center gap-1.5 ${narrow ? 'px-2' : 'pl-2 pr-2.5'} border border-control-border text-[13px] font-medium whitespace-nowrap text-primary-text transition-colors hover:bg-tint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 ${
                      handOff ? 'rounded-l-md border-r-0' : 'rounded-md'
                    }`}
                  >
                    <span className="block h-3.5 w-3.5 shrink-0">{critiqueIcon}</span>
                    <span data-agent-label>Critique</span>
                    {critiqueCount !== undefined && critiqueCount > 0 && (
                      <span data-triage-count className="tabular-nums opacity-70">
                        {critiqueCount}
                      </span>
                    )}
                  </button>
                )}
                {handOff && <div className="flex items-center">{handOff}</div>}
              </div>
            </div>
          )}

          {/* Outside the document's controls, so it is there with no file open
          too: focus mode hides both panels, and this is the only button that
          says how to get them back. */}
          {focusMode && onExitFocus && (
            <button
              type="button"
              data-focus-chip
              onClick={onExitFocus}
              aria-label={focusTitle ?? 'Exit focus'}
              title={focusTitle ?? 'Exit focus mode'}
              className="ml-1 h-6 shrink-0 px-2 flex items-center gap-1.5 rounded-md text-[12px] font-medium text-content-secondary hover:text-content hover:bg-tint transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
            >
              {focusLabel ?? 'Exit focus'}
              <kbd
                aria-hidden="true"
                className="px-1 rounded border border-border-subtle bg-surface font-sans text-[11px] leading-[16px] text-content-muted"
              >
                {isApplePlatform() ? '⌘.' : 'Ctrl+.'}
              </kbd>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
