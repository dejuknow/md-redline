import type { EditorState } from '@codemirror/state';
import { type EditorView, ViewPlugin, type ViewUpdate } from '@codemirror/view';
import { highlightSearchMatches, SEARCH_MARK } from '../lib/search-highlight';
import { searchConfig, searchField } from './search';
import { tableAt, tableCellRange } from './tableCommands';

/**
 * The search's highlights in what the editor draws as a widget, a table or a
 * block of raw HTML, where its own decorations cannot go: painted on the
 * drawing with the reading view's own highlighter.
 */

const MARK = `mark[${SEARCH_MARK}]`;
/** What each element was painted for, so an unchanged one is left alone (and
 *  with it a selection made over it). */
const painted = new WeakMap<Element, { key: string; marks: number }>();

function unmark(root: ParentNode): void {
  for (const mark of root.querySelectorAll(MARK)) {
    const parent = mark.parentNode!;
    mark.replaceWith(...mark.childNodes);
    parent.normalize();
  }
}

/** The HTML of `el` as it was drawn, without the search's highlights. */
export function unsearchedHtml(el: HTMLElement): string {
  if (!el.querySelector(MARK)) return el.innerHTML;
  const copy = el.cloneNode(true) as HTMLElement;
  unmark(copy);
  return copy.innerHTML;
}

/** Which of the matches the page shows in `from`..`to` is the active one. */
function activeIn(state: EditorState, from: number, to: number): number {
  const { matches } = state.field(searchField);
  const active = matches[state.facet(searchConfig).activeIndex];
  if (!active?.shown || active.from < from || active.from >= to) return -1;
  return matches.filter((m) => m.shown && m.from >= from && m.from < active.from).length;
}

/** Highlights the matches in `el`, the `active`th of them as the active one. */
function paint(el: HTMLElement, query: string, active: number): void {
  const key = `${active} ${query}`;
  const was = painted.get(el);
  const marks = el.querySelectorAll(MARK).length;
  if (marks && was?.key === key && was.marks === marks) return;
  if (marks) unmark(el);
  highlightSearchMatches(el, query, active, false);
  painted.set(el, { key, marks: el.querySelectorAll(MARK).length });
}

/** Brings the highlights in the table or HTML drawn by `dom` up to date. */
export function paintSearch(view: EditorView, dom: HTMLElement): void {
  const { state } = view;
  if (!dom.isConnected || !state.field(searchField, false)) return;
  const { query, activeIndex } = state.facet(searchConfig);
  if (!query) return unmark(dom);
  let block: { from: number; to: number };
  try {
    block = view.lineBlockAt(view.posAtDOM(dom));
  } catch {
    return;
  }
  const active = activeIn(state, block.from, block.to);
  const table = dom.classList.contains('cm-md-block-table') && tableAt(state, block.from);
  if (!table) return paint(dom, query, active);
  // Cell by cell: the open one shows its source, and is left to the reader.
  const at = active < 0 ? null : tableAt(state, state.field(searchField).matches[activeIndex].from);
  const range = at && tableCellRange(state, table.from, at.row, at.col);
  for (const cell of dom.querySelectorAll<HTMLElement>('[data-row]:not([data-cell-editing])')) {
    const here = at && Number(cell.dataset.row) === at.row && Number(cell.dataset.col) === at.col;
    paint(cell, query, here && range ? activeIn(state, range.from, range.to) : -1);
  }
}

export const searchMarks = ViewPlugin.fromClass(
  class {
    readonly view: EditorView;
    constructor(view: EditorView) {
      this.view = view;
    }
    update(u: ViewUpdate) {
      // A new search may change nothing CodeMirror draws itself.
      if (u.startState.field(searchField, false) === u.state.field(searchField, false)) return;
      queueMicrotask(() => this.docViewUpdate());
    }
    docViewUpdate() {
      const drawn = this.view.contentDOM.querySelectorAll<HTMLElement>(
        '.cm-md-block-table, .cm-md-block-html',
      );
      for (const dom of drawn) paintSearch(this.view, dom);
    }
  },
);
