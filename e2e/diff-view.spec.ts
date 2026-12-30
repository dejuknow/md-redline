import { test, expect, type Page, type Locator } from '@playwright/test';
import { readFileSync, writeFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { addComment, clickCardAction, openCommentsDrawer } from './helpers/comments';
import { withMod } from './helpers/shortcuts';
import { TEST_DOC_BASELINE } from './helpers/fixture-baselines';
import { resetTestAppState } from './helpers/test-state';
import { openViewMenu, toggleDiffFromMenu, switchView } from './helpers/strip';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURE = resolve(__dirname, 'fixtures/test-doc.md');
const FIXTURE_ORIGINAL = TEST_DOC_BASELINE;

test.beforeEach(async ({ page }) => {
  writeFileSync(FIXTURE, FIXTURE_ORIGINAL);
  await resetTestAppState(page);
});

test.afterAll(() => {
  writeFileSync(FIXTURE, FIXTURE_ORIGINAL);
});

async function openFixture(page: Page) {
  await page.goto(`/?file=${FIXTURE}`);
  await page.locator('.prose').waitFor({ timeout: 10_000 });
}

/** Trigger a snapshot by adding a comment and handing off to agent. */
async function takeSnapshotViaHandoff(
  page: Page,
  context: { grantPermissions: (p: string[]) => Promise<void> },
) {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await addComment(page, 'Section One', 'placeholder');
  await expect(page.getByTestId('handoff-button')).toBeVisible({ timeout: 10_000 });
  await page.getByTestId('handoff-button').click();
  await expect(page.getByText(/^Copied /)).toBeVisible({ timeout: 5_000 });
}

/** Switch to raw view via the toolbar button. */
async function switchToRaw(page: Page) {
  await switchView(page, 'raw');
  await expect(page.locator('.raw-view')).toBeVisible({ timeout: 5_000 });
}

/**
 * The diff toggle in the diff bar. The bar comes up once there are changes
 * (or while the overlay is on); before that, the strip's View options menu
 * is the way in (see helpers/strip).
 */
function diffBarToggle(page: Page): Locator {
  return page.locator('[data-diff-bar-toggle]');
}

/** The diff bar's change count; present only while there are changes. */
function diffCount(page: Page): Locator {
  return page.locator('[data-diff-count]');
}

/** Locate a toolbar text button by its label. */
function toolbarBtn(page: Page, label: string): Locator {
  return page.locator('[data-diff-bar] button', { hasText: label });
}

// The pressed fill is a bare bg-tint class; hover:bg-tint is not it.
/** Assert that the diff overlay is on. */
async function expectActive(btn: Locator) {
  await expect(btn).toHaveAttribute('aria-pressed', 'true');
}

/** Assert that the diff overlay is off: its toggle reads off, or the bar is gone. */
async function expectInactive(btn: Locator) {
  await expect(btn.and(btn.page().locator('[aria-pressed="true"]'))).toHaveCount(0);
}

// ---------------------------------------------------------------------------
// Diff overlay tests (toggle buttons inside raw view toolbar)
// ---------------------------------------------------------------------------

test.describe('Diff overlay', () => {
  test('diff toggle appears in raw view after handoff creates a snapshot', async ({
    page,
    context,
  }) => {
    await openFixture(page);
    await takeSnapshotViaHandoff(page, context);
    await switchToRaw(page);

    const menu = await openViewMenu(page);
    await expect(menu.getByRole('menuitemcheckbox')).toBeEnabled();
  });

  test('diff stays closed on raw entry when there are no changes', async ({ page, context }) => {
    await openFixture(page);
    await takeSnapshotViaHandoff(page, context);
    await switchToRaw(page);

    // No content changed since the reference, so the overlay must NOT auto-open.
    await expectInactive(diffBarToggle(page));
    await expect(page.getByText('No changes yet')).not.toBeVisible();
  });

  test('external edit shows toast with View diff action that stays in current view', async ({
    page,
    context,
  }) => {
    await openFixture(page);
    await takeSnapshotViaHandoff(page, context);
    await page.waitForTimeout(1500);

    const currentContent = readFileSync(FIXTURE, 'utf-8');
    const withReplyAndEdit = currentContent
      .replace('## Section Two', '## Changed Section')
      .replace(
        /"text":"placeholder"/,
        '"text":"placeholder","replies":[{"id":"ext-1","text":"Done","author":"Agent","timestamp":"2026-03-22T00:00:00.000Z"}]',
      );
    writeFileSync(FIXTURE, withReplyAndEdit);

    const viewDiffBtn = page.getByRole('button', { name: 'View diff' });
    await expect(viewDiffBtn).toBeVisible({ timeout: 15_000 });

    // Click the action — should enable the overlay WITHOUT changing view mode.
    // (Diff used to be raw-only, so we'd switch to raw; now both views render
    // the overlay so we stay where the user already is — usually rendered.)
    await viewDiffBtn.click();
    await expect(page.locator('.raw-view')).not.toBeVisible();
    await expectActive(diffBarToggle(page));
  });

  test('diff button shows pending badge after external change', async ({ page, context }) => {
    await openFixture(page);
    await takeSnapshotViaHandoff(page, context);
    await page.waitForTimeout(1500);

    const modified = FIXTURE_ORIGINAL.replace('## Section One', '## Updated Section');
    writeFileSync(FIXTURE, modified);

    await expect(page.getByRole('heading', { name: 'Updated Section' })).toBeVisible({
      timeout: 15_000,
    });

    // The pending pulse now lives on the diff button (since the diff overlay
    // works in any view) — the view-mode toggle no longer carries the dot.
    const badge = page
      .locator('[data-doc-strip]')
      .getByRole('button', { name: 'View options' })
      .locator('.animate-pulse');
    await expect(badge).toBeVisible();
  });

  test('toggling diff overlay off stays in raw view', async ({ page, context }) => {
    await openFixture(page);
    await takeSnapshotViaHandoff(page, context);
    await switchToRaw(page);

    const diffBtn = diffBarToggle(page);

    // Manually open the (empty) diff, then toggle it off. With zero changes
    // the toggle stays visually quiet even while enabled, so confirm the
    // overlay actually opened via the "No changes yet" placeholder instead
    // of the active class.
    await toggleDiffFromMenu(page);
    await expect(page.getByText('No changes yet')).toBeVisible();

    await diffBtn.click();
    await expectInactive(diffBtn);
    await expect(page.locator('.raw-view')).toBeVisible();
    await expect(page.getByText('No changes yet')).not.toBeVisible();
  });

  test('Mark reviewed advances the reference and clears the diff', async ({ page, context }) => {
    await openFixture(page);
    await takeSnapshotViaHandoff(page, context);
    await page.waitForTimeout(1000);

    const original = readFileSync(FIXTURE, 'utf-8');
    writeFileSync(FIXTURE, original.replace('## Section Two', '## Updated Section Two'));
    await switchToRaw(page);

    await expect(diffCount(page)).toBeVisible({ timeout: 15_000 });

    await toolbarBtn(page, 'Mark reviewed').click();
    await expect(diffCount(page)).not.toBeVisible();
  });

  test('Cmd+Z after Mark reviewed undoes the reset, not an earlier delete', async ({
    page,
    context,
  }) => {
    await openFixture(page);
    await addComment(page, 'hashed with bcrypt', 'Mention cost factor');
    await clickCardAction(page, 'Mention cost factor', 'Delete');
    await expect
      .poll(() => readFileSync(FIXTURE, 'utf-8'), { timeout: 10_000 })
      .not.toContain('Mention cost factor');

    await takeSnapshotViaHandoff(page, context);
    await page.waitForTimeout(1000);
    const original = readFileSync(FIXTURE, 'utf-8');
    writeFileSync(FIXTURE, original.replace('## Section Two', '## Updated Section Two'));
    await switchToRaw(page);
    await expect(diffCount(page)).toBeVisible({ timeout: 15_000 });

    await toolbarBtn(page, 'Mark reviewed').click();
    await expect(diffCount(page)).not.toBeVisible();
    const resetToast = page.getByRole('status').filter({ hasText: 'Diff reset.' });
    await resetToast.getByRole('button', { name: 'Dismiss notification' }).click();
    await expect(resetToast).toHaveCount(0);

    // The last thing offered for undo was the reset, so that is what comes back.
    await page.keyboard.press(withMod('z'));
    await expect(diffCount(page)).toBeVisible({ timeout: 5_000 });
    await expect(page.getByRole('status').filter({ hasText: 'Diff restored.' })).toBeVisible();
    expect(readFileSync(FIXTURE, 'utf-8')).not.toContain('Mention cost factor');
  });

  test('a handoff after the reset leaves the reset in place', async ({ page, context }) => {
    await openFixture(page);
    await takeSnapshotViaHandoff(page, context);
    await page.waitForTimeout(1000);
    const original = readFileSync(FIXTURE, 'utf-8');
    writeFileSync(FIXTURE, original.replace('## Section Two', '## Updated Section Two'));
    await switchToRaw(page);
    await expect(diffCount(page)).toBeVisible({ timeout: 15_000 });

    await toolbarBtn(page, 'Mark reviewed').click();
    await expect(diffCount(page)).not.toBeVisible();
    // A handoff takes a new reference of its own, with no toast. The first
    // handoff's comment is still open, so the button is there in raw view.
    await page.getByTestId('handoff-button').click();
    await page.waitForTimeout(500);

    await page.keyboard.press(withMod('z'));
    await expect(
      page
        .getByRole('status')
        .filter({ hasText: "Couldn't undo. The diff changed after the reset." }),
    ).toBeVisible();
    await expect(diffCount(page)).not.toBeVisible();
  });

  test('diff toggle is visible-but-disabled before taking a snapshot', async ({ page }) => {
    await openFixture(page);
    await switchToRaw(page);

    const diffBtn = (await openViewMenu(page)).getByRole('menuitemcheckbox');
    await expect(diffBtn).toBeVisible();
    await expect(diffBtn).toBeDisabled();
    await expect(diffBtn).toHaveAttribute('title', /^Show diff\. Available after a handoff/);
  });

  test('chunk count badge is visible even when diff overlay is toggled off', async ({
    page,
    context,
  }) => {
    await openFixture(page);
    await takeSnapshotViaHandoff(page, context);
    await page.waitForTimeout(1500);

    // Introduce a real content change after the snapshot so the diff has chunks
    // (comment markers are stripped by parseComments before computing diff,
    // so we need actual text change, not just an added comment).
    const currentContent = readFileSync(FIXTURE, 'utf-8');
    const modified = currentContent.replace('## Section Two', '## Updated Section Two');
    writeFileSync(FIXTURE, modified);

    // Wait for the external change to land in the rendered view.
    await expect(page.getByRole('heading', { name: 'Updated Section Two' })).toBeVisible({
      timeout: 15_000,
    });

    await switchToRaw(page);

    const diffBtn = diffBarToggle(page);
    await expect(diffBtn).toBeVisible();

    // Diff auto-enables on raw mode entry — count badge should be visible.
    await expectActive(diffBtn);
    const countBadge = diffCount(page);
    await expect(countBadge).toBeVisible();
    const countWhenOn = await countBadge.textContent();
    expect(countWhenOn).toMatch(/^\d+ changes?$/);

    // Toggle the overlay OFF — the count badge must still be visible
    // (this is the bug fix: previously the badge only showed when overlay was on).
    await diffBtn.click();
    await expectInactive(diffBtn);
    await expect(countBadge).toBeVisible();
    await expect(countBadge).toHaveText(countWhenOn!);
  });

  test('chunk count badge updates from edits made while diff overlay is off', async ({
    page,
    context,
  }) => {
    await openFixture(page);
    await takeSnapshotViaHandoff(page, context);
    await switchToRaw(page);

    const diffBtn = diffBarToggle(page);
    const countBadge = diffCount(page);

    // No content changed since the reference, so raw entry leaves the overlay
    // closed and the badge hidden. The overlay only auto-opens when there are
    // changes to show.
    await expectInactive(diffBtn);
    await expect(countBadge).not.toBeVisible();

    // First external edit — badge should appear with a count, overlay still off.
    const original = readFileSync(FIXTURE, 'utf-8');
    const firstEdit = original.replace('## Section Two', '## Updated Section Two');
    writeFileSync(FIXTURE, firstEdit);
    await expect(page.locator('.raw-view')).toContainText('Updated Section Two', {
      timeout: 15_000,
    });
    await expectInactive(diffBtn);
    await expect(countBadge).toBeVisible();
    const firstCount = await countBadge.textContent();
    expect(firstCount).toMatch(/^\d+ changes?$/);

    // Second external edit changes a different region — count should update,
    // overlay still off.
    const secondEdit = firstEdit.replace('## Section Three', '## Updated Section Three');
    writeFileSync(FIXTURE, secondEdit);
    await expect(page.locator('.raw-view')).toContainText('Updated Section Three', {
      timeout: 15_000,
    });
    await expectInactive(diffBtn);
    await expect(countBadge).toBeVisible();
    await expect(countBadge).not.toHaveText(firstCount!);
  });

  test('raw + diff overlay still shows comment marker rows alongside diff highlights', async ({
    page,
    context,
  }) => {
    await openFixture(page);
    await takeSnapshotViaHandoff(page, context);

    // Modify the body so the diff has at least one chunk to render. Use
    // FIXTURE_ORIGINAL as the search target so the replace lands on the
    // unmodified body text (the file now has a comment marker injected near
    // "Section One" but the heading line is untouched).
    await switchToRaw(page);
    const original = readFileSync(FIXTURE, 'utf-8');
    const edited = original.replace(
      'Rate limiting prevents brute force attacks.',
      'Rate limiting prevents brute force attacks and stops scraping bots.',
    );
    writeFileSync(FIXTURE, edited);

    // Wait for the diff to register the new chunk via the panel toolbar badge.
    const diffBtn = diffBarToggle(page);
    await expect(diffCount(page)).toBeVisible({ timeout: 15_000 });

    // There were no changes at raw entry, so the overlay stayed closed.
    // Open it manually now that there is something to show.
    await diffBtn.click();
    await expectActive(diffBtn);

    // Marker rows must remain visible in the diff overlay — they were
    // accidentally stripped earlier because the diff was computed on
    // cleanMarkdown. They should re-interleave as unchanged context rows.
    await expect(page.locator('.raw-comment-marker').first()).toBeVisible();

    // The diff highlight on the body should also be there.
    await expect(page.locator('.raw-line-diff-added').first()).toBeVisible();
  });

  test('resolving the last comment resets the diff and Undo restores it', async ({
    page,
    context,
  }) => {
    await openFixture(page);

    // Turn on the resolve feature (General settings). Auto-advance is gated on it.
    await page.keyboard.press('Meta+,');
    await page.getByRole('switch', { name: /resolve/i }).click();
    await page.keyboard.press('Escape');

    await takeSnapshotViaHandoff(page, context);
    await page.waitForTimeout(1000);

    // External content edit so the diff has at least one chunk.
    const original = readFileSync(FIXTURE, 'utf-8');
    writeFileSync(FIXTURE, original.replace('## Section Two', '## Updated Section Two'));
    await switchToRaw(page);
    await expect(diffCount(page)).toBeVisible({ timeout: 15_000 });

    // Raw + diff view can't fit the comments rail, so the card lives in the
    // comments drawer instead.
    await openCommentsDrawer(page);

    // Resolve the single open comment via its card action. Only a selected card
    // carries actions, so select it by clicking its comment text first. Exact
    // match is required: a non-exact "Resolve" also matches the drawer's
    // "Resolved" filter tab.
    await page.locator('[data-comment-card-id] p').first().click();
    await page.getByRole('button', { name: 'Resolve', exact: true }).first().click();

    // Frontier advances: reset toast appears and the chunk badge disappears.
    await expect(page.getByText('All comments resolved. Diff reset.')).toBeVisible({
      timeout: 5_000,
    });
    await expect(diffCount(page)).not.toBeVisible();

    // Undo brings the diff back.
    await page.getByRole('button', { name: 'Undo' }).click();
    await expect(diffCount(page)).toBeVisible({ timeout: 5_000 });
  });

  test('deleting the last open comment resets the diff, and one undo brings both back', async ({
    page,
    context,
  }) => {
    await openFixture(page);
    await page.keyboard.press(withMod(','));
    await page.getByRole('switch', { name: /resolve/i }).click();
    await page.keyboard.press('Escape');

    await takeSnapshotViaHandoff(page, context);
    await page.waitForTimeout(1000);
    const original = readFileSync(FIXTURE, 'utf-8');
    writeFileSync(FIXTURE, original.replace('## Section Two', '## Updated Section Two'));
    await switchToRaw(page);
    await expect(diffCount(page)).toBeVisible({ timeout: 15_000 });

    // The handoff's placeholder is the only open comment. Deleting it empties
    // the open count, which resets the diff the way resolving it would.
    await openCommentsDrawer(page);
    await page.locator('[data-comment-card-id] p').first().click();
    await page.keyboard.press('d');
    const toast = page.getByRole('status').filter({ hasText: 'Comment deleted. Diff reset.' });
    await expect(toast).toBeVisible({ timeout: 5_000 });
    await expect(diffCount(page)).not.toBeVisible();
    await expect
      .poll(() => readFileSync(FIXTURE, 'utf-8'), { timeout: 10_000 })
      .not.toContain('placeholder');
    await toast.getByRole('button', { name: 'Dismiss notification' }).click();

    await page.keyboard.press(withMod('z'));

    await expect(page.getByRole('status').filter({ hasText: 'Comment restored.' })).toBeVisible();
    await expect(diffCount(page)).toBeVisible({ timeout: 5_000 });
    await expect
      .poll(() => readFileSync(FIXTURE, 'utf-8'), { timeout: 10_000 })
      .toContain('placeholder');
  });

  test('diff reference label states what is being compared', async ({ page, context }) => {
    await openFixture(page);
    await takeSnapshotViaHandoff(page, context);
    await page.waitForTimeout(1000);

    const original = readFileSync(FIXTURE, 'utf-8');
    writeFileSync(FIXTURE, original.replace('## Section Two', '## Updated Section Two'));

    // Wait for the external change to land in the rendered view before
    // switching to raw, so the raw-entry gate sees a nonzero chunk count
    // (and therefore auto-opens the overlay) instead of racing the SSE update.
    await expect(page.getByRole('heading', { name: 'Updated Section Two' })).toBeVisible({
      timeout: 15_000,
    });
    await switchToRaw(page);
    await expect(diffCount(page)).toBeVisible({
      timeout: 15_000,
    });

    await expect(page.getByTestId('diff-reference-label')).toContainText('Since last handoff');
  });

  test('diff reference label is absent when the diff overlay is closed', async ({
    page,
    context,
  }) => {
    await openFixture(page);
    await takeSnapshotViaHandoff(page, context);
    await switchToRaw(page);
    // Zero changes means the overlay does not auto-open, so the label must not show.
    await expect(page.getByTestId('diff-reference-label')).toHaveCount(0);
  });
});

// ---------------------------------------------------------------------------
// Rendered diff tests — diff toggle lives in the rendered view's pinned
// secondary toolbar (mirrors the raw view structure).
// ---------------------------------------------------------------------------

/** Diff toggle button inside the rendered view's secondary toolbar. */
function renderedDiffBtn(page: Page): Locator {
  return page.locator('[data-diff-bar-toggle]');
}

/**
 * A fixture long enough to scroll, so a jump has somewhere to go, with two
 * changes since the handoff: one near the top and one near the bottom.
 */
async function openLongFixtureWithTwoChanges(
  page: Page,
  context: { grantPermissions: (p: string[]) => Promise<void> },
) {
  const filler = Array.from(
    { length: 30 },
    (_, i) => `## Filler ${i + 1}\n\nFiller paragraph ${i + 1} keeps the page long.\n`,
  ).join('\n');
  const long = `${FIXTURE_ORIGINAL}\n\n${filler}`;
  writeFileSync(FIXTURE, long);
  await openFixture(page);
  await takeSnapshotViaHandoff(page, context);
  await page.waitForTimeout(500);
  writeFileSync(
    FIXTURE,
    long
      .replace(
        'Rate limiting prevents brute force attacks.',
        'Rate limiting prevents brute force attacks and stops scraping bots.',
      )
      .replace('Filler paragraph 28 keeps', 'Filler paragraph 28 now keeps'),
  );
  await expect(page.getByText(/stops scraping bots/)).toBeVisible({ timeout: 15_000 });
}

test.describe('Rendered diff overlay', () => {
  test('rendered toolbar diff button appears after snapshot', async ({ page, context }) => {
    await openFixture(page);
    await takeSnapshotViaHandoff(page, context);

    // Should still be in rendered view after handoff
    await expect(page.locator('.prose')).toBeVisible();
    await expect((await openViewMenu(page)).getByRole('menuitemcheckbox')).toBeEnabled();
  });

  test('toggling diff in rendered view stays in rendered view and shows added/removed blocks', async ({
    page,
    context,
  }) => {
    await openFixture(page);
    await takeSnapshotViaHandoff(page, context);
    await page.waitForTimeout(500);

    // Modify the file externally so the diff has something to show
    const modified = FIXTURE_ORIGINAL.replace(
      'Rate limiting prevents brute force attacks.',
      'Rate limiting prevents brute force attacks and stops scraping bots.',
    );
    writeFileSync(FIXTURE, modified);

    // Wait for the file watcher to pick up the change
    await expect(page.getByText(/stops scraping bots/)).toBeVisible({ timeout: 15_000 });

    // Toggle diff on
    await renderedDiffBtn(page).click();

    // Should still be in rendered (prose) view, not raw
    await expect(page.locator('.raw-view')).not.toBeVisible();

    // Both removed and added blocks should be visible inline
    await expect(page.locator('.rendered-diff-removed')).toBeVisible();
    await expect(page.locator('.rendered-diff-added')).toBeVisible();
  });

  test('refuses a comment on deleted text, though the file has those words elsewhere', async ({
    page,
    context,
  }) => {
    await openFixture(page);
    await takeSnapshotViaHandoff(page, context);
    await page.waitForTimeout(500);
    writeFileSync(
      FIXTURE,
      readFileSync(FIXTURE, 'utf8').replace(
        'Rate limiting prevents brute force attacks.',
        'Rate limiting stops brute force attacks.',
      ),
    );
    await expect(page.getByText(/Rate limiting stops/)).toBeVisible({ timeout: 15_000 });
    await renderedDiffBtn(page).click();

    const select = (part: 'removed' | 'added') =>
      page.locator(`.rendered-diff-${part} p`).evaluate((p) => {
        const text = p.firstChild!;
        const at = text.textContent!.indexOf('brute force');
        const range = document.createRange();
        range.setStart(text, at);
        range.setEnd(text, at + 'brute force'.length);
        getSelection()!.removeAllRanges();
        getSelection()!.addRange(range);
        p.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      });
    const form = page.locator('[data-comment-form]');
    await select('removed');
    await expect(form.getByRole('status')).toContainText('Can’t comment on this text.');
    await expect(form.getByRole('button', { name: 'Comment' })).toHaveCount(0);
    await select('added');
    await expect(form.getByRole('button', { name: 'Comment' })).toBeVisible();
  });

  test('copying a hunk from the rendered diff keeps source offsets off the clipboard (#103)', async ({
    page,
    context,
  }) => {
    await openFixture(page);
    await takeSnapshotViaHandoff(page, context);
    await page.waitForTimeout(500);
    writeFileSync(
      FIXTURE,
      FIXTURE_ORIGINAL.replace(
        'Rate limiting prevents brute force attacks.',
        'Rate limiting prevents brute force attacks and stops scraping bots.',
      ),
    );
    await expect(page.getByText(/stops scraping bots/)).toBeVisible({ timeout: 15_000 });
    await renderedDiffBtn(page).click();
    const hunk = page.locator('.rendered-diff-added').first();
    await expect(hunk).toBeVisible();
    // Guard for the test itself: the hunk carries offsets a native copy would leak.
    expect(await hunk.locator('[data-src-start]').count()).toBeGreaterThan(0);

    // Select the hunk natively, the way a drag across it does: the overlay is
    // not the viewer, so nothing repaints or clears this selection.
    const copied = await page.evaluate(() => {
      const el = document.querySelector('.rendered-diff-added')!;
      const range = document.createRange();
      range.selectNodeContents(el);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
      let out = { plain: '', html: '' };
      document.addEventListener(
        'copy',
        (e) => {
          out = {
            plain: e.clipboardData?.getData('text/plain') ?? '',
            html: e.clipboardData?.getData('text/html') ?? '',
          };
        },
        { once: true },
      );
      document.execCommand('copy');
      return out;
    });

    expect(copied.plain).toContain('stops scraping bots');
    expect(copied.html).toContain('stops scraping bots');
    expect(copied.html).not.toContain('data-src');
  });

  test('select-all in the rendered diff keeps source offsets off the clipboard too (#103)', async ({
    page,
    context,
  }) => {
    await openFixture(page);
    await takeSnapshotViaHandoff(page, context);
    await page.waitForTimeout(500);
    writeFileSync(
      FIXTURE,
      FIXTURE_ORIGINAL.replace('The authentication system', 'The auth system'),
    );
    await expect(page.getByText(/The auth system/)).toBeVisible({ timeout: 15_000 });
    await renderedDiffBtn(page).click();
    await expect(page.locator('.rendered-diff-added').first()).toBeVisible();

    // Cmd+A's range spans the whole page, so its common ancestor is outside
    // the overlay's rendered markdown.
    const copied = await page.evaluate(() => {
      const range = document.createRange();
      range.selectNodeContents(document.body);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
      let out = { plain: '', html: '' };
      document.addEventListener(
        'copy',
        (e) => {
          out = {
            plain: e.clipboardData?.getData('text/plain') ?? '',
            html: e.clipboardData?.getData('text/html') ?? '',
          };
        },
        { once: true },
      );
      document.execCommand('copy');
      return out;
    });

    expect(copied.plain).toContain('The auth system');
    expect(copied.html).toContain('The auth system');
    expect(copied.html).not.toContain('data-src');
  });

  test('toggling diff off in rendered view restores plain rendered view', async ({
    page,
    context,
  }) => {
    await openFixture(page);
    await takeSnapshotViaHandoff(page, context);
    await page.waitForTimeout(500);

    const modified = FIXTURE_ORIGINAL.replace('The authentication system', 'The auth system');
    writeFileSync(FIXTURE, modified);
    await expect(page.getByText(/The auth system/)).toBeVisible({ timeout: 15_000 });

    const diffBtn = renderedDiffBtn(page);
    await diffBtn.click();
    await expect(page.locator('.rendered-diff-added')).toBeVisible();

    // Toggle off
    await diffBtn.click();
    await expect(page.locator('.rendered-diff-added')).not.toBeVisible();
    await expect(page.locator('.rendered-diff-removed')).not.toBeVisible();
    await expect(page.locator('.prose')).toBeVisible();
  });

  test('switching from raw to rendered preserves diff state', async ({ page, context }) => {
    await openFixture(page);
    await takeSnapshotViaHandoff(page, context);
    await page.waitForTimeout(500);

    const modified = FIXTURE_ORIGINAL.replace('Section Three', 'Section 3');
    writeFileSync(FIXTURE, modified);
    await expect(page.getByRole('heading', { name: 'Section 3' })).toBeVisible({
      timeout: 15_000,
    });

    // Enter raw view (diff auto-enables)
    await switchToRaw(page);
    await expectActive(diffBarToggle(page));

    // Switch back to rendered — diff should still be enabled and visible
    await switchView(page, 'rendered');
    await expect(page.locator('.prose')).toBeVisible();
    await expect(page.locator('.rendered-diff-added').first()).toBeVisible();
    await expect(page.locator('.rendered-diff-removed').first()).toBeVisible();
  });

  test('the strip marks each change and a mark jumps to it', async ({ page, context }) => {
    await openLongFixtureWithTwoChanges(page, context);
    // The comment ticks have the strip until the diff shows.
    await expect(page.locator('[data-diff-strip]')).toHaveCount(0);
    await renderedDiffBtn(page).click();

    const marks = page.locator('[data-diff-mark-index]');
    await expect(marks).toHaveCount(2);
    await expect(page.locator('[data-density-strip]')).toHaveCount(0);
    // A rewrite is one mark, red over green.
    await expect(marks.nth(1).locator('[data-diff-mark-part]')).toHaveCount(2);
    await expect(marks.nth(1)).toHaveAttribute('title', /^Changed: Filler paragraph 28 now/);

    await marks.nth(1).click();
    const late = page.locator('.rendered-diff-added', { hasText: 'Filler paragraph 28 now' });
    await expect(late).toBeInViewport();
    // Next carries on from the clicked change: past the last, it wraps to the first.
    await page.getByRole('button', { name: 'Next change' }).click();
    await expect(
      page.locator('.rendered-diff-added', { hasText: 'scraping bots' }),
    ).toBeInViewport();
    await expect(late).not.toBeInViewport();

    // Hiding the diff takes the marks away.
    await renderedDiffBtn(page).click();
    await expect(page.locator('[data-diff-strip]')).toHaveCount(0);
  });

  test('the strip marks each change in the raw diff too', async ({ page, context }) => {
    await openLongFixtureWithTwoChanges(page, context);
    await diffBarToggle(page).click();
    await expectActive(diffBarToggle(page));
    await switchToRaw(page);
    await expectActive(diffBarToggle(page));

    const marks = page.locator('.raw-view [data-diff-mark-index]');
    await expect(marks).toHaveCount(2);
    await expect(marks.nth(1).locator('[data-diff-mark-part]')).toHaveCount(2);
    await expect(marks.nth(1)).toHaveAttribute('title', /^Changed: Filler paragraph 28 now/);

    await marks.nth(1).click();
    const late = page.locator('.raw-line-diff-added', { hasText: 'Filler paragraph 28 now' });
    await expect(late).toBeInViewport();
    await page.getByRole('button', { name: 'Next change' }).click();
    await expect(
      page.locator('.raw-line-diff-added', { hasText: 'scraping bots' }),
    ).toBeInViewport();
    await expect(late).not.toBeInViewport();

    await diffBarToggle(page).click();
    await expect(page.locator('[data-diff-strip]')).toHaveCount(0);
  });

  test('Mark reviewed clears the rendered diff', async ({ page, context }) => {
    await openFixture(page);
    await takeSnapshotViaHandoff(page, context);
    await page.waitForTimeout(500);

    const modified = FIXTURE_ORIGINAL.replace(
      'Rate limiting prevents brute force attacks.',
      'Rate limiting prevents brute force attacks and stops scraping bots.',
    );
    writeFileSync(FIXTURE, modified);
    await expect(page.getByText(/stops scraping bots/)).toBeVisible({ timeout: 15_000 });

    await page.locator('[data-diff-bar] button', { hasText: 'Mark reviewed' }).first().click();
    await expect(page.locator('[data-diff-bar] button', { hasText: 'Mark reviewed' })).toHaveCount(
      0,
    );
  });
});
