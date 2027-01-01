import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { TabState } from '../hooks/useTabs';
import { setPageCover } from '../lib/pageCover';

/** A file usually loads in a few milliseconds; "Loading..." shown for that
 * long reads as a flicker, so it waits this long first. */
export const PAGE_LOADING_DELAY_MS = 300;

const NOTICE_BUTTON =
  'h-6 shrink-0 px-2 rounded-md text-[13px] text-primary-text font-medium hover:bg-tint-primary transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 aria-disabled:text-content-muted aria-disabled:hover:bg-transparent aria-disabled:cursor-default';

/** Room kept between the notice and the first line it gives way to. */
const COVER_GAP_PX = 8;

const ERROR_ICON = 'M12 9v3.75m9-.75a9 9 0 11-18 0 9 9 0 0118 0zm-9 3.75h.008v.008H12v-.008z';
const LOCK_ICON =
  'M16.5 10.5V6.75a4.5 4.5 0 10-9 0v3.75m-.75 11.25h10.5a2.25 2.25 0 002.25-2.25v-6.75a2.25 2.25 0 00-2.25-2.25H6.75a2.25 2.25 0 00-2.25 2.25v6.75a2.25 2.25 0 002.25 2.25z';

export type EditConflictKind = 'edit' | 'read' | 'gone' | 'deleted';

const CONFLICT_COPY: Record<EditConflictKind, { line: string; detail: string }> = {
  edit: {
    line: 'Changed on disk while you were editing',
    detail: 'Your edits are not saved.',
  },
  // Only comment work is unsaved. It is never written over the newer version:
  // taking that version in makes the comment work again on it. Shown only
  // when taking it in at once failed.
  read: {
    line: 'Changed on disk before your comment saved',
    detail: 'Use the file on disk to take the new version; your comments go back on it.',
  },
  gone: {
    line: 'Deleted on disk while you were editing',
    detail: 'Keep my edits saves it again; Discard and close drops them.',
  },
  // Deleted with nothing unsaved: nothing is lost, but the tab no longer
  // shows a file that exists.
  deleted: {
    line: 'Deleted on disk',
    detail: 'It was deleted or moved. Restore file saves this text to it again.',
  },
};

/** The notice's buttons per kind: keep the tab's text, take the disk's, or drop the tab. */
const CONFLICT_ACTIONS: Record<
  EditConflictKind,
  { keep?: string; take?: string; discard?: string }
> = {
  edit: { keep: 'Keep my edits', take: 'Use the file on disk' },
  read: { take: 'Use the file on disk' },
  gone: { keep: 'Keep my edits', discard: 'Discard and close' },
  deleted: { keep: 'Restore file', discard: 'Close tab' },
};

export interface PageNoticeProps {
  /**
   * The file changed on disk while the reader's edits were not on it yet:
   * typing in edit mode, a comment in reading mode, or the file was deleted
   * (`deleted` when the tab had nothing unsaved). The notice then offers the
   * choices in place of the error line.
   */
  editConflict?: EditConflictKind | null;
  onKeepEdits?(): void;
  onTakeDisk?(): void;
  /** A deleted file: close the tab, dropping any edits. */
  onDiscard?(): void;
  error: string | null;
  errorKind: TabState['errorKind'];
  /**
   * True when the document area is showing the permission card, which is the
   * usual access-denied case. The notice then says nothing about it. It still
   * reports a refusal the card declines to take over, which is a tab that kept
   * its content through a failed reload.
   */
  accessRequestShown: boolean;
  /**
   * True when the document area is showing the load-error card, which owns a
   * failed first load. The notice then keeps quiet about the error; it still
   * reports one on a tab that kept its content through a failed reload.
   */
  loadErrorShown?: boolean;
  onTrustFolder(): void;
  /** Reads the file again: offered on an error with the document still on screen, one a read can end. */
  onRetry?(): void;
  /**
   * A Retry is out for this error: the button reads Retrying... and does
   * nothing. App keeps it per file and per error, so it survives the notice
   * moving to or from the Critique deck.
   */
  retrying?: boolean;
  /**
   * The find bar is open. It floats at the page's top right, so the notice
   * drops below it rather than meeting it on a narrow page.
   */
  belowFind?: boolean;
  /** The tab holds edits not on disk, so a failed reload left them on screen. */
  unsavedEdits?: boolean;
  /**
   * The element the notice floats over. The notice sits at its top (under a
   * header above it, the Critique deck's) and gives it room for what it
   * covers: see `usePageRoom`.
   */
  getScroller?(): HTMLElement | null;
}

/** "Headline. Detail." whether or not the headline brings its own stop. */
const sentence = (text: string) => (/[.!?…]$/.test(text) ? text : `${text}.`);

/**
 * Gives the scroller room for the strip the notice covers, without moving
 * anything on screen: a spacer above everything it holds (`data-page-room`,
 * a `::before` in index.css, so a `min-height: 100%` sheet keeps its height
 * and the room is real scroll range) grows by the covered height, and the
 * scroller moves down by as much in the same frame. The reader can then
 * scroll up to see what the notice covered. When the notice goes, the room
 * goes with it, the same way. The covered height is also the scroller's
 * `scroll-padding-top` (scrollIntoView lands below it) and its
 * `pageCoverFor` (jumps land below it, saved offsets leave it out).
 */
function usePageRoom(
  outerRef: React.RefObject<HTMLDivElement | null>,
  stackRef: React.RefObject<HTMLDivElement | null>,
  getScroller: (() => HTMLElement | null) | undefined,
) {
  const applied = useRef<{
    el: HTMLElement;
    cover: number;
    scrollPad: string;
    // The bottom spacer, and the scroller's height it was sized for.
    tail: number;
    height: number;
  }>(null);
  const applyRef = useRef<() => void>(() => {});
  // Watches the bars and the scroller with the room: a taller scroller
  // needs a taller spacer under a short page.
  const observerRef = useRef<ResizeObserver | null>(null);

  // Takes the room away. `compensate`: scroll up by as much, so what is on
  // screen stays put (not for a scroller already gone from the page).
  const releaseRef = useRef((compensate: boolean) => {
    const a = applied.current;
    if (!a) return;
    applied.current = null;
    observerRef.current?.unobserve(a.el);
    const before = a.el.scrollTop;
    a.el.removeAttribute('data-page-room');
    a.el.style.removeProperty('--page-room');
    a.el.style.removeProperty('--page-room-tail');
    a.el.style.scrollPaddingTop = a.scrollPad;
    setPageCover(a.el, 0);
    // Instant: the page's smooth scrolling would show the move this hides.
    if (compensate && a.el.isConnected) {
      a.el.scrollTo({ top: before - a.cover, behavior: 'instant' });
    }
  });

  applyRef.current = () => {
    const release = releaseRef.current;
    const outer = outerRef.current;
    const stack = stackRef.current;
    if (!outer || !stack) return;
    // Nothing showing: no room, and no layout read on a render that has
    // nothing to say (App renders on every keystroke).
    if (stack.childElementCount === 0) {
      release(true);
      return;
    }
    const scroller = getScroller?.() ?? null;
    if (!scroller) {
      // A view switch detaches the old scroller, and attaches the new one
      // after this effect has run: measure again once the commit is done,
      // still before the frame is painted.
      release(false);
      queueMicrotask(() => {
        if (getScroller?.()) applyRef.current();
      });
      return;
    }
    if (applied.current && applied.current.el !== scroller) release(false);

    // At the scroller's top: under a header above it (the Critique deck's).
    const parent = outer.offsetParent;
    const scrollerTop = scroller.getBoundingClientRect().top;
    const top = parent ? scrollerTop - parent.getBoundingClientRect().top : 0;
    outer.style.top = `${Math.max(0, top)}px`;
    const cover = Math.max(
      0,
      Math.ceil(stack.getBoundingClientRect().bottom - scrollerTop) + COVER_GAP_PX,
    );

    let a = applied.current;
    if (!a) {
      a = applied.current = {
        el: scroller,
        cover: 0,
        scrollPad: scroller.style.scrollPaddingTop,
        tail: 0,
        height: scroller.clientHeight,
      };
      observerRef.current?.observe(scroller);
    }
    if (cover !== a.cover) {
      // Taken before the room changes, and set absolutely after: scroll
      // anchoring may already have moved it, and must not count twice.
      const before = scroller.scrollTop;
      const target = before + cover - a.cover;
      scroller.setAttribute('data-page-room', '');
      scroller.style.setProperty('--page-room', `${cover}px`);
      scroller.style.setProperty('--page-room-tail', '0px');
      scroller.style.scrollPaddingTop = `${cover}px`;
      a.tail = 0;
      // Content shorter than the scroller (a short card) leaves no range to
      // move down by: a spacer at the bottom makes up the difference.
      // scrollHeight never reads below the scroller's own height, so the
      // content's height is measured past an oversized spacer first.
      if (target > scroller.scrollHeight - scroller.clientHeight) {
        const probe = scroller.clientHeight + target;
        scroller.style.setProperty('--page-room-tail', `${probe}px`);
        const natural = scroller.scrollHeight - probe;
        a.tail = Math.max(0, scroller.clientHeight + target - natural);
        scroller.style.setProperty('--page-room-tail', `${a.tail}px`);
      }
      scroller.scrollTo({ top: target, behavior: 'instant' });
      a.cover = cover;
      a.height = scroller.clientHeight;
    } else if (scroller.clientHeight !== a.height) {
      // The scroller grew or shrank. A page it now fits, room and all, needs
      // the spacer to keep a range as deep as the room, so the page can stay
      // where it was without the bar; a taller scroller has already pulled
      // such a page up (its range shrank first): put it back. Measured past
      // an oversized spacer, which only adds range, so nothing moves meanwhile.
      const clamped = scroller.scrollTop >= scroller.scrollHeight - scroller.clientHeight - 1;
      const probe = scroller.clientHeight + cover;
      scroller.style.setProperty('--page-room-tail', `${probe}px`);
      const natural = scroller.scrollHeight - probe;
      a.tail = Math.max(0, scroller.clientHeight + cover - natural);
      a.height = scroller.clientHeight;
      scroller.style.setProperty('--page-room-tail', `${a.tail}px`);
      if (clamped && a.tail > 0) {
        scroller.scrollTo({
          top: scroller.scrollHeight - scroller.clientHeight,
          behavior: 'instant',
        });
      }
    }
    setPageCover(scroller, cover);
  };

  // Every render: the bars, the view and the header above can all change.
  useLayoutEffect(() => applyRef.current());
  // And on a resize, which can wrap the text onto more lines.
  useLayoutEffect(() => {
    const stack = stackRef.current;
    const outer = outerRef.current;
    if (!stack || !outer || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => applyRef.current());
    observer.observe(stack);
    observer.observe(outer);
    if (applied.current) observer.observe(applied.current.el);
    observerRef.current = observer;
    return () => {
      observer.disconnect();
      observerRef.current = null;
    };
  }, [outerRef, stackRef]);
  // Gone with the notice (it moved to or from the Critique deck): the room
  // goes, and nothing on screen moves.
  useLayoutEffect(() => {
    const release = releaseRef.current;
    return () => release(true);
  }, []);
}

/**
 * A thin line at the top of the page card while a first load runs long enough
 * to notice. There is no document under it yet, so it shoves nothing down.
 */
export function PageLoadingLine({ isLoading }: { isLoading: boolean }) {
  const [loadingIsSlow, setLoadingIsSlow] = useState(false);
  useEffect(() => {
    if (!isLoading) {
      setLoadingIsSlow(false);
      return;
    }
    const timer = window.setTimeout(() => setLoadingIsSlow(true), PAGE_LOADING_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [isLoading]);

  // The live region stays mounted, empty, so the line appearing in it is
  // announced; one mounted with its text already inside often is not.
  return (
    <div role="status" className="contents">
      {isLoading && loadingIsSlow && (
        <div
          data-page-loading
          className="h-8 shrink-0 min-w-0 flex items-center px-3 border-b border-border-subtle bg-surface-secondary text-[12px] text-content-muted"
        >
          Loading...
        </div>
      )}
    </div>
  );
}

type PageNoticeState = Pick<
  PageNoticeProps,
  'editConflict' | 'error' | 'errorKind' | 'accessRequestShown' | 'loadErrorShown'
>;

function noticeParts({
  editConflict = null,
  error,
  errorKind,
  accessRequestShown,
  loadErrorShown = false,
}: PageNoticeState) {
  return {
    showLostAccess: errorKind === 'access-denied' && !accessRequestShown,
    genericError: errorKind !== 'access-denied' && !loadErrorShown && !editConflict ? error : null,
  };
}

/** True when `PageNotice` has something to show: App hides the section
 * breadcrumb then, which floats in the same spot. */
export function hasPageNotice(state: PageNoticeState): boolean {
  const { showLostAccess, genericError } = noticeParts(state);
  return !!state.editConflict || !!genericError || showLostAccess;
}

/**
 * A bar for what the page cannot say for itself: an error on a file still on
 * screen (a failed reload), a clash with the file on disk, or lost access to
 * the file's folder. It floats at the top of the page, over the document
 * rather than above it, so the document never moves, and stays until its
 * cause clears.
 */
export function PageNotice(props: PageNoticeProps) {
  const {
    editConflict = null,
    onKeepEdits,
    onTakeDisk,
    onDiscard,
    onTrustFolder,
    onRetry,
    belowFind = false,
    retrying = false,
    unsavedEdits = false,
    getScroller,
  } = props;
  const { showLostAccess, genericError } = noticeParts(props);
  const outerRef = useRef<HTMLDivElement>(null);
  const stackRef = useRef<HTMLDivElement>(null);
  usePageRoom(outerRef, stackRef, getScroller);
  const retry = () => {
    if (onRetry && !retrying) onRetry();
  };

  const bars: React.ReactNode[] = [];
  if (editConflict) {
    const copy = CONFLICT_COPY[editConflict];
    const actions = CONFLICT_ACTIONS[editConflict];
    bars.push(
      <Bar
        key="conflict"
        icon={ERROR_ICON}
        danger
        headline={copy.line}
        detail={copy.detail}
        testId="edit-conflict"
      >
        {actions.keep && (
          <button type="button" onClick={onKeepEdits} className={NOTICE_BUTTON}>
            {actions.keep}
          </button>
        )}
        {actions.take && (
          <button type="button" onClick={onTakeDisk} className={NOTICE_BUTTON}>
            {actions.take}
          </button>
        )}
        {actions.discard && (
          <button type="button" onClick={onDiscard} className={NOTICE_BUTTON}>
            {actions.discard}
          </button>
        )}
      </Bar>,
    );
  }
  if (genericError) {
    bars.push(
      <Bar
        key="error"
        icon={ERROR_ICON}
        danger
        headline={genericError}
        detail={
          unsavedEdits ? 'Your unsaved edits are still here.' : 'Showing the last version loaded.'
        }
      >
        {onRetry && props.errorKind !== 'too-large' && (
          <button
            type="button"
            onClick={retry}
            // Not `disabled`: that would drop the keyboard focus on the body.
            aria-disabled={retrying || undefined}
            className={NOTICE_BUTTON}
          >
            {retrying ? 'Retrying...' : 'Retry'}
          </button>
        )}
      </Bar>,
    );
  }
  if (showLostAccess) {
    bars.push(
      <Bar
        key="access"
        icon={LOCK_ICON}
        headline="Lost access to this file’s folder"
        detail="Allow the folder to keep it up to date."
      >
        <button
          type="button"
          onClick={onTrustFolder}
          data-testid="toolbar-allow-access"
          className={NOTICE_BUTTON}
        >
          Allow&hellip;
        </button>
      </Bar>,
    );
  }

  // Centered at the top of the page's scroller (under the diff bar, and the
  // Critique deck's header when that shows). The find bar floats at the top
  // right: while it is open the notice centers in the room to its left, and
  // drops below it when the page is too narrow for both (a container query on
  // the page's width, not the window's). The live region stays mounted,
  // empty, so a notice appearing in it is announced.
  return (
    <div ref={outerRef} className="@container absolute inset-x-0 top-0 z-20 pointer-events-none">
      <div
        ref={stackRef}
        role="status"
        aria-live="polite"
        className={`ml-4 mt-2 flex flex-col items-center gap-1.5 [&>*]:pointer-events-auto ${
          belowFind ? 'mr-[26rem] @max-[56rem]:mr-4 @max-[56rem]:mt-[3.25rem]' : 'mr-4'
        }`}
      >
        {bars}
      </div>
    </div>
  );
}

function Bar({
  icon,
  danger = false,
  headline,
  detail,
  testId,
  children,
}: {
  icon: string;
  danger?: boolean;
  headline: string;
  detail: string;
  testId?: string;
  children?: React.ReactNode;
}) {
  return (
    <div
      data-page-notices
      data-testid={testId}
      // The notice floats over the page in nearly its own color, so one that
      // reports a problem takes an outline to stand out from the text behind it.
      className={`max-w-[800px] min-w-0 flex items-start gap-2 pl-3 pr-1.5 py-1 rounded-lg border ${
        danger ? 'border-danger' : 'border-border'
      } bg-surface-raised shadow-lg text-[13px]`}
    >
      <svg
        className={`w-4 h-4 mt-1 shrink-0 ${danger ? 'text-danger' : 'text-content-muted'}`}
        fill="none"
        viewBox="0 0 24 24"
        stroke="currentColor"
        strokeWidth={2}
        aria-hidden="true"
      >
        <path strokeLinecap="round" strokeLinejoin="round" d={icon} />
      </svg>
      {/* One line when it fits. Narrower, the text wraps and the buttons go
          below it, so what a choice does is never cut off. */}
      <div className="min-w-0 flex flex-wrap items-center gap-x-2 gap-y-0.5">
        <span
          className="min-w-0 py-0.5 break-words line-clamp-3"
          title={`${sentence(headline)} ${detail}`}
        >
          <span className="font-medium text-content">{sentence(headline)}</span>{' '}
          <span className="text-content-muted">{detail}</span>
        </span>
        {children && <span className="shrink-0 flex items-center gap-0.5">{children}</span>}
      </div>
    </div>
  );
}
