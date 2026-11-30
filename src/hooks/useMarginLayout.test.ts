// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { COMPOSER_SLOT_ID } from '../lib/margin-layout';

const measured = vi.hoisted(() => ({ tops: new Map<string, number>() }));
vi.mock('../lib/anchor-measure', () => ({
  measureAnchorTopsWithin: () => new Map(measured.tops),
}));

import { useMarginLayout, type ComposerSlotRequest } from './useMarginLayout';

class StubRO {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const comments = [{ id: 'c1' }];

function setup(initial: { composer: ComposerSlotRequest | null; paintTick: number }) {
  const page = document.createElement('div');
  page.appendChild(document.createElement('div'));
  const pageRef = { current: page };
  const scrollRef = { current: null };
  return renderHook(
    (p: { composer: ComposerSlotRequest | null; paintTick: number }) =>
      useMarginLayout(scrollRef, pageRef, comments, null, true, p.paintTick, p.composer),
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
      [COMPOSER_SLOT_ID, 300],
    ]);
    const { result, rerender } = setup({ composer: req(1), paintTick: 0 });
    rerender({ composer: req(1), paintTick: 1 });
    expect(result.current.composerTop).toBe(300);
    expect(result.current.composerAnchorMeasured).toBe(true);
    expect(result.current.tops.get('c1')).toBeGreaterThanOrEqual(400);
    expect(result.current.anchorTops.has(COMPOSER_SLOT_ID)).toBe(false);
  });

  it('uses the fallback anchor before the selection is painted', () => {
    const { result } = setup({ composer: req(1, 220), paintTick: 0 });
    expect(result.current.composerTop).toBe(220);
    expect(result.current.composerAnchorMeasured).toBe(false);
  });

  it('keeps the last anchor when the selection marks go away', () => {
    measured.tops = new Map([[COMPOSER_SLOT_ID, 300]]);
    const { result, rerender } = setup({ composer: req(1, 50), paintTick: 0 });
    rerender({ composer: req(1, 50), paintTick: 1 });
    expect(result.current.composerTop).toBe(300);
    measured.tops = new Map();
    rerender({ composer: req(1, 50), paintTick: 2 });
    expect(result.current.composerTop).toBe(300);
    expect(result.current.composerAnchorMeasured).toBe(true);
  });

  it('forgets the anchor when a new box opens', () => {
    measured.tops = new Map([
      ['c1', 1000],
      [COMPOSER_SLOT_ID, 300],
    ]);
    const { result, rerender } = setup({ composer: req(1), paintTick: 0 });
    rerender({ composer: req(1), paintTick: 1 });
    expect(result.current.composerTop).toBe(300);
    rerender({ composer: null, paintTick: 1 });
    expect(result.current.composerTop).toBeNull();
    // Reopen before any new paint tick: the old mark is still reported.
    rerender({ composer: req(2, 80), paintTick: 1 });
    expect(result.current.composerTop).toBe(80);
    expect(result.current.composerAnchorMeasured).toBe(false);
    act(() => {
      measured.tops = new Map([
        ['c1', 1000],
        [COMPOSER_SLOT_ID, 500],
      ]);
    });
    rerender({ composer: req(2, 80), paintTick: 2 });
    expect(result.current.composerTop).toBe(500);
  });

  it('null composer leaves tops unchanged', () => {
    measured.tops = new Map([
      ['c1', 300],
      [COMPOSER_SLOT_ID, 300],
    ]);
    const { result, rerender } = setup({ composer: null, paintTick: 0 });
    rerender({ composer: null, paintTick: 1 });
    expect(result.current.tops.get('c1')).toBe(300);
    expect(result.current.composerTop).toBeNull();
    expect(result.current.composerAnchorMeasured).toBe(false);
  });
});
