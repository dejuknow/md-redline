import { type EditorState, Facet, Prec, type Extension } from '@codemirror/state';
import { type EditorView, keymap, ViewPlugin, type ViewUpdate } from '@codemirror/view';
import { undo, redo } from '@codemirror/commands';
import { tableAt, tableCellRange, rewriteTableAt } from './tableCommands';
import { searchConfig } from './search';

/**
 * Editing a rendered table in place. The table stays a grid while editing:
 * a click on a cell turns just that cell into a small plain-text field
 * holding the cell's markdown, and every keystroke is written into that
 * cell's span of the source through the main editor, so undo, autosave and
 * the diff overlay see an ordinary edit. The rest of the grid keeps its
 * rendered form and is redrawn from the source as it changes.
 *
 * A cell whose source holds HTML (a review comment marker among it) is not
 * edited here: a plain-text field would show the marker and let it be typed
 * over. A click there opens the table's source as before.
 */

const EDITING = 'data-cell-editing';

/**
 * Opens the block picker (with its row, column and alignment commands) at a
 * rect. The picker reads the editor's selection, which is kept in the source
 * of the cell being edited, so its commands act on that cell.
 */
export const tableMenu = Facet.define<(rect: DOMRect) => void, ((rect: DOMRect) => void) | null>({
  combine: (values) => values[0] ?? null,
});

interface TableCellsHandle {
  open: (row: number, col: number, caret: Caret) => boolean;
  /** After a redraw: the cell holding the editor's selection (a row or
   *  column command puts it in the new cell), else the cell at row, col. */
  reopen: (row: number, col: number) => void;
}
const handles = new WeakMap<HTMLElement, TableCellsHandle>();

/** A pipe inside a cell is written escaped, so it cannot split the row. */
export function cellDisplayText(raw: string): string {
  return raw.replace(/\\\|/g, '|');
}

export function cellSourceText(text: string): string {
  return text
    .replace(/\r?\n/g, ' ')
    .trim()
    .replace(/(?<!\\)\|/g, '\\|');
}

export function cellEditableInPlace(raw: string): boolean {
  return !raw.includes('<');
}

/** Rows of cell text from a table's source, header first, delimiter row
 *  skipped. Cells split on unescaped pipes, as GFM does. */
export function parseTableSource(source: string): string[][] {
  return source
    .split('\n')
    .filter((_, i) => i !== 1)
    .map((line) => {
      let l = line.trim();
      if (l.startsWith('|')) l = l.slice(1);
      if (l.endsWith('|') && !l.endsWith('\\|')) l = l.slice(0, -1);
      return l.split(/(?<!\\)\|/).map((c) => c.trim());
    });
}

/** Number every rendered cell by row (header first) and column. */
export function tagCells(root: HTMLElement): void {
  root.querySelectorAll('tr').forEach((tr, r) => {
    Array.from(tr.children).forEach((cell, c) => {
      if (!(cell instanceof HTMLElement)) return;
      cell.dataset.row = String(r);
      cell.dataset.col = String(c);
    });
  });
}

function cellAt(root: HTMLElement, row: number, col: number): HTMLElement | null {
  return root.querySelector<HTMLElement>(`[data-row="${row}"][data-col="${col}"]`);
}

function position(cell: HTMLElement): { row: number; col: number } {
  return { row: Number(cell.dataset.row), col: Number(cell.dataset.col) };
}

type Caret = 'start' | 'end';

function placeCaret(el: HTMLElement, where: Caret) {
  const sel = el.ownerDocument.getSelection();
  if (!sel) return;
  const range = el.ownerDocument.createRange();
  range.selectNodeContents(el);
  range.collapse(where === 'start');
  sel.removeAllRanges();
  sel.addRange(range);
}

/** The caret's offset in the cell's text, or null for a non-empty selection. */
function caretOffset(el: HTMLElement): number | null {
  const sel = el.ownerDocument.getSelection();
  if (!sel || sel.rangeCount === 0 || !sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  const before = el.ownerDocument.createRange();
  before.selectNodeContents(el);
  before.setEnd(range.startContainer, range.startOffset);
  return before.toString().length;
}

function beginEditing(cell: HTMLElement, text: string, caret: Caret) {
  if (!cell.isConnected) return;
  cell.setAttribute(EDITING, '');
  cell.contentEditable = 'plaintext-only';
  cell.spellcheck = false;
  cell.textContent = text;
  cell.focus({ preventScroll: true });
  placeCaret(cell, caret);
}

function endEditing(cell: HTMLElement) {
  cell.removeAttribute(EDITING);
  cell.removeAttribute('contenteditable');
}

/**
 * Hold every column at its rendered width while a cell is open: the cell
 * shows its markdown, which can be wider than the rendered text (a code
 * span's backticks), and the grid should not shift under the reader. Long
 * text wraps inside the cell instead.
 */
function lockColumns(dom: HTMLElement) {
  const table = dom.querySelector('table');
  if (!table || table.querySelector('colgroup[data-cell-lock]')) return;
  const first = table.querySelector('tr');
  if (!first) return;
  const widths = Array.from(first.children, (c) => c.getBoundingClientRect().width);
  const group = document.createElement('colgroup');
  group.setAttribute('data-cell-lock', '');
  for (const w of widths) {
    const col = document.createElement('col');
    col.style.width = `${w}px`;
    group.appendChild(col);
  }
  table.style.width = `${table.getBoundingClientRect().width}px`;
  table.style.tableLayout = 'fixed';
  table.prepend(group);
}

function unlockColumns(dom: HTMLElement) {
  const table = dom.querySelector('table');
  if (!table) return;
  table.querySelector('colgroup[data-cell-lock]')?.remove();
  table.style.removeProperty('width');
  table.style.removeProperty('table-layout');
}

/**
 * Bring the grid in `dom` up to date with `html` (the table rendered from
 * its new source). A cell being edited keeps its element, and with it the
 * caret, unless the change came from elsewhere (an undo, an agent edit),
 * when its text is replaced. A change to the table's shape redraws it
 * whole and puts the field back in the same cell.
 */
export function syncTableCells(dom: HTMLElement, html: string, source: string): void {
  const editing = dom.querySelector<HTMLElement>(`[${EDITING}]`);
  const next = document.createElement('div');
  next.innerHTML = html;
  tagCells(next);
  const oldRows = Array.from(dom.querySelectorAll('tr'));
  const newRows = Array.from(next.querySelectorAll('tr'));
  const sameShape =
    oldRows.length > 0 &&
    oldRows.length === newRows.length &&
    oldRows.every((tr, i) => tr.children.length === newRows[i].children.length);
  const at = editing ? position(editing) : null;
  const want = at ? cellDisplayText(parseTableSource(source)[at.row]?.[at.col] ?? '') : '';
  if (!sameShape) {
    // A row or column came or went: redraw whole, and put the field back
    // in the same cell once the editor's update has finished. The margin
    // grip is not part of the rendered table and is kept.
    const grip = dom.querySelector('[data-table-handle]');
    dom.innerHTML = html;
    if (grip) dom.appendChild(grip);
    tagCells(dom);
    if (at) queueMicrotask(() => handles.get(dom)?.reopen(at.row, at.col));
    return;
  }
  // Same shape: cells are updated in place, so an element someone is about
  // to focus (moving from cell to cell) is never swapped out from under them.
  newRows.forEach((tr, r) => {
    Array.from(tr.children).forEach((fresh, c) => {
      const old = oldRows[r].children[c] as HTMLElement;
      // The cell being edited keeps its text and caret, but takes the
      // column's alignment like the rest.
      if (old !== editing && old.innerHTML !== fresh.innerHTML) old.innerHTML = fresh.innerHTML;
      for (const attr of ['style', 'align', 'class']) {
        const v = fresh.getAttribute(attr);
        if (v === null) old.removeAttribute(attr);
        else old.setAttribute(attr, v);
      }
    });
  });
  // Typing keeps padding spaces the source trims away, so only a change to
  // the trimmed text means the cell was changed from outside the field.
  if (editing && (editing.textContent ?? '').trim() !== want.trim()) {
    editing.textContent = want;
    placeCaret(editing, 'end');
  }
}

/**
 * Wire a rendered table's cells for editing in place. `render` turns table
 * source into the grid's HTML. Returns false from the click hook when the
 * clicked cell cannot be edited in place, so the caller opens the source.
 */
export function installTableCells(
  dom: HTMLElement,
  view: EditorView,
  render: (source: string) => string,
): { editCell: (cell: HTMLElement) => boolean } {
  tagCells(dom);
  // posAtDOM is resolved live: CodeMirror reuses this DOM across edits.
  const tablePos = () => view.posAtDOM(dom);

  // The open cell's row gets a grip in the margin, where the line handle
  // sits for other lines; it opens the row and column commands.
  const grip = document.createElement('button');
  grip.type = 'button';
  grip.className = 'mdr-line-handle mdr-table-handle';
  grip.setAttribute('data-table-handle', '');
  grip.setAttribute('aria-label', 'Table commands');
  grip.title = 'Rows and columns';
  grip.tabIndex = -1;
  grip.hidden = true;
  grip.contentEditable = 'false';
  dom.appendChild(grip);
  const placeGrip = () => {
    const cell = dom.querySelector<HTMLElement>(`[${EDITING}]`);
    const tr = cell?.closest('tr');
    if (!tr) {
      grip.hidden = true;
      return;
    }
    const top = tr.getBoundingClientRect();
    const base = dom.getBoundingClientRect();
    grip.style.top = `${Math.round(top.top - base.top + top.height / 2 - 9)}px`;
    grip.hidden = false;
  };
  const showMenu = (rect: DOMRect) => {
    const menu = view.state.facet(tableMenu);
    if (menu) menu(rect);
  };
  grip.addEventListener('mousedown', (e) => {
    // The cell keeps focus, and the widget's own handler (which moves the
    // caret to the table) never sees the press.
    e.preventDefault();
    e.stopPropagation();
  });
  grip.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    showMenu(grip.getBoundingClientRect());
  });

  const rawCell = (row: number, col: number): string | null => {
    const t = tableAt(view.state, tablePos());
    if (!t) return null;
    return t.rows[row]?.[col] ?? null;
  };

  /** Redraw every cell not being edited from the current source. */
  const refresh = () => {
    const t = tableAt(view.state, tablePos());
    if (!t) return;
    const source = view.state.sliceDoc(t.from, t.to);
    syncTableCells(dom, render(source), source);
  };

  const open = (row: number, col: number, caret: Caret): boolean => {
    const cell = cellAt(dom, row, col);
    const raw = rawCell(row, col);
    if (!cell || raw === null || !cellEditableInPlace(raw)) return false;
    const current = dom.querySelector<HTMLElement>(`[${EDITING}]`);
    if (current && current !== cell) endEditing(current);
    lockColumns(dom);
    beginEditing(cell, cellDisplayText(raw), caret);
    // The editor's selection waits in the cell's source (the editor itself
    // no longer has focus, so nothing reveals): the block picker and the
    // table commands read it to know which cell they act on.
    const range = tableCellRange(view.state, tablePos(), row, col);
    if (range) view.dispatch({ selection: { anchor: range.to } });
    placeGrip();
    return true;
  };

  const leaveTable = (where: 'before' | 'after') => {
    const current = dom.querySelector<HTMLElement>(`[${EDITING}]`);
    if (current) endEditing(current);
    unlockColumns(dom);
    grip.hidden = true;
    const t = tableAt(view.state, tablePos());
    if (!t) return;
    const len = view.state.doc.length;
    const anchor = where === 'before' ? Math.max(0, t.from - 1) : Math.min(len, t.to + 1);
    view.dispatch({ selection: { anchor }, scrollIntoView: true });
    view.focus();
  };

  /**
   * Once the grid is left for good: drop a row that Tab or Enter added at
   * the bottom and nobody typed in, and align the table's source if it was
   * edited. Checked a moment later, because a command picked from the table
   * menu hands focus to the editor before the grid takes it back; a cell
   * open again by then means the reader never left.
   */
  const finishTable = () => {
    const pending = dom.dataset.pendingRow;
    const dirty = dom.dataset.cellDirty !== undefined;
    if (pending === undefined && !dirty) return;
    setTimeout(() => {
      if (!dom.isConnected || dom.querySelector(`[${EDITING}]`)) return;
      delete dom.dataset.pendingRow;
      delete dom.dataset.cellDirty;
      const pos = tablePos();
      const t = tableAt(view.state, pos);
      if (!t) return;
      const p = pending === undefined ? -1 : Number(pending);
      const drop = p > 0 && p === t.rows.length - 1 && t.rows[p].every((c) => c === '');
      rewriteTableAt(view, pos, drop ? (rs) => rs.splice(p, 1) : undefined);
    }, 50);
  };

  dom.addEventListener('input', (e) => {
    const cell = (e.target as HTMLElement).closest<HTMLElement>(`[${EDITING}]`);
    if (!cell) return;
    const { row, col } = position(cell);
    const range = tableCellRange(view.state, tablePos(), row, col);
    if (!range) return;
    const insert = cellSourceText(cell.textContent ?? '');
    if (view.state.sliceDoc(range.from, range.to) === insert) return;
    dom.dataset.cellDirty = '';
    view.dispatch({
      changes: { from: range.from, to: range.to, insert },
      selection: { anchor: range.from + insert.length },
      userEvent: 'input.type',
    });
    placeGrip();
  });

  dom.addEventListener('focusout', (e) => {
    const cell = (e.target as HTMLElement).closest<HTMLElement>('td,th');
    if (!cell) return;
    if (cell.hasAttribute(EDITING)) endEditing(cell);
    refresh();
    const to = e.relatedTarget as Node | null;
    if (!to || !dom.contains(to)) {
      unlockColumns(dom);
      grip.hidden = true;
      finishTable();
    }
  });

  // A right-click on a cell opens the same row and column commands.
  dom.addEventListener('contextmenu', (e) => {
    const cell = (e.target as HTMLElement).closest<HTMLElement>('td,th');
    if (!cell) return;
    if (!cell.hasAttribute(EDITING)) {
      const { row, col } = position(cell);
      if (!open(row, col, 'end')) return;
    }
    e.preventDefault();
    e.stopPropagation();
    showMenu(new DOMRect(e.clientX, e.clientY, 0, 0));
  });

  const reopen = (row: number, col: number) => {
    const head = view.state.selection.main.head;
    const t = tableAt(view.state, tablePos());
    const at = t && head >= t.from && head <= t.to ? cellSelection(view.state) : null;
    if (at && open(at.row, at.col, 'end')) return;
    open(row, col, 'end');
  };
  handles.set(dom, { open, reopen });

  dom.addEventListener('keydown', (e) => {
    const cell = (e.target as HTMLElement).closest<HTMLElement>(`[${EDITING}]`);
    if (!cell) return;
    const t = tableAt(view.state, tablePos());
    if (!t) return;
    const rows = t.rows.length;
    const cols = t.aligns.length;
    const { row, col } = position(cell);
    const mod = e.metaKey || e.ctrlKey;
    const handled = () => {
      e.preventDefault();
      e.stopPropagation();
    };
    const addRowThen = (r: number, c: number) => {
      endEditing(cell);
      rewriteTableAt(view, tablePos(), (rs, aligns) => rs.push(aligns.map(() => '')));
      dom.dataset.cellDirty = '';
      dom.dataset.pendingRow = String(r);
      open(r, c, 'end');
    };

    if (mod && !e.altKey && e.key.toLowerCase() === 'z') {
      handled();
      if (e.shiftKey) redo(view);
      else undo(view);
      return;
    }
    if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'y') {
      handled();
      redo(view);
      return;
    }
    if (mod || e.altKey) return;

    switch (e.key) {
      case 'Tab': {
        handled();
        if (e.shiftKey) {
          if (col > 0) open(row, col - 1, 'end');
          else if (row > 0) open(row - 1, cols - 1, 'end');
          return;
        }
        if (col + 1 < cols) open(row, col + 1, 'end');
        else if (row + 1 < rows) open(row + 1, 0, 'end');
        else addRowThen(row + 1, 0);
        return;
      }
      case 'Enter': {
        handled();
        if (e.shiftKey) return;
        if (row + 1 < rows) {
          open(row + 1, col, 'end');
          return;
        }
        // The last row works like a list: Enter adds a row, and Enter on a
        // body row still empty removes it and leaves the table, so finishing
        // with Enter never leaves a blank row behind.
        if (row > 0 && t.rows[row].every((c) => c === '')) {
          endEditing(cell);
          rewriteTableAt(view, tablePos(), (rs) => rs.splice(row, 1));
          leaveTable('after');
          return;
        }
        addRowThen(row + 1, col);
        return;
      }
      case 'ArrowUp':
        handled();
        if (row > 0) open(row - 1, col, 'end');
        else leaveTable('before');
        return;
      case 'ArrowDown':
        handled();
        if (row + 1 < rows) open(row + 1, col, 'end');
        else leaveTable('after');
        return;
      case 'ArrowLeft': {
        if (e.shiftKey || caretOffset(cell) !== 0) return;
        handled();
        if (col > 0) open(row, col - 1, 'end');
        else if (row > 0) open(row - 1, cols - 1, 'end');
        else leaveTable('before');
        return;
      }
      case 'ArrowRight': {
        if (e.shiftKey || caretOffset(cell) !== (cell.textContent ?? '').length) return;
        handled();
        if (col + 1 < cols) open(row, col + 1, 'start');
        else if (row + 1 < rows) open(row + 1, 0, 'start');
        else leaveTable('after');
        return;
      }
      case 'Escape':
        handled();
        leaveTable('after');
        return;
    }
  });

  return {
    editCell: (cell) => {
      const { row, col } = position(cell);
      return open(row, col, 'end');
    },
  };
}

/**
 * The table cell the editor's selection sits in, when the whole selection
 * is inside one cell the grid can edit: a caret, or a row, column or
 * alignment command selecting that cell's text (written for the source,
 * where typing replaces it; the grid opens the cell with the caret at the
 * end instead). Null for anything else, which leaves the table to its source.
 */
export function cellSelection(
  state: EditorState,
): { from: number; row: number; col: number } | null {
  const sel = state.selection.main;
  const t = tableAt(state, sel.head);
  if (!t || !cellEditableInPlace(t.rows[t.row]?.[t.col] ?? '')) return null;
  const range = tableCellRange(state, sel.head, t.row, t.col);
  if (!range || sel.from < range.from || sel.to > range.to) return null;
  return { from: t.from, row: t.row, col: t.col };
}

/**
 * A caret the editor puts in a table cell (arrowing in from the line above,
 * or a row or column command picked from the menu) opens that cell in the
 * grid, so the table never falls back to its source just because the caret
 * arrived from the keyboard. A cell holding HTML, a selection, or an active
 * search still opens the source, as blockWidgets' shouldReveal says.
 */
export const tableCellRedirect = ViewPlugin.fromClass(
  class {
    update(u: ViewUpdate) {
      if (!u.view.hasFocus) return;
      if (!(u.selectionSet || u.focusChanged)) return;
      if (u.state.facet(searchConfig).query !== '') return;
      const at = cellSelection(u.state);
      if (!at) return;
      const view = u.view;
      const lineStart = u.state.doc.lineAt(at.from).from;
      queueMicrotask(() => gridAt(view, lineStart)?.open(at.row, at.col, 'end'));
    }
  },
);

/** The rendered grid of the table starting on the line at `lineStart`. */
function gridAt(view: EditorView, lineStart: number): TableCellsHandle | null {
  for (const d of view.contentDOM.querySelectorAll<HTMLElement>('.cm-md-block-table')) {
    if (view.posAtDOM(d) === lineStart) return handles.get(d) ?? null;
  }
  return null;
}

/**
 * Arrowing up or down onto a rendered table steps into its grid (the row
 * nearest the caret, first column) instead of jumping over it, which is
 * what the editor does with a block it draws as one piece.
 */
function stepIntoGrid(forward: boolean) {
  return (view: EditorView): boolean => {
    const sel = view.state.selection.main;
    if (!sel.empty) return false;
    const { doc } = view.state;
    const line = doc.lineAt(sel.head);
    const n = forward ? line.number + 1 : line.number - 1;
    if (n < 1 || n > doc.lines) return false;
    const next = doc.line(n);
    const t = tableAt(view.state, next.from);
    if (!t) return false;
    if (forward ? t.from !== next.from : t.to !== next.to) return false;
    // Still inside a wrapped line: the arrow moves within it first.
    const moved = view.moveVertically(sel, forward);
    if (forward ? moved.head < t.from : moved.head > t.to) {
      if (doc.lineAt(moved.head).number === line.number) return false;
    }
    const grid = gridAt(view, doc.lineAt(t.from).from);
    if (!grid) return false;
    return grid.open(forward ? 0 : t.rows.length - 1, 0, 'end');
  };
}

export function tableGridKeymap(): Extension {
  return Prec.high(
    keymap.of([
      { key: 'ArrowDown', run: stepIntoGrid(true) },
      { key: 'ArrowUp', run: stepIntoGrid(false) },
    ]),
  );
}
