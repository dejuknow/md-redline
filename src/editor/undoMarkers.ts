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

/** The stretches `changes` left alone: where in the old text, and by how much
 *  each has moved. In order, as the spans asked about are. */
type Kept = (Span & { by: number })[];
function keptBy(changes: ChangeSet): Kept {
  const out: Kept = [];
  changes.iterGaps((posA, posB, length) =>
    out.push({ from: posA, to: posA + length, by: posB - posA }),
  );
  return out;
}

/** What is left standing of `span`, as ranges of the new text. */
function remainsOf(kept: Kept, span: Span): Span[] {
  let lo = 0;
  for (let hi = kept.length; lo < hi; ) {
    const mid = (lo + hi) >> 1;
    if (kept[mid].to > span.from) hi = mid;
    else lo = mid + 1;
  }
  const out: Span[] = [];
  for (let i = lo; i < kept.length && kept[i].from < span.to; i++) {
    const { from, to, by } = kept[i];
    out.push({ from: Math.max(from, span.from) + by, to: Math.min(to, span.to) + by });
  }
  return out;
}

const isWhole = (remains: Span[], span: Span) =>
  remains.length === 1 && remains[0].to - remains[0].from === span.to - span.from;

/** What the undo history does not know about the file's comments, by id. */
interface OutsideHistory {
  /**
   * Those whose marker something else has written: an agent's edit, a reply or
   * a resolve from a card, a marker the editor moved. With the anchor it last
   * gave the comment, or null while it has given none. For every other comment
   * an undo gives back exactly what was there, one typed by hand included, and
   * is left alone.
   */
  written: Readonly<Record<string, string | null>>;
  /** Those that had two markers at some time, so a second one is no old state. */
  twice: readonly string[];
}

function seen(markers: Marker[], before: readonly string[] = []): readonly string[] {
  const ids = new Set<string>();
  const again = markers.filter((m) => ids.size === ids.add(m.id).size && !before.includes(m.id));
  return again.length > 0 ? [...before, ...new Set(again.map((m) => m.id))] : before;
}

export const outsideHistory = StateField.define<OutsideHistory>({
  create: (state) => ({ written: {}, twice: seen(markersOf(state.doc.toString())) }),
  update(value, tr) {
    if (!tr.docChanged || tr.annotation(Transaction.addToHistory) !== false) return value;
    const [old, now] = [tr.startState, tr.state].map((s) => markersOf(s.doc.toString()));
    const kept = keptBy(tr.changes);
    const keptNow = kept.map(({ from, to, by }) => ({ from: from + by, to: to + by, by: 0 }));
    const touched = [
      ...old.filter((m) => !isWhole(remainsOf(kept, m.span), m.span)),
      ...now.filter((m) => !isWhole(remainsOf(keptNow, m.span), m.span)),
    ];
    if (touched.length === 0) return value;
    const written = { ...value.written };
    const anchors = new Map(old.map((m) => [m.id, m.data.anchor]));
    const anchorsNow = new Map(now.map((m) => [m.id, m.data.anchor]));
    for (const { id } of touched) {
      const anchor = anchorsNow.get(id);
      const given = anchors.has(id) && typeof anchor === 'string' && anchor !== anchors.get(id);
      written[id] = given ? anchor : (written[id] ?? null);
    }
    return { written, twice: seen(now, value.twice) };
  },
  // Handed over with the history when the view switches (handoff.ts).
  toJSON: (value) => value,
  fromJSON: (value?: OutsideHistory) => value ?? { written: {}, twice: [] },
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

/**
 * The comment as it is now, on the words the undone step puts back. It stays on
 * the ones it is on where those are what stands there: an agent has rewritten
 * the words since, or put the comment (`moved`) on others of them.
 */
function onItsWords(now: MarkerData, restored: Marker, text: string, moved: boolean): MarkerData {
  if (
    now.anchor !== restored.data.anchor &&
    standsAtItsWords(text, restored.span, now) &&
    (moved || !standsAtItsWords(text, restored.span, restored.data))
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
  const outside = tr.startState.field(outsideHistory, false);
  if (!outside || Object.keys(outside.written).length === 0) return null;
  const { written, twice } = outside;
  const inserted: Span[] = [];
  tr.changes.iterChanges((_fromA, _toA, from, to) => inserted.push({ from, to }));

  // First what is left of the markers the step took apart, wherever it is, so
  // no stray piece of one can hide the markers that are whole. `broken` holds
  // them in order: a file can have two markers of one comment.
  const live = new Set<string>();
  const broken = new Map<string, { data: MarkerData; at: number }[]>();
  const pieces: Span[] = [];
  const kept = keptBy(tr.changes);
  for (const m of markersOf(tr.startState.doc.toString())) {
    if (!Object.hasOwn(written, m.id)) continue;
    live.add(m.id);
    const remains = remainsOf(kept, m.span);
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
    if (!Object.hasOwn(written, m.id) || !isRestored(m.span)) continue;
    const own = broken.get(m.id)?.shift();
    if (!own) {
      // An old state of a comment that stands elsewhere, or is gone. It goes with
      // the line it is alone on.
      if (live.has(m.id) && twice.includes(m.id)) continue;
      const { from, to } = m.span;
      const alone = (from === 0 || text[from - 1] === '\n') && text[to] === '\n';
      fixes.push({ from, to: alone ? to + 1 : to });
      continue;
    }
    const next = onItsWords(own.data, m, text, written[m.id] === own.data.anchor);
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
 *  `outsideHistory` among its extensions. */
export function keepMarkersOnUndo(trs: readonly Transaction[], view: EditorView): void {
  const last = trs[trs.length - 1];
  const repair = last && markerRepairAfter(last);
  view.update(repair ? [...trs, repair] : trs);
}
