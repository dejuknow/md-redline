export interface MarginEntry {
  id: string;
  /** Anchor offsetTop in scroll-content pixels; null when the comment is an orphan. */
  anchorTop: number | null;
  /**
   * Left edge of the anchor's first mark, in the same coordinate space as
   * anchorTop. Orders entries whose anchors start on the same line (equal
   * anchorTop to the whole pixel); without it, ties keep array order.
   */
  anchorLeft?: number;
  /** Measured card height in pixels. */
  height: number;
}

export const MARGIN_GAP = 8;

/**
 * Entry id of the comment-box slot when it takes part in the layout.
 *
 * The comment parser accepts any string as an id (even "composer" or ""), so
 * no string is safe from collision on its own. Callers that mix the slot with
 * comments key every comment entry through `commentLayoutId` ("c:" + id),
 * and this id has no "c:" prefix, so a comment can never share it.
 */
export const COMPOSER_SLOT_ID = 'slot:composer';

/** Layout entry id for a comment or draft when the composer slot shares the layout. */
export function commentLayoutId(id: string): string {
  return `c:${id}`;
}

/**
 * Max distance (px) a non-active card may be lifted above its own anchor
 * by the active card's pin. Past the cap the pinned card moves down by
 * the residual instead, so a cluster never drags cards far from their
 * anchors (crit round 2, item 04).
 */
export const MAX_LIFT = 96;

/**
 * Document order for anchored entries: by line (anchorTop rounded to a whole
 * pixel), then by where the anchor starts on that line (anchorLeft). An entry
 * without anchorLeft goes after those with one on its line; two without keep
 * their array order (the sort is stable).
 */
function compareAnchored(
  a: MarginEntry & { anchorTop: number },
  b: MarginEntry & { anchorTop: number },
): number {
  const byLine = Math.round(a.anchorTop) - Math.round(b.anchorTop);
  if (byLine !== 0) return byLine;
  if (a.anchorLeft === undefined) return b.anchorLeft === undefined ? 0 : 1;
  if (b.anchorLeft === undefined) return -1;
  return a.anchorLeft - b.anchorLeft;
}

/**
 * Compute card top positions for margin notes.
 *
 * Orphans stack in a block from 0. Anchored cards sort in document order (see
 * compareAnchored) and resolve top-down (push-down on overlap). The active
 * card gets best-effort priority: it pins at its anchor when possible, and
 * cards above compress upward toward the orphan-block floor (capped at
 * MAX_LIFT above each card's own anchor). When they cannot free enough room,
 * the active card shifts down by exactly the residual overflow instead. No
 * two cards ever overlap.
 *
 * With options.pinnedId naming an anchored entry (the composer slot), that
 * entry is pinned instead of activeId, and it keeps its place in document
 * order like any other entry. Its desired top is max(its anchor, the orphan
 * floor). The cards before it lift without the MAX_LIFT cap to make room, but
 * never above the orphan floor; when they still cannot all fit, they stack
 * from the floor and the slot sits directly below them. The cards after it
 * stack below it.
 */
export function resolveCollisions(
  entries: MarginEntry[],
  activeId: string | null,
  gap: number = MARGIN_GAP,
  options?: { pinnedId?: string | null },
): Map<string, number> {
  const tops = new Map<string, number>();

  const slotId = options?.pinnedId ?? null;
  const hasSlot = slotId !== null && entries.some((e) => e.id === slotId && e.anchorTop !== null);

  const orphans = entries.filter((e) => e.anchorTop === null);
  const anchored = entries
    .filter((e): e is MarginEntry & { anchorTop: number } => e.anchorTop !== null)
    .slice()
    .sort(compareAnchored); // stable sort keeps array order on full ties

  let cursor = 0;
  for (const o of orphans) {
    tops.set(o.id, cursor);
    cursor += o.height + gap;
  }
  const floor = cursor;

  // Downward pass.
  let prevBottom = floor - gap;
  for (const e of anchored) {
    const top = Math.max(e.anchorTop, prevBottom + gap);
    tops.set(e.id, top);
    prevBottom = top + e.height;
  }

  if (hasSlot) {
    placeAroundSlot(
      anchored,
      anchored.findIndex((e) => e.id === slotId),
      floor,
      gap,
      tops,
    );
    return tops;
  }

  // Active priority: pin the active card at its anchor when possible. Cards
  // above compress upward toward the orphan-block floor (two passes: desired
  // tops walking up, then floor and stacking enforcement walking down). When
  // they cannot free enough room, the active card shifts down by exactly the
  // residual overflow. No two cards ever overlap.
  const idx = activeId ? anchored.findIndex((e) => e.id === activeId) : -1;
  if (idx >= 0) {
    const active = anchored[idx];
    const pinned = Math.max(active.anchorTop, floor);

    // Pass 1 (walking up from the active card): desired tops, ignoring the
    // floor but never lifting a card more than MAX_LIFT above its anchor.
    const desired = new Array<number>(idx);
    let nextTop = pinned;
    for (let i = idx - 1; i >= 0; i--) {
      const ideal = Math.min(anchored[i].anchorTop, nextTop - anchored[i].height - gap);
      desired[i] = Math.max(ideal, anchored[i].anchorTop - MAX_LIFT);
      nextTop = desired[i];
    }

    // Pass 2 (walking down): enforce the floor and re-stack without overlap.
    let prevBottom = floor - gap;
    for (let i = 0; i < idx; i++) {
      const top = Math.max(desired[i], prevBottom + gap);
      tops.set(anchored[i].id, top);
      prevBottom = top + anchored[i].height;
    }

    // The active card sits at its pin unless the group above still intrudes.
    const activeTop = Math.max(pinned, prevBottom + gap);
    tops.set(active.id, activeTop);

    // Re-run the downward pass below the active card.
    let pb = activeTop + active.height;
    for (let i = idx + 1; i < anchored.length; i++) {
      const e = anchored[i];
      const top = Math.max(e.anchorTop, pb + gap);
      tops.set(e.id, top);
      pb = top + e.height;
    }
  }

  return tops;
}

/**
 * The composer slot's placement. The slot wants max(its anchor, floor); the
 * cards before it in document order lift toward the floor to make room (any
 * distance, but never above the floor), and when they cannot all fit they
 * stack from the floor and the slot moves down to sit directly below them.
 * It never jumps ahead of an earlier card. The cards after it stack below.
 */
function placeAroundSlot(
  anchored: Array<MarginEntry & { anchorTop: number }>,
  idx: number,
  floor: number,
  gap: number,
  tops: Map<string, number>,
): void {
  const slot = anchored[idx];
  const pinned = Math.max(slot.anchorTop, floor);

  // Walking up from the slot: each card at its anchor or just above the one
  // below it, whichever is higher on the page. No MAX_LIFT cap here.
  const desired = new Array<number>(idx);
  let nextTop = pinned;
  for (let i = idx - 1; i >= 0; i--) {
    desired[i] = Math.min(anchored[i].anchorTop, nextTop - anchored[i].height - gap);
    nextTop = desired[i];
  }

  // Walking down: enforce the floor and re-stack without overlap.
  let prevBottom = floor - gap;
  for (let i = 0; i < idx; i++) {
    const top = Math.max(desired[i], prevBottom + gap);
    tops.set(anchored[i].id, top);
    prevBottom = top + anchored[i].height;
  }

  // The slot sits at its pin unless the cards before it still reach past it.
  const slotTop = Math.max(pinned, prevBottom + gap);
  tops.set(slot.id, slotTop);

  let pb = slotTop + slot.height;
  for (let i = idx + 1; i < anchored.length; i++) {
    const e = anchored[i];
    const top = Math.max(e.anchorTop, pb + gap);
    tops.set(e.id, top);
    pb = top + e.height;
  }
}
