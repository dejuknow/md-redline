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
}

/** Height of the document page inside the scroll container. */
export function pageHeightOf(scrollEl: HTMLElement): number {
  return (
    scrollEl.querySelector<HTMLElement>('[data-doc-page]')?.getBoundingClientRect().height ?? 0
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
  for (const el of proseEl.querySelectorAll<HTMLElement>('[data-src-start]')) {
    const r = el.getBoundingClientRect();
    const start = Number(el.dataset.srcStart);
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
  };
}

export function applyRenderedAnchor(
  scrollEl: HTMLElement,
  proseEl: HTMLElement,
  anchor: ScrollAnchor,
): void {
  if (Math.abs(pageHeightOf(scrollEl) - anchor.pageHeight) < 0.5) {
    const prev = scrollEl.style.scrollBehavior;
    scrollEl.style.scrollBehavior = 'auto';
    scrollEl.scrollTop = anchor.scrollTop;
    scrollEl.style.scrollBehavior = prev;
    return;
  }
  let best: HTMLElement | null = null;
  let bestSpan = Infinity;
  let fallback: HTMLElement | null = null;
  for (const el of proseEl.querySelectorAll<HTMLElement>('[data-src-start]')) {
    const s = Number(el.dataset.srcStart);
    const e = Number(el.dataset.srcEnd);
    if (s <= anchor.cleanPos && anchor.cleanPos < e && e - s < bestSpan) {
      best = el;
      bestSpan = e - s;
    } else if (!best && s >= anchor.cleanPos && !fallback) {
      fallback = el;
    }
  }
  const target = best ?? fallback;
  if (!target) return;
  const prev = scrollEl.style.scrollBehavior;
  scrollEl.style.scrollBehavior = 'auto';
  scrollEl.scrollTop +=
    target.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top - anchor.offset;
  scrollEl.style.scrollBehavior = prev;
}
