import { ChangeSet, StateField, Transaction } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { detectMissingAnchors, findRenderedAnchor } from '../lib/comment-parser';
import type { MdComment } from '../types';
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
  written: ReadonlyMap<string, string | null>;
  /** Those that have two markers, or had when an undo can bring the second back. */
  twice: ReadonlySet<string>;
}

const byId = (markers: Marker[]) => {
  const out = new Map<string, Marker[]>();
  for (const m of markers) out.set(m.id, [...(out.get(m.id) ?? []), m]);
  return out;
};

export const outsideHistory = StateField.define<OutsideHistory>({
  create(state) {
    const all = [...byId(markersOf(state.doc.toString()))];
    return {
      written: new Map(),
      twice: new Set(all.flatMap(([id, own]) => (own.length > 1 ? [id] : []))),
    };
  },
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
    const written = new Map(value.written);
    const twice = new Set(value.twice);
    const [had, has] = [byId(old), byId(now)];
    for (const { id } of touched) {
      const [before, after] = [had.get(id) ?? [], has.get(id) ?? []];
      const anchor = after.at(-1)?.data.anchor;
      const given =
        before.length > 0 &&
        typeof anchor === 'string' &&
        anchor !== before[before.length - 1].data.anchor;
      written.set(id, given ? anchor : (written.get(id) ?? null));
      if (after.length > 1) twice.add(id);
      else if (after.length < before.length) twice.delete(id);
    }
    return { written, twice };
  },
  // Handed over with the history when the view switches (handoff.ts).
  toJSON: ({ written, twice }) => ({ written: [...written], twice: [...twice] }),
  fromJSON: (json?: { written: [string, string | null][]; twice: string[] }) => ({
    written: new Map(json?.written),
    twice: new Set(json?.twice),
  }),
});

/** A text with its markers, and as the page reads it, without them. */
interface Page {
  clean: string;
  markers: Span[];
}
function pageOf(text: string): Page {
  const markers = markerRanges(text);
  let clean = '';
  let last = 0;
  for (const m of markers) {
    clean += text.slice(last, m.from);
    last = m.to;
  }
  return { clean: clean + text.slice(last), markers };
}

/** The words after the marker at `span` are the ones `data` says its comment is on. */
function standsAtItsWords({ clean, markers }: Page, span: Span, { anchor }: MarkerData): boolean {
  if (typeof anchor !== 'string' || !anchor) return false;
  const at = rawToCleanOffset(span.from, markers);
  return clean.startsWith(anchor, at) || !!findRenderedAnchor(clean, anchor, at)?.atMarker;
}

/** The page has the words `data` says its comment is on, whether or not its
 *  marker can stand right before them (it cannot in code or frontmatter). */
const hasItsWords = ({ clean }: Page, data: MarkerData): boolean =>
  typeof data.anchor === 'string' &&
  /\S/.test(data.anchor) &&
  (clean.includes(data.anchor) ||
    detectMissingAnchors(clean, [data as unknown as MdComment], { includeResolved: true }).size ===
      0);

/**
 * The comment as it is now, on the words the undone step puts back. It stays on
 * the ones it is on where an agent put it there (`moved`) and the page has them,
 * and where they are what stands there: an agent has rewritten the words since.
 */
function onItsWords(now: MarkerData, restored: Marker, page: () => Page, moved: boolean) {
  if (now.anchor !== restored.data.anchor) {
    const stays = moved
      ? hasItsWords(page(), now)
      : standsAtItsWords(page(), restored.span, now) &&
        !standsAtItsWords(page(), restored.span, restored.data);
    if (stays) return now;
  }
  const next = { ...now };
  for (const key of PLACE) {
    if (restored.data[key] !== undefined) next[key] = restored.data[key];
    else delete next[key];
  }
  return next;
}

const sameData = (a: MarkerData, b: MarkerData, but: readonly string[] = []) => {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].every((k) => but.includes(k) || JSON.stringify(a[k]) === JSON.stringify(b[k]));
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
  if (!outside?.written.size) return null;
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
    if (!written.has(m.id)) continue;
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
  const back = byId(
    markersOf(text).filter(
      ({ id, span }) =>
        written.has(id) && restored.some((r) => span.from >= r.from && span.to <= r.to),
    ),
  );
  /** The comment as it was before the step, for each marker put back: of two of
   *  one comment, first the one that reads the same, then in order. */
  const owns = new Map<Marker, MarkerData>();
  for (const [id, markers] of back) {
    const own = broken.get(id) ?? [];
    const pair = (m: Marker, i: number) => {
      const [o] = i < 0 ? [] : own.splice(i, 1);
      if (o) owns.set(m, o.data);
    };
    for (const m of markers) {
      const same = own.findIndex((o) => sameData(o.data, m.data, PLACE));
      pair(m, same);
    }
    for (const m of markers) if (!owns.has(m)) pair(m, 0);
  }

  let page: Page | undefined;
  const fixes: { from: number; to?: number; insert?: string }[] = [];
  for (const m of [...back.values()].flat()) {
    const own = owns.get(m);
    if (!own) {
      // An old state of a comment that stands elsewhere, or is gone. It goes with
      // the line it is alone on.
      if (live.has(m.id) && twice.has(m.id)) continue;
      const { from, to } = m.span;
      const alone = (from === 0 || text[from - 1] === '\n') && text[to] === '\n';
      fixes.push({ from, to: alone ? to + 1 : to });
      continue;
    }
    const moved = written.get(m.id) === own.anchor;
    const next = onItsWords(own, m, () => (page ??= pageOf(text)), moved);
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
