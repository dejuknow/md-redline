import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  COMPOSER_SLOT_ID,
  commentLayoutId,
  resolveCollisions,
  type MarginEntry,
} from '../lib/margin-layout';
import { measureAnchorPositionsWithin, measureComposerAnchorWithin } from '../lib/anchor-measure';

export interface ComposerSlotRequest {
  /** Changes for every newly opened box (the form's key), so state from a previous box never leaks in. */
  sessionKey: number;
  height: number;
  /** Page-relative anchor to use until the selection mark is measured. */
  fallbackAnchorTop: number | null;
}

export interface MarginLayout {
  active: boolean;
  tops: Map<string, number>;
  /**
   * Cards whose height has actually been measured. Everything else is placed
   * against a 120px estimate, which is shorter than a real card, so an
   * unmeasured card is positioned where it overlaps its neighbour and jumps
   * clear once the observer fires.
   *
   * Necessary but not sufficient for showing a card: a comment whose anchor has
   * not painted yet has no `anchorTops` entry, which resolveCollisions reads as
   * an orphan and stacks from 0. Pair this with `anchorTops` and the caller's
   * own missing-anchor and unpainted-anchor sets: the first comes from the
   * document text, the second from the paint pass itself, and either settles
   * the question without waiting on more paint timing.
   */
  measuredIds: ReadonlySet<string>;
  anchorTops: Map<string, number>;
  orphanIds: string[];
  registerCardRef: (id: string, node: HTMLDivElement | null) => void;
  layerHeight: number;
  /** Page-relative top of the composer slot; null without a composer request. */
  composerTop: number | null;
  /**
   * Whether the slot's anchor is the painted selection, three ways: null until
   * the first measurement this opening (no slot, or one not measured yet),
   * true while the selection's mark is measured, false once a measurement
   * found no mark (gone after an edit, or never painted). Only false means
   * the passage is missing; a box must not treat "not measured yet" as that.
   */
  composerAnchorMeasured: boolean | null;
  /** Page-relative anchor the slot is laid out against (measured or fallback); null without a slot. */
  composerAnchorTop: number | null;
}

/**
 * Owns all DOM measurement for margin notes: anchor positions (from painted
 * highlight marks, measured page-relative) and card heights. Width is no
 * longer this hook's concern: the caller decides whether the rail shows
 * (`active`) and its width is a fixed constant (`RAIL` in page-geometry).
 * Pure layout math lives in resolveCollisions.
 */
export function useMarginLayout(
  _scrollRef: React.RefObject<HTMLElement | null>,
  pageRef: React.RefObject<HTMLElement | null>,
  /** Everything that gets a card: comments and drafts, by id. */
  comments: ReadonlyArray<{ id: string }>,
  activeCommentId: string | null,
  active: boolean,
  paintTick: number,
  composer: ComposerSlotRequest | null = null,
  /**
   * Anchor tops by comment id, for a view that knows its anchor positions
   * without painted marks (the live editor, whose off-screen lines are never
   * rendered). Replaces the DOM measurement of comment marks; lefts read 0.
   */
  measureAnchors?: () => Map<string, number>,
): MarginLayout {
  const [anchorTops, setAnchorTops] = useState<Map<string, number>>(new Map());
  // Where each anchor starts on its line, kept apart from anchorTops so that
  // map (and every consumer of it) is exactly what it was before lefts.
  const [anchorLefts, setAnchorLefts] = useState<Map<string, number>>(new Map());
  const [heights, setHeights] = useState<Map<string, number>>(new Map());
  const cardNodes = useRef(new Map<string, HTMLDivElement>());
  const heightObserver = useRef<ResizeObserver | null>(null);
  const [remeasureTick, setRemeasureTick] = useState(0);
  const lastProseHeightRef = useRef<number | null>(null);
  const lastProseWidthRef = useRef<number | null>(null);

  // The composer slot's session: the paint tick current when its sessionKey
  // arrived, and the last anchor measured at or after that tick. The viewer's
  // highlight pass (a layout effect) runs before this passive measurement, and
  // a new session's selection is painted no later than the session start, so a
  // same-tick measurement is the new selection. Earlier ticks are ignored.
  const composerKey = composer?.sessionKey ?? null;
  const [session, setSession] = useState<{ key: number; startTick: number } | null>(null);
  const [composerAnchor, setComposerAnchor] = useState<{
    key: number;
    /** The last measured top; null when no mark was ever measured this opening. */
    top: number | null;
    /** The last measured left of the selection's first mark, beside `top`. */
    left: number | null;
    present: boolean;
  } | null>(null);
  if (composerKey !== null && session?.key !== composerKey) {
    setSession({ key: composerKey, startTick: paintTick });
  }
  const startTick = session?.key === composerKey ? session.startTick : null;

  // Anchor measurement: one pass over painted marks per trigger (paint tick,
  // comment set change, or a late-reflow remeasure tick). Measured against
  // the page, which scrolls together with the marks, so no scrollTop term
  // is needed.
  useEffect(() => {
    if (!active) return;
    const page = pageRef.current;
    if (!page) return;
    const positions = measureAnchors
      ? new Map([...measureAnchors()].map(([id, top]) => [id, { top, left: 0 }]))
      : measureAnchorPositionsWithin(page);
    const next = new Map<string, number>();
    const lefts = new Map<string, number>();
    for (const [id, p] of positions) {
      next.set(id, p.top);
      lefts.set(id, p.left);
    }
    const composerMeasured = measureComposerAnchorWithin(page);
    if (composerKey !== null && startTick !== null && paintTick >= startTick) {
      setComposerAnchor((prev) => {
        const sameKey = prev?.key === composerKey;
        if (composerMeasured !== undefined) {
          return sameKey &&
            prev.present &&
            prev.top === composerMeasured.top &&
            prev.left === composerMeasured.left
            ? prev
            : {
                key: composerKey,
                top: composerMeasured.top,
                left: composerMeasured.left,
                present: true,
              };
        }
        // No mark on the first measurement: the opening has none to measure,
        // and the slot stays on its fallback anchor.
        if (!sameKey) return { key: composerKey, top: null, left: null, present: false };
        // Mark gone: keep the last good top, but it is no longer measured.
        if (!prev.present) return prev;
        return { ...prev, present: false };
      });
    }
    setAnchorTops((prev) => (sameValues(prev, next) ? prev : next));
    setAnchorLefts((prev) => (sameValues(prev, lefts) ? prev : lefts));
  }, [active, pageRef, comments, paintTick, remeasureTick, composerKey, startTick, measureAnchors]);

  // Mermaid stabilization and image loads can shift prose height after the
  // paint signal already fired. Watch the prose column itself and bump a
  // tick when its box actually changes, so the anchor-measurement effect
  // above re-runs and catches the late reflow.
  //
  // Width counts as well as height: the first comment on a document collapses
  // the empty gutter back into a reserved rail, which animates the column
  // narrower over 150ms while the measurement effect has already run against
  // the pre-transition layout. A rewrap that happens to land at the same
  // total height would otherwise leave the new card on a stale top.
  useEffect(() => {
    if (!active) return;
    const prose = pageRef.current?.firstElementChild;
    if (!prose) return;
    const ro = new ResizeObserver((entries) => {
      const box = entries[0]?.contentRect;
      if (!box) return;
      if (box.height === lastProseHeightRef.current && box.width === lastProseWidthRef.current) {
        return;
      }
      lastProseHeightRef.current = box.height;
      lastProseWidthRef.current = box.width;
      setRemeasureTick((t) => t + 1);
    });
    ro.observe(prose);
    return () => ro.disconnect();
  }, [active, pageRef]);

  // Card height measurement via one ResizeObserver over registered card nodes.
  const registerCardRef = useCallback((id: string, node: HTMLDivElement | null) => {
    const existing = cardNodes.current.get(id);
    if (existing && heightObserver.current) heightObserver.current.unobserve(existing);
    if (node) {
      cardNodes.current.set(id, node);
      heightObserver.current?.observe(node);
      setHeights((prev) => {
        const h = node.offsetHeight;
        if (prev.get(id) === h) return prev;
        const next = new Map(prev);
        next.set(id, h);
        return next;
      });
    } else {
      cardNodes.current.delete(id);
      setHeights((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Map(prev);
        next.delete(id);
        return next;
      });
    }
  }, []);

  useEffect(() => {
    const ro = new ResizeObserver((entries) => {
      setHeights((prev) => {
        let changed = false;
        const next = new Map(prev);
        for (const entry of entries) {
          for (const [id, node] of cardNodes.current) {
            if (node === entry.target) {
              const h = node.offsetHeight;
              if (next.get(id) !== h) {
                next.set(id, h);
                changed = true;
              }
            }
          }
        }
        return changed ? next : prev;
      });
    });
    heightObserver.current = ro;
    for (const node of cardNodes.current.values()) ro.observe(node);
    return () => {
      ro.disconnect();
      heightObserver.current = null;
    };
  }, []);

  const composerHeight = composer?.height ?? null;
  const fallbackAnchorTop = composer?.fallbackAnchorTop ?? null;
  const sessionAnchor =
    composerAnchor !== null && composerAnchor.key === composerKey ? composerAnchor : null;
  const composerAnchorMeasured = sessionAnchor?.present ?? null;
  const composerSlotTop = composerKey === null ? null : (sessionAnchor?.top ?? fallbackAnchorTop);
  // The left goes with a measured top only; on the fallback it is unknown, and
  // the slot then follows the cards that start on its line.
  const composerSlotLeft =
    sessionAnchor !== null && sessionAnchor.top !== null ? sessionAnchor.left : null;

  const { tops, orphanIds, layerHeight, measuredIds, composerTop } = useMemo(() => {
    const entries: MarginEntry[] = comments.map((c) => ({
      id: c.id,
      anchorTop: anchorTops.get(c.id) ?? null,
      anchorLeft: anchorLefts.get(c.id),
      height: heights.get(c.id) ?? 120, // estimate until measured
    }));
    const hasSlot = composerHeight !== null && composerSlotTop !== null;
    let resolved: Map<string, number>;
    let slotTop: number | null = null;
    if (hasSlot) {
      // Comment ids are arbitrary strings, so with the slot in the layout every
      // comment entry is keyed through commentLayoutId, a namespace the slot's
      // id is outside of, and mapped back to its own id afterwards.
      const keyed: MarginEntry[] = entries.map((e) => ({ ...e, id: commentLayoutId(e.id) }));
      keyed.push({
        id: COMPOSER_SLOT_ID,
        anchorTop: composerSlotTop,
        anchorLeft: composerSlotLeft ?? undefined,
        height: composerHeight,
      });
      const byKey = resolveCollisions(
        keyed,
        activeCommentId && commentLayoutId(activeCommentId),
        undefined,
        {
          pinnedId: COMPOSER_SLOT_ID,
        },
      );
      resolved = new Map();
      for (const e of entries) {
        const top = byKey.get(commentLayoutId(e.id));
        if (top !== undefined) resolved.set(e.id, top);
      }
      slotTop = byKey.get(COMPOSER_SLOT_ID) ?? null;
    } else {
      resolved = resolveCollisions(entries, activeCommentId);
    }
    const orphans = entries.filter((e) => e.anchorTop === null).map((e) => e.id);
    let bottom = 0;
    for (const e of entries) {
      const top = resolved.get(e.id);
      if (top !== undefined) bottom = Math.max(bottom, top + e.height);
    }
    if (slotTop !== null && composerHeight !== null) {
      bottom = Math.max(bottom, slotTop + composerHeight);
    }
    // Height only. Whether a card is safe to SHOW also depends on its anchor
    // being resolved, but that question is answered deterministically by
    // detectMissingAnchors, which reads the document text rather than waiting
    // on paint, so the caller settles it instead of this hook guessing from
    // tick ordering. Three attempts at guessing produced three wrong answers.
    const measured = new Set(entries.filter((e) => heights.has(e.id)).map((e) => e.id));
    return {
      tops: resolved,
      orphanIds: orphans,
      layerHeight: bottom + 24,
      measuredIds: measured,
      composerTop: slotTop,
    };
  }, [
    comments,
    anchorTops,
    anchorLefts,
    heights,
    activeCommentId,
    composerHeight,
    composerSlotTop,
    composerSlotLeft,
  ]);

  return {
    active,
    tops,
    anchorTops,
    orphanIds,
    registerCardRef,
    layerHeight,
    measuredIds,
    composerTop,
    composerAnchorMeasured,
    composerAnchorTop: composerHeight !== null ? composerSlotTop : null,
  };
}

/** Whether two id maps hold the same values, so a re-measure that changed nothing keeps the old map. */
function sameValues(a: Map<string, number>, b: Map<string, number>): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of b) if (a.get(k) !== v) return false;
  return true;
}
