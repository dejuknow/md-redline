import {
  Annotation,
  ChangeSet,
  EditorState,
  Facet,
  Prec,
  StateEffect,
  StateField,
  Text,
  Transaction,
  type ChangeSpec,
  type Extension,
} from '@codemirror/state';
import { Decoration, type DecorationSet, EditorView } from '@codemirror/view';
import { ensureSyntaxTree } from '@codemirror/language';
import type { SyntaxNode, Tree } from '@lezer/common';
import {
  createCommentMarkerRegex,
  escapeMarkerJson,
  findAnchorSpans,
  findRenderedAnchor,
  getCodeBlockRanges,
  getCommentMarkerRanges,
  getFrontmatterRange,
  parseComments,
  renderedText,
  type CodeBlockRange,
} from '../lib/comment-parser';
import { anchorWrapGaps } from './anchorWrapGaps';
import { COMMENT_OR_MARKER } from './hiddenComments';
import { nestedMarks } from './markNesting';
import { externalSync, markerRepair } from './sync';
import { displayAnchor, getEffectiveStatus, hasNoPlace } from '../types';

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

/**
 * Every `<!-- @comment{...} -->` span in `text` the comment parser reads, in
 * document order: none inside a code block, where it is literal text, and
 * no incomplete one inside a code span (getCommentMarkerRanges). Edit mode
 * hides, protects and anchors exactly these, so it draws the file as the
 * reading view does and a code example stays ordinary, editable text.
 */
export function markerRanges(text: string): Span[] {
  return getCommentMarkerRanges(text).map((r) => ({ from: r.start, to: r.end }));
}

/**
 * Every marker-shaped span in `text`, by pattern alone. For a fragment (a
 * table row or cell) that cannot see the code around it: a pipe inside one
 * never splits a cell, as the renderer keeps it whole.
 */
export function markerPatternRanges(text: string): Span[] {
  const re = createCommentMarkerRegex();
  const out: Span[] = [];
  for (let m = re.exec(text); m; m = re.exec(text))
    out.push({ from: m.index, to: m.index + m[0].length });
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

/** Raw-document span of each comment's anchor text, keyed by comment id.
 *  A comment whose words were rewritten is drawn on the text recovery found
 *  in their place, as the reading view draws it. */
export function commentAnchorRanges(text: string): Map<string, Span> {
  return locateAnchors(text).anchors;
}

/**
 * Whether `pos` is before a list or a quote, not in it. The parser puts the
 * marker of a comment on code inside one there (`insertComment`), so the words
 * the list or quote opens with are not what such a marker stands at.
 */
const beforeContainer = (text: string, pos: number): boolean =>
  !/\S/.test(text.slice(text.lastIndexOf('\n', pos - 1) + 1, pos)) &&
  /^[ \t]*(?:>|(?:[-*+]|\d{1,9}[.)])[ \t])/.test(text.slice(pos, pos + 40));

function locateAnchors(text: string): {
  anchors: Map<string, Span>;
  frozen: Set<string>;
  rendered: Set<string>;
  resolved: Set<string>;
} {
  const { comments, cleanMarkdown, cleanToRawOffset } = parseComments(text);
  const out = new Map<string, Span>();
  const frozen = new Set<string>();
  const rendered = new Set<string>();
  const resolved = new Set<string>();
  for (const c of comments) {
    if (c.recoveredAnchor) frozen.add(c.id);
    if (getEffectiveStatus(c) === 'resolved') resolved.add(c.id);
    if (hasNoPlace(c)) continue;
    const anchor = displayAnchor(c);
    const hint = c.wordsAt ?? c.cleanOffset ?? 0;
    let span: { start: number; end: number } | null = null;
    const at = locateAnchor(cleanMarkdown, anchor, hint);
    if (at != null) span = { start: at, end: at + anchor.length };
    else {
      // An anchor across list items or quote lines is stored as the reader
      // saw it, without the syntax between its lines; find it line by line.
      // Its text is not the source's, so anchorSync must not rewrite it.
      const spans = findAnchorSpans(cleanMarkdown, anchor);
      if (spans.length > 0) {
        span = spans.reduce((a, b) =>
          Math.abs(b.start - hint) < Math.abs(a.start - hint) ? b : a,
        );
        frozen.add(c.id);
      }
    }
    // The anchor is the page's text, which the source can write another way.
    // Where the source has the anchor's own words too, those are the comment's
    // unless its marker stands at the others; so are ones over several lines.
    if (at !== hint) {
      const shown = findRenderedAnchor(cleanMarkdown, anchor, hint);
      // Where the marker itself says, not where the parser took its words to be.
      const marker = c.cleanOffset ?? 0;
      const near = marker === hint ? shown : findRenderedAnchor(cleanMarkdown, anchor, marker);
      const told = near && near.start === shown?.start ? near : null;
      const lines = /[\n\t]/.test(anchor);
      const atMarker = !!told?.atMarker && !beforeContainer(cleanMarkdown, marker);
      const known = c.wordsAt !== undefined && !!shown?.atMarker;
      if (shown && (known || atMarker || (!span && !lines))) {
        span = shown;
        // An edit writes back what the page reads there, so only where that is
        // the anchor, and the place is not in doubt.
        const same = () =>
          renderedText(cleanMarkdown, shown.start, shown.end).trim() ===
          anchor.replace(/\s+/g, ' ').trim();
        if (!lines && (atMarker || told?.only) && same()) rendered.add(c.id);
        else frozen.add(c.id);
      }
    }
    if (!span) continue;
    if (span.end <= span.start) continue;
    // Up to its last letter: a marker right behind it is not part of it (#396).
    const from = cleanToRawOffset(span.start);
    out.set(c.id, { from, to: cleanToRawOffset(span.end - 1) + 1 });
  }
  return { anchors: out, frozen, rendered, resolved };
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
  /** Comments whose stored anchor is not their source text: drawn on the
   *  text recovery found for them (the stored anchor stays the original
   *  until the reader keeps the new text), or across lines with list or
   *  quote syntax between them. anchorSync leaves their markers alone. */
  frozen: Set<string>;
  /** Comments on text the source writes another way than the page shows it
   *  (over bold text, a link, a line's wrap): their anchor is the page's. */
  rendered: Set<string>;
  /** Resolved comments: drawn as the rendered view's faint trace, and not
   *  at all where an open comment marks the same words. */
  resolved: Set<string>;
  markerDecos: DecorationSet;
  anchorDecos: DecorationSet;
}

/**
 * The classes an anchor is painted with, as the rendered view paints it: a
 * live comment's highlight, or a resolved one's trace. Null for a resolved
 * comment on the same words as an open one, which owns the mark there.
 */
function anchorClass(
  id: string,
  span: Span,
  layer: Pick<Layer, 'anchors' | 'resolved'>,
  activeId: string | null,
  sent: ReadonlySet<string>,
): string | null {
  if (layer.resolved.has(id)) {
    for (const [other, s] of layer.anchors) {
      if (!layer.resolved.has(other) && s.from === span.from && s.to === span.to) return null;
    }
    return id === activeId
      ? 'comment-highlight-resolved comment-highlight-resolved-active'
      : 'comment-highlight-resolved';
  }
  const cls = ['comment-highlight', 'cm-comment-anchor'];
  if (id === activeId) cls.push('comment-highlight-active');
  if (sent.has(id)) cls.push('comment-highlight-sent');
  return cls.join(' ');
}

/** What opens a line before its text, drawn in the margin or not at all: a
 *  list's marker, a task box, a quote's `>`, a heading's hashes. */
const LINE_OPENING = /^(?:[ \t]*(?:>|(?:[-*+]|\d{1,9}[.)]|#{1,6}|\[[ xX]\])(?=[ \t])))*[ \t]*/;

/** Where the page shows the source as it is: code blocks and HTML comments. */
function literalRanges(text: string): CodeBlockRange[] {
  const code = getCodeBlockRanges(text);
  const comments = [...text.matchAll(COMMENT_OR_MARKER)]
    .filter((m) => !m[1] && !code.some((c) => m.index >= c.start && m.index < c.end))
    .map((m) => ({ start: m.index, end: m.index + m[0].length }));
  return [...code, ...comments];
}

/** The parts of an anchor to paint: all of it but what opens a later line of
 *  it, which the page's highlight is not on. In code and in an HTML comment
 *  (`literal`) that is text. A line that
 *  only goes on with the text above (a quote's `>`, an indent) is one with it,
 *  as the two may be drawn on one line, the space between them included. */
function anchorParts(doc: Text, { from, to }: Span, literal: readonly CodeBlockRange[]): Span[] {
  const out: Span[] = [];
  const last = doc.lineAt(to).number;
  let at = from;
  for (let n = doc.lineAt(from).number + 1; n <= last; n++) {
    const line = doc.line(n);
    const opening = LINE_OPENING.exec(line.text)![0];
    if (!/[^\s>]/.test(opening)) continue;
    if (literal.some((c) => line.from >= c.start && line.from < c.end)) continue;
    if (line.from - 1 > at) out.push({ from: at, to: line.from - 1 });
    at = line.from + opening.length;
  }
  if (to > at) out.push({ from: at, to });
  return out;
}

function buildAnchorDecos(
  doc: Text,
  layer: Pick<Layer, 'anchors' | 'resolved'>,
  activeId: string | null,
  sent: ReadonlySet<string>,
): DecorationSet {
  const ranges = [];
  let literal: readonly CodeBlockRange[] | null = null;
  for (const [id, { from, to }] of layer.anchors) {
    const cls = anchorClass(id, { from, to }, layer, activeId, sent);
    if (!cls) continue;
    const mark = Decoration.mark({
      tagName: 'mark',
      class: cls,
      attributes: { 'data-comment-ids': id },
      // Around what is drawn in place of text at its ends (an `&amp;`) too.
      inclusive: true,
    });
    if (doc.lineAt(from).to >= to) ranges.push(mark.range(from, to));
    else {
      literal ??= literalRanges(doc.toString());
      for (const part of anchorParts(doc, { from, to }, literal))
        ranges.push(mark.range(part.from, part.to));
    }
  }
  return Decoration.set(ranges, true);
}

function build(state: EditorState, prev?: Layer, docChanged = true): Layer {
  let markers: Span[];
  let anchors: Map<string, Span>;
  let frozen: Set<string>;
  let rendered: Set<string>;
  let resolved: Set<string>;
  let markerDecos: DecorationSet;
  // A facet-only rebuild (active/sent id changed) only needs anchorDecos
  // below, so the whole-document toString() and its two scans are skipped.
  if (docChanged || !prev) {
    const text = state.doc.toString();
    markers = markerRanges(text);
    ({ anchors, frozen, rendered, resolved } = locateAnchors(text));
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
    frozen = prev.frozen;
    rendered = prev.rendered;
    resolved = prev.resolved;
    markerDecos = prev.markerDecos;
  }
  return {
    markers,
    anchors,
    frozen,
    rendered,
    resolved,
    markerDecos,
    anchorDecos: buildAnchorDecos(
      state.doc,
      { anchors, resolved },
      state.facet(activeCommentFacet),
      state.facet(sentCommentsFacet),
    ),
  };
}

/** The comment markers (as the parser reads them) that reach into
 *  `from`..`to`, or null when the comment layer is not installed. */
export function markersIn(state: EditorState, from: number, to: number): Span[] | null {
  const layer = state.field(layerField, false);
  if (!layer) return null;
  return layer.markers.filter((m) => m.to > from && m.from < to);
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
});

/** The decorations that hide markers and mark anchors (rich editor only). */
const layerDecorations = (): Extension => [
  // Above the marks of the text's formatting, so that one inside inline code
  // is within its chip: a mark breaks at a hidden range of lower precedence.
  Prec.high(EditorView.decorations.from(layerField, (l) => l.markerDecos)),
  nestedMarks((state) => state.field(layerField).anchorDecos),
  EditorView.atomicRanges.of((view) => view.state.field(layerField).markerDecos),
  anchorWrapGaps((view) => view.state.field(layerField).anchorDecos),
];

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

/** What a comment on `from`..`to` of the text without markers keeps of what is around it. */
export const contextAround = (clean: string, from: number, to: number) => ({
  contextBefore: clean.slice(Math.max(0, from - CONTEXT_CHARS), from),
  contextAfter: clean.slice(to, to + CONTEXT_CHARS),
});

/** The marker's JSON object, or null when it does not parse. */
export function markerData(text: string, m: Span): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(
      text.slice(m.from + MARKER_HEAD.length, m.to - MARKER_TAIL.length),
    );
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The escaping serializeComment applies, so the marker can never close
 *  itself or split the table row it sits in. */
export function markerText(data: Record<string, unknown>): string {
  return `${MARKER_HEAD}${escapeMarkerJson(JSON.stringify(data))}${MARKER_TAIL}`;
}

/** A comment whose words are being typed over: its marker from before the
 *  typing, and whether what was typed has all been taken back. */
interface TypedOver {
  was: Record<string, unknown>;
  empty: boolean;
}

/**
 * The comments whose text, or the last part of it, the reader is typing over,
 * and where that typing stands. The first key replaces it and leaves one letter;
 * the ones that go on from there belong to the comment as well (#542), until
 * the caret goes elsewhere or a new line starts.
 */
const typedOver = StateField.define<{ ids: ReadonlyMap<string, TypedOver>; at: number } | null>({
  create: () => null,
  update(value, tr) {
    const { main, ranges } = tr.newSelection;
    if (!tr.docChanged) return value && main.empty && main.head === value.at ? value : null;
    if (ranges.length > 1 || !main.empty || tr.isUserEvent('undo') || tr.isUserEvent('redo'))
      return null;
    const layer = tr.startState.field(layerField, false);
    if (!layer) return null;
    const ids = new Map<string, TypedOver>();
    const changes = editsOutsideMarkers(tr, layer);
    if (value && continuesTyping(tr)) {
      for (const [id, { was, empty }] of value.ids) {
        const span = layer.anchors.get(id);
        const gone = changes.some((c) => span && c.fromA <= span.from && c.toA >= span.to);
        ids.set(id, { was, empty: !changes.some((c) => c.toB > c.fromB) && (empty || gone) });
      }
      return { ids, at: main.head };
    }
    if (!tr.isUserEvent('input.type')) return null;
    for (const [id, span] of layer.anchors) {
      if (layer.frozen.has(id)) continue;
      const over = changes.some(({ fromA, toA, fromB, toB }) => {
        const all = fromA <= span.from && toA >= span.to;
        const last = fromA < span.to && toA === span.to;
        return (all || last) && toB > fromB;
      });
      if (!over) continue;
      const text = tr.startState.doc.toString();
      const was = layer.markers.map((m) => markerData(text, m)).find((data) => data?.id === id);
      if (was) ids.set(id, { was, empty: false });
    }
    return ids.size > 0 ? { ids, at: main.head } : null;
  },
});

/** A transaction's changes, without what anchorSync writes into a comment's
 *  marker along with them. */
function editsOutsideMarkers(tr: Transaction, layer: Layer) {
  const out: Array<{ fromA: number; toA: number; fromB: number; toB: number; lines: number }> = [];
  tr.changes.iterChanges((fromA, toA, fromB, toB, inserted) => {
    const inMarker = layer.markers.some((m) => m.from <= fromA && toA <= m.to);
    if (!inMarker || fromA === toA) out.push({ fromA, toA, fromB, toB, lines: inserted.lines });
  }, true);
  return out;
}

/** Whether a change goes on with that typing: more letters where it stands, or
 *  the last ones taken back. */
/**
 * Of `spans`, markers of the text before `tr`, the ones it left whole, with where they
 * are in the new text. The parser may read none there: the edit can have put them in a
 * code block (markersInCode.ts).
 */
export function markersKept(
  tr: Transaction,
  spans: readonly Span[],
  newText: string,
): Array<{ was: Span; at: Span }> {
  return spans.flatMap((was) => {
    const at = { from: tr.changes.mapPos(was.from, 1), to: tr.changes.mapPos(was.to, -1) };
    const isWhole =
      at.from < at.to &&
      newText.startsWith(MARKER_HEAD, at.from) &&
      newText.startsWith(MARKER_TAIL, at.to - MARKER_TAIL.length);
    return isWhole ? [{ was, at }] : [];
  });
}

function continuesTyping(tr: Transaction): boolean {
  const at = tr.startState.field(typedOver, false)?.at;
  if (at === undefined) return false;
  if (!tr.isUserEvent('input.type') && !tr.isUserEvent('delete.backward')) return false;
  return editsOutsideMarkers(tr, tr.startState.field(layerField)).every(
    (c) => c.toA === at && c.lines === 1,
  );
}

/**
 * A comment follows the text it is on. When a user edit lands inside an
 * anchored range, the anchor's new visible text (and the forty characters of
 * context on each side, as at creation) are written back into the comment's
 * marker in the same transaction, so the parser finds the anchor exactly and
 * the highlight stays put instead of the comment detaching or recovering.
 * Insertions exactly at either edge stay outside the anchor: continuing a
 * sentence after a commented phrase does not grow the comment. Typing over
 * the end of the phrase is the exception (`typedOver`). An anchor deleted entirely
 * is left alone for the parser's recovery to handle; one typed over and then
 * taken back has the words from before the typing again, which it had lost.
 */
const anchorSync = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged || tr.annotation(externalSync) || tr.annotation(anchorRewrite)) return tr;
  const layer = tr.startState.field(layerField, false);
  const over = continuesTyping(tr) ? tr.startState.field(typedOver, false) : null;
  if (!layer || (layer.anchors.size === 0 && !over)) return tr;
  const touched: Array<[string, Span]> = [];
  for (const [id, { empty }] of over?.ids ?? []) {
    if (empty) touched.push([id, { from: over!.at, to: over!.at }]);
  }
  for (const [id, span] of layer.anchors) {
    // An edit to recovered text leaves the stored anchor alone, so the card
    // still says what the comment was on and still offers to keep the new
    // text; one across list items keeps the text the reader selected.
    if (layer.frozen.has(id) || over?.ids.get(id)?.empty) continue;
    // Up to where the typing stands: a marker of another comment on part of the
    // words can be between its last letter and there.
    if (over?.ids.has(id)) {
      touched.push([id, { from: span.from, to: Math.max(span.to, over.at) }]);
      continue;
    }
    let hit = false;
    tr.changes.iterChangedRanges((fromA, toA) => {
      if (fromA <= span.to && toA >= span.from) hit = true;
    });
    if (hit) touched.push([id, span]);
  }
  if (touched.length === 0) return tr;
  const newText = tr.newDoc.toString();
  const live = markerRanges(newText);
  const seen = new Set(live.map((m) => m.from));
  // With the ones the edit puts in a code block, which are moved out of it next.
  const hidden = markersKept(tr, layer.markers, newText).flatMap(({ at }) =>
    seen.has(at.from) ? [] : [at],
  );
  const markers = [...live, ...hidden].sort((a, b) => a.from - b.from);
  // Anchor and contexts are read from the clean document, the text the
  // parser matches against, so a slice never starts or ends inside a marker.
  let cleanDoc = '';
  let last = 0;
  for (const m of markers) {
    cleanDoc += newText.slice(last, m.from);
    last = m.to;
  }
  cleanDoc += newText.slice(last);
  const changes: { from: number; to: number; insert: string }[] = [];
  for (const [id, span] of touched) {
    const typing = over?.ids.get(id);
    const from = tr.changes.mapPos(span.from, typing?.empty ? -1 : 1);
    const to = tr.changes.mapPos(span.to, typing ? 1 : -1);
    if (to <= from && (!typing || typing.empty)) continue;
    // The live marker, never a copy of it in a code block's example.
    const marker = markers.find((m) => markerData(newText, m)?.id === id);
    if (!marker) continue;
    const data = markerData(newText, marker);
    if (!data) continue;
    if (to <= from) {
      const { anchor, contextBefore, contextAfter } = typing!.was;
      const was = { ...data, anchor, contextBefore, contextAfter };
      changes.push({ from: marker.from, to: marker.to, insert: markerText(was) });
      continue;
    }
    const cleanFrom = rawToCleanOffset(from, markers);
    const cleanTo = rawToCleanOffset(to, markers);
    const anchor = layer.rendered.has(id)
      ? renderedText(cleanDoc, cleanFrom, cleanTo)
      : cleanDoc.slice(cleanFrom, cleanTo);
    if (anchor === data.anchor) continue;
    // Where the edit leaves text the page reads as something else (a picture,
    // which has no words), the comment keeps the words it was on.
    if (layer.rendered.has(id) && !findRenderedAnchor(cleanDoc, anchor, cleanFrom)?.atMarker)
      continue;
    const next: Record<string, unknown> = { ...data, anchor };
    const around = contextAround(cleanDoc, cleanFrom, cleanTo);
    if (typeof data.contextBefore === 'string') next.contextBefore = around.contextBefore;
    if (typeof data.contextAfter === 'string') next.contextAfter = around.contextAfter;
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
    const className = anchorClass(id, span, layer, active, sent);
    if (className) out.push({ id, from: span.from, to: span.to, className });
  }
  return out;
}

/** The ids of the comments the last cut kept behind, so pasting the cut
 *  text moves them instead of copying them. */
const setCutIds = StateEffect.define<ReadonlySet<string>>();
const cutIdsField = StateField.define<ReadonlySet<string>>({
  create: () => new Set(),
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setCutIds)) return e.value;
    // Undo and redo run with filters off, so keepComments never sees them:
    // reversing a cut (or redoing past one) ends its move here.
    if (value.size > 0 && (tr.isUserEvent('undo') || tr.isUserEvent('redo'))) return new Set();
    return value;
  },
});

function markerId(text: string, m: Span): string | null {
  const id = markerData(text, m)?.id;
  return typeof id === 'string' ? id : null;
}

/**
 * An edit never takes a comment with it. A change that covers a marker
 * (typing over a sentence, replacing a cell, deleting a paragraph) would
 * drop the marker and the whole thread in it; instead the marker is put back
 * where the change starts, in the same transaction, so one Undo restores
 * both. The comment then loses its text the way it does when only its words
 * are deleted: position recovery re-anchors it to what replaced them, or it
 * goes to the orphan stack, where the reader decides what to do with it.
 *
 * Markers are matched by id, not by range: a table command rewrites the
 * whole table and writes its markers back, and those are not lost.
 *
 * A marker put back at the start of a line goes after the line's block
 * syntax, where the parser writes one (`## `, `- `, `> `, `| `), and on its
 * own line before a code fence: at the very start, `<!--` would turn the
 * line into an HTML comment and the heading, list item or table it opened
 * would stop being drawn as one.
 *
 * Copying text copies its markers, so pasting could put a second marker
 * with an id the document already holds. A paste of text that was cut moves
 * the comment (the marker the cut kept behind goes); any other paste drops
 * its copy, so a comment is never duplicated. A pasted marker the document
 * never held came from another file, and is dropped too: the comment stays
 * where it was written. Text put into a code block, by a drag or a paste,
 * leaves the comment where it was, and no copy in the code. Deleting a
 * comment from its card is a host sync and is left alone.
 */
const BLOCK_PREFIX =
  /^(?:#{1,6}[ \t]+|[ \t]*(?:>[ \t]?)*(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?|[ \t]*(?:>[ \t]?)+|[ \t]*\|[ \t]*)/;
const FENCE_LINE = /^[ \t]*(?:```|~~~)/;

/** Where a marker put back at `at` (a position in `text`) goes, and what
 *  goes around it. */
export function restorePoint(text: string, at: number): { at: number; lead: string; tail: string } {
  // Never inside frontmatter (only recognized at offset 0, so the marker
  // follows it) or a code block (where the parser would not read it).
  const fm = getFrontmatterRange(text);
  if (fm && at < fm.end) {
    return { at: fm.end, lead: text[fm.end - 1] === '\n' ? '' : '\n', tail: '\n' };
  }
  const block = getCodeBlockRanges(text).find((r) => at > r.start && at < r.end);
  if (block) return { at: block.start, lead: '', tail: '\n' };
  if (at === 0 || text[at - 1] === '\n') {
    const end = text.indexOf('\n', at);
    const line = text.slice(at, end === -1 ? undefined : end);
    if (FENCE_LINE.test(line)) return { at, lead: '', tail: '\n' };
    return { at: at + (BLOCK_PREFIX.exec(line)?.[0].length ?? 0), lead: '', tail: '' };
  }
  return { at, lead: '', tail: '' };
}

/** A line that opens with mdr's markers: its indent, then the run of them. */
const LINE_MARKERS = /^([ \t]*)((?:<!-- @comment\{[^\n]*?\} -->)+)/;
const ONE_MARKER = /<!-- @comment\{[^\n]*?\} -->/g;
/** A heading's hashes, which may sit up to three spaces in. */
const HEADING_PREFIX = /^[ \t]{0,3}#{1,6}[ \t]+/;
/** A thematic break: `* * *` opens like a list item but is not one. */
const THEMATIC_BREAK = /^[ \t]{0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;

/** What a move must leave as it was: the text the reading view draws, the
 *  comments in it, and the passage each one marks. */
interface CommentsView {
  clean: string;
  ids: string;
  anchors: Map<string, Span>;
}
function commentsView(text: string): CommentsView {
  const { comments, cleanMarkdown } = parseComments(text);
  return {
    clean: cleanMarkdown,
    ids: comments.map((c) => c.id).join('\n'),
    anchors: commentAnchorRanges(text),
  };
}
function commentsKept(was: CommentsView, after: string, move: ChangeSet): boolean {
  const now = commentsView(after);
  if (was.clean !== now.clean || was.ids !== now.ids) return false;
  if (was.anchors.size !== now.anchors.size) return false;
  for (const [id, span] of was.anchors) {
    const to = now.anchors.get(id);
    if (!to || move.mapPos(span.from, 1) !== to.from || move.mapPos(span.to, -1) !== to.to)
      return false;
  }
  return true;
}

/**
 * The change that moves markers glued in front of a line's block syntax
 * (`<!-- @comment… -->- item`) to where restorePoint puts one: after the
 * `- `, `## `, `> ` or `| `. A line that starts with `<!--` is an HTML
 * comment to the editor's parser, so the list item, heading, quote or table
 * it opened was drawn as plain text (#457). mdr never writes that shape; an
 * old Backspace bug and hand edits did.
 *
 * The reading view strips markers before it renders, so such a move changes
 * nothing it draws. Each line's move is still checked against the parser
 * and left out if it changes a comment or the passage it marks: a `|` that
 * opens prose is not a table, and the marker past it would mark the next
 * `|` instead. A marker glued to a code fence stays: splitting it off would
 * open a code block the reading view never saw, and a comment inside it
 * would turn into text. Lines in frontmatter or a code block stay too, with
 * `inCode` naming the code the scan for fences cannot see (indented code, a
 * fence left open). Null when there is nothing to move.
 */
export function gluedMarkerMoves(
  text: string,
  inCode: (pos: number) => boolean = () => false,
): ChangeSet | null {
  // Most documents have no line that opens with a marker: no scan for them.
  if (!/^[ \t]*<!-- @comment\{/m.test(text)) return null;
  const doc = Text.of(text.split('\n'));
  const fm = getFrontmatterRange(text);
  const code = getCodeBlockRanges(text);
  const changes: ChangeSpec[] = [];
  let before: CommentsView | null = null;
  let from = 0;
  for (const line of text.split('\n')) {
    const at = from;
    from += line.length + 1;
    const m = LINE_MARKERS.exec(line);
    if (!m || (fm && at < fm.end) || code.some((r) => at >= r.start && at < r.end)) continue;
    const [, indent, markers] = m;
    // An indented code block starts after its indent.
    if (inCode(at + indent.length)) continue;
    const rest = indent + line.slice(indent.length + markers.length);
    if (FENCE_LINE.test(rest) || THEMATIC_BREAK.test(rest)) continue;
    const prefix = Math.max(
      BLOCK_PREFIX.exec(rest)?.[0].length ?? 0,
      HEADING_PREFIX.exec(rest)?.[0].length ?? 0,
    );
    if (prefix <= indent.length) continue;
    const start = at + indent.length;
    const end = start + markers.length;
    const move = ChangeSet.of(
      [
        { from: start, to: end, insert: '' },
        { from: end + prefix - indent.length, insert: markers.replace(ONE_MARKER, movedMarker) },
      ],
      doc.length,
    );
    before ??= commentsView(text);
    if (commentsKept(before, move.apply(doc).toString(), move)) changes.push(move);
  }
  if (changes.length === 0) return null;
  // Moves on different lines touch different text, so they apply together.
  return ChangeSet.of(changes as ChangeSet[], doc.length);
}

/** A position inside a code block the editor's parser found. */
function codeAt(tree: Tree): (pos: number) => boolean {
  return (pos) => {
    for (let n: SyntaxNode | null = tree.resolveInner(pos, 1); n; n = n.parent)
      if (n.name === 'CodeBlock' || n.name === 'FencedCode') return true;
    return false;
  };
}

/** Moves the markers glued in front of block syntax (gluedMarkerMoves).
 *  Kept out of the undo history, and saved as any edit is. Which lines are
 *  code takes the parser's tree up to the last line that opens with a
 *  marker; false, with nothing done, while it has not got that far in
 *  `budget` ms. A document with no such line needs no parse. */
export function moveGluedMarkers(view: EditorView, budget = 20): boolean {
  const { state } = view;
  const text = state.doc.toString();
  let last = -1;
  for (const m of text.matchAll(/^[ \t]*<!-- @comment\{/gm)) last = m.index;
  if (last === -1) return true;
  const lineEnd = text.indexOf('\n', last);
  const tree = ensureSyntaxTree(state, lineEnd === -1 ? text.length : lineEnd, budget);
  if (!tree) return false;
  const changes = gluedMarkerMoves(text, codeAt(tree));
  if (!changes) return true;
  view.dispatch({
    changes,
    annotations: [
      anchorRewrite.of(true),
      markerRepair.of(true),
      Transaction.addToHistory.of(false),
    ],
  });
  return true;
}

/** A marker this filter writes somewhere new, escaped as serializeComment
 *  escapes. One written before markers escaped pipes may land in a table row
 *  (a cell that replaced its words, a paste or a drag), where a bare pipe
 *  would split the row. The escapes change only how the JSON is spelled, not
 *  what JSON.parse reads. A marker left where it is keeps its bytes. */
export function movedMarker(marker: string): string {
  const json = marker.slice(MARKER_HEAD.length, marker.length - MARKER_TAIL.length);
  return `${MARKER_HEAD}${escapeMarkerJson(json)}${MARKER_TAIL}`;
}

const keepComments = EditorState.transactionFilter.of((tr) => {
  // The editor's own repair (moveGluedMarkers) moves markers it has checked;
  // it is no paste, and a copy it seems to make is the same marker.
  if (!tr.docChanged || tr.annotation(externalSync) || tr.annotation(markerRepair)) return tr;
  const old = tr.startState.field(layerField, false)?.markers ?? [];
  const covered: Span[] = [];
  tr.changes.iterChangedRanges((fromA, toA) => {
    for (let i = firstMarkerAfter(old, fromA); i < old.length && old[i].from < toA; i++) {
      if (old[i].from >= fromA && old[i].to <= toA) covered.push(old[i]);
    }
  });
  const inserted: Span[] = [];
  tr.changes.iterChanges((_fa, _ta, fromB, toB, text) => {
    if (text.toString().includes(MARKER_HEAD)) inserted.push({ from: fromB, to: toB });
  });
  const cut = tr.startState.field(cutIdsField, false) ?? new Set<string>();
  // A later cut that takes no comment ends the last cut's move: pasting its
  // text again is a copy. (Undo and redo end it in cutIdsField.)
  const disarm = cut.size > 0 && tr.isUserEvent('delete.cut');
  if (covered.length === 0 && inserted.length === 0) {
    return disarm ? [tr, { effects: setCutIds.of(new Set()) }] : tr;
  }

  const oldText = tr.startState.doc.toString();
  const newText = tr.newDoc.toString();
  // Only markers the parser reads count (markerRanges): one in a code block
  // is an example.
  const current = new Map<string, string>();
  for (const m of old) {
    const id = markerId(oldText, m);
    if (id !== null && !current.has(id)) current.set(id, movedMarker(oldText.slice(m.from, m.to)));
  }
  const now = new Map<string, Span[]>();
  for (const m of markerRanges(newText)) {
    const id = markerId(newText, m);
    if (id !== null) now.set(id, [...(now.get(id) ?? []), m]);
  }
  const changes: { from: number; to: number; insert: string }[] = [];

  // Put back what the change took, at the change's start, in source order.
  const lost: string[] = [];
  const restore = new Map<number, string>();
  for (const m of covered) {
    const id = markerId(oldText, m);
    if (id === null || now.has(id)) continue;
    lost.push(id);
    const { at, lead, tail } = restorePoint(newText, tr.changes.mapPos(m.from, -1));
    restore.set(
      at,
      (restore.get(at) ?? '') + lead + movedMarker(oldText.slice(m.from, m.to)) + tail,
    );
  }
  for (const [at, insert] of restore) changes.push({ from: at, to: at, insert });
  // Text put into a code block brings its marker along, where the parser does
  // not read it. The comment is live elsewhere: a drag put it back where the
  // text was, a cut kept it, and a copy never moved it. So that copy goes. An
  // example in code, whose id is no live comment's, stays.
  const pasted = tr.isUserEvent('input.paste') || tr.isUserEvent('input.drop');
  const live = tr.isUserEvent('move.drop')
    ? new Set(lost)
    : pasted && inserted.length > 0
      ? new Set(parseComments(oldText).comments.map((c) => c.id))
      : new Set<string>();
  if (live.size > 0) {
    for (const r of inserted) {
      for (const m of markerPatternRanges(newText.slice(r.from, r.to))) {
        const span = { from: r.from + m.from, to: r.from + m.to };
        const id = markerId(newText, span);
        if (id === null || !live.has(id)) continue;
        // One the parser does read is settled below.
        if (now.get(id)?.some((n) => n.from === span.from)) continue;
        changes.push({ ...span, insert: '' });
      }
    }
  }

  // A pasted marker whose id the document already holds.
  // A cut comment moves once; a second paste of the same text is a copy.
  const moved = new Set<string>();
  const isNew = (m: Span) => inserted.some((r) => m.from >= r.from && m.to <= r.to);
  for (const [id, spans] of now) {
    const fresh = spans.filter(isNew);
    if (fresh.length === 0) continue;
    if (pasted && !current.has(id)) {
      for (const m of fresh) changes.push({ from: m.from, to: m.to, insert: '' });
      continue;
    }
    const before = spans.filter((m) => !isNew(m));
    if (before.length > 0 && cut.has(id) && fresh.length === 1) moved.add(id);
    const dropped = before.length === 0 ? [] : moved.has(id) ? before : fresh;
    for (const m of dropped) changes.push({ from: m.from, to: m.to, insert: '' });
    // A drag inside the editor (`move.drop`) carries the marker as it is, in
    // the same transaction; only its spelling may need the escapes.
    if (tr.isUserEvent('move.drop')) {
      for (const m of fresh) {
        const own = newText.slice(m.from, m.to);
        const escaped = movedMarker(own);
        if (!dropped.includes(m) && escaped !== own)
          changes.push({ from: m.from, to: m.to, insert: escaped });
      }
      continue;
    }
    // A pasted copy that survives (a move, or a paste over the comment's own
    // words) carries the thread as it is now, not as it was copied: a reply
    // added since must not be rolled back.
    const payload = current.get(id);
    if (!pasted || payload === undefined) continue;
    for (const m of fresh) {
      if (!dropped.includes(m) && newText.slice(m.from, m.to) !== payload)
        changes.push({ from: m.from, to: m.to, insert: payload });
    }
  }

  const effects = tr.isUserEvent('delete.cut')
    ? [setCutIds.of(new Set(lost))]
    : moved.size > 0
      ? [setCutIds.of(new Set([...cut].filter((id) => !moved.has(id))))]
      : [];
  if (changes.length === 0 && effects.length === 0) return tr;
  return [tr, { changes, effects, sequential: true }];
});

/** A copy replaces the clipboard, so the last cut's text is no longer what
 *  a paste brings in. */
const disarmOnCopy = EditorView.domEventHandlers({
  copy: (_e, view) => {
    if (view.state.field(cutIdsField, false)?.size)
      view.dispatch({ effects: setCutIds.of(new Set()) });
    return false;
  },
});

/** Marker protections without any decorations, for a plain-source editor. */
export function commentGuards(): Extension {
  return [layerField, typedOver, markerFilter, anchorSync, cutIdsField, keepComments, disarmOnCopy];
}

export function commentLayer(): Extension {
  return [commentGuards(), layerDecorations()];
}
