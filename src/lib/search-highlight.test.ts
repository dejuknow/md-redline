// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { clearSearchMatches, highlightSearchMatches } from './search-highlight';

/** The container drawn as one line: `[a match]`, `[*the active one]`. */
function drawn(html: string, query: string, active = 0): string {
  const div = document.createElement('div');
  div.innerHTML = html;
  highlightSearchMatches(div, query, active, false);
  const out = div.cloneNode(true) as HTMLElement;
  for (const mark of out.querySelectorAll('mark')) {
    const on = mark.classList.contains('search-highlight-active');
    mark.replaceWith(`[${on ? '*' : ''}${mark.innerHTML}]`);
  }
  clearSearchMatches(div);
  expect(div.innerHTML).toBe(html);
  return out.innerHTML;
}

describe('highlightSearchMatches', () => {
  it('marks every match in one text, whatever its case', () => {
    expect(drawn('<p>ab Ab cab</p>', 'ab')).toBe('<p>[*ab] [Ab] c[ab]</p>');
    expect(drawn('<p>aaaa</p>', 'a', 2)).toBe('<p>[a][a][*a][a]</p>');
    expect(drawn('<p>ab</p>', 'x')).toBe('<p>ab</p>');
  });

  it('marks each part of a match that runs over several texts', () => {
    expect(drawn('<p>one t<b>wo</b> two</p>', 'one two')).toBe('<p>[*one t]<b>[*wo]</b> two</p>');
    expect(drawn('<p>a<i>b</i><b>c</b>d abcd</p>', 'abcd', 1)).toBe(
      '<p>[a]<i>[b]</i><b>[c]</b>[d] [*abcd]</p>',
    );
  });

  it('makes no mark of an empty text in the middle of a match', () => {
    const p = document.createElement('p');
    // As a mark that was taken away leaves them.
    p.append('see the ', '', 'plan', '', ' here');
    expect(highlightSearchMatches(p, 'the plan here', 0, false)).toBe(1);
    expect([...p.querySelectorAll('mark')].map((m) => m.textContent)).toEqual([
      'the ',
      'plan',
      ' here',
    ]);
    expect(p.textContent).toBe('see the plan here');
  });
});
