import {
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
import type { SyntaxNode } from '@lezer/common';
import { richContext } from './blockWidgets';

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

/**
 * A line (from `pos`) that is one or more of mdr's markers and then text:
 * where the parser puts a marker for a comment anchored at the start of a
 * wrapped line. The reading view strips markers before it renders, so for it
 * that line is plain paragraph text.
 */
function markerThenText(text: string, pos: number): boolean {
  let at = pos;
  for (;;) {
    MARKER.lastIndex = at;
    const m = MARKER.exec(text);
    if (!m) break;
    at = MARKER.lastIndex;
  }
  return at > pos && /\S/.test(text.slice(at));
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

/** The [from, to) ranges that draw as one space: each soft break's newline,
 *  the spaces before it and the next line's indent or quote marks. */
export function softBreakRanges(state: EditorState): { from: number; to: number }[] {
  if (state.facet(richContext).keepLineBreaks) return [];
  const doc = state.doc;
  const tree = ensureSyntaxTree(state, doc.length, 50) ?? syntaxTree(state);
  const out: { from: number; to: number }[] = [];
  tree.iterate({
    enter: (n) => {
      if (n.name !== 'Paragraph') return true;
      const first = doc.lineAt(n.from);
      const last = doc.lineAt(n.to);
      if (first.number === last.number) return false;
      const hard = new Set<number>();
      const para = n.node;
      for (let c = para.firstChild; c; c = c.nextSibling) {
        if (c.name === 'HardBreak') hard.add(doc.lineAt(c.from).number);
      }
      const quoted = inQuote(para);
      for (let ln = first.number; ln < last.number; ln++) {
        if (hard.has(ln)) continue;
        const line = doc.line(ln);
        const next = doc.line(ln + 1);
        let from = line.to;
        while (from > line.from && /[ \t]/.test(doc.sliceString(from - 1, from))) from--;
        const prefix = (quoted ? /^(?:[ \t]*>[ \t]?)*[ \t]*/ : /^[ \t]*/).exec(next.text)![0];
        const to = next.from + prefix.length;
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
  for (let n: SyntaxNode | null = syntaxTree(state).resolveInner(pos, -1); n; n = n.parent) {
    if (n.name === 'Paragraph') return true;
  }
  return false;
}

/**
 * Enter inside a paragraph. A plain newline there would be a soft break,
 * which draws as a space, so pressing Enter would seem to do nothing. When
 * the line Enter leaves the caret on would continue the paragraph (only its
 * indent or quote marks before the caret), a blank line of the same prefix
 * goes in before it, starting a new paragraph, which is what the reading view
 * shows for a line of its own. Lists and the rest keep the markdown keymap's
 * own behaviour.
 */
export const insertParagraphBreak: Command = (view) => {
  const { state } = view;
  if (state.facet(richContext).keepLineBreaks) return false;
  const sel = state.selection.main;
  if (state.selection.ranges.length > 1 || !inParagraph(state, sel.head)) return false;
  // Run the usual Enter without dispatching, so the blank line can join the
  // same transaction (one undo step).
  let tr: Transaction | null = null;
  const capture = { state, dispatch: (t: Transaction) => (tr = t) };
  if (!insertNewlineContinueMarkup(capture) && !insertNewlineAndIndent(capture)) return false;
  const done = tr as Transaction | null;
  if (!done) return false;
  const after = done.state;
  const head = after.selection.main.head;
  const line = after.doc.lineAt(head);
  const before = after.sliceDoc(line.from, head);
  const prevLine = line.number > 1 ? after.doc.line(line.number - 1) : null;
  if (!/^[ \t>]*$/.test(before) || !prevLine || !/\S/.test(prevLine.text.replace(/^[ \t>]*/, ''))) {
    view.dispatch(done);
    return true;
  }
  const blank = before.replace(/[ \t]+$/, '');
  const extra = after.changes({ from: line.from, insert: blank + '\n' });
  view.dispatch(
    state.update({
      changes: done.changes.compose(extra),
      selection: { anchor: extra.mapPos(head, 1) },
      scrollIntoView: true,
      userEvent: 'input',
    }),
  );
  return true;
};

export function softBreaks(): Extension {
  return [softBreakField, Prec.highest(keymap.of([{ key: 'Enter', run: insertParagraphBreak }]))];
}
