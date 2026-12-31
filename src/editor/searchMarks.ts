import type { EditorState } from '@codemirror/state';
import { type EditorView, ViewPlugin, type ViewUpdate } from '@codemirror/view';
import {
  clearSearchMatches,
  highlightSearchMatches,
  SEARCH_MARK,
  searchedText,
  textMatches,
} from '../lib/search-highlight';
import { recolorCode } from './codeColors';
import { markerPatternRanges } from './comments';
import { searchConfig, searchField } from './search';
import { tableAt, tableCellRange } from './tableCommands';

/**
 * The search's highlights in what the editor draws as a widget, a table, a
 * diagram or a block of raw HTML, where its own decorations cannot go: painted on the
 * drawing with the reading view's own highlighter.
 */

const MARK = `[${SEARCH_MARK}]`;
/** What each element was painted for, so an unchanged one is left alone (and
 *  with it a selection made over it). */
const painted = new WeakMap<Element, { key: string; marks: number }>();

/** The diagrams to be painted again when the page's typefaces have loaded. */
const awaitingFonts = new WeakSet<Element>();

/** The HTML of `el` as it was drawn, without the search's highlights. */
export function unsearchedHtml(el: HTMLElement): string {
  if (!el.querySelector(MARK)) return el.innerHTML;
  const copy = el.cloneNode(true) as HTMLElement;
  clearSearchMatches(copy);
  return copy.innerHTML;
}

/** Which of the matches the page shows in `from`..`to` is the active one. */
function activeIn(state: EditorState, from: number, to: number): number {
  const { matches } = state.field(searchField);
  const active = matches[state.facet(searchConfig).activeIndex];
  if (!active?.shown || active.from < from || active.from >= to) return -1;
  return matches.filter((m) => m.shown && m.from >= from && m.from < active.from).length;
}

/** `text` without its white space and the `skip` spans, and where each
 *  character left was. */
function squeeze(text: string, skip: readonly { from: number; to: number }[]) {
  const at: number[] = [];
  let flat = '';
  for (let i = 0; i < text.length; i++) {
    if (/\s/.test(text[i]) || skip.some((s) => i >= s.from && i < s.to)) continue;
    flat += text[i];
    at.push(i);
  }
  return { flat, at };
}

const WORD = /[\p{L}\p{N}_]/u;

/**
 * Which of a diagram's `labels` shows the match at `from`..`to` of its
 * `source`, and where in its text; null for one in what no label shows, a
 * node's id or a keyword. The label is the longest that reads as the source
 * does around the match. Mermaid runs the rows of a wrapped label together, so
 * neither side's white space counts, nor a line break written as a tag. Of
 * labels that read the same it is the one as far down them as the source is,
 * leaving out the ids that do too. One written with a character reference or in
 * bold does not read as its source, and is not found.
 */
export function labelOfMatch(
  labels: readonly string[],
  source: string,
  from: number,
  to: number,
): { label: number; at: number } | null {
  const skip = [
    ...markerPatternRanges(source),
    ...[...source.matchAll(/<br\s*\/?>|^[ \t]*%%.*$/gim)].map((m) => ({
      from: m.index,
      to: m.index + m[0].length,
    })),
  ];
  const { flat, at } = squeeze(source, skip);
  const start = at.findIndex((i) => i >= from);
  if (start < 0 || at[start] >= to) return null;
  let words = '';
  for (let i = start; i < at.length && at[i] < to; i++) words += flat[i];
  // Whole words of the source: `plan2` does not show the label `plan`.
  const reads = (label: string, i: number) => {
    if (i < 0 || !flat.startsWith(label, i)) return false;
    const end = i + label.length;
    const before = source[at[i] - 1] ?? '';
    const after = source[at[end - 1] + 1] ?? '';
    return !(
      (WORD.test(before) && WORD.test(label[0])) ||
      (WORD.test(after) && WORD.test(label[label.length - 1]))
    );
  };
  const drawn = labels.map((text) => squeeze(text, []));
  let best: { label: string; offset: number } | null = null;
  for (const { flat: label } of drawn) {
    if (best && label.length <= best.label.length) continue;
    for (let o = label.indexOf(words); o >= 0; o = label.indexOf(words, o + 1)) {
      if (!reads(label, start - o)) continue;
      best = { label, offset: o };
      break;
    }
  }
  if (!best) return null;
  const { label, offset } = best;
  // `Go[Go] --> Stop[Go]`: the words in brackets, on a line, in quotes or past a colon
  // are a label's, and a node's id only where none of these are.
  const copies: number[] = [];
  for (let i = flat.indexOf(label); i >= 0; i = flat.indexOf(label, i + 1))
    if (reads(label, i)) copies.push(i);
  const written = copies.filter((i) => {
    const before = flat[i - 1] ?? '';
    // `A -- Go --> B`
    if (/(^|[^-=.])(--|==|-\.)$/.test(flat.slice(0, i)))
      return /^(--|==|\.-)/.test(flat.slice(i + label.length));
    if (before !== '|') return /[[({":/\\]/.test(before);
    // Not past the pipe that ends one: `-->|yes| Go`.
    const line = source.slice(source.lastIndexOf('\n', at[i]) + 1, at[i]);
    return line.split('|').length % 2 === 0;
  });
  const bare = copies.filter((i) => !/[[({]/.test(flat[i + label.length] ?? ''));
  const copy = (written.length ? written : bare).indexOf(start - offset);
  if (copy < 0) return null;
  const same = drawn.flatMap((d, i) => (d.flat === label ? [i] : []));
  const found = same[Math.min(copy, same.length - 1)];
  return { label: found, at: drawn[found].at[offset] };
}

/** Which of the matches in the diagram `svg`, drawn for the source `from`..`to`,
 *  shows the search's active one, or -1. */
function activeLabel(state: EditorState, svg: Element, from: number, to: number): number {
  const { query, activeIndex } = state.facet(searchConfig);
  const active = state.field(searchField).matches[activeIndex];
  if (!active || active.from < from || active.from >= to) return -1;
  const labels = [...svg.querySelectorAll('text')];
  const found = labelOfMatch(
    labels.map((el) => el.textContent ?? ''),
    state.sliceDoc(from, to),
    active.from - from,
    active.to - from,
  );
  if (!found) return -1;
  // As the highlighter counts them: in all the text of the drawing.
  const { text, nodes } = searchedText(svg);
  let rest = found.at;
  const node = nodes.find((n) => {
    if (!labels[found.label].contains(n.node)) return false;
    if (rest < n.node.length) return true;
    rest -= n.node.length;
    return false;
  });
  if (!node) return -1;
  const at = node.start + rest;
  return textMatches(text, query).findIndex((m) => m.start <= at && at < m.end);
}

/** Highlights the matches in `el`, the `active`th of them as the active one. */
function paint(el: HTMLElement, query: string, active: number): void {
  const key = `${active} ${query}`;
  const was = painted.get(el);
  const marks = el.querySelectorAll(MARK).length;
  if (marks && was?.key === key && was.marks === marks) return;
  if (marks) clearSearchMatches(el);
  highlightSearchMatches(el, query, active, false);
  painted.set(el, { key, marks: el.querySelectorAll(MARK).length });
}

/** Brings the highlights in the table, diagram or HTML drawn by `dom` up to
 *  date. */
export function paintSearch(view: EditorView, dom: HTMLElement): void {
  const { state } = view;
  if (!dom.isConnected || !state.field(searchField, false)) return;
  const { query, activeIndex } = state.facet(searchConfig);
  if (!query) return clearSearchMatches(dom);
  let block: { from: number; to: number };
  try {
    block = view.lineBlockAt(view.posAtDOM(dom));
  } catch {
    return;
  }
  if (dom.classList.contains('cm-md-block-mermaid')) {
    const svg = dom.querySelector<HTMLElement>('.mermaid-svg');
    // A label is measured as it is highlighted, which takes a layout.
    if (!svg || dom.getClientRects().length === 0) return;
    paint(svg, query, activeLabel(state, svg, block.from, block.to));
    // Again once the labels are in their own typeface, and as wide as they stay.
    if (document.fonts?.status === 'loading' && !awaitingFonts.has(svg)) {
      awaitingFonts.add(svg);
      void document.fonts.ready.then(() => {
        awaitingFonts.delete(svg);
        painted.delete(svg);
        paintSearch(view, dom);
      });
    }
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
      queueMicrotask(() => {
        this.docViewUpdate();
        recolorCode(this.view);
      });
    }
    docViewUpdate() {
      const drawn = this.view.contentDOM.querySelectorAll<HTMLElement>(
        '.cm-md-block-table, .cm-md-block-html, .cm-md-block-mermaid',
      );
      for (const dom of drawn) paintSearch(this.view, dom);
    }
  },
);
