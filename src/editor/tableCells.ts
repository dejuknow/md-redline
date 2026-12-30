import { type EditorState, Facet, Prec, type Extension } from '@codemirror/state';
import { type EditorView, keymap, ViewPlugin, type ViewUpdate } from '@codemirror/view';
import { undo, redo } from '@codemirror/commands';
import {
  tableAt,
  tableCellRange,
  rewriteTableAt,
  showTableSource,
  tableSource,
  tableSourceField,
} from './tableCommands';
import { paintSearch, unsearchedHtml } from './searchMarks';
import { isApplePlatform } from '../lib/platform';
import { type TextWrap, wrapInBlock } from '../lib/wrap-marks';
import { DRAFT_MARK, draftField, draftSpansIn } from './drafts';
import {
  activeCommentFacet,
  commentAnchorsIn,
  markerPatternRanges,
  sentCommentsFacet,
} from './comments';
import { arrowLine } from './blockGaps';
import { measureOnLoad } from './inlineImages';
import { stripInlineFormatting } from '../lib/comment-parser';

/**
 * Editing a rendered table in place. The table stays a grid while editing:
 * a click on a cell turns just that cell into a small plain-text field
 * holding the cell's markdown, and every keystroke is written into that
 * cell's span of the source through the main editor, so undo, autosave and
 * the diff overlay see an ordinary edit. The rest of the grid keeps its
 * rendered form and is redrawn from the source as it changes.
 *
 * Review comments work in the grid as they do in the text around it. A drag
 * across cells selects their text for a comment (a plain click opens the
 * cell instead), the grid paints each comment's highlight, and a cell
 * holding a comment marker is edited like any other: the field shows the
 * text without the marker, and each edit is written into the source around
 * it, so the comment layer keeps the comment on its words. A cell whose
 * source holds other HTML is not edited here; a click there opens the
 * table's source as before.
 */

const EDITING = 'data-cell-editing';
/** On a painted cell: the rendered HTML before any highlight went in. */
const RENDERED = 'renderedHtml';
/** On a painted cell: what was painted, so an unchanged paint is skipped. */
const PAINTED = 'painted';
const GRID_MARK = 'data-grid-comment';

/**
 * Opens the block picker (with its row, column and alignment commands) at a
 * rect. The picker reads the editor's selection, which is kept in the source
 * of the cell being edited, so its commands act on that cell.
 */
export const tableMenu = Facet.define<(rect: DOMRect) => void, ((rect: DOMRect) => void) | null>({
  combine: (values) => values[0] ?? null,
});

/** A highlight in the grid was clicked: makes that comment the active one. */
export const tableCommentClick = Facet.define<(id: string) => void, ((id: string) => void) | null>({
  combine: (values) => values[0] ?? null,
});

interface TableCellsHandle {
  open: (row: number, col: number, caret: Caret) => boolean;
  /** After a redraw: the cell holding the editor's selection (a row or
   *  column command puts it in the new cell), else the cell at row, col. */
  reopen: (row: number, col: number) => void;
  /** Bring the grid's comment highlights up to date with the source. */
  paint: () => void;
  /** Drop an untouched added row and align an edited table, now. */
  settle: () => void;
  /** Close the open cell, if any, keeping what reached the source. */
  close: () => void;
}
const handles = new WeakMap<HTMLElement, TableCellsHandle>();

/**
 * A cell's source as its field shows it, comment markers left out and
 * escaped pipes plain, with the way back: `before[i]` and `after[i]` are
 * the source offsets of the text's position `i`, before and after any
 * markers sitting there.
 */
export interface CellText {
  text: string;
  before: number[];
  after: number[];
}

export function cellText(raw: string): CellText {
  const markers = markerPatternRanges(raw);
  let m = 0;
  let r = 0;
  let text = '';
  const before: number[] = [];
  const after: number[] = [];
  const mark = () => {
    before.push(r);
    while (m < markers.length && markers[m].from <= r) r = Math.max(r, markers[m++].to);
    after.push(r);
  };
  mark();
  while (r < raw.length) {
    // A pipe inside a cell is written escaped, so it cannot split the row.
    if (raw[r] === '\\' && raw[r + 1] === '|') {
      text += '|';
      r += 2;
    } else {
      text += raw[r];
      r += 1;
    }
    mark();
  }
  return { text, before, after };
}

export function cellDisplayText(raw: string): string {
  return cellText(raw).text;
}

/** The position in a cell's text of source offset `pos` (largest i with
 *  before[i] <= pos). */
function textOffset(ct: CellText, pos: number): number {
  let i = 0;
  while (i + 1 < ct.before.length && ct.before[i + 1] <= pos) i++;
  return i;
}

/**
 * The source change that turns a cell's text into `typed`, as offsets in
 * the cell's source, or null when nothing changed. Only the changed stretch
 * is written, around any comment markers: text typed where a marker sits
 * goes in before it (outside the comment), and a deletion keeps the
 * markers at its edges. Line breaks become spaces, edge spaces are left to
 * the cell's padding, and a typed pipe is escaped.
 */
export function cellEdit(
  raw: string,
  typed: string,
): { from: number; to: number; insert: string } | null {
  const ct = cellText(raw);
  const old = ct.text;
  const next = typed.replace(/\r?\n/g, ' ').trim();
  if (next === old) return null;
  const max = Math.min(old.length, next.length);
  let p = 0;
  while (p < max && old[p] === next[p]) p++;
  let s = 0;
  while (s < max - p && old[old.length - 1 - s] === next[next.length - 1 - s]) s++;
  // A backslash or pipe next to the change is rewritten with it, so a
  // backslash typed beside a pipe is escaped together with that pipe
  // instead of turning it into a cell separator.
  const edge = (c: string | undefined) => c === '\\' || c === '|';
  while (p > 0 && edge(old[p - 1])) p--;
  while (s > 0 && edge(old[old.length - s])) s--;
  const oldEnd = old.length - s;
  let insert = escapePipes(next.slice(p, next.length - s));
  const from = oldEnd === p ? ct.before[p] : ct.after[p];
  const to = oldEnd === p ? from : ct.before[oldEnd];
  // A cell ending in a backslash would escape the pipe that closes it (in a
  // row written without padding), so a space goes between them.
  if (to === raw.length && (raw.slice(0, from) + insert).match(/\\*$/)![0].length % 2 === 1)
    insert += ' ';
  if (raw.slice(from, to) === insert) return null;
  return { from, to, insert };
}

/** Escape each pipe in `text` that an even run of backslashes (or none)
 *  leaves bare, so it stays inside the cell. */
function escapePipes(text: string): string {
  let out = '';
  let run = 0;
  for (const c of text) {
    if (c === '|' && run % 2 === 0) out += '\\';
    out += c;
    run = c === '\\' ? run + 1 : 0;
  }
  return out;
}

export function cellEditableInPlace(raw: string): boolean {
  return !cellText(raw).text.includes('<');
}

/** Rows of cell text from a table's source, header first, delimiter row
 *  skipped. Cells split on unescaped pipes, as GFM does, except a pipe in a
 *  review comment's marker, which the renderer keeps inside its cell (as
 *  tableAt does). */
export function parseTableSource(source: string): string[][] {
  return source
    .split('\n')
    .filter((_, i) => i !== 1)
    .map((line) => {
      let l = line.trim();
      if (l.startsWith('|')) l = l.slice(1);
      if (l.endsWith('|') && !l.endsWith('\\|')) l = l.slice(0, -1);
      const markers = markerPatternRanges(l);
      const cells: string[] = [];
      let start = 0;
      for (let i = 0; i < l.length; i++) {
        if (l[i] !== '|' || l[i - 1] === '\\') continue;
        if (markers.some((m) => i > m.from && i < m.to)) continue;
        cells.push(l.slice(start, i).trim());
        start = i + 1;
      }
      cells.push(l.slice(start).trim());
      return cells;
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

/** Start and end of the selection as offsets in `el`'s text, or null when
 *  the selection is not inside it. */
function selectionOffsets(el: HTMLElement): [number, number] | null {
  const sel = el.ownerDocument.getSelection();
  if (!sel || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (!el.contains(range.startContainer) || !el.contains(range.endContainer)) return null;
  const at = (node: Node, offset: number) => {
    const r = el.ownerDocument.createRange();
    r.selectNodeContents(el);
    r.setEnd(node, offset);
    return r.toString().length;
  };
  return [at(range.startContainer, range.startOffset), at(range.endContainer, range.endOffset)];
}

/** The text node and offset at position `offset` of `el`'s text. */
function pointAt(el: HTMLElement, offset: number): [Node, number] {
  const walker = el.ownerDocument.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let left = offset;
  let last: Text | null = null;
  for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
    if (left <= n.data.length) return [n, left];
    left -= n.data.length;
    last = n;
  }
  return last ? [last, last.data.length] : [el, el.childNodes.length];
}

function selectOffsets(el: HTMLElement, start: number, end: number) {
  const sel = el.ownerDocument.getSelection();
  if (!sel) return;
  const range = el.ownerDocument.createRange();
  range.setStart(...pointAt(el, start));
  range.setEnd(...pointAt(el, end));
  sel.removeAllRanges();
  sel.addRange(range);
}

/** Wrap `el`'s text from `start` to `end` in highlight marks, as the reading
 *  view wraps a cell's (`wrapInBlock`). */
function wrapOffsets(
  el: HTMLElement,
  start: number,
  end: number,
  id: string,
  className: string,
  draft = false,
) {
  const walker = el.ownerDocument.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const wraps: TextWrap[] = [];
  let pos = 0;
  for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
    const a = Math.max(start, pos) - pos;
    const b = Math.min(end, pos + n.data.length) - pos;
    pos += n.data.length;
    if (b > a && n.data.slice(a, b).trim()) wraps.push({ node: n, start: a, end: b });
  }
  if (wraps.length === 0) return;
  wrapInBlock(wraps, (mark) => {
    mark.className = className;
    // A parked draft's id goes in its own attribute, as in the editor's
    // text, so nothing that acts on comments takes it for one.
    if (draft) mark.setAttribute(DRAFT_MARK, id);
    else mark.dataset.commentIds = id;
    mark.setAttribute(GRID_MARK, '');
  });
}

/** The occurrence of `words` in `text` starting nearest `hint`, as offsets. */
function nearest(text: string, words: string, hint: number): [number, number] | null {
  if (!words) return null;
  let best = -1;
  for (let i = text.indexOf(words); i !== -1; i = text.indexOf(words, i + 1)) {
    if (best === -1 || Math.abs(i - hint) < Math.abs(best - hint)) best = i;
  }
  return best === -1 ? null : [best, best + words.length];
}

/** The text position under a point, across browsers. */
function caretFromPoint(x: number, y: number): [Node, number] | null {
  const doc = document as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
  };
  if (doc.caretPositionFromPoint) {
    const p = doc.caretPositionFromPoint(x, y);
    return p ? [p.offsetNode, p.offset] : null;
  }
  const r = document.caretRangeFromPoint?.(x, y);
  return r ? [r.startContainer, r.startOffset] : null;
}

function beginEditing(cell: HTMLElement, text: string, caret: Caret) {
  if (!cell.isConnected) return;
  cell.setAttribute(EDITING, '');
  cell.contentEditable = 'plaintext-only';
  cell.spellcheck = false;
  delete cell.dataset[RENDERED];
  delete cell.dataset[PAINTED];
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
      // column's alignment like the rest. A painted cell is compared by
      // what it rendered, so its highlights (and a selection made over
      // them) survive a redraw that changed nothing there.
      const was = old.dataset[RENDERED] ?? unsearchedHtml(old);
      if (old !== editing && was !== fresh.innerHTML) {
        old.innerHTML = fresh.innerHTML;
        delete old.dataset[RENDERED];
        delete old.dataset[PAINTED];
      }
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
): { press: (cell: HTMLElement, e: MouseEvent) => boolean } {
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
    const source = tableSource(view.state, t.from, t.to);
    syncTableCells(dom, render(source), source);
    // An image a cell now holds has no height until it loads.
    measureOnLoad(view, dom);
    paint();
  };

  let composing = false;
  dom.addEventListener('compositionstart', () => (composing = true));
  dom.addEventListener('compositionend', () => (composing = false));

  /**
   * Paint each comment anchored in the table onto its cells. The open cell
   * shows the cell's own text, so a highlight lands there by offset; a
   * rendered cell is matched by the anchored words (without markdown
   * punctuation when the rendered text has none), nearest where the offset
   * says. A cell is only touched when what it should show has changed.
   */
  const paintComments = () => {
    if (!dom.isConnected) return;
    const state = view.state;
    let pos: number;
    try {
      pos = tablePos();
    } catch {
      return;
    }
    const t = tableAt(state, pos);
    if (!t) return;
    const anchors = [
      ...commentAnchorsIn(state, t.from, t.to).map((a) => ({ ...a, draft: false })),
      ...draftSpansIn(state, t.from, t.to).map((d) => ({
        ...d,
        className: 'comment-highlight-draft',
        draft: true,
      })),
    ];
    // Nothing anchored here and nothing painted before: no cell to visit.
    if (anchors.length === 0 && !dom.querySelector(`mark[${GRID_MARK}]`)) return;
    t.rows.forEach((cells, r) => {
      cells.forEach((_, c) => {
        const el = cellAt(dom, r, c);
        const range = tableCellRange(state, t.from, r, c);
        if (!el || !range) return;
        const ct = cellText(state.sliceDoc(range.from, range.to));
        const here: Array<{
          id: string;
          a: number;
          b: number;
          className: string;
          draft: boolean;
        }> = [];
        for (const an of anchors) {
          const from = Math.max(an.from, range.from) - range.from;
          const to = Math.min(an.to, range.to) - range.from;
          if (to <= from) continue;
          const a = textOffset(ct, from);
          const b = textOffset(ct, to);
          if (b > a) here.push({ id: an.id, a, b, className: an.className, draft: an.draft });
        }
        const editing = el.hasAttribute(EDITING);
        const key = here.map((h) => `${h.id}:${h.a}:${h.b}:${h.className}`).join('|');
        if (editing) {
          if (composing) return;
          const text = el.textContent ?? '';
          const marked = el.querySelector(`mark[${GRID_MARK}]`) !== null;
          if (here.length === 0 && !marked) return;
          if (el.dataset[PAINTED] === `${key}#${text}` && marked === here.length > 0) return;
          // The field's own text is kept (typing can run ahead of the
          // source by a padding space); the marks are laid over it again.
          const sel = selectionOffsets(el);
          el.textContent = text;
          // Spaces typed at the start are not in the source yet (the cell's
          // padding takes them), so the offsets shift past them.
          const lead = text.length - text.trimStart().length;
          for (const h of here) wrapOffsets(el, h.a + lead, h.b + lead, h.id, h.className, h.draft);
          el.dataset[PAINTED] = `${key}#${text}`;
          if (sel) selectOffsets(el, sel[0], sel[1]);
          return;
        }
        if ((el.dataset[PAINTED] ?? '') === key) return;
        const html = el.dataset[RENDERED] ?? unsearchedHtml(el);
        el.innerHTML = html;
        delete el.dataset[RENDERED];
        delete el.dataset[PAINTED];
        if (here.length === 0) return;
        el.dataset[RENDERED] = html;
        el.dataset[PAINTED] = key;
        const shown = el.textContent ?? '';
        for (const h of here) {
          const words = ct.text.slice(h.a, h.b);
          const hint = ct.text.length ? (h.a / ct.text.length) * shown.length : 0;
          const found =
            nearest(shown, words, hint) ?? nearest(shown, words.replace(/[`*_~]/g, ''), hint);
          if (found) wrapOffsets(el, found[0], found[1], h.id, h.className, h.draft);
        }
      });
    });
  };

  const paint = () => {
    paintComments();
    // Inside the comments' highlights, as in the reading view.
    paintSearch(view, dom);
  };

  const open = (row: number, col: number, caret: Caret): boolean => {
    // A read-only editor (a file on its way to the Trash) opens no cell.
    if (view.state.readOnly) return false;
    const cell = cellAt(dom, row, col);
    const raw = rawCell(row, col);
    if (!cell || raw === null || !cellEditableInPlace(raw)) return false;
    // A cell the row's source does not have (a short row, padded by the
    // renderer) has nowhere to write to; the table's source is opened.
    if (!tableCellRange(view.state, tablePos(), row, col)) return false;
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
    paint();
    return true;
  };

  /**
   * Move the field to a cell, or, for a cell the grid cannot hold (one
   * holding HTML, or missing from a short row), put the caret in that
   * cell's source so the table opens there, rather than leaving the
   * keystroke with nowhere to go.
   */
  const go = (row: number, col: number, caret: Caret): boolean => {
    if (open(row, col, caret)) return true;
    const current = dom.querySelector<HTMLElement>(`[${EDITING}]`);
    if (current) endEditing(current);
    unlockColumns(dom);
    grip.hidden = true;
    const pos = tablePos();
    const range = tableCellRange(view.state, pos, row, col);
    const { doc } = view.state;
    const line = doc.line(Math.min(doc.lines, doc.lineAt(pos).number + (row === 0 ? 0 : row + 1)));
    view.dispatch({ selection: { anchor: range ? range.to : line.to } });
    view.focus();
    return false;
  };

  const leaveTable = (where: 'before' | 'after') => {
    const current = dom.querySelector<HTMLElement>(`[${EDITING}]`);
    if (current) endEditing(current);
    unlockColumns(dom);
    grip.hidden = true;
    const t = tableAt(view.state, tablePos());
    if (!t) return;
    const len = view.state.doc.length;
    const start = view.state.doc.lineAt(t.from).from;
    // A table that starts or ends the file has no line outside it to put the
    // caret on (a caret on its edge would open its source), so one is added.
    if (where === 'before' && start === 0) {
      view.dispatch({ changes: { from: 0, insert: '\n' }, selection: { anchor: 0 } });
    } else if (where === 'after' && t.to >= len) {
      view.dispatch({ changes: { from: len, insert: '\n' }, selection: { anchor: len + 1 } });
    } else {
      const anchor = where === 'before' ? start - 1 : t.to + 1;
      view.dispatch({ selection: { anchor }, scrollIntoView: true });
    }
    view.focus();
  };

  /**
   * Once the grid is left for good: drop a row that Tab or Enter added at
   * the bottom and nobody typed in, and align the table's source if it was
   * edited. Checked a moment later, because a command picked from the table
   * menu hands focus to the editor before the grid takes it back; a cell
   * open again by then means the reader never left.
   */
  const settle = () => {
    const pending = dom.dataset.pendingRow;
    const dirty = dom.dataset.cellDirty !== undefined;
    if (pending === undefined && !dirty) return;
    delete dom.dataset.pendingRow;
    delete dom.dataset.cellDirty;
    let pos: number;
    try {
      pos = tablePos();
    } catch {
      return;
    }
    const t = tableAt(view.state, pos);
    if (!t) return;
    const p = pending === undefined ? -1 : Number(pending);
    let keep = t.rows.length;
    while (p > 0 && keep - 1 >= p && t.rows[keep - 1].every((c) => c === '')) keep--;
    rewriteTableAt(view, pos, keep < t.rows.length ? (rs) => rs.splice(keep) : undefined);
  };
  const finishTable = () => {
    if (dom.dataset.pendingRow === undefined && dom.dataset.cellDirty === undefined) return;
    setTimeout(() => {
      if (!dom.isConnected || dom.querySelector(`[${EDITING}]`)) return;
      settle();
    }, 50);
  };

  dom.addEventListener('input', (e) => {
    const cell = (e.target as HTMLElement).closest<HTMLElement>(`[${EDITING}]`);
    if (!cell) return;
    const { row, col } = position(cell);
    const range = tableCellRange(view.state, tablePos(), row, col);
    if (!range) return;
    const typed = cell.textContent ?? '';
    const edit = cellEdit(view.state.sliceDoc(range.from, range.to), typed);
    if (edit) {
      dom.dataset.cellDirty = '';
      const from = range.from + edit.from;
      view.dispatch({
        changes: { from, to: range.from + edit.to, insert: edit.insert },
        selection: { anchor: from + edit.insert.length },
        // A paste or drop says so, for the comment layer's paste rules.
        userEvent:
          (e as InputEvent).inputType === 'insertFromPaste'
            ? 'input.paste'
            : (e as InputEvent).inputType === 'insertFromDrop'
              ? 'input.drop'
              : 'input.type',
      });
    }
    // An edit the comment layer refused (it would have cut into a marker),
    // or text the source writes another way (a backslash beside a pipe),
    // leaves the field showing what the source holds.
    const now = tableCellRange(view.state, tablePos(), row, col);
    const shown = now ? cellText(view.state.sliceDoc(now.from, now.to)).text : null;
    if (shown !== null && shown !== typed.replace(/\r?\n/g, ' ').trim()) {
      const at = selectionOffsets(cell)?.[0] ?? shown.length;
      cell.textContent = shown;
      delete cell.dataset[PAINTED];
      selectOffsets(cell, Math.min(at, shown.length), Math.min(at, shown.length));
      paint();
    }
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
  const close = () => {
    const current = dom.querySelector<HTMLElement>(`[${EDITING}]`);
    if (!current) return;
    endEditing(current);
    if (current.ownerDocument.activeElement === current) current.blur();
    unlockColumns(dom);
    grip.hidden = true;
    refresh();
  };
  handles.set(dom, { open, reopen, paint, settle, close });
  // Painted once the widget is in the document and its position is known.
  queueMicrotask(paint);

  dom.addEventListener('keydown', (e) => {
    // Keys that choose or commit an input method's candidate are its own.
    if (e.isComposing || e.keyCode === 229) return;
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
      // The first row added counts: every row from there down that is
      // still empty when the grid is left goes.
      if (dom.dataset.pendingRow === undefined || Number(dom.dataset.pendingRow) > r)
        dom.dataset.pendingRow = String(r);
      go(r, c, 'end');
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
    // Select all is the cell's text. Left to the editor, it read the DOM
    // selection back as a stretch of the document around the table, and
    // the next keystroke replaced that stretch.
    // Cmd on a Mac, where Ctrl+A goes to the line's start as in any field.
    const selectAll = isApplePlatform() ? e.metaKey && !e.ctrlKey : e.ctrlKey;
    if (selectAll && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'a') {
      handled();
      cell.ownerDocument.getSelection()?.selectAllChildren(cell);
      return;
    }
    if (mod || e.altKey) return;

    switch (e.key) {
      case 'Tab': {
        handled();
        if (e.shiftKey) {
          if (col > 0) go(row, col - 1, 'end');
          else if (row > 0) go(row - 1, cols - 1, 'end');
          return;
        }
        if (col + 1 < cols) go(row, col + 1, 'end');
        else if (row + 1 < rows) go(row + 1, 0, 'end');
        else addRowThen(row + 1, 0);
        return;
      }
      case 'Enter': {
        handled();
        if (e.shiftKey) return;
        if (row + 1 < rows) {
          go(row + 1, col, 'end');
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
        if (row > 0) go(row - 1, col, 'end');
        else leaveTable('before');
        return;
      case 'ArrowDown':
        handled();
        if (row + 1 < rows) go(row + 1, col, 'end');
        else leaveTable('after');
        return;
      case 'ArrowLeft': {
        if (e.shiftKey || caretOffset(cell) !== 0) return;
        handled();
        if (col > 0) go(row, col - 1, 'end');
        else if (row > 0) go(row - 1, cols - 1, 'end');
        else leaveTable('before');
        return;
      }
      case 'ArrowRight': {
        if (e.shiftKey || caretOffset(cell) !== (cell.textContent ?? '').length) return;
        handled();
        if (col + 1 < cols) go(row, col + 1, 'start');
        else if (row + 1 < rows) go(row + 1, 0, 'start');
        else leaveTable('after');
        return;
      }
      case 'Escape':
        handled();
        leaveTable('after');
        return;
    }
  });

  /** The source position of a place in a cell as it is shown. */
  const sourceOf = (cell: HTMLElement, row: number, col: number, at: [Node, number]) => {
    const range = tableCellRange(view.state, tablePos(), row, col);
    if (!range) return null;
    const shown = cell.ownerDocument.createRange();
    shown.selectNodeContents(cell);
    if (cell.contains(at[0])) shown.setEnd(at[0], at[1]);
    const { text, after } = cellText(view.state.sliceDoc(range.from, range.to));
    // Not the start of a line, where `1. ` would be a list's and not shown.
    const lead = '. ';
    const offset = stripInlineFormatting(lead + text).toCleanOffset(
      lead.length + shown.toString().length,
    );
    return range.from + after[Math.min(offset - lead.length, text.length)];
  };

  /**
   * A press on a cell that is not open. A click opens it (and, on a
   * highlight, makes that comment the active one); a drag selects text
   * across the grid for a comment, the way it does in the rendered view.
   * The browser's own selection is held off (it would move the editor's
   * caret into the table), so the drag's range is set by hand.
   *
   * A drag that leaves the grid goes on as the editor's own selection, since
   * the browser's can't be trusted to reach from a widget into the text
   * (Chromium cuts it at the grid's edge). The table shows its source from
   * there on, as it does for a drag that comes in from the text, and keeps it
   * when the drag comes back into the cell it began in.
   */
  const press = (cell: HTMLElement, e: MouseEvent): boolean => {
    // A secondary press is the menu's (see contextmenu below), not a drag.
    if (e.button !== 0) return true;
    const { row, col } = position(cell);
    const raw = rawCell(row, col);
    if (raw === null || !cellEditableInPlace(raw)) return false;
    if (!tableCellRange(view.state, tablePos(), row, col)) return false;
    // A comment's mark or a parked draft's: the click handler tells them
    // apart by id.
    const mark = (e.target as HTMLElement | null)?.closest?.<HTMLElement>(
      `mark[data-comment-ids], mark[${DRAFT_MARK}]`,
    );
    const markId = (mark?.dataset.commentIds ?? mark?.getAttribute(DRAFT_MARK))?.split(',')[0];
    const start = caretFromPoint(e.clientX, e.clientY);
    const x0 = e.clientX;
    const y0 = e.clientY;
    const select = (anchor: number, at: MouseEvent) => {
      const head = view.posAtCoords({ x: at.clientX, y: at.clientY }, false);
      const table = tableAt(view.state, anchor);
      view.dispatch({
        selection: { anchor, head },
        effects: table ? showTableSource.of(table.from) : [],
        userEvent: 'select.pointer',
      });
    };
    let dragging = false;
    let left = false;
    const move = (ev: MouseEvent) => {
      if (!dragging) {
        if (Math.hypot(ev.clientX - x0, ev.clientY - y0) < 4) return;
        dragging = true;
        // A field open elsewhere in the grid closes, as any click away does.
        const current = dom.querySelector<HTMLElement>(`[${EDITING}]`);
        if (current && current.ownerDocument.activeElement === current) current.blur();
      }
      const end = caretFromPoint(ev.clientX, ev.clientY);
      if (!start || !end) return;
      ev.preventDefault();
      if (!left && !dom.contains(end[0]) && view.contentDOM.contains(end[0])) {
        const anchor = sourceOf(cell, row, col, start);
        if (anchor === null) return;
        left = true;
        view.focus();
        select(anchor, ev);
      } else if (left) {
        // The editor's own anchor, which an agent's edit meanwhile has moved.
        select(view.state.selection.main.anchor, ev);
      }
      if (left) return;
      dom.ownerDocument.getSelection()?.setBaseAndExtent(start[0], start[1], end[0], end[1]);
    };
    const up = () => {
      window.removeEventListener('mousemove', move, true);
      window.removeEventListener('mouseup', up, true);
      if (dragging || !cell.isConnected) return;
      open(row, col, 'end');
      if (markId) view.state.facet(tableCommentClick)?.(markId);
    };
    window.addEventListener('mousemove', move, true);
    window.addEventListener('mouseup', up, true);
    return true;
  };

  return { press };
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
  // A table the reader asked to edit as markdown stays source.
  if (state.field(tableSourceField, false) === t.from) return null;
  const range = tableCellRange(state, sel.head, t.row, t.col);
  if (!range || sel.from < range.from || sel.to > range.to) return null;
  return { from: t.from, row: t.row, col: t.col };
}

/**
 * A caret the editor puts in a table cell (arrowing in from the line above,
 * or a row or column command picked from the menu) opens that cell in the
 * grid, so the table never falls back to its source just because the caret
 * arrived from the keyboard. A cell holding HTML, a selection, or a match the
 * grid does not show still opens the source, as blockWidgets' shouldReveal says.
 */
export const tableCellRedirect = ViewPlugin.fromClass(
  class {
    update(u: ViewUpdate) {
      // The editor turned read-only: an open cell closes, and none opens.
      if (u.state.readOnly) {
        if (!u.startState.readOnly) {
          const view = u.view;
          queueMicrotask(() => {
            for (const d of view.contentDOM.querySelectorAll<HTMLElement>('.cm-md-block-table')) {
              handles.get(d)?.close();
            }
          });
        }
        return;
      }
      if (!u.view.hasFocus) return;
      if (!(u.selectionSet || u.focusChanged)) return;
      const at = cellSelection(u.state);
      if (!at) return;
      const view = u.view;
      const lineStart = u.state.doc.lineAt(at.from).from;
      queueMicrotask(() => gridAt(view, lineStart)?.open(at.row, at.col, 'end'));
    }
  },
);

/**
 * Keeps the grids' comment highlights current: after an edit, and when the
 * active or sent comment changes (which the editor's own decorations
 * follow, but a widget's DOM does not). Run once the update has reached
 * the DOM.
 */
export const tableHighlights = ViewPlugin.fromClass(
  class {
    update(u: ViewUpdate) {
      const facets =
        u.startState.facet(activeCommentFacet) !== u.state.facet(activeCommentFacet) ||
        u.startState.facet(sentCommentsFacet) !== u.state.facet(sentCommentsFacet) ||
        u.startState.field(draftField, false) !== u.state.field(draftField, false);
      if (!u.docChanged && !facets && !u.viewportChanged) return;
      const view = u.view;
      queueMicrotask(() => {
        for (const d of view.contentDOM.querySelectorAll<HTMLElement>('.cm-md-block-table')) {
          handles.get(d)?.paint();
        }
      });
    }
  },
);

/**
 * Settle every grid now, before the view goes (a switch to Read unmounts
 * the editor before finishTable's timer would run), so a row added and
 * never typed in does not reach the file.
 */
export function flushTableGrids(view: EditorView): void {
  for (const d of view.contentDOM.querySelectorAll<HTMLElement>('.cm-md-block-table')) {
    handles.get(d)?.settle();
  }
}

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
    // The next line, or across the space between blocks the one beyond it.
    const next = arrowLine(view.state, line, forward);
    if (!next) return false;
    const t = tableAt(view.state, next.from);
    if (!t) return false;
    if (forward ? doc.lineAt(t.from).from !== next.from : t.to !== next.to) return false;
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
