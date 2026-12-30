import type { RefObject } from 'react';
import { StateEffect } from '@codemirror/state';
import { EditorView, ViewPlugin } from '@codemirror/view';
import { pageCoverFor } from '../lib/pageCover';
import { ACTIVE_MATCH } from '../lib/search-highlight';
import { smoothScrollTo } from '../lib/smooth-scroll';
import { blockWidgetsField } from './blockWidgets';
import { drawnTop, headingElement, type EditorHeading } from './headings';
import { scrollerFor } from './scroller';

/**
 * A jump to a heading (the outline, the section label), to a comment (its
 * card) or to a match of the search: it glides there and lands as the reading view does. The editor only
 * guesses at the height of lines it has not drawn, and places what is in a
 * table or a block of raw HTML at the block's top. So it goes to a little short
 * of the place at once, where the lines on the way are drawn, and glides from
 * there by the element's own box.
 */
interface Jump {
  pos: number;
  /** What draws it, or null while it is not on the page. */
  element(view: EditorView): Element | null;
  /** How far below the top of the page it lands, or null to leave the page
   *  where it is. `top` and `bottom` are where it is now, in a page `height`
   *  tall. */
  place(top: number, bottom: number, height: number, scrollEl: HTMLElement): number | null;
  /** CodeMirror's own scroll there, where nothing draws it. */
  plain: { y: 'start' | 'nearest' | 'center'; yMargin: number };
  /** Whether it is also brought into view in a table that scrolls sideways. */
  sideways?: boolean;
  /** Called where nothing draws it, CodeMirror having scrolled there. */
  onMissing?: () => void;
  /** Told of a jump that takes the page away from here. */
  onAway?: () => void;
}

/** How far it glides at the most. CodeMirror may draw no more than 500px over
 *  the screen. */
export const GLIDE = 400;

const jumpTo = StateEffect.define<Jump>();

function start(view: EditorView, jump: Jump): void {
  view.dispatch({
    effects: [jumpTo.of(jump), EditorView.scrollIntoView(jump.pos, jump.plain)],
  });
}

/** Puts `heading` `offset` below the top of the page. */
export function jumpToHeading(
  view: EditorView,
  { id, pos }: EditorHeading,
  offset: number,
  headingsOf: (view: EditorView) => readonly EditorHeading[],
): void {
  start(view, {
    pos,
    element: (v) => {
      const headings = headingsOf(v);
      const heading = headings.find((h) => h.id === id);
      return heading ? headingElement(v, headings, heading) : null;
    },
    // Below the page notice too, while one covers the page's top.
    place: (_top, _bottom, _height, scrollEl) => Math.max(offset, pageCoverFor(scrollEl)),
    plain: { y: 'start', yMargin: offset },
  });
}

/**
 * Reveals comment `id`, anchored at `pos`: one already on screen stays where it
 * is (and so does the caret), one off screen comes in by the nearest edge with
 * a margin, a third of the way down when it is below. The rendered view's rule
 * (MarkdownViewer's scrollToComment).
 */
export function jumpToComment(
  view: EditorView,
  id: string,
  pos: number,
  onAway?: () => void,
): void {
  const margin = 96;
  start(view, {
    pos,
    element: (v) =>
      [...v.contentDOM.querySelectorAll<HTMLElement>('[data-comment-ids]')].find((el) =>
        el.dataset.commentIds!.split(',').includes(id),
      ) ?? null,
    place: (top, bottom, height) => {
      if (top < margin) return margin;
      return bottom > height - margin ? height / 3 : null;
    },
    plain: { y: 'nearest', yMargin: margin },
    onAway,
  });
}

/** The table or other block drawn over the source at `pos`. */
function drawnBlock(view: EditorView, pos: number): Element | null {
  let el: Element | null = null;
  view.state.field(blockWidgetsField, false)?.between(pos, pos, (from) => {
    const { node, offset } = view.domAtPos(from);
    const at = node === view.contentDOM ? node.childNodes[offset] : null;
    if (at instanceof Element) el = at;
  });
  return el;
}

/** Puts change `index`, first drawn at `pos`, near the top of the page, as the
 *  diff in the reading view does (RenderedDiffView's scrollToChunk). A change
 *  inside a table has no mark of its own, and goes to the table, also when it
 *  goes on below. */
export function jumpToChange(view: EditorView, index: number, pos: number): void {
  start(view, {
    pos,
    element: (v) => {
      const mark = v.contentDOM.querySelector(`[data-chunk-index="${index}"]`);
      const block = drawnBlock(v, pos);
      if (!mark || !block) return mark ?? block;
      const markFirst = mark.compareDocumentPosition(block) & Node.DOCUMENT_POSITION_FOLLOWING;
      return markFirst ? mark : block;
    },
    place: (_top, _bottom, _height, scrollEl) => Math.max(40, pageCoverFor(scrollEl)),
    plain: { y: 'start', yMargin: 40 },
  });
}

/** Whether `el` is in a closed `<details>`: it has a box there all the same. */
function foldedAway(el: Element): boolean {
  for (let d = el.closest('details'); d; d = d.parentElement?.closest('details') ?? null)
    if (!d.open && el.closest('summary')?.parentElement !== d) return true;
  return false;
}

/**
 * Puts the search's active match, at `pos`, in the middle of the page, as the
 * reading view does (lib/smooth-scroll.ts). `onMissing` is told when nothing
 * shows it: it is in the source of a drawn block, or in a closed `<details>`.
 */
export function jumpToMatch(view: EditorView, pos: number, onMissing: () => void): void {
  start(view, {
    pos,
    element: (v) =>
      [...v.contentDOM.querySelectorAll(ACTIVE_MATCH)].find(
        (el) => el.getClientRects().length > 0 && !foldedAway(el),
      ) ?? null,
    place: (top, bottom, height, scrollEl) => {
      const cover = pageCoverFor(scrollEl);
      return cover + (height - cover) / 2 - (bottom - top) / 2;
    },
    plain: { y: 'center', yMargin: 5 },
    sideways: true,
    onMissing,
  });
}

/** Brings `el` into view in the table or the HTML's own code it is in, when
 *  that scrolls sideways. (The editor's own code: codeScroll.ts.) */
function revealSideways(el: Element): void {
  const box = el.closest('.cm-md-block .table-scroll__viewport, .cm-md-block pre');
  if (!box || box.scrollWidth <= box.clientWidth) return;
  const at = el.getBoundingClientRect();
  const view = box.getBoundingClientRect();
  const over = at.right - view.left - box.clientLeft - box.clientWidth;
  const under = at.left - view.left - box.clientLeft;
  // The nearest edge, as `scrollIntoView` does in the reading view.
  const left = under < 0 ? under : over > 0 ? Math.min(over, under) : 0;
  if (left) box.scrollBy({ left, behavior: 'smooth' });
}

const topOf = (el: Element, scrollEl: HTMLElement) =>
  drawnTop(el) - scrollEl.getBoundingClientRect().top;

/** After the scroll box of code (codeScroll.ts), which brings the place into
 *  view sideways first. */
export function jumps(scrollContainerRef: RefObject<HTMLElement | null> | undefined) {
  return ViewPlugin.define(
    (view) => ({
      jump: null as Jump | null,
      frame: 0,
      update(u) {
        for (const tr of u.transactions)
          for (const e of tr.effects) if (e.is(jumpTo)) this.jump = e.value;
      },
      /** Takes CodeMirror's own scroll over, once the place is drawn. */
      take(pos: number): boolean {
        const { jump } = this;
        this.jump = null;
        cancelAnimationFrame(this.frame);
        const scrollEl = scrollerFor(view.dom, scrollContainerRef);
        const el = jump?.pos === pos && jump.element(view);
        if (!el && jump?.pos === pos && jump.onMissing)
          this.frame = requestAnimationFrame(jump.onMissing);
        if (!el || !scrollEl) return false;
        if (jump.sideways) revealSideways(el);
        const top = topOf(el, scrollEl);
        const height = scrollEl.clientHeight;
        const place = jump.place(top, top + el.getBoundingClientRect().height, height, scrollEl);
        if (place === null) return true;
        // Within what the page can reach.
        const reach = Math.max(0, scrollEl.scrollHeight - height);
        const landing = Math.min(Math.max(0, scrollEl.scrollTop + top - place), reach);
        if (Math.abs(landing - scrollEl.scrollTop) >= height / 4) jump.onAway?.();
        const away = top - place;
        if (Math.abs(away) > GLIDE)
          scrollEl.scrollTo({
            top: scrollEl.scrollTop + away - Math.sign(away) * GLIDE,
            behavior: 'instant',
          });
        // Measured again, now that the lines on the way are drawn.
        this.frame = requestAnimationFrame(() => {
          const drawn = jump.element(view);
          if (drawn) smoothScrollTo(scrollEl, scrollEl.scrollTop + topOf(drawn, scrollEl) - place);
          else view.dispatch({ effects: EditorView.scrollIntoView(pos, jump.plain) });
        });
        return true;
      },
      destroy() {
        cancelAnimationFrame(this.frame);
      },
    }),
    {
      provide: (p) =>
        EditorView.scrollHandler.of((view, range) => view.plugin(p)?.take(range.head) ?? false),
    },
  );
}
