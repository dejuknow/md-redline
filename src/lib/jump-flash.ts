/** How long the go-to-line flash shows, matching its CSS animation. */
export const LINE_JUMP_FLASH_MS = 1600;

let flashed: { el: Element; timer: ReturnType<typeof setTimeout> } | null = null;

/**
 * Tints the block or row a go-to-line jump landed on, so the eye finds it,
 * then takes the tint away. A new jump ends the previous flash first. The
 * rendered viewer can rebuild its HTML mid-flash, which only ends it early.
 */
export function flashLineJumpTarget(el: Element): void {
  if (flashed) {
    clearTimeout(flashed.timer);
    flashed.el.classList.remove('line-jump-flash');
  }
  // Restart the animation when the same element is flashed twice in a row.
  el.classList.remove('line-jump-flash');
  void (el as HTMLElement).offsetWidth;
  el.classList.add('line-jump-flash');
  const timer = setTimeout(() => {
    el.classList.remove('line-jump-flash');
    if (flashed?.el === el) flashed = null;
  }, LINE_JUMP_FLASH_MS);
  flashed = { el, timer };
}
