/**
 * Back and Forward through the reader's jumps: a link followed, an outline
 * heading, a comment card, a search. One history for the whole window, across
 * tabs, as an editor's Go Back is, so Back after a link into another file
 * returns to the tab and the place the link was clicked from.
 *
 * The history is the browser's own (useNavHistory adds an entry per jump), so
 * every Back reaches it: the toolbar, a trackpad swipe, a mouse's gesture
 * buttons, as well as md-redline's own keys. This module is the model of
 * those entries: one place per entry, and which entry the page is on.
 *
 * An entry's place is where the reader was when they left it, written when
 * they leave (`leaveNavEntry`), so Back returns to where they had scrolled to,
 * not to where the jump first put them. The entry the page is on has no place
 * until then.
 *
 * Stepping (the next search match, the next comment) is a run of jumps the
 * reader makes in one go. A run of steps of the same kind in one file adds
 * one entry, so one Back leaves the whole run instead of walking it backwards
 * a match at a time.
 */

import type { ViewportAnchor } from './viewport-anchor';

/** A place in a document: the scroll offset in the view it was shown in, and
 *  the rendered block at the top of the viewport (see viewport-anchor.ts). A
 *  null view is the diff, whose layout is neither view's, so only the file
 *  comes back. */
export interface NavLocation {
  path: string;
  view: 'rendered' | 'raw' | null;
  top: number;
  anchor?: ViewportAnchor;
}

/** Jumps that come in runs (see the module comment). Any other jump is one of
 *  its own. */
export type NavStepKind = 'search' | 'comment-step';

export interface NavHistory {
  /** One per browser history entry this page added, in order. Null for an
   *  entry not left yet (the one the page is on, as a rule). */
  readonly entries: readonly (NavLocation | null)[];
  /** The entry the page is on. */
  readonly index: number;
  /** The run of steps the last recorded jump belongs to, if it was a step. */
  readonly run: { readonly kind: NavStepKind; readonly path: string } | null;
}

export const EMPTY_NAV_HISTORY: NavHistory = { entries: [null], index: 0, run: null };

/** Ends a run of steps (the find bar closed), so the next step starts one. */
export function endNavRun(history: NavHistory): NavHistory {
  return history.run ? { ...history, run: null } : history;
}

/**
 * Records a jump about to leave `from`. Returns the history after it, and
 * whether it adds an entry (the caller pushes one onto the browser's
 * history). Every entry past the one the page is on goes, as a browser drops
 * its Forward entries on a new navigation.
 */
export function recordNavJump(
  history: NavHistory,
  from: NavLocation,
  step?: NavStepKind,
): { history: NavHistory; push: boolean } {
  const run = step ? { kind: step, path: from.path } : null;
  const continuesRun =
    run !== null &&
    history.run !== null &&
    history.run.kind === run.kind &&
    history.run.path === run.path;
  if (continuesRun) return { history: { ...history, run }, push: false };
  const entries = history.entries.slice(0, history.index + 1);
  entries[history.index] = from;
  entries.push(null);
  return { history: { entries, index: history.index + 1, run }, push: true };
}

/** Writes where the reader is into the entry the page is on, as they leave it. */
export function leaveNavEntry(history: NavHistory, here: NavLocation | null): NavHistory {
  if (!here) return history;
  const entries = [...history.entries];
  entries[history.index] = here;
  return { ...history, entries };
}

/** Puts the page on entry `index`, which may lie past the entries known
 *  (marked by a page whose saved history was lost): those have no place. Any
 *  move ends a run. */
export function arriveAtNavEntry(history: NavHistory, index: number): NavHistory {
  if (index < history.entries.length) return { ...history, index, run: null };
  const entries = [...history.entries];
  while (entries.length <= index) entries.push(null);
  return { entries, index, run: null };
}

/** Whether going to `target` from `current` would show the reader nothing
 *  new. Such entries are passed over. */
export type NavGoesNowhere = (target: NavLocation, current: NavLocation) => boolean;

/**
 * In the same document, passes over a place within `near` pixels of the
 * reader, and any place the view on screen cannot show: one in the other view
 * (the reader toggled Raw since), or any place while the diff is up.
 * `landingTop` is where the place would land now (its block may have moved,
 * or the document shrunk under it), by default its saved offset.
 */
export function goesNowhereWithin(
  near: number,
  landingTop: (target: NavLocation) => number = (target) => target.top,
): NavGoesNowhere {
  return (target, current) =>
    target.path === current.path &&
    (target.view === null ||
      target.view !== current.view ||
      Math.abs(landingTop(target) - current.top) < near);
}

/**
 * The nearest entry from `from` in direction `dir` (-1 Back, 1 Forward) that
 * would show the reader something, or null. With no `current` (every tab
 * closed), any entry with a place will do.
 */
export function nextNavEntry(
  history: NavHistory,
  from: number,
  dir: -1 | 1,
  current: NavLocation | null,
  goesNowhere: NavGoesNowhere,
): number | null {
  for (let i = from + dir; i >= 0 && i < history.entries.length; i += dir) {
    const entry = history.entries[i];
    if (entry && !(current && goesNowhere(entry, current))) return i;
  }
  return null;
}

/** A file was renamed: every entry and the run follow it to its new path. */
export function renameNavPath(history: NavHistory, from: string, to: string): NavHistory {
  const touched =
    history.run?.path === from || history.entries.some((e) => e !== null && e.path === from);
  if (!touched) return history;
  return {
    ...history,
    entries: history.entries.map((e) => (e && e.path === from ? { ...e, path: to } : e)),
    run: history.run && history.run.path === from ? { ...history.run, path: to } : history.run,
  };
}

/** A file went to the Trash: its entries have no place to return to (Back
 *  passes over them), and a run in it ends. */
export function forgetNavPath(history: NavHistory, path: string): NavHistory {
  const touched =
    history.run?.path === path || history.entries.some((e) => e !== null && e.path === path);
  if (!touched) return history;
  return {
    ...history,
    entries: history.entries.map((e) => (e && e.path === path ? null : e)),
    run: history.run && history.run.path === path ? null : history.run,
  };
}

/** Entries kept when the history is saved for a reload; older ones are
 *  dropped (their browser entries stay, and do nothing). */
export const NAV_HISTORY_SAVED_LIMIT = 200;

/** The saved form, for sessionStorage. `offset` is how many entries were
 *  dropped from the front. */
export interface SavedNavHistory {
  session: string;
  offset: number;
  entries: (NavLocation | null)[];
}

export function saveNavHistory(session: string, history: NavHistory): SavedNavHistory {
  const offset = Math.max(0, history.entries.length - NAV_HISTORY_SAVED_LIMIT);
  return { session, offset, entries: history.entries.slice(offset) };
}

/**
 * The history a reload comes back to: the saved entries, with the page on
 * `index` (from the browser entry's own state). Null when the saved history is
 * another page's, malformed, or does not reach `index`.
 */
export function restoreNavHistory(
  saved: unknown,
  session: string,
  index: number,
): NavHistory | null {
  if (typeof saved !== 'object' || saved === null) return null;
  const s = saved as Partial<SavedNavHistory>;
  if (s.session !== session || typeof s.offset !== 'number' || !Array.isArray(s.entries)) {
    return null;
  }
  const entries: (NavLocation | null)[] = new Array(s.offset).fill(null);
  for (const e of s.entries) entries.push(isNavLocation(e) ? e : null);
  if (!Number.isInteger(index) || index < 0 || index >= entries.length) return null;
  return { entries, index, run: null };
}

function isNavLocation(value: unknown): value is NavLocation {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  if (typeof v.path !== 'string' || typeof v.top !== 'number' || !Number.isFinite(v.top)) {
    return false;
  }
  if (v.view !== null && v.view !== 'rendered' && v.view !== 'raw') return false;
  if (v.anchor === undefined) return true;
  const a = v.anchor as Record<string, unknown> | null;
  return (
    typeof a === 'object' &&
    a !== null &&
    typeof a.key === 'string' &&
    typeof a.ordinal === 'number' &&
    typeof a.offset === 'number'
  );
}
