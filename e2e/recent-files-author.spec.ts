import { test, expect, type Page } from '@playwright/test';
import { writeFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { TEST_DOC_2_BASELINE, TEST_DOC_BASELINE } from './helpers/fixture-baselines';
import { MOD_LABEL, withMod } from './helpers/shortcuts';
import { resetTestAppState } from './helpers/test-state';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURE_1 = resolve(__dirname, 'fixtures/test-doc.md');
const FIXTURE_2 = resolve(__dirname, 'fixtures/test-doc-2.md');
const FIXTURE_1_ORIGINAL = TEST_DOC_BASELINE;
const FIXTURE_2_ORIGINAL = TEST_DOC_2_BASELINE;

test.beforeEach(async ({ page }) => {
  writeFileSync(FIXTURE_1, FIXTURE_1_ORIGINAL);
  writeFileSync(FIXTURE_2, FIXTURE_2_ORIGINAL);
  await resetTestAppState(page);
});

test.afterAll(() => {
  writeFileSync(FIXTURE_1, FIXTURE_1_ORIGINAL);
  writeFileSync(FIXTURE_2, FIXTURE_2_ORIGINAL);
});

async function openFixture(page: Page, fixture: string = FIXTURE_1) {
  await page.goto(`/?file=${fixture}`);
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

// ---------------------------------------------------------------------------
// Recent files tests
// ---------------------------------------------------------------------------

/** The file opener overlay */
const fileOpener = (page: Page) => page.locator('.fixed.inset-0').last();

test.describe('Recent files', () => {
  test('opening a file adds it to recent files list', async ({ page }) => {
    await openFixture(page, FIXTURE_1);

    // Open the file picker to see recent files
    await page.locator('button[title="Open file"]').click();

    // The file should appear in the picker's recent list (scope to the opener overlay)
    const opener = fileOpener(page);
    // The file name appears in the list items — use first() to avoid strict mode
    await expect(opener.getByText('test-doc.md').first()).toBeVisible({ timeout: 5000 });
  });

  test('recent files persist across page reload', async ({ page }) => {
    await openFixture(page, FIXTURE_1);

    // Wait until the file is recorded in recent files before navigating away.
    await page.locator('button[title="Open file"]').click();
    const opener0 = fileOpener(page);
    await expect(opener0.getByText('test-doc.md').first()).toBeVisible({ timeout: 5000 });
    await page.keyboard.press('Escape');
    await expect(opener0).not.toBeVisible();

    // Navigate to a blank page, then back to the app
    await page.goto('/');

    // Open the file picker
    await page.locator('button[title="Open file"]').first().click();

    const opener = fileOpener(page);
    await expect(opener.getByText('test-doc.md').first()).toBeVisible({ timeout: 5000 });
  });

  test('multiple files appear in recent list', async ({ page }) => {
    await openFixture(page, FIXTURE_1);

    // Make the first recent-file write observable before navigating away.
    await page.locator('button[title="Open file"]').click();
    let opener = fileOpener(page);
    await expect(opener.getByText('test-doc.md').first()).toBeVisible({ timeout: 5000 });
    await page.keyboard.press('Escape');
    await expect(opener).not.toBeVisible();

    await page.locator('button[title="Open file"]').click();
    await page.getByPlaceholder('File path or name...').fill(FIXTURE_2);
    await page.getByPlaceholder('File path or name...').press('Enter');
    await page.locator('.prose').waitFor({ timeout: 10_000 });

    await page.locator('button[title="Open file"]').click();

    opener = fileOpener(page);
    await expect(opener.getByText('test-doc.md').first()).toBeVisible({ timeout: 5000 });
    await expect(opener.getByText('test-doc-2.md').first()).toBeVisible({ timeout: 5000 });
  });

  test('typing a recent file name and pressing Enter opens it', async ({ page }) => {
    await openFixture(page, FIXTURE_1);

    // Wait until the first file is recorded in recent files.
    await page.locator('button[title="Open file"]').click();
    let opener = fileOpener(page);
    await expect(opener.getByText('test-doc.md').first()).toBeVisible({ timeout: 5000 });
    await page.keyboard.press('Escape');
    await expect(opener).not.toBeVisible();

    // Open the second file, so it becomes the active tab.
    await page.locator('button[title="Open file"]').click();
    await page.getByPlaceholder('File path or name...').fill(FIXTURE_2);
    await page.getByPlaceholder('File path or name...').press('Enter');
    await expect(page.getByRole('heading', { name: 'Second Test Document' })).toBeVisible({
      timeout: 10_000,
    });

    // A name query that matches a recent file selects it, so Enter opens it
    // instead of the system file picker. The picker route is stubbed so a
    // regression fails here rather than opening a native dialog.
    let pickerCalls = 0;
    await page.route('**/api/pick-file', (route) => {
      pickerCalls += 1;
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    });
    await page.locator('button[title="Open file"]').click();
    opener = fileOpener(page);
    const input = page.getByPlaceholder('File path or name...');
    await input.fill('test-doc.md');
    await expect(opener.locator('[data-selected="true"]')).toContainText('test-doc.md');
    await input.press('Enter');
    await expect(opener).not.toBeVisible();
    await expect(page.getByRole('heading', { name: 'Test Document', exact: true })).toBeVisible({
      timeout: 10_000,
    });
    expect(pickerCalls).toBe(0);
  });

  /** Opens both fixtures so each is a recent file, then closes them for the empty page. */
  async function emptyPageWithTwoRecents(page: Page) {
    await openFixture(page, FIXTURE_1);
    await page.locator('button[title="Open file"]').click();
    await page.getByPlaceholder('File path or name...').fill(FIXTURE_2);
    await page.getByPlaceholder('File path or name...').press('Enter');
    await expect(page.getByRole('heading', { name: 'Second Test Document' })).toBeVisible({
      timeout: 10_000,
    });
    // Close the tabs rather than reload: a reload brings back the open ones.
    await page.getByRole('button', { name: 'Close test-doc-2.md', exact: true }).click();
    await page.getByRole('button', { name: 'Close test-doc.md', exact: true }).click();
    const empty = page.getByTestId('no-file-open');
    await expect(empty).toBeVisible({ timeout: 10_000 });
    await expect(empty.getByRole('button', { name: /^test-doc-2\.md/ })).toBeVisible();
    await expect(empty.getByRole('button', { name: /^test-doc\.md/ })).toBeVisible();
    return empty;
  }

  // The tabs are saved a moment after they change; leaving sooner saves them then.
  test('a tab closed right before a reload stays closed', async ({ page }) => {
    await openFixture(page, FIXTURE_1);
    await expect
      .poll(() => page.evaluate(() => localStorage.getItem('md-redline-session') ?? ''))
      .toContain('test-doc.md');
    const reloaded = page.waitForEvent('load');
    // From inside the page: from out here that moment could pass first.
    await page.evaluate(() => {
      document.querySelector<HTMLElement>('[aria-label="Close test-doc.md"]')!.click();
      setTimeout(() => location.reload(), 0);
    });
    await reloaded;
    await expect(
      page.getByTestId('no-file-open').getByRole('button', { name: /^test-doc\.md/ }),
    ).toBeVisible({ timeout: 10_000 });
    await expect(page.getByRole('button', { name: 'Close test-doc.md' })).toHaveCount(0);
  });

  test('the empty page removes one recent file, and the opener agrees', async ({ page }) => {
    const empty = await emptyPageWithTwoRecents(page);
    await empty.getByRole('button', { name: /^test-doc\.md/ }).hover();
    await empty.getByRole('button', { name: 'Remove test-doc.md from Recent' }).click();
    await expect(empty.getByRole('button', { name: /^test-doc\.md/ })).toHaveCount(0);
    await expect(empty.getByRole('button', { name: /^test-doc-2\.md/ })).toBeVisible();

    await page.locator('button[title="Open file"]').first().click();
    const opener = fileOpener(page);
    await expect(opener.getByText('test-doc-2.md').first()).toBeVisible();
    await expect(opener.getByText('test-doc.md', { exact: true })).toHaveCount(0);
  });

  // #315, #317
  test('Shift+Delete in the opener removes the selected recent file, and Undo brings it back', async ({
    page,
  }) => {
    const empty = await emptyPageWithTwoRecents(page);
    await page.locator('button[title="Open file"]').first().click();
    const opener = fileOpener(page);
    const input = page.getByPlaceholder('File path or name...');
    const selected = opener.locator('[data-selected="true"]');
    // Not while there is a query: the keys edit it.
    await input.fill('test-doc');
    await input.press('Shift+Delete');
    await expect(opener.getByText('test-doc.md', { exact: true })).toHaveCount(1);
    await input.fill('');

    while (!(await selected.count()) || !(await selected.textContent())?.includes('test-doc.md')) {
      await input.press('ArrowDown');
    }
    await input.press('Shift+Delete');
    await expect(opener.getByText('test-doc.md', { exact: true })).toHaveCount(0);
    await expect(input).toBeFocused();

    // The notice is above the dialog, and its button leaves the dialog open.
    const toast = page.getByRole('status').filter({ hasText: 'Removed from Recent.' });
    await toast.getByRole('button', { name: 'Undo' }).click();
    await expect(opener.getByText('test-doc.md', { exact: true })).toHaveCount(1);
    await expect(input).toBeFocused();

    await input.press('Escape');
    await expect(empty.getByRole('button', { name: /^test-doc\.md/ })).toBeVisible();
  });

  test('removing a recent file on the empty page offers Undo', async ({ page }) => {
    const empty = await emptyPageWithTwoRecents(page);
    await empty.getByRole('button', { name: /^test-doc\.md/ }).hover();
    await empty.getByRole('button', { name: 'Remove test-doc.md from Recent' }).click();
    const rows = empty.getByRole('button', { name: /^test-doc(-2)?\.md/ });
    await expect(rows).toHaveCount(1);
    const toast = page.getByRole('status').filter({ hasText: 'Removed from Recent.' });
    await toast.getByRole('button', { name: 'Undo' }).click();
    // Back in its old place, under the newer one.
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(1)).toContainText('test-doc.md');
  });

  test('removing a recent file from the keyboard moves focus to the next row', async ({ page }) => {
    const empty = await emptyPageWithTwoRecents(page);
    await empty.getByRole('button', { name: 'Remove test-doc-2.md from Recent' }).focus();
    await page.keyboard.press('Enter');
    await expect(empty.getByRole('button', { name: /^test-doc-2\.md/ })).toHaveCount(0);
    await expect(empty.getByRole('button', { name: /^test-doc\.md/ })).toBeFocused();
  });

  test('the empty page clears recent files, and Undo brings them back', async ({ page }) => {
    const empty = await emptyPageWithTwoRecents(page);
    await empty.getByTestId('no-file-open-clear-recent').click();
    await expect(empty.getByText('Recent', { exact: true })).toHaveCount(0);
    const toast = page.getByRole('status').filter({ hasText: 'Recent files cleared.' });
    // Waits for the restore to reach the server, so the reload reads it.
    const saved = page.waitForResponse(
      (r) =>
        r.url().includes('/api/preferences') &&
        r.request().method() === 'PUT' &&
        (r.request().postData() ?? '').includes('test-doc-2.md'),
    );
    await toast.getByRole('button', { name: 'Undo' }).click();
    await saved;
    await expect(empty.getByRole('button', { name: /^test-doc-2\.md/ })).toBeVisible();
    await expect(empty.getByRole('button', { name: /^test-doc\.md/ })).toBeVisible();

    // The restore was saved, not just shown.
    await page.reload();
    await expect(
      page.getByTestId('no-file-open').getByRole('button', { name: /^test-doc-2\.md/ }),
    ).toBeVisible({ timeout: 10_000 });
  });

  test('Clear in the opener closes it, and Undo brings the files back', async ({ page }) => {
    const empty = await emptyPageWithTwoRecents(page);
    await page.locator('button[title="Open file"]').first().click();
    const opener = fileOpener(page);
    await opener.getByRole('button', { name: 'Clear', exact: true }).click();
    await expect(page.getByPlaceholder('File path or name...')).toHaveCount(0);
    await expect(empty.getByText('Recent', { exact: true })).toHaveCount(0);
    const toast = page.getByRole('status').filter({ hasText: 'Recent files cleared.' });
    await toast.getByRole('button', { name: 'Undo' }).click();
    await expect(empty.getByRole('button', { name: /^test-doc-2\.md/ })).toBeVisible();
  });

  test('the palette clears recent files, and offers it only when there are some', async ({
    page,
  }) => {
    const empty = await emptyPageWithTwoRecents(page);
    await page.keyboard.press(withMod('k'));
    const input = page.getByPlaceholder('Type a command...');
    await input.fill('clear recent');
    await page.getByText('Clear recent files').click();
    await expect(empty.getByText('Recent', { exact: true })).toHaveCount(0);

    await page.keyboard.press(withMod('k'));
    await input.fill('clear recent');
    await expect(page.getByText('Clear recent files')).toHaveCount(0);
  });
});

// ---------------------------------------------------------------------------
// Author management tests
// ---------------------------------------------------------------------------

/** Get the author name input in the settings panel */
function authorInput(page: Page) {
  // The input is right after the "Author Name" heading in the settings panel
  return page.locator('input.w-60').first();
}

test.describe('Author management', () => {
  test('changing author name in settings persists on new comments', async ({ page }) => {
    await openFixture(page);

    // Open settings
    await page.locator(`button[title="Settings (${MOD_LABEL}+,)"]`).click();
    await expect(page.getByText('Author Name')).toBeVisible();

    // Change the author name
    const input = authorInput(page);
    await input.fill('TestReviewer');
    // Trigger onBlur to commit the change
    await input.blur();

    // Close settings
    await page.keyboard.press('Escape');

    // Add a comment — it should have the new author name
    await addComment(page, 'valid credentials', 'Author test comment');

    // The comment card should show the author name (use first(): the name also appears in the sidebar footer)
    await expect(page.getByText('TestReviewer').first()).toBeVisible();
  });

  test('author name persists across page reload', async ({ page }) => {
    await openFixture(page);

    // Open settings and change author
    await page.locator(`button[title="Settings (${MOD_LABEL}+,)"]`).click();
    const input = authorInput(page);
    await input.fill('PersistentUser');
    await input.blur();
    // Wait for the value to be committed before closing settings
    await expect(input).toHaveValue('PersistentUser');
    await page.keyboard.press('Escape');

    // Reload and verify — wait for the settings button (toolbar) to be ready,
    // not .prose, because the file may not reopen automatically after reload.
    await page.reload();
    await expect(page.locator(`button[title="Settings (${MOD_LABEL}+,)"]`)).toBeVisible({
      timeout: 10_000,
    });

    await page.locator(`button[title="Settings (${MOD_LABEL}+,)"]`).click();
    await expect(authorInput(page)).toHaveValue('PersistentUser');
  });

  test('author button in the sidebar footer shows current author', async ({ page }) => {
    await openFixture(page);

    // The default author "User" should be shown in the sidebar footer
    await expect(page.getByTitle('Click to change author name')).toContainText('User');
  });
});
