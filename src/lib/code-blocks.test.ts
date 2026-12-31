// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { cutLongCode } from './code-blocks';
import { clearSearchMatches, highlightSearchMatches } from './search-highlight';

function page(...blocks: string[]): HTMLElement {
  const div = document.createElement('div');
  for (const text of blocks) {
    const code = document.createElement('code');
    code.append(text);
    const pre = document.createElement('pre');
    pre.append(code);
    div.append(pre);
  }
  return div;
}
const pieces = (page: HTMLElement) =>
  [...page.querySelectorAll('code')].map((code) =>
    [...code.childNodes].map((n) => n.textContent!.split('\n').length - 1),
  );
const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i}\n`).join('');

describe('cutLongCode', () => {
  it('cuts a long block at line ends and keeps its text', () => {
    const div = page(lines(3), lines(10), lines(25), lines(20) + 'no line end');
    const before = div.textContent;
    cutLongCode(div);
    expect(pieces(div)).toEqual([[3], [10], [10, 10, 5], [10, 10, 0]]);
    expect(div.textContent).toBe(before);
  });

  it('cuts text the page was built with in more than one node', () => {
    const div = page('');
    // As browsers do with a text of more than 65,536 characters.
    div.querySelector('code')!.replaceChildren('a\n'.repeat(12) + 'b', 'c\n' + 'd\n'.repeat(12));
    cutLongCode(div);
    expect(pieces(div)).toEqual([[10, 10, 5]]);
  });

  it('leaves an empty block and one with elements in it alone', () => {
    const div = page('', '');
    div.querySelectorAll('code')[1].innerHTML = '<b>x</b>\n'.repeat(12);
    const before = div.innerHTML;
    cutLongCode(div);
    expect(div.innerHTML).toBe(before);
  });

  // Joined, they were slow to scroll again in WebKit for as long as the page stood.
  it('has the same pieces once a search has been over them', () => {
    const div = page(lines(25));
    cutLongCode(div);
    const nodes = () => [...div.querySelector('code')!.childNodes].map((n) => n.textContent);
    const before = nodes();
    // The first and last words of a piece, two in a line, and one in each.
    for (const query of ['line 0', 'line 9\n', 'l', 'ine 1', 'e']) {
      expect(highlightSearchMatches(div, query, 0, false)).toBeGreaterThan(0);
      clearSearchMatches(div);
      expect(nodes()).toEqual(before);
    }
  });
});
