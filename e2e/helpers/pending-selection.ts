import { expect, type Page } from '@playwright/test';

/**
 * The viewer paints a committed selection with the CSS Custom Highlight API
 * (`::highlight(pending-selection)`, see src/lib/selection-mark.ts), not as a
 * DOM element, so there is nothing for a locator to find. These read the
 * painted ranges from the highlight registry instead. Both Playwright engines
 * have the API, but WebKit still gets the mark fallback for a selection that
 * touches text it may not highlight (a tight list item above its nested list:
 * see highlightMayNotPaint), which these helpers do not see. Tests there use
 * the `mark.selection-highlight` locator.
 */

const NAME = 'pending-selection';

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
  right: number;
  bottom: number;
}

/** The painted selection's text, one entry per painted range (one per block). */
export async function pendingSelectionTexts(page: Page): Promise<string[]> {
  return page.evaluate((name) => {
    const h = CSS.highlights.get(name);
    return h ? Array.from(h as unknown as Iterable<Range>, (r) => r.toString()) : [];
  }, NAME);
}

/** All painted text, joined the way the marks' text contents used to be. */
export async function pendingSelectionText(page: Page): Promise<string> {
  return (await pendingSelectionTexts(page)).join('');
}

/**
 * The text the editor marks while a comment is written on it. It paints a
 * highlight too, except in WebKit, which gets marks there; a code chip taken in
 * whole has a mark in either (src/editor/paintedSelection.ts).
 */
export async function editorSelectionText(page: Page): Promise<string> {
  const marks = await page.locator('.cm-content mark.selection-highlight').allTextContents();
  return [...(await pendingSelectionTexts(page)), ...marks].join('\n');
}

/** Wait until a selection is painted. */
export async function expectPendingSelection(page: Page, timeout = 5000): Promise<void> {
  await expect.poll(() => pendingSelectionText(page), { timeout }).not.toBe('');
}

/** Wait until no selection is painted. */
export async function expectNoPendingSelection(page: Page, timeout = 5000): Promise<void> {
  await expect.poll(() => pendingSelectionText(page), { timeout }).toBe('');
}

/**
 * The bounding box of a painted range (the first by default, `'last'` for the
 * last), as getBoundingClientRect reports it: the union of its lines.
 */
export async function pendingSelectionRect(
  page: Page,
  which: 'first' | 'last' = 'first',
): Promise<Rect | null> {
  return page.evaluate(
    ({ name, which }) => {
      const h = CSS.highlights.get(name);
      const ranges = h ? Array.from(h as unknown as Iterable<Range>) : [];
      const range = which === 'last' ? ranges[ranges.length - 1] : ranges[0];
      if (!range) return null;
      const r = range.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height, right: r.right, bottom: r.bottom };
    },
    { name: NAME, which },
  );
}

/**
 * Where to point at a painted range: the middle of its first line box, which
 * is always on its text (the middle of a multi-line union box can fall in the
 * gap between lines or past a short last line).
 */
export async function pendingSelectionPoint(
  page: Page,
  which: 'first' | 'last' = 'first',
): Promise<{ x: number; y: number }> {
  const point = await page.evaluate(
    ({ name, which }) => {
      const h = CSS.highlights.get(name);
      const ranges = h ? Array.from(h as unknown as Iterable<Range>) : [];
      const range = which === 'last' ? ranges[ranges.length - 1] : ranges[0];
      if (!range) return null;
      const line = Array.from(range.getClientRects()).find((r) => r.width > 0 && r.height > 0);
      return line ? { x: line.left + line.width / 2, y: line.top + line.height / 2 } : null;
    },
    { name: NAME, which },
  );
  if (!point) throw new Error('No pending selection is painted');
  return point;
}

/** Right-click (or click with `button`) on the painted selection. */
export async function clickPendingSelection(
  page: Page,
  options: { button?: 'left' | 'right' | 'middle'; which?: 'first' | 'last' } = {},
): Promise<void> {
  await expectPendingSelection(page);
  const { x, y } = await pendingSelectionPoint(page, options.which);
  await page.mouse.click(x, y, { button: options.button ?? 'left' });
}

/**
 * Fire a contextmenu event at the painted selection without moving the mouse:
 * on the element holding its first line, at that line's middle. For tests
 * where something drawn over the selection (the pill) would take a real click.
 */
export async function dispatchContextMenuOnPendingSelection(page: Page): Promise<void> {
  await expectPendingSelection(page);
  await page.evaluate((name) => {
    const h = CSS.highlights.get(name);
    const range = h ? Array.from(h as unknown as Iterable<Range>)[0] : undefined;
    if (!range) throw new Error('No pending selection is painted');
    const line = Array.from(range.getClientRects()).find((r) => r.width > 0 && r.height > 0);
    if (!line) throw new Error('The pending selection has no visible line');
    const node = range.startContainer;
    const target = node instanceof Element ? node : node.parentElement;
    target?.dispatchEvent(
      new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        button: 2,
        clientX: line.left + line.width / 2,
        clientY: line.top + line.height / 2,
      }),
    );
  }, NAME);
}
