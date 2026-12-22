import { deleteToLineEnd, deleteToLineStart } from '@codemirror/commands';
import { EditorSelection, type Extension, Prec } from '@codemirror/state';
import { BlockWrapper, EditorView, keymap, ViewPlugin } from '@codemirror/view';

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
 * their scroll positions.
 */
export const codeScrollWrapper = (index: number): BlockWrapper =>
  BlockWrapper.create({
    tagName: 'div',
    attributes: { class: SCROLL_CLASS, 'data-code-block': String(index) },
  });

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
  if (!view.state.sliceDoc(line.from, range.head).trim()) box.scrollLeft = 0;
  // From the DOM: this runs while CodeMirror is updating, when it does not
  // allow its own coordinates to be read.
  const { node, offset } = view.domAtPos(range.head);
  const caret = document.createRange();
  caret.setStart(node, offset);
  const at = caret.getClientRects()[0];
  // An empty line: the caret is at the block's start.
  if (!at) return false;
  const lineEl = box.querySelector('.cm-line');
  const pad = lineEl ? parseFloat(getComputedStyle(lineEl).paddingLeft) : 0;
  const edge = box.getBoundingClientRect();
  // Rects are in screen pixels, scrollLeft in the page's own.
  const scale = edge.width / box.offsetWidth || 1;
  const left = edge.left + pad * scale;
  const right = edge.left + (box.clientWidth - pad) * scale;
  if (at.left < left) box.scrollLeft -= (left - at.left) / scale;
  else if (at.right > right) box.scrollLeft += (at.right - right) / scale;
  return false;
});

/**
 * The caret and the selection are drawn on layers of their own, placed when
 * the text or the selection changes, so they would stay behind while a code
 * block scrolls under them. Setting the same selection again places them.
 */
const redrawOnScroll = ViewPlugin.define((view) => {
  const onScroll = (e: Event) => {
    const box = e.target;
    if (!(box instanceof HTMLElement) || !box.classList.contains(SCROLL_CLASS)) return;
    const { selection } = view.state;
    if (view.composing) return;
    if (selection.main.empty && scrollBoxAt(view, selection.main.head) !== box) return;
    view.dispatch({ selection });
  };
  // Capture: a scroll event does not bubble.
  view.contentDOM.addEventListener('scroll', onScroll, true);
  return { destroy: () => view.contentDOM.removeEventListener('scroll', onScroll, true) };
});

/**
 * Home and End go to the ends of the line the reader sees, which CodeMirror
 * finds at the column's edges since the editor wraps. In a line that scrolls
 * those are the edges of the visible part, so here they take the line's own:
 * Home the end of its indent first, as everywhere, then its start.
 */
const toLineEdge = (forward: boolean, extend: boolean) => (view: EditorView) => {
  const { state } = view;
  if (!allInCode(view)) return false;
  const ranges = state.selection.ranges.map((r) => {
    const line = state.doc.lineAt(r.head);
    const indent = line.from + /^\s*/.exec(line.text)![0].length;
    const head = forward ? line.to : r.head === indent ? line.from : indent;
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

export const codeScroll = (): Extension => [revealInCode, redrawOnScroll, lineEdgeKeys];
