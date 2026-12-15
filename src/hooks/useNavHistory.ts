import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, type RefObject } from 'react';
import {
  EMPTY_NAV_HISTORY,
  arriveAtNavEntry,
  endNavRun,
  forgetNavPath,
  goesNowhereWithin,
  leaveNavEntry,
  nextNavEntry,
  recordNavJump,
  renameNavPath,
  restoreNavHistory,
  saveNavHistory,
  type NavGoesNowhere,
  type NavHistory,
  type NavLocation,
  type NavStepKind,
} from '../lib/nav-history';
import { isDesktopApp } from '../lib/desktop';
import { isApplePlatform } from '../lib/platform';
import { restoreAppUrl } from '../lib/app-url';
import { captureViewportAnchor, viewportAnchorScrollTop } from '../lib/viewport-anchor';
import { SMOOTH_SCROLL_EVENT, type SmoothScrollDetail } from '../lib/smooth-scroll';
import { isTextEntry } from './useDesktopShellHooks';
import { documentTop, scrollTopFor } from '../lib/pageCover';
import type { ReadingView } from './useScrollMemory';

/** How long a Back or Forward into another file waits for it to show, as a
 *  link jump does. */
const PENDING_NAV_MS = 10_000;

/** The browser's Back and Forward mouse buttons (MouseEvent.button). */
const MOUSE_BACK = 3;
const MOUSE_FORWARD = 4;

/** How long a move md-redline asked the browser for may take to arrive as a
 *  popstate before it is given up on (presses queued behind it go too). */
const IN_FLIGHT_MS = 1_000;

/** Where the history waits for a reload (see lib/nav-history.ts). */
/** Where the history waits for a reload: one key per page load's history,
 *  so another load of the app in the same browser tab (a link to `/?file=`,
 *  an address typed) never writes over this one's. */
const STORAGE_PREFIX = 'md-redline-nav-history:';
/** Histories kept for the browser tab, the most recently written last. */
const SAVED_SESSIONS_KEPT = 5;
const SESSION_ORDER_KEY = 'md-redline-nav-history-order';

/** How long a smooth scroll may take before the page stops reporting its
 *  destination as where the reader is (the scroll's own end clears it
 *  sooner where the browser says when that is). Chromium takes about 1.5 s
 *  across a very long document. */
const GLIDE_MS = 2_000;

/** Keys that scroll the document: one pressed during a smooth scroll takes
 *  the scroller from it. */
const SCROLL_KEYS = new Set([' ', 'PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown']);

/** What Space presses rather than scrolls. */
const CONTROLS =
  'button, a[href], summary, select, [role="button"], [role="checkbox"], [role="menuitem"], [role="tab"]';

/** A jump this recent is one Back always undoes, even if the page cannot
 *  tell where its scroll is headed (one that did not announce it) and reads
 *  it still near where it started. */
const FRESH_JUMP_MS = 1_000;

/** The mark on each browser history entry the page added: which page's
 *  history (a reload keeps it) and which entry. */
interface NavEntryState {
  session: string;
  index: number;
}

function entryState(state: unknown): NavEntryState | null {
  const mark = (state as { mdrNav?: unknown } | null)?.mdrNav as Partial<NavEntryState> | undefined;
  if (!mark || typeof mark.session !== 'string' || typeof mark.index !== 'number') return null;
  return { session: mark.session, index: mark.index };
}

function newSessionId(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function loadSaved(session: string): unknown {
  try {
    const raw = sessionStorage.getItem(STORAGE_PREFIX + session);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeSaved(session: string, value: unknown): void {
  try {
    sessionStorage.setItem(STORAGE_PREFIX + session, JSON.stringify(value));
    const raw = sessionStorage.getItem(SESSION_ORDER_KEY);
    const order = (raw ? (JSON.parse(raw) as unknown) : []) as unknown[];
    const next = [...order.filter((s) => typeof s === 'string' && s !== session), session];
    for (const old of next.splice(0, Math.max(0, next.length - SAVED_SESSIONS_KEPT))) {
      sessionStorage.removeItem(STORAGE_PREFIX + old);
    }
    sessionStorage.setItem(SESSION_ORDER_KEY, JSON.stringify(next));
  } catch {
    /* a full or unavailable store costs the history a reload, nothing more */
  }
}

interface NavHistoryOptions {
  /** The scroll container the documents share (the raw view's, in raw). */
  containerRef: RefObject<HTMLElement | null>;
  /** The rendered document's top-level blocks, or null (useScrollMemory). */
  getBlocks: () => Element | null;
  activeFilePath: string | null;
  view: ReadingView | null;
  /** False until the active document's body is on screen (useScrollMemory). */
  rendered: boolean;
  /** The rendered HTML, so a wait for the arriving document re-checks once it
   *  has been written. */
  content: unknown;
  openTab: (path: string) => void;
  /** True while something over the document owns the input (a dialog, the
   *  palette, the Mermaid fullscreen view): Back and Forward do nothing. */
  blocked: () => boolean;
  /** Called before Back or Forward moves, to drop a link jump still waiting
   *  for its file: the reader has gone somewhere else since. */
  onNavigate: () => void;
}

export interface NavHistoryApi {
  /** Records a jump about to happen from where the reader is now. Call it
   *  before the jump scrolls or switches tabs. */
  record: (step?: NavStepKind) => void;
  /** Ends a run of steps (see lib/nav-history.ts). */
  endRun: () => void;
  /** Back (-1) or Forward (1), through the browser's history. Returns
   *  whether there was somewhere to go. */
  navigate: (offset: -1 | 1) => boolean;
  /** For useScrollMemory's restoreYields: true while a Back or Forward is
   *  about to land in the document arriving now. */
  restoreYields: () => boolean;
  /** Drops a Back or Forward still waiting for its file (a link was clicked). */
  cancelPending: () => void;
  /** A file was renamed: its history entries follow it. */
  renamePath: (from: string, to: string) => void;
  /** A file went to the Trash: its history entries lose their place. */
  forgetPath: (path: string) => void;
}

/**
 * Back and Forward through the reader's jumps (lib/nav-history.ts), kept in
 * the browser's own history: each jump pushes an entry, and every move
 * arrives as a popstate, wherever it came from (the toolbar, a trackpad
 * swipe, a mouse whose buttons send a swipe, the Back and Forward mouse
 * buttons, Cmd+[ / Cmd+] (Ctrl+ off the Mac), Alt+Left / Alt+Right, the
 * palette, the desktop Go menu). md-redline's own keys and buttons ask the
 * browser for the move (`history.go`) rather than make it, so the browser's
 * history and the page agree. The places are saved in sessionStorage, so a
 * reload comes back to the same history.
 *
 * A move the browser makes onto an entry that would show nothing (see
 * goesNowhereWithin) goes on to the next one that would, in the same
 * direction.
 *
 * A move into another file opens or switches to its tab (reopening a closed
 * one) and lands once the body is on screen, taking the place of the scroll
 * memory's restore, as a link jump does, landing instantly. Within the
 * document on screen it scrolls there smoothly, as an outline click does.
 * Until a smooth scroll ends (this one, or a jump's own, which announces its
 * destination through lib/smooth-scroll.ts), the place it is headed for
 * counts as where the reader is, so a press made meanwhile measures from
 * there and not from wherever the animation has got to. A place
 * recorded in the other view (the reader toggled Raw since), or in the diff,
 * brings back only the file; in the document already on screen it is passed
 * over, as one a quarter of a screen away or less is.
 *
 * When there is nowhere to go, md-redline's keys and buttons are left to the
 * browser, whose Back leaves md-redline as it would any page. Not in the
 * desktop app: there the web view's own Back (WebView2 takes the mouse button
 * and Alt+Left) would leave the app's page for the loading page before it.
 * Nor under a dialog, where the app owns the input and does nothing. A Back
 * the browser makes on its own (the toolbar, a swipe) is not held back by a
 * dialog: the move happens behind it.
 */
export function useNavHistory(options: NavHistoryOptions): NavHistoryApi {
  const opts = useRef(options);
  opts.current = options;
  const history = useRef<NavHistory>(EMPTY_NAV_HISTORY);
  const session = useRef('');
  const pending = useRef<{ target: NavLocation; until: number; arrived?: boolean } | null>(null);
  // A one-entry step asked of the browser and not arrived yet, and the
  // presses made meanwhile, taken in order once it has.
  const inFlight = useRef<{ dir: -1 | 1; at: number; fresh?: boolean } | null>(null);
  const queued = useRef<(-1 | 1)[]>([]);
  // Set when the page went on past an entry that showed nothing: the next
  // arrival leaves that entry as it was, since the reader never saw it.
  const passingThrough = useRef(false);

  // When the last jump was recorded (FRESH_JUMP_MS).
  const lastJumpAt = useRef(0);

  // A smooth scroll in the document on screen, still under way (GLIDE_MS):
  // a Back or Forward landing, or a jump's own (lib/smooth-scroll.ts).
  // Kept with the scroller it runs in and the place it will stop, resolved
  // (a move's entry may have been saved elsewhere before the page reflowed).
  const gliding = useRef<{ target: NavLocation; scroller: HTMLElement; until: number } | null>(
    null,
  );

  const persist = useCallback(() => {
    writeSaved(session.current, saveNavHistory(session.current, history.current));
  }, []);

  // Take over the history a reload left, or start one, marking the entry the
  // page is on. Before the first record: a layout effect, ahead of App's
  // effects (which keep the mark when they tidy the address).
  useLayoutEffect(() => {
    const mark = entryState(window.history.state);
    const restored = mark
      ? restoreNavHistory(loadSaved(mark.session), mark.session, mark.index)
      : null;
    if (mark && restored) {
      session.current = mark.session;
      history.current = restored;
      return;
    }
    if (mark) {
      // An entry this tab marked in an earlier load whose saved places are
      // gone: carry on its numbering, so the browser's entries and the
      // page's still agree, with no place for the entries before.
      session.current = mark.session;
      history.current = arriveAtNavEntry(EMPTY_NAV_HISTORY, mark.index);
      persist();
      return;
    }
    session.current = newSessionId();
    history.current = EMPTY_NAV_HISTORY;
    window.history.replaceState(
      { ...(window.history.state ?? {}), mdrNav: { session: session.current, index: 0 } },
      '',
    );
    persist();
  }, [persist]);

  const here = useCallback((): NavLocation | null => {
    const { activeFilePath, view, containerRef, getBlocks } = opts.current;
    if (activeFilePath === null) return null;
    // A move into this file still waiting for its body: the reader is, as far
    // as they know, where it will land, not wherever the scroller sits now.
    // So is a press made before the tab switch it asked for has rendered.
    const waiting = pending.current;
    if (waiting && Date.now() <= waiting.until) return waiting.target;
    // So is one still scrolling to its place in the document on screen.
    const glide = gliding.current;
    if (
      glide &&
      Date.now() <= glide.until &&
      glide.target.path === activeFilePath &&
      glide.target.view === view &&
      glide.scroller === containerRef.current
    ) {
      return glide.target;
    }
    const el = containerRef.current;
    if (!el || view === null) return { path: activeFilePath, view: null, top: 0 };
    const blocks = view === 'rendered' ? getBlocks() : null;
    return {
      path: activeFilePath,
      view,
      // In the document's own offsets: the page notice's room is left out.
      top: documentTop(el),
      anchor: blocks ? captureViewportAnchor(el, blocks) : undefined,
    };
  }, []);

  // Where a place lands in the document as it is now: on its block when the
  // block is still there (it may have moved), else at its offset, within the
  // range the scroller can reach. The same number decides whether a move
  // would show anything and where it lands.
  const landingTop = useCallback((target: NavLocation): number => {
    const { containerRef, getBlocks } = opts.current;
    const el = containerRef.current;
    if (!el) return target.top;
    const blocks = target.view === 'rendered' ? getBlocks() : null;
    const anchored =
      target.anchor && blocks ? viewportAnchorScrollTop(el, blocks, target.anchor) : undefined;
    const max = Math.max(0, el.scrollHeight - el.clientHeight);
    return Math.min(Math.max(0, anchored ?? scrollTopFor(el, target.top)), max);
  }, []);

  const land = useCallback(
    (target: NavLocation, behavior: 'instant' | 'smooth') => {
      const el = opts.current.containerRef.current;
      if (!el) return;
      const top = landingTop(target);
      // `instant` overrides the viewer's `scroll-behavior: smooth`.
      el.scrollTo({ top, behavior });
      gliding.current =
        behavior === 'smooth'
          ? {
              target: { ...target, top: documentTop(el, top) },
              scroller: el,
              until: Date.now() + GLIDE_MS,
            }
          : null;
    },
    [landingTop],
  );

  // A jump scrolling smoothly says where it is headed: until it gets there,
  // that is where the reader is, so Back pressed mid-scroll keeps the jump's
  // place rather than wherever the animation has got to.
  // A smooth scroll is over once it arrives, or once the reader takes the
  // scroller from it (a wheel, a touch, a press on its scrollbar, a key that
  // scrolls). Input elsewhere (the toolbar's Back) leaves it running.
  useEffect(() => {
    const onSmoothScroll = (e: Event) => {
      const { containerRef, activeFilePath, view } = opts.current;
      if (e.target !== containerRef.current || activeFilePath === null || view === null) return;
      if (!(e.target instanceof HTMLElement)) return;
      const { top } = (e as CustomEvent<SmoothScrollDetail>).detail;
      gliding.current = {
        // Saved places leave the page notice's room out (see here()).
        target: { path: activeFilePath, view, top: documentTop(e.target, top) },
        scroller: e.target,
        until: Date.now() + GLIDE_MS,
      };
    };
    // Any end: the scroll arrived, or something cut it short (an instant
    // scroll, as the viewer's own corrections are). A smooth scroll that
    // takes over another does not end the first one in Chromium.
    const onScrollEnd = (e: Event) => {
      if (e.target === gliding.current?.scroller) gliding.current = null;
    };
    const onTakeOver = (e: Event) => {
      // The mouse's own Back and Forward buttons are moves, not a grab.
      if (e instanceof MouseEvent && (e.button === MOUSE_BACK || e.button === MOUSE_FORWARD)) {
        return;
      }
      const el = opts.current.containerRef.current;
      if (el && e.target instanceof Node && el.contains(e.target)) gliding.current = null;
    };
    // A key that scrolls the page (wherever the focus is, outside a field).
    // Not Space on a control, which it presses instead (the find bar's Next
    // match, a jump of its own that wants the place kept).
    const onKey = (e: KeyboardEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      if (!SCROLL_KEYS.has(e.key) || isTextEntry(target)) return;
      if (e.key === ' ' && target?.closest(CONTROLS)) return;
      gliding.current = null;
    };
    // Capture: neither the announcement nor scrollend bubbles.
    const takeOvers = ['wheel', 'touchstart', 'pointerdown'] as const;
    const capture = { capture: true, passive: true };
    document.addEventListener(SMOOTH_SCROLL_EVENT, onSmoothScroll, capture);
    document.addEventListener('scrollend', onScrollEnd, capture);
    document.addEventListener('keydown', onKey, capture);
    for (const type of takeOvers) document.addEventListener(type, onTakeOver, capture);
    return () => {
      document.removeEventListener(SMOOTH_SCROLL_EVENT, onSmoothScroll, capture);
      document.removeEventListener('scrollend', onScrollEnd, capture);
      document.removeEventListener('keydown', onKey, capture);
      for (const type of takeOvers) document.removeEventListener(type, onTakeOver, capture);
    };
  }, []);

  // A place a quarter of a screen away or less is where the reader already
  // is, as far as a move can show.
  const goesNowhere = useCallback((): NavGoesNowhere => {
    const el = opts.current.containerRef.current;
    const near = Math.max(2, (el?.clientHeight ?? 0) / 4);
    // Compared as saved places are: without the page notice's room.
    return goesNowhereWithin(near, (target) =>
      el ? documentTop(el, landingTop(target)) : target.top,
    );
  }, [landingTop]);

  const record = useCallback(
    (step?: NavStepKind) => {
      const from = here();
      if (!from) return;
      // The jump scrolls from here: any landing under way is over.
      gliding.current = null;
      const { history: next, push } = recordNavJump(history.current, from, step);
      if (push) {
        try {
          window.history.pushState({ mdrNav: { session: session.current, index: next.index } }, '');
        } catch {
          // Safari refuses a burst of pushes. The jump still happens; it just
          // adds nothing to go back to, and the page keeps matching the
          // browser's entries.
          return;
        }
        lastJumpAt.current = Date.now();
      }
      history.current = next;
      passingThrough.current = false;
      // A new jump drops Forward, and the presses still waiting with it.
      queued.current = [];
      persist();
    },
    [here, persist],
  );

  const endRun = useCallback(() => {
    history.current = endNavRun(history.current);
  }, []);

  const goTo = useCallback(
    (target: NavLocation, current: NavLocation | null) => {
      opts.current.onNavigate();
      pending.current = null;
      gliding.current = null;
      // In the same document, goesNowhere left only places this view shows.
      if (target.path === current?.path) {
        land(target, 'smooth');
        return;
      }
      pending.current = { target, until: Date.now() + PENDING_NAV_MS };
      opts.current.openTab(target.path);
    },
    [land],
  );

  // One entry at a time, so the page always knows which entry it is on from
  // the entry's own mark, whatever lies between (an entry the page did not
  // add is stepped past).
  const step = useCallback((dir: -1 | 1, fresh = false) => {
    inFlight.current = { dir, at: Date.now(), fresh };
    window.history.go(dir);
  }, []);

  // A move from the entry the page is on, if one would show something.
  const move = useCallback(
    (offset: -1 | 1): boolean => {
      // Null with every tab closed: the history is still there to go to.
      const current = here();
      const h = history.current;
      // Back straight after a jump undoes it, however near its start the
      // page reads (a smooth scroll that did not say where it was headed).
      if (offset === -1 && Date.now() - lastJumpAt.current < FRESH_JUMP_MS && h.index > 0) {
        lastJumpAt.current = 0;
        step(-1, true);
        return true;
      }
      if (nextNavEntry(h, h.index, offset, current, goesNowhere()) === null) return false;
      step(offset);
      return true;
    },
    [here, goesNowhere, step],
  );

  const navigate = useCallback(
    (offset: -1 | 1): boolean => {
      const flight = inFlight.current;
      if (flight && Date.now() - flight.at < IN_FLIGHT_MS) {
        queued.current.push(offset);
        return true;
      }
      queued.current = [];
      return move(offset);
    },
    [move],
  );

  // Every move arrives here, whoever asked for it.
  useEffect(() => {
    const drain = () => {
      while (queued.current.length > 0) {
        if (move(queued.current.shift()!)) return;
      }
    };
    const onPopState = (e: PopStateEvent) => {
      const flight =
        inFlight.current && Date.now() - inFlight.current.at < IN_FLIGHT_MS
          ? inFlight.current
          : null;
      inFlight.current = null;
      const mark = entryState(e.state);
      if (!mark || mark.session !== session.current) {
        // An entry the page did not add (an address typed with a fragment,
        // or one from an earlier load in this tab): a move md-redline asked
        // for goes on past it.
        if (flight) step(flight.dir);
        else queued.current = [];
        return;
      }
      restoreAppUrl();
      const from = history.current;
      if (mark.index === from.index && !flight) return;
      const dir = flight?.dir ?? (mark.index < from.index ? -1 : 1);
      const current = here();
      const left = passingThrough.current ? from : leaveNavEntry(from, current);
      passingThrough.current = false;
      const nowhere = goesNowhere();
      const arrived = arriveAtNavEntry(left, mark.index);
      const entry = arrived.entries[mark.index];
      history.current = arrived;
      persist();
      if (entry && (flight?.fresh || !(current && nowhere(entry, current)))) {
        goTo(entry, current);
        drain();
        return;
      }
      // An entry that would show nothing: on in the same direction, to the
      // next one that would or to the end, so a Back pressed again from there
      // leaves md-redline as the browser's Back does.
      const end = dir < 0 ? 0 : arrived.entries.length - 1;
      if (mark.index !== end) {
        passingThrough.current = true;
        step(dir);
        return;
      }
      drain();
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [here, goesNowhere, goTo, persist, move, step]);

  // The pending move, while it can still land in the document on screen.
  const live = useCallback(() => {
    const p = pending.current;
    const { activeFilePath, view } = opts.current;
    if (!p || Date.now() > p.until || p.target.path !== activeFilePath) return null;
    return p.target.view !== null && p.target.view === view ? p : null;
  }, []);

  const restoreYields = useCallback(() => live() !== null, [live]);
  const cancelPending = useCallback(() => {
    pending.current = null;
  }, []);

  const { activeFilePath, rendered, view, content } = options;
  // A smooth scroll's place belongs to the document and view it ran in:
  // leaving them ends it, so coming back (where the scroll memory restores
  // wherever it had got to) reads the scroller again.
  useEffect(() => {
    const glide = gliding.current;
    if (glide && (glide.target.path !== activeFilePath || glide.target.view !== view)) {
      gliding.current = null;
    }
  }, [activeFilePath, view]);
  useEffect(() => {
    const p = pending.current;
    if (!p) return;
    if (Date.now() > p.until) {
      pending.current = null;
      return;
    }
    if (activeFilePath !== p.target.path) {
      // The reader went elsewhere after the file opened.
      if (p.arrived) pending.current = null;
      return;
    }
    p.arrived = true;
    // Wait for the body, and for the view: the diff can still be showing in
    // the commit the tab arrives in, until the tab switch turns it off.
    if (!rendered || view === null) return;
    pending.current = null;
    if (p.target.view === view) land(p.target, 'instant');
  }, [activeFilePath, rendered, view, content, land]);

  useEffect(() => {
    const blocked = () => opts.current.blocked();
    const desktop = isDesktopApp();
    // The browser acts on the button's release; a handled release is kept
    // from it so the page does not also go back.
    const onMouseUp = (e: MouseEvent) => {
      if (e.button !== MOUSE_BACK && e.button !== MOUSE_FORWARD) return;
      if (blocked() || navigate(e.button === MOUSE_BACK ? -1 : 1) || desktop) e.preventDefault();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      // A held key repeats the move, as a browser's Back does; skipping the
      // repeats would hand them to the browser's own Back.
      if (e.defaultPrevented) return;
      const mod = e.metaKey || e.ctrlKey;
      const bracket =
        mod && !e.shiftKey && !e.altKey && (e.code === 'BracketLeft' || e.code === 'BracketRight');
      const arrow =
        e.altKey && !mod && !e.shiftKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight');
      if (!bracket && !arrow) return;
      const target = e.target instanceof Element ? e.target : null;
      // Alt+arrows move by word in a Mac text field. Off the Mac they edit
      // nothing there and are the browser's (or WebView2's) Back and
      // Forward, so they are kept from it: typing in a field never leaves the
      // page. Cmd+[ / ] edit nothing in a field, so they work from any (the
      // find bar while stepping through matches; a comment draft is set aside
      // and handed back as for a tab switch).
      if (arrow && isTextEntry(target)) {
        if (arrow && !isApplePlatform()) e.preventDefault();
        return;
      }
      // Under a dialog the key belongs to the app, which does nothing, rather
      // than to the browser behind it.
      if (blocked()) {
        e.preventDefault();
        return;
      }
      const back = e.code === 'BracketLeft' || e.key === 'ArrowLeft';
      if (navigate(back ? -1 : 1) || desktop) e.preventDefault();
    };
    window.addEventListener('mouseup', onMouseUp, true);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mouseup', onMouseUp, true);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [navigate]);

  const renamePath = useCallback(
    (from: string, to: string) => {
      const next = renameNavPath(history.current, from, to);
      if (next === history.current) return;
      history.current = next;
      persist();
    },
    [persist],
  );

  const forgetPath = useCallback(
    (path: string) => {
      const next = forgetNavPath(history.current, path);
      if (next === history.current) return;
      history.current = next;
      persist();
    },
    [persist],
  );

  // One object for the life of the page: App lists it in callbacks handed to
  // the memoized viewer.
  return useMemo(
    () => ({ record, endRun, navigate, restoreYields, cancelPending, renamePath, forgetPath }),
    [record, endRun, navigate, restoreYields, cancelPending, renamePath, forgetPath],
  );
}
