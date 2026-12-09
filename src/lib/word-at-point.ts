/**
 * Select the word under a screen point and return it, or null when no word
 * is there. A right-click on a bare word gets the app's menu this way, as a
 * native right-click selects the word on macOS: the point is mapped to a
 * text node inside `container` and the selection is widened to the word's
 * letters, digits, underscores, apostrophes and hyphens on that node.
 */
function wordSegmenter(): Intl.Segmenter | null {
  const I = Intl as typeof Intl & { Segmenter?: typeof Intl.Segmenter };
  if (!I.Segmenter) return null;
  try {
    return new I.Segmenter(undefined, { granularity: 'word' });
  } catch {
    return null;
  }
}

export function selectWordAtPoint(x: number, y: number, container: HTMLElement): string | null {
  const doc = document as Document & {
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
  };
  let node: Node | null = null;
  let offset = 0;
  if (doc.caretRangeFromPoint) {
    const r = doc.caretRangeFromPoint(x, y);
    if (r) {
      node = r.startContainer;
      offset = r.startOffset;
    }
  } else if (doc.caretPositionFromPoint) {
    const p = doc.caretPositionFromPoint(x, y);
    if (p) {
      node = p.offsetNode;
      offset = p.offset;
    }
  }
  if (!node || node.nodeType !== Node.TEXT_NODE || !container.contains(node)) return null;
  const text = node.textContent ?? '';
  let start = offset;
  let end = offset;
  const segmenter = wordSegmenter();
  if (segmenter) {
    // Locale-aware word boundaries, so scripts written without spaces
    // (Chinese, Japanese, Thai) select one word rather than the whole run.
    let found = false;
    for (const s of segmenter.segment(text)) {
      const segEnd = s.index + s.segment.length;
      if (offset >= s.index && (offset < segEnd || (offset === segEnd && segEnd === text.length))) {
        if (!s.isWordLike) return null;
        start = s.index;
        end = segEnd;
        found = true;
        break;
      }
    }
    if (!found) return null;
  } else {
    const isWord = (ch: string) => /[\p{L}\p{N}_'’-]/u.test(ch);
    while (start > 0 && isWord(text[start - 1])) start--;
    while (end < text.length && isWord(text[end])) end++;
  }
  // A single character is not a word worth a menu, and the comment anchor
  // resolver would refuse it anyway.
  if (end - start < 2) return null;
  const sel = window.getSelection();
  if (!sel) return null;
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, end);
  sel.removeAllRanges();
  sel.addRange(range);
  return text.slice(start, end);
}
