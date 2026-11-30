/**
 * Back and Forward through the reader's jumps: a link followed, an outline
 * heading, a comment card, a search. One history for the whole window, across
 * tabs, as an editor's Go Back is, so Back after a link into another file
 * returns to the tab and the place the link was clicked from.
 *
 * Two stacks, as a browser's: a jump pushes where the reader was onto Back and
 * clears Forward; Back pops its top and pushes where the reader was onto
 * Forward, and Forward the reverse. Each entry is where the reader was at the
 * moment they left, so Forward returns to where they had scrolled to, not to
 * where the jump first put them.
 *
 * Stepping (the next search match, the next comment) is a run of jumps the
 * reader makes in one go. A run of steps of the same kind in one file keeps
 * only the place it started from, so one Back leaves the whole run instead of
 * walking it backwards a match at a time.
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
  readonly back: readonly NavLocation[];
  readonly forward: readonly NavLocation[];
  /** The run of steps the last recorded jump belongs to, if it was a step. */
  readonly run: { readonly kind: NavStepKind; readonly path: string } | null;
}

export const EMPTY_NAV_HISTORY: NavHistory = { back: [], forward: [], run: null };

/** Ends a run of steps (the find bar closed), so the next step starts one. */
export function endNavRun(history: NavHistory): NavHistory {
  return history.run ? { ...history, run: null } : history;
}

/** Entries kept on each stack; older ones are dropped. */
export const NAV_HISTORY_LIMIT = 50;

/** Two places the reader could not tell apart: the same document and view,
 *  offsets within `near` pixels (by default the subpixel a scroll can land
 *  on). */
function samePlace(a: NavLocation, b: NavLocation, near = 2): boolean {
  return a.path === b.path && a.view === b.view && Math.abs(a.top - b.top) < near;
}

function pushCapped(stack: readonly NavLocation[], loc: NavLocation): NavLocation[] {
  const top = stack[stack.length - 1];
  if (top && samePlace(top, loc)) return [...stack];
  const next = [...stack, loc];
  return next.length > NAV_HISTORY_LIMIT ? next.slice(next.length - NAV_HISTORY_LIMIT) : next;
}

/** Records a jump about to leave `from`. `step` marks it as one of a run. */
export function recordNavJump(
  history: NavHistory,
  from: NavLocation,
  step?: NavStepKind,
): NavHistory {
  const run = step ? { kind: step, path: from.path } : null;
  const continuesRun =
    run !== null &&
    history.run !== null &&
    history.run.kind === run.kind &&
    history.run.path === run.path;
  // A step that continues a run adds nothing to go back to. Any other jump
  // starts a new path, so Forward goes, even when its origin is the place
  // Back already holds.
  if (continuesRun) return { ...history, run };
  return { back: pushCapped(history.back, from), forward: [], run };
}

/** Whether going to `target` from `current` would show the reader nothing
 *  new. Such entries are passed over and dropped. */
export type NavGoesNowhere = (target: NavLocation, current: NavLocation) => boolean;

const sameSpot: NavGoesNowhere = (target, current) => samePlace(target, current);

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

function travel(
  from: readonly NavLocation[],
  to: readonly NavLocation[],
  current: NavLocation | null,
  goesNowhere: NavGoesNowhere,
): { from: NavLocation[]; to: NavLocation[]; target: NavLocation } | null {
  const rest = [...from];
  let target = rest.pop();
  // An entry the reader already stands at, or one that would barely move the
  // page (a comment card clicked beside its own highlight), would make the
  // key look dead.
  while (target && current && goesNowhere(target, current)) target = rest.pop();
  if (!target) return null;
  // With no document open (every tab closed) there is no place to come back
  // to, but the history is still there to go to.
  return { from: rest, to: current ? pushCapped(to, current) : [...to], target };
}

/** Where Back goes from `current` (null with no document open), and the
 *  history after it; null with nowhere to go. Entries `goesNowhere` picks out
 *  are passed over (by default only the place the reader is at). */
export function navBack(
  history: NavHistory,
  current: NavLocation | null,
  goesNowhere: NavGoesNowhere = sameSpot,
): { history: NavHistory; target: NavLocation } | null {
  const moved = travel(history.back, history.forward, current, goesNowhere);
  if (!moved) return null;
  return {
    history: { back: moved.from, forward: moved.to, run: null },
    target: moved.target,
  };
}

/** Where Forward goes from `current`, as navBack. */
export function navForward(
  history: NavHistory,
  current: NavLocation | null,
  goesNowhere: NavGoesNowhere = sameSpot,
): { history: NavHistory; target: NavLocation } | null {
  const moved = travel(history.forward, history.back, current, goesNowhere);
  if (!moved) return null;
  return {
    history: { back: moved.to, forward: moved.from, run: null },
    target: moved.target,
  };
}
