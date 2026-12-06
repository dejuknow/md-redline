import { Annotation, EditorState, Facet, StateField, type Extension } from '@codemirror/state';
import { Decoration, type DecorationSet, EditorView } from '@codemirror/view';
import { createCommentMarkerRegex, parseComments } from '../lib/comment-parser';
import { externalSync } from './sync';

export const activeCommentFacet = Facet.define<string | null, string | null>({
  combine: (v) => v[0] ?? null,
});
export const sentCommentsFacet = Facet.define<ReadonlySet<string>, ReadonlySet<string>>({
  combine: (v) => v[0] ?? new Set(),
});

export interface Span {
  from: number;
  to: number;
}

/** Every `<!-- @comment{...} -->` span in `text`, in document order. */
export function markerRanges(text: string): Span[] {
  const re = createCommentMarkerRegex();
  const out: Span[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) out.push({ from: m.index, to: m.index + m[0].length });
  return out;
}

/**
 * `cleanOffset` is the marker's position, a hint rather than the anchor's
 * start: a marker on its own line precedes the bullet of the line it
 * annotates. Pick the occurrence of the anchor text nearest the hint, the
 * one after it on a tie.
 */
function locateAnchor(clean: string, anchor: string, hint: number): number | null {
  if (!anchor) return null;
  const after = clean.indexOf(anchor, hint);
  const before = clean.lastIndexOf(anchor, hint);
  if (after === -1 && before === -1) return null;
  if (after === -1) return before;
  if (before === -1) return after;
  return after - hint <= hint - before ? after : before;
}

/** Raw-document span of each comment's anchor text, keyed by comment id. */
export function commentAnchorRanges(text: string): Map<string, Span> {
  const { comments, cleanMarkdown, cleanToRawOffset } = parseComments(text);
  const out = new Map<string, Span>();
  for (const c of comments) {
    const at = locateAnchor(cleanMarkdown, c.anchor, c.cleanOffset ?? 0);
    if (at == null) continue;
    const from = cleanToRawOffset(at);
    const to = cleanToRawOffset(at + c.anchor.length);
    if (to > from) out.set(c.id, { from, to });
  }
  return out;
}

/** Clean-markdown offset for a raw position: the raw offset minus every
 *  marker byte before it (a position inside a marker maps to its start). */
export function rawToCleanOffset(raw: number, markers: Span[]): number {
  let out = raw;
  for (const m of markers) {
    if (m.to <= raw) out -= m.to - m.from;
    else if (m.from < raw) out -= raw - m.from;
    else break;
  }
  return out;
}

export function anchorRange(text: string, id: string): Span | null {
  return commentAnchorRanges(text).get(id) ?? null;
}

interface Layer {
  markers: Span[];
  anchors: Map<string, Span>;
  markerDecos: DecorationSet;
  anchorDecos: DecorationSet;
}

function buildAnchorDecos(
  anchors: Map<string, Span>,
  activeId: string | null,
  sent: ReadonlySet<string>,
): DecorationSet {
  const ranges = [];
  for (const [id, { from, to }] of anchors) {
    const cls = ['comment-highlight', 'cm-comment-anchor'];
    if (id === activeId) cls.push('comment-highlight-active');
    if (sent.has(id)) cls.push('comment-highlight-sent');
    ranges.push(
      Decoration.mark({
        tagName: 'mark',
        class: cls.join(' '),
        attributes: { 'data-comment-ids': id },
      }).range(from, to),
    );
  }
  return Decoration.set(ranges, true);
}

function build(state: EditorState, prev?: Layer, docChanged = true): Layer {
  let markers: Span[];
  let anchors: Map<string, Span>;
  let markerDecos: DecorationSet;
  // A facet-only rebuild (active/sent id changed) only needs anchorDecos
  // below, so the whole-document toString() and its two scans are skipped.
  if (docChanged || !prev) {
    const text = state.doc.toString();
    markers = markerRanges(text);
    anchors = commentAnchorRanges(text);
    // A marker that owns its whole line (the parser's placement for a bullet
    // or a fence) would otherwise draw as an empty line the rendered view
    // never shows; the line class lets the stylesheet collapse it.
    const decos = markers.map((m) => Decoration.replace({}).range(m.from, m.to));
    for (const m of markers) {
      const line = state.doc.lineAt(m.from);
      if (line.from === m.from && line.to === m.to) {
        decos.push(Decoration.line({ class: 'cm-md-marker-line' }).range(line.from));
      }
    }
    markerDecos = Decoration.set(decos, true);
  } else {
    markers = prev.markers;
    anchors = prev.anchors;
    markerDecos = prev.markerDecos;
  }
  return {
    markers,
    anchors,
    markerDecos,
    anchorDecos: buildAnchorDecos(
      anchors,
      state.facet(activeCommentFacet),
      state.facet(sentCommentsFacet),
    ),
  };
}

const layerField = StateField.define<Layer>({
  create: (s) => build(s),
  update(value, tr) {
    const facetsChanged =
      tr.startState.facet(activeCommentFacet) !== tr.state.facet(activeCommentFacet) ||
      tr.startState.facet(sentCommentsFacet) !== tr.state.facet(sentCommentsFacet);
    if (!tr.docChanged && !facetsChanged) return value;
    return build(tr.state, value, tr.docChanged);
  },
  provide: (f) => [
    EditorView.decorations.from(f, (l) => l.markerDecos),
    EditorView.decorations.from(f, (l) => l.anchorDecos),
    EditorView.atomicRanges.of((view) => view.state.field(f).markerDecos),
  ],
});

/** Index of the first of `markers` (ascending) whose end lies past `pos`;
 *  every marker before it ends at or before `pos` and so cannot intersect a
 *  change starting there. */
function firstMarkerAfter(markers: Span[], pos: number): number {
  let lo = 0;
  let hi = markers.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (markers[mid].to > pos) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/**
 * Markers are atomic ranges, and CodeMirror deletes an atomic range whole
 * when the cursor steps into it, so a single Backspace next to a marker
 * would silently drop a comment. This filter refuses any change that
 * touches a marker unless it covers the marker fully and extends past it on
 * at least one side: deleting the paragraph takes the comment with it,
 * nudging its edge does nothing, and a change that overlaps only part of a
 * marker is rejected too, so it cannot truncate one into unparseable text.
 * Host-originated syncs bypass it. Markers are sorted ascending, so each
 * changed range walks only the markers it could touch instead of scanning
 * all of them.
 */
const markerFilter = EditorState.changeFilter.of((tr) => {
  if (tr.annotation(externalSync) || tr.annotation(anchorRewrite)) return true;
  const markers = tr.startState.field(layerField).markers;
  if (markers.length === 0) return true;
  let ok = true;
  tr.changes.iterChangedRanges((fromA, toA) => {
    if (!ok) return;
    let i = firstMarkerAfter(markers, fromA);
    while (ok && i < markers.length && markers[i].from < toA) {
      const m = markers[i];
      const coversFully = fromA <= m.from && toA >= m.to;
      const extendsPast = coversFully && (fromA < m.from || toA > m.to);
      if (!extendsPast) ok = false;
      i++;
    }
  });
  return ok;
});

/** Marks the marker rewrite anchorSync appends to a user edit. It bypasses
 *  the marker filter (it edits inside a marker on purpose) but is a normal
 *  change otherwise: saved, and undone together with the edit it followed. */
export const anchorRewrite = Annotation.define<boolean>();

const MARKER_HEAD = '<!-- @comment';
const MARKER_TAIL = ' -->';
const CONTEXT_CHARS = 40;

/** The marker's JSON object, or null when it does not parse. */
function markerData(text: string, m: Span): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(
      text.slice(m.from + MARKER_HEAD.length, m.to - MARKER_TAIL.length),
    );
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Same escaping serializeComment applies, so the marker can never close
 *  itself. A pipe is escaped too: the context read from a table row holds
 *  the row's pipes, and a bare one in a marker would split the cell. */
export function markerText(data: Record<string, unknown>): string {
  const json = JSON.stringify(data)
    .replace(/-->/g, '--\\u003e')
    .replace(/--!>/g, '--!\\u003e')
    .replace(/\|/g, '\\u007c');
  return `${MARKER_HEAD}${json}${MARKER_TAIL}`;
}

/**
 * A comment follows the text it is on. When a user edit lands inside an
 * anchored range, the anchor's new visible text (and the forty characters of
 * context on each side, as at creation) are written back into the comment's
 * marker in the same transaction, so the parser finds the anchor exactly and
 * the highlight stays put instead of the comment detaching or recovering.
 * Insertions exactly at either edge stay outside the anchor: continuing a
 * sentence after a commented phrase does not grow the comment. An anchor
 * deleted entirely is left alone for the parser's recovery to handle.
 */
const anchorSync = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged || tr.annotation(externalSync) || tr.annotation(anchorRewrite)) return tr;
  const layer = tr.startState.field(layerField, false);
  if (!layer || layer.anchors.size === 0) return tr;
  const touched: Array<[string, Span]> = [];
  for (const [id, span] of layer.anchors) {
    let hit = false;
    tr.changes.iterChangedRanges((fromA, toA) => {
      if (fromA <= span.to && toA >= span.from) hit = true;
    });
    if (hit) touched.push([id, span]);
  }
  if (touched.length === 0) return tr;
  const newText = tr.newDoc.toString();
  const markers = markerRanges(newText);
  // Anchor and contexts are read from the clean document, the text the
  // parser matches against, so a slice never starts or ends inside a marker.
  const cleanDoc = newText.replace(createCommentMarkerRegex(), '');
  const changes: { from: number; to: number; insert: string }[] = [];
  for (const [id, span] of touched) {
    const from = tr.changes.mapPos(span.from, 1);
    const to = tr.changes.mapPos(span.to, -1);
    if (to <= from) continue;
    const marker = markers.find((m) => markerData(newText, m)?.id === id);
    if (!marker) continue;
    const data = markerData(newText, marker);
    if (!data) continue;
    const cleanFrom = rawToCleanOffset(from, markers);
    const cleanTo = rawToCleanOffset(to, markers);
    const anchor = cleanDoc.slice(cleanFrom, cleanTo);
    if (anchor === data.anchor) continue;
    const next: Record<string, unknown> = { ...data, anchor };
    if (typeof data.contextBefore === 'string') {
      next.contextBefore = cleanDoc.slice(Math.max(0, cleanFrom - CONTEXT_CHARS), cleanFrom);
    }
    if (typeof data.contextAfter === 'string') {
      next.contextAfter = cleanDoc.slice(cleanTo, cleanTo + CONTEXT_CHARS);
    }
    changes.push({ from: marker.from, to: marker.to, insert: markerText(next) });
  }
  if (changes.length === 0) return tr;
  return [tr, { changes, sequential: true, annotations: anchorRewrite.of(true) }];
});

/**
 * The comment anchors overlapping `from`..`to`, with the classes the editor
 * paints them with: for a block it draws itself (a table's grid), which
 * the decorations cannot reach.
 */
export function commentAnchorsIn(
  state: EditorState,
  from: number,
  to: number,
): Array<{ id: string; from: number; to: number; className: string }> {
  const layer = state.field(layerField, false);
  if (!layer) return [];
  const active = state.facet(activeCommentFacet);
  const sent = state.facet(sentCommentsFacet);
  const out = [];
  for (const [id, span] of layer.anchors) {
    if (span.to <= from || span.from >= to) continue;
    const cls = ['comment-highlight', 'cm-comment-anchor'];
    if (id === active) cls.push('comment-highlight-active');
    if (sent.has(id)) cls.push('comment-highlight-sent');
    out.push({ id, from: span.from, to: span.to, className: cls.join(' ') });
  }
  return out;
}

export function commentLayer(): Extension {
  return [layerField, markerFilter, anchorSync];
}
