import { useCallback, useEffect, useMemo, useRef, type RefObject } from 'react';
import {
  EMPTY_NAV_HISTORY,
  endNavRun,
  goesNowhereWithin,
  navBack,
  navForward,
  recordNavJump,
  type NavHistory,
  type NavLocation,
  type NavStepKind,
} from '../lib/nav-history';
import { isDesktopApp } from '../lib/desktop';
import { isApplePlatform } from '../lib/platform';
import { captureViewportAnchor, viewportAnchorScrollTop } from '../lib/viewport-anchor';
import { isTextEntry, typingOutsideCommentDraft } from './useDesktopShellHooks';
import type { ReadingView } from './useScrollMemory';

/** How long a Back or Forward into another file waits for it to show, as a
 *  link jump does. */
const PENDING_NAV_MS = 10_000;

/** The browser's Back and Forward mouse buttons (MouseEvent.button). */
const MOUSE_BACK = 3;
const MOUSE_FORWARD = 4;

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
  /** Back (-1) or Forward (1). Returns whether there was somewhere to go. */
  navigate: (offset: -1 | 1) => boolean;
  /** For useScrollMemory's restoreYields: true while a Back or Forward is
   *  about to land in the document arriving now. */
  restoreYields: () => boolean;
  /** Drops a Back or Forward still waiting for its file (a link was clicked). */
  cancelPending: () => void;
}

/**
 * Back and Forward through the reader's jumps (lib/nav-history.ts), with the
 * Back and Forward mouse buttons, Cmd+[ / Cmd+] (Ctrl+ off the Mac) and
 * Alt+Left / Alt+Right. The history lives for the page; a reload starts it
 * empty.
 *
 * A move into another file opens or switches to its tab (reopening a closed
 * one) and lands once the body is on screen, taking the place of the scroll
 * memory's restore, as a link jump does. Within the document on screen it
 * lands at once. Either way it lands instantly: the next press reads where the
 * reader is, which an animation still under way would misreport. A place
 * recorded in the other view (the reader toggled Raw since), or in the diff,
 * brings back only the file; in the document already on screen it is passed
 * over, as one a quarter of a screen away or less is.
 *
 * When there is nowhere to go, the key and the button are left to the
 * browser, whose Back leaves md-redline as it would any page. Not in the
 * desktop app: there the web view's own Back (WebView2 takes the mouse button
 * and Alt+Left) would leave the app's page for whatever loaded before it. Nor
 * under a dialog, where the app owns the input and does nothing.
 */
export function useNavHistory(options: NavHistoryOptions): NavHistoryApi {
  const opts = useRef(options);
  opts.current = options;
  const history = useRef<NavHistory>(EMPTY_NAV_HISTORY);
  const pending = useRef<{ target: NavLocation; until: number; arrived?: boolean } | null>(null);

  const here = useCallback((): NavLocation | null => {
    const { activeFilePath, view, containerRef, getBlocks } = opts.current;
    if (activeFilePath === null) return null;
    const el = containerRef.current;
    if (!el || view === null) return { path: activeFilePath, view: null, top: 0 };
    const blocks = view === 'rendered' ? getBlocks() : null;
    return {
      path: activeFilePath,
      view,
      top: el.scrollTop,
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
    return Math.min(Math.max(0, anchored ?? target.top), max);
  }, []);

  const land = useCallback(
    (target: NavLocation) => {
      // `instant` overrides the viewer's `scroll-behavior: smooth`.
      opts.current.containerRef.current?.scrollTo({ top: landingTop(target), behavior: 'instant' });
    },
    [landingTop],
  );

  const record = useCallback(
    (step?: NavStepKind) => {
      const from = here();
      if (from) history.current = recordNavJump(history.current, from, step);
    },
    [here],
  );

  const endRun = useCallback(() => {
    history.current = endNavRun(history.current);
  }, []);

  const navigate = useCallback(
    (offset: -1 | 1): boolean => {
      // Null with every tab closed: the history is still there to go to.
      const current = here();
      // A place a quarter of a screen away or less is where the reader
      // already is, as far as the key can show.
      const near = Math.max(2, (opts.current.containerRef.current?.clientHeight ?? 0) / 4);
      const goesNowhere = goesNowhereWithin(near, landingTop);
      const moved =
        offset === -1
          ? navBack(history.current, current, goesNowhere)
          : navForward(history.current, current, goesNowhere);
      if (!moved) return false;
      history.current = moved.history;
      const { target } = moved;
      opts.current.onNavigate();
      pending.current = null;
      // In the same document, goesNowhere left only places this view shows.
      if (target.path === current?.path) {
        land(target);
        return true;
      }
      pending.current = { target, until: Date.now() + PENDING_NAV_MS };
      opts.current.openTab(target.path);
      return true;
    },
    [here, land, landingTop],
  );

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
    if (p.target.view === view) land(p.target);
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
      // page. Cmd+[ / ] is nothing in a field, and goes on working from the
      // comment form and the cards' fields, whose drafts are set aside and
      // handed back as for a tab switch.
      if (arrow ? isTextEntry(target) : typingOutsideCommentDraft(target)) {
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

  // One object for the life of the page: App lists it in callbacks handed to
  // the memoized viewer.
  return useMemo(
    () => ({ record, endRun, navigate, restoreYields, cancelPending }),
    [record, endRun, navigate, restoreYields, cancelPending],
  );
}
