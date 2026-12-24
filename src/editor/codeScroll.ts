import { deleteToLineEnd, deleteToLineStart } from '@codemirror/commands';
import { syntaxTree } from '@codemirror/language';
import { countColumn, EditorSelection, type Extension, Prec, type Text } from '@codemirror/state';
import {
  BlockWrapper,
  Decoration,
  EditorView,
  keymap,
  ViewPlugin,
  type ViewUpdate,
} from '@codemirror/view';
import { codeStart, type Lead } from './nestedBlocks';

const SCROLL_CLASS = 'cm-md-code-scroll';

/**
 * The element around a fence's code lines (richMarkdown.ts says which), so a
 * long line runs on past the edge and the block scrolls sideways as one, as
 * the rendered `pre` does, instead of wrapping. The fences stay outside it:
 * off the caret they are the slab's top and bottom padding, whose rounded
 * corners must not scroll.
 *
 * `index` is the block's order in the document. CodeMirror reuses the element
 * of any wrapper that compares equal, and two blocks sharing one would swap
 * their scroll positions. `items` is how many list items the block is in: it
 * scrolls from their text on, as its fences do (`cm-md-nested`). In a quote
 * `inset` is how many the quote is in, and the box draws the quote's rule,
 * which does not scroll.
 */
export const codeScrollWrapper = (
  index: number,
  { items, inset }: { items: number; inset: number | null },
): BlockWrapper =>
  BlockWrapper.create({
    tagName: 'div',
    attributes: {
      class: inset === null ? SCROLL_CLASS : `${SCROLL_CLASS} ${SCROLL_CLASS}-quoted`,
      'data-code-block': String(index),
      ...(items || inset ? { style: `--mdr-in: ${items}; --mdr-inset: ${inset ?? 0}` } : {}),
    },
  });

/** A line this long is one CodeMirror may leave most of out of the DOM, with a
 *  spacer in its place sized for a wrapped line, not a scrolling one. */
const LONGEST_SCROLLED = 20_000;

/** The columns of the longest of a block's lines, past the indents hidden at
 *  their starts, or null when one is too long to scroll: that block wraps. */
export const codeWidth = (
  doc: Text,
  first: number,
  last: number,
  tabSize: number,
  leads: ReadonlyMap<number, Lead>,
): number | null => {
  let longest = 0;
  for (let n = first; n <= last; n++) {
    const line = doc.line(n);
    const text = line.text.slice((leads.get(n)?.to ?? line.from) - line.from);
    if (line.length >= LONGEST_SCROLLED) return null;
    longest = Math.max(longest, countColumn(text, tabSize));
  }
  return longest;
};

/**
 * A block's width in characters, set on each of its lines; the CSS turns it
 * into a minimum width. CodeMirror keeps only the lines near the screen in the
 * DOM, so once the longest had left it the box would narrow under the reader
 * and lose its place sideways. In steps of eight, and never more than the
 * longest line has, so typing seldom changes it and it never makes room for
 * text that is not there.
 */
export const codeColumns = (longest: number): Decoration | null => {
  const columns = Math.floor(longest / 8) * 8;
  return columns
    ? Decoration.line({ attributes: { style: `--mdr-code-columns: ${columns}` } })
    : null;
};

/** The scroll box a position's line is in, or null outside fenced code. */
const scrollBoxAt = (view: EditorView, pos: number): HTMLElement | null => {
  const { node } = view.domAtPos(pos);
  const el = node instanceof HTMLElement ? node : node.parentElement;
  return el?.closest<HTMLElement>(`.${SCROLL_CLASS}`) ?? null;
};

const allInCode = (view: EditorView): boolean =>
  view.state.selection.ranges.every((r) => scrollBoxAt(view, r.head));

/**
 * CodeMirror scrolls its own scroller and the boxes around it, never one
 * inside its content, so a caret (or a search hit, or a comment jumped to)
 * past a code block's edge would stay out of sight. This brings it into the
 * block's box first and leaves the rest of the scroll to CodeMirror.
 */
const revealInCode = EditorView.scrollHandler.of((view, range) => {
  const box = scrollBoxAt(view, range.head);
  if (!box || box.scrollWidth <= box.clientWidth) return false;
  // Back at the start of a line's text, its indent shows too.
  const line = view.state.doc.lineAt(range.head);
  if (!/[^\s>]/.test(view.state.sliceDoc(line.from, range.head))) box.scrollLeft = 0;
  // From the DOM: this runs while CodeMirror is updating, when it does not
  // allow its own coordinates to be read.
  const { node, offset } = view.domAtPos(range.head);
  const caret = document.createRange();
  caret.setStart(node, offset);
  const at = caret.getClientRects()[0];
  // An empty line: the caret is at the block's start.
  if (!at) {
    view.plugin(keepScroll)?.keep(box);
    return false;
  }
  const lineEl = box.querySelector('.cm-line');
  const pad = lineEl ? parseFloat(getComputedStyle(lineEl).paddingLeft) : 0;
  const edge = box.getBoundingClientRect();
  // Rects are in screen pixels, scrollLeft in the page's own.
  const scale = edge.width / box.offsetWidth || 1;
  const left = edge.left + pad * scale;
  const right = edge.left + (box.clientWidth - pad) * scale;
  if (at.left < left) box.scrollLeft -= (left - at.left) / scale;
  else if (at.right > right) box.scrollLeft += (at.right - right) / scale;
  view.plugin(keepScroll)?.keep(box);
  return false;
});

/** Where the code of the block in `box` starts, though its first lines may
 *  not be in the DOM. */
const blockStart = (view: EditorView, box: HTMLElement): number => {
  const at = view.posAtDOM(box, 0);
  let start = at;
  for (const source of view.state.facet(EditorView.blockWrappers))
    (typeof source === 'function' ? source(view) : source).between(at, at, (from) => {
      start = from;
    });
  return start;
};

/**
 * What a block scrolling sideways needs beyond the browser's own scroll.
 *
 * The caret and the selection are drawn on layers of their own, placed when
 * the text or the selection changes, so they would stay behind while a code
 * block scrolls under them. Setting the same selection again places them.
 *
 * What has scrolled off a block's left edge would be drawn over the page's
 * margin, so the scroller is marked while the selection is in such a block
 * and the CSS cuts the layers there. Only then: a heading's hashes sit in
 * that margin, and take the caret too.
 *
 * CodeMirror drops a block's element once it is far off screen, and hands it
 * to another block when one is added above, so each block's scroll position
 * is kept here, by its place in the text, and put back.
 */
class CodeScroll {
  /** Scroll positions by where the block starts. */
  private lefts = new Map<number, number>();
  /** The block each element last stood for. */
  private blocks = new Map<HTMLElement, number>();
  private readonly view: EditorView;

  constructor(view: EditorView) {
    this.view = view;
    // Capture: a scroll event does not bubble.
    view.contentDOM.addEventListener('scroll', this.onScroll, true);
    view.requestMeasure(this.measure);
  }

  destroy() {
    this.view.contentDOM.removeEventListener('scroll', this.onScroll, true);
  }

  update(u: ViewUpdate) {
    if (u.docChanged) {
      const mapped = (at: number) => u.changes.mapPos(at, -1);
      this.lefts = new Map([...this.lefts].map(([at, left]) => [mapped(at), left]));
      this.blocks = new Map([...this.blocks].map(([box, at]) => [box, mapped(at)]));
    }
    // A parse finishing in the background can add boxes with none of these.
    const parsed = syntaxTree(u.startState) !== syntaxTree(u.state);
    if (u.docChanged || u.selectionSet || u.viewportChanged || parsed)
      this.view.requestMeasure(this.measure);
  }

  /** Takes a block's scroll position as the one to keep. */
  keep(box: HTMLElement) {
    const at = blockStart(this.view, box);
    this.blocks.set(box, at);
    this.lefts.set(at, box.scrollLeft);
  }

  /** Whether the block sits short of its kept position only because the box
   *  is too narrow for it now, its longest line being out of the DOM. */
  private narrowed(box: HTMLElement, at: number) {
    const atEnd = box.scrollLeft + box.clientWidth >= box.scrollWidth - 1;
    return atEnd && (this.lefts.get(at) ?? 0) > box.scrollLeft;
  }

  private onScroll = (e: Event) => {
    const box = e.target;
    if (!(box instanceof HTMLElement) || !box.classList.contains(SCROLL_CLASS)) return;
    const { view } = this;
    // An element just handed to another block still has the old one's.
    const at = blockStart(view, box);
    if (this.blocks.get(box) !== at) return;
    if (!this.narrowed(box, at)) this.keep(box);
    const { selection } = view.state;
    if (view.composing) return;
    if (selection.main.empty && scrollBoxAt(view, selection.main.head) !== box) return;
    view.dispatch({ selection });
  };

  private readonly measure = {
    key: this,
    read: () => {
      const { view } = this;
      const boxes = [...view.contentDOM.querySelectorAll<HTMLElement>(`.${SCROLL_CLASS}`)].map(
        (box) => {
          const from = blockStart(view, box);
          const known = this.blocks.get(box) === from && !this.narrowed(box, from);
          const left = known ? box.scrollLeft : (this.lefts.get(from) ?? 0);
          return { box, from, left, to: view.posAtDOM(box, box.childNodes.length) };
        },
      );
      this.blocks = new Map(boxes.map(({ box, from }) => [box, from]));
      const cut = boxes.some(
        ({ from, to, left }) =>
          left > 0 && view.state.selection.ranges.some((r) => r.from <= to && r.to >= from),
      );
      return { boxes, cut };
    },
    write: ({ boxes, cut }: { boxes: { box: HTMLElement; left: number }[]; cut: boolean }) => {
      for (const { box, left } of boxes) if (box.scrollLeft !== left) box.scrollLeft = left;
      this.view.scrollDOM.toggleAttribute('data-code-scrolled', cut);
    },
  };
}

const keepScroll = ViewPlugin.fromClass(CodeScroll);

/**
 * Home and End go to the ends of the line the reader sees, which CodeMirror
 * finds at the column's edges since the editor wraps. In a line that scrolls
 * those are the edges of the visible part, so here they take the line's own:
 * Home the end of its indent first, as everywhere, then its start (past what
 * a line of a list's or a quote's code hides there).
 */
const toLineEdge = (forward: boolean, extend: boolean) => (view: EditorView) => {
  const { state } = view;
  if (!allInCode(view)) return false;
  const ranges = state.selection.ranges.map((r) => {
    const line = state.doc.lineAt(r.head);
    const start = codeStart(state.doc, syntaxTree(state), line);
    const indent = start + /^\s*/.exec(state.sliceDoc(start, line.to))![0].length;
    const head = forward ? line.to : r.head === indent ? start : indent;
    return extend ? EditorSelection.range(r.anchor, head) : EditorSelection.cursor(head);
  });
  view.dispatch({
    selection: EditorSelection.create(ranges, state.selection.mainIndex),
    scrollIntoView: true,
    userEvent: 'select',
  });
  return true;
};
const inCode = (run: (view: EditorView) => boolean) => (view: EditorView) =>
  allInCode(view) && run(view);

const lineEdgeKeys = Prec.high(
  keymap.of([
    { key: 'Home', run: toLineEdge(false, false), shift: toLineEdge(false, true) },
    { key: 'End', run: toLineEdge(true, false), shift: toLineEdge(true, true) },
    { mac: 'Cmd-ArrowLeft', run: toLineEdge(false, false), shift: toLineEdge(false, true) },
    { mac: 'Cmd-ArrowRight', run: toLineEdge(true, false), shift: toLineEdge(true, true) },
    { mac: 'Mod-Backspace', run: inCode(deleteToLineStart) },
    { mac: 'Mod-Delete', run: inCode(deleteToLineEnd) },
  ]),
);

export const codeScroll = (): Extension => [revealInCode, keepScroll, lineEdgeKeys];
