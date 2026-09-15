import { useState, useEffect, useRef, type RefObject, type MutableRefObject } from 'react';
import type { TocHeading } from '../components/MarkdownViewer';

export interface HeadingSource {
  getHeadings(): TocHeading[];
  /** When present, replaces the DOM query for the active heading. */
  activeHeadingId?(scrollEl: HTMLElement): string | null;
}

// A source's getHeadings() returns a fresh array each call. Comparing by
// value (not reference) before setting state keeps an unstable sourceRef
// identity (e.g. a plain object recreated per render in a test) from
// re-triggering this effect forever: React bails out of a state update only
// when the new value is Object.is-equal to the old one.
function sameHeadings(a: TocHeading[], b: TocHeading[]): boolean {
  return (
    a.length === b.length &&
    a.every((h, i) => h.id === b[i].id && h.text === b[i].text && h.level === b[i].level)
  );
}

export function useHeadingTracking(
  containerRef: RefObject<HTMLDivElement | null>,
  sourceRef: RefObject<HeadingSource | null>,
  html: string,
  /** Changes when a different source is mounted, so headings re-extract. */
  sourceKey: string,
): {
  tocHeadings: TocHeading[];
  activeHeadingId: string | null;
  setActiveHeadingId: (id: string | null) => void;
  spyDisabledRef: MutableRefObject<boolean>;
  scrollSpyRafRef: MutableRefObject<number>;
} {
  const [tocHeadings, setTocHeadings] = useState<TocHeading[]>([]);
  const [activeHeadingId, setActiveHeadingId] = useState<string | null>(null);
  const spyDisabledRef = useRef(false);
  const scrollSpyRafRef = useRef(0);

  // Extract headings from whichever source is currently mounted.
  useEffect(() => {
    const headings = sourceRef.current?.getHeadings() ?? [];
    setTocHeadings((prev) => (sameHeadings(prev, headings) ? prev : headings));
  }, [html, sourceRef, sourceKey]);

  // Track active heading based on scroll position
  useEffect(() => {
    const scrollEl = containerRef.current;
    if (!scrollEl || tocHeadings.length === 0) return;
    const ids = tocHeadings.map((h) => h.id);

    const computeActive = () => {
      const src = sourceRef.current;
      if (src?.activeHeadingId) {
        setActiveHeadingId(src.activeHeadingId(scrollEl));
        return;
      }

      const containerTop = scrollEl.getBoundingClientRect().top;
      const firstVisibleThreshold = scrollEl.clientHeight * 0.6;

      let lastAboveFoldId: string | null = null;
      let firstVisibleId: string | null = null;
      let firstVisibleTop = Infinity;
      for (const id of ids) {
        const el = scrollEl.querySelector(`#${CSS.escape(id)}`) as HTMLElement | null;
        if (!el) continue;
        const elTop = el.getBoundingClientRect().top - containerTop;
        if (elTop <= 0) {
          lastAboveFoldId = id;
        } else if (elTop < firstVisibleTop) {
          firstVisibleTop = elTop;
          firstVisibleId = id;
        }
      }

      const activeId =
        firstVisibleId !== null && firstVisibleTop < firstVisibleThreshold
          ? firstVisibleId
          : (lastAboveFoldId ?? firstVisibleId);
      setActiveHeadingId(activeId);
    };

    // Debounced to one measurement per frame so a burst of scroll events
    // doesn't re-run the DOM query (or re-render) for each one.
    const runSpy = () => {
      cancelAnimationFrame(scrollSpyRafRef.current);
      scrollSpyRafRef.current = requestAnimationFrame(computeActive);
    };

    const onScroll = () => {
      cancelAnimationFrame(scrollSpyRafRef.current);
      if (spyDisabledRef.current) return;
      runSpy();
    };

    const onManualScroll = () => {
      spyDisabledRef.current = false;
    };

    scrollEl.addEventListener('scroll', onScroll, { passive: true });
    scrollEl.addEventListener('wheel', onManualScroll, { passive: true });
    scrollEl.addEventListener('touchstart', onManualScroll, { passive: true });
    // Synchronous, not debounced: this is the initial read for a just-mounted
    // (or just-swapped) source, not a scroll burst, so there is nothing to
    // coalesce and no reason to leave the caller looking at a stale (null)
    // active heading for a frame.
    computeActive();
    return () => {
      scrollEl.removeEventListener('scroll', onScroll);
      scrollEl.removeEventListener('wheel', onManualScroll);
      scrollEl.removeEventListener('touchstart', onManualScroll);
      cancelAnimationFrame(scrollSpyRafRef.current);
    };
    // sourceKey: a mode switch keeps the same heading list but swaps the
    // source, and the active heading must be re-read from the new one.
  }, [tocHeadings, containerRef, sourceRef, sourceKey]);

  return { tocHeadings, activeHeadingId, setActiveHeadingId, spyDisabledRef, scrollSpyRafRef };
}
