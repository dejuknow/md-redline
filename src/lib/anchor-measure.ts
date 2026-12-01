const ANCHOR_SELECTOR = '[data-comment-ids], [data-draft-ids]';
const COMPOSER_SELECTOR = '[data-composer-anchor]';

/**
 * The ids an element answers for: its comments and any drafts. A draft on a
 * diagram label shares the SVG <text> with comments, so its ids ride in
 * data-draft-ids rather than data-comment-ids. The pending selection is not
 * an id: it is measured on its own by measureComposerAnchorTopWithin, so a
 * comment whose id happens to match any name for it is never confused with it.
 */
function idsOf(el: HTMLElement): string[] {
  const comments = el.dataset.commentIds?.split(',') ?? [];
  const drafts = el.dataset.draftIds?.split(',') ?? [];
  return [...comments, ...drafts];
}

/**
 * One pass over painted highlight marks: map each comment id to the topmost
 * mark's offset in scroll-content pixels. Marks (including mermaid SVG text
 * highlights) carry data-comment-ids with comma-separated ids.
 */
export function measureAnchorTops(container: HTMLElement): Map<string, number> {
  const containerRect = container.getBoundingClientRect();
  const tops = new Map<string, number>();
  for (const el of container.querySelectorAll<HTMLElement>(ANCHOR_SELECTOR)) {
    const ids = idsOf(el);
    const top = el.getBoundingClientRect().top - containerRect.top + container.scrollTop;
    for (const id of ids) {
      const existing = tops.get(id);
      if (existing === undefined || top < existing) tops.set(id, top);
    }
  }
  return tops;
}

/**
 * Page-relative variant: measures painted marks against an element that
 * scrolls together with them, so no scrollTop term is needed. Used by the
 * margin layer now that it lives inside the page.
 */
export function measureAnchorTopsWithin(scope: HTMLElement): Map<string, number> {
  const scopeRect = scope.getBoundingClientRect();
  const tops = new Map<string, number>();
  for (const el of scope.querySelectorAll<HTMLElement>(ANCHOR_SELECTOR)) {
    const ids = idsOf(el);
    const top = el.getBoundingClientRect().top - scopeRect.top;
    for (const id of ids) {
      const existing = tops.get(id);
      if (existing === undefined || top < existing) tops.set(id, top);
    }
  }
  return tops;
}

/**
 * Page-relative top of the pending selection's topmost painted mark (the
 * composer's anchor), or undefined when none is painted. Kept apart from the
 * comment map on purpose: comment ids are arbitrary strings.
 */
export function measureComposerAnchorTopWithin(scope: HTMLElement): number | undefined {
  const scopeRect = scope.getBoundingClientRect();
  let top: number | undefined;
  for (const el of scope.querySelectorAll<HTMLElement>(COMPOSER_SELECTOR)) {
    const t = el.getBoundingClientRect().top - scopeRect.top;
    if (top === undefined || t < top) top = t;
  }
  return top;
}
