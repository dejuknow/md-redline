// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { cutLongCode } from './code-blocks';
import { clearSearchMatches, highlightSearchMatches } from './search-highlight';

function page(...blocks: string[]): HTMLElement {
  const div = document.createElement('div');
  for (const text of blocks) {
    const code = document.createElement('code');
    code.className = 'language-js';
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

  it('cuts each text of a block that has more than one', () => {
    const div = page('', '');
    const [long, marked] = div.querySelectorAll('code');
    // As browsers do with a text of more than 65,536 characters.
    long.replaceChildren('a\n'.repeat(12) + 'b', 'c\n' + 'd\n'.repeat(12));
    marked.innerHTML = `${lines(12)}<mark>${lines(11)}</mark>${lines(2)}`;
    const before = div.textContent;
    cutLongCode(div);
    expect(pieces(div)).toEqual([
      [10, 2, 10, 3],
      [10, 2, 11, 2],
    ]);
    expect(marked.querySelector('mark')!.childNodes).toHaveLength(2);
    expect(div.textContent).toBe(before);
  });

  // Two million lines of a log, cut, were more pieces than a call can take.
  it('leaves a block alone that is not to be coloured', () => {
    const div = page(lines(25), lines(25), lines(25), 'x\n'.repeat(60_000));
    const [text, unknown, plain] = div.querySelectorAll('code');
    text.className = 'language-text';
    unknown.className = 'language-nothing';
    plain.className = '';
    cutLongCode(div);
    expect(pieces(div)).toEqual([[25], [25], [25], [60_000]]);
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
