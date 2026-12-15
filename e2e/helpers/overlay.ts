import type { Locator } from '@playwright/test';

/**
 * Waits until a dialog element has finished its own entrance animation and
 * nothing inside it is scrolling. Its backdrop, a sibling, is not watched.
 *
 * Every `.overflow-y-auto` element scrolls smoothly (index.css). Clicking a
 * control in a dialog while the dialog is still popping in makes Playwright
 * scroll that control into view, and the dialog's pane then animates the
 * scroll. Closing the dialog before that animation ends trips a WebKit bug:
 * the removed pane stays registered as animating, so for the rest of the page
 * the browser's UI thread syncs with every rendering update. On a slow CI
 * runner that sync times out on every frame, Playwright's commands stall, and
 * the test hangs (#424). Call this before acting in a dialog and again before
 * closing it.
 */
export async function waitForOverlayToSettle(overlay: Locator) {
  await overlay.evaluate(async (root) => {
    const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    const maxFrames = 300;

    // Paused and infinite animations never finish, so only running, finite
    // ones are waited on, and never for longer than the frame budget.
    const entering = root
      .getAnimations({ subtree: true })
      .filter(
        (a) => a.playState === 'running' && a.effect?.getComputedTiming().endTime !== Infinity,
      );
    let frames = 0;
    while (entering.some((a) => a.playState === 'running')) {
      if (++frames > maxFrames) throw new Error('the overlay is still animating');
      await nextFrame();
    }

    const scrollers = [root, ...Array.from(root.querySelectorAll('*'))].filter(
      (el) => el.scrollHeight > el.clientHeight || el.scrollWidth > el.clientWidth,
    );
    const positions = () => scrollers.map((el) => `${el.scrollTop},${el.scrollLeft}`).join('|');
    let last = positions();
    for (let still = 0; still < 5; ) {
      if (++frames > maxFrames) throw new Error('the overlay is still scrolling');
      await nextFrame();
      const now = positions();
      still = now === last ? still + 1 : 0;
      last = now;
    }
  });
}
