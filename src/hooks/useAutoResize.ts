import { useCallback, useLayoutEffect, type RefObject } from 'react';

// Where the engine can size a textarea to its own content, it does: it sees
// what is drawn, not just the value React holds. Measuring scrollHeight after
// each value change misses text that wraps with no change to the value, such
// as macOS inline predictions in WebKit, which draw the rest of a word after
// the caret and push it onto a second line. The textarea then stayed one line
// tall with that line clipped by overflow-hidden.
const fitsContentNatively =
  typeof CSS !== 'undefined' &&
  typeof CSS.supports === 'function' &&
  CSS.supports('field-sizing', 'content');

/**
 * Auto-resizes a textarea to fit its content.
 * Call `trigger` after programmatic value changes (e.g. template insert).
 * With `enabled` false the textarea keeps whatever height it is given; turning
 * it back on fits the content again before paint.
 */
export function useAutoResize(
  ref: RefObject<HTMLTextAreaElement | null>,
  value: string,
  enabled = true,
) {
  const resize = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    if (fitsContentNatively) {
      el.style.removeProperty('height');
      el.style.setProperty('field-sizing', 'content');
      return;
    }
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [ref]);

  // A layout effect, so the new height lands before paint and before any
  // layout effect declared after this hook measures the surrounding surface.
  useLayoutEffect(() => {
    if (fitsContentNatively || !enabled) return;
    resize();
  }, [value, resize, enabled]);

  // The native path runs on every render: two style writes, no measuring. A
  // textarea remounted with unchanged text (the pill opening into the form)
  // gets no value change to wait on.
  useLayoutEffect(() => {
    if (!fitsContentNatively) return;
    const el = ref.current;
    if (!el) return;
    if (enabled) {
      el.style.removeProperty('height');
      el.style.setProperty('field-sizing', 'content');
    } else {
      el.style.removeProperty('field-sizing');
    }
  });

  return resize;
}
