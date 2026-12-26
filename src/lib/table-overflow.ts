/**
 * Pure overflow arithmetic for a horizontally-scrollable table viewport.
 * Returns whether the content overflows and which edge fade to show. The 1px
 * slack on every comparison absorbs sub-pixel layout rounding so a table that
 * fits exactly doesn't flicker a fade cue. Extracted and exported because
 * jsdom can't measure real layout (scrollWidth/clientWidth are 0), so the DOM
 * wiring below stays browser-only while this arithmetic stays unit-testable.
 */
export function computeTableOverflow(
  scrollWidth: number,
  clientWidth: number,
  scrollLeft: number,
): { overflowing: boolean; overflowStart: boolean; overflowEnd: boolean } {
  const max = scrollWidth - clientWidth;
  const overflowing = max > 1;
  return {
    overflowing,
    // Content is hidden to the left (fade the start edge) once scrolled away
    // from 0; hidden to the right (fade the end edge) until scrolled to max.
    overflowStart: overflowing && scrollLeft > 1,
    overflowEnd: overflowing && scrollLeft < max - 1,
  };
}

/**
 * Keeps a wrapped table's edge fades (`data-overflow-start` and `-end` on the
 * `.table-scroll` host) on the sides that have more to scroll to, as it is
 * scrolled or resized. `onUpdate` hears whether it overflows at all. Returns
 * what stops it, or null for a host with no viewport in it.
 */
export function watchTableOverflow(
  host: HTMLElement,
  onUpdate?: (overflowing: boolean) => void,
): (() => void) | null {
  const viewport = host.querySelector<HTMLElement>('.table-scroll__viewport');
  if (!viewport) return null;
  const update = () => {
    const { overflowing, overflowStart, overflowEnd } = computeTableOverflow(
      viewport.scrollWidth,
      viewport.clientWidth,
      viewport.scrollLeft,
    );
    host.toggleAttribute('data-overflow-start', overflowStart);
    host.toggleAttribute('data-overflow-end', overflowEnd);
    onUpdate?.(overflowing);
  };
  update();
  viewport.addEventListener('scroll', update, { passive: true });
  const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
  ro?.observe(viewport);
  // An edit can widen the table and leave its viewport as it was.
  const table = viewport.querySelector('table');
  if (table) ro?.observe(table);
  return () => {
    viewport.removeEventListener('scroll', update);
    ro?.disconnect();
  };
}

const watched = new WeakMap<HTMLElement, Array<() => void>>();

/** Watches the tables in a block the editor draws, in place of those watched
 *  there before: an edit can have drawn it again. */
export function watchTablesIn(root: HTMLElement): void {
  stopWatchingTables(root);
  const stops = [...root.querySelectorAll<HTMLElement>('.table-scroll')].map((host) =>
    watchTableOverflow(host),
  );
  watched.set(
    root,
    stops.filter((stop) => stop !== null),
  );
}

export function stopWatchingTables(root: HTMLElement): void {
  for (const stop of watched.get(root) ?? []) stop();
  watched.delete(root);
}
