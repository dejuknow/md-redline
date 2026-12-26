import { smoothScrollIntoView } from './smooth-scroll';
import { collectVisibleTextNodes } from './visible-text';

/** Scrolls a search match to the middle of the document's scroller, saying
 *  where it is headed (lib/smooth-scroll.ts). The scroller is found from the
 *  view's own container: the document itself can hold a scrolling block. */
export function scrollMarkToCenter(container: HTMLElement, mark: Element): void {
  const scroller = container.closest<HTMLElement>('.overflow-y-auto');
  if (scroller) smoothScrollIntoView(scroller, mark, 'center');
  else mark.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

/** On every mark painted here, as a document can hold one of the same class. */
export const SEARCH_MARK = 'data-search-mark';

/** Where `query` is in `text`, whatever its case. A regex on the text itself:
 *  a lowercased copy can be longer (`İ` is two characters there). */
export function textMatches(text: string, query: string): { start: number; end: number }[] {
  if (!query) return [];
  const re = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
  return [...text.matchAll(re)].map((m) => ({ start: m.index, end: m.index + m[0].length }));
}

/** Find all case-insensitive occurrences of `query` in the container's text and wrap them
 *  in <mark class="search-highlight"> elements. The match at `activeIndex` gets an additional
 *  `search-highlight-active` class and, unless `scrollToActive` is false (a repaint that is
 *  not the reader moving through the matches), is scrolled into view. */
export function highlightSearchMatches(
  container: HTMLElement,
  query: string,
  activeIndex: number,
  scrollToActive = true,
): number {
  const textNodes = collectVisibleTextNodes(container);
  if (textNodes.length === 0) return 0;

  const nodeInfo: { node: Text; globalStart: number; length: number }[] = [];
  let pos = 0;
  for (const n of textNodes) {
    const len = n.textContent?.length || 0;
    nodeInfo.push({ node: n, globalStart: pos, length: len });
    pos += len;
  }
  const fullText = textNodes.map((n) => n.textContent || '').join('');
  const matches = textMatches(fullText, query);
  if (matches.length === 0) return 0;

  // Process matches in reverse to preserve earlier text node positions
  for (let i = matches.length - 1; i >= 0; i--) {
    const match = matches[i];
    const isActive = i === activeIndex;

    // Collect text node portions spanning this match
    const wraps: { node: Text; start: number; end: number }[] = [];
    for (const info of nodeInfo) {
      const nodeEnd = info.globalStart + info.length;
      if (nodeEnd <= match.start || info.globalStart >= match.end) continue;
      const localStart = Math.max(0, match.start - info.globalStart);
      const localEnd = Math.min(info.length, match.end - info.globalStart);
      if (localStart < localEnd) wraps.push({ node: info.node, start: localStart, end: localEnd });
    }

    // Wrap each portion in reverse order within this match
    for (let w = wraps.length - 1; w >= 0; w--) {
      const { node: wn, start, end } = wraps[w];
      const range = document.createRange();
      range.setStart(wn, start);
      range.setEnd(wn, end);
      const mark = document.createElement('mark');
      mark.className = isActive ? 'search-highlight search-highlight-active' : 'search-highlight';
      mark.setAttribute(SEARCH_MARK, '');
      if (isActive) mark.dataset.searchActive = 'true';
      try {
        range.surroundContents(mark);
      } catch {
        try {
          const fragment = range.extractContents();
          mark.appendChild(fragment);
          range.insertNode(mark);
        } catch {
          /* skip */
        }
      }
    }
  }

  // Scroll active match into view
  const activeMark = scrollToActive ? container.querySelector('mark[data-search-active]') : null;
  if (activeMark) scrollMarkToCenter(container, activeMark);

  return matches.length;
}
