export interface MarginEntry {
  id: string;
  /** Anchor offsetTop in scroll-content pixels; null when the comment is an orphan. */
  anchorTop: number | null;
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
 * Compute card top positions for margin notes.
 *
 * Orphans stack in a block from 0. Anchored cards sort by anchor position and
 * resolve top-down (push-down on overlap). The active card gets best-effort
 * priority: it pins at its anchor when possible, and cards above compress
 * upward toward the orphan-block floor (capped at MAX_LIFT above each card's
 * own anchor). When they cannot free enough room, the active card shifts down
 * by exactly the residual overflow instead. No two cards ever overlap.
 *
 * With options.pinnedId naming an anchored entry (the composer slot), that
 * entry is pinned instead of activeId, always at max(its anchor, the orphan
 * floor). It sorts first among equal anchors. Cards above it lift without the
 * MAX_LIFT cap, but never above the orphan floor, and the slot never moves
 * down for them: the cards that cannot fit between the floor and the slot are
 * placed below it instead, in their original order, ahead of the cards
 * anchored below it.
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
    .sort(
      (a, b) =>
        a.anchorTop - b.anchorTop ||
        (hasSlot ? Number(b.id === slotId) - Number(a.id === slotId) : 0),
    ); // stable sort keeps array order on ties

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
 * The composer slot's placement: the slot sits at max(its anchor, floor), no
 * matter how crowded the cards above it are. The cards anchored before it
 * keep their place above it only while they fit between the floor and the
 * slot; from the first one that does not, they go below the slot in their
 * original order, so the box always sits beside its passage (the orphan stack
 * is the one thing that can push it lower).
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

  // How many of the preceding cards fit above the slot: stacked tight from the
  // floor (any lift allowed), the first card whose bottom plus a gap passes the
  // pin ends the run. The rest overflow below.
  let fit = 0;
  let cursor = floor;
  while (fit < idx && cursor + anchored[fit].height + gap <= pinned) {
    cursor += anchored[fit].height + gap;
    fit++;
  }

  // Walking up from the slot: each card at its anchor or just above the one
  // below it, whichever is higher on the page. The run fits, so this never
  // goes above the floor, but the floor pass keeps that explicit.
  const desired = new Array<number>(fit);
  let nextTop = pinned;
  for (let i = fit - 1; i >= 0; i--) {
    desired[i] = Math.min(anchored[i].anchorTop, nextTop - anchored[i].height - gap);
    nextTop = desired[i];
  }
  let prevBottom = floor - gap;
  for (let i = 0; i < fit; i++) {
    const top = Math.max(desired[i], prevBottom + gap);
    tops.set(anchored[i].id, top);
    prevBottom = top + anchored[i].height;
  }

  tops.set(slot.id, pinned);

  // Below the slot: the overflow first, then the cards anchored after it.
  const below = [...anchored.slice(fit, idx), ...anchored.slice(idx + 1)];
  let pb = pinned + slot.height;
  for (const e of below) {
    const top = Math.max(e.anchorTop, pb + gap);
    tops.set(e.id, top);
    pb = top + e.height;
  }
}
