import { EditorSelection, EditorState, Prec, type Extension } from '@codemirror/state';
import { type Command, EditorView, keymap } from '@codemirror/view';
import { syntaxTree } from '@codemirror/language';
import type { SyntaxNode } from '@lezer/common';
import { TABLE_COMMANDS, runTableCommand, tableAt, type TableCommand } from './tableCommands';
import { flushTableGrids } from './tableCells';
import { createCommentMarkerRegex } from '../lib/comment-parser';
import { isUndefinedReference, linkTail } from './linkRefs';

/** A line that is only a comment marker: block commands leave it alone, or
 *  the marker would gain a heading's hashes or a bullet in front of it. */
const MARKER_LINE = new RegExp(`^\\s*${createCommentMarkerRegex().source}\\s*$`);

/** Is `pos` inside a fenced or indented code block? Such a line is code:
 *  a block command must not write markdown syntax into it. */
function inCodeBlock(state: EditorState, pos: number): boolean {
  for (let n: SyntaxNode | null = syntaxTree(state).resolveInner(pos, 1); n; n = n.parent) {
    if (CODE_BLOCKS.has(n.name)) return true;
  }
  return false;
}

/**
 * Block and inline formatting as commands. The markers themselves are
 * editable in the margin (richMarkdown.ts), but a command on the line is the
 * quicker way to change a heading's level or turn a paragraph into a list,
 * on the Google Docs bindings: Mod-Shift-1..6 heading, Mod-Shift-0
 * paragraph, Mod-Shift-7 numbered list, Mod-Shift-8 bulleted list,
 * Mod-Shift-9 task list, Mod-Shift-' quote (the " key; Mod-Shift-. would
 * reach the app as Mod-. on macOS, which is focus mode, and anything with q
 * sits too close to Mod-q) and Mod-Alt-c code block (Mod-Shift-c opens the
 * browser's inspector), plus Mod-b,
 * Mod-i, Mod-Shift-x and Mod-e for the inline marks and Mod-Shift-k for a
 * link (Mod-k is the app's command palette). The same commands back the formatting controls on the selection
 * pill, which also read the state of the selection (formatStateAt) to show
 * what is already on.
 */

export type BlockKind =
  | 'text'
  | 'h1'
  | 'h2'
  | 'h3'
  | 'h4'
  | 'h5'
  | 'h6'
  | 'bullet'
  | 'ordered'
  | 'task'
  | 'quote'
  | 'codeblock';
export type InlineKind = 'bold' | 'italic' | 'strike' | 'code';
export type FormatCommand = BlockKind | InlineKind | 'link' | TableCommand;

export interface FormatState {
  block: BlockKind;
  bold: boolean;
  italic: boolean;
  strike: boolean;
  code: boolean;
  /** The selection sits inside a link; the link command then edits its URL. */
  link: boolean;
  /** The caret is inside a table: the picker offers its row, column and
   *  alignment commands instead of block kinds, which would break it. */
  table: boolean;
}

export const EMPTY_FORMAT_STATE: FormatState = {
  block: 'text',
  bold: false,
  italic: false,
  strike: false,
  code: false,
  link: false,
  table: false,
};

// A line's leading block syntax: indentation, then a list marker (with an
// optional task box) or a heading's hashes or a quote chevron.
const LEAD = /^(\s*)(?:([-*+]|\d+[.)])\s+(\[[ xX]\]\s+)?|(#{1,6})\s+|(>)\s?)?/;

function selectedLines(state: EditorState) {
  const { doc } = state;
  const lines = new Map<number, { from: number; to: number; text: string }>();
  for (const r of state.selection.ranges) {
    const a = doc.lineAt(r.from).number;
    // A selection that ends at the start of a line does not include that
    // line: the drag stopped at the previous line's end.
    const end = r.to > r.from && doc.lineAt(r.to).from === r.to ? r.to - 1 : r.to;
    const b = doc.lineAt(end).number;
    for (let n = a; n <= b; n++) {
      const line = doc.line(n);
      lines.set(line.from, { from: line.from, to: line.to, text: line.text });
    }
  }
  return [...lines.values()];
}

/**
 * Replace each selected line's leading syntax with `marker(index)`. Blank
 * lines in a multi-line selection are left alone; a caret on a single empty
 * line gets the marker (the slash menu's case), with the caret after it.
 */
function setBlock(view: EditorView, marker: (index: number, indent: string) => string): boolean {
  const changes: { from: number; to: number; insert: string }[] = [];
  const lines = selectedLines(view.state);
  let caret: number | null = null;
  // The ordinal counts only the lines that take a marker, so a blank line
  // in the middle of a selection does not skip a number.
  let ordinal = 0;
  lines.forEach((line) => {
    const m = LEAD.exec(line.text);
    const lead = m ? m[0].length : 0;
    const indent = m ? m[1] : '';
    if (line.text.trim() === '' && lines.length > 1) return;
    if (MARKER_LINE.test(line.text) || inCodeBlock(view.state, line.from)) return;
    const insert = indent + marker(ordinal++, indent);
    changes.push({ from: line.from, to: line.from + lead, insert });
    if (lines.length === 1 && view.state.selection.main.empty && line.text.trim() === '') {
      caret = line.from + insert.length;
    }
  });
  if (changes.length === 0) return false;
  view.dispatch({
    changes,
    ...(caret !== null ? { selection: { anchor: caret } } : {}),
    userEvent: 'input.format',
  });
  return true;
}

export const setHeading =
  (level: number): Command =>
  (view) =>
    setBlock(view, () => (level > 0 ? `${'#'.repeat(level)} ` : ''));

function allLinesHave(state: EditorState, test: (m: RegExpExecArray | null) => boolean): boolean {
  const lines = selectedLines(state).filter(
    (l) => l.text.trim() !== '' && !MARKER_LINE.test(l.text) && !inCodeBlock(state, l.from),
  );
  return lines.length > 0 && lines.every((l) => test(LEAD.exec(l.text)));
}

const isTask = (m: RegExpExecArray | null) => Boolean(m?.[3]);
const isBullet = (m: RegExpExecArray | null) =>
  Boolean(m?.[2] && /^[-*+]$/.test(m[2]) && !isTask(m));
const isOrdered = (m: RegExpExecArray | null) => Boolean(m?.[2] && /^\d+[.)]$/.test(m[2]));
const isQuote = (m: RegExpExecArray | null) => Boolean(m?.[5]);

/** A list toggle: lines already in that kind of list become plain. */
export const toggleList =
  (kind: 'bullet' | 'ordered' | 'task'): Command =>
  (view) => {
    const test = kind === 'bullet' ? isBullet : kind === 'ordered' ? isOrdered : isTask;
    if (allLinesHave(view.state, test)) return setBlock(view, () => '');
    const marker =
      kind === 'bullet'
        ? () => '- '
        : kind === 'task'
          ? () => '- [ ] '
          : (i: number) => `${i + 1}. `;
    return setBlock(view, marker);
  };

export const toggleQuote: Command = (view) => {
  if (allLinesHave(view.state, isQuote)) return setBlock(view, () => '');
  return setBlock(view, () => '> ');
};

const CODE_BLOCKS = new Set(['FencedCode', 'CodeBlock']);

/** The innermost node named in `names` that covers the whole selection. */
function enclosing(state: EditorState, names: string | Set<string>): SyntaxNode | null {
  const test = typeof names === 'string' ? (n: string) => n === names : (n: string) => names.has(n);
  const { from, to } = state.selection.main;
  for (let n: SyntaxNode | null = syntaxTree(state).resolveInner(from, 1); n; n = n.parent) {
    if (test(n.name) && n.from <= from && n.to >= to) return n;
  }
  return null;
}

/** The link around the selection. A reference with no definition is not
 *  one: the reading view draws it as plain text. */
function enclosingLink(state: EditorState): SyntaxNode | null {
  const link = enclosing(state, 'Link');
  return link && !isUndefinedReference(state, link) ? link : null;
}

/**
 * Fence the selected lines as a code block, or, inside a fenced block, drop
 * its fences. The lines' text is kept as it is: code is verbatim.
 */
export const toggleCodeBlock: Command = (view) => {
  const { state } = view;
  const block = enclosing(state, CODE_BLOCKS);
  if (block) {
    if (block.name !== 'FencedCode') return false;
    const open = state.doc.lineAt(block.from);
    const close = state.doc.lineAt(block.to);
    if (open.number === close.number) return false;
    view.dispatch({
      changes: [
        { from: open.from, to: Math.min(open.to + 1, state.doc.length), insert: '' },
        { from: Math.max(close.from - 1, 0), to: close.to, insert: '' },
      ],
      userEvent: 'input.format',
    });
    return true;
  }
  const lines = selectedLines(state);
  const first = lines[0];
  const last = lines[lines.length - 1];
  view.dispatch({
    changes: [
      { from: first.from, insert: '```\n' },
      { from: last.to, insert: '\n```' },
    ],
    userEvent: 'input.format',
  });
  return true;
};

/** What the line under the selection's head is, for the block picker. */
export function blockKindAt(state: EditorState): BlockKind {
  // Either end of the selection inside a code block makes it one: a range
  // that starts outside and ends inside would otherwise read as text and
  // get syntax written into the fence.
  const { from, to } = state.selection.main;
  if (inCodeBlock(state, from) || inCodeBlock(state, to)) return 'codeblock';
  const m = LEAD.exec(state.doc.lineAt(state.selection.main.head).text);
  if (!m) return 'text';
  if (m[4]) return `h${m[4].length}` as BlockKind;
  if (isTask(m)) return 'task';
  if (isBullet(m)) return 'bullet';
  if (isOrdered(m)) return 'ordered';
  if (isQuote(m)) return 'quote';
  return 'text';
}

const INLINE_NODE: Record<InlineKind, string> = {
  bold: 'StrongEmphasis',
  italic: 'Emphasis',
  strike: 'Strikethrough',
  code: 'InlineCode',
};
const INLINE_MARK: Record<InlineKind, string> = {
  bold: '**',
  italic: '_',
  strike: '~~',
  code: '`',
};
const MARK_NODES = new Set(['EmphasisMark', 'StrikethroughMark', 'CodeMark']);

export function formatStateAt(state: EditorState): FormatState {
  return {
    block: blockKindAt(state),
    bold: enclosing(state, 'StrongEmphasis') !== null,
    italic: enclosing(state, 'Emphasis') !== null,
    strike: enclosing(state, 'Strikethrough') !== null,
    code: enclosing(state, 'InlineCode') !== null,
    link: enclosingLink(state) !== null,
    table: tableAt(state) !== null,
  };
}

/**
 * Wrap the selection (or the word at the caret) in the kind's mark, or
 * unwrap when it already is: a selection inside a bold, italic, struck or
 * code span drops that span's marks wherever they are, and one that carries
 * the marks itself (inside or just outside its edges) drops those.
 */
export const toggleInline =
  (kind: InlineKind): Command =>
  (view) => {
    const { state } = view;
    const mark = INLINE_MARK[kind];
    const span = enclosing(state, INLINE_NODE[kind]);
    if (span) {
      const marks: { from: number; to: number }[] = [];
      for (let c = span.firstChild; c; c = c.nextSibling) {
        if (MARK_NODES.has(c.name)) marks.push({ from: c.from, to: c.to });
      }
      if (marks.length > 0) {
        view.dispatch({
          changes: marks.map((m) => ({ from: m.from, to: m.to, insert: '' })),
          userEvent: 'input.format',
        });
        return true;
      }
    }
    const changes = state.changeByRange((range) => {
      let { from, to } = range;
      if (from === to) {
        const word = state.wordAt(from);
        if (!word) return { range };
        from = word.from;
        to = word.to;
      }
      const n = mark.length;
      const inside =
        to - from >= 2 * n &&
        state.sliceDoc(from, from + n) === mark &&
        state.sliceDoc(to - n, to) === mark;
      const outside =
        state.sliceDoc(from - n, from) === mark && state.sliceDoc(to, to + n) === mark;
      if (inside) {
        return {
          changes: [
            { from, to: from + n, insert: '' },
            { from: to - n, to, insert: '' },
          ],
          range: EditorSelection.range(from, to - 2 * n),
        };
      }
      if (outside) {
        return {
          changes: [
            { from: from - n, to: from, insert: '' },
            { from: to, to: to + n, insert: '' },
          ],
          range: EditorSelection.range(from - n, to - n),
        };
      }
      return {
        changes: [
          { from, insert: mark },
          { from: to, insert: mark },
        ],
        range: EditorSelection.range(from + n, to + n),
      };
    });
    view.dispatch(changes, { userEvent: 'input.format' });
    return true;
  };

/**
 * Make the selection (or the word at the caret) a link, leaving the caret
 * between the parentheses so the URL can be typed. Inside a link already,
 * select its URL instead, so typing replaces it.
 */
export const insertLink: Command = (view) => {
  const { state } = view;
  const link = enclosingLink(state);
  if (link) {
    // The one it points to, not an address in its text.
    const tail = linkTail(link);
    const url = link.getChildren('URL').find((u) => tail && u.from >= tail.from);
    if (url) {
      view.dispatch({ selection: { anchor: url.from, head: url.to } });
      return true;
    }
    // No URL yet (the empty parentheses the command itself leaves): the
    // caret goes between them. A reference link has no slot to offer.
    const open = link.getChildren('LinkMark').find((m) => state.sliceDoc(m.from, m.to) === '(');
    if (!open) return false;
    view.dispatch({ selection: { anchor: open.to } });
    return true;
  }
  let { from, to } = state.selection.main;
  if (from === to) {
    const word = state.wordAt(from);
    if (!word) return false;
    from = word.from;
    to = word.to;
  }
  view.dispatch({
    changes: [
      { from, insert: '[' },
      { from: to, insert: ']()' },
    ],
    selection: { anchor: to + 3 },
    userEvent: 'input.format',
  });
  return true;
};

const HEADING_LEVEL: Record<string, number> = { text: 0, h1: 1, h2: 2, h3: 3, h4: 4, h5: 5, h6: 6 };

/** Run one formatting command, the same one its shortcut runs. */
export function runFormat(view: EditorView, cmd: FormatCommand): boolean {
  if (TABLE_COMMANDS.has(cmd)) {
    // The grid goes once the table shows its source; a row it added and
    // nobody typed in goes first.
    if (cmd === 'table-source') flushTableGrids(view);
    return runTableCommand(view, cmd as TableCommand);
  }
  switch (cmd) {
    case 'bold':
    case 'italic':
    case 'strike':
    case 'code':
      return toggleInline(cmd)(view);
    case 'link':
      return insertLink(view);
  }
  // A block command picked from inside a code block first lifts the lines
  // out of the fence; the syntax it adds would otherwise be code. An
  // indented code block has no fences to drop, so the command does nothing.
  if (blockKindAt(view.state) === 'codeblock') {
    if (!toggleCodeBlock(view)) return false;
    if (cmd === 'codeblock') return true;
  }
  switch (cmd) {
    case 'bullet':
    case 'ordered':
    case 'task':
      return toggleList(cmd)(view);
    case 'quote':
      return toggleQuote(view);
    case 'codeblock':
      return toggleCodeBlock(view);
    default:
      return setHeading(HEADING_LEVEL[cmd] ?? 0)(view);
  }
}

export function blockCommands(): Extension {
  return Prec.high(
    keymap.of([
      // Through runFormat, so a shortcut inside a code fence lifts the
      // lines out first, the same as the pill.
      { key: 'Mod-Shift-0', run: (v) => runFormat(v, 'text') },
      { key: 'Mod-Shift-1', run: (v) => runFormat(v, 'h1') },
      { key: 'Mod-Shift-2', run: (v) => runFormat(v, 'h2') },
      { key: 'Mod-Shift-3', run: (v) => runFormat(v, 'h3') },
      { key: 'Mod-Shift-4', run: (v) => runFormat(v, 'h4') },
      { key: 'Mod-Shift-5', run: (v) => runFormat(v, 'h5') },
      { key: 'Mod-Shift-6', run: (v) => runFormat(v, 'h6') },
      { key: 'Mod-Shift-7', run: (v) => runFormat(v, 'ordered') },
      { key: 'Mod-Shift-8', run: (v) => runFormat(v, 'bullet') },
      { key: 'Mod-Shift-9', run: (v) => runFormat(v, 'task') },
      { key: "Mod-Shift-'", run: (v) => runFormat(v, 'quote') },
      { key: 'Mod-Alt-c', run: toggleCodeBlock },
      { key: 'Mod-b', run: toggleInline('bold') },
      { key: 'Mod-i', run: toggleInline('italic') },
      { key: 'Mod-Shift-x', run: toggleInline('strike') },
      { key: 'Mod-e', run: toggleInline('code') },
      // Never passed on: CodeMirror's own binding for this key deletes the line,
      // which is what pressing it where no link can be made did.
      { key: 'Mod-Shift-k', run: (v) => insertLink(v) || true },
    ]),
  );
}
