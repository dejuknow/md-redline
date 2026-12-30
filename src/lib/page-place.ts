import { findAnchorCopies, type CodeBlockRange, type StrippedText } from './comment-parser';
import { collectVisibleTextNodes } from './visible-text';

/** A block of the rendered page: its part of the page's visible text, and of the
 *  markdown it was written from. */
export interface PageBlock {
  page: CodeBlockRange;
  source: CodeBlockRange;
  /** Drawn from its source, in an order of its own. */
  diagram: boolean;
}

/** Where some words are on the page: a block, and which of the copies in it. */
export interface PagePlace {
  page: CodeBlockRange;
  /** -1 when there is no telling. */
  index: number;
  of: number;
  /** About where in the page's text, going by the markdown. */
  hint: number;
}

/** Every block of the page that says where in the markdown it is from. */
export function pageBlocks(container: HTMLElement): PageBlock[] {
  const blocks = new Map<Element, PageBlock>();
  let pos = 0;
  for (const node of collectVisibleTextNodes(container)) {
    const end = pos + node.data.length;
    for (let el = node.parentElement; el && el !== container; el = el.parentElement) {
      const known = blocks.get(el);
      if (known) known.page.end = end;
      else if (el.hasAttribute('data-src-start') && el.hasAttribute('data-src-end')) {
        blocks.set(el, {
          page: { start: pos, end },
          source: {
            start: Number(el.getAttribute('data-src-start')),
            end: Number(el.getAttribute('data-src-end')),
          },
          diagram: el.classList.contains('mermaid-block'),
        });
      }
    }
    pos = end;
  }
  return [...blocks.values()];
}

/** Every copy of `words` that starts in `range` of `text`, which it may run out of. */
export function copiesIn(text: string, words: string, range: CodeBlockRange): CodeBlockRange[] {
  const part = text.slice(range.start, range.end + 2 * words.length);
  return findAnchorCopies(part, words)
    .map((c) => ({ start: range.start + c.start, end: range.start + c.end }))
    .filter((c) => c.start < range.end)
    .sort((a, b) => a.start - b.start);
}

/**
 * Where on the page the copy of `words` at `offset` of the markdown is, or null
 * when no block of the page is from there. A block says which part of the page
 * it is, wherever the page puts it (a footnote goes to the end). Inside one, the
 * page's text runs on where the markdown has line breaks and pipes, so an offset
 * only says about where; the second of three copies is the second of three in both.
 */
export function placeOnPage(
  blocks: readonly PageBlock[],
  { plain, toPlainOffset }: StrippedText,
  words: string,
  offset: number,
): PagePlace | null {
  let block: PageBlock | undefined;
  for (const b of blocks) {
    if (offset < b.source.start || offset >= b.source.end) continue;
    const size = b.source.end - b.source.start;
    if (!block || size < block.source.end - block.source.start) block = b;
  }
  if (!block) return null;
  const start = toPlainOffset(offset);
  const inPlain = {
    start: toPlainOffset(block.source.start),
    end: toPlainOffset(block.source.end),
  };
  const copies = copiesIn(plain, words, inPlain);
  return {
    page: block.page,
    index: block.diagram ? -1 : copies.findIndex((c) => c.start === start),
    of: copies.length,
    hint: Math.min(block.page.start + start - inPlain.start, block.page.end),
  };
}
