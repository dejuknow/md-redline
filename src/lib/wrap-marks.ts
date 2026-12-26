/** Placing a highlight's elements around text that is already drawn. */

/** A slice of one text node: the part of a match that falls in it. */
export type TextWrap = { node: Text; start: number; end: number };

export const BLOCK_TAGS = new Set([
  'P',
  'LI',
  'DIV',
  'BLOCKQUOTE',
  'TD',
  'TH',
  'DD',
  'DT',
  'PRE',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'SECTION',
  'ARTICLE',
]);

/** Inline elements drawn as a box (padding, fill, radius). Splitting one in two
 *  draws two boxes, so a highlight must never cut through one. */
const CHIP_TAGS = new Set(['CODE', 'KBD']);

/** The outermost chip element holding `node`, stopping at its block. The code
 *  inside a fenced block is not a chip: it has no box of its own. */
function findChipAncestor(node: Node): Element | null {
  let chip: Element | null = null;
  for (let el = node.parentElement; el && !BLOCK_TAGS.has(el.tagName); el = el.parentElement) {
    if (CHIP_TAGS.has(el.tagName) && el.parentElement?.tagName !== 'PRE') chip = el;
  }
  return chip;
}

/**
 * Wraps the slices of one block's text in marks: one mark around them all, or
 * one inside a chip that is covered partway or holds all of them.
 */
export function wrapInBlock(
  group: readonly TextWrap[],
  configure: (mark: HTMLElement) => void,
): void {
  if (group.length > 1) {
    // Multiple wraps in the same block — use Range to wrap them in a single
    // <mark>.  extractContents() splits partially-selected inline elements
    // (e.g. <strong>), preserving formatting while producing one mark (no seam).
    const mark = document.createElement('mark');
    configure(mark);

    const firstWrap = group[0];
    const lastWrap = group[group.length - 1];
    const range = document.createRange();
    range.setStart(firstWrap.node, firstWrap.start);
    range.setEnd(lastWrap.node, lastWrap.end);

    // extractContents() would split a chip the range only partly covers
    // into two chips, each with its own padding, and the line reflows.
    // Pull such an end of the range out to the chip's edge: a chip covered
    // from its first (or to its last) character moves into the mark whole,
    // and a chip covered partway gets its own mark inside it instead.
    const innerRanges: Range[] = [];
    const startChip = findChipAncestor(firstWrap.node);
    if (startChip && !startChip.contains(lastWrap.node)) {
      const inner = document.createRange();
      inner.setStart(firstWrap.node, firstWrap.start);
      inner.setEnd(startChip, startChip.childNodes.length);
      const before = document.createRange();
      before.setStart(startChip, 0);
      before.setEnd(firstWrap.node, firstWrap.start);
      if (before.toString() === '') {
        range.setStartBefore(startChip);
      } else {
        innerRanges.push(inner);
        range.setStartAfter(startChip);
      }
    }
    const endChip = findChipAncestor(lastWrap.node);
    if (endChip && !endChip.contains(firstWrap.node)) {
      const inner = document.createRange();
      inner.setStart(endChip, 0);
      inner.setEnd(lastWrap.node, lastWrap.end);
      const after = document.createRange();
      after.setStart(lastWrap.node, lastWrap.end);
      after.setEnd(endChip, endChip.childNodes.length);
      if (after.toString() === '') {
        range.setEndAfter(endChip);
      } else {
        innerRanges.push(inner);
        range.setEndBefore(endChip);
      }
    }

    for (const inner of innerRanges) {
      const innerMark = document.createElement('mark');
      configure(innerMark);
      try {
        const fragment = inner.extractContents();
        innerMark.appendChild(fragment);
        inner.insertNode(innerMark);
      } catch {
        // Skip if extraction fails
      }
    }

    if (!range.collapsed) {
      try {
        const fragment = range.extractContents();
        mark.appendChild(fragment);
        range.insertNode(mark);
      } catch {
        // Skip if extraction fails
      }
    }
  } else {
    // Single wrap in this block — use surroundContents
    const { node: tn, start, end } = group[0];
    const range = document.createRange();
    range.setStart(tn, start);
    range.setEnd(tn, end);
    const mark = document.createElement('mark');
    configure(mark);
    try {
      range.surroundContents(mark);
    } catch {
      try {
        const fragment = range.extractContents();
        mark.appendChild(fragment);
        range.insertNode(mark);
      } catch {
        // Skip if all wrapping fails
      }
    }
  }
}
