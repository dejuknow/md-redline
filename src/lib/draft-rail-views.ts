import type { DraftView } from '../hooks/useDraftSession';

function sameView(a: DraftView, b: DraftView): boolean {
  if (a === b) return true;
  if (a.draft.id !== b.draft.id || a.editing !== b.editing) return false;
  // The draft open in its box has no card and each keystroke rewrites its
  // text, so nothing but its identity and state is read from it.
  if (a.editing) return true;
  return (
    a.stale === b.stale &&
    a.retargeting === b.retargeting &&
    a.waitingForSave === b.waitingForSave &&
    a.draft.failed === b.draft.failed &&
    a.draft.text === b.draft.text &&
    a.draft.author === b.draft.author &&
    a.draft.prefillPristine === b.draft.prefillPristine &&
    a.draft.selection.text === b.draft.selection.text
  );
}

/**
 * Whether two lists of draft views look the same to the rail and the gutter.
 * Typing in the open composer changes only its own draft's text, which this
 * ignores, so a keystroke leaves the margin layout alone.
 */
export function sameDraftRailViews(a: readonly DraftView[], b: readonly DraftView[]): boolean {
  return a.length === b.length && a.every((v, i) => sameView(v, b[i]));
}
