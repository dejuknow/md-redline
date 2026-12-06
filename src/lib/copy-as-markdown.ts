import { unified } from 'unified';
import rehypeParse from 'rehype-parse';
import rehypeRemark from 'rehype-remark';
import remarkGfm from 'remark-gfm';
import remarkStringify from 'remark-stringify';
import { buildRangeHtml } from './copy-selection-html';
import { SELECTION_MARK_SELECTOR, pendingSelectionRanges } from './selection-mark';
import { collectVisibleTextNodes } from './visible-text';

export interface SelectionMarkdown {
  markdown: string;
  /**
   * True when this is the document's own bytes, sliced by the spans the
   * pipeline annotated blocks with; false when it was rebuilt from the rendered
   * fragment. Both cover exactly what was highlighted. Only the first is
   * guaranteed to match the file character for character, which is what an
   * agent needs when it is asked to rewrite the passage in place.
   */
  exact: boolean;
}

const START = 'data-src-start';
const END = 'data-src-end';

/** The nearest ancestor that carries a source span, itself included. */
function annotatedAncestor(node: Node | null, container: HTMLElement): HTMLElement | null {
  let el = node instanceof HTMLElement ? node : (node?.parentElement ?? null);
  while (el && container.contains(el)) {
    if (el.hasAttribute(START) && el.hasAttribute(END)) return el;
    el = el.parentElement;
  }
  return null;
}

/**
 * Whether `range` covers `el` from its very first character to its very last.
 *
 * This is what separates the two paths. A selection flush with a block's
 * boundaries can be answered with the file's own bytes; anything finer cannot,
 * because a block's span is the only position the DOM carries.
 *
 * Asked with comparePoint against the block's first and last text rather than
 * with compareBoundaryPoints: a boundary written as (textNode, 0) and one
 * written as (element, 0) are the same position, and jsdom does not treat them
 * as equal, so the boundary comparison quietly reported a flush selection as
 * ragged. Points are unambiguous.
 */
function coversWholeElement(range: Range, el: HTMLElement): boolean {
  // Whitespace-only nodes between block tags are text the selection never
  // covers, and treating them as the block's first and last characters made
  // every flush selection of a list, a quote, a table or a fenced block look
  // ragged: they all fell back to a rebuild rather than slicing the file.
  const texts = collectVisibleTextNodes(el).filter((node) => (node.textContent ?? '').trim());
  const first = texts[0];
  const last = texts[texts.length - 1];
  if (!first || !last) return false;
  // comparePoint returns 0 for a point inside the range, boundaries included.
  return (
    range.comparePoint(first, 0) === 0 &&
    range.comparePoint(last, last.textContent?.length ?? 0) === 0
  );
}

/**
 * Whether slicing the source from `startBlock`'s span to `endBlock`'s returns
 * those blocks and nothing else.
 *
 * Two things have to hold, and neither implies the other. First, the annotated
 * blocks from `startBlock` to `endBlock` in DOM order must run forward in the
 * source, or a selected block falls outside the slice: a GFM footnote
 * definition renders at the end of the document whatever its position in the
 * file, so selecting from the first paragraph through such a footnote would
 * hand back a stretch of file the reader never highlighted while dropping one
 * they did. Second, no annotated block OUTSIDE that run may overlap the slice,
 * or an unselected block falls inside it: two footnote definitions are in
 * order relative to each other, and the paragraph between them in the file
 * renders above both. A block that contains a run block, or sits inside one,
 * is exempt from the second check; its overlap is the run's own content.
 *
 * Whenever either fails, the rebuild path answers instead, which cannot invent
 * text because it is built from what is on screen.
 */
function spansRunInSourceOrder(
  startBlock: HTMLElement,
  endBlock: HTMLElement,
  container: HTMLElement,
): boolean {
  const blocks = Array.from(container.querySelectorAll<HTMLElement>(`[${START}][${END}]`));
  const from = blocks.indexOf(startBlock);
  const to = blocks.indexOf(endBlock);
  if (from < 0 || to < 0 || to < from) return false;

  const run = blocks.slice(from, to + 1);
  let previousEnd = -1;
  for (const block of run) {
    const start = Number(block.getAttribute(START));
    const end = Number(block.getAttribute(END));
    if (!Number.isFinite(start) || !Number.isFinite(end)) return false;
    // A list and its items are both annotated, so a run that crosses into a
    // list holds a span inside another and is refused here. Between top-level
    // blocks, each must begin at or after the last one ended.
    if (start < previousEnd) return false;
    previousEnd = end;
  }

  const sliceStart = Number(startBlock.getAttribute(START));
  const sliceEnd = Number(endBlock.getAttribute(END));
  for (const block of blocks) {
    if (run.some((r) => r === block || r.contains(block) || block.contains(r))) continue;
    const start = Number(block.getAttribute(START));
    const end = Number(block.getAttribute(END));
    if (start < sliceEnd && end > sliceStart) return false;
  }
  return true;
}

const toMarkdown = unified()
  .use(rehypeParse, { fragment: true })
  .use(rehypeRemark)
  .use(remarkGfm)
  .use(remarkStringify, { bullet: '-', fences: true, rule: '-' });

/**
 * The markdown for a selection: the document's own source where the selection
 * lines up with blocks, and markdown rebuilt from the rendered fragment where
 * it does not.
 *
 * The scope never changes. Widening a ragged selection out to its enclosing
 * block would hand back more text than was highlighted, and people paste into a
 * composer and send without rereading, so the rebuild is used instead: it keeps
 * the words exactly as selected and normalises only the syntax.
 */
export function resolveSelectionMarkdown(
  range: Range,
  container: HTMLElement,
  source: string,
): SelectionMarkdown | null {
  if (range.collapsed) return null;

  const startBlock = annotatedAncestor(range.startContainer, container);
  const endBlock = annotatedAncestor(range.endContainer, container);
  if (
    startBlock &&
    endBlock &&
    coversWholeElement(range, startBlock) &&
    coversWholeElement(range, endBlock) &&
    spansRunInSourceOrder(startBlock, endBlock, container)
  ) {
    const start = Number(startBlock.getAttribute(START));
    const end = Number(endBlock.getAttribute(END));
    if (Number.isFinite(start) && Number.isFinite(end) && end > start && end <= source.length) {
      return { markdown: source.slice(start, end), exact: true };
    }
  }

  const built = buildRangeHtml(range, container);
  if (!built) return null;
  const html = unwrapBlankFormatting(built);
  // Guarded for the same reason buildRangeHtml is: this runs inside a menu
  // item's click handler, and a unified compile error on an unusual fragment
  // would throw out of a React event handler rather than simply copying
  // nothing.
  try {
    const markdown = String(toMarkdown.processSync(html)).trim();
    return markdown ? { markdown, exact: false } : null;
  } catch {
    return null;
  }
}

/** Inline formatting the markdown writer turns into delimiters. */
const DELIMITED_TAGS = 'em, i, strong, b, del, s';

/**
 * The fragment's HTML with any formatting element that holds only whitespace
 * replaced by that whitespace. `foo <em> </em>bar` must copy as `foo bar`,
 * but the markdown writer has no text to put the emphasis around and emits
 * stray delimiters. (Wrapping the selection in a mark used to prune such
 * elements from the viewer itself; a highlight range leaves the viewer alone.)
 */
function unwrapBlankFormatting(html: string): string {
  const template = document.createElement('template');
  template.innerHTML = html;
  const blank = Array.from(template.content.querySelectorAll(DELIMITED_TAGS)).filter(
    (el) => (el.textContent ?? '').trim() === '' && !el.querySelector('img, br, input, svg'),
  );
  if (blank.length === 0) return html;
  for (const el of blank.reverse()) {
    el.replaceWith(el.ownerDocument.createTextNode(el.textContent ?? ''));
  }
  return template.innerHTML;
}

/**
 * The Range the painted selection occupies, rebuilt from what is painted.
 *
 * The Range the reader actually dragged is long gone by the time a menu item is
 * clicked: committing a selection re-runs the render effect, which replaces the
 * container's innerHTML and takes every live Range with it. What the viewer
 * painted afterwards survives, and it is the selection, so it is what the copy
 * is built from: its highlight ranges, or the marks it wraps the selection in
 * where the browser cannot paint highlights.
 */
export function rangeFromPaintedSelection(container: HTMLElement): Range | null {
  const ranges = pendingSelectionRanges(container);
  if (ranges.length > 0) {
    const range = container.ownerDocument.createRange();
    range.setStart(ranges[0].startContainer, ranges[0].startOffset);
    const last = ranges[ranges.length - 1];
    range.setEnd(last.endContainer, last.endOffset);
    return range;
  }
  const marks = Array.from(container.querySelectorAll(SELECTION_MARK_SELECTOR));
  const first = marks[0];
  const last = marks[marks.length - 1];
  if (!first || !last) return null;
  const range = container.ownerDocument.createRange();
  range.setStartBefore(first);
  range.setEndAfter(last);
  return range;
}

/**
 * A copy of the browser's own selection, when it lies inside `container`.
 *
 * This is the selection a touch or pen leaves: it stays pending, so the viewer
 * never paints it and `rangeFromPaintedSelection` finds nothing, but nothing
 * has re-rendered under it either, so the native range is still the selection
 * (#101). Cloned because the live one belongs to the browser and moves with
 * the next tap.
 */
export function rangeFromLiveSelection(container: HTMLElement): Range | null {
  const selection = container.ownerDocument.getSelection();
  if (!selection || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  if (range.collapsed || !container.contains(range.commonAncestorContainer)) return null;
  return range.cloneRange();
}
