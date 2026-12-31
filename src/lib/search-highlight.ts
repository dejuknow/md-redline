import { getSvgCharRangeBBox, insertBehindSvgText } from './mermaid-highlights';
import { smoothScrollIntoView } from './smooth-scroll';
import { collectVisibleTextNodes } from './visible-text';

/** Scrolls a search match to the middle of the document's scroller, saying
 *  where it is headed (lib/smooth-scroll.ts). The scroller is found from the
 *  view's own container: the document itself can hold a scrolling block. */
export function scrollMarkToCenter(container: HTMLElement, mark: Element): void {
  const scroller = container.closest<HTMLElement>('.overflow-y-auto');
  if (scroller) smoothScrollIntoView(scroller, mark, 'center');
  else mark.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

/** On every mark painted here, as a document can hold one of the same class. */
export const SEARCH_MARK = 'data-search-mark';
/** On what holds the active match's text, however it is drawn. */
export const ACTIVE_MATCH = '[data-search-active]';
/** On the box drawn behind a match in a diagram's label. */
const LABEL_BOX = 'data-search-label-box';

const SVG_NS = 'http://www.w3.org/2000/svg';

/** Lays the changed `labels` out afresh. WebKit, changing one it has laid out,
 *  can leave some of its words where they were, and draw others over them. */
function relayLabels(labels: Iterable<Element>): void {
  for (const label of labels) label.parentNode?.insertBefore(label, label.nextSibling);
}

/** Puts a match's text back in the text it was cut out of. Not with the parent's
 *  normalize(), which would join all the pieces a long code block is cut into. */
function unwrap(mark: Element): void {
  const text = document.createTextNode(mark.textContent ?? '');
  for (const [side, beside] of [
    ['before', mark.previousSibling],
    ['after', mark.nextSibling],
  ] as const) {
    if (!(beside instanceof Text)) continue;
    if (side === 'before') text.insertData(0, beside.data);
    else text.appendData(beside.data);
    beside.remove();
  }
  mark.replaceWith(text);
}

/** Takes the highlights painted here off `root`. */
export function clearSearchMatches(root: ParentNode): void {
  const labels = new Set<Element>();
  for (const box of root.querySelectorAll(`[${LABEL_BOX}]`)) box.remove();
  for (const mark of root.querySelectorAll(`[${SEARCH_MARK}]`)) {
    const parent = mark.parentNode!;
    unwrap(mark);
    const label = parent instanceof Element && parent.closest('svg text');
    if (label) labels.add(label);
  }
  relayLabels(labels);
}

/** A diagram's label is SVG text, which can hold no <mark> (its words would go
 *  undrawn) and has no background: the match is a <tspan> there. */
function labelMark(isActive: boolean): SVGTSpanElement {
  const mark = document.createElementNS(SVG_NS, 'tspan');
  // WebKit would draw it on a line of its own, off the label's. The colour is
  // over the diagram's own rules for its text, some of them !important.
  const color = isActive ? ' fill: var(--theme-search-active-text) !important;' : '';
  mark.setAttribute('style', `dominant-baseline: inherit;${color}`);
  return mark;
}

/** The fill behind the `pieces` of one match in a label, to be put there: a box
 *  a line, as Mermaid makes each word a piece of its own. */
function labelBoxes(pieces: SVGTSpanElement[], isActive: boolean): SVGRectElement[] {
  const lines: { x: number; y: number; right: number; height: number }[] = [];
  for (const piece of pieces) {
    const box = getSvgCharRangeBBox(piece, 0, Infinity);
    if (!box) continue;
    const line = lines.find((l) => Math.abs(l.y - box.y) < 1);
    const right = box.x + box.width;
    if (line) {
      line.x = Math.min(line.x, box.x);
      line.right = Math.max(line.right, right);
    } else lines.push({ x: box.x, y: box.y, right, height: box.height });
  }
  const fill = `var(--theme-search-${isActive ? 'active-' : ''}bg)`;
  return lines.map(({ x, y, right, height }) => {
    const rect = document.createElementNS(SVG_NS, 'rect');
    rect.setAttribute(LABEL_BOX, '');
    rect.setAttribute('x', String(x));
    rect.setAttribute('y', String(y));
    rect.setAttribute('width', String(right - x));
    rect.setAttribute('height', String(height));
    rect.setAttribute('rx', '2');
    rect.setAttribute('pointer-events', 'none');
    // Over the diagram's own rules for its boxes.
    rect.setAttribute(
      'style',
      `fill: ${fill} !important; stroke: none !important; opacity: 1 !important;`,
    );
    return rect;
  });
}

/** Between two rows of a diagram's label, in the text the search reads. The
 *  label was broken there at a space or, one long word, in the middle of it. */
const ROW_BREAK = '\uFFFF';

/** Where `query` is in `text`, whatever its case. A regex on the text itself:
 *  a lowercased copy can be longer (`İ` is two characters there). */
export function textMatches(text: string, query: string): { start: number; end: number }[] {
  if (!query) return [];
  const chars = [...query].map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const pattern = text.includes(ROW_BREAK)
    ? chars.map((c) => (/\s/.test(c) ? `(?:${ROW_BREAK}|${c})` : c)).join(`${ROW_BREAK}?`)
    : chars.join('');
  return (
    [...text.matchAll(new RegExp(pattern, 'gi'))]
      // A search for a space finds no letters to mark at a break.
      .filter((m) => m[0] !== ROW_BREAK)
      .map((m) => ({ start: m.index, end: m.index + m[0].length }))
  );
}

/** The text of `container` the search reads, and where in it each node's is.
 *  The labels of a diagram have nothing between them: they are kept apart. */
export function searchedText(container: Element): {
  text: string;
  nodes: { node: Text; start: number }[];
} {
  const nodes: { node: Text; start: number }[] = [];
  let text = '';
  let label: Element | null = null;
  let row: Element | null = null;
  for (const node of collectVisibleTextNodes(container)) {
    const within = node.parentElement?.closest('svg text') ?? null;
    const line = within && node.parentElement!.closest('tspan[x]');
    if (within !== label) text += '\n';
    else if (line !== row) text += ROW_BREAK;
    label = within;
    row = line;
    nodes.push({ node, start: text.length });
    text += node.data;
  }
  return { text, nodes };
}

/** Find all case-insensitive occurrences of `query` in the container's text and wrap them
 *  in <mark class="search-highlight"> elements (in a diagram's label, a <tspan> with a box
 *  behind it). The match at `activeIndex` gets an additional
 *  `search-highlight-active` class and, unless `scrollToActive` is false (a repaint that is
 *  not the reader moving through the matches), is scrolled into view. */
export function highlightSearchMatches(
  container: HTMLElement,
  query: string,
  activeIndex: number,
  scrollToActive = true,
): number {
  const { text, nodes } = searchedText(container);
  const matches = textMatches(text, query);
  if (matches.length === 0) return 0;

  const labels: { text: Element; match: number; pieces: SVGTSpanElement[] }[] = [];

  // Process matches in reverse to preserve earlier text node positions
  for (let i = matches.length - 1; i >= 0; i--) {
    const match = matches[i];
    const isActive = i === activeIndex;

    // Collect text node portions spanning this match
    const wraps: { node: Text; start: number; end: number }[] = [];
    for (const { node, start } of nodes) {
      const localStart = Math.max(0, match.start - start);
      const localEnd = Math.min(node.length, match.end - start);
      if (localStart < localEnd) wraps.push({ node, start: localStart, end: localEnd });
    }

    // Wrap each portion in reverse order within this match
    for (let w = wraps.length - 1; w >= 0; w--) {
      const { node: wn, start, end } = wraps[w];
      const range = document.createRange();
      range.setStart(wn, start);
      range.setEnd(wn, end);
      const label = wn.parentElement?.closest('svg text');
      const mark = label ? labelMark(isActive) : document.createElement('mark');
      mark.setAttribute(
        'class',
        isActive ? 'search-highlight search-highlight-active' : 'search-highlight',
      );
      mark.setAttribute(SEARCH_MARK, '');
      if (isActive) mark.dataset.searchActive = 'true';
      try {
        range.surroundContents(mark);
      } catch {
        try {
          const fragment = range.extractContents();
          mark.appendChild(fragment);
          range.insertNode(mark);
        } catch {
          /* skip */
        }
      }
      if (label) {
        const last = labels[labels.length - 1];
        const piece = mark as SVGTSpanElement;
        if (last?.text === label && last.match === i) last.pieces.push(piece);
        else labels.push({ text: label, match: i, pieces: [piece] });
      }
    }
  }

  relayLabels(new Set(labels.map((l) => l.text)));
  // Once the text is all in place, and measured before any box goes in, so that
  // the page is laid out once and not for every match.
  const boxes = labels.map((l) => labelBoxes(l.pieces, l.match === activeIndex));
  labels.forEach((l, i) => boxes[i].forEach((box) => insertBehindSvgText(l.text, box)));

  // Scroll active match into view
  const activeMark = scrollToActive ? container.querySelector(ACTIVE_MATCH) : null;
  if (activeMark) scrollMarkToCenter(container, activeMark);

  return matches.length;
}
