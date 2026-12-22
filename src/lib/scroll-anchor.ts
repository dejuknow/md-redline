/**
 * Keeping the reader's place across the reading/edit toggle. Both views know
 * where each block came from in the clean markdown (the pipeline stamps
 * `data-src-start` on rendered blocks; the editor maps its lines through the
 * marker layer), so the block at the top of the viewport and its pixel offset
 * travel across the switch.
 */
export interface ScrollAnchor {
  /** Clean-markdown offset of the block at the top of the viewport. */
  cleanPos: number;
  /** Pixels from the scroll container's top edge to that block's top. */
  offset: number;
  /** The container's scrollTop in the view that captured the anchor. With
   *  both views laid out to the same rhythm it is a near-exact first guess
   *  for the other view, which spares the reader a visible correction. */
  scrollTop: number;
  /** Height of the captured view's content, so the other view can reserve
   *  that much room before it has measured itself. */
  contentHeight: number;
  /** Height of the document page (`[data-doc-page]`) in the captured view.
   *  The two views lay the document out identically, so when the other
   *  view's page comes out the same height, `scrollTop` is exact by
   *  construction and beats any block-based correction: a block's measured
   *  top can differ by a fraction between a rendered wrapper and an editor
   *  widget, and correcting for that would move the reader off the offset
   *  they had. */
  pageHeight: number;
  /** The document page's top relative to the container's top edge, to the
   *  fraction of a pixel. `scrollTop` alone cannot carry the place: at a page
   *  zoom (the desktop app runs at 125%) a trackpad leaves the container
   *  between whole CSS pixels, `scrollTop` reads that rounded and writes it
   *  rounded again, and the page lands up to a pixel off where it was. */
  pageTop?: number;
}

/** Height of the document page inside the scroll container. */
export function pageHeightOf(scrollEl: HTMLElement): number {
  return (
    scrollEl.querySelector<HTMLElement>('[data-doc-page]')?.getBoundingClientRect().height ?? 0
  );
}

/** The document page's top relative to the container's top edge. */
export function pageTopOf(scrollEl: HTMLElement): number | null {
  const page = scrollEl.querySelector<HTMLElement>('[data-doc-page]');
  if (!page) return null;
  return page.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top;
}

/**
 * Put the container back on the captured scroll offset, to the fraction of
 * a pixel. Under a page zoom (the desktop app runs at 125%) a trackpad
 * leaves the container between whole CSS pixels, but `scrollTop` reads that
 * rounded and writes only whole pixels, snapped down to the zoomed grid, so
 * writing it back put the page a device pixel or two off where the reader
 * had it: every line jumped on the switch (#460).
 *
 * The exact offset is worked out from the page's captured top instead: at
 * offset 0 (always exact) the page's top is its place in the content, and
 * the captured top is that much less the offset. `scrollTo` takes fractions,
 * snapping down to the grid, so it is aimed a hair past the offset: far less
 * than a grid step, enough that rounding error never lands it a step short.
 * `scrollTop` reads at most a pixel past the offset, so one that disagrees
 * by more means the page sits differently in this view; `scrollTop` stands
 * then. Scrolls here are instant whatever the container's own behavior.
 */
export function restoreScrollTop(scrollEl: HTMLElement, anchor: ScrollAnchor): void {
  const { pageTop } = anchor;
  if (pageTop === undefined) {
    const prev = scrollEl.style.scrollBehavior;
    scrollEl.style.scrollBehavior = 'auto';
    scrollEl.scrollTop = anchor.scrollTop;
    scrollEl.style.scrollBehavior = prev;
  } else {
    scrollToExact(scrollEl, () => pageTopOf(scrollEl), pageTop, anchor.scrollTop, 1);
  }
}

/**
 * Scrolls the container so that the top `topOf` measures (something in the
 * content, relative to the container's top edge) comes out at `want`, to the
 * fraction of a pixel, as `restoreScrollTop` does for the page: at offset 0
 * (always exact) `topOf` gives its place in the content, and `scrollTo` is
 * aimed a hair past that less `want`. `fallback` is the offset written when
 * there is nothing to measure, or when the exact offset is `maxGap` or more
 * away from it (the place sits differently in this view). Scrolls here are
 * instant whatever the container's own behavior. True when it scrolled to the
 * exact offset.
 *
 * An offset between two grid steps cannot be reached, and snapping down can
 * leave the page most of a step short (a device pixel or two). The step is
 * not known here, but the shortfall is: aimed again that far past the
 * offset, a container that snaps down lands on the next step only when that
 * one is nearer, and the nearer of the two landings is kept.
 */
export function scrollToExact(
  scrollEl: HTMLElement,
  topOf: () => number | null,
  want: number,
  fallback: number,
  maxGap = Infinity,
): boolean {
  const prev = scrollEl.style.scrollBehavior;
  scrollEl.style.scrollBehavior = 'auto';
  scrollEl.scrollTop = 0;
  const origin = topOf();
  const exact = origin === null ? NaN : origin - want;
  const ok = Math.abs(exact - fallback) < maxGap;
  if (ok) {
    scrollEl.scrollTo(0, exact + 0.01);
    const short = (topOf() ?? want) - want;
    if (short > 0.02 && short < 2) {
      scrollEl.scrollTo(0, exact + short + 0.01);
      // An engine that snaps to the nearest step (Chromium) was already
      // there, and the second aim overshoots: the first landing stands.
      if (Math.abs((topOf() ?? want) - want) > short) scrollEl.scrollTo(0, exact + 0.01);
    }
  } else scrollEl.scrollTop = fallback;
  scrollEl.style.scrollBehavior = prev;
  return ok;
}

/** Every rendered block with a place in the source, and that place. A
 *  diagram's error box keeps its own under another name (keepJumpRange). */
function placedBlocks(proseEl: HTMLElement): { el: HTMLElement; start: number; end: number }[] {
  return Array.from(
    proseEl.querySelectorAll<HTMLElement>('[data-src-start], [data-jump-start]'),
    (el) => ({
      el,
      start: Number(el.dataset.srcStart ?? el.dataset.jumpStart),
      end: Number(el.dataset.srcEnd ?? el.dataset.jumpEnd),
    }),
  );
}

/** The rendered block straddling the container's top edge, or the first one
 *  below it. Nested blocks (a list item inside its list) win over their
 *  containers because they start later in the source. */
export function captureRenderedAnchor(
  scrollEl: HTMLElement,
  proseEl: HTMLElement,
): ScrollAnchor | null {
  const top = scrollEl.getBoundingClientRect().top;
  let straddling: { el: HTMLElement; start: number; top: number } | null = null;
  let below: { el: HTMLElement; start: number; top: number } | null = null;
  for (const { el, start } of placedBlocks(proseEl)) {
    const r = el.getBoundingClientRect();
    if (r.bottom <= top) continue;
    if (r.top <= top + 1) {
      if (!straddling || start > straddling.start) straddling = { el, start, top: r.top };
    } else if (!below || r.top < below.top) {
      below = { el, start, top: r.top };
    }
  }
  const pick = straddling ?? below;
  if (!pick) return null;
  return {
    cleanPos: pick.start,
    offset: pick.top - top,
    scrollTop: scrollEl.scrollTop,
    contentHeight: proseEl.getBoundingClientRect().height,
    pageHeight: pageHeightOf(scrollEl),
    pageTop: pageTopOf(scrollEl) ?? undefined,
  };
}

export function applyRenderedAnchor(
  scrollEl: HTMLElement,
  proseEl: HTMLElement,
  anchor: ScrollAnchor,
): void {
  if (Math.abs(pageHeightOf(scrollEl) - anchor.pageHeight) < 0.5) {
    restoreScrollTop(scrollEl, anchor);
    return;
  }
  let best: HTMLElement | null = null;
  let bestSpan = Infinity;
  let fallback: HTMLElement | null = null;
  for (const { el, start: s, end: e } of placedBlocks(proseEl)) {
    if (s <= anchor.cleanPos && anchor.cleanPos < e && e - s < bestSpan) {
      best = el;
      bestSpan = e - s;
    } else if (!best && s >= anchor.cleanPos && !fallback) {
      fallback = el;
    }
  }
  const target = best ?? fallback;
  if (!target) return;
  // To the fraction of a pixel: a whole-pixel write snaps to a page zoom's
  // grid and moved every line on the switch. The two ways of working out the
  // offset agree to within rounding; when they do not (a block with no
  // layout reads the same top at every offset), the relative one stands.
  const topOf = () => target.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top;
  scrollToExact(scrollEl, topOf, anchor.offset, scrollEl.scrollTop + topOf() - anchor.offset, 2);
}
