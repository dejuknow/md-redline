import { EditorState, Facet, StateField, type Extension } from '@codemirror/state';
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

/**
 * Markers are atomic ranges, and CodeMirror deletes an atomic range whole
 * when the cursor steps into it, so a single Backspace next to a marker
 * would silently drop a comment. This filter refuses any change that
 * touches a marker unless the deleted span strictly extends past the marker
 * on at least one side: deleting the paragraph takes the comment with it,
 * nudging its edge does nothing. Host-originated syncs bypass it.
 */
const markerFilter = EditorState.changeFilter.of((tr) => {
  if (tr.annotation(externalSync)) return true;
  const markers = tr.startState.field(layerField).markers;
  if (markers.length === 0) return true;
  let ok = true;
  tr.changes.iterChangedRanges((fromA, toA) => {
    if (!ok) return;
    for (const m of markers) {
      const intersects = fromA < m.to && toA > m.from;
      const insertionInside = fromA === toA && fromA > m.from && fromA < m.to;
      if (!intersects && !insertionInside) continue;
      const extendsPast = fromA < m.from || toA > m.to;
      if (!extendsPast) ok = false;
    }
  });
  return ok;
});

export function commentLayer(): Extension {
  return [layerField, markerFilter];
}
