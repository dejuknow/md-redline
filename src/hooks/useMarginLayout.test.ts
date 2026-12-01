// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook } from '@testing-library/react';

/** Test-only key for the painted selection in `measured.tops`; the real measure keeps it apart. */
const SEL = vi.hoisted(() => '<selection>');
const measured = vi.hoisted(() => ({ tops: new Map<string, number>() }));
vi.mock('../lib/anchor-measure', () => ({
  measureAnchorTopsWithin: () => {
    const tops = new Map(measured.tops);
    tops.delete(SEL);
    return tops;
  },
  measureComposerAnchorTopWithin: () => measured.tops.get(SEL),
}));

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
});
afterEach(() => vi.unstubAllGlobals());

describe('useMarginLayout composer slot', () => {
  it('adds a pinned slot at the measured anchor', () => {
    measured.tops = new Map([
      ['c1', 300],
      [SEL, 300],
    ]);
    const { result, rerender } = setup({ composer: req(1), paintTick: 0 });
    rerender({ composer: req(1), paintTick: 1 });
    expect(result.current.composerTop).toBe(300);
    expect(result.current.composerAnchorMeasured).toBe(true);
    expect(result.current.tops.get('c1')).toBeGreaterThanOrEqual(400);
    expect(result.current.anchorTops.has(SEL)).toBe(false);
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
