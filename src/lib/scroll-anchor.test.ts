import { describe, expect, it } from 'vitest';
import {
  applyRenderedAnchor,
  pageTopOf,
  restoreScrollTop,
  scrollToExact,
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

// A source line in the raw view or the source editor (#462): its top sits
// at a fraction of a pixel in the content, and the place the switch carries
// is how far it was below the container's top.
const LINE_IN_CONTENT = 517.35;
const lineTopIn = (s: ReturnType<typeof webkitScroller>) => LINE_IN_CONTENT - s.offset();

describe('scrollToExact', () => {
  it('puts a line back exactly where it was, where a scrollTop correction rounds', () => {
    const s = webkitScroller();
    s.wheelTo(59.2);
    const want = lineTopIn(s);
    // What RawView.showPlace used to do: correct by the line's distance
    // from its place, through scrollTop, which rounds.
    s.el.scrollTop = 900;
    s.el.scrollTop += lineTopIn(s) - want;
    expect(lineTopIn(s)).not.toBeCloseTo(want, 3);
    expect(scrollToExact(s.el, () => lineTopIn(s), want, 0)).toBe(true);
    expect(s.offset()).toBeCloseTo(59.2, 6);
    expect(lineTopIn(s)).toBeCloseTo(want, 6);
  });

  for (const grid of [1.25, 2.5]) {
    it(`lands on every offset a trackpad can reach (grid 1/${grid} CSS px)`, () => {
      const s = webkitScroller(grid);
      for (let step = 0; step <= 4000; step += 1) {
        const at = step / grid;
        s.wheelTo(at);
        const want = lineTopIn(s);
        const fallback = s.el.scrollTop;
        s.el.scrollTop = 900;
        scrollToExact(s.el, () => lineTopIn(s), want, fallback, 1);
        expect(s.offset(), `offset ${at}`).toBeCloseTo(at, 6);
      }
    });
  }

  // The editor lays a page out longer than the reading view when it draws
  // frontmatter as lines, so the place it has to reach is wherever that
  // puts it, not a step a trackpad left: between two steps, the nearer one.
  for (const grid of [1.25, 2.5]) {
    it(`lands on the nearer step when the place falls between two (grid 1/${grid} CSS px)`, () => {
      const s = webkitScroller(grid);
      for (let i = 0; i <= 400; i += 1) {
        const exact = 200 + i * 0.037;
        s.el.scrollTop = 900;
        scrollToExact(s.el, () => LINE_IN_CONTENT - s.offset(), LINE_IN_CONTENT - exact, 0);
        // Half a step, plus the hair scrollToExact aims past at a tie.
        expect(Math.abs(s.offset() - exact), `place ${exact}`).toBeLessThanOrEqual(
          0.5 / grid + 0.011,
        );
      }
    });
  }

  it('keeps the nearer landing on a container that snaps to the nearest pixel', () => {
    // Chromium at 1x: offsets are whole pixels, rounded to the nearest.
    let offset = 0;
    const el = {
      style: { scrollBehavior: '' },
      get scrollTop() {
        return offset;
      },
      set scrollTop(v: number) {
        offset = Math.round(v);
      },
      scrollTo(_x: number, y: number) {
        offset = Math.round(y);
      },
    } as unknown as HTMLElement;
    for (const exact of [57.25, 57.45, 57.55, 57.75]) {
      el.scrollTop = 900;
      scrollToExact(el, () => LINE_IN_CONTENT - offset, LINE_IN_CONTENT - exact, 0);
      expect(offset, `place ${exact}`).toBe(Math.round(exact));
    }
  });

  it('writes the fallback when there is nothing to measure', () => {
    const s = webkitScroller();
    expect(scrollToExact(s.el, () => null, 20, 300)).toBe(false);
    expect(s.offset()).toBe(300);
  });

  it('writes the fallback when the line sits a pixel or more from it', () => {
    const s = webkitScroller();
    s.wheelTo(59.2);
    const want = lineTopIn(s) + 1.2;
    expect(scrollToExact(s.el, () => lineTopIn(s), want, 60, 1)).toBe(false);
    expect(s.offset()).toBe(60);
  });

  it('scrolls instantly and leaves the container its own behavior', () => {
    const s = webkitScroller();
    s.el.style.scrollBehavior = 'smooth';
    const seen: string[] = [];
    scrollToExact(s.el, () => (seen.push(s.el.style.scrollBehavior), 40), 10, 30);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((b) => b === 'auto')).toBe(true);
    expect(s.el.style.scrollBehavior).toBe('smooth');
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

describe('applyRenderedAnchor, when the pages differ', () => {
  // The edit view drew frontmatter as lines, the reading view as a box, so
  // the page heights differ and the block the editor had at the top is put
  // back at its offset instead.
  function block(s: ReturnType<typeof webkitScroller>, inContent: number) {
    return {
      dataset: { srcStart: '10', srcEnd: '20' },
      getBoundingClientRect: () => ({ top: 100 + inContent - s.offset() }),
    };
  }
  it('puts the block at its offset to the nearer grid step, not a scrollTop write', () => {
    const s = webkitScroller();
    const b = block(s, 500.3);
    const prose = { querySelectorAll: () => [b] } as unknown as HTMLElement;
    const anchor = { ...captured(s.el), cleanPos: 12, offset: 37, pageHeight: 1 };
    s.el.scrollTop = 0;
    applyRenderedAnchor(s.el, prose, anchor);
    // 463.3 is between the steps 463.2 and 464; a scrollTop write would
    // land on 462.4, the page 0.9px off.
    expect(s.offset()).toBeCloseTo(463.2, 6);
    expect(b.getBoundingClientRect().top - 100).toBeCloseTo(37.1, 6);
  });
  it('makes the relative correction for a block with no layout', () => {
    // A block inside a closed element reads the same top at every offset,
    // so placing it from scroll 0 would put the page near the top.
    const s = webkitScroller();
    const hidden = {
      dataset: { srcStart: '10', srcEnd: '20' },
      getBoundingClientRect: () => ({ top: 0 }),
    };
    const prose = { querySelectorAll: () => [hidden] } as unknown as HTMLElement;
    s.wheelTo(600);
    applyRenderedAnchor(s.el, prose, {
      ...captured(s.el),
      cleanPos: 12,
      offset: 20,
      pageHeight: 1,
    });
    expect(s.offset()).toBe(480);
  });
});
