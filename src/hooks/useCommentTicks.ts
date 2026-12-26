import { useEffect, useRef, useState } from 'react';
import type { MdComment } from '../types';
import { getEffectiveStatus } from '../types';
import { measureAnchorTops } from '../lib/anchor-measure';

export type TickKind = 'ask' | 'resolved' | 'open';

export interface CommentTick {
  id: string;
  y01: number;
  kind: TickKind;
  label: string;
}

/**
 * Geometry for the density strip: proportional positions of anchored comments
 * within the scroll content. Re-measures on highlight repaint and when the
 * rendered document's size changes (images, mermaid stabilization, a rewrap).
 */
export function useCommentTicks(
  containerRef: React.RefObject<HTMLElement | null>,
  comments: MdComment[],
  enabled: boolean,
  paintTick: number,
  /**
   * Edit mode's measurer: CodeMirror paints no mark for an anchor outside
   * its rendered window, so the editor reports every anchor's top relative
   * to `pageRef` from its line blocks instead (see App's measureEditorAnchors).
   */
  measureAnchors?: () => Map<string, number>,
  pageRef?: React.RefObject<HTMLElement | null>,
): CommentTick[] {
  const [ticks, setTicks] = useState<CommentTick[]>([]);
  const lastSizeRef = useRef<string | null>(null);
  const [remeasureTick, setRemeasureTick] = useState(0);

  useEffect(() => {
    if (!enabled) {
      setTicks((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    const container = containerRef.current;
    if (!container) return;
    let anchorTops: Map<string, number>;
    const page = pageRef?.current;
    if (measureAnchors && page) {
      // Page-relative tops become scroll-content-relative, like the DOM measure.
      const pageOffset =
        page.getBoundingClientRect().top -
        container.getBoundingClientRect().top +
        container.scrollTop;
      anchorTops = new Map();
      for (const [id, top] of measureAnchors()) anchorTops.set(id, top + pageOffset);
    } else {
      anchorTops = measureAnchorTops(container);
    }
    const scrollHeight = container.scrollHeight || 1;
    const next: CommentTick[] = [];
    for (const c of comments) {
      const top = anchorTops.get(c.id);
      if (top === undefined) continue;
      // Resolved outranks expectsReply. Only a reply clears that flag, so an
      // ask the reviewer settled without answering still carries it, and the
      // accent tick is reserved for questions still waiting on someone. This
      // matches selectAgentAsks, which filters asks to open comments for the
      // same reason. It only became reachable once resolved anchors started
      // painting a mark for measureAnchorTops to find.
      const kind: TickKind =
        getEffectiveStatus(c) === 'resolved' ? 'resolved' : c.expectsReply ? 'ask' : 'open';
      next.push({
        id: c.id,
        y01: Math.min(Math.max(top / scrollHeight, 0), 1),
        kind,
        label: `${c.author || 'Comment'}: ${c.text.slice(0, 60)}`,
      });
    }
    setTicks((prev) => {
      if (
        prev.length === next.length &&
        prev.every(
          (p, i) =>
            p.id === next[i].id &&
            p.y01 === next[i].y01 &&
            p.kind === next[i].kind &&
            p.label === next[i].label,
        )
      ) {
        return prev;
      }
      return next;
    });
  }, [containerRef, comments, enabled, paintTick, remeasureTick, measureAnchors, pageRef]);

  // Late reflow (mermaid stabilization, image loads) shifts anchors after the
  // paint signal; watch the prose wrapper's size and retrigger measurement
  // (its width too: text can wrap elsewhere and come out at the same height),
  // with equality guard to preserve array reference when nothing changed.
  useEffect(() => {
    if (!enabled) return;
    const prose = containerRef.current?.firstElementChild as HTMLElement | null;
    if (!prose) return;
    const ro = new ResizeObserver(() => {
      const size = `${prose.offsetWidth}x${prose.offsetHeight}`;
      if (lastSizeRef.current !== size) {
        lastSizeRef.current = size;
        setRemeasureTick((t) => t + 1);
      }
    });
    ro.observe(prose);
    return () => ro.disconnect();
  }, [containerRef, enabled]);

  return ticks;
}
