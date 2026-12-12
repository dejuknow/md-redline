import type { RefObject } from 'react';

/**
 * The document's scroll container, in either view, as the editor inside it
 * finds it at mount. A view switch or a reload mounts a new scroller in the
 * same commit as the editor, and React attaches an ancestor's ref only after
 * its children's layout effects have run, so the host's ref is still empty
 * when the editor positions itself. The editor's own host is in the page by
 * then, so the scroller is looked up from it; the ref is the fallback for a
 * host outside a marked scroller.
 */
export function scrollerFor(
  host: Element | null,
  ref: RefObject<HTMLElement | null> | undefined,
): HTMLElement | null {
  return host?.closest<HTMLElement>('[data-doc-scroller]') ?? ref?.current ?? null;
}

/**
 * The scroller's own scroll-behavior while restores hold it at 'auto'. Held
 * per scroller with a count, so a second mount (React's dev-mode double
 * mount) that starts while the first still holds it never mistakes 'auto'
 * for the original; the last owner to let go puts the real value back.
 */
const autoScrollHolds = new WeakMap<HTMLElement, { original: string; owners: number }>();

/** Sets `scrollEl` to instant scrolling until the returned release runs
 *  (once; later calls do nothing). */
export function holdAutoScroll(scrollEl: HTMLElement): () => void {
  let hold = autoScrollHolds.get(scrollEl);
  if (!hold) {
    hold = { original: scrollEl.style.scrollBehavior, owners: 0 };
    autoScrollHolds.set(scrollEl, hold);
  }
  hold.owners += 1;
  scrollEl.style.scrollBehavior = 'auto';
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const h = autoScrollHolds.get(scrollEl);
    if (!h) return;
    h.owners -= 1;
    if (h.owners <= 0) {
      scrollEl.style.scrollBehavior = h.original;
      autoScrollHolds.delete(scrollEl);
    }
  };
}
