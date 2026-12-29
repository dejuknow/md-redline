import {
  EditorSelection,
  EditorState,
  Prec,
  StateEffect,
  StateField,
  type Extension,
} from '@codemirror/state';
import { type Command, EditorView, keymap, ViewPlugin, type ViewUpdate } from '@codemirror/view';
import { syntaxTree } from '@codemirror/language';
import type { SyntaxNode } from '@lezer/common';
import { externalSync, markerRepair } from './sync';
import { markerPatternRanges } from './comments';

/**
 * Table editing on the source. A table under the caret is read from the
 * syntax tree into rows of cell text plus a column alignment, changed as a
 * model, and written back whole with its pipes re-aligned, so the source
 * stays readable and a row or column can be added or removed without
 * counting pipes. Tab and Shift+Tab step between cells (Tab past the last
 * cell adds a row), Enter moves to the cell below (adding a row at the
 * bottom), and the block picker offers the row, column and alignment
 * commands while the caret is in a table.
 */

export type Align = 'left' | 'center' | 'right' | 'none';

export interface TableAt {
  from: number;
  to: number;
  /** Header row first, then body rows; the delimiter row is not a row. */
  rows: string[][];
  aligns: Align[];
  /** What every row after the first starts with: the indent that keeps the
   *  table in its list item, or the few spaces it was written with. */
  indent: string;
  /** The cell holding the caret (a caret on the delimiter row counts as
   *  the header row). */
  row: number;
  col: number;
}

export type TableCommand =
  | 'table-row-above'
  | 'table-row-below'
  | 'table-col-left'
  | 'table-col-right'
  | 'table-row-delete'
  | 'table-col-delete'
  | 'table-align-left'
  | 'table-align-center'
  | 'table-align-right'
  | 'table-format'
  | 'table-source';

export const TABLE_COMMANDS: ReadonlySet<string> = new Set<TableCommand>([
  'table-row-above',
  'table-row-below',
  'table-col-left',
  'table-col-right',
  'table-row-delete',
  'table-col-delete',
  'table-align-left',
  'table-align-center',
  'table-align-right',
  'table-format',
  'table-source',
]);

/** Show the table starting at this position as its markdown source. */
export const showTableSource = StateEffect.define<number>();

/**
 * The table the reader asked to edit as markdown ("Edit as markdown" in its
 * menu), by its start, or null. It stays source until the caret leaves it;
 * after that it is a grid again.
 */
export const tableSourceField = StateField.define<number | null>({
  create: () => null,
  update(value, tr) {
    if (value !== null && tr.docChanged) value = tr.changes.mapPos(value, 1);
    for (const e of tr.effects) if (e.is(showTableSource)) value = e.value;
    if (value === null) return null;
    const t = tableAt(tr.state, value);
    const head = tr.state.selection.main.head;
    if (!t || head < tr.state.doc.lineAt(t.from).from || head > t.to) return null;
    return t.from;
  },
});

function tableNode(state: EditorState, pos: number): SyntaxNode | null {
  const tree = syntaxTree(state);
  // From the start of an indented table's first line, where its grid is,
  // the table is past the indent.
  const line = state.doc.lineAt(pos);
  const indent = /^[ \t]*/.exec(line.text)![0].length;
  const at = Math.max(pos, line.from + indent);
  for (const p of at === pos ? [pos] : [pos, at]) {
    for (const side of [-1, 1] as const) {
      for (let n: SyntaxNode | null = tree.resolveInner(p, side); n; n = n.parent) {
        if (n.name === 'Table') return n;
      }
    }
  }
  return null;
}

/** What comes before a table on its first line, as the rows below it need
 *  it: a list marker there is spaces on them. */
function tableIndent(state: EditorState, from: number): string {
  return state.sliceDoc(state.doc.lineAt(from).from, from).replace(/[^ \t]/g, ' ');
}

/** A table's source without the indent its lines carry, which the renderer
 *  would take for code or for text above the table. */
export function tableSource(state: EditorState, from: number, to: number): string {
  const source = state.sliceDoc(from, to);
  return tableIndent(state, from) ? source.replace(/\n[ \t]+/g, '\n') : source;
}

/**
 * A row's cells as source ranges, split on its pipe delimiters. A pipe
 * inside a review comment's marker (in the comment's text) is not one:
 * the renderer keeps the marker whole, and splitting there would hand the
 * row an extra cell that formatting then writes out as a new column.
 */
function rowCells(state: EditorState, row: SyntaxNode): { from: number; to: number }[] {
  const markers = markerPatternRanges(state.sliceDoc(row.from, row.to)).map((m) => ({
    from: m.from + row.from,
    to: m.to + row.from,
  }));
  const pipes: number[] = [];
  for (let c = row.firstChild; c; c = c.nextSibling) {
    if (c.name !== 'TableDelimiter') continue;
    if (markers.some((m) => c.from > m.from && c.from < m.to)) continue;
    pipes.push(c.from);
  }
  const cells: { from: number; to: number }[] = [];
  let start = row.from;
  for (const p of pipes) {
    cells.push({ from: start, to: p });
    start = p + 1;
  }
  cells.push({ from: start, to: row.to });
  // A leading or trailing pipe leaves an empty segment at that end.
  if (cells.length > 1 && pipes[0] === row.from) cells.shift();
  if (cells.length > 1 && pipes[pipes.length - 1] === row.to - 1) cells.pop();
  return cells;
}

function parseAligns(text: string): Align[] {
  return text
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((seg) => {
      const s = seg.trim();
      if (s.startsWith(':') && s.endsWith(':')) return 'center';
      if (s.endsWith(':')) return 'right';
      if (s.startsWith(':')) return 'left';
      return 'none';
    });
}

/**
 * The source range of one cell's text (trimmed) in the table holding
 * `pos`, by row (header first) and column, or null. Lets a click on a
 * rendered cell land the caret in that cell's source.
 */
export function tableCellRange(
  state: EditorState,
  pos: number,
  row: number,
  col: number,
): { from: number; to: number } | null {
  const table = tableNode(state, pos);
  if (!table) return null;
  let index = 0;
  for (let child = table.firstChild; child; child = child.nextSibling) {
    if (child.name !== 'TableHeader' && child.name !== 'TableRow') continue;
    if (index === row) {
      const cell = rowCells(state, child)[col];
      if (!cell) return null;
      const raw = state.sliceDoc(cell.from, cell.to);
      // An empty cell (only padding) has no text to trim to: its text goes
      // after the first space, where serializeTable would put it.
      if (raw.trim() === '') {
        const at = cell.from + Math.min(1, raw.length);
        return { from: at, to: at };
      }
      const lead = raw.length - raw.trimStart().length;
      const trail = raw.length - raw.trimEnd().length;
      return { from: cell.from + lead, to: cell.to - trail };
    }
    index++;
  }
  return null;
}

/** The table holding `pos`, as a model, or null. */
export function tableAt(state: EditorState, pos = state.selection.main.head): TableAt | null {
  const table = tableNode(state, pos);
  if (!table) return null;
  // A table inside a blockquote carries the quote's own marks on every row;
  // writing it back as plain pipe text would strip them. Left to the source.
  if (table.getChildren('QuoteMark').length > 0) return null;
  const rows: string[][] = [];
  let aligns: Align[] = [];
  let row = 0;
  let col = 0;
  let rowIndex = 0;
  for (let child = table.firstChild; child; child = child.nextSibling) {
    if (child.name === 'TableDelimiter') {
      aligns = parseAligns(state.sliceDoc(child.from, child.to));
      // The caret on the delimiter line acts on the header row.
      if (pos >= child.from && pos <= child.to) row = 0;
      continue;
    }
    if (child.name !== 'TableHeader' && child.name !== 'TableRow') continue;
    const cells = rowCells(state, child);
    if (pos >= state.doc.lineAt(child.from).from && pos <= child.to) {
      row = rowIndex;
      col = cells.findIndex((c) => pos <= c.to);
      // Past the last cell (the caret at the row's end): the last column.
      if (col === -1) col = cells.length - 1;
    }
    rows.push(cells.map((c) => state.sliceDoc(c.from, c.to).trim()));
    rowIndex++;
  }
  if (rows.length === 0) return null;
  // A body row wider than the header: the renderer drops the extra cells,
  // and rewriting the table would turn them into a new column. Left to its
  // source, which keeps them as they are.
  if (rows.some((r) => r.length > rows[0].length)) return null;
  const cols = Math.max(...rows.map((r) => r.length), aligns.length);
  for (const r of rows) while (r.length < cols) r.push('');
  while (aligns.length < cols) aligns.push('none');
  return {
    from: table.from,
    to: table.to,
    rows,
    aligns: aligns.slice(0, cols),
    indent: tableIndent(state, table.from),
    row,
    col,
  };
}

const DELIM_WIDTH = 3;

/** The table as aligned source, its rows after the first set in by `indent`,
 *  plus where each cell's text starts. */
export function serializeTable(
  rows: string[][],
  aligns: Align[],
  indent = '',
): { text: string; cellStart: number[][] } {
  const cols = aligns.length;
  const widths = aligns.map((_, c) =>
    Math.max(DELIM_WIDTH, ...rows.map((r) => (r[c] ?? '').length)),
  );
  const lines: string[] = [];
  const cellStart: number[][] = [];
  let offset = 0;
  const pushRow = (cells: string[]) => {
    const starts: number[] = [];
    let line = lines.length ? `${indent}|` : '|';
    for (let c = 0; c < cols; c++) {
      line += ' ';
      starts.push(offset + line.length);
      line += (cells[c] ?? '').padEnd(widths[c]) + ' |';
    }
    cellStart.push(starts);
    lines.push(line);
    offset += line.length + 1;
  };
  pushRow(rows[0] ?? []);
  const delim =
    `${indent}|` +
    aligns
      .map((a, c) => {
        const w = widths[c];
        if (a === 'left') return ' :' + '-'.repeat(w - 1) + ' |';
        if (a === 'right') return ' ' + '-'.repeat(w - 1) + ': |';
        if (a === 'center') return ' :' + '-'.repeat(w - 2) + ': |';
        return ' ' + '-'.repeat(w) + ' |';
      })
      .join('');
  lines.push(delim);
  offset += delim.length + 1;
  for (let r = 1; r < rows.length; r++) pushRow(rows[r]);
  return { text: lines.join('\n'), cellStart };
}

/**
 * Write `rows`/`aligns` back over the table and put the caret in the cell
 * `target`: selecting its text (so typing replaces it) or, with `select`
 * false, at its end.
 */
function commit(
  view: EditorView,
  table: TableAt,
  rows: string[][],
  aligns: Align[],
  target: { row: number; col: number },
  select = true,
): boolean {
  const { text, cellStart } = serializeTable(rows, aligns, table.indent);
  const r = Math.min(target.row, rows.length - 1);
  const c = Math.min(target.col, aligns.length - 1);
  const start = table.from + cellStart[r][c];
  const end = start + (rows[r][c] ?? '').length;
  const selection = select ? EditorSelection.range(start, end) : { anchor: end };
  // An already aligned table gets no replacement (Tab across it is then a
  // caret move, not an edit that saves and enters the undo history).
  if (view.state.sliceDoc(table.from, table.to) === text) {
    view.dispatch({ selection });
    return true;
  }
  view.dispatch({
    changes: { from: table.from, to: table.to, insert: text },
    selection,
    userEvent: 'input.format',
  });
  return true;
}

const clone = (rows: string[][]) => rows.map((r) => [...r]);

/** Re-align the table's pipes, keeping the caret in its cell. */
export const formatTable: Command = (view) => {
  const t = tableAt(view.state);
  if (!t) return false;
  return commit(view, t, t.rows, t.aligns, { row: t.row, col: t.col }, false);
};

export function runTableCommand(view: EditorView, cmd: TableCommand): boolean {
  const t = tableAt(view.state);
  if (!t) return false;
  const rows = clone(t.rows);
  const aligns = [...t.aligns];
  const empty = () => aligns.map(() => '');
  switch (cmd) {
    case 'table-format':
      return formatTable(view);
    case 'table-source':
      // The caret stays where it is, in the cell the menu was opened on.
      view.dispatch({ effects: showTableSource.of(t.from) });
      return true;
    case 'table-row-above': {
      // Nothing goes above the header; a new row there is the first body row.
      const at = Math.max(1, t.row);
      rows.splice(at, 0, empty());
      return commit(view, t, rows, aligns, { row: at, col: t.col });
    }
    case 'table-row-below':
      rows.splice(t.row + 1, 0, empty());
      return commit(view, t, rows, aligns, { row: t.row + 1, col: t.col });
    case 'table-col-left':
    case 'table-col-right': {
      const at = cmd === 'table-col-left' ? t.col : t.col + 1;
      for (const r of rows) r.splice(at, 0, '');
      aligns.splice(at, 0, 'none');
      return commit(view, t, rows, aligns, { row: t.row, col: at });
    }
    case 'table-row-delete':
      // The header stays: a table without one is not a table.
      if (t.row === 0 || rows.length < 2) return false;
      rows.splice(t.row, 1);
      return commit(view, t, rows, aligns, { row: Math.min(t.row, rows.length - 1), col: t.col });
    case 'table-col-delete':
      if (aligns.length < 2) return false;
      for (const r of rows) r.splice(t.col, 1);
      aligns.splice(t.col, 1);
      return commit(view, t, rows, aligns, { row: t.row, col: Math.min(t.col, aligns.length - 1) });
    case 'table-align-left':
    case 'table-align-center':
    case 'table-align-right': {
      const next = cmd.slice('table-align-'.length) as Align;
      // Picking the alignment a column already has clears it.
      aligns[t.col] = aligns[t.col] === next ? 'none' : next;
      return commit(view, t, rows, aligns, { row: t.row, col: t.col });
    }
  }
}

/** Tab: the next cell, and a new row past the last one. */
export const tableNextCell: Command = (view) => {
  const t = tableAt(view.state);
  if (!t) return false;
  const rows = clone(t.rows);
  let { row, col } = t;
  if (col + 1 < t.aligns.length) col++;
  else if (row + 1 < rows.length) {
    row++;
    col = 0;
  } else {
    rows.push(t.aligns.map(() => ''));
    row++;
    col = 0;
  }
  return commit(view, t, rows, t.aligns, { row, col });
};

/** Shift+Tab: the previous cell; stays put in the first. */
export const tablePrevCell: Command = (view) => {
  const t = tableAt(view.state);
  if (!t) return false;
  let { row, col } = t;
  if (col > 0) col--;
  else if (row > 0) {
    row--;
    col = t.aligns.length - 1;
  }
  return commit(view, t, t.rows, t.aligns, { row, col });
};

/** Enter: the cell below, adding a row at the bottom. */
export const tableNextRow: Command = (view) => {
  const t = tableAt(view.state);
  if (!t) return false;
  const rows = clone(t.rows);
  if (t.row + 1 >= rows.length) rows.push(t.aligns.map(() => ''));
  return commit(view, t, rows, t.aligns, { row: t.row + 1, col: t.col });
};

/**
 * Re-aligns a table once the caret leaves it (or the editor loses focus),
 * and only a table that was edited while the caret was inside: typing in a
 * cell throws the columns out of line, and rewriting on every keystroke
 * would move the caret and the columns under the reader's eyes. A table the
 * caret merely passed through is never rewritten, so the file changes only
 * where the person changed it. An edit that left the block no longer a
 * table rewrites nothing. The unmount path (switching to the reading view)
 * flushes it explicitly, since a destroyed view cannot dispatch.
 */
class TableAutoFormat {
  private dirty: { from: number; to: number } | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly view: EditorView;
  constructor(view: EditorView) {
    this.view = view;
  }
  update(u: ViewUpdate) {
    // An external rewrite (an agent edit, a reload) can move or remove the
    // table wholesale; a range mapped through it may point at something
    // else, so the pending alignment is dropped rather than remapped.
    if (this.dirty && u.docChanged && u.transactions.some((tr) => tr.annotation(externalSync))) {
      this.dirty = null;
      return;
    }
    if (this.dirty && u.docChanged) {
      this.dirty = {
        from: u.changes.mapPos(this.dirty.from, -1),
        to: u.changes.mapPos(this.dirty.to, 1),
      };
    }
    const head = u.state.selection.main.head;
    // The editor's own repair of a marker is no one's edit, but the undo it
    // can come with is.
    if (
      u.transactions.some((tr) => tr.docChanged && !tr.annotation(markerRepair)) &&
      !u.transactions.some((tr) => tr.annotation(externalSync))
    ) {
      const t = tableAt(u.state, head);
      if (t) this.dirty = { from: t.from, to: t.to };
    }
    if (!this.dirty) return;
    const left = head < this.dirty.from || head > this.dirty.to;
    const blurred = u.focusChanged && !u.view.hasFocus;
    // Dispatching inside an update is not allowed; the flush is deferred.
    if ((left || blurred) && this.timer === null) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.flush();
      }, 0);
    }
  }
  /** Write the edited table back aligned, if it is still a table and is
   *  not aligned already. Safe to call at any time outside an update. */
  flush() {
    const d = this.dirty;
    this.dirty = null;
    if (!d) return;
    const t = tableAt(this.view.state, Math.min(d.from, this.view.state.doc.length));
    if (!t || t.to < d.from || t.from > d.to) return;
    const { text } = serializeTable(t.rows, t.aligns, t.indent);
    if (text === this.view.state.sliceDoc(t.from, t.to)) return;
    this.view.dispatch({
      changes: { from: t.from, to: t.to, insert: text },
      userEvent: 'input.format',
    });
  }
  destroy() {
    if (this.timer !== null) clearTimeout(this.timer);
  }
}

export const tableAutoFormat = ViewPlugin.fromClass(TableAutoFormat);

/**
 * Change the table holding `pos` as a model and write it back aligned,
 * without moving the selection. `mutate` may add rows or columns. Returns
 * the table's start, or null when there is no table there. Used by the
 * rendered table's cell editors, which keep the caret in a cell, not in the
 * source.
 */
export function rewriteTableAt(
  view: EditorView,
  pos: number,
  mutate?: (rows: string[][], aligns: Align[]) => void,
): number | null {
  const { state } = view;
  const t = tableAt(state, pos);
  if (!t) return null;
  const rows = clone(t.rows);
  const aligns = [...t.aligns];
  mutate?.(rows, aligns);
  const { text, cellStart } = serializeTable(rows, aligns, t.indent);
  if (text === state.sliceDoc(t.from, t.to)) return t.from;
  // The whole table is replaced, which would map a caret inside it to its
  // start; the caret keeps its cell and its place in that cell's text.
  const head = state.selection.main.head;
  let selection: { anchor: number } | undefined;
  const at = head >= t.from && head <= t.to ? tableAt(state, head) : null;
  if (at && at.row < rows.length && at.col < aligns.length) {
    const range = tableCellRange(state, head, at.row, at.col);
    const offset = range
      ? Math.max(0, Math.min(head - range.from, rows[at.row][at.col].length))
      : 0;
    selection = { anchor: t.from + cellStart[at.row][at.col] + offset };
  }
  view.dispatch({
    changes: { from: t.from, to: t.to, insert: text },
    selection,
    userEvent: 'input.format',
  });
  return t.from;
}

/** Align an edited table now, before the view goes away. */
export function flushTableFormat(view: EditorView) {
  view.plugin(tableAutoFormat)?.flush();
}

export function tableKeymap(): Extension {
  return Prec.high(
    keymap.of([
      { key: 'Tab', run: tableNextCell },
      { key: 'Shift-Tab', run: tablePrevCell },
      { key: 'Enter', run: tableNextRow },
    ]),
  );
}
