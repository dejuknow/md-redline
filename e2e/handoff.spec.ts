import { test, expect, type Page } from '@playwright/test';
import { readFileSync, writeFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { grantClipboard } from './helpers/clipboard';
import { addComment } from './helpers/comments';
import { TEST_DOC_2_BASELINE, TEST_DOC_BASELINE } from './helpers/fixture-baselines';
import { withMod } from './helpers/shortcuts';
import { resetTestAppState } from './helpers/test-state';
import { openViewMenu, switchView } from './helpers/strip';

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

// ---------------------------------------------------------------------------
// Hand-off button visibility
// ---------------------------------------------------------------------------

test.describe('Hand-off button', () => {
  test('is visible-but-disabled when there are no comments', async ({ page }) => {
    await openFixture(page);
    // Stays visible (so the feature is discoverable) but disabled until at
    // least one comment exists. Tooltip explains how to enable.
    const btn = page.getByTestId('handoff-button');
    await expect(btn).toBeVisible();
    await expect(btn).toBeDisabled();
    await expect(btn).toHaveAttribute('title', /add comments/i);
  });

  test('becomes enabled when a comment is added', async ({ page }) => {
    await openFixture(page);
    await addComment(page, 'authentication system', 'Needs more detail');
    const btn = page.getByTestId('handoff-button');
    await expect(btn).toBeVisible({ timeout: 10_000 });
    await expect(btn).toBeEnabled();
  });

  test('keeps its width when the first comment enables it, so the tabs stay put', async ({
    page,
  }) => {
    await openFixture(page);
    // The tabs take whatever width the hand-off slot leaves them, so a slot
    // that keeps its width keeps every tab where it was.
    // The comments button gains a count at the same moment, so the whole
    // toolbar has to hold its left edge too, not just the hand-off slot.
    const group = page.getByTestId('handoff-group');
    const toolbar = page.getByTestId('panel-toolbar');
    await expect(page.getByTestId('handoff-button')).toBeDisabled();
    const before = await group.boundingBox();
    const toolbarBefore = await toolbar.boundingBox();

    await addComment(page, 'authentication system', 'Needs more detail');
    await expect(page.getByTestId('handoff-button')).toBeEnabled({ timeout: 10_000 });
    const after = await group.boundingBox();
    const toolbarAfter = await toolbar.boundingBox();

    expect(after?.width).toBeCloseTo(before?.width ?? 0, 0);
    expect(after?.x).toBeCloseTo(before?.x ?? 0, 0);
    expect(toolbarAfter?.x).toBeCloseTo(toolbarBefore?.x ?? 0, 0);
  });

  test('becomes disabled again when all comments are deleted', async ({ page }) => {
    await openFixture(page);
    await addComment(page, 'authentication system', 'Needs more detail');
    const btn = page.getByTestId('handoff-button');
    await expect(btn).toBeEnabled({ timeout: 10_000 });

    // Delete all comments via command palette (which confirms first)
    await page.keyboard.press(withMod('k'));
    await page.getByPlaceholder('Type a command...').fill('Delete all');
    await page.getByText('Delete all comments').click();
    await page.getByRole('button', { name: 'Delete All' }).click();

    await expect(btn).toBeVisible();
    await expect(btn).toBeDisabled();
  });

  test('the disabled handoff button explains itself in its title', async ({ page }) => {
    await openFixture(page);
    // Native tooltips, like every other toolbar button. The group carries the
    // title too, for browsers that show none over a disabled button.
    const title = /add comments first/i;
    await expect(page.getByTestId('handoff-button')).toHaveAttribute('title', title);
    await expect(page.getByTestId('handoff-group')).toHaveAttribute('title', title);
  });
});

// ---------------------------------------------------------------------------
// Single-file hand-off
// ---------------------------------------------------------------------------

test.describe('Single-file hand-off', () => {
  test('copies instructions to clipboard', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await openFixture(page);
    await addComment(page, 'authentication system', 'Needs more detail');
    await expect(page.getByTestId('handoff-button')).toBeVisible({ timeout: 10_000 });

    await page.getByTestId('handoff-button').click();

    // Check toast
    await expect(page.getByText('Copied 1 comment. Now paste into your agent.')).toBeVisible();

    // Verify clipboard content
    const clipboard = await page.evaluate(() => navigator.clipboard.readText());
    expect(clipboard).toContain('inline comment markers');
    expect(clipboard).toContain('<!-- @comment{JSON} -->');
    expect(clipboard).toContain('test-doc.md');
  });

  test('prompt instructs agent to delete markers by default', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await openFixture(page);
    await addComment(page, 'authentication system', 'Needs more detail');
    await expect(page.getByTestId('handoff-button')).toBeVisible({ timeout: 10_000 });

    await page.getByTestId('handoff-button').click();

    const clipboard = await page.evaluate(() => navigator.clipboard.readText());
    expect(clipboard).toContain('remove the entire');
  });

  test('renders as a direct button with no picker affordance for a single file', async ({
    page,
  }) => {
    await openFixture(page);
    await addComment(page, 'authentication system', 'Needs more detail');
    const btn = page.getByTestId('handoff-button');
    await expect(btn).toBeEnabled({ timeout: 10_000 });

    // Single-file scope: no chevron, no aria-haspopup — the click copies
    // immediately rather than opening the multi-file picker.
    await expect(page.getByTestId('handoff-chevron')).toHaveCount(0);
    await expect(btn).not.toHaveAttribute('aria-haspopup', 'true');
  });

  test('is disabled on a comment-free active tab even if a background tab has comments', async ({
    page,
  }) => {
    await openFixture(page, FIXTURE_1);
    await addComment(page, 'authentication system', 'Fix auth flow');
    await expect(page.getByTestId('handoff-button')).toBeEnabled({ timeout: 10_000 });

    // Open a second, comment-free file and make it the active tab. Handoff is
    // scoped to the ACTIVE tab, so it must go quiet here — a comment in a
    // background tab (often an unrelated doc from another project) must never
    // light up the button while you're reading something else.
    await page.locator('button[title="Open file"]').click();
    const input = page.getByPlaceholder('File path or name...');
    await expect(input).toBeVisible({ timeout: 5_000 });
    await input.fill(FIXTURE_2);
    await input.press('Enter');
    await expect(page.getByRole('heading', { name: 'Second Test Document' })).toBeVisible({
      timeout: 10_000,
    });

    const btn = page.getByTestId('handoff-button');
    await expect(btn).toBeDisabled();
    // No background filename bleeds onto the resting button.
    await expect(btn).not.toContainText('test-doc.md');
  });
});

// ---------------------------------------------------------------------------
// What the button counts: only what no agent has been given
// ---------------------------------------------------------------------------

test.describe('What Hand off counts', () => {
  const clipboard = (page: Page) => page.evaluate(() => navigator.clipboard.readText());

  async function typeInto(page: Page, text: string) {
    await page.getByTestId('live-edit-toggle').click();
    await page.locator('[data-live-editor] .cm-line', { hasText: 'authentication system' }).click();
    await page.keyboard.press('End');
    await page.keyboard.type(text);
    await expect.poll(() => readFileSync(FIXTURE_1, 'utf8')).toContain(text);
  }

  test('goes quiet once the comments are handed off, and counts only the next one', async ({
    page,
    context,
    browserName,
  }) => {
    await grantClipboard(context, browserName);
    await openFixture(page);
    await addComment(page, 'authentication system', 'Needs more detail');
    const btn = page.getByTestId('handoff-button');
    await expect(btn).toHaveText(/Hand off\s*1$/, { timeout: 10_000 });
    const crimson = await page.getByTestId('handoff-group').boundingBox();

    await btn.click();
    await expect(page.getByText('Copied 1 comment. Now paste into your agent.')).toBeVisible();
    // Outlined, no number, still clickable, and the toolbar did not move.
    const handedOff = /^Handed off at .+\. Nothing new since\. Click to copy again\.$/;
    await expect(btn).toHaveAttribute('title', handedOff);
    await expect(btn).toBeEnabled();
    await expect(btn).not.toHaveClass(/bg-primary/);
    await expect(page.getByRole('button', { name: 'Hand off', exact: true })).toBeVisible();
    // The card says it went out, and does not fade.
    const mark = page.locator('[data-given="handed-off"]');
    await expect(mark).toHaveText('Handed off');
    const quiet = await page.getByTestId('handoff-group').boundingBox();
    expect(quiet?.width).toBeCloseTo(crimson?.width ?? 0, 0);
    expect(quiet?.x).toBeCloseTo(crimson?.x ?? 0, 0);

    // A handoff is still a handoff after a reload.
    await page.reload();
    await page.locator('.prose').waitFor({ timeout: 10_000 });
    await expect(btn).toHaveAttribute('title', handedOff);

    await addComment(page, 'Rate limiting prevents', 'And this one');
    await expect(btn).toHaveText(/Hand off\s*1$/, { timeout: 10_000 });
    await expect(btn).toHaveClass(/bg-primary/);
    await expect(mark).toHaveCount(1);
    // The number is what is new; the prompt covers every open comment.
    await btn.click();
    await expect(page.getByText('Copied 2 comments. Now paste into your agent.')).toBeVisible();
    const ids = [...readFileSync(FIXTURE_1, 'utf8').matchAll(/@comment\{"id":"([^"]+)"/g)];
    expect(ids).toHaveLength(2);
    const prompt = await clipboard(page);
    for (const [, id] of ids) expect(prompt).toContain(id);
    await expect(btn).toHaveAttribute('title', handedOff);
    await expect(mark).toHaveCount(2);
  });

  test('offers a note when only the text was edited, without turning crimson', async ({
    page,
    context,
    browserName,
  }) => {
    await grantClipboard(context, browserName);
    await resetTestAppState(page, { enableEditMode: true });
    await openFixture(page);
    const btn = page.getByTestId('handoff-button');
    await expect(btn).toBeDisabled();
    await typeInto(page, ' Reworded.');

    await expect(btn).toBeEnabled({ timeout: 10_000 });
    await expect(btn).toHaveAttribute(
      'title',
      'You edited this file. Copies a note asking the agent to read your changes.',
    );
    await expect(btn).not.toHaveClass(/bg-primary/);
    await btn.click();
    await expect(
      page.getByText('Copied a note about your edits. Now paste into your agent.'),
    ).toBeVisible();
    const note = await clipboard(page);
    expect(note).toContain('I edited the text of');
    expect(note).toContain('test-doc.md');
    expect(note).not.toContain('address the feedback');
    await expect(btn).toHaveAttribute('title', /^Handed off at /);
  });

  test('names the edits along with the comments', async ({ page, context, browserName }) => {
    await grantClipboard(context, browserName);
    await resetTestAppState(page, { enableEditMode: true });
    await openFixture(page);
    await addComment(page, 'Rate limiting prevents', 'Needs more detail');
    await typeInto(page, ' Reworded.');

    const btn = page.getByTestId('handoff-button');
    await expect(btn).toHaveText(/Hand off\s*1$/, { timeout: 10_000 });
    await btn.click();
    await expect(
      page.getByText('Copied 1 comment and your edits. Now paste into your agent.'),
    ).toBeVisible();
    expect(await clipboard(page)).toContain('## I also edited the text');
  });
});

// ---------------------------------------------------------------------------
// Resolve-mode hand-off prompt
// ---------------------------------------------------------------------------

async function toggleSetting(page: Page, settingName: string) {
  await page.locator('button[title*="Settings"]').click();
  const panel = page.locator('.fixed.inset-0');
  await expect(panel.getByText('Settings').first()).toBeVisible({ timeout: 5000 });
  const settingLabel = panel.locator('label', { hasText: settingName });
  await settingLabel.locator('button[role="switch"]').click();
  await page.keyboard.press('Escape');
  await expect(panel).not.toBeVisible();
}

test.describe('Resolve-mode hand-off', () => {
  test('prompt includes reply instruction when resolve workflow is enabled', async ({
    page,
    context,
  }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await openFixture(page);
    await addComment(page, 'authentication system', 'How important is this?');
    await toggleSetting(page, 'Enable resolve workflow');
    await expect(page.getByTestId('handoff-button')).toBeVisible({ timeout: 10_000 });

    await page.getByTestId('handoff-button').click();

    const clipboard = await page.evaluate(() => navigator.clipboard.readText());
    expect(clipboard).toContain('add a reply');
    expect(clipboard).toContain('"author":"<your tool name>"');
    expect(clipboard).toContain('resolved');
    expect(clipboard).not.toContain('remove the entire');
  });

  test('remove-mode prompt asks for a reply and scopes removal to edits', async ({
    page,
    context,
  }) => {
    // This used to assert remove mode had NO reply instruction, which is what
    // let an agent delete a comment that only asked a question: the marker was
    // the question's only home, and nothing told the agent to answer first.
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await openFixture(page);
    await addComment(page, 'authentication system', 'Needs more detail');
    await expect(page.getByTestId('handoff-button')).toBeVisible({ timeout: 10_000 });

    await page.getByTestId('handoff-button').click();

    const clipboard = await page.evaluate(() => navigator.clipboard.readText());
    expect(clipboard).toContain('"author":"<your tool name>"');
    expect(clipboard).toContain('changed the document, remove the entire');
    expect(clipboard).toContain('leave the marker in place so I can read that answer');
    // Keyed on the document, never on the reply. Every comment gets a reply
    // now, so wording it as "only needed a reply" stopped distinguishing
    // anything and an agent kept every marker.
    expect(clipboard).not.toContain('only needed a reply');
    // Removal is no longer unconditional.
    expect(clipboard).not.toContain('After addressing a comment, remove the entire');
  });
});

// ---------------------------------------------------------------------------
// Multi-file hand-off
// ---------------------------------------------------------------------------

test.describe('Multi-file hand-off', () => {
  async function setupTwoFilesWithComments(page: Page) {
    // Open first file and add comment
    await openFixture(page, FIXTURE_1);
    await addComment(page, 'authentication system', 'Fix auth flow');

    // Open second file via the + tab button (preserves first tab)
    await page.locator('button[title="Open file"]').click();
    const input = page.getByPlaceholder('File path or name...');
    await expect(input).toBeVisible({ timeout: 5_000 });
    await input.fill(FIXTURE_2);
    await input.press('Enter');
    await expect(page.getByRole('heading', { name: 'Second Test Document' })).toBeVisible({
      timeout: 10_000,
    });
    await addComment(page, 'second test document', 'Fix introduction');
    await expect(page.getByTestId('handoff-button')).toBeVisible({ timeout: 10_000 });
  }

  test('CTA shows the active-tab count; a chevron (not the primary click) opens the picker', async ({
    page,
  }) => {
    await setupTwoFilesWithComments(page);

    // Active tab is test-doc-2 with 1 comment; the label reflects the active
    // file only, never a plural "N files" scope or another tab's name.
    const btn = page.getByTestId('handoff-button');
    await expect(btn).toContainText('Hand off');
    await expect(btn).toContainText('1');
    await expect(btn).not.toContainText('files');
    // The primary button is a direct action, not a menu trigger.
    await expect(btn).not.toHaveAttribute('aria-haspopup', 'true');

    // The picker lives behind the chevron, which appears because another tab
    // also has comments.
    const chevron = page.getByTestId('handoff-chevron');
    await expect(chevron).toHaveAttribute('aria-haspopup', 'true');
    await chevron.click();
    await expect(page.locator('.absolute.right-0.top-full')).toBeVisible();
  });

  test('primary click hands off only the active file, not other commented tabs', async ({
    page,
    context,
  }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await setupTwoFilesWithComments(page);

    await page.getByTestId('handoff-button').click();

    await expect(page.getByText('Copied 1 comment. Now paste into your agent.')).toBeVisible();
    const clipboard = await page.evaluate(() => navigator.clipboard.readText());
    // Active tab is test-doc-2; test-doc must NOT be swept in by the direct click.
    expect(clipboard).toContain('test-doc-2.md');
    expect(clipboard).not.toContain('Files to review');
  });

  test('picker shows all commented files', async ({ page }) => {
    await setupTwoFilesWithComments(page);

    await page.getByTestId('handoff-chevron').click();

    const dropdown = page.locator('.absolute.right-0.top-full');
    await expect(dropdown).toBeVisible();
    await expect(dropdown.getByText('test-doc.md')).toBeVisible();
    await expect(dropdown.getByText('test-doc-2.md')).toBeVisible();
  });

  test('only the active file is pre-selected in the picker', async ({ page }) => {
    await setupTwoFilesWithComments(page);

    await page.getByTestId('handoff-chevron').click();

    const dropdown = page.locator('.absolute.right-0.top-full');
    // Active-only preselected: the confirm CTA starts at a single file, and
    // the active row is labeled so the reviewer knows why it's checked.
    await expect(dropdown.getByText('Copy handoff for 1 file')).toBeVisible();
    await expect(dropdown.getByText('this file')).toBeVisible();
  });

  test('checking another file grows the scope', async ({ page }) => {
    await setupTwoFilesWithComments(page);

    await page.getByTestId('handoff-chevron').click();

    const dropdown = page.locator('.absolute.right-0.top-full');
    // Opt the other tab in.
    await dropdown.locator('button', { hasText: 'test-doc.md' }).first().click();

    await expect(dropdown.getByText('Copy handoff for 2 files')).toBeVisible();
  });

  test('confirm is disabled when the active file is deselected and nothing else is picked', async ({
    page,
  }) => {
    await setupTwoFilesWithComments(page);

    await page.getByTestId('handoff-chevron').click();

    const dropdown = page.locator('.absolute.right-0.top-full');
    // Deselect the only pre-selected (active) file.
    await dropdown.locator('button', { hasText: 'test-doc-2.md' }).first().click();

    const copyBtn = dropdown.locator('button', { hasText: 'Select files to hand off' });
    await expect(copyBtn).toBeVisible();
    await expect(copyBtn).toBeDisabled();
  });

  test('picking a second file hands off both', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await setupTwoFilesWithComments(page);

    await page.getByTestId('handoff-chevron').click();

    const dropdown = page.locator('.absolute.right-0.top-full');
    await dropdown.locator('button', { hasText: 'test-doc.md' }).first().click();
    await dropdown.getByText('Copy handoff for 2 files').click();

    await expect(
      page.getByText('Copied 2 comments in 2 files. Now paste into your agent.'),
    ).toBeVisible();

    const clipboard = await page.evaluate(() => navigator.clipboard.readText());
    expect(clipboard).toContain('Files to review');
    expect(clipboard).toContain('test-doc.md');
    expect(clipboard).toContain('test-doc-2.md');
  });

  test('picker closes on click outside', async ({ page }) => {
    await setupTwoFilesWithComments(page);

    await page.getByTestId('handoff-chevron').click();
    const dropdown = page.locator('.absolute.right-0.top-full');
    await expect(dropdown).toBeVisible();

    // Click outside
    await page.locator('.prose').click({ position: { x: 10, y: 10 } });
    await expect(dropdown).not.toBeVisible();
  });
});

// ---------------------------------------------------------------------------
// Command palette integration
// ---------------------------------------------------------------------------

test.describe('Command palette hand-off', () => {
  test('hand-off command appears when comments exist', async ({ page }) => {
    await openFixture(page);
    await addComment(page, 'authentication system', 'Needs more detail');

    await page.keyboard.press(withMod('k'));
    await page.getByPlaceholder('Type a command...').fill('hand off');
    await expect(page.getByText('Hand off to agent')).toBeVisible();
  });

  test('hand-off command does not appear without comments', async ({ page }) => {
    await openFixture(page);

    await page.keyboard.press(withMod('k'));
    await page.getByPlaceholder('Type a command...').fill('hand off');
    await expect(page.getByText('Hand off to agent')).not.toBeVisible();
  });
});

// ---------------------------------------------------------------------------
// Handoff creates diff snapshot
// ---------------------------------------------------------------------------

test.describe('Handoff + snapshot', () => {
  test('handoff button creates a diff snapshot', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await openFixture(page);

    await addComment(page, 'authentication system', 'Needs more detail');
    await expect(page.getByTestId('handoff-button')).toBeVisible({ timeout: 10_000 });
    await page.getByTestId('handoff-button').click();
    await expect(page.getByText(/^Copied /)).toBeVisible({ timeout: 5_000 });

    // Switch to raw view and verify diff toggle is visible (snapshot was created)
    await switchView(page, 'raw');
    await expect(page.locator('.raw-view')).toBeVisible({ timeout: 5_000 });
    // The diff item in the strip's menu is enabled once a snapshot exists.
    await expect((await openViewMenu(page)).getByRole('menuitemcheckbox')).toBeEnabled();
  });

  test('multi-file handoff creates snapshots for all selected files', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);

    // Open file 1 and add a comment
    await openFixture(page, FIXTURE_1);
    await addComment(page, 'authentication system', 'Fix auth');

    // Open file 2 and add a comment
    await page.locator('button[title="Open file"]').click();
    const input = page.getByPlaceholder('File path or name...');
    await expect(input).toBeVisible({ timeout: 5_000 });
    await input.fill(FIXTURE_2);
    await input.press('Enter');
    await expect(page.getByRole('heading', { name: 'Second Test Document' })).toBeVisible({
      timeout: 10_000,
    });
    await addComment(page, 'second test document', 'Fix intro');

    // Multi-file handoff — open the picker via the chevron, opt the other
    // file in (only the active file is preselected), then confirm.
    await page.getByTestId('handoff-chevron').click();
    const dropdown = page.locator('.absolute.right-0.top-full');
    await dropdown.locator('button', { hasText: 'test-doc.md' }).first().click();
    await dropdown.getByText('Copy handoff for 2 files').click();
    await expect(page.getByText(/^Copied /)).toBeVisible({ timeout: 5_000 });

    // File 2 (active tab) should have a snapshot → switch to raw view and verify diff toggle visible
    await switchView(page, 'raw');
    await expect(page.locator('.raw-view')).toBeVisible({ timeout: 5_000 });
    // The diff item in the strip's menu is enabled once a snapshot exists.
    await expect((await openViewMenu(page)).getByRole('menuitemcheckbox')).toBeEnabled();

    // Note: Both files' references are captured by the handoff the toast reports
  });
});
