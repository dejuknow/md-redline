import { useCallback, useEffect, useRef, type RefObject } from 'react';
import { isWebKitEngine } from '../lib/selection-mark';

/** A scroller that moved this recently may still be gliding. */
const STILL_MOVING_MS = 150;

/**
 * Runs a change that takes the document's scroller out of the page (a view
 * switch), once the scroller is still. WebKit goes on scrolling one that is
 * removed mid-glide for good, syncing with the page on every frame (#533).
 * Ending the glide as it is removed does not help, and neither does ending it
 * one frame before; two frames before does. With no glide under way, and in
 * other engines, the change runs at once.
 */
export function useAfterGlide(
  scrollerRef: RefObject<HTMLElement | null>,
): (change: () => void) => void {
  const moved = useRef<{ el: EventTarget | null; at: number }>({ el: null, at: 0 });
  useEffect(() => {
    if (!isWebKitEngine()) return;
    const onScroll = (e: Event) => {
      if (e.target === scrollerRef.current) moved.current = { el: e.target, at: performance.now() };
    };
    // Capture: a scroller's own scroll events do not bubble.
    const options = { capture: true, passive: true };
    document.addEventListener('scroll', onScroll, options);
    return () => document.removeEventListener('scroll', onScroll, options);
  }, [scrollerRef]);

  return useCallback(
    (change) => {
      const scroller = scrollerRef.current;
      const { el, at } = moved.current;
      if (!scroller || el !== scroller || performance.now() - at > STILL_MOVING_MS) {
        change();
        return;
      }
      scroller.scrollTo({ top: scroller.scrollTop, behavior: 'instant' });
      requestAnimationFrame(() => requestAnimationFrame(change));
    },
    [scrollerRef],
  );
}
