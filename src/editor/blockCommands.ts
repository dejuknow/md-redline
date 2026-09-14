import { EditorSelection, EditorState, Prec, type Extension } from '@codemirror/state';
import { type Command, EditorView, keymap } from '@codemirror/view';
import { syntaxTree } from '@codemirror/language';
import type { SyntaxNode } from '@lezer/common';

/**
 * Block and inline formatting as commands. The markers themselves are
 * editable in the margin (richMarkdown.ts), but a command on the line is the
 * quicker way to change a heading's level or turn a paragraph into a list,
 * on the Google Docs bindings: Mod-Shift-1..6 heading, Mod-Shift-0
 * paragraph, Mod-Shift-7 numbered list, Mod-Shift-8 bulleted list, plus
 * Mod-b and Mod-i for the inline marks. The same commands back the
 * formatting controls on the selection pill, which also read the state of
 * the selection (blockKindAt, inlineStateAt) to show what is already on.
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
  | 'quote';
export type InlineKind = 'bold' | 'italic' | 'code';
export type FormatCommand = BlockKind | InlineKind | 'link';

export interface FormatState {
  block: BlockKind;
  bold: boolean;
  italic: boolean;
  code: boolean;
  /** The selection sits inside a link; the link command then edits its URL. */
  link: boolean;
}

// A line's leading block syntax: indentation, then a list marker (with an
// optional task box) or a heading's hashes or a quote chevron.
const LEAD = /^(\s*)(?:([-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?|(#{1,6})\s+|(>)\s?)?/;

function selectedLines(state: EditorState) {
  const { doc } = state;
  const lines = new Map<number, { from: number; text: string }>();
  for (const r of state.selection.ranges) {
    const a = doc.lineAt(r.from).number;
    const b = doc.lineAt(r.to).number;
    for (let n = a; n <= b; n++) {
      const line = doc.line(n);
      lines.set(line.from, { from: line.from, text: line.text });
    }
  }
  return [...lines.values()];
}

/** Replace each selected line's leading syntax with `marker(index)`. */
function setBlock(view: EditorView, marker: (index: number, indent: string) => string): boolean {
  const changes: { from: number; to: number; insert: string }[] = [];
  selectedLines(view.state).forEach((line, i) => {
    const m = LEAD.exec(line.text);
    const lead = m ? m[0].length : 0;
    const indent = m ? m[1] : '';
    if (line.text.trim() === '') return;
    changes.push({ from: line.from, to: line.from + lead, insert: indent + marker(i, indent) });
  });
  if (changes.length === 0) return false;
  view.dispatch({ changes, userEvent: 'input.format' });
  return true;
}

export const setHeading =
  (level: number): Command =>
  (view) =>
    setBlock(view, () => (level > 0 ? `${'#'.repeat(level)} ` : ''));

function allLinesHave(state: EditorState, test: (m: RegExpExecArray | null) => boolean): boolean {
  const lines = selectedLines(state).filter((l) => l.text.trim() !== '');
  return lines.length > 0 && lines.every((l) => test(LEAD.exec(l.text)));
}

const isBullet = (m: RegExpExecArray | null) => Boolean(m?.[2] && /^[-*+]$/.test(m[2]));
const isOrdered = (m: RegExpExecArray | null) => Boolean(m?.[2] && /^\d+[.)]$/.test(m[2]));
const isQuote = (m: RegExpExecArray | null) => Boolean(m?.[4]);

/** A list toggle: lines already in that kind of list become plain. */
export const toggleList =
  (kind: 'bullet' | 'ordered'): Command =>
  (view) => {
    if (allLinesHave(view.state, kind === 'bullet' ? isBullet : isOrdered))
      return setBlock(view, () => '');
    return setBlock(view, (i) => (kind === 'bullet' ? '- ' : `${i + 1}. `));
  };

export const toggleQuote: Command = (view) => {
  if (allLinesHave(view.state, isQuote)) return setBlock(view, () => '');
  return setBlock(view, () => '> ');
};

/** What the line under the selection's head is, for the block picker. */
export function blockKindAt(state: EditorState): BlockKind {
  const m = LEAD.exec(state.doc.lineAt(state.selection.main.head).text);
  if (!m) return 'text';
  if (m[3]) return `h${m[3].length}` as BlockKind;
  if (isBullet(m)) return 'bullet';
  if (isOrdered(m)) return 'ordered';
  if (isQuote(m)) return 'quote';
  return 'text';
}

const INLINE_NODE: Record<InlineKind, string> = {
  bold: 'StrongEmphasis',
  italic: 'Emphasis',
  code: 'InlineCode',
};
const MARK_NODES = new Set(['EmphasisMark', 'CodeMark']);

/** The innermost node named `name` that covers the whole selection. */
function enclosing(state: EditorState, name: string): SyntaxNode | null {
  const { from, to } = state.selection.main;
  for (let n: SyntaxNode | null = syntaxTree(state).resolveInner(from, 1); n; n = n.parent) {
    if (n.name === name && n.from <= from && n.to >= to) return n;
  }
  return null;
}

export function inlineStateAt(state: EditorState): Omit<FormatState, 'block'> {
  return {
    bold: enclosing(state, 'StrongEmphasis') !== null,
    italic: enclosing(state, 'Emphasis') !== null,
    code: enclosing(state, 'InlineCode') !== null,
    link: enclosing(state, 'Link') !== null,
  };
}

export function formatStateAt(state: EditorState): FormatState {
  return { block: blockKindAt(state), ...inlineStateAt(state) };
}

/**
 * Wrap the selection (or the word at the caret) in `mark`, or unwrap when it
 * already is: a selection inside a bold, italic or code span drops that
 * span's marks wherever they are, and one that carries the marks itself
 * (inside or just outside its edges) drops those.
 */
export const toggleInline =
  (mark: string): Command =>
  (view) => {
    const { state } = view;
    const kind: InlineKind = mark === '**' ? 'bold' : mark === '`' ? 'code' : 'italic';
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
  const link = enclosing(state, 'Link');
  if (link) {
    const url = link.getChild('URL');
    if (url) view.dispatch({ selection: { anchor: url.from, head: url.to } });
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
  switch (cmd) {
    case 'bold':
      return toggleInline('**')(view);
    case 'italic':
      return toggleInline('_')(view);
    case 'code':
      return toggleInline('`')(view);
    case 'link':
      return insertLink(view);
    case 'bullet':
    case 'ordered':
      return toggleList(cmd)(view);
    case 'quote':
      return toggleQuote(view);
    default:
      return setHeading(HEADING_LEVEL[cmd] ?? 0)(view);
  }
}

export function blockCommands(): Extension {
  return Prec.high(
    keymap.of([
      { key: 'Mod-Shift-0', run: setHeading(0) },
      { key: 'Mod-Shift-1', run: setHeading(1) },
      { key: 'Mod-Shift-2', run: setHeading(2) },
      { key: 'Mod-Shift-3', run: setHeading(3) },
      { key: 'Mod-Shift-4', run: setHeading(4) },
      { key: 'Mod-Shift-5', run: setHeading(5) },
      { key: 'Mod-Shift-6', run: setHeading(6) },
      { key: 'Mod-Shift-7', run: toggleList('ordered') },
      { key: 'Mod-Shift-8', run: toggleList('bullet') },
      { key: 'Mod-b', run: toggleInline('**') },
      { key: 'Mod-i', run: toggleInline('_') },
    ]),
  );
}
