import {
  EditorSelection,
  EditorState,
  StateEffect,
  StateField,
  type Line,
  type Range,
  type Text,
} from '@codemirror/state';
import { Decoration, EditorView, type Command, type DecorationSet } from '@codemirror/view';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import { invertedEffects } from '@codemirror/commands';
import type { SyntaxNode, Tree } from '@lezer/common';
import { isBlank, leadingBlanks } from './blank';
import {
  frontmatterLines,
  markOpenLine,
  openLine,
  openLineField,
  openLineRecord,
  openLineUndo,
  type OpenLineRecord,
} from './richMarkdown';
import { blockWidgetsField } from './blockWidgets';
import { anchorRewrite } from './comments';
import { codeStarts, fenceAt } from './nestedBlocks';
import { type HiddenComment, hiddenComments } from './hiddenComments';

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

/** The markers that open a block's first line: quote and list (with a task
 *  box) marks in any nesting, then a heading's. Nothing after a heading's
 *  mark is a marker: `## 1. Introduction` keeps its number. */
const BLOCK_MARKER =
  /^(?:[ \t]*(?:>|[-*+]|\d{1,9}[.)])(?: (?:\[[ xX]\] )?|$))*(?:[ \t]*#{1,6}(?: |$))?/;

/** A list item's line with its marker and no text. */
const BARE_ITEM = /^[ \t>]*(?:[-*+]|\d{1,9}[.)])[ \t]*$/;
/** The text alone could be a heading's underline or a line of code. */
const isBareItem = (state: EditorState, line: Line): boolean =>
  BARE_ITEM.test(line.text) &&
  syntaxTree(state).resolveInner(line.from + line.text.trimEnd().length, -1).name === 'ListMark';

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
      // An item with nothing but its marker may be drawn with no height, over
      // the list it holds: the keys stop there all the same.
      const beside = here.number + (forward ? 1 : -1);
      if (!gap && beside >= 1 && beside <= doc.lines && isBareItem(state, doc.line(beside))) {
        view.dispatch({
          selection: { anchor: doc.line(beside).to },
          scrollIntoView: true,
          userEvent: 'select',
        });
        return true;
      }
      if (!gap || (forward ? gap.from !== here.to : gap.to !== here.from)) return false;
    }
    // Below the last block there is no line to go to: stay at its end.
    if (forward && gap.to === doc.length && isBlank(doc.lineAt(gap.to).text)) {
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
    if (forward && gap.to === doc.length && isBlank(doc.lineAt(gap.to).text)) return null;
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
  const last = gap.to === doc.length && isBlank(doc.lineAt(gap.to).text);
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
    const gap = gapAt(state, range.head);
    // A line a key just opened goes the way it came: the key is undone
    // exactly, so nothing that was there before changes.
    const undo = openLineUndo(state);
    if (undo) {
      // Back where the caret was before the key; from a block's start
      // Backspace goes on to the end of the block above, and from a block's
      // end Delete to the start of the block below, as from any empty line.
      let anchor = undo.before;
      if (gap) {
        const doc = undo.changes.apply(state.doc);
        const at = doc.lineAt(anchor);
        const marker = BLOCK_MARKER.exec(at.text)?.[0].length ?? 0;
        const filled = !isBlank(at.text);
        const step = forward
          ? !filled || anchor >= at.to
          : filled && anchor <= at.from + Math.min(marker, at.length);
        let n = at.number + (forward ? 1 : -1);
        while (step && n >= 1 && n <= doc.lines && isBlank(doc.line(n).text)) n += forward ? 1 : -1;
        if (step && n >= 1 && n <= doc.lines) {
          const t = doc.line(n);
          anchor = forward
            ? t.from + Math.min(BLOCK_MARKER.exec(t.text)?.[0].length ?? 0, t.length)
            : t.to;
        }
      }
      view.dispatch({
        changes: undo.changes,
        selection: { anchor },
        effects: tidied(state),
        scrollIntoView: true,
        annotations: anchorRewrite.of(true),
        userEvent: forward ? 'delete.forward' : 'delete.backward',
      });
      return true;
    }
    if (!isBlank(line.text) || !gap) return false;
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
 * Tidies the open line now (the editor losing focus, edit mode ending): the
 * key that opened it is undone exactly (openLineUndo). The change already
 * carries any comment marker it restores, so the comment filters leave it be.
 */
export function tidyOpenLine(view: EditorView): void {
  const undo = openLineUndo(view.state);
  if (undo)
    view.dispatch({
      changes: undo.changes,
      effects: tidied(view.state),
      userEvent: 'delete',
      annotations: anchorRewrite.of(true),
    });
}

/** Marks a change that tidied the open line, so undoing it records the line
 *  again (openLineHistory) and leaving it a second time tidies it too. */
const tidiedOpenLine = StateEffect.define<OpenLineRecord>();

function tidied(state: EditorState): StateEffect<OpenLineRecord>[] {
  const rec = state.field(openLineField, false);
  if (!rec) return [];
  const { afterBreak, undo, after, before, caret } = rec;
  return [tidiedOpenLine.of({ afterBreak, undo, after, before, caret })];
}

/**
 * The caret leaving the open line by any move (a click, an arrow key) tidies
 * it in the same step. A move that also edits the document leaves it to that
 * edit.
 */
const tidyOnLeave = EditorState.transactionFilter.of((tr) => {
  if (!tr.selection || tr.docChanged || !tr.isUserEvent('select')) return tr;
  const start = tr.startState;
  const undo = openLineUndo(start);
  if (!undo) return tr;
  const line = start.doc.lineAt(start.selection.main.head);
  const sel = tr.selection;
  const head = sel.main.head;
  if (sel.ranges.length === 1 && head >= line.from && head <= line.to) return tr;
  return [
    tr,
    { changes: undo.changes, effects: tidied(start), annotations: anchorRewrite.of(true) },
  ];
});

/**
 * Undo and redo keep the open line's record, which the history does not: the
 * undo of the key carries it, and so does the redo of that undo, which
 * records it again if it leaves the document the key left. Typing grouped
 * with the key may come back too: the record waits, and the line counts as
 * open again once that is deleted. The caret before the key comes with it.
 */
const openLineHistory = invertedEffects.of((tr) => {
  const out: StateEffect<OpenLineRecord>[] = [];
  for (const e of tr.effects) {
    if (e.is(openLineRecord) || e.is(tidiedOpenLine)) out.push(openLineRecord.of(e.value));
    else if (e.is(markOpenLine)) {
      const rec = tr.state.field(openLineField, false);
      if (rec)
        out.push(
          openLineRecord.of({
            afterBreak: rec.afterBreak,
            undo: rec.undo,
            after: rec.after,
            before: rec.before,
            caret: rec.caret,
          }),
        );
    }
  }
  return out;
});

/** How far the block marker opening `line` runs (`## `, `- `, `> `, `1. `),
 *  or its indent, for a line of a heading, list or quote; 0 for any other
 *  line. */
function markerEnd(doc: Text, tree: Tree, line: Line): number {
  const block = topBlock(tree, textStart(line), 1);
  if (!block || !/^(ATXHeading|BulletList|OrderedList|Blockquote|FencedCode)/.test(block)) return 0;
  // Code in a list or a quote starts past the indent it hides, whatever its
  // own text looks like. The fence that opens an item is after a marker.
  const fence = fenceAt(tree, line);
  if (fence && doc.lineAt(fence.from).number < line.number)
    return (codeStarts(doc, fence).get(line.number) ?? line.from) - line.from;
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
  if (isBlank(line.text)) return !!gapAt(state, r.head);
  const tree = syntaxTree(state);
  const node = topNode(tree, line.from, 1);
  if (!node || doc.lineAt(node.from).number !== line.number) return false;
  const heading = HEADING.test(node.name);
  if (!heading && node.name !== 'Paragraph') return false;
  const textStart =
    line.from + (heading ? markerEnd(doc, tree, line) : /^[ \t]*/.exec(line.text)![0].length);
  if (r.head === textStart) {
    const prevBlank = line.number === 1 || isBlank(doc.line(line.number - 1).text);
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
    const post = next && !isBlank(next.text) ? '\n' : '';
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

/** Blocks whose lines must not take text run onto them, at any depth. */
const NO_JOIN =
  /^(FencedCode|CodeBlock|Table|HTMLBlock|HorizontalRule|SetextHeading|LinkReference|CommentBlock|ProcessingInstructionBlock)/;

/** The one of those blocks `pos` is inside, nested in a list or quote too. */
function leafAt(tree: Tree, pos: number, side: -1 | 1): SyntaxNode | null {
  for (let n: SyntaxNode | null = tree.resolveInner(pos, side); n; n = n.parent)
    if (NO_JOIN.test(n.name)) return n;
  return null;
}
const inLeaf = (tree: Tree, pos: number, side: -1 | 1) => !!leafAt(tree, pos, side);

/** A line's first character past its indent, where its block's node starts. */
const textStart = (line: Line) => line.from + (line.text.length - line.text.trimStart().length);
/** A line's last character before any trailing spaces. */
const lineEnd = (line: Line) => line.from + line.text.trimEnd().length;

/** The comment the reading view hides that has line `n` to itself, if any. */
function hiddenBlockOn(state: EditorState, n: number): HiddenComment | null {
  return hiddenComments(state).find((h) => h.lines.includes(n)) ?? null;
}

/**
 * Backspace or Delete toward a comment the reading view hides, from the
 * block beside it, goes to the comment instead, which the caret reveals:
 * joined, the text would run onto a comment line the reader cannot see, and
 * doing nothing would leave them guessing why. The caret lands on the
 * comment's far side, where the same key pressed again (or held) meets the
 * block beyond and does nothing, never on a delimiter it would break.
 */
function stepToHidden(view: EditorView, h: HiddenComment, forward: boolean): true {
  view.dispatch({
    selection: { anchor: forward ? h.to : h.from },
    scrollIntoView: true,
    userEvent: 'select',
  });
  return true;
}

/**
 * Backspace at the start of a paragraph, or Delete at the end of a block,
 * joins the two blocks across the space between them, as a word processor
 * joins two paragraphs. The block below gives up its own marker (`## `,
 * `- `, `> `), so its text runs on rather than its markup turning up as
 * text. Next to a code block, table, diagram or rule it does nothing: joined,
 * a fence or a table row would swallow the text or break. Toward a comment
 * the reading view hides, it goes to the comment (stepToHidden).
 */
export function joinAcrossGap(forward: boolean): Command {
  return (view) => {
    const { state } = view;
    const r = state.selection.main;
    if (state.selection.ranges.length > 1 || !r.empty) return false;
    const doc = state.doc;
    const line = doc.lineAt(r.head);
    if (line.text === '') return false;
    if (forward ? r.head !== line.to : r.head !== line.from || line.number === 1) return false;
    // Frontmatter is not markdown: inside it the keys are a code editor's,
    // but nothing joins onto or across one of its delimiter lines: not the
    // spaces of a blank line next to one either, which would indent it (#366).
    const fm = frontmatterLines(doc);
    if (isBlank(line.text)) {
      const next = forward ? line.number + 1 : line.number - 1;
      return !!fm && (next === fm.from || next === fm.to);
    }
    let upperNo = forward ? line.number : line.number - 1;
    while (!forward && upperNo > 1 && isBlank(doc.line(upperNo).text)) upperNo--;
    if (fm && upperNo >= fm.from && upperNo <= fm.to) {
      const lowerNo = forward ? line.number + 1 : line.number;
      return (
        upperNo === fm.to ||
        (forward ? line.number : line.number - 1) === fm.from ||
        lowerNo === fm.to
      );
    }
    const tree = syntaxTree(state);
    let gap = forward ? gapAt(state, line.to + 1) : gapAt(state, line.from - 1);
    if (gap && (forward ? gap.from !== line.to : gap.to !== line.from)) gap = null;
    if (!gap) {
      // Two blocks that touch, with no blank line between, follow the same
      // rules over the bare line break: left to the plain commands, a fence
      // or a list marker would run onto the line above.
      if (forward && line.number === doc.lines) return false;
      const upper = forward ? line : doc.line(line.number - 1);
      const lower = forward ? doc.line(line.number + 1) : line;
      if (isBlank(upper.text) || isBlank(lower.text)) return false;
      const hidden = hiddenBlockOn(state, forward ? lower.number : upper.number);
      if (hidden) return stepToHidden(view, hidden, forward);
      const a = topNode(tree, lineEnd(upper), -1);
      const b = topNode(tree, textStart(lower), 1);
      if (!a || !b) return false;
      if (a.from === b.from) {
        // Lines of one list or quote: the editor's own keys, unless one of
        // them is code, a table or a rule nested in it and the other is not
        // that same block (a fence would take the next line in).
        const x = leafAt(tree, lineEnd(upper), -1);
        const y = leafAt(tree, lower.from + markerEnd(doc, tree, lower), 1);
        return !!(x || y) && x?.from !== y?.from;
      }
      gap = { from: upper.to, to: lower.from };
    }
    // Nothing below the last block to join.
    if (gap.to === doc.length && isBlank(doc.lineAt(gap.to).text)) return true;
    const target = doc.lineAt(gap.to);
    const hidden = hiddenBlockOn(state, forward ? target.number : doc.lineAt(gap.from).number);
    if (hidden) return stepToHidden(view, hidden, forward);
    const end = lineEnd(doc.lineAt(gap.from));
    const above = topBlock(tree, end, -1) ?? '';
    const below = topBlock(tree, textStart(target), 1) ?? '';
    if (!JOINABLE.test(above) || !JOINABLE.test(below)) return true;
    // Nor code, a table or a rule inside a list or quote either side.
    const marker = markerEnd(doc, tree, target);
    const rest = target.text.slice(marker);
    const textAt = target.from + marker + (rest.length - rest.trimStart().length);
    if (inLeaf(tree, end, -1) || inLeaf(tree, textAt, 1) || inLeaf(tree, lineEnd(target), -1))
      return true;
    const strip = forward ? marker : 0;
    const changes = [{ from: gap.from, to: target.from + strip, insert: '' }];
    // A list gives up only its first item. The rest stays a list with a blank
    // line above it: some lists (one numbered from 2, say) cannot start
    // right under a paragraph, and would run into it as text.
    const list = /List$/.test(below) ? topNode(tree, gap.to, 1) : null;
    const second = list?.firstChild?.nextSibling;
    if (second?.name === 'ListItem') {
      const at = doc.lineAt(second.from);
      if (!isBlank(doc.line(at.number - 1).text))
        changes.push({ from: at.from, to: at.from, insert: '\n' });
    }
    view.dispatch({
      changes,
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
  let line = doc.lineAt(head);
  // Nor on the blank lines above the first block, which are not drawn.
  const blanks = isBlank(line.text) && openLine(state)?.line.number !== line.number;
  const lead = blanks ? leadingBlanks(doc) : 0;
  const above = line.number <= lead;
  if (above) {
    line = doc.line(lead + 1);
    // A caret at the start of a table, a diagram or an image would open its
    // source, so it stays on the blank line, which opens to type into.
    let drawn = false;
    state.field(blockWidgetsField, false)?.between(line.from, line.from, () => {
      drawn = true;
    });
    if (drawn) return tr;
  }
  const end = line.from + markerEnd(doc, syntaxTree(state), line);
  if (above) return [tr, { selection: { anchor: end }, sequential: true }];
  if (head >= end || end === line.from) return tr;
  const prev = state.selection.main.head;
  let anchor = end;
  if (prev === end && head === end - 1 && line.number > 1) {
    const before = doc.lineAt(line.from - 1);
    anchor = !isBlank(before.text) ? before.to : (gapAt(state, before.from)?.from ?? before.to);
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
        to === doc.length && isBlank(doc.lineAt(to).text)
          ? doc.lineAt(to).number
          : doc.lineAt(to).number - 1;
      if (last > first)
        folds.push(Decoration.replace({}).range(doc.line(first).to, doc.line(last).to));
    });
    return Decoration.set(folds);
  },
);

/** Two or more blank lines, with the line break above them. */
const BLANK_RUN = /\n(?:[ \t]*\n){2,}/g;

/**
 * The extra blank lines inside a list, each run of them after its first. The
 * reading view closes those up as well, and the first draws the whole gap.
 * (Not the blank lines of code in an item, which are its text.)
 */
function listBlanks(state: EditorState): DecorationSet {
  const tree = ensureSyntaxTree(state, state.doc.length, 50) ?? syntaxTree(state);
  const out: Range<Decoration>[] = [];
  for (let n = tree.topNode.firstChild; n; n = n.nextSibling) {
    if (!/List$/.test(n.name)) continue;
    const text = state.sliceDoc(n.from, n.to);
    for (const m of text.matchAll(BLANK_RUN)) {
      const first = n.from + m.index + 1;
      if (inLeaf(tree, first, 1)) continue;
      const from = first + m[0].indexOf('\n', 1) - 1;
      out.push(Decoration.replace({}).range(from, first + m[0].length - 2));
    }
  }
  return Decoration.set(out);
}

const listBlankField = StateField.define<DecorationSet>({
  create: listBlanks,
  update: (value, tr) =>
    tr.docChanged || syntaxTree(tr.startState) !== syntaxTree(tr.state)
      ? listBlanks(tr.state)
      : value,
});

/** All of them but the run the caret is in, and those below a line a key just
 *  opened: that one is text in waiting, so the line under it draws the gap. */
function foldedListBlanks(state: EditorState): DecorationSet {
  const set = state.field(listBlankField, false);
  if (!set?.size) return Decoration.none;
  const { from, to } = state.selection.main;
  const open = openLine(state)?.line;
  const add: Range<Decoration>[] = [];
  const filter = (a: number, b: number) => {
    if (open?.to === a) {
      const gap = state.doc.lineAt(a + 1);
      if (gap.to < b) add.push(Decoration.replace({}).range(gap.to, b));
      return false;
    }
    return !(a < to && from <= b);
  };
  const kept = set.update({ filter });
  return add.length ? kept.update({ add }) : kept;
}

/** Folded, and stepped over: the caret would open them on its way past. */
const foldListBlanks = () => [
  listBlankField,
  EditorView.decorations.compute(['selection', listBlankField, openLineField], foldedListBlanks),
  EditorView.atomicRanges.of((view) => foldedListBlanks(view.state)),
];

/** The gap model: the field, its atomic ranges and folds, the click that
 *  lands in one, and the caret kept out of block markers. */
export function blockGapNav() {
  return [
    openLineField,
    blockGapField,
    blockGapAtoms,
    foldExtraBlanks,
    foldListBlanks(),
    gapClick,
    caretPlacement,
    tidyOnLeave,
    openLineHistory,
  ];
}
