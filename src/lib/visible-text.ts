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

function shouldIgnoreTextNode(node: Text): boolean {
  let el = node.parentElement;
  while (el) {
    if (HIDDEN_TEXT_ANCESTOR_TAGS.has(el.tagName.toUpperCase())) return true;
    // The editor's margin marks (a heading's hashes, a quote's chevron, a
    // bullet's dash) are the document's own text drawn out of the line's
    // flow; the rendered view never shows them, so neither does the
    // visible text a selection is resolved against.
    if (el.classList.contains('cm-md-mark-margin') || el.classList.contains('cm-md-bullet-source'))
      return true;
    el = el.parentElement;
  }
  return false;
}

export function createVisibleTextWalker(root: Node): TreeWalker {
  return document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) =>
      shouldIgnoreTextNode(node as Text) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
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
    // A target that holds no text of its own (a horizontal rule, an image, an
    // empty element) is never yielded by this walker, and falling out of the
    // loop would report the whole container's length: the END of the document
    // for a selection that starts at its beginning. The first text node after
    // it in document order marks the same position.
    if (
      resolvedNode.nodeType !== Node.TEXT_NODE &&
      resolvedNode.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING
    ) {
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
