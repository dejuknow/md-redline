import { EditorSelection, Prec, type Extension } from '@codemirror/state';
import { type Command, EditorView, keymap } from '@codemirror/view';

/**
 * Block and inline formatting as commands, because the markers themselves
 * are not editable in place: richMarkdown.ts draws a heading's hashes or a
 * bullet beside the line as an atomic widget so the text never moves while
 * it is edited. Changing a heading's level or turning a paragraph into a
 * list is therefore a command on the line, on the Google Docs bindings:
 * Mod-Shift-1..6 heading, Mod-Shift-0 paragraph, Mod-Shift-7 numbered list,
 * Mod-Shift-8 bulleted list, plus Mod-b and Mod-i for the inline marks.
 */

// A line's leading block syntax: indentation, then a list marker (with an
// optional task box) or a heading's hashes or a quote chevron.
const LEAD = /^(\s*)(?:([-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?|(#{1,6})\s+|(>)\s?)?/;

function selectedLines(view: EditorView) {
  const { doc } = view.state;
  const lines = new Map<number, { from: number; text: string }>();
  for (const r of view.state.selection.ranges) {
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
  selectedLines(view).forEach((line, i) => {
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

function allLinesHave(view: EditorView, test: (marker: string | undefined) => boolean): boolean {
  const lines = selectedLines(view).filter((l) => l.text.trim() !== '');
  return lines.length > 0 && lines.every((l) => test(LEAD.exec(l.text)?.[2]));
}

/** A list toggle: lines already in that kind of list become plain. */
export const toggleList =
  (kind: 'bullet' | 'ordered'): Command =>
  (view) => {
    const isKind = (marker: string | undefined) =>
      marker !== undefined &&
      (kind === 'bullet' ? /^[-*+]$/.test(marker) : /^\d+[.)]$/.test(marker));
    if (allLinesHave(view, isKind)) return setBlock(view, () => '');
    return setBlock(view, (i) => (kind === 'bullet' ? '- ' : `${i + 1}. `));
  };

/**
 * Wrap the selection (or the word at the caret) in `mark`, or unwrap it when
 * it already is, whether the marks sit inside the selection or just outside.
 */
export const toggleInline =
  (mark: string): Command =>
  (view) => {
    const { state } = view;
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
