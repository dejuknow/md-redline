import { findAnchorCopies, type CodeBlockRange, type StrippedText } from './comment-parser';
import { myersLineDiff } from './diff';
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

/** More letters than this that only one side has, and the two are not compared. */
const MOST_EDITS = 300;
/** Only what the page and the markdown agree on: the page's text runs on where the
 *  markdown has line breaks and pipes. */
const lettersOf = (s: string) => s.replace(/[^\p{L}\p{N}]+/gu, '');

/**
 * Where the letter at `at` of `source` is in `page`, or null when they are too
 * unlike to tell. The same text but for what only one of them has: a hidden HTML
 * comment, a footnote's number.
 */
function letterOnPage(source: string, at: number, page: string): number | null {
  const limit = Math.min(source.length, page.length);
  let head = 0;
  while (head < limit && source[head] === page[head]) head++;
  if (at < head) return at;
  let tail = 0;
  while (tail < limit - head && source.at(-1 - tail) === page.at(-1 - tail)) tail++;
  if (at >= source.length - tail) return at + page.length - source.length;
  const diff = myersLineDiff(
    source.slice(head, source.length - tail).split(''),
    page.slice(head, page.length - tail).split(''),
    MOST_EDITS,
  );
  if (!diff) return null;
  let passed = head;
  for (const { type, oldLineNo, newLineNo } of diff) {
    if (type !== 'removed') passed = head + newLineNo!;
    if (oldLineNo === at - head + 1) return type === 'same' ? passed - 1 : passed;
  }
  return passed;
}

/**
 * Which of `copies` in the block is the one at the place: the one as far into the
 * page's text as the place is into the markdown's. Neither a count of the copies
 * nor an offset says that, since either side can have words the other has not.
 */
export function copyAtPlace(
  fullText: string,
  copies: readonly CodeBlockRange[],
  { block: { page }, before, after }: PagePlace,
): CodeBlockRange {
  if (copies.length === 1) return copies[0];
  const letters = lettersOf(fullText.slice(page.start, page.end));
  const head = lettersOf(before);
  const source = head + lettersOf(after);
  const at = letterOnPage(source, head.length, letters);
  let best = copies[0];
  let least = Infinity;
  // Letters of the block before the copy, counted on from the copy before it.
  let count = 0;
  let pos = page.start;
  for (const copy of copies) {
    count += lettersOf(fullText.slice(pos, copy.start)).length;
    pos = copy.start;
    const off =
      at !== null
        ? Math.abs(count - at)
        : Math.min(
            Math.abs(count - head.length),
            Math.abs(letters.length - count - (source.length - head.length)),
          );
    if (off < least) [best, least] = [copy, off];
  }
  return best;
}
