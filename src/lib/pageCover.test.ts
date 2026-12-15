// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { documentTop, pageCoverFor, scrollTopFor, setPageCover } from './pageCover';

function scroller(scrollTop: number): HTMLElement {
  const el = document.createElement('div');
  Object.defineProperty(el, 'scrollTop', { value: scrollTop, configurable: true });
  return el;
}

describe('pageCover', () => {
  let covered: HTMLElement | null = null;
  afterEach(() => {
    if (covered) setPageCover(covered, 0);
    covered = null;
  });

  it('applies to its scroller and what is inside it only', () => {
    covered = scroller(0);
    const inside = document.createElement('p');
    covered.appendChild(inside);
    setPageCover(covered, 60);
    expect(pageCoverFor(covered)).toBe(60);
    expect(pageCoverFor(inside)).toBe(60);
    expect(pageCoverFor(scroller(0))).toBe(0);
  });

  it('stores places without the room and lands them with the room there now', () => {
    covered = scroller(260);
    setPageCover(covered, 60);
    expect(documentTop(covered)).toBe(200);
    expect(scrollTopFor(covered, 200)).toBe(260);
    // Saved with no bar, landed under one: the same text at the same height.
    expect(scrollTopFor(covered, 10)).toBe(70);
    // Partway into the room comes back to the same spot.
    expect(documentTop(covered, 25)).toBe(-35);
    expect(scrollTopFor(covered, -35)).toBe(25);
  });

  it('keeps the very top the very top, bar or not', () => {
    covered = scroller(0);
    setPageCover(covered, 60);
    expect(documentTop(covered)).toBe(0);
    expect(scrollTopFor(covered, 0)).toBe(0);
    setPageCover(covered, 0);
    expect(scrollTopFor(covered, -35)).toBe(0);
  });
});
