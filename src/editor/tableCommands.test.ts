// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import {
  tableAt,
  serializeTable,
  runTableCommand,
  tableNextCell,
  tablePrevCell,
  tableNextRow,
  tableAutoFormat,
  flushTableFormat,
  tableCellRange,
  tableSource,
  tableSourceField,
} from './tableCommands';
import { markerRepair } from './sync';

const DOC = 'before\n\n| Name | Age |\n|:---|---:|\n| Ann | 3 |\n| Bob | 4 |\n\nafter';

function viewOf(doc: string, anchor: number) {
  return new EditorView({
    state: EditorState.create({
      doc,
      selection: { anchor },
      extensions: [markdown({ base: markdownLanguage })],
    }),
  });
}
const inCell = (doc: string, needle: string) => doc.indexOf(needle) + 1;

describe('tableAt', () => {
  it('reads rows, alignments and the caret cell', () => {
    const v = viewOf(DOC, inCell(DOC, 'Bob'));
    const t = tableAt(v.state)!;
    expect(t.rows).toEqual([
      ['Name', 'Age'],
      ['Ann', '3'],
      ['Bob', '4'],
    ]);
    expect(t.aligns).toEqual(['left', 'right']);
    expect([t.row, t.col]).toEqual([2, 0]);
    expect(v.state.sliceDoc(t.from, t.to)).toBe(
      '| Name | Age |\n|:---|---:|\n| Ann | 3 |\n| Bob | 4 |',
    );
  });
  it('is null outside a table', () => {
    expect(tableAt(viewOf(DOC, 2).state)).toBeNull();
  });
  it('keeps an escaped pipe inside a cell', () => {
    const doc = '| a \\| b | c |\n|---|---|\n| 1 | 2 |';
    expect(tableAt(viewOf(doc, 2).state)!.rows[0]).toEqual(['a \\| b', 'c']);
  });
  it('leaves a table with a body row wider than its header to its source', () => {
    const doc = '| A | B |\n|---|---|\n| 1 | 2 | 3 |';
    expect(tableAt(viewOf(doc, 2).state)).toBeNull();
  });
  it('keeps a comment marker whole when its text holds a pipe', () => {
    const marker = '<!-- @comment{"id":"x","anchor":"b","text":"a | b"} -->';
    const doc = `| A | B |\n|---|---|\n| a | ${marker}b |`;
    const t = tableAt(viewOf(doc, 2).state)!;
    expect(t.rows[1]).toEqual(['a', `${marker}b`]);
    expect(t.aligns).toHaveLength(2);
  });
  it('keeps an incomplete marker whole between backticks in two cells', () => {
    const doc = '| A | B |\n|---|---|\n| `x <!-- @comment{"id":"ex|ample"} --> | y` |';
    const t = tableAt(viewOf(doc, 2).state)!;
    expect(t).not.toBeNull();
    expect(t.rows[1]).toHaveLength(2);
  });
});

describe('serializeTable', () => {
  it('pads columns and writes the alignment row', () => {
    const { text } = serializeTable(
      [
        ['Name', 'Age'],
        ['Ann', '3'],
      ],
      ['left', 'right'],
    );
    expect(text).toBe(
      '| Name | Age |\n| :--- | --: |\n| Ann  |   3 |'.replace('|   3 |', '| 3   |'),
    );
  });
});

describe('a table set in', () => {
  const LISTED = '- item\n\n  | A | B |\n  | - | - |\n  | c | d |\n\n- two\n';
  it('keeps its rows in the list item when a key adds one', () => {
    const v = viewOf(LISTED, inCell(LISTED, 'd |') - 1);
    expect(tableNextCell(v)).toBe(true);
    expect(v.state.doc.toString()).toBe(
      '- item\n\n  | A   | B   |\n  | --- | --- |\n  | c   | d   |\n  |     |     |\n\n- two\n',
    );
    // The caret is in the new row's first cell.
    const t = tableAt(v.state)!;
    expect([t.row, t.col]).toEqual([2, 0]);
  });
  it('sets the rows in as far as the marker on the first one', () => {
    const doc = '- | A | B |\n  | - | - |\n  | c | d |\n';
    const v = viewOf(doc, inCell(doc, 'c'));
    expect(runTableCommand(v, 'table-format')).toBe(true);
    expect(v.state.doc.toString()).toBe('- | A   | B   |\n  | --- | --- |\n  | c   | d   |\n');
  });
  it('is found from the start of its line, where its grid is', () => {
    const v = viewOf(LISTED, 0);
    const line = v.state.doc.line(3).from;
    expect(tableAt(v.state, line)!.from).toBe(line + 2);
    const cell = tableCellRange(v.state, line, 1, 1)!;
    expect(v.state.sliceDoc(cell.from, cell.to)).toBe('d');
  });
  it('has a source without the indent, which the page would read as code', () => {
    const doc = '- a\n  - b\n\n    | A |\n    | - |\n    | c |\n';
    const v = viewOf(doc, 0);
    const t = tableAt(v.state, v.state.doc.line(4).from)!;
    expect(tableSource(v.state, t.from, t.to)).toBe('| A |\n| - |\n| c |');
  });
});

describe('table commands', () => {
  it('adds a row below with the caret in the new row', () => {
    const v = viewOf(DOC, inCell(DOC, 'Ann'));
    runTableCommand(v, 'table-row-below');
    expect(v.state.doc.toString()).toContain('| Ann  | 3   |\n|      |     |\n| Bob  | 4   |');
    const t = tableAt(v.state)!;
    expect([t.row, t.col]).toEqual([2, 0]);
  });
  it('adds a column to the right and deletes it again', () => {
    const v = viewOf(DOC, inCell(DOC, 'Ann'));
    runTableCommand(v, 'table-col-right');
    expect(tableAt(v.state)!.rows[0]).toEqual(['Name', '', 'Age']);
    runTableCommand(v, 'table-col-delete');
    expect(tableAt(v.state)!.rows[0]).toEqual(['Name', 'Age']);
  });
  it('never deletes the header row', () => {
    const v = viewOf(DOC, inCell(DOC, 'Name'));
    expect(runTableCommand(v, 'table-row-delete')).toBe(false);
  });
  it('sets and clears a column alignment', () => {
    const v = viewOf(DOC, inCell(DOC, 'Name'));
    runTableCommand(v, 'table-align-center');
    expect(tableAt(v.state)!.aligns[0]).toBe('center');
    runTableCommand(v, 'table-align-center');
    expect(tableAt(v.state)!.aligns[0]).toBe('none');
  });
  it('Tab walks the cells and adds a row past the last', () => {
    const v = viewOf(DOC, inCell(DOC, 'Bob'));
    tableNextCell(v);
    expect(v.state.sliceDoc(v.state.selection.main.from, v.state.selection.main.to)).toBe('4');
    tableNextCell(v);
    expect(tableAt(v.state)!.rows).toHaveLength(4);
    expect([tableAt(v.state)!.row, tableAt(v.state)!.col]).toEqual([3, 0]);
    tablePrevCell(v);
    expect(v.state.sliceDoc(v.state.selection.main.from, v.state.selection.main.to)).toBe('4');
  });
  it('Enter moves to the cell below', () => {
    const v = viewOf(DOC, inCell(DOC, 'Ann'));
    tableNextRow(v);
    expect(v.state.sliceDoc(v.state.selection.main.from, v.state.selection.main.to)).toBe('Bob');
  });
  it('leaves Tab alone outside a table', () => {
    expect(tableNextCell(viewOf(DOC, 2))).toBe(false);
  });
});

describe('tableAutoFormat', () => {
  const doc = 'intro\n\n| Name | Age |\n|---|---|\n| Ann | 3 |\n\noutro';
  function viewWith(anchor: number) {
    return new EditorView({
      state: EditorState.create({
        doc,
        selection: { anchor },
        extensions: [markdown({ base: markdownLanguage }), tableAutoFormat],
      }),
      parent: document.body,
    });
  }
  const tick = () => new Promise((r) => setTimeout(r, 5));
  it('re-aligns an edited table once the caret leaves it', async () => {
    const v = viewWith(doc.indexOf('Ann') + 3);
    v.dispatch({
      changes: { from: doc.indexOf('Ann') + 3, insert: 'abelle' },
      selection: { anchor: doc.indexOf('Ann') + 9 },
    });
    await tick();
    expect(v.state.doc.toString()).toContain('| Annabelle | 3 |');
    v.dispatch({ selection: { anchor: 2 } });
    await tick();
    expect(v.state.doc.toString()).toContain(
      '| Name      | Age |\n| --------- | --- |\n| Annabelle | 3   |',
    );
    expect(v.state.selection.main.head).toBe(2);
    v.destroy();
  });
  it('re-aligns one an undo changed, though the editor repaired a marker with it', async () => {
    const at = doc.indexOf('Ann') + 3;
    const v = viewWith(at);
    const edit = v.state.update({ changes: { from: at, insert: 'abelle' } });
    const repair = edit.state.update({
      changes: { from: 0, insert: 'x' },
      annotations: markerRepair.of(true),
    });
    v.update([edit, repair]);
    v.dispatch({ selection: { anchor: 2 } });
    await tick();
    expect(v.state.doc.toString()).toContain('| Annabelle | 3   |');
    v.destroy();
  });
  it('leaves a table alone that only the editor’s own repair touched', async () => {
    const at = doc.indexOf('Ann') + 3;
    const v = viewWith(at);
    v.dispatch({
      changes: { from: at, insert: 'abelle' },
      annotations: markerRepair.of(true),
    });
    v.dispatch({ selection: { anchor: 2 } });
    await tick();
    expect(v.state.doc.toString()).toBe(doc.replace('Ann', 'Annabelle'));
    v.destroy();
  });
  it('leaves a table alone that the caret only passed through', async () => {
    const v = viewWith(doc.indexOf('Ann'));
    v.dispatch({ selection: { anchor: 2 } });
    await tick();
    expect(v.state.doc.toString()).toBe(doc);
    v.destroy();
  });
  it('flushes on demand before the view goes', async () => {
    const at = doc.indexOf('Ann') + 3;
    const v = viewWith(at);
    v.dispatch({ changes: { from: at, insert: 'x' } });
    flushTableFormat(v);
    expect(v.state.doc.toString()).toContain('| Annx | 3   |');
    v.destroy();
  });
  it('rewrites nothing when the edit broke the table', async () => {
    const v = viewWith(doc.indexOf('|---'));
    const from = doc.indexOf('|---');
    v.dispatch({ changes: { from, to: from + 9, insert: 'broken' } });
    v.dispatch({ selection: { anchor: 2 } });
    await tick();
    expect(v.state.doc.toString()).toContain('| Name | Age |\nbroken\n| Ann | 3 |');
    v.destroy();
  });
});

describe('tableCellRange', () => {
  it('maps a row and column to the cell text in the source', () => {
    const state = EditorState.create({
      doc: DOC,
      extensions: [markdown({ base: markdownLanguage })],
    });
    const r = tableCellRange(state, DOC.indexOf('| Name'), 2, 1)!;
    expect(state.sliceDoc(r.from, r.to)).toBe('4');
    const h = tableCellRange(state, DOC.indexOf('| Name'), 0, 0)!;
    expect(state.sliceDoc(h.from, h.to)).toBe('Name');
    expect(tableCellRange(state, DOC.indexOf('| Name'), 9, 0)).toBeNull();
  });
});

describe('Edit as markdown', () => {
  it('keeps the table as source until the caret leaves it', () => {
    const v = new EditorView({
      state: EditorState.create({
        doc: DOC,
        selection: { anchor: inCell(DOC, 'Ann') },
        extensions: [markdown({ base: markdownLanguage }), tableSourceField],
      }),
    });
    expect(runTableCommand(v, 'table-source')).toBe(true);
    const from = DOC.indexOf('| Name');
    expect(v.state.field(tableSourceField)).toBe(from);
    v.dispatch({
      changes: { from: 0, insert: 'x' },
      selection: { anchor: inCell(DOC, 'Bob') + 1 },
    });
    expect(v.state.field(tableSourceField)).toBe(from + 1);
    v.dispatch({ selection: { anchor: v.state.doc.length } });
    expect(v.state.field(tableSourceField)).toBeNull();
  });
});
