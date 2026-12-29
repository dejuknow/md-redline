import { ChangeSet, Transaction } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { markerData, markerRanges, markerText, restorePoint, type Span } from './comments';
import { markerRepair, minimalReplaces } from './sync';

/** What an edit to the words under a comment writes into its marker
 *  (anchorSync in comments.ts), and so what undoing the edit takes back. */
const PLACE = ['anchor', 'contextBefore', 'contextAfter'] as const;

type MarkerData = Record<string, unknown>;
interface Marker {
  span: Span;
  id: string;
  data: MarkerData;
}

function markersOf(text: string): Marker[] {
  return markerRanges(text).flatMap((span) => {
    const data = markerData(text, span);
    return typeof data?.id === 'string' ? [{ span, id: data.id, data }] : [];
  });
}

/** What `changes` left standing of `span`, as ranges of the new document. */
function remainsOf(changes: ChangeSet, span: Span): Span[] {
  const out: Span[] = [];
  changes.iterGaps((posA, posB, length) => {
    const from = Math.max(posA, span.from);
    const to = Math.min(posA + length, span.to);
    if (from < to) out.push({ from: from - posA + posB, to: to - posA + posB });
  });
  return out;
}

/** The comment as it is now, on the words the undone step puts back. */
function onItsWords(now: MarkerData, restored: MarkerData): MarkerData {
  const next = { ...now };
  for (const key of PLACE) {
    if (restored[key] !== undefined) next[key] = restored[key];
    else delete next[key];
  }
  return next;
}

const sameData = (a: MarkerData, b: MarkerData) => {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].every((k) => JSON.stringify(a[k]) === JSON.stringify(b[k]));
};

/**
 * Undo and redo put a comment's marker back as it was when the edit was made,
 * and run with every filter off. A marker that changed on its own since (an
 * agent's reply, a resolve, a deleted comment) must not go back with them:
 * the reply would be lost, or, being text the history never knew, be left
 * standing in the prose as bare JSON (#394).
 *
 * So after an undo or redo each comment has exactly the marker it had before
 * it, moved to where the step puts it and on the words the step gives back. A
 * comment that is gone does not return, and none goes. Null when the step
 * already left it that way.
 */
export function markerRepairAfter(tr: Transaction): Transaction | null {
  if (!tr.docChanged || !(tr.isUserEvent('undo') || tr.isUserEvent('redo'))) return null;
  const before = markersOf(tr.startState.doc.toString());
  const inserted: Span[] = [];
  tr.changes.iterChanges((_fromA, _toA, from, to) => inserted.push({ from, to }));

  // First what is left of the markers the step took apart, wherever it is, so
  // no stray piece of one can hide the markers that are whole.
  const live = new Map<string, Marker & { whole: boolean; at: number }>();
  const pieces: Span[] = [];
  for (const m of before) {
    const remains = remainsOf(tr.changes, m.span);
    const whole =
      remains.length === 1 && remains[0].to - remains[0].from === m.span.to - m.span.from;
    if (!whole) pieces.push(...remains);
    if (!live.has(m.id)) live.set(m.id, { ...m, whole, at: tr.changes.mapPos(m.span.from, -1) });
  }
  const swept = tr.state.changes(pieces);
  const text = swept.apply(tr.state.doc).toString();
  // The step can bring a marker back in parts, around text written into it
  // since. With that swept out they meet, and are one again.
  const restored: Span[] = [];
  for (const s of inserted) {
    const from = swept.mapPos(s.from, -1);
    const to = swept.mapPos(s.to, 1);
    const last = restored[restored.length - 1];
    if (last && from <= last.to) last.to = Math.max(last.to, to);
    else restored.push({ from, to });
  }
  const isRestored = (s: Span) => restored.some((r) => s.from >= r.from && s.to <= r.to);

  const fixes: { from: number; to?: number; insert?: string }[] = [];
  const placed = new Set<string>();
  for (const m of markersOf(text)) {
    if (!isRestored(m.span)) continue;
    const own = live.get(m.id);
    if (!own || own.whole || placed.has(m.id)) {
      fixes.push(m.span);
      continue;
    }
    placed.add(m.id);
    const next = onItsWords(own.data, m.data);
    if (sameData(next, m.data)) continue;
    // Only what differs: the history keeps hold of the rest, so the step the
    // other way finds this marker, and the words it was on, to swap back.
    const { from, to } = m.span;
    for (const r of minimalReplaces(text.slice(from, to), markerText(next)) ?? []) {
      fixes.push({ from: from + r.from, to: from + r.to, insert: r.insert });
    }
  }
  for (const [id, m] of live) {
    if (m.whole || placed.has(id)) continue;
    const { at, lead, tail } = restorePoint(text, swept.mapPos(m.at, -1));
    fixes.push({ from: at, insert: lead + markerText(m.data) + tail });
  }
  const changes = swept.compose(ChangeSet.of(fixes, swept.newLength));
  if (changes.empty) return null;
  return tr.state.update({
    changes,
    filter: false,
    annotations: [markerRepair.of(true), Transaction.addToHistory.of(false)],
  });
}

/** An editor's `dispatchTransactions`: the repair lands with its undo, as one
 *  update, so the step's own text is never shown or saved. */
export function keepMarkersOnUndo(trs: readonly Transaction[], view: EditorView): void {
  const last = trs[trs.length - 1];
  const repair = last && markerRepairAfter(last);
  view.update(repair ? [...trs, repair] : trs);
}
