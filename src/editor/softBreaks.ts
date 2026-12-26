import {
  ChangeSet,
  EditorState,
  Prec,
  StateField,
  type Extension,
  type Line,
  type Range,
  Transaction,
  type TransactionSpec,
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
import { isBlank } from './blank';
import { richContext } from './blockWidgets';
import { diffConfig, diffRows } from './diffOverlay';
import { commentVisibility, hiddenComments } from './hiddenComments';
import { HARD_BREAK, frontmatterLines, listSpacing, markOpenLine } from './richMarkdown';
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

/** The start of a `<br>`. */
const BREAK = /^<br[\s/>]/i;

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
 * hard break: two trailing spaces or a backslash) are left alone. With
 * "Keep line breaks" on the reading view draws every newline as a break too,
 * except inside inline code, where it is a space either way: only those are
 * joined then.
 */

/** One of mdr's own markers, whole, on one line. */
const MARKER = /<!-- @comment\{[^\n]*?\} -->/y;
const MARKERS = new RegExp(MARKER.source, 'g');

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
  /** One inside a comment the page hides: a space only while that shows. */
  readonly unseen: boolean;
  constructor(unseen: boolean) {
    super();
    this.unseen = unseen;
  }
  eq(other: SoftBreakWidget) {
    return other.unseen === this.unseen;
  }
  toDOM() {
    const span = document.createElement('span');
    span.className = this.unseen ? 'cm-md-soft-break cm-md-unseen' : 'cm-md-soft-break';
    span.textContent = ' ';
    return span;
  }
  ignoreEvent() {
    return false;
  }
}

const softBreakDeco = Decoration.replace({ widget: new SoftBreakWidget(false) });
const unseenBreakDeco = Decoration.replace({ widget: new SoftBreakWidget(true) });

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
export function softBreakRanges(
  state: EditorState,
): { from: number; to: number; unseen?: boolean }[] {
  // With them on, only a line break inside inline code joins: remark-breaks
  // turns newlines in text into breaks, and inline code is not text.
  const codeOnly = state.facet(richContext).keepLineBreaks;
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
  const out: { from: number; to: number; unseen?: boolean }[] = [];
  // From the spaces that end line `ln` to the text of the next, when the two
  // are drawn as one.
  const join = (ln: number, quoted: boolean, unseen = false) => {
    const line = doc.line(ln);
    const next = doc.line(ln + 1);
    if (rowStarts?.has(next.from)) return;
    let from = line.to;
    while (from > line.from && /[ \t]/.test(doc.sliceString(from - 1, from))) from--;
    const to = textStart(tree, doc, next.from, next.to, quoted);
    // A line of nothing but its prefix would not be in the paragraph.
    if (to >= next.to || from <= line.from) return;
    out.push(unseen ? { from, to, unseen } : { from, to });
  };
  const hidden = (node: SyntaxNode) =>
    hiddenComments(state, tree).some((h) => h.from >= node.from && h.to <= node.to);
  tree.iterate({
    enter: (n) => {
      if (n.name === 'ListItem') {
        for (const ln of commentsInText(state, tree, n.node, hidden)) join(ln, inQuote(n.node));
        return true;
      }
      const underline = n.name.startsWith('SetextHeading') ? n.node.getChild('HeaderMark') : null;
      if (n.name !== 'Paragraph' && n.name !== 'Task' && !underline) return true;
      if (n.from <= fmEnd) return false;
      const first = doc.lineAt(n.from);
      // An underlined heading's text ends on the line above its underline.
      const last = underline ? doc.line(doc.lineAt(underline.from).number - 1) : doc.lineAt(n.to);
      if (first.number === last.number) return false;
      // A hard break can sit inside emphasis or a link, not only directly
      // in the paragraph.
      const hard = new Set<number>();
      const inCode = new Set<number>();
      const unseen = new Set<number>();
      tree.iterate({
        from: n.from,
        to: n.to,
        enter: (c) => {
          if (c.name === 'HardBreak') hard.add(doc.lineAt(c.from).number);
          // A `<br>` that ends its line is the line's break.
          if (c.name === 'HTMLTag' && BREAK.test(doc.sliceString(c.from, c.from + 4))) {
            const line = doc.lineAt(c.to);
            if (isBlank(line.text.slice(c.to - line.from))) hard.add(line.number);
          }
          if (c.name === 'Comment' && doc.lineAt(c.from).to < c.to && hidden(c.node))
            for (let l = doc.lineAt(c.from).number; l < doc.lineAt(c.to).number; l++) unseen.add(l);
          if (codeOnly && c.name === 'InlineCode')
            for (let l = doc.lineAt(c.from).number; l < doc.lineAt(c.to).number; l++) inCode.add(l);
        },
      });
      if (codeOnly && !inCode.size && !unseen.size) return false;
      const quoted = inQuote(n.node);
      for (let ln = first.number; ln < last.number; ln++) {
        if (unseen.has(ln)) join(ln, quoted, true);
        else if (!hard.has(ln) && (!codeOnly || inCode.has(ln))) join(ln, quoted);
      }
      return false;
    },
  });
  return out;
}

/** Whether a `<br>` ends `line`. */
function endsInBreak(state: EditorState, tree: Tree, line: Line): boolean {
  const end = line.from + line.text.trimEnd().length;
  let tag: SyntaxNode | null = tree.resolveInner(end, -1);
  while (tag && tag.name !== 'HTMLTag') tag = tag.parent;
  return !!tag && tag.to === end && BREAK.test(state.sliceDoc(tag.from, tag.from + 4));
}

/**
 * The lines of a tight list item that end where a comment the page shows
 * starts, or its text after one. There the text is no paragraph, so the page
 * draws the comment in its line.
 */
function commentsInText(
  state: EditorState,
  tree: Tree,
  item: SyntaxNode,
  hidden: (node: SyntaxNode) => boolean,
): number[] {
  const { doc } = state;
  if (!item.getChild('CommentBlock')) return [];
  if (listSpacing(state, tree).items.get(doc.lineAt(item.from).number)?.loose !== false) return [];
  const isText = (n: SyntaxNode) => n.name === 'Paragraph' || n.name === 'Task';
  if (!item.getChild('Paragraph') && !item.getChild('Task')) return [];
  // (One over several lines is a block of its own there too.)
  const isNote = (n: SyntaxNode) => {
    if (n.name !== 'CommentBlock') return false;
    const own = state.sliceDoc(n.from, n.to).replace(MARKERS, '').trim();
    return own.startsWith('<!--') && !own.includes('\n') && !hidden(n);
  };
  const out: number[] = [];
  for (let c = item.firstChild; c; c = c.nextSibling) {
    const next = c.nextSibling;
    if (!next || !(isNote(c) || isNote(next))) continue;
    const last = doc.lineAt(c.to).number;
    if ((isText(c) || isNote(c)) && (isText(next) || isNote(next)))
      if (doc.lineAt(next.from).number === last + 1 && !endsInBreak(state, tree, doc.line(last)))
        out.push(last);
  }
  return out;
}

function build(state: EditorState): DecorationSet {
  const ranges: Range<Decoration>[] = softBreakRanges(state).map(({ from, to, unseen }) =>
    (unseen ? unseenBreakDeco : softBreakDeco).range(from, to),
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
      tr.startState.facet(commentVisibility) !== tr.state.facet(commentVisibility) ||
      tr.startState.facet(richContext).keepLineBreaks !== tr.state.facet(richContext).keepLineBreaks
    )
      return build(tr.state);
    return value;
  },
  provide: (f) => [
    // Above a highlight inside inline code (markNesting.ts), to be within it.
    Prec.high(EditorView.decorations.from(f)),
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

/** The inline code whose text holds all of `from` to `to`, its ends included,
 *  with that text's own range and line breaks. */
function codeAround(state: EditorState, from: number, to: number) {
  const tree = ensureSyntaxTree(state, state.doc.lineAt(to).to, 50) ?? syntaxTree(state);
  for (let n: SyntaxNode | null = tree.resolveInner(from, 1); n; n = n.parent) {
    if (n.name !== 'InlineCode') continue;
    const textFrom = n.firstChild?.to ?? n.from;
    const textTo = n.lastChild?.from ?? n.to;
    if (from < textFrom || to > textTo) return null;
    // Its line breaks: from the spaces before each newline to where the next
    // line's text starts, past the blocks' own indent and quote marks.
    const { doc } = state;
    const quoted = inQuote(n);
    const breaks: { from: number; newline: number; to: number }[] = [];
    for (let line = doc.lineAt(textFrom); line.to < textTo; ) {
      const next = doc.line(line.number + 1);
      const spaces = /[ \t]*$/.exec(state.sliceDoc(Math.max(line.from, textFrom), line.to))![0];
      const start = Math.min(textStart(tree, doc, next.from, next.to, quoted), textTo);
      breaks.push({ from: line.to - spaces.length, newline: line.to, to: start });
      line = next;
    }
    return { from: n.from, to: n.to, textFrom, textTo, breaks };
  }
  return null;
}

function isCode(state: EditorState, from: number, to: number): boolean {
  const tree = ensureSyntaxTree(state, state.doc.lineAt(to).to, 50) ?? syntaxTree(state);
  for (let n: SyntaxNode | null = tree.resolveInner(from, 1); n; n = n.parent)
    if (n.name === 'InlineCode') return n.from === from && n.to === to;
  return false;
}

type CodeSpan = NonNullable<ReturnType<typeof codeAround>>;

/**
 * Inline code split in two, with `from` to `to` taken out: closed before the
 * split and opened again after it. Worked out from the source alone, never
 * from what is drawn. `at` is the caret once the edits are made, where the
 * line break goes: between the halves, or outside the code when the split is
 * at one of its ends. `opened` is how far past it the second half's text
 * starts, when there are two; `gone` that none of the code is left.
 */
function splitCode(state: EditorState, code: CodeSpan, from: number, to: number) {
  const { textFrom, textTo, breaks } = code;
  const mark = state.sliceDoc(code.from, textFrom);
  // A line break in the code right at the split goes: the split replaces it.
  const leftTo = breaks.find((b) => from >= b.from && from <= b.to)?.from ?? from;
  const rightFrom = breaks.find((b) => to >= b.from && to <= b.to)?.to ?? to;
  // The text as the reading view gets it: without review markers.
  const text = (a: number, b: number) => state.sliceDoc(a, b).replace(MARKERS, '');
  const left = text(textFrom, leftTo);
  const right = text(rightFrom, textTo);
  const edits = [{ from: leftTo, to: rightFrom, insert: '' }];
  const both = !!left.trim() && !!right.trim();
  // A space at both ends of code is not part of it, and keeps a backtick in
  // the text off the mark. Each half needs a pair of its own.
  const spaced = (s: string) => /^ [^]* $/.test(s) && !!s.trim();
  const was = spaced(text(textFrom, textTo));
  const padded = both && was;
  const needs = (s: string) => /^`|`$/.test(s) || (!was && spaced(s));
  const start = !padded && needs(both ? left : left + right) ? ' ' : '';
  const end = !padded && needs(both ? right : left + right) ? ' ' : '';
  if (start) edits.push({ from: textFrom, to: textFrom, insert: start });
  if (end) edits.push({ from: textTo, to: textTo, insert: end });
  // At the start of a line, three backticks open a code block unless more
  // follow on that line. So the code after the split goes on one line, its
  // line breaks the spaces they draw as.
  if (mark.length > 2 && right.trim())
    for (const b of breaks)
      if (b.from >= rightFrom) edits.push({ from: b.newline, to: b.to, insert: ' ' });
  if (both) {
    const before = (padded || start ? ' ' : '') + mark;
    const after = mark + (padded || end ? ' ' : '');
    edits[0].insert = before + after;
    const at = leftTo + start.length + before.length;
    return { edits, at, halves: { opened: after.length }, gone: false };
  }
  if (left.trim()) {
    const at = code.to - (rightFrom - leftTo) + start.length + end.length;
    return { edits, at, halves: null, gone: false };
  }
  if (right.trim()) return { edits, at: code.from, halves: null, gone: false };
  // All of its text taken out: its marks go too, a review marker stays.
  const rest = state.sliceDoc(textFrom, leftTo) + state.sliceDoc(rightFrom, textTo);
  return {
    edits: [{ from: code.from, to: code.to, insert: (rest.match(MARKERS) ?? []).join('') }],
    at: code.from,
    halves: null,
    gone: true,
  };
}

/**
 * Enter and Shift+Enter in inline code with "Keep line breaks" on. A newline
 * breaks the line everywhere else in a paragraph then, but inside inline code
 * both views draw it as a space, so the key would seem to do nothing. The
 * code is split first (`splitCode`) and the break goes between the halves.
 * The break itself is the key's own (`commands`, the ones it runs outside
 * code), so this comes first. Steps as in `insertParagraphBreak`. Where the
 * result would not read as two pieces of code, the key is left as it was.
 */
export function breakInCode(commands: Command[]): Command {
  return (view) => {
    const start = view.state;
    if (start.readOnly || !start.facet(richContext).keepLineBreaks) return false;
    const sel = start.selection.main;
    if (start.selection.ranges.length > 1 || !inParagraph(start, sel.head)) return false;
    const code = codeAround(start, sel.from, sel.to);
    if (!code) return false;
    const { edits, at, halves, gone } = splitCode(start, code, sel.from, sel.to);
    const changes = edits.filter((e) => e.from < e.to || e.insert);
    const split = start.update({ changes, selection: { anchor: at } });
    // An edit the comment filters refuse (half a marker): Enter does nothing.
    if (changes.length && !split.docChanged) return true;
    let done: Transaction | null = null;
    const capture = {
      state: split.state,
      dispatch: (t: Transaction | TransactionSpec) =>
        (done = t instanceof Transaction ? t : split.state.update(t)),
    } as unknown as EditorView;
    commands.some((run) => run(capture));
    const broken = done as Transaction | null;
    if (!broken) return false;
    const { state } = broken;
    const total = split.changes.compose(broken.changes);
    // The code reads as meant: each half (or the whole, when the break is at
    // one of its ends) from its first mark to its last. Splitting a run of
    // backticks can leave one that closes the code early.
    const starts = total.mapPos(code.from, 1);
    const ends = total.mapPos(code.to, -1);
    const broke = broken.changes.mapPos(split.state.selection.main.head, -1);
    let head = state.selection.main.head;
    if (halves) {
      if (!isCode(state, starts, broke) || !isCode(state, head, ends)) return false;
      // Inside the code opened again, so typing goes on in it.
      head += halves.opened;
    } else if (starts < ends && !gone && !isCode(state, starts, ends)) return false;
    view.dispatch({
      changes: total,
      selection: { anchor: head },
      effects: broken.effects,
      filter: false,
      scrollIntoView: true,
      userEvent: 'input',
    });
    return true;
  };
}

/**
 * Enter after text on a later source line of a list item's first paragraph
 * (after a line break, a hard-wrapped line drawn joined to the one above, or
 * with "Keep line breaks" on any newline) starts the next item, as Enter on
 * the item's first line does, carrying the text after the caret into it and
 * numbering the items below on. The markdown keymap there wrote the line's
 * indent alone and still renumbered the items below as if it had added one:
 * a line of only spaces is a blank line in markdown, so the list turned
 * loose (every item's spacing changed and the lines above moved) and the new
 * line had no number (#465). When the item goes on past this paragraph
 * after a blank line, Enter opens a new paragraph in the item instead, so
 * the rest stays in it. A selection, or a join at the caret, is cut first,
 * as `insertParagraphBreak` does. Anywhere else it returns false, leaving
 * Enter to the commands after it.
 */
export const continueListItem: Command = (view) => {
  const start = view.state;
  if (start.readOnly) return false;
  const sel = start.selection.main;
  if (start.selection.ranges.length > 1) return false;
  let state = start;
  let changes = ChangeSet.empty(start.doc.length);
  const step = (tr: Transaction) => {
    changes = changes.compose(tr.changes);
    state = tr.state;
  };
  const fm = frontmatterLines(start.doc);
  if (fm && sel.from <= start.doc.line(fm.to).to) return false;
  // Only in a list item's text, checked before anything is cut.
  if (!itemText(start, sel.from)) return false;
  // A selection, or a join at the caret, goes first.
  const cut = sel.empty ? joinAt(start, sel.head) : sel;
  if (cut) {
    const tr = start.update({
      changes: { from: cut.from, to: cut.to },
      selection: { anchor: cut.from },
    });
    // A cut the comment filters refuse (half a marker): Enter does nothing.
    if (!tr.docChanged) return true;
    step(tr);
  }
  const { doc } = state;
  const pos = state.selection.main.head;
  const line = doc.lineAt(pos);
  const before = state.sliceDoc(line.from, pos);
  if (!/[^ \t>]/.test(before)) return false;
  const found = itemText(state, pos);
  if (!found) return false;
  const { block, item } = found;
  const first = doc.lineAt(item.from);
  // The item's first paragraph only, and not its first line.
  if (doc.lineAt(block.from).number !== first.number || line.number === first.number) return false;
  // More of the item after a blank line (a later paragraph): an empty new
  // item would end at that blank line, putting the rest outside the list.
  // A new paragraph in the item instead (the list is loose already, so
  // nothing moves), with nothing renumbered.
  const rest = block.nextSibling;
  const laterParagraph = !!rest && doc.lineAt(rest.from).number > doc.lineAt(block.to).number + 1;
  const mark = item.getChild('ListMark');
  if (!mark) return false;
  // What stands before the marker on the item's first line (its indent, a
  // quote's marks, a parent item's marker, which becomes spaces) and the
  // marker as that line spells it, with the space after it and a task's
  // box: `1. `, `- `, `- [x] `.
  const outer = state.sliceDoc(first.from, mark.from).replace(/[^ \t>]/g, ' ');
  const own = /^(\S+)([ \t]+(?:\[[ xX]\][ \t]+)?)/.exec(state.sliceDoc(mark.from, first.to));
  if (!own) return false;
  const number = /^\d+/.exec(own[1]);
  // The next number, as wide as this one when it has leading zeros; past
  // nine digits it would not be a list marker.
  const following = number ? String(Number(number[0]) + 1).padStart(number[0].length, '0') : '';
  if (following.length > 9) return false;
  // A wider number (9. to 10.) moves an item's text a column right: lines
  // below it in the item (the rest of the paragraph, a nested list) would
  // no longer be indented enough to stay in it.
  const lastLine = doc.lineAt(block.to).number;
  if (
    !laterParagraph &&
    number &&
    following.length > number[0].length &&
    (rest || line.number < lastLine)
  )
    return false;
  const marker =
    outer +
    (number ? following + own[1].slice(number[0].length) : own[1]) +
    own[2].replace(/\[[xX]\]/, '[ ]');
  // A loose list keeps a blank line between items, in the quote if any:
  // read as the markdown keymap reads it, from the list's first two items.
  const one = item.parent?.getChild('ListItem');
  const two = one?.nextSibling;
  let loose = false;
  if (one && two?.name === 'ListItem') {
    const end = doc.lineAt(one.to);
    loose = end.number + (/^[\s>]*$/.test(end.text) ? 0 : 1) < doc.lineAt(two.from).number;
  }
  const blank = outer.replace(/[ \t]+$/, '');
  const insert = laterParagraph
    ? // The item's text column: its marker and the space after it (a
      // task's box is text).
      '\n' + blank + '\n' + outer + ' '.repeat(own[1].length + /^[ \t]*/.exec(own[2])![0].length)
    : '\n' + (loose ? blank + '\n' : '') + marker;
  const after = state.sliceDoc(pos, line.to);
  // The line's own break goes: trailing spaces, and at the line's end a
  // backslash break (on the paragraph's last line a backslash is text).
  let from = pos - /[ \t]*$/.exec(before)![0].length;
  // An odd run of backslashes ends in a break; an even one is escaped text.
  const slashes = /\\*$/.exec(state.sliceDoc(line.from, from))![0].length;
  if (!after.trim() && slashes % 2 && line.number < lastLine) from -= 1;
  const to = pos + /^[ \t]*/.exec(after)![0].length;
  const edits = [{ from, to, insert }];
  // The items below, numbered on from the new one while they count up,
  // past standalone comment markers, which split one list in the parse
  // tree and none in the reading view, which strips them.
  if (number && !laterParagraph) {
    let prev = Number(number[0]);
    const delimiter = own[1].slice(number[0].length);
    let list: SyntaxNode | null = item.parent;
    let sib: SyntaxNode | null = item.nextSibling;
    renumber: for (;;) {
      for (; sib; sib = sib.nextSibling) {
        if (sib.name !== 'ListItem') continue;
        const m = /^(\s*)(\d+)([.)])/.exec(doc.sliceString(sib.from, sib.from + 12));
        if (!m || Number(m[2]) !== prev + 1 || m[3] !== delimiter) break renumber;
        prev = Number(m[2]);
        const at = sib.from + m[1].length;
        const renumbered = String(prev + 1).padStart(m[2].length, '0');
        if (renumbered.length > 9) break renumber;
        // Wider, as above: only an item on one line can take it.
        if (
          renumbered.length > m[2].length &&
          doc.lineAt(sib.from).number !== doc.lineAt(contentTo(doc, sib)).number
        )
          return false;
        edits.push({ from: at, to: at + m[2].length, insert: renumbered });
      }
      let next = list?.nextSibling ?? null;
      let marker = false;
      while (next && markerOnlyBlock(doc, next)) {
        marker = true;
        next = next.nextSibling;
      }
      if (!marker || !next || next.name !== list?.name) break;
      list = next;
      sib = next.firstChild;
    }
  }
  step(state.update({ changes: edits, selection: { anchor: from + insert.length } }));
  view.dispatch({
    changes,
    selection: state.selection,
    // A paragraph opened in the item is an empty line the next keys fill.
    effects: laterParagraph ? markOpenLine.of({ afterBreak: false }) : [],
    filter: false,
    scrollIntoView: true,
    userEvent: 'input',
  });
  return true;
};

/**
 * The paragraph (or task text) and list item around `pos`, when `pos` is in
 * the text of a list item rather than in code inside one.
 */
function itemText(state: EditorState, pos: number): { block: SyntaxNode; item: SyntaxNode } | null {
  // Parsed to the end: the item's later blocks and the items below are read.
  const tree = ensureSyntaxTree(state, state.doc.length, 100) ?? syntaxTree(state);
  let block: SyntaxNode | null = null;
  for (let n: SyntaxNode | null = tree.resolveInner(pos, -1); n; n = n.parent) {
    if (n.name === 'FencedCode' || n.name === 'CodeBlock') return null;
    if (n.name === 'ListItem')
      return block && (block.name === 'Paragraph' || block.name === 'Task')
        ? { block, item: n }
        : null;
    block = n;
  }
  return null;
}

/** Where an item's content ends, before blank lines that close it. */
function contentTo(doc: EditorState['doc'], item: SyntaxNode): number {
  let to = item.to;
  while (to > item.from && /^[\s>]*$/.test(doc.lineAt(to).text)) to = doc.lineAt(to).from - 1;
  return to;
}

/** A block of only mdr's own markers (and blank lines), which the reading
 *  view strips. */
function markerOnlyBlock(doc: EditorState['doc'], node: SyntaxNode): boolean {
  if (node.name !== 'CommentBlock') return false;
  const last = doc.lineAt(node.to).number;
  for (let n = doc.lineAt(node.from).number; n <= last; n++) {
    const text = doc.line(n).text.trim();
    if (text && !onlyMarkers(text)) return false;
  }
  return true;
}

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
  if (!isBlank(line.text) || line.number === 1) return tr;
  const fm = frontmatterLines(doc);
  if (fm && line.number <= fm.to) return tr;
  const tree = ensureSyntaxTree(start, line.to, 50) ?? syntaxTree(start);
  if (topBlock(tree, line.from, 1) !== null) return tr;
  const prev = doc.line(line.number - 1);
  const next = line.number < doc.lines ? doc.line(line.number + 1) : null;
  // After a line break (Shift+Enter) the line is meant to continue the block.
  const before =
    !isBlank(prev.text) &&
    !HARD_BREAK.test(prev.text) &&
    TAKES_NEXT_LINE.has(topBlock(tree, prev.to, -1) ?? '')
      ? '\n'
      : '';
  const after =
    next && !isBlank(next.text) && topBlock(tree, next.from, 1) === 'Paragraph' ? '\n' : '';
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
  // What the keys run outside inline code with "Keep line breaks" on. Listed
  // here, not at the top level: `enterKey` comes from a module that imports
  // this one, and may not be there yet while this one loads.
  const enter = [
    continueListItem,
    enterKey,
    insertNewlineContinueMarkup as Command,
    insertNewlineAndIndent as Command,
  ];
  const shiftEnter = [enterKey, insertNewlineAndIndent as Command];
  return [
    softBreakField,
    blockGapNav(),
    separateTyping,
    Prec.highest(
      keymap.of([
        { key: 'Enter', run: breakInCode(enter) },
        { key: 'Enter', run: continueListItem },
        { key: 'Enter', run: enterKey },
        { key: 'Enter', run: insertParagraphBreak },
        { key: 'Shift-Enter', run: breakInCode(shiftEnter) },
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
