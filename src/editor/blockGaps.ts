import { EditorSelection, StateField, type EditorState, type Line } from '@codemirror/state';
import { Decoration, EditorView, type DecorationSet } from '@codemirror/view';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import type { SyntaxNode, Tree } from '@lezer/common';

/** The top-level node at `pos`, or null between blocks. */
export function topNode(tree: Tree, pos: number, side: -1 | 1): SyntaxNode | null {
  let node: SyntaxNode | null = tree.resolve(pos, side);
  while (node?.parent && node.parent.parent) node = node.parent;
  return node && node.parent ? node : null;
}

/** The top-level block at `pos`, or null between blocks. */
export function topBlock(tree: Tree, pos: number, side: -1 | 1): string | null {
  return topNode(tree, pos, side)?.name ?? null;
}

/** The gaps between top-level blocks: from the end of a block's last line to
 *  the start of the next block's first line, where blank lines lie between,
 *  and after the last block, to the end of the document. */
export function blockGaps(state: EditorState): { from: number; to: number }[] {
  const doc = state.doc;
  const tree = ensureSyntaxTree(state, doc.length, 50) ?? syntaxTree(state);
  const out: { from: number; to: number }[] = [];
  let prevLine: number | null = null;
  for (let n = tree.topNode.firstChild; n; n = n.nextSibling) {
    const first = doc.lineAt(n.from);
    if (prevLine !== null && first.number - prevLine >= 2) {
      out.push({ from: doc.line(prevLine).to, to: first.from });
    }
    // A block that ends with its line break ends at the next line's start.
    const end = doc.lineAt(n.to);
    prevLine = n.to === end.from && n.to > n.from ? end.number - 1 : end.number;
  }
  if (prevLine !== null && prevLine < doc.lines) {
    out.push({ from: doc.line(prevLine).to, to: doc.length });
  }
  return out;
}

const gapMark = Decoration.mark({});

const blockGapField = StateField.define<DecorationSet>({
  create: (state) => Decoration.set(blockGaps(state).map((g) => gapMark.range(g.from, g.to))),
  update(value, tr) {
    if (tr.docChanged || syntaxTree(tr.startState) !== syntaxTree(tr.state))
      return Decoration.set(blockGaps(tr.state).map((g) => gapMark.range(g.from, g.to)));
    return value;
  },
});

/**
 * The blank lines between blocks are not a place for the caret, as in a word
 * processor: the editor draws them as the space between the blocks, and text
 * typed on one would either join the block next to it or, kept apart, land a
 * row below the caret. So each gap is one atomic range: a click in it lands at
 * the end of the block above (`gapClick`), the arrow keys step over it
 * (`moveOverGap`), and Backspace at a block's start (or Delete at its end) takes
 * the gap out, joining the two. A new paragraph comes from Enter at the end of
 * one (`insertParagraphBreak`). A gap the caret is already inside, such as the
 * blank line Enter just made, stays open until the caret leaves it.
 */
const blockGapAtoms = EditorView.atomicRanges.of((view) => {
  const set = view.state.field(blockGapField, false);
  if (!set) return Decoration.none;
  const head = view.state.selection.main.head;
  return set.update({ filter: (from, to) => !(from < head && head < to) });
});

/** The gap `pos` lies inside (on one of its blank lines), or null. */
export function gapAt(state: EditorState, pos: number): { from: number; to: number } | null {
  const set = state.field(blockGapField, false);
  let hit: { from: number; to: number } | null = null;
  set?.between(pos, pos, (from, to) => {
    if (from < pos && (pos < to || (pos === to && to === state.doc.length))) hit = { from, to };
  });
  return hit;
}

/**
 * A click in a gap puts the caret at the end of the block above, the way a
 * word processor treats the space after a paragraph. Left to the atomic range
 * it could land at the start of the block below instead, which for a heading
 * is before its hidden `##`, where typing breaks the heading. A plain click
 * only: a drag, a double click or a modified click keeps the editor's own
 * handling.
 */
const gapClick = EditorView.domEventHandlers({
  mousedown(e, view) {
    if (e.button !== 0 || e.detail > 1 || e.shiftKey || e.metaKey || e.ctrlKey || e.altKey)
      return false;
    const pos = view.posAtCoords({ x: e.clientX, y: e.clientY }, false);
    const gap = gapAt(view.state, pos);
    if (!gap) return false;
    e.preventDefault();
    view.dispatch({ selection: { anchor: gap.from }, userEvent: 'select.pointer' });
    view.focus();
    return true;
  },
});

/** The markers that open a block's first line: quote, list (with a task box)
 *  and heading marks, in any nesting. */
const BLOCK_MARKER = /^(?:[ \t]*(?:>|[-*+]|\d{1,9}[.)]|#{1,6})(?: (?:\[[ xX]\] )?|$))+/;

/**
 * Up and Down step over a gap to the line beyond it, keeping the caret's
 * column, as they would over the space between paragraphs in a word
 * processor. Left to the atomic range, Down would stop at the start of the
 * block below (before a heading's hidden `##`, where typing breaks the
 * heading) and Up at the end of the block above.
 */
export function moveOverGap(forward: boolean) {
  return (view: EditorView): boolean => {
    const { state } = view;
    const doc = state.doc;
    const range = state.selection.main;
    if (state.selection.ranges.length > 1 || !range.empty) return false;
    const here = doc.lineAt(range.head);
    // Only a move that leaves the line: Down on the first row of a wrapped
    // line stays inside it.
    const moved = view.moveVertically(range, forward);
    if (forward ? moved.head <= here.to : moved.head >= here.from) return false;
    const gap = forward ? gapAt(state, here.to + 1) : gapAt(state, here.from - 1);
    if (!gap || (forward ? gap.from !== here.to : gap.to !== here.from)) return false;
    // Below the last block there is no line to go to: stay at its end.
    if (forward && gap.to === doc.length && !doc.lineAt(gap.to).text.trim()) {
      if (range.head !== gap.from)
        view.dispatch({
          selection: { anchor: gap.from },
          scrollIntoView: true,
          userEvent: 'select',
        });
      return true;
    }
    // The line past the gap, at the column the caret had: its first row going
    // down, its last going up.
    let target = doc.lineAt(forward ? gap.to : gap.from);
    const tree = syntaxTree(state);
    // A table or a drawn diagram opens on its own (`stepIntoGrid`,
    // `stepIntoDiagram`), which reach across the gap through `arrowLine`.
    const block = topNode(tree, target.from, 1);
    if (
      block?.name === 'Table' ||
      (block?.name === 'FencedCode' &&
        /^\s*(`{3,}|~{3,})\s*mermaid\b/i.test(doc.lineAt(block.from).text))
    )
      return false;
    // A code block is entered on its code, not on its fence.
    if (topBlock(tree, target.from, 1) === 'FencedCode' && /^\s*(`{3,}|~{3,})/.test(target.text)) {
      const inner = doc.line(target.number + (forward ? 1 : -1));
      if (topBlock(tree, inner.from, 1) === 'FencedCode' && !/^\s*(`{3,}|~{3,})/.test(inner.text))
        target = inner;
    }
    const rect = view.contentDOM.getBoundingClientRect();
    let goal = range.goalColumn;
    if (goal == null) {
      const at = view.coordsAtPos(range.head, range.assoc || 1);
      goal = at ? at.left - rect.left : 0;
    }
    const edge = view.coordsAtPos(forward ? target.from : target.to, forward ? 1 : -1);
    let pos = edge
      ? view.posAtCoords({ x: rect.left + goal, y: (edge.top + edge.bottom) / 2 }, false)
      : forward
        ? target.from
        : target.to;
    if (pos < target.from || pos > target.to) pos = forward ? target.from : target.to;
    // Never land inside the block's own marker (`## `, `- `, `> `, `1. `),
    // drawn in the margin on the caret's line: typing there breaks the block.
    const marker = BLOCK_MARKER.exec(target.text)?.[0].length ?? 0;
    pos = Math.max(pos, Math.min(target.from + marker, target.to));
    view.dispatch({
      selection: EditorSelection.cursor(pos, forward ? 1 : -1, undefined, goal),
      scrollIntoView: true,
      userEvent: 'select',
    });
    return true;
  };
}

/**
 * The line an arrow key reaches from `line`: the next one, or across a gap
 * the first line of the block beyond it. Null past the document's edge or
 * below the last block. For the keys that open a table or a diagram, which
 * would otherwise look only at the very next line, a blank one.
 */
export function arrowLine(state: EditorState, line: Line, forward: boolean): Line | null {
  const doc = state.doc;
  const n = forward ? line.number + 1 : line.number - 1;
  if (n < 1 || n > doc.lines) return null;
  const gap = forward ? gapAt(state, line.to + 1) : gapAt(state, line.from - 1);
  if (gap && (forward ? gap.from === line.to : gap.to === line.from)) {
    if (forward && gap.to === doc.length && !doc.lineAt(gap.to).text.trim()) return null;
    return doc.lineAt(forward ? gap.to : gap.from);
  }
  return doc.line(n);
}

/** The gap model: the field, its atomic ranges and the click that lands in one. */
export function blockGapNav() {
  return [blockGapField, blockGapAtoms, gapClick];
}
