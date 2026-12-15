/**
 * How many pixels at the top of a scroller the page notice covers. The notice
 * gives that scroller as much room (see PageNotice's `usePageRoom`), and a
 * jump that lands its target at the top adds it to its offset, so nothing
 * lands under the bar. Saved scroll offsets leave it out, so a position kept
 * while the bar showed lands in the same place once it is gone.
 *
 * Tied to the scroller it was given for: the Critique deck's scroller can have
 * the room while the document's has none.
 */
let current: { el: Element; px: number } | null = null;

/** The cover over `node`'s scroller: `node` is the scroller or inside it. */
export function pageCoverFor(node: Element | null | undefined): number {
  if (!current || !node) return 0;
  return current.el === node || current.el.contains(node) ? current.px : 0;
}

/**
 * A scroll offset of `el` in the document's own terms, the room left out:
 * what saved places store. The very top stays 0 and lands at the very top
 * again (`scrollTopFor`), so a document left at its start comes back with its
 * first lines below the bar. Partway into the room it is negative.
 */
export function documentTop(el: Element, scrollTop = el.scrollTop): number {
  return scrollTop <= 0 ? 0 : scrollTop - pageCoverFor(el);
}

/** Where a saved document offset (`documentTop`) lands in `el` now. */
export function scrollTopFor(el: Element, top: number): number {
  return top === 0 ? 0 : Math.max(0, top + pageCoverFor(el));
}

export function setPageCover(el: Element, px: number): void {
  if (px > 0) current = { el, px };
  else if (current?.el === el) current = null;
}
