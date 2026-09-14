/**
 * Select the word under a screen point and return it, or null when no word
 * is there. A right-click on a bare word gets the app's menu this way, as a
 * native right-click selects the word on macOS: the point is mapped to a
 * text node inside `container` and the selection is widened to the word's
 * letters, digits, underscores, apostrophes and hyphens on that node.
 */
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
  const isWord = (ch: string) => /[\p{L}\p{N}_'’-]/u.test(ch);
  let start = offset;
  let end = offset;
  while (start > 0 && isWord(text[start - 1])) start--;
  while (end < text.length && isWord(text[end])) end++;
  if (end === start) return null;
  const sel = window.getSelection();
  if (!sel) return null;
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, end);
  sel.removeAllRanges();
  sel.addRange(range);
  return text.slice(start, end);
}
