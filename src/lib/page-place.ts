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

/** Some words of the markdown to be found on the page: the block they are in, and
 *  its text in the markdown up to them and from them on. */
export interface PagePlace {
  block: PageBlock;
  before: string;
  after: string;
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

/** The block of the page written from `offset` of the markdown, or null when no
 *  block says it is. A block says so wherever the page puts it (a footnote goes to
 *  the end). */
export function placeOnPage(
  blocks: readonly PageBlock[],
  { plain, toPlainOffset }: StrippedText,
  offset: number,
): PagePlace | null {
  let block: PageBlock | undefined;
  for (const b of blocks) {
    if (offset < b.source.start || offset >= b.source.end) continue;
    const size = b.source.end - b.source.start;
    if (!block || size < block.source.end - block.source.start) block = b;
  }
  if (!block) return null;
  const at = toPlainOffset(offset);
  return {
    block,
    before: plain.slice(toPlainOffset(block.source.start), at),
    after: plain.slice(at, toPlainOffset(block.source.end)),
  };
}

/** How far each way a copy's text is compared. */
const COMPARED = 400;
const isLetter = /[\p{L}\p{N}]/u;
const lettersOf = (s: string) => s.replace(/[^\p{L}\p{N}]+/gu, '');

/**
 * Which of `copies` in the block is the one at the place: the one with most of the
 * same text around it as the markdown has there, reading out from the words, and
 * of those the nearest by the letters before or after it. Letters and digits only,
 * since the page's text runs on where the markdown has line breaks and pipes. The
 * page can also have less than the markdown (a hidden HTML comment) or more (a
 * footnote's number), so neither a count of the copies nor an offset is enough.
 */
export function copyAtPlace(
  fullText: string,
  copies: readonly CodeBlockRange[],
  { block: { page }, before, after }: PagePlace,
): CodeBlockRange {
  if (copies.length === 1) return copies[0];
  const letters = lettersOf(fullText.slice(page.start, page.end));
  const [head, tail] = [lettersOf(before), lettersOf(after)];
  let best = copies[0];
  let [most, least] = [-1, Infinity];
  // Letters of the block before the copy, counted on from the one before it.
  let count = 0;
  let pos = page.start;
  for (const copy of copies) {
    for (; pos < copy.start; pos++) if (isLetter.test(fullText[pos])) count++;
    let same = 0;
    while (
      same < COMPARED &&
      same < head.length &&
      same < count &&
      head[head.length - 1 - same] === letters[count - 1 - same]
    )
      same++;
    let on = 0;
    while (
      on < COMPARED &&
      on < tail.length &&
      count + on < letters.length &&
      tail[on] === letters[count + on]
    )
      on++;
    const off = Math.min(
      Math.abs(count - head.length),
      Math.abs(letters.length - count - tail.length),
    );
    if (same + on > most || (same + on === most && off < least))
      [best, most, least] = [copy, same + on, off];
  }
  return best;
}
