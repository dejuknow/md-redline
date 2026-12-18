import { describe, expect, it } from 'vitest';
import {
  applyRenderedAnchor,
  pageTopOf,
  restoreScrollTop,
  type ScrollAnchor,
} from './scroll-anchor';

/**
 * A scroll container as WKWebView runs it at a page zoom, measured in the
 * desktop app's webview at 125% (#460): the offset moves on a grid of whole
 * zoomed pixels, so a trackpad can leave it at 59.2 CSS px. `scrollTop`
 * reads that rounded up and takes only whole CSS pixels, snapped down to the
 * grid (57 lands on 56.8); `scrollTo` takes fractions, snapped down too.
 */
function webkitScroller(zoom = 1.25) {
  let offset = 0;
  const snap = (v: number) => Math.floor(v * zoom) / zoom;
  const CONTAINER_TOP = 100;
  const PAGE_IN_CONTENT = 12;
  const page = {
    getBoundingClientRect: () => ({ top: CONTAINER_TOP + PAGE_IN_CONTENT - offset, height: 4000 }),
  };
  const el = {
    style: { scrollBehavior: '' },
    get scrollTop() {
      return Math.ceil(offset - 1e-9);
    },
    set scrollTop(v: number) {
      offset = snap(Math.trunc(v));
    },
    scrollTo(_x: number, y: number) {
      offset = snap(y);
    },
    getBoundingClientRect: () => ({ top: CONTAINER_TOP }),
    querySelector: (sel: string) => (sel === '[data-doc-page]' ? page : null),
  };
  return {
    el: el as unknown as HTMLElement,
    /** Where a trackpad leaves it: any point on the grid. */
    wheelTo: (v: number) => {
      offset = snap(v);
    },
    offset: () => offset,
  };
}

function captured(el: HTMLElement): ScrollAnchor {
  return {
    cleanPos: 0,
    offset: 0,
    scrollTop: el.scrollTop,
    contentHeight: 4000,
    pageHeight: 4000,
    pageTop: pageTopOf(el) ?? undefined,
  };
}

describe('restoreScrollTop', () => {
  it('puts a page left between whole pixels back exactly where it was', () => {
    const s = webkitScroller();
    s.wheelTo(59.2);
    const anchor = captured(s.el);
    expect(anchor.scrollTop).toBe(60);
    // What the switch used to do: the rounded offset written back moves the
    // page 0.8px (two device pixels on a retina screen).
    s.el.scrollTop = anchor.scrollTop;
    expect(pageTopOf(s.el)).not.toBeCloseTo(anchor.pageTop!, 3);
    s.el.scrollTop = 900;
    restoreScrollTop(s.el, anchor);
    expect(s.offset()).toBeCloseTo(59.2, 6);
    expect(pageTopOf(s.el)).toBeCloseTo(anchor.pageTop!, 6);
  });

  // At 125% on a 1x screen the grid is a zoomed pixel (0.8 CSS px); on a
  // retina screen it can be a device pixel (0.4 CSS px).
  for (const grid of [1.25, 2.5]) {
    it(`lands on every offset a trackpad can reach (grid 1/${grid} CSS px)`, () => {
      const s = webkitScroller(grid);
      for (let step = 0; step <= 4000; step += 1) {
        const at = step / grid;
        s.wheelTo(at);
        const anchor = captured(s.el);
        s.el.scrollTop = 0;
        restoreScrollTop(s.el, anchor);
        expect(s.offset(), `offset ${at}`).toBeCloseTo(at, 6);
      }
    });
  }

  it('writes scrollTop when the anchor has no page top', () => {
    const s = webkitScroller();
    s.wheelTo(59.2);
    const anchor = { ...captured(s.el), pageTop: undefined };
    s.el.scrollTop = 900;
    restoreScrollTop(s.el, anchor);
    expect(s.el.scrollTop).toBe(60);
  });

  it('keeps scrollTop when the page top disagrees by more than rounding', () => {
    const s = webkitScroller();
    s.wheelTo(400);
    const anchor = { ...captured(s.el), pageTop: pageTopOf(s.el)! - 50 };
    s.el.scrollTop = 0;
    restoreScrollTop(s.el, anchor);
    expect(s.offset()).toBe(400);
  });
});

describe('applyRenderedAnchor', () => {
  it('restores the exact offset when the page is the same height', () => {
    const s = webkitScroller();
    s.wheelTo(139.2);
    const anchor = captured(s.el);
    s.el.scrollTop = 0;
    applyRenderedAnchor(s.el, {} as HTMLElement, anchor);
    expect(s.offset()).toBeCloseTo(139.2, 6);
  });
});
