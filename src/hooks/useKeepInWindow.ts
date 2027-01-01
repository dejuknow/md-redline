import { useLayoutEffect, type RefObject } from 'react';

/** Keeps a popup this far from the window's edges. */
const VIEWPORT_MARGIN = 8;

/**
 * Nudges an open popup sideways back inside the window when where it hangs puts
 * it past an edge, and again whenever the window, the popup or what it hangs
 * from changes size while it is open.
 */
export function useKeepInWindow(
  open: boolean,
  popupRef: RefObject<HTMLElement | null>,
  anchorRef: RefObject<HTMLElement | null>,
): void {
  useLayoutEffect(() => {
    const el = popupRef.current;
    if (!open || !el) return;
    const place = () => {
      el.style.transform = '';
      const r = el.getBoundingClientRect();
      const maxRight = window.innerWidth - VIEWPORT_MARGIN;
      const dx =
        r.left < VIEWPORT_MARGIN
          ? VIEWPORT_MARGIN - r.left
          : r.right > maxRight
            ? maxRight - r.right
            : 0;
      if (dx !== 0) el.style.transform = `translateX(${dx}px)`;
    };
    place();
    window.addEventListener('resize', place);
    // What it hangs from can move under it with no window resize.
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(place);
    if (observer) {
      observer.observe(el);
      if (el.offsetParent) observer.observe(el.offsetParent);
      if (anchorRef.current) observer.observe(anchorRef.current);
    }
    return () => {
      window.removeEventListener('resize', place);
      observer?.disconnect();
    };
  }, [open, popupRef, anchorRef]);
}
