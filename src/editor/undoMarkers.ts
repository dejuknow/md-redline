import { ChangeSet, StateField, Transaction } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { findRenderedAnchor } from '../lib/comment-parser';
import {
  markerData,
  markerRanges,
  markerText,
  rawToCleanOffset,
  restorePoint,
  type Span,
} from './comments';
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

const isWhole = (remains: Span[], span: Span) =>
  remains.length === 1 && remains[0].to - remains[0].from === span.to - span.from;

/**
 * The comments whose markers a change outside the undo history has written: an
 * agent's edit, a reply or a resolve from a card, a marker the editor moved.
 * For every other comment an undo gives back exactly what was there, two
 * markers of one comment or one typed by hand included, and is left alone.
 */
export const syncedMarkers = StateField.define<ReadonlySet<string>>({
  create: () => new Set(),
  update(value, tr) {
    if (!tr.docChanged || tr.annotation(Transaction.addToHistory) !== false) return value;
    const next = new Set(value);
    for (const m of markersOf(tr.startState.doc.toString())) {
      if (!isWhole(remainsOf(tr.changes, m.span), m.span)) next.add(m.id);
    }
    for (const m of markersOf(tr.state.doc.toString())) {
      tr.changes.iterChanges((_fromA, _toA, from, to) => {
        if (from < m.span.to && to > m.span.from) next.add(m.id);
      });
    }
    return next.size > value.size ? next : value;
  },
});

/** The words after the marker at `span`, of the text without any markers, are
 *  the ones `data` says its comment is on. */
function standsAtItsWords(text: string, span: Span, data: MarkerData): boolean {
  const { anchor } = data;
  if (typeof anchor !== 'string' || !anchor) return false;
  const markers = markerRanges(text);
  let clean = '';
  let last = 0;
  for (const m of markers) {
    clean += text.slice(last, m.from);
    last = m.to;
  }
  clean += text.slice(last);
  const at = rawToCleanOffset(span.from, markers);
  return clean.startsWith(anchor, at) || !!findRenderedAnchor(clean, anchor, at)?.atMarker;
}

/** The comment as it is now, on the words the undone step puts back. Where
 *  those are not the words there (an agent has rewritten them, and put the
 *  comment on its own), it stays on the ones it was moved to. */
function onItsWords(now: MarkerData, restored: Marker, text: string): MarkerData {
  const words = (d: MarkerData) => (typeof d.anchor === 'string' ? d.anchor.length : 0);
  if (
    now.anchor !== restored.data.anchor &&
    standsAtItsWords(text, restored.span, now) &&
    (words(now) > words(restored.data) || !standsAtItsWords(text, restored.span, restored.data))
  ) {
    return now;
  }
  const next = { ...now };
  for (const key of PLACE) {
    if (restored.data[key] !== undefined) next[key] = restored.data[key];
    else delete next[key];
  }
  return next;
}

const sameData = (a: MarkerData, b: MarkerData) => {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].every((k) => JSON.stringify(a[k]) === JSON.stringify(b[k]));
};

const replyIds = ({ replies }: MarkerData): unknown[] =>
  Array.isArray(replies) ? replies.map((r: { id?: unknown } | null) => r?.id) : [];

/**
 * Undo and redo put a comment's marker back as it was when the edit was made,
 * and run with every filter off. A marker that changed on its own since (an
 * agent's reply, a resolve, a deleted comment) must not go back with them:
 * the reply would be lost, or, being text the history never knew, be left
 * standing in the prose as bare JSON (#394).
 *
 * So after an undo or redo each such comment has exactly the marker it had
 * before it, moved to where the step puts it and on the words the step gives
 * back. A comment that is gone does not return, and none goes. Null when the
 * step already left it that way.
 */
export function markerRepairAfter(tr: Transaction): Transaction | null {
  if (!tr.docChanged || !(tr.isUserEvent('undo') || tr.isUserEvent('redo'))) return null;
  const synced = tr.startState.field(syncedMarkers, false);
  if (!synced?.size) return null;
  const inserted: Span[] = [];
  tr.changes.iterChanges((_fromA, _toA, from, to) => inserted.push({ from, to }));

  // First what is left of the markers the step took apart, wherever it is, so
  // no stray piece of one can hide the markers that are whole. `broken` holds
  // them in order: a file can have two markers of one comment.
  const live = new Map<string, MarkerData[]>();
  const broken = new Map<string, { data: MarkerData; at: number }[]>();
  const pieces: Span[] = [];
  for (const m of markersOf(tr.startState.doc.toString())) {
    if (!synced.has(m.id)) continue;
    live.set(m.id, [...(live.get(m.id) ?? []), m.data]);
    const remains = remainsOf(tr.changes, m.span);
    if (isWhole(remains, m.span)) continue;
    pieces.push(...remains);
    const at = tr.changes.mapPos(m.span.from, -1);
    broken.set(m.id, [...(broken.get(m.id) ?? []), { data: m.data, at }]);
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
  for (const m of markersOf(text)) {
    if (!synced.has(m.id) || !isRestored(m.span)) continue;
    const own = broken.get(m.id)?.shift();
    if (!own) {
      // An old state of a comment that stands elsewhere, or is gone. A second
      // marker of it that holds a reply the first does not is no old state.
      const others = live.get(m.id);
      const known = new Set(others?.flatMap(replyIds));
      if (!others || replyIds(m.data).every((id) => known.has(id))) fixes.push(m.span);
      continue;
    }
    const next = onItsWords(own.data, m, text);
    if (sameData(next, m.data)) continue;
    // Only what differs: the history keeps hold of the rest, so the step the
    // other way finds this marker, and the words it was on, to swap back.
    const { from, to } = m.span;
    for (const r of minimalReplaces(text.slice(from, to), markerText(next)) ?? []) {
      fixes.push({ from: from + r.from, to: from + r.to, insert: r.insert });
    }
  }
  for (const m of [...broken.values()].flat()) {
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
 *  update, so the step's own text is never shown or saved. The editor needs
 *  `syncedMarkers` among its extensions. */
export function keepMarkersOnUndo(trs: readonly Transaction[], view: EditorView): void {
  const last = trs[trs.length - 1];
  const repair = last && markerRepairAfter(last);
  view.update(repair ? [...trs, repair] : trs);
}
