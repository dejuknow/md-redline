import { describe, expect, it } from 'vitest';
import { resolveCollisions, MAX_LIFT, COMPOSER_SLOT_ID, type MarginEntry } from './margin-layout';

function entry(
  id: string,
  anchorTop: number | null,
  height = 100,
  anchorLeft?: number,
): MarginEntry {
  return anchorLeft === undefined
    ? { id, anchorTop, height }
    : { id, anchorTop, height, anchorLeft };
}

/** Ids in the order their cards sit, top to bottom. */
function stackOrder(tops: Map<string, number>): string[] {
  return [...tops].sort((a, b) => a[1] - b[1]).map(([id]) => id);
}

/** Assert no two cards overlap and none sits above the top floor. */
function assertNoOverlap(entries: MarginEntry[], tops: Map<string, number>, gap = 8) {
  const placed = entries
    .map((e) => ({ top: tops.get(e.id)!, bottom: tops.get(e.id)! + e.height }))
    .sort((a, b) => a.top - b.top);
  for (let i = 1; i < placed.length; i++) {
    expect(placed[i].top).toBeGreaterThanOrEqual(placed[i - 1].bottom + gap);
  }
  for (const p of placed) expect(p.top).toBeGreaterThanOrEqual(0);
}

/** Assert no anchored card sits more than MAX_LIFT above its own anchor. */
function assertLiftCapped(entries: MarginEntry[], tops: Map<string, number>) {
  for (const e of entries) {
    if (e.anchorTop === null) continue;
    expect(tops.get(e.id)!).toBeGreaterThanOrEqual(e.anchorTop - MAX_LIFT);
  }
}

describe('resolveCollisions', () => {
  it('passes through non-overlapping cards at their anchors', () => {
    const entries = [entry('a', 0), entry('b', 300), entry('c', 700)];
    const tops = resolveCollisions(entries, null);
    expect(tops.get('a')).toBe(0);
    expect(tops.get('b')).toBe(300);
    expect(tops.get('c')).toBe(700);
    assertNoOverlap(entries, tops);
  });

  it('pushes overlapping cards down in a chain', () => {
    const entries = [entry('a', 100), entry('b', 120), entry('c', 140)];
    const tops = resolveCollisions(entries, null);
    expect(tops.get('a')).toBe(100);
    expect(tops.get('b')).toBe(208); // 100 + 100 + 8
    expect(tops.get('c')).toBe(316); // 208 + 100 + 8
    assertNoOverlap(entries, tops);
  });

  it('sorts by anchor position regardless of array order', () => {
    const entries = [entry('late', 500), entry('early', 50)];
    const tops = resolveCollisions(entries, null);
    expect(tops.get('early')).toBe(50);
    expect(tops.get('late')).toBe(500);
  });

  it('orders cards on the same line by where their anchors start', () => {
    const entries = [entry('right', 300, 100, 400), entry('left', 300, 100, 80)];
    const tops = resolveCollisions(entries, null);
    expect(tops.get('left')).toBe(300);
    expect(tops.get('right')).toBe(408);
    assertNoOverlap(entries, tops);
  });

  it('treats tops equal to the whole pixel as one line', () => {
    // 300.4 and 299.8 are both line 300: the left decides, not the subpixel top.
    const entries = [entry('right', 299.8, 100, 400), entry('left', 300.4, 100, 80)];
    expect(stackOrder(resolveCollisions(entries, null))).toEqual(['left', 'right']);
  });

  it('orders by line before left', () => {
    const entries = [entry('lower', 330, 100, 10), entry('upper', 300, 100, 500)];
    expect(stackOrder(resolveCollisions(entries, null))).toEqual(['upper', 'lower']);
  });

  it('pins the active card at its anchor and pushes the card above upward', () => {
    // Without priority, b would be pushed to 208. With b active, b pins at 120
    // and a must move up to 120 - 100 - 8 = 12.
    const entries = [entry('a', 100), entry('b', 120)];
    const tops = resolveCollisions(entries, 'b');
    expect(tops.get('b')).toBe(120);
    expect(tops.get('a')).toBe(12);
    assertNoOverlap(entries, tops);
    assertLiftCapped(entries, tops);
  });

  it('shifts the active card down when cards above hit the floor', () => {
    // a wants 0 already; b active wants 40 but a occupies 0..100, so even at
    // the floor a cannot free room: b lands at 108 (best effort), not 40.
    const entries = [entry('a', 0), entry('b', 40)];
    const tops = resolveCollisions(entries, 'b');
    expect(tops.get('a')).toBe(0);
    expect(tops.get('b')).toBe(108);
    assertNoOverlap(entries, tops);
  });

  it('stacks orphans in a block at the top and floors anchored cards below it', () => {
    const entries = [entry('orphan1', null, 60), entry('orphan2', null, 60), entry('a', 10)];
    const tops = resolveCollisions(entries, null);
    expect(tops.get('orphan1')).toBe(0);
    expect(tops.get('orphan2')).toBe(68); // 60 + 8
    expect(tops.get('a')).toBe(136); // orphan block bottom 128 + 8
    assertNoOverlap(entries, tops);
  });

  it('upward push respects the orphan-block floor', () => {
    // Orphan occupies 0..60, floor = 68. Active b pins at 200; a wants
    // min(180, 200 - 100 - 8) = 92, which is above the floor 68, fine.
    const entries = [entry('o', null, 60), entry('a', 180), entry('b', 200)];
    const tops = resolveCollisions(entries, 'b');
    expect(tops.get('o')).toBe(0);
    expect(tops.get('b')).toBe(200);
    expect(tops.get('a')).toBe(92);
    assertNoOverlap(entries, tops);
    assertLiftCapped(entries, tops);
  });

  it('respects a custom gap', () => {
    const entries = [entry('a', 0), entry('b', 0)];
    const tops = resolveCollisions(entries, null, 20);
    expect(tops.get('a')).toBe(0);
    expect(tops.get('b')).toBe(120); // 100 + 20
  });

  it('returns an empty map for no entries', () => {
    expect(resolveCollisions([], null).size).toBe(0);
  });

  it('never overlaps when several cards above the active card hit the floor', () => {
    const entries = [entry('c0', 0), entry('c1', 0), entry('c2', 0)];
    const tops = resolveCollisions(entries, 'c2');
    expect(tops.get('c0')).toBe(0);
    expect(tops.get('c1')).toBe(108);
    expect(tops.get('c2')).toBe(216);
    assertNoOverlap(entries, tops);
  });

  it('floor-blocked chains compress to the floor and shift the active card by the overflow', () => {
    const entries = [entry('o', null, 60), entry('a', 70), entry('b', 80), entry('c', 90)];
    const tops = resolveCollisions(entries, 'c');
    expect(tops.get('o')).toBe(0);
    expect(tops.get('a')).toBe(68);
    expect(tops.get('b')).toBe(176);
    expect(tops.get('c')).toBe(284);
    assertNoOverlap(entries, tops);
    assertLiftCapped(entries, tops);
  });

  it('upward packing succeeds when there is room for the whole chain', () => {
    const entries = [entry('a', 100, 50), entry('b', 200, 50), entry('c', 210, 50)];
    const tops = resolveCollisions(entries, 'c');
    expect(tops.get('a')).toBe(94);
    expect(tops.get('b')).toBe(152);
    expect(tops.get('c')).toBe(210);
    assertNoOverlap(entries, tops);
    assertLiftCapped(entries, tops);
  });

  it('caps upward lift and shifts the pinned card down by the residual', () => {
    // Anchors 200/250/260, active c. Without a cap, a was dragged to 68
    // (132px above its anchor). With MAX_LIFT=96: a bottoms out at 104,
    // b at 212, and the pinned card c absorbs the residual by moving down.
    const entries = [entry('o', null, 60), entry('a', 200), entry('b', 250), entry('c', 260)];
    const tops = resolveCollisions(entries, 'c');
    expect(tops.get('o')).toBe(0);
    expect(tops.get('a')).toBe(104); // 200 - MAX_LIFT
    expect(tops.get('b')).toBe(212); // stacked below a
    expect(tops.get('c')).toBe(320); // pushed down past its 260 pin
    assertNoOverlap(entries, tops);
    assertLiftCapped(entries, tops);
  });

  describe('pinned composer slot', () => {
    const opts = { pinnedId: COMPOSER_SLOT_ID };

    it('pins the slot over an active comment', () => {
      const entries = [entry('c', 300), entry(COMPOSER_SLOT_ID, 300, 160)];
      const tops = resolveCollisions(entries, 'c', 8, opts);
      expect(tops.get(COMPOSER_SLOT_ID)).toBe(300);
      assertNoOverlap(entries, tops);
    });

    it('a slot later on the same line goes after the earlier comment', () => {
      // The slot is first in the array; its left puts it after the comment.
      const entries = [entry(COMPOSER_SLOT_ID, 300, 160, 240), entry('a', 300, 100, 40)];
      const tops = resolveCollisions(entries, null, 8, opts);
      expect(tops.get(COMPOSER_SLOT_ID)).toBe(300);
      // The earlier comment lifts to clear the slot rather than going below it.
      expect(tops.get('a')).toBe(300 - 8 - 100);
      expect(stackOrder(tops)).toEqual(['a', COMPOSER_SLOT_ID]);
      assertNoOverlap(entries, tops);
    });

    it('a slot earlier on the same line goes before it', () => {
      const entries = [entry('a', 300, 100, 240), entry(COMPOSER_SLOT_ID, 300, 160, 40)];
      const tops = resolveCollisions(entries, null, 8, opts);
      expect(tops.get(COMPOSER_SLOT_ID)).toBe(300);
      expect(tops.get('a')).toBe(300 + 160 + 8);
      expect(stackOrder(tops)).toEqual([COMPOSER_SLOT_ID, 'a']);
      assertNoOverlap(entries, tops);
    });

    it('a slot without a left follows the cards that start on its line', () => {
      // The fallback anchor has no left: the slot keeps the comment ahead of it.
      const entries = [entry(COMPOSER_SLOT_ID, 300, 160), entry('a', 300, 100, 500)];
      const tops = resolveCollisions(entries, null, 8, opts);
      expect(stackOrder(tops)).toEqual(['a', COMPOSER_SLOT_ID]);
      expect(tops.get(COMPOSER_SLOT_ID)).toBe(300);
      assertNoOverlap(entries, tops);
    });

    it('cards before the slot lift past MAX_LIFT to keep it at its anchor', () => {
      const entries = [
        entry('a', 380, 120),
        entry('b', 390, 120),
        entry('c', 399, 120),
        entry(COMPOSER_SLOT_ID, 400, 160),
      ];
      const tops = resolveCollisions(entries, null, 8, opts);
      expect(tops.get(COMPOSER_SLOT_ID)).toBe(400);
      expect(tops.get('c')).toBe(400 - 8 - 120);
      expect(tops.get('b')).toBe(400 - 2 * 128);
      expect(tops.get('a')).toBe(400 - 3 * 128);
      // a sits 364px above its anchor, far past the cap a plain active card has.
      expect(380 - tops.get('a')!).toBeGreaterThan(MAX_LIFT);
      expect(stackOrder(tops)).toEqual(['a', 'b', 'c', COMPOSER_SLOT_ID]);
      assertNoOverlap(entries, tops);
    });

    it('cards that cannot fit above stack from the floor and the slot sits below them in order', () => {
      const entries = [
        entry('o', null, 100),
        entry('a', 120, 120),
        entry('b', 129, 120),
        entry(COMPOSER_SLOT_ID, 130, 160),
      ];
      const tops = resolveCollisions(entries, null, 8, opts);
      expect(tops.get('o')).toBe(0);
      // Neither card fits between the orphan floor (108) and the anchor (130):
      // they stack from the floor and the slot moves down below them.
      expect(tops.get('a')).toBe(108);
      expect(tops.get('b')).toBe(108 + 128);
      expect(tops.get(COMPOSER_SLOT_ID)).toBe(108 + 2 * 128);
      expect(stackOrder(tops)).toEqual(['o', 'a', 'b', COMPOSER_SLOT_ID]);
      assertNoOverlap(entries, tops);
    });

    it('keeps document order when four cards crowd in just above the slot', () => {
      const entries = [
        entry('a', 100, 120),
        entry('b', 110, 120),
        entry('c', 120, 120),
        entry('d', 130, 120),
        entry('z', 600, 120),
        entry(COMPOSER_SLOT_ID, 150, 160),
      ];
      const tops = resolveCollisions(entries, null, 8, opts);
      // All four stack from the top; the slot sits right below the last.
      expect(tops.get('a')).toBe(0);
      expect(tops.get('b')).toBe(128);
      expect(tops.get('c')).toBe(256);
      expect(tops.get('d')).toBe(384);
      expect(tops.get(COMPOSER_SLOT_ID)).toBe(512);
      expect(tops.get('z')).toBe(512 + 160 + 8);
      expect(stackOrder(tops)).toEqual(['a', 'b', 'c', 'd', COMPOSER_SLOT_ID, 'z']);
      assertNoOverlap(entries, tops);
    });

    it('pins at the orphan floor and keeps an earlier card above it', () => {
      const entries = [
        entry('o', null, 200),
        entry('a', 50, 100),
        entry(COMPOSER_SLOT_ID, 60, 160),
        entry('b', 300, 100),
      ];
      const tops = resolveCollisions(entries, null, 8, opts);
      expect(tops.get('a')).toBe(208);
      expect(tops.get(COMPOSER_SLOT_ID)).toBe(208 + 108);
      expect(tops.get('b')).toBe(208 + 108 + 168);
      assertNoOverlap(entries, tops);
    });

    it('pins at the orphan floor when its anchor is above it', () => {
      const entries = [entry('o', null, 200), entry(COMPOSER_SLOT_ID, 60, 160), entry('b', 70)];
      const tops = resolveCollisions(entries, null, 8, opts);
      expect(tops.get(COMPOSER_SLOT_ID)).toBe(208);
      expect(tops.get('b')).toBe(208 + 168);
      assertNoOverlap(entries, tops);
    });

    it("no pinnedId keeps today's layout", () => {
      const fixtures: Array<[MarginEntry[], string | null]> = [
        [[entry('o', null, 60), entry('a', 200), entry('b', 250), entry('c', 260)], 'c'],
        [[entry('a', 100), entry('b', 120), entry('c', 140)], null],
        [[entry('a', 100), entry('b', 120), entry('c', 140)], 'b'],
      ];
      for (const [es, active] of fixtures) {
        const base = resolveCollisions(es, active);
        expect(resolveCollisions(es, active, 8, undefined)).toEqual(base);
        expect(resolveCollisions(es, active, 8, { pinnedId: null })).toEqual(base);
      }
    });
  });
});
