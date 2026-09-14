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
} from './tableCommands';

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
