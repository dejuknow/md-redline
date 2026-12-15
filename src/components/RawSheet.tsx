import type { ReactNode, RefObject } from 'react';

/**
 * Where the raw view is looking, so the other surface (the source editor or
 * the rendered view) can open at the same place. `exact` means the diff
 * overlay was not drawn, so `scrollTop` is valid in the other surface.
 */
export interface RawPlace {
  scrollTop: number;
  line: number;
  offset: number;
  exact: boolean;
}

interface RawSheetProps {
  /** Attached to the scrolling element, for App-level scroll hooks. The
   *  element is also marked `data-doc-scroller`, which the editors look up
   *  from their own host at mount (see scrollerFor). */
  scrollRef: RefObject<HTMLDivElement | null>;
  /** Drawn over the view beside the scroller, such as the diff strip. */
  overlay?: ReactNode;
  children: ReactNode;
}

/**
 * The canvas, scroller and doc sheet shared by the read-only raw view and the
 * source editor. The scroller is transparent canvas with a small gutter; the
 * text lives on a full-width doc-sheet. The outer wrapper is relative so an
 * overlay can pin to the view's edge, and flex-1 min-h-0 (not h-full) so it
 * shrinks to fill the space below the panel toolbar.
 */
export function RawSheet({ scrollRef, overlay, children }: RawSheetProps) {
  return (
    <div className="raw-view relative flex flex-col flex-1 min-h-0">
      <div
        ref={scrollRef}
        data-doc-scroller
        className="flex-1 overflow-y-auto [scrollbar-gutter:stable] px-3 pt-3"
      >
        <div className="doc-sheet bg-surface min-h-full px-8 pt-4 pb-[50vh] lg:px-12 xl:px-16">
          {children}
        </div>
      </div>
      {overlay}
    </div>
  );
}
