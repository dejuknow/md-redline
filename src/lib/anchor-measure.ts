import { pendingSelectionRanges, visibleRects } from './selection-mark';

const ANCHOR_SELECTOR = '[data-comment-ids], [data-draft-ids]';
const COMPOSER_SELECTOR = '[data-composer-anchor]';

/**
 * The ids an element answers for: its comments and any drafts. A draft on a
 * diagram label shares the SVG <text> with comments, so its ids ride in
 * data-draft-ids rather than data-comment-ids. The pending selection is not
 * an id: it is measured on its own by measureComposerAnchorWithin, so a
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

/** Where an anchor starts: its topmost mark's top and that mark's left edge. */
export interface AnchorPosition {
  top: number;
  left: number;
}

/**
 * Left edge of where an element's text starts: the first line box of an
 * inline mark that wraps (the union box's left is the column's edge), else the
 * element's box.
 */
function startLeft(el: Element): number {
  const first = el.getClientRects()[0];
  return (first ?? el.getBoundingClientRect()).left;
}

/**
 * Folds one mark into an anchor's position: the top is the topmost mark's
 * (exact, as before), and the left is the leftmost of the marks on that line
 * (tops equal to the whole pixel), which is where the anchor starts.
 */
function foldMark(prev: AnchorPosition | undefined, top: number, left: number): AnchorPosition {
  if (prev === undefined) return { top, left };
  const line = Math.round(top) - Math.round(prev.top);
  if (line < 0) return { top, left };
  if (line > 0) return prev;
  const next = { top: Math.min(top, prev.top), left: Math.min(left, prev.left) };
  return next.top === prev.top && next.left === prev.left ? prev : next;
}

/**
 * Page-relative variant: measures painted marks against an element that
 * scrolls together with them, so no scrollTop term is needed. Used by the
 * margin layer now that it lives inside the page. Each id maps to where its
 * anchor starts (topmost mark's top, and that line's leftmost mark's left), so
 * the margin can order anchors on the same line by where they start.
 */
export function measureAnchorPositionsWithin(scope: HTMLElement): Map<string, AnchorPosition> {
  const scopeRect = scope.getBoundingClientRect();
  const positions = new Map<string, AnchorPosition>();
  for (const el of scope.querySelectorAll<HTMLElement>(ANCHOR_SELECTOR)) {
    const ids = idsOf(el);
    const top = el.getBoundingClientRect().top - scopeRect.top;
    const left = startLeft(el) - scopeRect.left;
    for (const id of ids) positions.set(id, foldMark(positions.get(id), top, left));
  }
  return positions;
}

/**
 * Page-relative start of the pending selection as painted (the composer's
 * anchor: the topmost line's top and that line's leftmost left), or undefined
 * when none is painted. The selection is painted as highlight ranges, or as
 * marks where the browser cannot paint highlights; a diagram label carries
 * the composer-anchor attribute either way. Kept apart from the comment map
 * on purpose: comment ids are arbitrary strings.
 */
export function measureComposerAnchorWithin(scope: HTMLElement): AnchorPosition | undefined {
  const scopeRect = scope.getBoundingClientRect();
  let position: AnchorPosition | undefined;
  for (const el of scope.querySelectorAll<HTMLElement>(COMPOSER_SELECTOR)) {
    const top = el.getBoundingClientRect().top - scopeRect.top;
    position = foldMark(position, top, startLeft(el) - scopeRect.left);
  }
  for (const range of pendingSelectionRanges(scope)) {
    const first = visibleRects(range)[0];
    if (!first) continue;
    position = foldMark(position, first.top - scopeRect.top, first.left - scopeRect.left);
  }
  return position;
}

/** The box around a selection, by the edges a popover is placed from. */
export interface SelectionBox {
  top: number;
  bottom: number;
  left: number;
}

/**
 * Viewport box of the pending selection as painted: around its highlight
 * ranges' lines and its composer-anchor elements, or null when none is painted.
 */
export function composerAnchorViewportBox(scope: Element): SelectionBox | null {
  let box: SelectionBox | null = null;
  const add = ({ top, bottom, left }: SelectionBox) => {
    box = box
      ? {
          top: Math.min(box.top, top),
          bottom: Math.max(box.bottom, bottom),
          left: Math.min(box.left, left),
        }
      : { top, bottom, left };
  };
  for (const el of scope.querySelectorAll(COMPOSER_SELECTOR)) add(el.getBoundingClientRect());
  for (const range of pendingSelectionRanges(scope)) visibleRects(range).forEach(add);
  return box;
}

/**
 * Viewport top of the pending selection as painted: the topmost of its
 * highlight ranges' first lines and its composer-anchor elements, or null when
 * none is painted.
 */
export function composerAnchorViewportTop(scope: Element): number | null {
  let top: number | null = null;
  for (const el of scope.querySelectorAll(COMPOSER_SELECTOR)) {
    const t = el.getBoundingClientRect().top;
    if (top === null || t < top) top = t;
  }
  for (const range of pendingSelectionRanges(scope)) {
    const first = visibleRects(range)[0];
    if (first && (top === null || first.top < top)) top = first.top;
  }
  return top;
}
