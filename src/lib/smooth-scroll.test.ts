// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { revealSideways } from './smooth-scroll';

/** A box from `left`, `width` wide on screen, over `content` of width. */
function place(el: Element, left: number, width: number, content = width) {
  Object.defineProperty(el, 'clientWidth', { configurable: true, value: width });
  Object.defineProperty(el, 'scrollWidth', { configurable: true, value: content });
  el.getBoundingClientRect = () => new DOMRect(left, 0, width, 20);
  (el as HTMLElement).scrollBy = vi.fn() as unknown as HTMLElement['scrollBy'];
}

describe('revealSideways', () => {
  afterEach(() => document.body.replaceChildren());

  /** The page's scroller, a box in it that scrolls sideways, and a word. */
  function wordIn(overflowX: string, wordLeft: number, wordWidth = 40) {
    document.body.innerHTML = `<main><div style="overflow-x: ${overflowX}"><p><b>word</b></p></div></main>`;
    const [page, box, p, word] = ['main', 'div', 'p', 'b'].map((s) => document.querySelector(s)!);
    place(page, 0, 500, 2000);
    place(box, 100, 300, 1000);
    place(p, 100, 300);
    place(word, wordLeft, wordWidth);
    return { page, box, word };
  }
  const moved = (el: Element) => vi.mocked((el as HTMLElement).scrollBy).mock.calls.map(([o]) => o);

  it('brings a word past the right edge to that edge, at once', () => {
    const { page, box, word } = wordIn('auto', 700);
    revealSideways(word, page);
    expect(moved(box)).toEqual([{ left: 340, behavior: 'instant' }]);
    // The document's own scroller is for the glide that follows.
    expect(moved(page)).toEqual([]);
  });

  it('brings a word past the left edge to that edge', () => {
    const { page, box, word } = wordIn('auto', 20);
    revealSideways(word, page);
    expect(moved(box)).toEqual([{ left: -80, behavior: 'instant' }]);
  });

  it('starts a word wider than the box at its beginning', () => {
    const { page, box, word } = wordIn('auto', 150, 600);
    revealSideways(word, page);
    expect(moved(box)).toEqual([{ left: 50, behavior: 'instant' }]);
  });

  it('leaves a word already in view, and a box that does not scroll', () => {
    const inView = wordIn('auto', 200);
    revealSideways(inView.word, inView.page);
    expect(moved(inView.box)).toEqual([]);
    const plain = wordIn('visible', 700);
    revealSideways(plain.word, plain.page);
    expect(moved(plain.box)).toEqual([]);
  });
});
