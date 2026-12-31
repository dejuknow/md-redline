import { addRanges, canPaintCode, clearCode, noRanges, paintCode } from './code-paint';
import { codeLanguage, isTooLong, tokensOf, type CodeToken } from './code-tokens';

export const CODE_BLOCKS = 'pre > code[class*="language-"]';

/** How much is coloured above what is on the screen, and below it, in screens. */
const NEAR = 1;

type Ranges = ReturnType<typeof noRanges>;

/** Ten lines, or what is left. */
const PIECE = /(?:[^\n]*\n){10}|[^]+$/g;

/** The language to colour a block by, if there is one. */
const languageOf = (code: Element) =>
  codeLanguage(/(?:^|\s)language-(\S+)/.exec(code.className)?.[1] ?? '');

export function textNodes(within: Node): Text[] {
  const nodes = document.createTreeWalker(within, NodeFilter.SHOW_TEXT);
  const all: Text[] = [];
  while (nodes.nextNode()) all.push(nodes.currentNode as Text);
  return all;
}

/**
 * Cuts the text of long blocks that will be coloured into pieces, at line ends,
 * which draws the same. WebKit holds every line it draws against every coloured
 * word in the same text: a block of 3,000 lines in one took it a tenth of a second
 * to scroll. What joins them again is to call this again.
 */
export function cutLongCode(container: HTMLElement): void {
  for (const code of container.querySelectorAll(CODE_BLOCKS)) {
    if (!languageOf(code) || isTooLong(code.textContent!)) continue;
    for (const text of textNodes(code)) {
      const pieces = text.data.match(PIECE) ?? [];
      if (pieces.length > 1) text.replaceWith(...pieces);
    }
  }
}

/**
 * Colours the code blocks rendered in `container`, and keeps them coloured as it
 * is built again, as marks for comments and the search split its text, and as
 * it is scrolled. Returns what ends it.
 */
export function colorCodeBlocks(container: HTMLElement): () => void {
  if (!canPaintCode()) return () => {};
  const scroller = container.closest<HTMLElement>('.overflow-y-auto');
  let ended = false;
  let paintedAt = 0;
  let frame = 0;

  const paint = () => {
    if (ended) return;
    const ranges = noRanges();
    const blocks = container.querySelectorAll<HTMLElement>(CODE_BLOCKS);
    if (blocks.length > 0) {
      const { top, bottom } = scroller?.getBoundingClientRect() ?? { top: 0, bottom: innerHeight };
      const room = NEAR * (bottom - top);
      paintedAt = scroller?.scrollTop ?? 0;
      for (const code of blocks) {
        const box = code.parentElement!.getBoundingClientRect();
        const from = (top - room - box.top) / box.height;
        const to = (bottom + room - box.top) / box.height;
        // In a section that is closed it has no height.
        if (box.height > 0 && from < 1 && to > 0) addBlock(ranges, code, paint, from, to);
      }
    }
    paintCode(container, ranges);
  };

  // Runs before the change is drawn, so code never shows plain for a moment.
  const changes = new MutationObserver(paint);
  changes.observe(container, { childList: true, characterData: true, subtree: true });
  // Blocks move as images load and sections open, and a taller window shows more.
  const later = () => {
    frame ||= requestAnimationFrame(() => {
      frame = 0;
      paint();
    });
  };
  const sizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(later);
  sizes?.observe(container);
  if (scroller) sizes?.observe(scroller);
  const onScroll = () => {
    if (Math.abs(scroller!.scrollTop - paintedAt) > (NEAR * scroller!.clientHeight) / 2) later();
  };
  scroller?.addEventListener('scroll', onScroll, { passive: true });
  paint();

  return () => {
    ended = true;
    changes.disconnect();
    sizes?.disconnect();
    cancelAnimationFrame(frame);
    scroller?.removeEventListener('scroll', onScroll);
    clearCode(container);
  };
}

/**
 * Adds the coloured words of one block, `again` called if its grammar has yet to
 * load. Of one longer than the screen only the lines near it: `from` and `to` are
 * shares of its height, and its lines are all as high.
 */
export function addBlock(
  into: Ranges,
  code: HTMLElement,
  again: () => void,
  from = 0,
  to = 1,
): void {
  const language = languageOf(code);
  if (!language) return;
  const text = code.textContent ?? '';
  let tokens: readonly CodeToken[] | null = tokensOf(text, language, again);
  if (!tokens) return;
  if (from > 0 || to < 1) {
    const starts = [0];
    for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
    const start = starts[Math.max(0, Math.floor(from * starts.length) - 2)];
    const end = starts[Math.ceil(to * starts.length) + 2] ?? text.length;
    tokens = tokens.filter((token) => token.to > start && token.from < end);
  }
  let at = 0;
  for (const node of textNodes(code)) {
    addRanges(into, node, at, tokens);
    at += node.data.length;
  }
}
