import { COMPOSER_SLOT_ID } from './margin-layout';

const ANCHOR_SELECTOR = '[data-comment-ids], [data-draft-ids], [data-composer-anchor]';

/**
 * The ids an element answers for: its comments, any drafts, and the composer
 * slot when it paints the pending selection. A draft on a
 * diagram label shares the SVG <text> with comments, so its ids ride in
 * data-draft-ids rather than data-comment-ids.
 */
function idsOf(el: HTMLElement): string[] {
  const composer = el.dataset.composerAnchor !== undefined ? [COMPOSER_SLOT_ID] : [];
  const comments = el.dataset.commentIds?.split(',') ?? [];
  const drafts = el.dataset.draftIds?.split(',') ?? [];
  return [...comments, ...drafts, ...composer];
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
