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
