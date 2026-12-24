import { ensureSyntaxTree, indentUnit, syntaxTree } from '@codemirror/language';
import {
  Annotation,
  EditorSelection,
  EditorState,
  type Extension,
  type Line,
  Prec,
  type StateCommand,
  Text,
  Transaction,
} from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import type { SyntaxNode } from '@lezer/common';
import { anchorRewrite } from './comments';
import { codeIndent, codeStarts, fenceAt, isFenceMarkLine } from './nestedBlocks';

/**
 * The keys of a code block in a list item or a quote, or set in by a space or
 * two. Its lines carry the item's indent or the quote's `>` in the file, which
 * the editor hides, so every key works from where the reader sees the line start: none can take
 * part of the indent (the line would leave the item or the quote, and split
 * the block), and a new line gets its own.
 */

/** The fence around `line` when something stands before it: an item's indent
 *  or marker, a quote's `>`, its own spaces. */
function nestedFence(state: EditorState, line: Line): SyntaxNode | null {
  // On a busy machine the parser can still be behind the last key, and a block
  // it has not reached would go unguarded.
  const upto = Math.min(state.doc.length, line.to + 2000);
  const fence = fenceAt(ensureSyntaxTree(state, upto, 100) ?? syntaxTree(state), line);
  if (!fence) return null;
  return fence.from > state.doc.lineAt(fence.from).from ? fence : null;
}

/** Whether `line` shows as empty: nothing but spaces past its hidden indent. */
const showsBlank = (doc: Text, line: Line, start: number | undefined) =>
  !doc.sliceString(start ?? line.from, line.to).trim();

/**
 * Deletes that would cut into a hidden indent. Taking text back to the line's
 * start stops at the indent; from the line's first character, the line joins
 * the one above, indent and all, as it would outside a list; and a line break
 * deleted forwards takes the next line's indent with it. A filter, so it holds
 * for every way to delete: a word, to the line's start, cutting a selection.
 */
const keepIndents = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged || !tr.isUserEvent('delete') || tr.annotation(anchorRewrite)) return tr;
  if (tr.isUserEvent('delete.dedent')) return tr;
  const { startState: state } = tr;
  const { doc } = state;
  const cuts: { from: number; to: number; insert: number }[] = [];
  tr.changes.iterChanges((from, to, _fromB, _toB, inserted) =>
    cuts.push({ from, to, insert: inserted.length }),
  );
  if (cuts.length !== 1 || cuts[0].insert) return tr;
  let [{ from, to }] = cuts;
  let insert = '';
  const first = doc.lineAt(from);
  const last = doc.lineAt(to);
  const fence = nestedFence(state, last);
  if (!fence || first.from < doc.lineAt(fence.from).from) return tr;
  const starts = codeStarts(doc, fence);
  const start = starts.get(last.number);
  if (first.number === last.number) {
    // The opening fence does not join the text above, nor leave the quote its
    // code is in.
    const mark = fence.firstChild!.from;
    if (to <= mark && last.to >= mark && /^[ \t>]*$/.test(state.sliceDoc(last.from, mark)))
      return [];
    if (start === undefined || from >= start) return tr;
    // Nothing the reader can see: selected, or ahead of a caret put there.
    if (to <= start && (!state.selection.main.empty || tr.isUserEvent('delete.forward'))) return [];
    from = to > start ? start : doc.line(last.number - 1).to;
  } else {
    // The whole block.
    if (from === first.from && to >= fence.to) return tr;
    // Whole lines, indents and all, up to the start of the last one, whose
    // text the caret goes to.
    if (from === first.from && to === last.from)
      return [tr, { selection: { anchor: from + (start ?? to) - to }, sequential: true }];
    from = Math.max(from, starts.get(first.number) ?? first.from);
    if (start !== undefined && to < start) to = start;
  }
  // Joined to an empty line with less than the block's indent, what is left of
  // the last line would start short of it.
  const onto = doc.lineAt(from);
  const indent = codeIndent(doc, fence);
  if (
    onto.number < last.number &&
    onto.length < indent.length &&
    showsBlank(doc, onto, starts.get(onto.number)) &&
    doc.sliceString(to, last.to).trim()
  ) {
    from = onto.from;
    insert = indent;
  }
  if (from === cuts[0].from && to === cuts[0].to && !insert) return tr;
  return {
    changes: { from, to, insert },
    selection: { anchor: from + insert.length },
    scrollIntoView: true,
    userEvent: tr.annotation(Transaction.userEvent),
  };
});

/** A change that has seen to the indents itself. */
const indented = Annotation.define<boolean>();

interface Edit {
  from: number;
  to: number;
  text: Text;
}

/** `edit` as it reads on screen, when it is in the code: past the hidden
 *  indents, each new line with the block's own. Null when it is right as it is.
 *  A `command` (Mod-Enter, or Enter ahead of the fence) may have copied the
 *  line's indent already. */
function fitEdit(state: EditorState, edit: Edit, command = false): Edit | null {
  const { doc } = state;
  const { from, to, text } = edit;
  const first = doc.lineAt(from);
  const last = doc.lineAt(to);
  const fence = nestedFence(state, first);
  if (!fence || to > fence.to) return null;
  // Whole lines taken out, indents and all.
  if (!text.length && from === first.from && to === last.from) return null;
  const starts = codeStarts(doc, fence);
  const indent = codeIndent(doc, fence);
  const lines = [...text.iterLines()];
  const start = starts.get(first.number);
  // On the opening fence: ahead of an item's marker, or its own text changing.
  if (first.number === doc.lineAt(fence.from).number) {
    if (from < fence.from && start === undefined) return null;
    if (from >= fence.from && last.number === first.number && lines.length === 1) return null;
  }
  let a = Math.max(from, Math.min(start ?? first.from, first.to));
  let b = Math.max(a, to);
  let head = '';
  if (first.length < indent.length && lines[0] && showsBlank(doc, first, start)) {
    a = first.from;
    b = Math.max(first.to, to);
    head = indent;
  }
  if (last.number > first.number) {
    const end = starts.get(last.number) ?? last.from;
    // The closing fence keeps its own line.
    if (isFenceMarkLine(fence, last)) b = to <= end ? Math.max(a, last.from - 1) : to;
    else b = Math.max(to, Math.min(end, last.to));
  }
  if (a === from && b === to && !head && lines.length === 1) return null;
  const bare = indent.includes('>') ? indent.trimEnd() : '';
  const out = lines.map((l, n) => {
    if (n === 0) return head + l;
    if (command && l.startsWith(indent)) return l;
    if (command && indent.startsWith(l)) return indent;
    return (l || n === lines.length - 1 ? indent : bare) + l;
  });
  return { from: a, to: b, text: Text.of(out) };
}

/** Where `pos`, a place in the document after `edit`, is after `fit`. */
function placeIn(edit: Edit, fit: Edit, pos: number): number {
  let off = Math.max(0, pos - edit.from);
  // Past the text put in: as far from what follows it as it was.
  if (off > edit.text.length) {
    const was = edit.to + off - edit.text.length;
    return fit.from + fit.text.length + Math.max(0, was - fit.to);
  }
  let at = fit.from;
  for (let n = 1; ; n++) {
    const { length } = edit.text.line(n);
    const now = fit.text.line(n).length;
    if (off <= length) return at + now - length + off;
    off -= length + 1;
    at += now + 1;
  }
}

const editsOf = (tr: Transaction): Edit[] => {
  const edits: Edit[] = [];
  tr.changes.iterChanges((from, to, _fromB, _toB, text) => edits.push({ from, to, text }));
  return edits;
};

/**
 * Text put into the code, typed over a selection, pasted or dragged there. A
 * selection from a line's start takes in an indent the reader cannot see, which
 * stays; each new line in the text gets the block's indent; and so does an
 * empty line that has less (in a file it seldom has any, and it looks like the
 * others). Text at the first column would end the list item, and the block
 * with it. Not under an input method, whose composition a changed edit would
 * break.
 */
const indentInput = EditorState.transactionFilter.of((tr) => {
  const drag = tr.isUserEvent('move.drop');
  if (!tr.docChanged || !(drag || tr.isUserEvent('input'))) return tr;
  if (tr.annotation(indented) || tr.annotation(anchorRewrite)) return tr;
  const other = ['input.type.compose', 'input.copyline', 'input.indent'];
  if (other.some((e) => tr.isUserEvent(e))) return tr;
  const { startState: state } = tr;
  const edits = editsOf(tr);
  if (!drag && (edits.length !== 1 || !edits[0].text.length)) return tr;
  const command = tr.annotation(Transaction.userEvent) === 'input';
  const fits = edits.map((e) => fitEdit(state, e, command));
  if (fits.every((f) => !f)) return tr;
  const changes = state.changes(
    edits.map((e, n) => {
      const { from, to, text } = fits[n] ?? e;
      return { from, to, insert: text };
    }),
  );
  // A drag selects what it dropped.
  const into = Math.max(
    0,
    edits.findIndex((e) => e.text.length),
  );
  const put = fits[into] ?? edits[into];
  const at = changes.mapPos(put.from, -1);
  const indent = put.text.line(1).length - edits[into].text.line(1).length;
  const { anchor, head } = tr.newSelection.main;
  // Typed text leaves the caret after it. The view has moved the one it gives
  // past the hidden indent, as if the old text were still there.
  const typed = tr.isUserEvent('input.type');
  const place = (pos: number) =>
    fits[0] ? placeIn(edits[0], fits[0], typed ? edits[0].from + edits[0].text.length : pos) : pos;
  return {
    changes,
    selection: drag
      ? { anchor: at + indent, head: at + put.text.length }
      : { anchor: place(anchor), head: place(head) },
    effects: tr.effects,
    scrollIntoView: tr.scrollIntoView,
    userEvent: tr.annotation(Transaction.userEvent),
    annotations: indented.of(true),
  };
});

/** Lines moved in or out with others around the block (select all, Shift+Tab):
 *  its hidden indents move only with the item they belong to. */
const keepNested = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged || tr.annotation(indented)) return tr;
  if (!tr.isUserEvent('delete.dedent') && !tr.isUserEvent('input.indent')) return tr;
  const { startState: state } = tr;
  const edits = editsOf(tr);
  const moved = new Set(edits.map((e) => state.doc.lineAt(e.from).from));
  const kept = edits.filter((e) => {
    const line = state.doc.lineAt(e.from);
    const fence = nestedFence(state, line);
    // The item's own line, marker and all.
    if (!fence || !codeStarts(state.doc, fence).has(line.number)) return true;
    let item = fence.parent;
    while (item && item.name !== 'ListItem') item = item.parent;
    return !!item && moved.has(state.doc.lineAt(item.from).from);
  });
  if (kept.length === edits.length) return tr;
  const changes = state.changes(kept.map(({ from, to, text }) => ({ from, to, insert: text })));
  return {
    changes,
    selection: state.selection.map(changes, 1),
    userEvent: tr.annotation(Transaction.userEvent),
    annotations: indented.of(true),
  };
});

/** Copied code leaves the indents behind, as it looks: it goes into other apps
 *  clean, and pasted back it gets the indent of where it lands. */
const copyClean = EditorView.clipboardOutputFilter.of((text, state) => {
  const { main, ranges } = state.selection;
  const { doc } = state;
  if (ranges.length > 1) return text;
  // With nothing selected, a copy takes the caret's line.
  const line = doc.lineAt(main.head);
  const { from, to } = main.empty ? line : main;
  if (text !== state.sliceDoc(from, to)) return text;
  const first = doc.lineAt(from).number;
  const last = doc.lineAt(to).number;
  const fence = nestedFence(state, doc.line(first));
  if (!fence || to > fence.to || (!main.empty && from < fence.firstChild!.to)) return text;
  const starts = codeStarts(doc, fence);
  // More than the code: the closing fence too, which needs its indent.
  if (last > first && isFenceMarkLine(fence, doc.line(last)) && to > (starts.get(last) ?? 0))
    return text;
  const out: string[] = [];
  for (let n = first; n <= last; n++) {
    const { from: lineFrom, to: lineTo } = doc.line(n);
    const start = Math.max(from, starts.get(n) ?? lineFrom);
    out.push(state.sliceDoc(start, Math.max(start, Math.min(to, lineTo))));
  }
  return out.join(state.lineBreak);
});

/** Enter: the new line carries the block's indent, then the code's own. */
const newLine: StateCommand = ({ state, dispatch }) => {
  if (state.selection.ranges.length > 1) return false;
  const { doc } = state;
  let { from, to } = state.selection.main;
  const line = doc.lineAt(from);
  const fence = nestedFence(state, line);
  if (!fence || to > fence.to) return false;
  const starts = codeStarts(doc, fence);
  // A selection of whole lines takes in indents that stay.
  from = Math.max(from, starts.get(line.number) ?? line.from);
  to = Math.max(from, to, Math.min(starts.get(doc.lineAt(to).number) ?? 0, doc.lineAt(to).to));
  if (from < fence.firstChild!.to) return false;
  const own =
    line.number === doc.lineAt(fence.from).number
      ? ''
      : /^[ \t]*/.exec(state.sliceDoc(starts.get(line.number) ?? line.from, from))![0];
  const insert = `${state.lineBreak}${codeIndent(doc, fence)}${own}`;
  dispatch(
    state.update({
      changes: { from, to, insert },
      selection: { anchor: from + insert.length },
      scrollIntoView: true,
      userEvent: 'input',
      annotations: indented.of(true),
    }),
  );
  return true;
};

/** Tab and Shift+Tab: the code's own indent, past the hidden one. */
const indentCode =
  (more: boolean): StateCommand =>
  ({ state, dispatch }) => {
    if (state.selection.ranges.length > 1) return false;
    const { doc } = state;
    const { from, to } = state.selection.main;
    const first = doc.lineAt(from);
    const fence = nestedFence(state, first);
    if (!fence || to > fence.to) return false;
    const starts = codeStarts(doc, fence);
    const unit = state.facet(indentUnit);
    const marks = fence.getChildren('CodeMark').map((m) => doc.lineAt(m.from).number);
    const indent = codeIndent(doc, fence);
    const cuts: { from: number; to?: number; insert?: string }[] = [];
    // Not the line a selection of whole lines ends at the start of.
    const end = doc.lineAt(to);
    const before = to > from && to <= (starts.get(end.number) ?? end.from) ? 1 : 0;
    for (let n = first.number; n <= end.number - before; n++) {
      if (marks.includes(n)) continue;
      const line = doc.line(n);
      const at = starts.get(n) ?? line.from;
      // An empty line short of the block's indent gets that too.
      const short = line.length < indent.length && showsBlank(doc, line, starts.get(n));
      if (more && short) cuts.push({ from: line.from, to: line.to, insert: indent + unit });
      else if (more) cuts.push({ from: at, insert: unit });
      else {
        const own = /^(?:\t| *)/.exec(state.sliceDoc(at, line.to))![0];
        const cut = own === '\t' ? 1 : Math.min(own.length, unit.length);
        if (cut) cuts.push({ from: at, to: at + cut });
      }
    }
    if (cuts.length) {
      const changes = state.changes(cuts);
      dispatch(
        state.update({
          changes,
          // A caret at the text's start stays at it.
          selection: state.selection.map(changes, 1),
          userEvent: more ? 'input.indent' : 'delete.dedent',
          annotations: indented.of(true),
        }),
      );
    }
    return true;
  };

/** Left from a line's first character goes to the end of the line above, not
 *  to the hidden indent's far side, which looks like the same place. */
const leaveStart =
  (extend: boolean): StateCommand =>
  ({ state, dispatch }) => {
    const { main, ranges } = state.selection;
    const line = state.doc.lineAt(main.head);
    if (ranges.length > 1 || line.number === 1 || (!extend && !main.empty)) return false;
    const fence = nestedFence(state, line);
    if (!fence || main.head !== codeStarts(state.doc, fence).get(line.number)) return false;
    const head = line.from - 1;
    dispatch(
      state.update({
        selection: extend ? EditorSelection.range(main.anchor, head) : { anchor: head },
        scrollIntoView: true,
        userEvent: 'select',
      }),
    );
    return true;
  };

export const nestedCodeKeys = (): Extension => [
  // First of the filters (the lowest runs first): the comments' read the edit
  // to keep their markers right, and what they return is left alone.
  Prec.lowest([keepIndents, indentInput, keepNested]),
  copyClean,
  Prec.highest(
    keymap.of([
      { key: 'Enter', run: newLine, shift: newLine },
      { key: 'Tab', run: indentCode(true), shift: indentCode(false) },
      { key: 'Mod-]', run: indentCode(true) },
      { key: 'Mod-[', run: indentCode(false) },
      { key: 'ArrowLeft', run: leaveStart(false), shift: leaveStart(true) },
      { mac: 'Ctrl-b', run: leaveStart(false), shift: leaveStart(true) },
      {
        key: 'Mod-ArrowLeft',
        mac: 'Alt-ArrowLeft',
        run: leaveStart(false),
        shift: leaveStart(true),
      },
    ]),
  ),
];
