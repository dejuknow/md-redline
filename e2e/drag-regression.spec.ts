/**
 * Regression tests for dragging the START handle backwards across formatting
 * boundaries. The root cause: updateCommentAnchor only changes the anchor text
 * but doesn't move the comment marker. wrapText then searches for the expanded
 * anchor near cleanOffset, but the anchor now starts well before that position
 * because (a) the anchor grew leftward and (b) markdown formatting characters
 * (**, *, ##) inflate cleanOffset relative to the rendered text position.
 *
 * The fix widens wrapText's search window to use the anchor text length.
 */
import { test, expect, type Page } from '@playwright/test';
import { writeFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { FORMATTED_DOC_BASELINE } from './helpers/fixture-baselines';
import { clearPersistedPreferences, resetTestAppState } from './helpers/test-state';
import { openSettings } from './helpers/settings';
import { withMod } from './helpers/shortcuts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURE = resolve(__dirname, 'fixtures/formatted-doc.md');
const FIXTURE_ORIGINAL = FORMATTED_DOC_BASELINE;

test.beforeEach(async ({ page }) => {
  writeFileSync(FIXTURE, FIXTURE_ORIGINAL);
  await resetTestAppState(page);
});

test.afterAll(() => {
  writeFileSync(FIXTURE, FIXTURE_ORIGINAL);
  // The theme and typeface tests below persist their settings server-side, and
  // the prefs file is shared across specs. Later specs that do not reset in
  // beforeEach would otherwise boot into Dark and Sans.
  clearPersistedPreferences();
});

async function openFixture(page: Page) {
  await page.goto(`/?file=${FIXTURE}`);
  await page.locator('.prose').waitFor({ timeout: 10_000 });
}

async function selectText(page: Page, text: string) {
  await page.evaluate((targetText) => {
    const walker = document.createTreeWalker(
      document.querySelector('.prose') || document.body,
      NodeFilter.SHOW_TEXT,
    );
    let node: Text | null;
    while ((node = walker.nextNode() as Text | null)) {
      const idx = node.textContent?.indexOf(targetText) ?? -1;
      if (idx >= 0) {
        const range = document.createRange();
        range.setStart(node, idx);
        range.setEnd(node, idx + targetText.length);
        const sel = window.getSelection()!;
        sel.removeAllRanges();
        sel.addRange(range);
        // Keep the anchor on-screen so the pill isn't hidden by its
        // anchorOffscreen guard (see helpers/comments.ts selectText).
        node.parentElement?.scrollIntoView({ block: 'nearest' });
        const rect = range.getBoundingClientRect();
        node.parentElement?.dispatchEvent(
          new MouseEvent('mouseup', {
            bubbles: true,
            clientX: rect.left + rect.width / 2,
            clientY: rect.top + rect.height / 2,
          }),
        );
        return;
      }
    }
    throw new Error(`Text "${targetText}" not found in rendered markdown`);
  }, text);
}

async function addComment(page: Page, anchorText: string, commentText: string) {
  await selectText(page, anchorText);
  const commentBtn = page.locator('[data-comment-form] button', { hasText: 'Comment' });
  await expect(commentBtn).toBeVisible({ timeout: 5000 });
  await commentBtn.click();
  await page.getByPlaceholder('Add your comment...').fill(commentText);
  await page.locator('[data-comment-form]').getByRole('button', { name: 'Comment' }).click();
  await expect(page.getByText(commentText, { exact: true })).toBeVisible();
}

function getCard(page: Page, commentText: string) {
  return page.locator('.group.rounded-lg', { hasText: commentText });
}

/**
 * Drag the start handle leftward by a given pixel offset.
 */
/** Poll until two consecutive reads of both drag handles' x position agree,
 * meaning the resize-triggered reposition (ResizeObserver plus the page's own
 * width transition) has settled. */
async function stableHandlePositions(page: Page): Promise<void> {
  let previous: { start: number; end: number } | null = null;
  await expect(async () => {
    const handles = page.locator('[data-drag-handle]');
    const startBox = await handles.first().boundingBox();
    const endBox = await handles.last().boundingBox();
    const current = startBox && endBox ? { start: startBox.x, end: endBox.x } : null;
    const stable =
      current !== null &&
      previous !== null &&
      current.start === previous.start &&
      current.end === previous.end;
    previous = current;
    expect(stable).toBe(true);
  }).toPass({ timeout: 2000 });
}

async function dragStartHandleLeft(page: Page, pxLeft: number) {
  const startHandle = page.locator('[data-drag-handle]').first();
  const box = await startHandle.boundingBox();
  expect(box).not.toBeNull();

  await startHandle.hover();
  await page.mouse.down();
  await page.mouse.move(box!.x - pxLeft, box!.y + box!.height / 2, { steps: 5 });
  await page.mouse.up();

  // Wait for the anchor change to save and re-render
  await page.waitForTimeout(800);
}

// ---------------------------------------------------------------------------
// Regression: dragging start handle backwards across formatting boundary
// ---------------------------------------------------------------------------

test('a drag that ends where it began leaves the page as it was once the comment closes', async ({
  page,
}) => {
  await openFixture(page);
  await addComment(page, 'followed by regular text', 'There and back');
  const prose = page.locator('.prose').first();
  await expect(page.locator('[data-drag-handle]')).toHaveCount(0);
  const before = await prose.evaluate((el) => el.innerHTML);

  await getCard(page, 'There and back').click();
  await expect(page.locator('[data-drag-handle]')).toHaveCount(2);
  await stableHandlePositions(page);
  const start = (await page.locator('[data-drag-handle]').first().boundingBox())!;
  const y = start.y + start.height / 2;
  const marks = page.locator('.prose mark.comment-highlight-active');
  await page.mouse.move(start.x + start.width / 2, y);
  await page.mouse.down();
  await page.mouse.move(start.x - 120, y, { steps: 5 });
  await expect(marks).not.toHaveText(['followed by regular text']);
  await page.mouse.move(start.x + start.width / 2, y, { steps: 5 });
  await expect(marks).toHaveText(['followed by regular text']);
  // Marked by hand, so that what is left of the drag shows.
  await marks.evaluate((el) => el.setAttribute('data-from-the-drag', ''));
  await page.mouse.up();

  await page.keyboard.press('Escape');
  await expect(marks).toHaveCount(0);
  expect(await prose.evaluate((el) => el.innerHTML)).toBe(before);
});

test('a slow drag takes in each letter as the pointer comes to it', async ({ page }) => {
  await openFixture(page);
  await addComment(page, 'followed by regular text', 'Letter by letter');
  await getCard(page, 'Letter by letter').click();
  await expect(page.locator('[data-drag-handle]')).toHaveCount(2);
  await stableHandlePositions(page);
  const marks = page.locator('.prose mark.comment-highlight-active');
  // Where each of the ten letters before the comment starts, nearest first.
  const steps = await marks.first().evaluate((mark) => {
    const block = mark.closest('p')!;
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    const letters: { node: Node; at: number }[] = [];
    for (let node = walker.nextNode(); node && !mark.contains(node); node = walker.nextNode()) {
      for (let at = 0; at < node.textContent!.length; at++) letters.push({ node, at });
    }
    const lefts = letters.slice(-10).map(({ node, at }) => {
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + 1);
      return { x: range.getBoundingClientRect().left, letter: node.textContent![at] };
    });
    return lefts.reverse();
  });
  expect(steps).toHaveLength(10);
  const box = (await page.locator('[data-drag-handle]').first().boundingBox())!;
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + box.width / 2, y);
  await page.mouse.down();
  let taken = 'followed by regular text';
  for (const { x, letter } of steps) {
    taken = letter + taken;
    await page.mouse.move(x + 1, y);
    await expect.poll(async () => (await marks.allTextContents()).join('')).toBe(taken);
  }
  await page.mouse.up();
  await expect(getCard(page, 'Letter by letter').locator('[data-anchor-quote]')).toContainText(
    taken.trim(),
  );
});

test.describe('Drag start handle backwards - regression', () => {
  test('dragging start handle left past bold formatting keeps highlight visible', async ({
    page,
  }) => {
    await openFixture(page);

    // Comment on text AFTER all the formatting
    await addComment(page, 'followed by regular text', 'Bold boundary test');

    const card = getCard(page, 'Bold boundary test');
    await card.click();
    await expect(page.locator('[data-drag-handle]')).toHaveCount(2);

    // Drag the start handle far left, past multiple formatting boundaries.
    await dragStartHandleLeft(page, 300);

    // The highlight MUST still exist after the state update and re-render
    const highlights = page.locator('mark.comment-highlight');
    await expect(highlights.first()).toBeVisible({ timeout: 5000 });

    // The anchor should have expanded
    const anchorPreview = card.locator('[data-anchor-quote]').first();
    const anchorText = await anchorPreview.textContent();
    const cleanAnchor = anchorText?.replace(/["\u201C\u201D]/g, '').trim() ?? '';
    expect(cleanAnchor.length).toBeGreaterThan('followed by regular text'.length);
  });

  test('a drag that jumps into the margin in one step still moves the anchor (#60)', async ({
    page,
  }) => {
    // A fast flick can arrive as a single move that lands past the text's
    // edge. That used to be dropped whole, so the handle moved and the
    // highlight did not.
    await openFixture(page);
    await addComment(page, 'followed by regular text', 'One-step jump');
    const card = getCard(page, 'One-step jump');
    await card.click();
    await expect(page.locator('[data-drag-handle]')).toHaveCount(2);
    await stableHandlePositions(page);

    const startHandle = page.locator('[data-drag-handle]').first();
    const box = await startHandle.boundingBox();
    await startHandle.hover();
    await page.mouse.down();
    await page.mouse.move(box!.x - 300, box!.y + box!.height / 2, { steps: 1 });
    await page.mouse.up();

    const anchorPreview = card.locator('[data-anchor-quote]').first();
    await expect
      .poll(
        async () =>
          ((await anchorPreview.textContent()) ?? '').replace(/["\u201C\u201D]/g, '').trim().length,
      )
      .toBeGreaterThan('followed by regular text'.length);
  });

  test('a drag past the top of the window on a long document still moves the anchor (#60)', async ({
    page,
  }) => {
    // The container runs past the viewport here, so a point clamped to its
    // full box would still be off-screen, where no caret can be found.
    const filler = Array.from({ length: 60 }, (_, i) => `Filler line number ${i + 1}.`).join(
      '\n\n',
    );
    writeFileSync(FIXTURE, `# Long\n\n${filler}\n\nThe target words sit down here.\n\n${filler}\n`);
    await openFixture(page);
    await addComment(page, 'target words', 'Long doc drag');
    await page
      .locator('mark.comment-highlight')
      .first()
      .evaluate((m) => m.scrollIntoView({ block: 'start' }));
    const card = getCard(page, 'Long doc drag');
    await card.click();
    await expect(page.locator('[data-drag-handle]')).toHaveCount(2);
    await stableHandlePositions(page);

    const startHandle = page.locator('[data-drag-handle]').first();
    const box = await startHandle.boundingBox();
    await startHandle.hover();
    await page.mouse.down();
    await page.mouse.move(box!.x, -40, { steps: 1 });
    await page.mouse.up();

    const anchorPreview = card.locator('[data-anchor-quote]').first();
    await expect
      .poll(
        async () =>
          ((await anchorPreview.textContent()) ?? '').replace(/["\u201C\u201D]/g, '').trim().length,
      )
      .toBeGreaterThan('target words'.length);
  });

  test('highlight survives page reload after large backward expansion', async ({ page }) => {
    await openFixture(page);

    await addComment(page, 'followed by regular text', 'Persist after large drag');

    const card = getCard(page, 'Persist after large drag');
    await card.click();
    await expect(page.locator('[data-drag-handle]')).toHaveCount(2);

    // Large backward drag
    await dragStartHandleLeft(page, 400);

    // Verify highlight exists before reload
    await expect(page.locator('mark.comment-highlight').first()).toBeVisible({ timeout: 5000 });

    // Reload forces full re-parse + re-render through wrapText
    await page.reload();
    await page.locator('.prose').waitFor({ timeout: 10_000 });

    // Highlight must survive the reload
    await expect(page.locator('mark.comment-highlight').first()).toBeVisible({ timeout: 5000 });
  });

  test('dragging start handle across paragraph boundary keeps highlight', async ({ page }) => {
    await openFixture(page);

    // Comment on text in the second paragraph of "Cross Paragraph Section"
    await addComment(page, 'target text we want', 'Cross paragraph drag test');

    const card = getCard(page, 'Cross paragraph drag test');
    await card.click();
    await expect(page.locator('[data-drag-handle]')).toHaveCount(2);

    // Drag the start handle upward and left — across the paragraph boundary
    const startHandle = page.locator('[data-drag-handle]').first();
    const box = await startHandle.boundingBox();
    expect(box).not.toBeNull();

    await startHandle.hover();
    await page.mouse.down();
    // Move up (cross paragraph) and left
    await page.mouse.move(box!.x - 100, box!.y - 30, { steps: 5 });
    await page.mouse.up();
    await page.waitForTimeout(800);

    // Highlight should still be visible
    const highlights = page.locator('mark.comment-highlight');
    await expect(highlights.first()).toBeVisible({ timeout: 5000 });
  });

  test('dragging start handle left past italic formatting keeps highlight visible', async ({
    page,
  }) => {
    await openFixture(page);

    await addComment(page, 'and then normal text', 'Italic boundary test');

    const card = getCard(page, 'Italic boundary test');
    await card.click();
    await expect(page.locator('[data-drag-handle]')).toHaveCount(2);

    await dragStartHandleLeft(page, 200);

    const highlights = page.locator('mark.comment-highlight');
    await expect(highlights.first()).toBeVisible({ timeout: 5000 });
  });
});

// ---------------------------------------------------------------------------
// Regression: handles must reposition when the scroll container resizes
// without a window resize event (pane toggle, page width transition)
// ---------------------------------------------------------------------------

test.describe('Drag handles reposition on container resize', () => {
  test('handles stay aligned with the mark after toggling the explorer pane', async ({ page }) => {
    await openFixture(page);

    await addComment(page, 'followed by regular text', 'Resize reposition test');

    const card = getCard(page, 'Resize reposition test');
    await card.click();
    await expect(page.locator('[data-drag-handle]')).toHaveCount(2);

    // Toggle the file explorer pane (no window resize fires). This resizes
    // the scroll container directly, and the page sheet itself has its own
    // motion-safe width transition (150ms) layered on top of the pane's
    // width transition (200ms). Poll until the handles' position stops
    // moving before asserting they caught up.
    await page.keyboard.press(withMod('b'));
    await stableHandlePositions(page);

    const mark = page.locator('mark.comment-highlight-active').first();
    const markBox = await mark.boundingBox();
    expect(markBox).not.toBeNull();

    const handles = page.locator('[data-drag-handle]');
    const startBox = await handles.first().boundingBox();
    const endBox = await handles.last().boundingBox();
    expect(startBox).not.toBeNull();
    expect(endBox).not.toBeNull();

    // Start handle sits at the mark's left edge; end handle at its right
    // edge (both offset by a couple px for the handle's own width/inset).
    expect(Math.abs(startBox!.x - markBox!.x)).toBeLessThanOrEqual(8);
    expect(Math.abs(endBox!.x - (markBox!.x + markBox!.width))).toBeLessThanOrEqual(8);
  });

  /**
   * Each handle sits at a fixed inset from its end of the mark, so the
   * invariant across a reflow is that the gap is preserved. Asserting absolute
   * proximity instead needs a tolerance wider than the drift being guarded
   * against, and passes with the handles frozen.
   *
   * Measured against the mark's first and last client rects, which is what
   * computePositions itself uses. The union bounding box would agree only while
   * the anchor stays on one line: if it ever wraps, x and width change meaning
   * and both gaps jump by tens of px on correct code. rectCount is returned so
   * a wrap shows up in the failure message instead of looking like drift.
   */
  async function handleGaps(page: Page) {
    return page.evaluate(() => {
      const mark = document.querySelector('mark.comment-highlight-active');
      const handles = document.querySelectorAll('[data-drag-handle]');
      if (!mark || handles.length < 2) throw new Error('mark or handles missing');
      const rects = mark.getClientRects();
      const first = rects[0];
      const last = rects[rects.length - 1];
      const start = handles[0].getBoundingClientRect();
      const end = handles[handles.length - 1].getBoundingClientRect();
      return {
        start: start.left - first.left,
        end: end.left - last.right,
        rectCount: rects.length,
      };
    });
  }

  async function commentAndActivate(page: Page, label: string) {
    await openFixture(page);
    await addComment(page, 'followed by regular text', label);
    await getCard(page, label).click();
    await expect(page.locator('[data-drag-handle]')).toHaveCount(2);
    await stableHandlePositions(page);
  }

  // Presentation attributes reflow the text under the marks without resizing
  // any observed box, so neither the scroll listener nor the ResizeObserver
  // fires. Both cases below leave the handles parked at their old x without the
  // presentation observer in useDragHandles.
  test('handles stay aligned with the mark after switching to a dark theme', async ({ page }) => {
    await commentAndActivate(page, 'Theme reposition test');
    const before = await handleGaps(page);

    // Dark themes set their own body and bold font-weights.
    await page.keyboard.press(withMod('k'));
    await page.getByPlaceholder('Type a command...').fill('Theme: Dark');
    await page.keyboard.press('Enter');
    await expect(page.locator('[data-theme="dark"]')).toBeVisible();
    await stableHandlePositions(page);

    const after = await handleGaps(page);
    // Repositioning derives both handles from the same rects the assertion
    // reads, so the correct-path delta is 0. The tolerance only absorbs
    // subpixel rounding; the drift it guards against is 1-9px.
    expect(after.rectCount).toBe(before.rectCount);
    expect(Math.abs(after.start - before.start)).toBeLessThanOrEqual(0.25);
    expect(Math.abs(after.end - before.end)).toBeLessThanOrEqual(0.25);
  });

  test('handles stay aligned with the mark after switching the prose typeface', async ({
    page,
  }) => {
    await commentAndActivate(page, 'Typeface reposition test');
    const before = await handleGaps(page);

    // Serif to sans is a bigger metric change than any weight swap, and it
    // lands on a different element and attribute than the theme does.
    await openSettings(page, 'Reading');
    await page.getByRole('button', { name: 'Sans', exact: true }).click();
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-prose-font="sans"]')).toBeVisible();
    await stableHandlePositions(page);

    const after = await handleGaps(page);
    // Repositioning derives both handles from the same rects the assertion
    // reads, so the correct-path delta is 0. The tolerance only absorbs
    // subpixel rounding; the drift it guards against is 1-9px.
    expect(after.rectCount).toBe(before.rectCount);
    expect(Math.abs(after.start - before.start)).toBeLessThanOrEqual(0.25);
    expect(Math.abs(after.end - before.end)).toBeLessThanOrEqual(0.25);
  });
});
