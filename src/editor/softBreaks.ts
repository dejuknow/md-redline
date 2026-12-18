import {
  ChangeSet,
  EditorState,
  Prec,
  StateField,
  type Extension,
  type Range,
  type Transaction,
} from '@codemirror/state';
import {
  Decoration,
  EditorView,
  WidgetType,
  keymap,
  type DecorationSet,
  type Command,
} from '@codemirror/view';
import { ensureSyntaxTree, syntaxTree, type Language } from '@codemirror/language';
import { insertNewlineContinueMarkup } from '@codemirror/lang-markdown';
import { insertNewlineAndIndent } from '@codemirror/commands';
import type { SyntaxNode, Tree } from '@lezer/common';
import { richContext } from './blockWidgets';
import { diffConfig, diffRows } from './diffOverlay';
import { HARD_BREAK, frontmatterLines, markOpenLine } from './richMarkdown';
import {
  TAKES_NEXT_LINE,
  blockGapNav,
  deleteEmptyLine,
  enterKey,
  joinAcrossGap,
  moveOverGap,
  tabInProse,
  topBlock,
} from './blockGaps';

/**
 * Soft line breaks, drawn the way the reading view draws them.
 *
 * With "Keep line breaks" off (the default), the reading view follows
 * CommonMark: a single newline inside a paragraph is a space, so a paragraph
 * the file wraps at a fixed width flows as one paragraph. The editor is line
 * based and would draw every source line as a line of its own, so a wrapped
 * file reflowed on the switch. Here each such newline, with the continuation
 * line's indent or quote marks, is replaced by one space, which joins the
 * two lines into one visual line. Line breaks that the reading view keeps (a
 * hard break: two trailing spaces or a backslash) are left alone, and with
 * "Keep line breaks" on nothing is joined, since the reading view then draws
 * every newline as a break too.
 */

/** One of mdr's own markers, whole, on one line. */
const MARKER = /<!-- @comment\{[^\n]*?\} -->/y;

/** Text that starts a block of its own: a list item, heading, quote, fence
 *  or rule. */
const BLOCK_START =
  /^[ \t]*(?:[-*+](?:[ \t]|$)|\d{1,9}[.)](?:[ \t]|$)|#{1,6}(?:[ \t]|$)|>|```|~~~|(?:[-*_][ \t]*){3,}$)/;

/**
 * A line (from `pos`) that is one or more of mdr's markers and then text:
 * where the parser puts a marker for a comment anchored at the start of a
 * wrapped line. The reading view strips markers before it renders, so for it
 * that line is plain paragraph text. Not when the text after the markers
 * starts a block (a marker glued to a list item by a Backspace): the reading
 * view reads that as the block, and the editor moves such markers past the
 * block's syntax as it opens (moveGluedMarkers in comments.ts).
 */
function markerThenText(text: string, pos: number): boolean {
  let at = pos;
  for (;;) {
    MARKER.lastIndex = at;
    const m = MARKER.exec(text);
    if (!m) break;
    at = MARKER.lastIndex;
  }
  const rest = text.slice(at);
  return at > pos && /\S/.test(rest) && !BLOCK_START.test(rest);
}

interface LineLike {
  text: string;
  pos: number;
}
type BlockFn = (cx: unknown, line: LineLike) => boolean | null;
type EndLeafFn = (cx: unknown, line: LineLike, leaf: unknown) => boolean;
interface ParserInternals {
  blockParsers: (BlockFn | undefined)[];
  blockNames: string[];
  endLeafBlock: EndLeafFn[];
}

/**
 * Keeps a line that starts with a marker followed by text inside its
 * paragraph. CommonMark lets an HTML comment start a block and interrupt a
 * paragraph, so without this the editor's parser splits the paragraph at the
 * marker and treats the rest of the line as raw HTML (no bold, no links, and
 * a line break the reading view does not have). The parser keeps its block
 * parsers and paragraph-ending tests in arrays; the HTML block entries are
 * wrapped in place. The seventh paragraph-ending test is the HTML one in
 * @lezer/markdown's defaults (a unit test pins this).
 */
export function keepMarkerLinesInParagraphs(language: Language): void {
  const parser = language.parser as unknown as ParserInternals;
  const html = parser.blockNames.indexOf('HTMLBlock');
  const parse = parser.blockParsers[html];
  if (parse && !(parse as { mdrWrapped?: boolean }).mdrWrapped) {
    const wrapped: BlockFn = (cx, line) =>
      markerThenText(line.text, line.pos) ? false : parse(cx, line);
    (wrapped as { mdrWrapped?: boolean }).mdrWrapped = true;
    parser.blockParsers[html] = wrapped;
  }
  const end = parser.endLeafBlock[6];
  if (end && !(end as { mdrWrapped?: boolean }).mdrWrapped) {
    const wrapped: EndLeafFn = (cx, line, leaf) =>
      markerThenText(line.text, line.pos) ? false : end(cx, line, leaf);
    (wrapped as { mdrWrapped?: boolean }).mdrWrapped = true;
    parser.endLeafBlock[6] = wrapped;
  }
}

class SoftBreakWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const span = document.createElement('span');
    span.className = 'cm-md-soft-break';
    span.textContent = ' ';
    return span;
  }
  ignoreEvent() {
    return false;
  }
}

const softBreakDeco = Decoration.replace({ widget: new SoftBreakWidget() });

function inQuote(node: SyntaxNode): boolean {
  for (let p: SyntaxNode | null = node.parent; p; p = p.parent)
    if (p.name === 'Blockquote') return true;
  return false;
}

/** Where a continuation line's text starts: after its last quote mark (the
 *  parsed ones, not a literal `>` in the text) and the space after it. */
function textStart(
  tree: Tree,
  doc: EditorState['doc'],
  lineFrom: number,
  lineTo: number,
  quoted: boolean,
): number {
  let at = lineFrom;
  if (quoted) {
    tree.iterate({
      from: lineFrom,
      to: lineTo,
      enter: (c) => {
        if (c.name === 'QuoteMark' && c.from >= lineFrom && c.to <= lineTo) at = Math.max(at, c.to);
      },
    });
  }
  while (at < lineTo && /[ \t]/.test(doc.sliceString(at, at + 1))) at++;
  return at;
}

/** The [from, to) ranges that draw as one space: each soft break's newline,
 *  the spaces before it and the next line's indent or quote marks. */
export function softBreakRanges(state: EditorState): { from: number; to: number }[] {
  if (state.facet(richContext).keepLineBreaks) return [];
  const doc = state.doc;
  const tree = ensureSyntaxTree(state, doc.length, 50) ?? syntaxTree(state);
  // Frontmatter is YAML, each line its own key, whatever the parser makes
  // of it.
  const fm = frontmatterLines(doc);
  const fmEnd = fm ? doc.line(fm.to).to : -1;
  // The diff overlay marks a changed line at its start and draws removed
  // text before a line's start; a join would hide both, so those lines stay
  // lines of their own while the diff shows.
  const diff = state.facet(diffConfig);
  const rowStarts = diff ? new Set(diffRows(state, diff).map((r) => r.pos)) : null;
  const out: { from: number; to: number }[] = [];
  tree.iterate({
    enter: (n) => {
      if (n.name !== 'Paragraph' && n.name !== 'Task') return true;
      if (n.from <= fmEnd) return false;
      const first = doc.lineAt(n.from);
      const last = doc.lineAt(n.to);
      if (first.number === last.number) return false;
      // A hard break can sit inside emphasis or a link, not only directly
      // in the paragraph.
      const hard = new Set<number>();
      tree.iterate({
        from: n.from,
        to: n.to,
        enter: (c) => {
          if (c.name === 'HardBreak') hard.add(doc.lineAt(c.from).number);
        },
      });
      const quoted = inQuote(n.node);
      for (let ln = first.number; ln < last.number; ln++) {
        if (hard.has(ln)) continue;
        const line = doc.line(ln);
        const next = doc.line(ln + 1);
        if (rowStarts?.has(next.from)) continue;
        let from = line.to;
        while (from > line.from && /[ \t]/.test(doc.sliceString(from - 1, from))) from--;
        const to = textStart(tree, doc, next.from, next.to, quoted);
        // A line of nothing but its prefix would not be in the paragraph.
        if (to >= next.to || from <= line.from) continue;
        out.push({ from, to });
      }
      return false;
    },
  });
  return out;
}

function build(state: EditorState): DecorationSet {
  const ranges: Range<Decoration>[] = softBreakRanges(state).map(({ from, to }) =>
    softBreakDeco.range(from, to),
  );
  return Decoration.set(ranges, true);
}

/** A StateField: CodeMirror takes decorations that replace a line break only
 *  from a field, not from a view plugin. */
const softBreakField = StateField.define<DecorationSet>({
  create: build,
  update(value, tr) {
    if (
      tr.docChanged ||
      syntaxTree(tr.startState) !== syntaxTree(tr.state) ||
      tr.startState.facet(diffConfig) !== tr.state.facet(diffConfig) ||
      tr.startState.facet(richContext).keepLineBreaks !== tr.state.facet(richContext).keepLineBreaks
    )
      return build(tr.state);
    return value;
  },
  provide: (f) => [
    EditorView.decorations.from(f),
    EditorView.atomicRanges.of((v) => v.state.field(f)),
  ],
});

/**
 * Line numbers drawn as part of the line before them (a soft break joined
 * them). The editor's block spacing skips these lines: the block they belong
 * to ends where the visual line does.
 */
export function joinedLines(state: EditorState): Set<number> {
  const out = new Set<number>();
  const set = state.field(softBreakField, false);
  if (!set) return out;
  set.between(0, state.doc.length, (_from, to) => {
    out.add(state.doc.lineAt(to).number);
  });
  return out;
}

function inParagraph(state: EditorState, pos: number): boolean {
  const fm = frontmatterLines(state.doc);
  if (fm && pos <= state.doc.line(fm.to).to) return false;
  for (let n: SyntaxNode | null = syntaxTree(state).resolveInner(pos, -1); n; n = n.parent) {
    if (n.name === 'Paragraph' || n.name === 'Task') return true;
  }
  return false;
}

/** The join the caret is at, if any: right before it or right after it. */
function joinAt(state: EditorState, pos: number): { from: number; to: number } | null {
  let hit: { from: number; to: number } | null = null;
  state.field(softBreakField, false)?.between(pos, pos, (from, to) => {
    if (from === pos || to === pos) hit = { from, to };
  });
  return hit;
}

/**
 * Enter inside a paragraph. A plain newline there would be a soft break,
 * which draws as a space, so pressing Enter would seem to do nothing. When
 * the line Enter leaves the caret on would continue the paragraph (only its
 * indent or quote marks before the caret), a blank line of the same prefix
 * goes in before it, starting a new paragraph, which is what the reading view
 * shows for a line of its own. Lists and the rest keep the markdown keymap's
 * own behaviour. Enter at a join splits there, and Enter over a selection
 * takes the selection out first, so the markdown keymap sees a caret.
 *
 * Each step is its own transaction, built without dispatching so the comment
 * filters see it as they would see the edit typed (the anchor of a comment
 * the edit lands in is rewritten to match), and the steps are dispatched as
 * one, unfiltered since they were filtered already: one undo step.
 */
export const insertParagraphBreak: Command = (view) => {
  const start = view.state;
  // Dispatched unfiltered below, so the read-only filter would not see it.
  if (start.readOnly) return false;
  if (start.facet(richContext).keepLineBreaks) return false;
  const sel = start.selection.main;
  if (start.selection.ranges.length > 1 || !inParagraph(start, sel.head)) return false;
  let state = start;
  let changes = ChangeSet.empty(start.doc.length);
  const step = (tr: Transaction) => {
    changes = changes.compose(tr.changes);
    state = tr.state;
  };
  const cut = sel.empty ? joinAt(start, sel.head) : sel;
  if (cut) {
    const tr = state.update({
      changes: { from: cut.from, to: cut.to },
      selection: { anchor: cut.from },
    });
    // A cut the comment filters refuse (half a marker): Enter does nothing.
    if (!tr.docChanged) return true;
    step(tr);
  }
  let captured: Transaction | null = null;
  const capture = { state, dispatch: (t: Transaction) => (captured = t) };
  if (!insertNewlineContinueMarkup(capture) && !insertNewlineAndIndent(capture)) return false;
  const done = captured as Transaction | null;
  if (!done) return false;
  step(done);
  const head = state.selection.main.head;
  const line = state.doc.lineAt(head);
  const before = state.sliceDoc(line.from, head);
  const prevLine = line.number > 1 ? state.doc.line(line.number - 1) : null;
  if (/^[ \t>]*$/.test(before) && prevLine && /\S/.test(prevLine.text.replace(/^[ \t>]*/, ''))) {
    const blank = before.replace(/[ \t]+$/, '');
    step(
      state.update({
        changes: { from: line.from, insert: blank + '\n' },
        selection: { anchor: head + blank.length + 1 },
      }),
    );
  }
  view.dispatch({
    changes,
    selection: state.selection,
    effects: markOpenLine.of({ afterBreak: false }),
    filter: false,
    scrollIntoView: true,
    userEvent: 'input',
  });
  return true;
};

/**
 * Backspace or Delete at a join removes the join, the space it draws as,
 * joining the words around it. Backward, that is also so from right after
 * comment markers at the start of the joined line: the markers stay. Run
 * ahead of the rich editor's own marker deletion, which would otherwise take
 * a joined line's hidden quote marks, a change the page would not show, or
 * stop at the comment marker.
 */
export function deleteSoftBreak(view: EditorView, forward: boolean): boolean {
  const { state } = view;
  const main = state.selection.main;
  if (!main.empty) return false;
  const set = state.field(softBreakField, false);
  if (!set) return false;
  const pos = main.head;
  let hit: { from: number; to: number } | null = null;
  const lineFrom = state.doc.lineAt(pos).from;
  set.between(forward ? pos : lineFrom, pos, (from, to) => {
    if (forward ? from === pos : to === pos || onlyMarkers(state.sliceDoc(to, pos)))
      hit = { from, to };
  });
  if (!hit) return false;
  const { from, to } = hit;
  view.dispatch({
    changes: { from, to },
    selection: { anchor: forward ? from : pos - (to - from) },
    userEvent: forward ? 'delete.forward' : 'delete.backward',
  });
  return true;
}

function onlyMarkers(text: string): boolean {
  if (!text) return false;
  let at = 0;
  for (;;) {
    MARKER.lastIndex = at;
    if (!MARKER.exec(text)) break;
    at = MARKER.lastIndex;
  }
  return at === text.length;
}

/**
 * Typing on the blank line between two blocks starts a paragraph of its own.
 * The editor draws that blank line as the gap between the blocks, so text
 * typed there reads as a new paragraph; in the markdown it would be one more
 * line of the paragraph above (or join the one below), and the next draw
 * would fold it into that paragraph. So the first keystroke on such a line
 * also adds the blank line(s) that keep it apart, on the side(s) that would
 * take it in, in the same transaction (one undo step). Only for typing, only
 * between top-level blocks (a blank line inside a list, quote or code block
 * is the block's own), and only while soft breaks are joined. A keystroke
 * composed by an input method is left alone: changing the document under a
 * composition breaks it.
 */
const separateTyping = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged || !tr.isUserEvent('input.type') || tr.isUserEvent('input.type.compose'))
    return tr;
  const start = tr.startState;
  if (start.facet(richContext).keepLineBreaks || start.selection.ranges.length > 1) return tr;
  let edit: { from: number; to: number; text: string } | null = null;
  let count = 0;
  tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    count++;
    edit = { from: fromA, to: toA, text: inserted.toString() };
  });
  const e = edit as { from: number; to: number; text: string } | null;
  if (count !== 1 || !e || e.from !== e.to || !/\S/.test(e.text) || e.text.includes('\n'))
    return tr;
  const doc = start.doc;
  const line = doc.lineAt(e.from);
  if (line.text.trim() !== '' || line.number === 1) return tr;
  const fm = frontmatterLines(doc);
  if (fm && line.number <= fm.to) return tr;
  const tree = ensureSyntaxTree(start, line.to, 50) ?? syntaxTree(start);
  if (topBlock(tree, line.from, 1) !== null) return tr;
  const prev = doc.line(line.number - 1);
  const next = line.number < doc.lines ? doc.line(line.number + 1) : null;
  // After a line break (Shift+Enter) the line is meant to continue the block.
  const before =
    prev.text.trim() !== '' &&
    !HARD_BREAK.test(prev.text) &&
    TAKES_NEXT_LINE.has(topBlock(tree, prev.to, -1) ?? '')
      ? '\n'
      : '';
  const after =
    next && next.text.trim() !== '' && topBlock(tree, next.from, 1) === 'Paragraph' ? '\n' : '';
  if (!before && !after) return tr;
  return {
    changes: { from: line.from, to: line.to, insert: before + e.text + after },
    selection: { anchor: line.from + before.length + e.text.length },
    userEvent: 'input.type',
    scrollIntoView: true,
  };
});

/**
 * Shift+Enter in a paragraph, list item or quote breaks the line without
 * starting a new paragraph, the way it does in a word processor: two spaces
 * and a newline (markdown's hard line break, which the reading view draws as
 * a line break), then the prefix that keeps the next line in the block (the
 * quote marks, or a list item's indent). A plain newline there would be a
 * soft break, drawn as a space. With Keep line breaks on, a plain newline
 * already breaks the line, so the default stands. At a paragraph's start, in
 * a heading or in code it is Enter.
 */
export const insertLineBreak: Command = (view) => {
  const { state } = view;
  if (state.facet(richContext).keepLineBreaks) return false;
  const sel = state.selection.main;
  if (state.selection.ranges.length > 1 || !inParagraph(state, sel.from)) return false;
  const line = state.doc.lineAt(sel.from);
  if (state.doc.lineAt(sel.to).number !== line.number) return false;
  const prefix = /^[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?)?/.exec(line.text)![0];
  const cont = prefix.replace(/[-*+]|\d{1,9}[.)]|\[[ xX]\]/g, (m) => ' '.repeat(m.length));
  // At a join (a hard-wrapped line drawn as one), the join itself becomes
  // the line break: a break added beside it would leave an empty line there,
  // which ends the paragraph.
  const join = sel.empty ? joinAt(state, sel.head) : null;
  if (join) {
    const lead = state.doc.lineAt(join.from);
    const trail = /[ \t]*$/.exec(state.sliceDoc(lead.from, join.from))![0].length;
    const text = state.sliceDoc(join.from, join.to).replace(/^\n/, '');
    const insert = '  \n' + (text.trim() ? text : cont);
    view.dispatch({
      changes: { from: join.from - trail, to: join.to, insert },
      selection: { anchor: join.from - trail + insert.length },
      scrollIntoView: true,
      userEvent: 'input',
    });
    return true;
  }
  const before = state.sliceDoc(line.from + prefix.length, sel.from);
  if (!before.trim()) return false;
  const from = sel.from - (/[ \t]*$/.exec(before)?.[0].length ?? 0);
  const insert = '  \n' + cont;
  view.dispatch({
    changes: { from, to: sel.to, insert },
    selection: { anchor: from + insert.length },
    effects: markOpenLine.of({ afterBreak: true }),
    scrollIntoView: true,
    userEvent: 'input',
  });
  return true;
};

export function softBreaks(): Extension {
  return [
    softBreakField,
    blockGapNav(),
    separateTyping,
    Prec.highest(
      keymap.of([
        { key: 'Enter', run: enterKey },
        { key: 'Enter', run: insertParagraphBreak },
        { key: 'Shift-Enter', run: insertLineBreak },
        { key: 'Shift-Enter', run: enterKey },
        { key: 'Shift-Enter', run: insertParagraphBreak },
        { key: 'ArrowDown', run: moveOverGap(true) },
        { key: 'ArrowUp', run: moveOverGap(false) },
        { key: 'Backspace', run: deleteEmptyLine(false) },
        { key: 'Backspace', run: joinAcrossGap(false) },
        { key: 'Delete', run: deleteEmptyLine(true) },
        { key: 'Delete', run: joinAcrossGap(true) },
        { key: 'Tab', run: tabInProse },
      ]),
    ),
  ];
}
