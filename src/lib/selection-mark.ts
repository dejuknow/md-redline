import { highlightRegistry } from './highlight-registry';

/**
 * How the viewer paints a committed selection, and how the rest of the app
 * finds it again.
 *
 * Focus moves to the comment box once a selection is made, and takes the
 * browser's own selection with it, so the viewer paints the selection itself
 * and collapses the browser's (two fills would stack). It paints it
 * with the CSS Custom Highlight API: ranges registered under
 * SELECTION_HIGHLIGHT_NAME, drawn by `::highlight()` without touching the DOM.
 * Wrapping the text in a <mark> instead split the paragraph's text in two at
 * the selection's end, and the rest of that line was laid out again from a new
 * fractional start, so its letters visibly shifted by a fraction of a pixel
 * every time a selection was made or dropped.
 *
 * Where the API is missing, the viewer falls back to wrapping the text in
 * `mark.selection-highlight`, so every reader of the selection below accepts
 * either form. A second copy of these literals is how one of them silently
 * stops matching.
 */
export const SELECTION_MARK_CLASS = 'selection-highlight';
export const SELECTION_MARK_SELECTOR = `mark.${SELECTION_MARK_CLASS}`;
export const SELECTION_HIGHLIGHT_NAME = 'pending-selection';
/** On an inline code chip the painted selection covers whole (see index.css). */
export const SELECTED_CHIP_ATTR = 'data-selected-chip';

/** Each viewer container's painted ranges, in document order. */
const painted = new Map<Element, { ranges: Range[]; measured: boolean }>();

function publish(): void {
  const registry = highlightRegistry();
  if (!registry) return;
  const all = [...painted.values()].flatMap((p) => p.ranges);
  if (all.length === 0) registry.highlights.delete(SELECTION_HIGHLIGHT_NAME);
  else registry.highlights.set(SELECTION_HIGHLIGHT_NAME, new registry.Highlight(...all));
}

/** Whether the viewer can paint the selection without wrapping it in marks. */
export function canHighlightSelection(): boolean {
  return highlightRegistry() !== null;
}

/**
 * Paint `ranges` as `owner`'s pending selection, replacing what it had. The
 * editor's are not `measured`: the comment box is placed by the selection it was
 * opened on there, not by what is painted.
 */
export function setPendingSelection(
  owner: Element,
  ranges: readonly Range[],
  { measured = true } = {},
): void {
  if (ranges.length === 0) {
    if (!painted.delete(owner)) return;
  } else painted.set(owner, { ranges: [...ranges], measured });
  publish();
}

/** Drop `owner`'s pending selection, if it painted one. */
export function clearPendingSelection(owner: Element): void {
  if (!painted.delete(owner)) return;
  publish();
}

/** The pending selection's ranges painted by viewers inside `scope`. */
export function pendingSelectionRanges(scope: Element): Range[] {
  const out: Range[] = [];
  for (const [owner, { ranges, measured }] of painted) {
    if (measured && scope.contains(owner)) out.push(...ranges);
  }
  return out;
}

/** A range's line boxes, without the empty ones a boundary can produce. */
export function visibleRects(range: Range): DOMRect[] {
  // jsdom has no layout and leaves this unimplemented.
  if (typeof range.getClientRects !== 'function') return [];
  return Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
}

/**
 * Whether a pointer press landed on the painted selection.
 *
 * A painted range has no element to find with closest(), so the press is
 * tested by where it landed instead: inside the viewer that painted it, and
 * within one of its line boxes (or on a code chip it covers whole). Being
 * inside the viewer keeps a menu or popover that floats over the selection
 * from counting as a press on it.
 */
export function isOnPendingSelection(e: {
  target: EventTarget | null;
  clientX: number;
  clientY: number;
}): boolean {
  const target = e.target as Element | null;
  if (target?.closest?.(SELECTION_MARK_SELECTOR)) return true;
  if (!target || typeof (target as Node).nodeType !== 'number') return false;
  for (const [owner, { ranges }] of painted) {
    if (!owner.contains(target)) continue;
    // A chip covered whole is filled across its padding, where no range's
    // line box reaches, and that fill is still the selection.
    if (target.closest?.(`code[${SELECTED_CHIP_ATTR}]`)) return true;
    for (const range of ranges) {
      for (const r of visibleRects(range)) {
        if (
          e.clientX >= r.left &&
          e.clientX <= r.right &&
          e.clientY >= r.top &&
          e.clientY <= r.bottom
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * Whether WebKit may leave this range unpainted. Until a fix landed upstream in
 * October 2026 (WebKit bugs 290307 and 320445, still present in Safari 26),
 * WebKit painted no `::highlight()` on text that lives in an anonymous block
 * box: bare text beside an in-flow block sibling, such as a tight list item's
 * text above its nested list, or bare text directly in a flex or grid
 * container. The range registers and measures fine, so nothing else gives the
 * failure away, and the reader's native selection is already gone. A selection
 * that touches such text is painted with marks instead. Only in WebKit: other
 * engines paint it, and marks there would bring the line shift back.
 */
export function highlightMayNotPaint(range: Range): boolean {
  if (!isWebKitEngine()) return false;
  const root = range.commonAncestorContainer;
  if (root.nodeType === Node.TEXT_NODE) return inAnonymousBlock(root as Text);
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const checked = new Map<Element, boolean>();
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const text = n as Text;
    if (!range.intersectsNode(text) || text.data.trim() === '') continue;
    if (inAnonymousBlock(text, checked)) return true;
  }
  return false;
}

/** On a box made by boxListText. Not document content: copies leave it out. */
export const TEXT_BOX_ATTR = 'data-text-box';

/** Whose margins, or the next element's, go by the elements beside them. */
const PLACED_BY_SIBLINGS = 'p, h1, h2, h3, h4, h5, h6, hr';
/** What the page draws as a block in a list item, an image too. By name, not by
 *  style: asking for one lays the styles out twice, 0.4 s on a long list. */
const BLOCKS_IN_AN_ITEM =
  'ul, ol, dl, pre, blockquote, table, div, details, figure, img, .doc-html-comment--block';

/**
 * Gives the text of a tight list item above (or below) its nested list, or
 * beside an image, a block of its own, so that WebKit paints a selection there
 * (see highlightMayNotPaint). It takes the room the anonymous one did, to the
 * pixel, so an item with a paragraph, a heading or a rule of its own is left
 * as it is. So is bare text elsewhere, which only raw HTML makes.
 */
export function boxListText(root: ParentNode): void {
  if (!isWebKitEngine()) return;
  for (const item of root.querySelectorAll('li')) {
    const elements = [...item.children];
    if (!elements.some((el) => el.matches(BLOCKS_IN_AN_ITEM))) continue;
    if (elements.some((el) => el.matches(PLACED_BY_SIBLINGS))) continue;
    let box: HTMLElement | null = null;
    for (const node of [...item.childNodes]) {
      if (node instanceof Element && node.matches(BLOCKS_IN_AN_ITEM)) box = null;
      else if (box) box.append(node);
      else if (node.nodeType !== Node.TEXT_NODE || (node as Text).data.trim() !== '') {
        box = document.createElement('span');
        box.setAttribute(TEXT_BOX_ATTR, '');
        box.style.display = 'block';
        node.replaceWith(box);
        box.append(node);
      }
    }
  }
}

/**
 * Safari and every WKWebView, the macOS desktop app's included: WebKit's user
 * agent without Chromium's tokens. Chromium-based browsers also say
 * AppleWebKit, and iOS browsers, which all run on WebKit, are WebKit here.
 */
export function isWebKitEngine(): boolean {
  const ua = typeof navigator === 'undefined' ? '' : navigator.userAgent;
  return /AppleWebKit\//.test(ua) && !/(Chrome|Chromium|Edg|HeadlessChrome)\//.test(ua);
}

function displayOf(el: Element): string {
  return getComputedStyle(el).display;
}

/** In-flow and block-level: what makes its inline siblings an anonymous block. */
function isInFlowBlock(el: Element): boolean {
  const style = getComputedStyle(el);
  const display = style.display;
  if (display === 'none' || display === 'contents' || display.startsWith('inline')) return false;
  if (style.position === 'absolute' || style.position === 'fixed') return false;
  return style.float === 'none' || style.float === '';
}

function inAnonymousBlock(text: Text, checked = new Map<Element, boolean>()): boolean {
  // The block container the text is laid out in: its first ancestor that is not
  // inline. An inline-block is a block container of its own.
  let container = text.parentElement;
  while (container) {
    const display = displayOf(container);
    if (display !== 'inline' && display !== 'contents') break;
    container = container.parentElement;
  }
  if (!container) return false;
  // A flex or grid container blockifies its element children, so text that
  // reaches it through no element of its own sits in an anonymous item. That
  // is a property of the text, not the container, so it is not cached.
  if (/flex|grid/.test(displayOf(container))) return text.parentElement === container;
  const known = checked.get(container);
  if (known !== undefined) return known;
  const anonymous = Array.from(container.children).some(isInFlowBlock);
  checked.set(container, anonymous);
  return anonymous;
}
