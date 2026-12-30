/**
 * The jumps that glide ask for it here, by name: no stylesheet makes a scroller
 * smooth. One that did would also glide after the caret in the editors, whose
 * own scrolling expects to have arrived (#398), and a scroller removed
 * mid-glide stays registered as animating in WebKit for good (#432).
 *
 * Smooth scrolls that say where they are headed. A smooth scroll reads as
 * somewhere in between until it ends, and the browser does not say where it
 * will stop; Back and Forward need that place (useNavHistory), so a jump that
 * scrolls smoothly announces it on the scroller first.
 */

/** Dispatched on the scroller (not bubbling) just before it scrolls. */
export const SMOOTH_SCROLL_EVENT = 'mdr-smooth-scroll';

export interface SmoothScrollDetail {
  /** Where the scroll will stop, within what the scroller can reach. */
  top: number;
}

/** Tells whoever listens that `scroller` is about to scroll smoothly to
 *  `top`, returning that place within what it can reach. */
function announce(scroller: HTMLElement, top: number): number {
  const reach = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  const landing = Math.min(Math.max(0, top), reach);
  scroller.dispatchEvent(
    new CustomEvent<SmoothScrollDetail>(SMOOTH_SCROLL_EVENT, { detail: { top: landing } }),
  );
  return landing;
}

/** Scrolls `scroller` smoothly to `top`. */
export function smoothScrollTo(scroller: HTMLElement, top: number): void {
  scroller.scrollTo({ top: announce(scroller, top), behavior: 'smooth' });
}

/** Scrolls `el` smoothly to the top or the middle of `scroller`, its scroll
 *  container, with `scrollIntoView`, which also brings it into view sideways
 *  (a match in a wide table). The place announced can be a few pixels from
 *  where the browser stops (scroll padding). */
export function smoothScrollIntoView(
  scroller: HTMLElement,
  el: Element,
  block: 'start' | 'center',
): void {
  const r = el.getBoundingClientRect();
  const sc = scroller.getBoundingClientRect();
  // The browser keeps clear of the scroller's scroll padding (the page
  // notice's cover), so the landing does too.
  const pad = parseFloat(getComputedStyle(scroller).scrollPaddingTop) || 0;
  const offset =
    block === 'start'
      ? pad + (parseFloat(getComputedStyle(el).scrollMarginTop) || 0)
      : pad + (sc.height - pad) / 2 - r.height / 2;
  announce(scroller, scroller.scrollTop + r.top - sc.top - offset);
  el.scrollIntoView({ behavior: 'smooth', block });
}
