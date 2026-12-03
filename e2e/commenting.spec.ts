import { test, expect, type Page } from '@playwright/test';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { clickCardAction, clickReplyAction, getCard } from './helpers/comments';
import { TEST_DOC_BASELINE } from './helpers/fixture-baselines';
import { resetTestAppState } from './helpers/test-state';
import { withMod } from './helpers/shortcuts';
import { openCommentOptions, setRailDensity } from './helpers/strip';

/** A click on the bare window frame under the page: outside the prose and any form. */
async function clickFrame(page: Page) {
  const { width, height } = page.viewportSize()!;
  await page.mouse.click(width / 2, height - 3);
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const TEMP_FIXTURE_DIR = resolve(__dirname, '..', 'node_modules', '.md-redline-e2e');
const FIXTURE_ORIGINAL = TEST_DOC_BASELINE;
let fixtureDir = '';
let fixturePath = '';

// Restore the fixture file before each test so tests are independent
test.beforeEach(async ({ page }, testInfo) => {
  mkdirSync(TEMP_FIXTURE_DIR, { recursive: true });
  fixtureDir = resolve(
    TEMP_FIXTURE_DIR,
    `commenting-${process.pid}-${testInfo.retry}-${Date.now()}`,
  );
  mkdirSync(fixtureDir, { recursive: true });
  fixturePath = resolve(fixtureDir, 'test-doc.md');
  writeFileSync(fixturePath, FIXTURE_ORIGINAL);
  await resetTestAppState(page);
});

test.afterEach(async () => {
  // maxRetries/retryDelay: the app persists the doc via an atomic write
  // (temp file + rename under a lock), so a debounced save can land in
  // fixtureDir between readdir and rmdir and raise ENOTEMPTY. Retrying lets
  // the in-flight write settle before the directory is removed.
  if (fixtureDir)
    rmSync(fixtureDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** Open the test fixture file and wait for it to render */
async function openFixture(page: Page) {
  await page.goto(`/?file=${fixturePath}`);
  await expect(page.getByRole('heading', { name: 'Test Document' })).toBeVisible({
    timeout: 10_000,
  });
}

/**
 * Select text in the rendered markdown viewer by creating a real DOM selection.
 */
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
        // A real user can only select visible text; the pill hides itself when
        // its anchor is off-screen (CommentForm's anchorOffscreen guard). Bottom
        // anchors in a scrolled doc would otherwise land below the fold, so bring
        // the target into view before measuring and dispatching.
        node.parentElement?.scrollIntoView({ block: 'nearest' });
        const sel = window.getSelection()!;
        sel.removeAllRanges();
        sel.addRange(range);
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

/** Select text, fill the form, and submit — returns the comment text for assertions. */
async function addComment(page: Page, anchorText: string, commentText: string) {
  await selectText(page, anchorText);
  const commentBtn = page.locator('[data-comment-form] button', { hasText: 'Comment' });
  await expect(commentBtn).toBeVisible({ timeout: 5000 });
  await commentBtn.click();
  await page.getByPlaceholder('Add your comment...').fill(commentText);
  await page.locator('[data-comment-form]').getByRole('button', { name: 'Comment' }).click();
  await expect(page.getByText(commentText, { exact: true })).toBeVisible();
}

async function clickVisibleProsePointOutsideCommentForm(page: Page) {
  const point = await page.evaluate(() => {
    const proseRect = document.querySelector('.prose')?.getBoundingClientRect();
    const formRect = document.querySelector('[data-comment-form]')?.getBoundingClientRect();
    if (!proseRect || !formRect) return null;

    const candidates = [
      { x: proseRect.left + 24, y: proseRect.top + 24 },
      { x: proseRect.right - 24, y: proseRect.top + 24 },
      { x: proseRect.left + 24, y: proseRect.bottom - 24 },
      { x: proseRect.right - 24, y: proseRect.bottom - 24 },
    ];

    return (
      candidates.find(
        ({ x, y }) =>
          x < formRect.left || x > formRect.right || y < formRect.top || y > formRect.bottom,
      ) ?? null
    );
  });

  if (!point) {
    throw new Error('Could not find a prose click target outside the comment form');
  }

  await page.mouse.click(point.x, point.y);
}

/**
 * Bulk actions (Delete All) and search live on the List surface only; the
 * default Anchored density renders margin cards without that chrome.
 */
async function switchToListDensity(page: Page) {
  await setRailDensity(page, 'list');
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test.describe('File opening', () => {
  test('opens a file via URL query param', async ({ page }) => {
    await openFixture(page);
    // Tab shows filename
    await expect(
      page.locator('[data-doc-strip] button', { hasText: 'test-doc.md' }).first(),
    ).toBeVisible();
    // Rendered content visible
    await expect(page.getByRole('heading', { name: 'Section One' })).toBeVisible();
  });

  test('opens a file via the file opener dialog', async ({ page }) => {
    await page.goto('/');
    await page.locator('button[title="Open file"]').click();
    await page.getByPlaceholder('File path or name...').fill(fixturePath);
    await page.getByPlaceholder('File path or name...').press('Enter');
    await expect(page.getByRole('heading', { name: 'Test Document' })).toBeVisible({
      timeout: 10_000,
    });
  });
});

test.describe('Adding comments', () => {
  test('select text and add a comment via the floating form', async ({ page }) => {
    await openFixture(page);
    await addComment(page, 'valid credentials', 'This needs more detail about what valid means.');
  });

  test('newly added comment appears in the margin without activating it', async ({ page }) => {
    await openFixture(page);
    await addComment(page, 'valid credentials', 'Focus this new comment');

    // Default density is Anchored: the new comment's card sits at its anchor
    // in the margin, compact and inactive. Activating it on creation would
    // pin the card and shove the rest of the cluster (crit round 2, item 04).
    const card = page.locator('[data-margin-card-id]', { hasText: 'Focus this new comment' });
    await expect(card).toBeVisible();
    await expect(card).not.toHaveClass(/border-primary-border/);
  });

  test('comment is persisted to the markdown file', async ({ page }) => {
    await openFixture(page);
    await addComment(page, 'brute force attacks', 'Clarify the rate limit window.');

    await expect
      .poll(() => readFileSync(fixturePath, 'utf-8'), { timeout: 10_000 })
      .toContain('@comment');
    const content = readFileSync(fixturePath, 'utf-8');
    expect(content).toContain('@comment');
    expect(content).toContain('Clarify the rate limit window.');
  });
});

test.describe('Comment lifecycle', () => {
  test('delete a comment', async ({ page }) => {
    await openFixture(page);
    await addComment(page, 'hashed with bcrypt', 'Mention cost factor');

    await clickCardAction(page, 'Mention cost factor', 'Delete');

    await expect(page.getByText('Mention cost factor')).not.toBeVisible();
  });

  test('undo in the toast brings back a deleted comment', async ({ page }) => {
    await openFixture(page);
    await addComment(page, 'hashed with bcrypt', 'Mention cost factor');
    const highlight = page.locator('mark.comment-highlight', { hasText: 'hashed with bcrypt' });
    await expect(highlight).toBeVisible();

    await clickCardAction(page, 'Mention cost factor', 'Delete');

    await expect(page.getByText('Mention cost factor')).not.toBeVisible();
    await expect(highlight).toHaveCount(0);
    await expect
      .poll(() => readFileSync(fixturePath, 'utf-8'), { timeout: 10_000 })
      .not.toContain('Mention cost factor');
    const toast = page.getByRole('status').filter({ hasText: 'Comment deleted.' });
    await expect(toast).toBeVisible();

    await toast.getByRole('button', { name: 'Undo' }).click();

    await expect(getCard(page, 'Mention cost factor')).toBeVisible();
    await expect(highlight).toBeVisible();
    // The restore is written back to disk, not just to the page.
    await expect
      .poll(() => readFileSync(fixturePath, 'utf-8'), { timeout: 10_000 })
      .toContain('Mention cost factor');
  });

  test('Cmd+Z brings back a deleted comment after its toast has closed', async ({ page }) => {
    await openFixture(page);
    await addComment(page, 'hashed with bcrypt', 'Mention cost factor');
    const highlight = page.locator('mark.comment-highlight', { hasText: 'hashed with bcrypt' });
    await expect(highlight).toBeVisible();

    await clickCardAction(page, 'Mention cost factor', 'Delete');
    const toast = page.getByRole('status').filter({ hasText: 'Comment deleted.' });
    await expect(toast).toBeVisible();
    await toast.getByRole('button', { name: 'Dismiss notification' }).click();
    await expect(toast).toHaveCount(0);
    await expect
      .poll(() => readFileSync(fixturePath, 'utf-8'), { timeout: 10_000 })
      .not.toContain('Mention cost factor');

    await page.keyboard.press(withMod('z'));

    await expect(getCard(page, 'Mention cost factor')).toBeVisible();
    await expect(highlight).toBeVisible();
    await expect(page.getByRole('status').filter({ hasText: 'Comment restored.' })).toBeVisible();
    await expect
      .poll(() => readFileSync(fixturePath, 'utf-8'), { timeout: 10_000 })
      .toContain('Mention cost factor');
  });

  test('Cmd+Z in the reply field leaves a deleted comment deleted', async ({ page }) => {
    await openFixture(page);
    await addComment(page, 'hashed with bcrypt', 'Mention cost factor');
    await addComment(page, 'brute force attacks', 'Clarify the rate limit window.');

    await clickCardAction(page, 'Mention cost factor', 'Delete');
    await expect(getCard(page, 'Mention cost factor')).toHaveCount(0);
    await expect
      .poll(() => readFileSync(fixturePath, 'utf-8'), { timeout: 10_000 })
      .not.toContain('Mention cost factor');

    const other = getCard(page, 'Clarify the rate limit window.');
    await other.getByText('Clarify the rate limit window.').click();
    await other.getByRole('button', { name: 'Write a reply...' }).click();
    const field = other.getByPlaceholder('Write a reply...');
    await field.fill('more context');
    await field.press(withMod('z'));

    // The field keeps its own undo; the delete stays. A restore would land
    // within a frame and a save soon after, so give it time to show up.
    await page.waitForTimeout(500);
    await expect(getCard(page, 'Mention cost factor')).toHaveCount(0);
    expect(readFileSync(fixturePath, 'utf-8')).not.toContain('Mention cost factor');
    await expect(page.getByRole('status').filter({ hasText: 'Comment restored.' })).toHaveCount(0);
  });

  test('Cmd+Z waits while a confirm dialog is open', async ({ page }) => {
    await openFixture(page);
    await addComment(page, 'hashed with bcrypt', 'Mention cost factor');
    await addComment(page, 'brute force attacks', 'Clarify the rate limit window.');
    await clickCardAction(page, 'Mention cost factor', 'Delete');
    await expect(getCard(page, 'Mention cost factor')).toHaveCount(0);
    await expect
      .poll(() => readFileSync(fixturePath, 'utf-8'), { timeout: 10_000 })
      .not.toContain('Mention cost factor');

    await page.keyboard.press(withMod('k'));
    await page.getByPlaceholder('Type a command...').fill('delete all comments');
    await page.locator('button[data-selected]', { hasText: 'Delete all comments' }).click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toBeVisible();

    // The comment would come back behind the dialog, which counts without it.
    await page.keyboard.press(withMod('z'));
    await page.waitForTimeout(500);
    await expect(getCard(page, 'Mention cost factor')).toHaveCount(0);
    expect(readFileSync(fixturePath, 'utf-8')).not.toContain('Mention cost factor');

    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await page.keyboard.press(withMod('z'));
    await expect(getCard(page, 'Mention cost factor')).toBeVisible();
  });

  test('the command palette offers Undo delete after a delete', async ({ page }) => {
    await openFixture(page);
    await addComment(page, 'hashed with bcrypt', 'Mention cost factor');

    await page.keyboard.press(withMod('k'));
    const input = page.getByPlaceholder('Type a command...');
    await input.fill('undo');
    await expect(page.locator('button[data-selected]', { hasText: 'Undo delete' })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(input).not.toBeVisible();

    await clickCardAction(page, 'Mention cost factor', 'Delete');
    await expect(getCard(page, 'Mention cost factor')).toHaveCount(0);
    await expect
      .poll(() => readFileSync(fixturePath, 'utf-8'), { timeout: 10_000 })
      .not.toContain('Mention cost factor');

    await page.keyboard.press(withMod('k'));
    await input.fill('undo');
    await page.locator('button[data-selected]', { hasText: 'Undo delete' }).click();

    await expect(getCard(page, 'Mention cost factor')).toBeVisible();
    await expect
      .poll(() => readFileSync(fixturePath, 'utf-8'), { timeout: 10_000 })
      .toContain('Mention cost factor');
  });

  test('delete all shows confirm dialog and cancelling keeps comments', async ({ page }) => {
    await openFixture(page);
    await addComment(page, 'valid credentials', 'First comment');
    await addComment(page, 'brute force attacks', 'Second comment');

    // Delete All lives on the List surface; switch density first.
    await switchToListDensity(page);
    await page.getByRole('button', { name: 'Delete All' }).click();

    // Confirm dialog should appear
    const dialog = page.locator('.fixed.inset-0');
    await expect(dialog.getByRole('heading', { name: 'Delete all comments' })).toBeVisible();
    await expect(dialog.getByText('This will permanently delete all comments.')).toBeVisible();

    // Cancel — comments should remain
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByText('First comment')).toBeVisible();
    await expect(page.getByText('Second comment')).toBeVisible();
  });

  test('delete all confirm dialog removes all comments', async ({ page }) => {
    await openFixture(page);
    await addComment(page, 'valid credentials', 'Comment A');
    await addComment(page, 'brute force attacks', 'Comment B');

    await switchToListDensity(page);
    await page.getByRole('button', { name: 'Delete All' }).click();

    // Confirm deletion
    const dialog = page.locator('.fixed.inset-0');
    await dialog.getByRole('button', { name: 'Delete All' }).click();

    await expect(page.getByText('Comment A')).not.toBeVisible();
    await expect(page.getByText('Comment B')).not.toBeVisible();
  });

  test('delete all confirm dialog closes on Escape', async ({ page }) => {
    await openFixture(page);
    await addComment(page, 'valid credentials', 'Escape test comment');

    await switchToListDensity(page);
    await page.getByRole('button', { name: 'Delete All' }).click();
    await expect(page.getByText('This will permanently delete all comments.')).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(page.getByText('This will permanently delete all comments.')).not.toBeVisible();
    await expect(page.getByText('Escape test comment')).toBeVisible();
  });
});

test.describe('Bulk actions outside List density', () => {
  test('the comments menu deletes every comment while Anchored density is active', async ({
    page,
  }) => {
    await openFixture(page);
    await addComment(page, 'valid credentials', 'Kebab comment A');
    await addComment(page, 'brute force attacks', 'Kebab comment B');

    // No density switch: the point is that this works from Anchored, where
    // the List footer's Delete All button doesn't exist.
    const menu = await openCommentOptions(page);
    await expect(menu.locator('[data-rail-density="anchored"]')).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await menu.getByText('Delete all comments…').click();
    await page.locator('.fixed.inset-0').getByRole('button', { name: 'Delete All' }).click();

    await expect(page.getByText('Kebab comment A')).not.toBeVisible();
    await expect(page.getByText('Kebab comment B')).not.toBeVisible();
  });

  test('the comments menu offers no bulk actions until there are comments', async ({ page }) => {
    await openFixture(page);
    let menu = await openCommentOptions(page);
    await expect(menu.getByText('Delete all comments…')).toHaveCount(0);
    await page.keyboard.press('Escape');

    await addComment(page, 'valid credentials', 'Only comment');
    menu = await openCommentOptions(page);
    await expect(menu.getByText('Delete all comments…')).toBeVisible();
  });

  test('the palette delete-all confirms first, and cancelling keeps the comments', async ({
    page,
  }) => {
    await openFixture(page);
    await addComment(page, 'valid credentials', 'Palette comment');

    await page.keyboard.press(withMod('k'));
    await page.getByPlaceholder('Type a command...').fill('Delete all');
    await page.getByText('Delete all comments').click();

    const dialog = page.locator('.fixed.inset-0');
    await expect(dialog.getByRole('heading', { name: 'Delete all comments' })).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByText('Palette comment')).toBeVisible();
  });
});

test.describe('Comment editing and replies', () => {
  test('edit a comment', async ({ page }) => {
    await openFixture(page);
    await addComment(page, 'tracked per IP address', 'Original edit text');

    await clickCardAction(page, 'Original edit text', 'Edit');

    // The edit textarea is inside the sidebar; locate it directly
    const editArea = page.locator('.group.rounded-lg textarea').first();
    await expect(editArea).toBeVisible();
    // fill() clears then types — avoids re-render issues from a separate clear()
    await editArea.fill('Updated comment text');
    // exact: the diff toggle's disabled tooltip contains "saves a copy", which
    // a substring match on "Save" also picks up.
    await page.getByRole('button', { name: 'Save', exact: true }).click();

    await expect(page.getByText('Updated comment text')).toBeVisible();
    await expect(page.getByText('Original edit text')).not.toBeVisible();
  });

  test('add a reply to a comment', async ({ page }) => {
    await openFixture(page);
    await addComment(page, 'double-submit cookie pattern', 'Is this still best practice?');

    const card = getCard(page, 'Is this still best practice?');
    // Activate the card: creation no longer does this automatically, and a
    // compact (inactive) card collapses its reply thread to a count instead
    // of rendering replies inline.
    await card.getByText('Is this still best practice?').click();
    // Open the composer from the reply field at the bottom of the card
    await card.getByRole('button', { name: 'Write a reply...' }).click();

    const replyArea = card.getByPlaceholder('Write a reply...');
    await expect(replyArea).toBeVisible();
    await replyArea.fill('Yes, still recommended per OWASP.');

    // Click the Reply submit button (the one inside the reply form, not the field)
    await card.locator('textarea + div').getByRole('button', { name: 'Reply' }).click();

    await expect(page.getByText('Yes, still recommended per OWASP.')).toBeVisible();
  });

  test('every reply goes through the field, and no footer Reply exists', async ({ page }) => {
    await openFixture(page);
    await addComment(page, 'double-submit cookie pattern', 'Thread reply field');

    const card = getCard(page, 'Thread reply field');
    await card.getByText('Thread reply field').click();
    // A selected open card offers the field whatever its reply count, and never
    // a footer Reply button.
    await expect(card.getByRole('button', { name: 'Reply', exact: true })).toHaveCount(0);
    // The thread bar's trash deletes the whole thread, and says so once there
    // is more than the comment in it.
    const threadBar = card.locator('[data-thread-bar]');
    await expect(threadBar.getByRole('button', { name: 'Delete', exact: true })).toBeVisible();
    await card.getByRole('button', { name: 'Write a reply...' }).click();
    await card.getByPlaceholder('Write a reply...').fill('First reply');
    await card.locator('textarea + div').getByRole('button', { name: 'Reply' }).click();
    await expect(card.locator('[data-reply-id]')).toHaveCount(1);
    await expect(threadBar.getByRole('button', { name: 'Delete thread' })).toBeVisible();

    // With a reply in the thread the field sits under it.
    await expect(card.getByRole('button', { name: 'Reply', exact: true })).toHaveCount(0);
    await card.getByRole('button', { name: 'Write a reply...' }).click();
    await card.getByPlaceholder('Write a reply...').fill('Second reply');
    await card.locator('textarea + div').getByRole('button', { name: 'Reply' }).click();

    await expect(card.locator('[data-reply-id]')).toHaveCount(2);
    await expect(card.locator('[data-reply-id]').last()).toContainText('Second reply');
  });

  test('edit and delete a reply', async ({ page }) => {
    await openFixture(page);
    await addComment(page, 'double-submit cookie pattern', 'Reply lifecycle');

    const card = getCard(page, 'Reply lifecycle');
    // Activate the card: creation no longer does this automatically, and a
    // compact (inactive) card collapses its reply thread to a count instead
    // of rendering replies inline (needed below for the [data-reply-id] node).
    await card.getByText('Reply lifecycle').click();
    await card.getByRole('button', { name: 'Write a reply...' }).click();

    const replyArea = card.getByPlaceholder('Write a reply...');
    await expect(replyArea).toBeVisible();
    await replyArea.fill('Initial reply text');
    await card.locator('textarea + div').getByRole('button', { name: 'Reply' }).click();

    const reply = card.locator('[data-reply-id]').first();
    await expect(reply).toContainText('Initial reply text');

    await clickReplyAction(reply, 'Edit');
    const replyEditArea = reply.getByRole('textbox');
    await expect(replyEditArea).toBeVisible();
    await replyEditArea.fill('Updated reply text');
    await reply.getByRole('button', { name: 'Save' }).click();

    await expect(reply).toContainText('Updated reply text');
    await expect(reply).not.toContainText('Initial reply text');

    await clickReplyAction(reply, 'Delete reply');
    await expect(card.locator('[data-reply-id]')).toHaveCount(0);
  });

  test('opening an editor on another comment closes the previous editor', async ({ page }) => {
    await openFixture(page);
    await addComment(page, 'valid credentials', 'First comment');
    await addComment(page, 'double-submit cookie pattern', 'Second comment');

    const secondCard = getCard(page, 'Second comment');
    // Activate the card: creation no longer does this automatically, and a
    // compact (inactive) card collapses its reply thread to a count instead
    // of rendering replies inline (needed below for the [data-reply-id] node).
    await secondCard.getByText('Second comment').click();
    await secondCard.getByRole('button', { name: 'Write a reply...' }).click();
    await secondCard.getByPlaceholder('Write a reply...').fill('Second reply');
    await secondCard.locator('textarea + div').getByRole('button', { name: 'Reply' }).click();

    const firstCard = getCard(page, 'First comment');
    await clickCardAction(page, 'First comment', 'Edit');
    await expect(firstCard.locator('textarea')).toHaveCount(1);

    // Selecting the first card collapsed the second one's thread; select it
    // again so its reply row, and that row's Edit, are on screen.
    await secondCard.getByText('Second comment').click();
    const secondReply = secondCard.locator('[data-reply-id]').first();
    await expect(secondCard.locator('[data-reply-id]')).toHaveCount(1);
    await clickReplyAction(secondReply, 'Edit');

    await expect(firstCard.locator('textarea')).toHaveCount(0);
    await expect(secondReply.getByRole('textbox')).toBeVisible();

    await clickCardAction(page, 'First comment', 'Edit');
    await expect(firstCard.locator('textarea')).toHaveCount(1);
    await expect(secondReply.getByRole('textbox')).toHaveCount(0);
  });
});

test.describe('Sidebar filtering', () => {
  test('search filters comments by text', async ({ page }) => {
    await openFixture(page);

    await addComment(page, 'valid credentials', 'Fix authentication flow');
    await addComment(page, 'brute force attacks', 'Improve rate limiting');

    // Search lives on the List surface; switch density first.
    await switchToListDensity(page);
    await page.getByPlaceholder('Search').fill('rate');

    await expect(page.getByText('Improve rate limiting')).toBeVisible();
    await expect
      .poll(async () => getCard(page, 'Fix authentication flow').isVisible(), { timeout: 10_000 })
      .toBe(false);
  });
});

test.describe('View modes', () => {
  test('toggle raw markdown view', async ({ page }) => {
    await openFixture(page);

    await page.locator('button[title="View raw markdown"]').click();
    await expect(page.locator('.raw-view-table', { hasText: '# Test Document' })).toBeVisible();

    await page.locator('button[title="Switch to rendered view"]').click();
    await expect(page.locator('h1', { hasText: 'Test Document' })).toBeVisible();
  });
});

test.describe('Keyboard navigation', () => {
  test('N and P keys cycle through comments', async ({ page }) => {
    await openFixture(page);

    await addComment(page, 'valid credentials', 'First comment');
    await addComment(page, 'brute force attacks', 'Second comment');

    // Clear selection
    await page.keyboard.press('Escape');

    // Press N to jump to first comment
    await page.keyboard.press('n');
    await expect(getCard(page, 'First comment')).toHaveClass(/ring-1/);

    // Press N again to jump to second
    await page.keyboard.press('n');
    await expect(getCard(page, 'Second comment')).toHaveClass(/ring-1/);

    // Press P to go back to first
    await page.keyboard.press('p');
    await expect(getCard(page, 'First comment')).toHaveClass(/ring-1/);
  });
});

test.describe('Comment form click-outside dismiss', () => {
  test('clicking outside dismisses expanded form when text is empty', async ({ page }) => {
    await openFixture(page);
    await selectText(page, 'valid credentials');

    // Expand the comment form
    const commentBtn = page.locator('[data-comment-form] button', { hasText: 'Comment' });
    await expect(commentBtn).toBeVisible({ timeout: 5000 });
    await commentBtn.click();

    // Form should be expanded (textarea visible)
    const textarea = page.getByPlaceholder('Add your comment...');
    await expect(textarea).toBeVisible();

    // Click outside the form on the window frame (not prose, not form)
    await clickFrame(page);

    // Form should be dismissed
    await expect(textarea).not.toBeVisible();
  });

  test('clicking in prose area dismisses expanded form when text is empty', async ({ page }) => {
    await openFixture(page);
    await selectText(page, 'valid credentials');

    const commentBtn = page.locator('[data-comment-form] button', { hasText: 'Comment' });
    await expect(commentBtn).toBeVisible({ timeout: 5000 });
    await commentBtn.click();

    const textarea = page.getByPlaceholder('Add your comment...');
    await expect(textarea).toBeVisible();

    // Click in the prose/markdown viewer area at a point that is actually outside the form.
    await clickVisibleProsePointOutsideCommentForm(page);

    // Form should be dismissed — this is the key regression test
    await expect(textarea).not.toBeVisible({ timeout: 3000 });
  });

  test('clicking outside does NOT dismiss when form has text', async ({ page }) => {
    await openFixture(page);
    await selectText(page, 'valid credentials');

    const commentBtn = page.locator('[data-comment-form] button', { hasText: 'Comment' });
    await expect(commentBtn).toBeVisible({ timeout: 5000 });
    await commentBtn.click();

    const textarea = page.getByPlaceholder('Add your comment...');
    await expect(textarea).toBeVisible();
    await textarea.fill('Some draft text');

    // Click outside the form on the window frame
    await clickFrame(page);

    // Form should still be visible because it has text
    await expect(textarea).toBeVisible();
  });
});

test.describe('Comment form placement', () => {
  test('a long paste keeps the form and its buttons on screen', async ({ page }) => {
    await openFixture(page);
    await selectText(page, 'This is a test document');
    await page.locator('[data-comment-form] button', { hasText: 'Comment' }).click();
    const form = page.locator('[data-comment-form]');
    const textarea = page.getByPlaceholder('Add your comment...');
    await expect(textarea).toBeFocused();

    // One input event, the way a paste or a dictation tool delivers text. Typed
    // text re-measured the form on the next key, so it hid the bug.
    await page.keyboard.insertText(
      Array.from({ length: 20 }, (_, i) => `Line ${i + 1} of a long comment`).join('\n'),
    );

    await expect(form).toBeInViewport({ ratio: 1 });
    await expect(form.getByRole('button', { name: 'Comment' })).toBeInViewport({ ratio: 1 });
    // Typed text makes it a draft, so Discard stands where Cancel was. Every
    // button still sits inside the form, not clipped by its edge.
    await expect(form.getByRole('button', { name: 'Discard draft' })).toBeInViewport({ ratio: 1 });
    await expect(form.getByRole('button', { name: 'Cancel' })).toHaveCount(0);
    const formBox = (await form.boundingBox())!;
    const commentBox = (await form.getByRole('button', { name: 'Comment' }).boundingBox())!;
    expect(commentBox.x + commentBox.width).toBeLessThanOrEqual(formBox.x + formBox.width);
  });

  test('the comment box grows for text that wraps without an input event', async ({ page }) => {
    await openFixture(page);
    // The box floats outside Anchored density. In the margin it is four lines
    // tall and scrolls, so it never grows there.
    await switchToListDensity(page);
    await selectText(page, 'This is a test document');
    await page.locator('[data-comment-form] button', { hasText: 'Comment' }).click();
    const textarea = page.getByPlaceholder('Add your comment...');
    await expect(textarea).toBeFocused();
    await page.keyboard.insertText('which of these activity sources are');

    // macOS inline predictions in WebKit draw the rest of a word after the
    // caret, wrapping it onto a second line, and fire no input event. Setting
    // the value directly is the nearest Chromium gets: the text wraps while
    // React's value stays the same, so nothing that waits on it re-measures.
    // The box used to stay one line tall with the second line clipped.
    const clipped = await textarea.evaluate(async (el: HTMLTextAreaElement) => {
      const oneLine = el.clientHeight;
      el.value = `${el.value} reliable enough to act on, and which ones are hours old`;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return { oneLine, now: el.clientHeight, content: el.scrollHeight };
    });
    expect(clipped.now).toBeGreaterThan(clipped.oneLine);
    expect(clipped.content).toBeLessThanOrEqual(clipped.now);
  });
});

test.describe('Sidebar toggle', () => {
  test.use({ viewport: { width: 1600, height: 900 } });

  test('sidebar toggle button hides and shows the rail', async ({ page }) => {
    await openFixture(page);
    // A card for the rail to show: on a comment-free file the toggle reads
    // off until it brings up the rail's empty note.
    await addComment(page, 'valid credentials', 'Rail note');

    const toggleBtn = page.locator('button[title*="Toggle comments rail"]');
    const rail = page.locator('[data-comments-rail]');

    // Rail is shown by default at a viewport wide enough to fit it.
    await expect(rail).toBeVisible();
    await expect(toggleBtn).toHaveAttribute('aria-pressed', 'true');

    // Toggle off
    await toggleBtn.click();
    await expect(rail).not.toBeVisible();
    await expect(toggleBtn).toHaveAttribute('aria-pressed', 'false');

    // Toggle on
    await toggleBtn.click();
    await expect(rail).toBeVisible();
    await expect(toggleBtn).toHaveAttribute('aria-pressed', 'true');
  });
});

test.describe('List density scroll isolation', () => {
  test.use({ viewport: { width: 1600, height: 900 } });

  test('List density pins and scrolls independently of the document', async ({ page }) => {
    await openFixture(page);

    // Enough comments to overflow both the pinned list's viewport height and
    // (via the Anchored layout's stacked card heights, which drive the page's
    // minHeight regardless of density) the document itself.
    const anchors = [
      'valid credentials',
      'brute force attacks',
      'tracked per IP address',
      'hashed with bcrypt',
      'double-submit cookie pattern',
      'temporarily locked',
      'HTTP-only cookies',
      'email and password login',
      'multiple paragraphs',
      'validates all inputs',
    ];
    for (const [i, anchor] of anchors.entries()) {
      await addComment(page, anchor, `List overflow comment ${i + 1}`);
    }

    await switchToListDensity(page);

    const railHeader = page.locator('[data-comments-rail] > .sticky');
    const before = await railHeader.boundingBox();

    // Scroll the document deep; the pinned rail must not scroll away. It
    // starts below the scroller's 12px top padding and pins at its top, so it
    // may rise by that much and no more.
    await page.locator('[data-doc-page]').hover();
    await page.mouse.wheel(0, 2000);
    await page.waitForTimeout(200);
    const after = await railHeader.boundingBox();
    expect(Math.abs(after!.y - before!.y)).toBeLessThanOrEqual(13);

    // The list scrolls on its own without moving the document.
    const scrollTopBefore = await page
      .locator('[data-doc-page]')
      .evaluate((el) => el.parentElement!.scrollTop);
    const list = page.locator('[data-comments-rail] .overflow-y-auto').first();
    await list.hover();
    await page.mouse.wheel(0, 300);
    await page.waitForTimeout(100);
    const scrollTopAfter = await page
      .locator('[data-doc-page]')
      .evaluate((el) => el.parentElement!.scrollTop);
    expect(scrollTopAfter).toBe(scrollTopBefore);
  });
});
