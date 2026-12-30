const HIDDEN_TEXT_ANCESTOR_TAGS = new Set([
  'STYLE',
  'SCRIPT',
  'NOSCRIPT',
  'TEMPLATE',
  'TITLE',
  'DESC',
  'DEFS',
  'METADATA',
]);

/** The live editor's margin marks: source text drawn outside the line,
 *  including an ordered item's number, which sits where the rendered view
 *  draws its counter. And the editor's own zero-width characters, which are
 *  not in the file at all: the strut that spaces a loose list item, and the
 *  joiner beside a list marker. */
export const EDITOR_MARGIN_MARK_SELECTOR =
  '.cm-md-mark-margin, .cm-md-bullet-source, .cm-md-num, .cm-md-gutter, .cm-md-loose-strut';

/** What a document's footnotes show that is not its words. On the page: a call's
 *  number, the arrows back to it, and the heading over the notes that only a
 *  screen reader gets. The file has none of it, and a number is given in the
 *  order of the calls, so it would not even stay the same. In the live editor: a
 *  call and a note's label as they are written (`[^1]`). */
export const FOOTNOTE_EXTRAS_SELECTOR =
  '[data-footnote-ref], [data-footnote-backref], [data-footnotes] > h2.sr-only, .cm-md-footnote';

function isHiddenTextContainer(el: Element): boolean {
  // SVG tag names keep their case (`desc`, `defs`), HTML ones are upper case.
  if (HIDDEN_TEXT_ANCESTOR_TAGS.has(el.tagName.toUpperCase())) return true;
  // The editor's margin marks (a heading's hashes, a quote's chevron, a
  // bullet's dash, an ordered item's number) are the document's own text drawn out of the line's
  // flow; the rendered view never shows them, so neither does the
  // visible text a selection is resolved against. The loose item's strut is
  // the editor's own, with nothing of the document in it.
  if (el.matches(EDITOR_MARGIN_MARK_SELECTOR)) return true;
  // Shown, but the page's own: a selection across a footnote's number is of
  // the words around it, which is what the file has.
  return el.matches(FOOTNOTE_EXTRAS_SELECTOR);
}

/** Whether `node` is, or sits inside, an element whose text never shows. */
function inHiddenTextContainer(node: Node): boolean {
  let el: Element | null =
    node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  while (el) {
    if (isHiddenTextContainer(el)) return true;
    el = el.parentElement;
  }
  return false;
}

/**
 * Walks the text nodes under `root` a reader can see, but for a footnote's
 * number and arrows, which are not the document's text. A hidden container
 * (`<style>`, SVG `<defs>`) is rejected as an element, which skips its whole
 * subtree, so a walk costs one visit per node. Testing each text node's
 * ancestors instead cost a climb to the root per node, and the comment
 * highlight pass walks the document once per comment: on a long document with
 * many comments that climb was most of the time it took to show the document.
 */
export function createVisibleTextWalker(root: Node): TreeWalker {
  // Hidden ancestors above the root hide everything in it; checked once.
  const rootHidden = inHiddenTextContainer(root);
  return document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode: (node) => {
      if (rootHidden) return NodeFilter.FILTER_REJECT;
      if (node.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
      return isHiddenTextContainer(node as Element)
        ? NodeFilter.FILTER_REJECT
        : NodeFilter.FILTER_SKIP;
    },
  });
}

export function collectVisibleTextNodes(root: Node): Text[] {
  const walker = createVisibleTextWalker(root);
  const textNodes: Text[] = [];
  let node: Text | null;
  while ((node = walker.nextNode() as Text | null)) {
    textNodes.push(node);
  }
  return textNodes;
}

export function getVisibleTextContent(root: Node): string {
  return collectVisibleTextNodes(root)
    .map((node) => node.textContent || '')
    .join('');
}

export function getVisibleTextOffset(root: Node, targetNode: Node, offset: number): number {
  // When the target is an Element (not a Text node), the offset refers to
  // the Nth child node.  Resolve to the corresponding text node so the
  // walker can match it.
  let resolvedNode = targetNode;
  let resolvedOffset = offset;
  if (targetNode.nodeType !== Node.TEXT_NODE && targetNode.childNodes.length > 0) {
    if (offset < targetNode.childNodes.length) {
      resolvedNode = targetNode.childNodes[offset];
      resolvedOffset = 0;
    } else {
      // offset === childNodes.length means "after last child" — point to end of last text node
      const last = targetNode.childNodes[targetNode.childNodes.length - 1];
      resolvedNode = last;
      resolvedOffset = last.textContent?.length ?? 0;
    }
    // If we landed on another element, descend to its first text node
    while (resolvedNode.nodeType !== Node.TEXT_NODE && resolvedNode.firstChild) {
      resolvedNode = resolvedNode.firstChild;
      resolvedOffset = 0;
    }
  }

  let total = 0;
  const walker = createVisibleTextWalker(root);
  let node: Node | null;
  while ((node = walker.nextNode())) {
    if (node === resolvedNode) {
      return total + resolvedOffset;
    }
    // A target this walker never yields (an element with no text of its own,
    // such as a horizontal rule or an image, or text inside a hidden
    // container, such as the editor's margin marks) would fall out of the
    // loop and report the whole container's length: the END of the document
    // for a selection that starts at its beginning. The first text node after
    // it in document order marks the same position. A target the walker does
    // yield is reached before any node that follows it, so this never fires
    // for one.
    if (resolvedNode.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING) {
      return total;
    }
    total += node.textContent?.length || 0;
  }
  return total;
}

/**
 * The DOM range covering visible-text offsets [start, end) of `root`, the
 * inverse of getVisibleTextOffset. Null when the offsets run past the text.
 */
export function rangeFromVisibleOffsets(root: Node, start: number, end: number): Range | null {
  if (end <= start) return null;
  const range = document.createRange();
  let seen = 0;
  let haveStart = false;
  for (const node of collectVisibleTextNodes(root)) {
    const len = node.textContent?.length ?? 0;
    if (!haveStart && seen + len >= start) {
      range.setStart(node, start - seen);
      haveStart = true;
    }
    if (haveStart && seen + len >= end) {
      range.setEnd(node, end - seen);
      return range;
    }
    seen += len;
  }
  return null;
}
