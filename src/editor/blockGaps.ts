import { EditorSelection, EditorState, StateField, type Line, type Range } from '@codemirror/state';
import { Decoration, EditorView, type Command, type DecorationSet } from '@codemirror/view';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import type { SyntaxNode, Tree } from '@lezer/common';
import { frontmatterLines, markOpenLine, openLine, openLineField } from './richMarkdown';

/** Blocks that take a line typed right after them in (a lazy continuation). */
export const TAKES_NEXT_LINE = new Set([
  'Paragraph',
  'Blockquote',
  'BulletList',
  'OrderedList',
  'Table',
]);

/** Blocks that, right under one of those, would read as part of it (a `---`
 *  under a paragraph underlines it into a heading). */
const JOINS_ABOVE = new Set(['Paragraph', 'Table', 'HorizontalRule']);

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
  // Blank lines inside frontmatter are YAML's, not a space between blocks.
  const fmEnd = frontmatterLines(doc)?.to ?? 0;
  let prevLine: number | null = null;
  for (let n = tree.topNode.firstChild; n; n = n.nextSibling) {
    const first = doc.lineAt(n.from);
    if (prevLine !== null && prevLine >= fmEnd && first.number - prevLine >= 2) {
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
 * is before its hidden `##`, where typing breaks the heading. A double click
 * there too: it would select the word below. A modified click keeps the
 * editor's own handling.
 */
const gapClick = EditorView.domEventHandlers({
  mousedown(e, view) {
    if (e.button !== 0 || e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) return false;
    const pos = view.posAtCoords({ x: e.clientX, y: e.clientY }, false);
    const gap = gapAt(view.state, pos);
    if (!gap) return false;
    e.preventDefault();
    // A click in the gap around a line opened to type into stays on it.
    const open = openLine(view.state);
    const anchor =
      open && open.line.from > gap.from && open.line.from <= gap.to ? open.line.from : gap.from;
    view.dispatch({ selection: { anchor }, userEvent: 'select.pointer' });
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
    // From a line opened to type into, the step is to the block beyond the
    // blank line on that side, whose line the tidy then takes away.
    const open = openLine(state);
    let gap = open && !open.afterBreak ? gapAt(state, here.from) : null;
    if (!gap) {
      // Only a move that leaves the line: Down on the first row of a wrapped
      // line stays inside it.
      const moved = view.moveVertically(range, forward);
      if (forward ? moved.head <= here.to : moved.head >= here.from) return false;
      gap = forward ? gapAt(state, here.to + 1) : gapAt(state, here.from - 1);
      if (!gap || (forward ? gap.from !== here.to : gap.to !== here.from)) return false;
    }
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
    const innerN = target.number + (forward ? 1 : -1);
    if (
      innerN >= 1 &&
      innerN <= doc.lines &&
      topBlock(tree, target.from, 1) === 'FencedCode' &&
      /^\s*(`{3,}|~{3,})/.test(target.text)
    ) {
      const inner = doc.line(innerN);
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

/**
 * The change that closes an emptied gap back up. Enter opens an empty line
 * with a blank line of its own, so the gap loses two blank lines (the empty
 * line and its pair); a block emptied in place loses just its own line, so a
 * cleared item in a tight list leaves one list. One blank line stays where
 * there was more than one, and wherever the block below would otherwise join
 * the one above. A line break (Shift+Enter) left with nothing after it goes
 * too.
 */
function closeGap(state: EditorState, gap: { from: number; to: number }) {
  const doc = state.doc;
  const last = gap.to === doc.length && !doc.lineAt(gap.to).text.trim();
  const blanks = doc.lineAt(gap.to).number - doc.lineAt(gap.from).number - 1;
  const tree = syntaxTree(state);
  const above = topBlock(tree, gap.from, -1);
  const below = topBlock(tree, gap.to, 1);
  const joins = !!above && TAKES_NEXT_LINE.has(above) && !!below && JOINS_ABOVE.has(below);
  const keep = last ? 0 : Math.max(blanks - 2, joins || blanks > 1 ? 1 : 0);
  // Only spaces: a backslash at the end of a paragraph is its text.
  const hard = / {2,}$/.exec(doc.lineAt(gap.from).text)?.[0].length ?? 0;
  return { from: gap.from - hard, to: gap.to, insert: '\n'.repeat(keep + 1), last };
}

/**
 * Backspace or Delete on an empty line between blocks (the one Enter opened,
 * emptied again, or a block whose text was cleared) removes that empty line
 * whole in one press, as a word processor does, and puts the caret at the
 * end of the block above (Backspace) or the start of the block below
 * (Delete). Left to the plain commands it took two presses, one for each
 * hidden line break, with the caret parked on a blank line in between.
 */
export function deleteEmptyLine(forward: boolean) {
  return (view: EditorView): boolean => {
    const { state } = view;
    const range = state.selection.main;
    if (state.selection.ranges.length > 1 || !range.empty) return false;
    const line = state.doc.lineAt(range.head);
    if (line.text.trim()) return false;
    const gap = gapAt(state, range.head);
    if (!gap) return false;
    const change = closeGap(state, gap);
    let anchor = change.from;
    if (forward && !change.last) {
      const next = state.doc.lineAt(gap.to);
      const marker = BLOCK_MARKER.exec(next.text)?.[0].length ?? 0;
      // Mapped into the new text: the gap shrinks to the kept newlines.
      anchor = change.from + change.insert.length + Math.min(marker, next.length);
    }
    view.dispatch({
      changes: { from: change.from, to: change.to, insert: change.insert },
      selection: { anchor },
      scrollIntoView: true,
      userEvent: forward ? 'delete.forward' : 'delete.backward',
    });
    return true;
  };
}

/**
 * What tidies the empty line the caret was put on to type into (openLine),
 * once the caret leaves it with nothing typed: the gap Enter opened closes
 * back up, and the line Shift+Enter opened goes with its line break. Null
 * when the caret is on no such line.
 */
function tidyChange(state: EditorState): { from: number; to: number; insert: string } | null {
  const open = openLine(state);
  if (!open) return null;
  const { line } = open;
  const doc = state.doc;
  if (open.afterBreak) {
    const prev = doc.line(line.number - 1);
    const hard = / {2,}$/.exec(prev.text)![0].length;
    return { from: prev.to - hard, to: line.to, insert: '' };
  }
  const gap = gapAt(state, line.from);
  if (!gap) {
    // Opened above the first block: the blank lines before it go.
    for (let n = 1; n < line.number; n++) if (doc.line(n).text.trim()) return null;
    let next = line.number;
    while (next < doc.lines && !doc.line(next).text.trim()) next++;
    const to = doc.line(next).text.trim() ? doc.line(next).from : doc.length;
    return to > 0 ? { from: 0, to, insert: '' } : null;
  }
  const { from, to, insert } = closeGap(state, gap);
  return { from, to, insert };
}

/** Tidies the open line now (the editor losing focus, edit mode ending). */
export function tidyOpenLine(view: EditorView): void {
  const change = tidyChange(view.state);
  if (change) view.dispatch({ changes: change, userEvent: 'delete' });
}

/**
 * The caret leaving the open line by any move (a click, an arrow key) tidies
 * it in the same step. A move that also edits it (typing, Backspace) leaves
 * it to that edit, and undo and redo put back exactly what they recorded.
 */
const tidyOnLeave = EditorState.transactionFilter.of((tr) => {
  if (!tr.selection || !tr.isUserEvent('select')) return tr;
  const start = tr.startState;
  const change = tidyChange(start);
  if (!change) return tr;
  let touched = false;
  tr.changes.iterChangedRanges((from, to) => {
    if (from <= change.to && to >= change.from) touched = true;
  });
  if (touched) return tr;
  const line = start.doc.lineAt(start.selection.main.head);
  const sel = tr.selection;
  const head = sel.main.head;
  if (
    sel.ranges.length === 1 &&
    head >= tr.changes.mapPos(line.from, -1) &&
    head <= tr.changes.mapPos(line.to, 1)
  )
    return tr;
  return [tr, { changes: change }];
});

/** How far the block marker opening `line` runs (`## `, `- `, `> `, `1. `),
 *  or its indent, for a line of a heading, list or quote; 0 for any other
 *  line. */
function markerEnd(tree: Tree, line: Line): number {
  const block = topBlock(tree, line.from, 1);
  if (!block || !/^(ATXHeading|BulletList|OrderedList|Blockquote)/.test(block)) return 0;
  // A list item's line after its first starts at its text too, past the
  // indent the editor hides.
  return BLOCK_MARKER.exec(line.text)?.[0].length || /^[ \t]*/.exec(line.text)![0].length;
}

const HEADING = /^(ATX|Setext)Heading/;

/** Whether `line` is in the document's frontmatter, which is YAML, not
 *  markdown: Enter and Tab there are a code editor's. */
function inFrontmatter(state: EditorState, line: Line): boolean {
  const fm = frontmatterLines(state.doc);
  return !!fm && line.number >= fm.from && line.number <= fm.to;
}

/**
 * Enter where markdown has no room for what a word processor does:
 * - on the empty line between blocks it does nothing, since a second empty
 *   paragraph cannot exist in markdown (the reading view would close it up);
 * - at the start of a paragraph or heading it opens an empty line above it
 *   and puts the caret there, rather than leaving an invisible blank line
 *   (or, in a heading, splitting the `##` from its text);
 * - at the end of a heading it opens a line below with a blank line between,
 *   as `insertParagraphBreak` does after a paragraph.
 */
export const enterKey: Command = (view) => {
  const { state } = view;
  const r = state.selection.main;
  if (state.selection.ranges.length > 1 || !r.empty) return false;
  const doc = state.doc;
  const line = doc.lineAt(r.head);
  if (inFrontmatter(state, line)) return false;
  if (!line.text.trim()) return !!gapAt(state, r.head);
  const tree = syntaxTree(state);
  const node = topNode(tree, line.from, 1);
  if (!node || doc.lineAt(node.from).number !== line.number) return false;
  const heading = HEADING.test(node.name);
  if (!heading && node.name !== 'Paragraph') return false;
  const textStart =
    line.from + (heading ? markerEnd(tree, line) : /^[ \t]*/.exec(line.text)![0].length);
  if (r.head === textStart) {
    const prevBlank = line.number === 1 || !doc.line(line.number - 1).text.trim();
    const pre = prevBlank ? '' : '\n';
    view.dispatch({
      changes: { from: line.from, insert: pre + '\n\n' },
      selection: { anchor: line.from + pre.length },
      effects: markOpenLine.of({ afterBreak: false }),
      scrollIntoView: true,
      userEvent: 'input',
    });
    return true;
  }
  if (heading && r.head === line.to && node.name.startsWith('ATX')) {
    const next = line.number < doc.lines ? doc.line(line.number + 1) : null;
    const post = next && next.text.trim() ? '\n' : '';
    view.dispatch({
      changes: { from: line.to, insert: '\n\n' + post },
      selection: { anchor: line.to + 2 },
      effects: markOpenLine.of({ afterBreak: false }),
      scrollIntoView: true,
      userEvent: 'input',
    });
    return true;
  }
  return false;
};

/** Blocks whose text a Backspace or Delete across a gap may run together. */
const JOINABLE = /^(Paragraph|ATXHeading|BulletList|OrderedList|Blockquote)/;

/**
 * Backspace at the start of a paragraph, or Delete at the end of a block,
 * joins the two blocks across the space between them, as a word processor
 * joins two paragraphs. The block below gives up its own marker (`## `,
 * `- `, `> `), so its text runs on rather than its markup turning up as
 * text. Next to a code block, table, diagram or rule it does nothing: joined,
 * a fence or a table row would swallow the text or break.
 */
export function joinAcrossGap(forward: boolean): Command {
  return (view) => {
    const { state } = view;
    const r = state.selection.main;
    if (state.selection.ranges.length > 1 || !r.empty) return false;
    const doc = state.doc;
    const line = doc.lineAt(r.head);
    const gap = forward
      ? r.head === line.to && line.text.trim()
        ? gapAt(state, line.to + 1)
        : null
      : r.head === line.from && line.text.trim() && line.number > 1
        ? gapAt(state, line.from - 1)
        : null;
    if (!gap || (forward ? gap.from !== line.to : gap.to !== line.from)) return false;
    // Nothing below the last block to join.
    if (gap.to === doc.length && !doc.lineAt(gap.to).text.trim()) return true;
    const tree = syntaxTree(state);
    const above = topBlock(tree, gap.from, -1) ?? '';
    const below = topBlock(tree, gap.to, 1) ?? '';
    if (!JOINABLE.test(above) || !JOINABLE.test(below)) return true;
    const target = doc.lineAt(gap.to);
    const strip = forward ? markerEnd(tree, target) : 0;
    view.dispatch({
      changes: { from: gap.from, to: target.from + strip },
      selection: { anchor: gap.from },
      scrollIntoView: true,
      userEvent: forward ? 'delete.forward' : 'delete.backward',
    });
    return true;
  };
}

/**
 * Tab in a paragraph or heading does nothing: an indent there is invisible
 * until it reaches four spaces, when the paragraph turns into a code block.
 * Lists and code keep indenting.
 */
export const tabInProse: Command = (view) => {
  const { state } = view;
  const tree = syntaxTree(state);
  for (const r of state.selection.ranges) {
    for (let n = state.doc.lineAt(r.from).number; n <= state.doc.lineAt(r.to).number; n++) {
      if (inFrontmatter(state, state.doc.line(n))) return false;
      const block = topBlock(tree, state.doc.line(n).from, 1);
      if (block && block !== 'Paragraph' && !HEADING.test(block)) return false;
    }
  }
  return true;
};

/**
 * Keeps a caret the reader moves (a click, Home, an arrow, Cmd+Up) out of a
 * heading's, list item's or quote's own marker, drawn in the margin on the
 * caret's line: typed there, text lands before `- ` or `> ` and breaks the
 * block. Left from the text's start goes on to the line above, the way it
 * would over a bullet in a word processor. And the end of the document, when
 * it is the blank line after the last block, is the end of that block.
 */
const caretPlacement = EditorState.transactionFilter.of((tr) => {
  if (!tr.selection || tr.docChanged || !tr.isUserEvent('select')) return tr;
  const sel = tr.selection;
  if (sel.ranges.length > 1 || !sel.main.empty) return tr;
  const state = tr.startState;
  const doc = state.doc;
  const head = sel.main.head;
  const gap = head === doc.length ? gapAt(state, head) : null;
  if (gap && gap.to === doc.length) return [tr, { selection: { anchor: gap.from } }];
  const line = doc.lineAt(head);
  const end = line.from + markerEnd(syntaxTree(state), line);
  if (head >= end || end === line.from) return tr;
  const prev = state.selection.main.head;
  let anchor = end;
  if (prev === end && head === end - 1 && line.number > 1) {
    const before = doc.lineAt(line.from - 1);
    anchor = before.text.trim() ? before.to : (gapAt(state, before.from)?.from ?? before.to);
  }
  return [tr, { selection: { anchor }, sequential: true }];
});

/**
 * More than one blank line between two blocks draws as one, as in the
 * reading view, which closes them up: the extra lines fold into the first.
 * Not the gap the caret is in, whose lines are what Enter just opened.
 */
const foldExtraBlanks = EditorView.decorations.compute(
  ['doc', 'selection', blockGapField],
  (state) => {
    const set = state.field(blockGapField, false);
    if (!set) return Decoration.none;
    const doc = state.doc;
    const head = state.selection.main.head;
    const folds: Range<Decoration>[] = [];
    set.between(0, doc.length, (from, to) => {
      if (from < head && head <= to && (head < to || to === doc.length)) return;
      const first = doc.lineAt(from).number + 1;
      const last =
        to === doc.length && !doc.lineAt(to).text.trim()
          ? doc.lineAt(to).number
          : doc.lineAt(to).number - 1;
      if (last > first)
        folds.push(Decoration.replace({}).range(doc.line(first).to, doc.line(last).to));
    });
    return Decoration.set(folds);
  },
);

/** The gap model: the field, its atomic ranges and folds, the click that
 *  lands in one, and the caret kept out of block markers. */
export function blockGapNav() {
  return [
    openLineField,
    blockGapField,
    blockGapAtoms,
    foldExtraBlanks,
    gapClick,
    caretPlacement,
    tidyOnLeave,
  ];
}
