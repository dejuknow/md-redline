/** How long the go-to-line flash shows, matching its CSS animation. */
export const LINE_JUMP_FLASH_MS = 1600;

/** Frames the scroller must hold still before the flash starts. */
const STILL_FRAMES = 3;
/** A scroll that has not moved by this many frames is not coming. */
const START_FRAMES = 8;
/** The flash starts by then even if the scroller never settles. */
const SETTLE_CAP_MS = 1500;

let pending: { el: Element; timer?: ReturnType<typeof setTimeout>; raf?: number } | null = null;

function clearPending() {
  if (!pending) return;
  if (pending.timer !== undefined) clearTimeout(pending.timer);
  if (pending.raf !== undefined) cancelAnimationFrame(pending.raf);
  pending.el.classList.remove('line-jump-flash');
  pending = null;
}

/**
 * Tints the block or row a go-to-line jump landed on, so the eye finds it,
 * then takes the tint away. With `scroller`, the tint waits for the jump's
 * smooth scroll to settle, so it is not spent while the page still moves.
 * A new jump ends the previous flash first. The rendered viewer can rebuild
 * its HTML mid-flash, which only ends it early.
 */
export function flashLineJumpTarget(el: Element, scroller?: HTMLElement | null): void {
  clearPending();
  const entry: NonNullable<typeof pending> = { el };
  pending = entry;

  const start = () => {
    entry.raf = undefined;
    el.classList.add('line-jump-flash');
    entry.timer = setTimeout(() => {
      el.classList.remove('line-jump-flash');
      if (pending === entry) pending = null;
    }, LINE_JUMP_FLASH_MS);
  };

  if (!scroller) {
    start();
    return;
  }
  const began = performance.now();
  let last = scroller.scrollTop;
  let moved = false;
  let still = 0;
  let frames = 0;
  const tick = () => {
    frames++;
    const top = scroller.scrollTop;
    if (top === last) still++;
    else {
      moved = true;
      still = 0;
    }
    last = top;
    const settled = moved ? still >= STILL_FRAMES : frames >= START_FRAMES;
    if (settled || performance.now() - began > SETTLE_CAP_MS) start();
    else entry.raf = requestAnimationFrame(tick);
  };
  entry.raf = requestAnimationFrame(tick);
}
