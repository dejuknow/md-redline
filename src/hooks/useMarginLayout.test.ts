// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook } from '@testing-library/react';

/** Test-only key for the painted selection in `measured.tops`; the real measure keeps it apart. */
const SEL = vi.hoisted(() => '<selection>');
/** Painted tops by id, and lefts where a test sets one (0 otherwise). */
const measured = vi.hoisted(() => ({
  tops: new Map<string, number>(),
  lefts: new Map<string, number>(),
}));
vi.mock('../lib/anchor-measure', () => {
  const at = (id: string) => {
    const top = measured.tops.get(id);
    return top === undefined ? undefined : { top, left: measured.lefts.get(id) ?? 0 };
  };
  return {
    measureAnchorPositionsWithin: () => {
      const positions = new Map<string, { top: number; left: number }>();
      for (const id of measured.tops.keys()) if (id !== SEL) positions.set(id, at(id)!);
      return positions;
    },
    measureComposerAnchorWithin: () => at(SEL),
  };
});

import { useMarginLayout, type ComposerSlotRequest } from './useMarginLayout';

class StubRO {
  private cb: (entries: unknown[]) => void;
  constructor(cb: (entries: unknown[]) => void) {
    this.cb = cb;
  }
  observe(target: unknown) {
    this.cb([{ target, contentRect: { width: 600, height: 800 } }]);
  }
  unobserve() {}
  disconnect() {}
}

const comments = [{ id: 'c1' }];

function setup(
  initial: { composer: ComposerSlotRequest | null; paintTick: number },
  list: ReadonlyArray<{ id: string }> = comments,
) {
  const page = document.createElement('div');
  page.appendChild(document.createElement('div'));
  const pageRef = { current: page };
  const scrollRef = { current: null };
  return renderHook(
    (p: { composer: ComposerSlotRequest | null; paintTick: number }) =>
      useMarginLayout(scrollRef, pageRef, list, null, true, p.paintTick, p.composer),
    { initialProps: initial },
  );
}

const req = (sessionKey: number, fallbackAnchorTop: number | null = null): ComposerSlotRequest => ({
  sessionKey,
  height: 100,
  fallbackAnchorTop,
});

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', StubRO);
  measured.tops = new Map();
  measured.lefts = new Map();
});
afterEach(() => vi.unstubAllGlobals());

describe('useMarginLayout composer slot', () => {
  it('adds a pinned slot at the measured anchor', () => {
    // The selection starts left of the comment on their shared line.
    measured.tops = new Map([
      ['c1', 300],
      [SEL, 300],
    ]);
    measured.lefts = new Map([
      ['c1', 200],
      [SEL, 40],
    ]);
    const { result, rerender } = setup({ composer: req(1), paintTick: 0 });
    rerender({ composer: req(1), paintTick: 1 });
    expect(result.current.composerTop).toBe(300);
    expect(result.current.composerAnchorMeasured).toBe(true);
    expect(result.current.tops.get('c1')).toBeGreaterThanOrEqual(400);
    expect(result.current.anchorTops.has(SEL)).toBe(false);
  });

  it('keeps a comment that starts earlier on the line above the slot', () => {
    measured.tops = new Map([
      ['c1', 300],
      [SEL, 300],
    ]);
    measured.lefts = new Map([
      ['c1', 40],
      [SEL, 200],
    ]);
    const { result, rerender } = setup({ composer: req(1), paintTick: 0 });
    rerender({ composer: req(1), paintTick: 1 });
    expect(result.current.composerTop).toBe(300);
    // Estimated 120px card plus the gap, ending just above the slot.
    expect(result.current.tops.get('c1')).toBe(300 - 8 - 120);
    // anchorTops stays tops only.
    expect(result.current.anchorTops).toEqual(new Map([['c1', 300]]));
  });

  it('orders cards on one line by left without a box', () => {
    const list = [{ id: 'late' }, { id: 'early' }];
    measured.tops = new Map([
      ['late', 300],
      ['early', 300],
    ]);
    measured.lefts = new Map([
      ['late', 400],
      ['early', 60],
    ]);
    const { result, rerender } = setup({ composer: null, paintTick: 0 }, list);
    rerender({ composer: null, paintTick: 1 });
    expect(result.current.tops.get('early')).toBe(300);
    expect(result.current.tops.get('late')).toBe(300 + 120 + 8);
  });

  it('uses the fallback anchor when the opening has no mark to measure', () => {
    const { result } = setup({ composer: req(1, 220), paintTick: 0 });
    expect(result.current.composerTop).toBe(220);
    expect(result.current.composerAnchorMeasured).toBe(false);
  });

  it('reads the anchor as unknown, not missing, until the first measurement', () => {
    // Every render's value, so the ones before the passive measurement count.
    const seen: Array<boolean | null> = [];
    const page = document.createElement('div');
    page.appendChild(document.createElement('div'));
    const pageRef = { current: page };
    const useRecorded = (composer: ComposerSlotRequest | null, paintTick: number) => {
      const out = useMarginLayout(
        { current: null },
        pageRef,
        comments,
        null,
        true,
        paintTick,
        composer,
      );
      seen.push(out.composerAnchorMeasured);
      return out;
    };

    // No box: unknown.
    measured.tops = new Map([[SEL, 240]]);
    const present = renderHook(
      (p: { composer: ComposerSlotRequest | null }) => useRecorded(p.composer, 0),
      {
        initialProps: { composer: null as ComposerSlotRequest | null },
      },
    );
    expect(new Set(seen)).toEqual(new Set([null]));
    // A box opens on a painted mark: unknown until measured, then true, never false.
    seen.length = 0;
    present.rerender({ composer: req(1, 50) });
    expect(seen[0]).toBeNull();
    expect(seen).not.toContain(false);
    expect(present.result.current.composerAnchorMeasured).toBe(true);
    present.unmount();

    // A box opens with no mark: unknown, then false once measured.
    measured.tops = new Map();
    seen.length = 0;
    const missing = renderHook(() => useRecorded(req(2, 50), 0));
    expect(seen[0]).toBeNull();
    expect(seen).not.toContain(true);
    expect(missing.result.current.composerAnchorMeasured).toBe(false);
  });

  it('keeps the last anchor when the selection marks go away', () => {
    measured.tops = new Map([[SEL, 300]]);
    const { result, rerender } = setup({ composer: req(1, 50), paintTick: 0 });
    rerender({ composer: req(1, 50), paintTick: 1 });
    expect(result.current.composerTop).toBe(300);
    expect(result.current.composerAnchorMeasured).toBe(true);
    measured.tops = new Map();
    rerender({ composer: req(1, 50), paintTick: 2 });
    expect(result.current.composerTop).toBe(300);
    expect(result.current.composerAnchorMeasured).toBe(false);
  });

  it('measures the anchor already painted when the box opens', () => {
    measured.tops = new Map([[SEL, 240]]);
    const { result } = setup({ composer: req(1, 50), paintTick: 4 });
    expect(result.current.composerAnchorMeasured).toBe(true);
    expect(result.current.composerTop).toBe(240);
  });

  it('forgets the anchor when a new box opens', () => {
    measured.tops = new Map([
      ['c1', 1000],
      [SEL, 300],
    ]);
    const { result, rerender } = setup({ composer: req(1), paintTick: 0 });
    expect(result.current.composerTop).toBe(300);
    // Close: the repaint advances the tick and the mark is gone.
    measured.tops = new Map([['c1', 1000]]);
    rerender({ composer: null, paintTick: 1 });
    expect(result.current.composerTop).toBeNull();
    rerender({ composer: req(2, 80), paintTick: 1 });
    expect(result.current.composerTop).toBe(80);
    expect(result.current.composerAnchorMeasured).toBe(false);
    measured.tops = new Map([
      ['c1', 1000],
      [SEL, 500],
    ]);
    rerender({ composer: req(2, 80), paintTick: 2 });
    expect(result.current.composerTop).toBe(500);
  });

  it('skips the slot when there is no anchor at all', () => {
    measured.tops = new Map([['c1', 300]]);
    const { result } = setup({ composer: req(1, null), paintTick: 0 });
    expect(result.current.composerTop).toBeNull();
    expect(result.current.tops.get('c1')).toBe(300);
  });

  it('null composer leaves tops unchanged', () => {
    measured.tops = new Map([
      ['c1', 300],
      [SEL, 300],
    ]);
    const { result, rerender } = setup({ composer: null, paintTick: 0 });
    rerender({ composer: null, paintTick: 1 });
    expect(result.current.tops.get('c1')).toBe(300);
    expect(result.current.composerTop).toBeNull();
    expect(result.current.composerAnchorMeasured).toBeNull();
  });

  describe('a comment whose id is "composer"', () => {
    const named = [{ id: 'composer' }, { id: 'slot:composer' }, { id: 'c:x' }];

    it('is placed at its own anchor without a box', () => {
      measured.tops = new Map([
        ['composer', 100],
        ['slot:composer', 400],
        ['c:x', 700],
      ]);
      const { result, rerender } = setup({ composer: null, paintTick: 0 }, named);
      rerender({ composer: null, paintTick: 1 });
      expect(result.current.anchorTops.get('composer')).toBe(100);
      expect(result.current.tops.get('composer')).toBe(100);
      expect(result.current.tops.get('slot:composer')).toBe(400);
      expect(result.current.tops.get('c:x')).toBe(700);
      expect(result.current.orphanIds).toEqual([]);
    });

    it('stays anchored beside an open box and never moves it', () => {
      measured.tops = new Map([
        ['composer', 100],
        ['slot:composer', 400],
        ['c:x', 700],
        [SEL, 1200],
      ]);
      const { result, rerender } = setup({ composer: req(1, 50), paintTick: 0 }, named);
      rerender({ composer: req(1, 50), paintTick: 1 });
      expect(result.current.anchorTops.get('composer')).toBe(100);
      expect(result.current.tops.get('composer')).toBe(100);
      expect(result.current.tops.get('slot:composer')).toBe(400);
      expect(result.current.tops.get('c:x')).toBe(700);
      expect(result.current.orphanIds).toEqual([]);
      // The box follows the selection, not the comment's mark.
      expect(result.current.composerTop).toBe(1200);
      expect(result.current.composerAnchorTop).toBe(1200);
      expect(result.current.composerAnchorMeasured).toBe(true);
      // No selection painted: the comment's mark does not stand in for it.
      measured.tops = new Map([
        ['composer', 100],
        ['slot:composer', 400],
        ['c:x', 700],
      ]);
      const fresh = setup({ composer: req(2, 1500), paintTick: 0 }, named);
      expect(fresh.result.current.composerAnchorMeasured).toBe(false);
      expect(fresh.result.current.composerTop).toBe(1500);
      expect(fresh.result.current.tops.get('composer')).toBe(100);
    });
  });
});

describe('useMarginLayout measureAnchors', () => {
  it('uses measureAnchors when given instead of the DOM', () => {
    const page = document.createElement('div');
    document.body.appendChild(page);
    const pageRef = { current: page };
    const measure = () =>
      new Map([
        ['x', 120],
        ['y', 400],
      ]);
    const { result } = renderHook(() =>
      useMarginLayout(
        { current: null },
        pageRef,
        [{ id: 'x' }, { id: 'y' }],
        null,
        true,
        0,
        null,
        measure,
      ),
    );
    expect(result.current.anchorTops.get('x')).toBe(120);
    expect(result.current.anchorTops.get('y')).toBe(400);
    expect(result.current.orphanIds).toEqual([]);
  });
});
