import { type Extension, StateEffect, StateField } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin } from '@codemirror/view';
import {
  canHighlightSelection,
  clearPendingSelection,
  isWebKitEngine,
  SELECTION_MARK_CLASS,
  setPendingSelection,
} from '../lib/selection-mark';
import { nestedMarks } from './markNesting';

type Span = { from: number; to: number };

/**
 * Paints the mouse selection the App-level comment form is anchored to, so it
 * stays visible once real focus (and CodeMirror's own selection layer) moves
 * into the form. Null clears it.
 */
export const paintSelection = StateEffect.define<Span | null>();

const spanField = StateField.define<Span | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(paintSelection)) return e.value;
    if (!value || !tr.docChanged) return value;
    const from = tr.changes.mapPos(value.from, 1);
    const to = tr.changes.mapPos(value.to, -1);
    return to > from ? { from, to } : null;
  },
});

const mark = Decoration.mark({ tagName: 'mark', class: SELECTION_MARK_CLASS });

const markField = StateField.define({
  create: () => Decoration.none,
  update(value, tr) {
    const span = tr.state.field(spanField);
    if (span === tr.startState.field(spanField, false)) return value;
    return span ? Decoration.set(mark.range(span.from, span.to)) : Decoration.none;
  },
});

/**
 * As the reading view paints it, without wrapping the text: a mark splits the
 * text of its line, and Chromium draws the rest of it a fraction of a pixel
 * over (#361). A code chip the selection takes in whole still gets one, which
 * splits nothing and tints the chip's padding. WebKit moves no text for a mark,
 * and does not paint all highlighted text (see highlightMayNotPaint).
 */
export function paintedSelection(): Extension {
  const marksOnly = !canHighlightSelection() || isWebKitEngine();
  return [
    spanField,
    markField,
    nestedMarks((state) => state.field(markField), { chipsOnly: !marksOnly }),
    marksOnly ? [] : highlighted,
  ];
}

/** One range per drawn line, since the lines out of view have no text to paint. */
function rangesOf(view: EditorView, span: Span): Range[] {
  const out: { line: Element; range: Range }[] = [];
  for (const seen of view.visibleRanges) {
    const to = Math.min(span.to, seen.to);
    for (let pos = Math.max(span.from, seen.from); pos <= to; ) {
      const line = view.state.doc.lineAt(pos);
      const start = view.domAtPos(pos, 1);
      const end = view.domAtPos(Math.min(to, line.to), -1);
      pos = line.to + 1;
      const el = lineHolding(start.node);
      if (!el || el !== lineHolding(end.node)) continue;
      // Lines the page joins are drawn as one.
      const last = out.at(-1);
      const range = last?.line === el ? last.range : document.createRange();
      if (last?.line !== el) {
        range.setStart(start.node, start.offset);
        out.push({ line: el, range });
      }
      range.setEnd(end.node, end.offset);
    }
  }
  return out.map((o) => o.range).filter((r) => !r.collapsed);
}

const lineHolding = (node: Node) =>
  (node instanceof Element ? node : node.parentElement)?.closest('.cm-line') ?? null;

function repaint(view: EditorView) {
  const span = view.state.field(spanField);
  if (span) setPendingSelection(view.contentDOM, rangesOf(view, span), { measured: false });
  else clearPendingSelection(view.contentDOM);
}

const highlighted: Extension = [
  // Both run once the lines are drawn: this for a selection to paint or clear,
  // which draws none, and the plugin's hook for any that were drawn anew.
  EditorView.updateListener.of(({ view, startState }) => {
    if (view.state.field(spanField) !== startState.field(spanField)) repaint(view);
  }),
  ViewPlugin.define((view) => ({
    docViewUpdate: repaint,
    destroy: () => clearPendingSelection(view.contentDOM),
  })),
];
