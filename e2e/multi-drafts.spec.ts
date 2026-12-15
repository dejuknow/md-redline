import { test, expect, type Locator, type Page } from '@playwright/test';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { TABLE_DUPLICATES_DOC_BASELINE, TEST_DOC_BASELINE } from './helpers/fixture-baselines';
import {
  addComment,
  commentsDrawer,
  commentsToggle,
  openCommentsDrawer,
  selectText,
  selectTextOccurrence,
  switchToListDensity,
} from './helpers/comments';
import { grantClipboard } from './helpers/clipboard';
import { openCommentOptions, setRailDensity } from './helpers/strip';
import { withMod } from './helpers/shortcuts';
import { persistedDraftsFile, resetTestAppState } from './helpers/test-state';
import { pendingSelectionText, pendingSelectionTexts } from './helpers/pending-selection';

/**
 * Several unsent comment drafts per file: set aside on a new selection or
 * Escape, shown as margin cards (or a Drafts section where the margin cannot
 * show), kept on disk across reloads, made stale by an edit to the file, and
 * never counted or posted as comments until the reader posts them.
 */

const __dirname = dirname(fileURLToPath(import.meta.url));
const TEMP_FIXTURE_DIR = resolve(__dirname, '..', 'node_modules', '.md-redline-e2e');

let fixtureDir = '';
let fixturePath = '';

test.beforeEach(async ({ page }, testInfo) => {
  mkdirSync(TEMP_FIXTURE_DIR, { recursive: true });
  fixtureDir = resolve(TEMP_FIXTURE_DIR, `drafts-${process.pid}-${testInfo.retry}-${Date.now()}`);
  mkdirSync(fixtureDir, { recursive: true });
  fixturePath = resolve(fixtureDir, 'drafts-doc.md');
  writeFileSync(fixturePath, TEST_DOC_BASELINE);
  // Wide enough for the margin rail.
  await page.setViewportSize({ width: 1500, height: 950 });
  await resetTestAppState(page);
});

test.afterEach(() => {
  if (fixtureDir) rmSync(fixtureDir, { recursive: true, force: true });
});

const form = (page: Page) => page.locator('[data-comment-form]');
const draftField = (page: Page) => page.getByPlaceholder('Add your comment...');
const draftCards = (page: Page) => page.locator('[data-draft-card]');
const draftCard = (page: Page, text: string) =>
  page.locator('[data-draft-card]', { hasText: text });
const draftMarks = (page: Page) => page.locator('mark.comment-highlight-draft');
const tab = (page: Page, name: string) =>
  page.locator('[data-doc-strip] button', { hasText: name }).first();

async function openFixture(page: Page, heading = 'Test Document') {
  await page.goto(`/?file=${fixturePath}`);
  await expect(page.getByRole('heading', { name: heading, exact: true })).toBeVisible({
    timeout: 10_000,
  });
}

async function expandComposer(page: Page) {
  const commentBtn = form(page).getByRole('button', { name: 'Comment' });
  await expect(commentBtn).toBeVisible({ timeout: 5000 });
  await commentBtn.click();
  await expect(draftField(page)).toBeVisible();
}

/** Select text, open the composer on it and type, without posting. */
async function startDraft(page: Page, anchorText: string, text: string) {
  await selectText(page, anchorText);
  await expandComposer(page);
  await draftField(page).fill(text);
}

/** Start a draft and set it aside with Escape, so it is a card. */
async function parkDraft(page: Page, anchorText: string, text: string) {
  await startDraft(page, anchorText, text);
  await page.keyboard.press('Escape');
  await expect(draftField(page)).toHaveCount(0);
  await expect(draftCard(page, text)).toBeVisible();
}

/** Viewport points at the start and the end of the first rendered `text`. */
async function textEnds(page: Page, text: string) {
  return page.evaluate((target) => {
    const walker = document.createTreeWalker(
      document.querySelector('.prose')!,
      NodeFilter.SHOW_TEXT,
    );
    let node: Text | null;
    while ((node = walker.nextNode() as Text | null)) {
      const idx = node.textContent!.indexOf(target);
      if (idx < 0) continue;
      const first = document.createRange();
      first.setStart(node, idx);
      first.setEnd(node, idx + 1);
      const last = document.createRange();
      last.setStart(node, idx + target.length - 1);
      last.setEnd(node, idx + target.length);
      const a = first.getBoundingClientRect();
      const b = last.getBoundingClientRect();
      return {
        start: { x: a.left + 1, y: a.top + a.height / 2 },
        end: { x: b.right - 1, y: b.top + b.height / 2 },
        middle: { x: (a.left + b.right) / 2, y: a.top + a.height / 2 },
      };
    }
    throw new Error(`Text "${target}" not found`);
  }, text);
}

/** The stored drafts on disk, for checks that a write has landed. */
function storedDrafts(): { text: string; failed: boolean }[] {
  if (!existsSync(persistedDraftsFile)) return [];
  try {
    const data = JSON.parse(readFileSync(persistedDraftsFile, 'utf8')) as {
      drafts?: Record<string, { text: string; failed: boolean }>;
    };
    return Object.values(data.drafts ?? {})
      .map((d) => ({ text: d.text, failed: d.failed }))
      .sort((a, b) => a.text.localeCompare(b.text));
  } catch {
    return [];
  }
}

function storedDraftTexts(): string[] {
  return storedDrafts().map((d) => d.text);
}

/** A rect read twice, 150ms apart, with the same answer. */
async function settledRect(locator: Locator) {
  let prev = '';
  for (let i = 0; i < 30; i++) {
    const rect = await locator.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return JSON.stringify({ x: r.x, y: r.y, width: r.width, height: r.height });
    });
    if (rect === prev) return JSON.parse(rect) as Record<string, number>;
    prev = rect;
    await locator.page().waitForTimeout(150);
  }
  throw new Error('Rect never settled');
}

/** Rewrite the file and wait until the page shows the new text. */
async function editFile(page: Page, content: string, shows: string) {
  await expect(async () => {
    writeFileSync(fixturePath, content);
    await expect(page.locator('.prose')).toContainText(shows, { timeout: 2000 });
  }).toPass({ timeout: 15_000 });
}

function commentMarkers(content: string): number {
  return content.match(/<!-- @comment\{/g)?.length ?? 0;
}

test.describe('Multiple comment drafts', () => {
  test('a real mouse drag sets a typed comment aside', async ({ page }) => {
    await openFixture(page);
    await startDraft(page, 'valid credentials', 'First thought, from a drag');
    // The gutter opened with the composer; aim once the page has settled.
    await settledRect(page.locator('.prose p').first());

    // A drag as a reader makes it, with the composer open and locked. The
    // composer floats below its passage, so each gesture lands on text it
    // does not cover.
    const drag = await textEnds(page, 'end-to-end testing');
    await page.mouse.move(drag.start.x, drag.start.y);
    await page.mouse.down();
    await page.mouse.move(drag.end.x, drag.end.y, { steps: 8 });
    await page.mouse.up();

    await expect(draftCard(page, 'First thought, from a drag')).toBeVisible();
    await expect(draftMarks(page)).toHaveText(['valid credentials']);
    await expect.poll(() => pendingSelectionText(page)).toBe('end-to-end testing');
    await expandComposer(page);
    await expect(draftField(page)).toHaveValue('');
    await draftField(page).fill('Second thought, before a double-click');

    // A double-click on a word sets that one aside too.
    const word = await textEnds(page, 'hashed');
    await page.mouse.dblclick(word.middle.x, word.middle.y);
    await expect(draftCard(page, 'Second thought, before a double-click')).toBeVisible();
    await expect.poll(() => pendingSelectionText(page)).toBe('hashed');
    await expandComposer(page);
    await expect(draftField(page)).toHaveValue('');
    await draftField(page).fill('Third thought, before a triple-click');

    // And a triple-click on a paragraph with no draft on it.
    const para = await textEnds(page, 'Failed login attempts');
    await page.mouse.click(para.middle.x, para.middle.y, { clickCount: 3 });
    await expect(draftCard(page, 'Third thought, before a triple-click')).toBeVisible();
    await expect
      .poll(async () => (await pendingSelectionTexts(page))[0] ?? '')
      .toContain('Rate limiting prevents');
    await expect(draftMarks(page)).toHaveText([
      'end-to-end testing',
      'valid credentials',
      'hashed',
    ]);

    await expect(draftCards(page)).toHaveCount(3);
    expect(readFileSync(fixturePath, 'utf8')).toBe(TEST_DOC_BASELINE);
  });

  test('selecting new text sets a typed comment aside as a margin card', async ({ page }) => {
    const seeded = TEST_DOC_BASELINE.replace(
      'All passwords are hashed',
      '<!-- @comment{"id":"agent-1","anchor":"All passwords","text":"Which cost factor?","author":"Agent","timestamp":"2024-01-01T00:00:00.000Z","status":"open","replies":[]} -->All passwords are hashed',
    );
    writeFileSync(fixturePath, seeded);
    await openFixture(page);
    const badge = tab(page, 'drafts-doc.md').locator('span.rounded-full');
    await expect(badge).toHaveText('1');
    await expect(commentsToggle(page)).toHaveText('1');

    const text = 'Not finished, but worth keeping';
    await startDraft(page, 'valid credentials', text);
    await selectText(page, 'brute force attacks');

    const card = draftCard(page, text);
    await expect(card).toBeVisible();
    await expect(card).toContainText('Draft');
    await expect(draftMarks(page)).toHaveText(['valid credentials']);
    // The new selection has its own pill, empty.
    await expect(form(page).getByRole('button', { name: 'Comment' })).toBeVisible();

    // Not a comment anywhere: not in the file, the tab badge or the open count.
    await expect(badge).toHaveText('1');
    await expect(commentsToggle(page)).toHaveText('1');
    // The toolbar count shows only while the panel is closed; open, the
    // cards are in view.
    await expect(page.locator('[data-draft-marker]')).toHaveCount(0);
    await commentsToggle(page).click();
    await expect(page.locator('[data-draft-marker]')).toHaveAttribute('title', '1 unsent draft');
    await expect(page.locator('[data-draft-marker]')).toHaveText(/1/);
    await commentsToggle(page).click();
    expect(readFileSync(fixturePath, 'utf8')).toBe(seeded);
  });

  test('two drafts at once; resume and post one; the other stays postable', async ({ page }) => {
    await openFixture(page);
    await startDraft(page, 'valid credentials', 'About the credentials');
    await selectText(page, 'brute force attacks');
    await expandComposer(page);
    await draftField(page).fill('About brute force');
    await page.keyboard.press('Escape');

    await expect(draftCards(page)).toHaveCount(2);
    await expect(draftMarks(page)).toHaveText(['valid credentials', 'brute force attacks']);

    // Resume the first: the composer opens on its text at its passage.
    await draftCard(page, 'About the credentials')
      .getByRole('button', { name: 'Resume draft' })
      .click();
    await expect(draftField(page)).toHaveValue('About the credentials');
    await expect(draftCard(page, 'About the credentials')).toHaveCount(0);
    await form(page).getByRole('button', { name: 'Comment' }).click();
    await expect(draftField(page)).toHaveCount(0);
    await expect
      .poll(() => readFileSync(fixturePath, 'utf8'), { timeout: 5000 })
      .toMatch(/<!-- @comment\{[^\n]*About the credentials[^\n]*\} -->valid credentials/);

    // The other is still a card, and still postable from it.
    const other = draftCard(page, 'About brute force');
    await expect(other).toBeVisible();
    await expect(other.getByRole('button', { name: 'Post draft' })).toBeEnabled();
    await other.getByRole('button', { name: 'Post draft' }).click();
    await expect
      .poll(() => readFileSync(fixturePath, 'utf8'), { timeout: 5000 })
      .toMatch(/<!-- @comment\{[^\n]*About brute force[^\n]*\} -->brute force attacks/);
    await expect(draftCards(page)).toHaveCount(0);
    await expect(draftMarks(page)).toHaveCount(0);
    expect(commentMarkers(readFileSync(fixturePath, 'utf8'))).toBe(2);
    await expect.poll(storedDraftTexts, { timeout: 5000 }).toEqual([]);
  });

  test('Escape sets a typed comment aside', async ({ page }) => {
    await openFixture(page);
    await startDraft(page, 'valid credentials', 'Escape keeps this');
    await expect(draftField(page)).toBeFocused();

    await page.keyboard.press('Escape');

    await expect(form(page)).toHaveCount(0);
    await expect(draftCard(page, 'Escape keeps this')).toBeVisible();
    await expect(draftMarks(page)).toHaveText(['valid credentials']);
    // Focus is back on the document, out of the gone composer.
    expect(await page.evaluate(() => document.activeElement?.tagName)).not.toBe('TEXTAREA');
    await expect.poll(storedDraftTexts, { timeout: 5000 }).toEqual(['Escape keeps this']);
    expect(readFileSync(fixturePath, 'utf8')).toBe(TEST_DOC_BASELINE);
  });

  test('emptying the box turns Discard back into Cancel', async ({ page }) => {
    await openFixture(page);
    await startDraft(page, 'valid credentials', 'Typed then erased');
    const actions = form(page).locator('[data-comment-form-actions]');
    await expect(actions.getByRole('button', { name: 'Discard draft' })).toBeVisible();

    await draftField(page).fill('');
    await expect(actions.getByRole('button', { name: 'Cancel' })).toBeVisible();
    await expect(actions.getByRole('button', { name: 'Discard draft' })).toHaveCount(0);

    await actions.getByRole('button', { name: 'Cancel' }).click();
    await expect(form(page)).toHaveCount(0);
    await expect(draftCards(page)).toHaveCount(0);
    await expect.poll(storedDraftTexts, { timeout: 5000 }).toEqual([]);
  });

  test('Discard removes a draft, and Cmd+Z brings it back', async ({ page }) => {
    await openFixture(page);
    await parkDraft(page, 'valid credentials', 'Discarded by mistake');
    await expect.poll(storedDraftTexts, { timeout: 5000 }).toEqual(['Discarded by mistake']);

    await draftCard(page, 'Discarded by mistake')
      .getByRole('button', { name: 'Discard draft' })
      .click();
    await expect(draftCards(page)).toHaveCount(0);
    await expect(draftMarks(page)).toHaveCount(0);
    await expect(page.getByText('Draft discarded.')).toBeVisible();
    await expect.poll(storedDraftTexts, { timeout: 5000 }).toEqual([]);

    await page.locator('body').click({ position: { x: 5, y: 5 } });
    await page.keyboard.press(withMod('z'));
    await expect(draftCard(page, 'Discarded by mistake')).toBeVisible();
    await expect(draftMarks(page)).toHaveText(['valid credentials']);
    await expect.poll(storedDraftTexts, { timeout: 5000 }).toEqual(['Discarded by mistake']);
  });

  test('Delete all takes the drafts with the comments', async ({ page }) => {
    await openFixture(page);
    await parkDraft(page, 'valid credentials', 'Parked before Delete all');
    await expect.poll(storedDraftTexts, { timeout: 5000 }).toEqual(['Parked before Delete all']);
    // No comments to remove, so the file is not written.
    const written = statSync(fixturePath).mtimeMs;

    // A file with drafts and no comments still offers Delete all.
    const menu = await openCommentOptions(page);
    await menu.getByText('Delete all comments…').click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toContainText('delete all comments and drafts');
    await dialog.getByRole('button', { name: 'Delete All' }).click();

    await expect(draftCards(page)).toHaveCount(0);
    await expect(draftMarks(page)).toHaveCount(0);
    await expect.poll(storedDraftTexts, { timeout: 5000 }).toEqual([]);
    await page.reload();
    await openFixture(page);
    await expect(draftCards(page)).toHaveCount(0);
    expect(readFileSync(fixturePath, 'utf8')).toBe(TEST_DOC_BASELINE);
    expect(statSync(fixturePath).mtimeMs).toBe(written);
  });

  test('Delete all drops the Undo an earlier Discard left behind', async ({ page }) => {
    await openFixture(page);
    await parkDraft(page, 'valid credentials', 'Discarded first');
    await parkDraft(page, 'brute force attacks', 'Still parked');
    await expect
      .poll(() => storedDraftTexts().sort(), { timeout: 5000 })
      .toEqual(['Discarded first', 'Still parked']);

    await draftCard(page, 'Discarded first').getByRole('button', { name: 'Discard draft' }).click();
    await expect(page.getByText('Draft discarded.')).toBeVisible();

    const menu = await openCommentOptions(page);
    await menu.getByText('Delete all comments…').click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete All' }).click();
    await expect(draftCards(page)).toHaveCount(0);
    await expect.poll(storedDraftTexts, { timeout: 5000 }).toEqual([]);

    // Delete all has no Undo, so the earlier discard must not come back.
    await page.locator('body').click({ position: { x: 5, y: 5 } });
    await page.keyboard.press(withMod('z'));
    await page.waitForTimeout(500);
    await expect(draftCards(page)).toHaveCount(0);
    expect(storedDraftTexts()).toEqual([]);
  });

  test("the List footer's Delete all counts the open box and removes comments and drafts", async ({
    page,
  }) => {
    writeFileSync(
      fixturePath,
      TEST_DOC_BASELINE.replace(
        'All passwords are hashed',
        '<!-- @comment{"id":"agent-1","anchor":"All passwords","text":"Which cost factor?","author":"Agent","timestamp":"2024-01-01T00:00:00.000Z","status":"open","replies":[]} -->All passwords are hashed',
      ),
    );
    await openFixture(page);
    await setRailDensity(page, 'list');
    await parkDraft(page, 'valid credentials', 'Parked beside a comment');
    await startDraft(page, 'brute force attacks', 'Typed in the open box');
    await expect
      .poll(() => storedDraftTexts().sort(), { timeout: 5000 })
      .toEqual(['Parked beside a comment', 'Typed in the open box']);

    await page.getByRole('button', { name: 'Delete All' }).click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toContainText('delete all comments and drafts');
    await dialog.getByRole('button', { name: 'Delete All' }).click();

    await expect(form(page)).toHaveCount(0);
    await expect(draftCards(page)).toHaveCount(0);
    await expect.poll(storedDraftTexts, { timeout: 5000 }).toEqual([]);
    await expect
      .poll(() => commentMarkers(readFileSync(fixturePath, 'utf8')), { timeout: 10_000 })
      .toBe(0);
  });

  test('Delete all from the palette closes the open comment box and drops its draft', async ({
    page,
  }) => {
    await openFixture(page);
    await parkDraft(page, 'valid credentials', 'Parked one');
    await startDraft(page, 'brute force attacks', 'Open in the box');
    await expect
      .poll(() => storedDraftTexts().sort(), { timeout: 5000 })
      .toEqual(['Open in the box', 'Parked one']);

    await page.keyboard.press(withMod('k'));
    await page.getByPlaceholder('Type a command...').fill('delete all comments');
    await page.locator('button[data-selected]', { hasText: 'Delete all comments' }).click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toContainText('delete all comments and drafts');
    await dialog.getByRole('button', { name: 'Delete All' }).click();

    await expect(form(page)).toHaveCount(0);
    await expect(draftCards(page)).toHaveCount(0);
    await expect(draftMarks(page)).toHaveCount(0);
    await expect.poll(storedDraftTexts, { timeout: 5000 }).toEqual([]);
    expect(readFileSync(fixturePath, 'utf8')).toBe(TEST_DOC_BASELINE);
  });

  test('drafts survive a reload', async ({ page }) => {
    await openFixture(page);
    await parkDraft(page, 'valid credentials', 'Set aside before the reload');
    // The second is still open in its composer when the page goes.
    await startDraft(page, 'brute force attacks', 'Still typing at the reload');
    await expect
      .poll(storedDraftTexts, { timeout: 5000 })
      .toEqual(['Set aside before the reload', 'Still typing at the reload']);

    await page.reload();
    await openFixture(page);

    await expect(draftCard(page, 'Set aside before the reload')).toBeVisible();
    await expect(draftCard(page, 'Still typing at the reload')).toBeVisible();
    await expect(draftMarks(page)).toHaveText(['valid credentials', 'brute force attacks']);
    await expect(form(page)).toHaveCount(0);
    expect(readFileSync(fixturePath, 'utf8')).toBe(TEST_DOC_BASELINE);
  });

  test('an external edit makes drafts stale and Select new text recovers one', async ({ page }) => {
    await openFixture(page);
    await parkDraft(page, 'valid credentials', 'Moves to the new wording');
    await parkDraft(page, 'brute force attacks', 'Stays stale');
    await expect(draftMarks(page)).toHaveCount(2);

    const edited = TEST_DOC_BASELINE.replace(
      'All passwords are hashed with bcrypt.',
      'All passwords are hashed with argon2id.',
    );
    await editFile(page, edited, 'hashed with argon2id');

    const moving = draftCard(page, 'Moves to the new wording');
    const staying = draftCard(page, 'Stays stale');
    for (const card of [moving, staying]) {
      await expect(card.getByRole('button', { name: 'Select new text' })).toBeVisible();
      await expect(card.getByRole('button', { name: 'Post draft' })).toBeDisabled();
    }
    // A stale draft never paints, even where its words still read the same.
    await expect(draftMarks(page)).toHaveCount(0);

    await moving.getByRole('button', { name: 'Select new text' }).click();
    await expect(page.getByText('Select the text this draft is about')).toBeVisible();
    await selectText(page, 'hashed with argon2id');

    await expect(draftField(page)).toHaveValue('Moves to the new wording');
    await form(page).getByRole('button', { name: 'Comment' }).click();
    await expect(draftField(page)).toHaveCount(0);
    await expect
      .poll(() => readFileSync(fixturePath, 'utf8'), { timeout: 5000 })
      .toMatch(/<!-- @comment\{[^\n]*Moves to the new wording[^\n]*\} -->hashed with argon2id/);

    await expect(moving).toHaveCount(0);
    await expect(staying.getByRole('button', { name: 'Select new text' })).toBeVisible();
    await expect(draftMarks(page)).toHaveCount(0);
  });

  test('a triple-click after Select new text moves the draft to the whole paragraph', async ({
    page,
  }) => {
    await openFixture(page);
    await parkDraft(page, 'valid credentials', 'Moves by triple-click');
    const edited = TEST_DOC_BASELINE.replace(
      'All passwords are hashed with bcrypt.',
      'All passwords are hashed with argon2id.',
    );
    await editFile(page, edited, 'hashed with argon2id');

    const card = draftCard(page, 'Moves by triple-click');
    await card.getByRole('button', { name: 'Select new text' }).click();
    await expect(page.getByText('Select the text this draft is about')).toBeVisible();
    // Real presses: the second one selects a word and retargets the draft to
    // it, so the third has to widen that, not start a new selection.
    const { middle } = await textEnds(page, 'hashed with argon2id');
    await page.mouse.click(middle.x, middle.y, { clickCount: 3 });

    await expect(draftField(page)).toHaveValue('Moves by triple-click');
    await form(page).getByRole('button', { name: 'Comment' }).click();
    await expect(draftField(page)).toHaveCount(0);
    await expect
      .poll(() => readFileSync(fixturePath, 'utf8'), { timeout: 5000 })
      .toMatch(
        /<!-- @comment\{[^\n]*Moves by triple-click[^\n]*\} -->All passwords are hashed with argon2id\./,
      );
    const posted = readFileSync(fixturePath, 'utf8').match(
      /<!-- @comment\{([^\n]*Moves by triple-click[^\n]*)\} -->/,
    );
    expect(JSON.parse(`{${posted![1]}}`).anchor).toContain('Session tokens are stored');
  });

  test('a draft on the second copy of repeated text highlights that copy', async ({ page }) => {
    writeFileSync(
      fixturePath,
      '# Repeat Doc\n\n' +
        'First clause: target phrase for alpha only.\n\n' +
        'Some filler text sits between the two clauses here.\n\n' +
        'Second clause: target phrase for beta only.\n',
    );
    await openFixture(page, 'Repeat Doc');
    await selectTextOccurrence(page, 'target phrase', 2);
    await expandComposer(page);
    await draftField(page).fill('About the beta clause');
    await page.keyboard.press('Escape');

    await expect(draftMarks(page)).toHaveCount(1);
    await expect(draftMarks(page).locator('xpath=ancestor::p[1]')).toContainText('Second clause');

    // Posted, it lands on that copy too.
    await draftCard(page, 'About the beta clause')
      .getByRole('button', { name: 'Post draft' })
      .click();
    await expect
      .poll(() => readFileSync(fixturePath, 'utf8'), { timeout: 5000 })
      .toMatch(
        /Second clause: <!-- @comment\{[^\n]*About the beta clause[^\n]*\} -->target phrase/,
      );
    expect(readFileSync(fixturePath, 'utf8')).toContain(
      'First clause: target phrase for alpha only.',
    );
  });

  test('a draft on the second copy of repeated table text highlights that copy', async ({
    page,
  }) => {
    writeFileSync(fixturePath, TABLE_DUPLICATES_DOC_BASELINE);
    await openFixture(page, 'Table Duplicates Test');
    await selectTextOccurrence(page, 'duration_seconds', 2);
    await expandComposer(page);
    await draftField(page).fill('About the build_completed row');
    await page.keyboard.press('Escape');

    await expect(draftMarks(page)).toHaveCount(1);
    await expect(draftMarks(page).locator('xpath=ancestor::tr[1]')).toContainText(
      'build_completed',
    );
    // Where a post lands in a table is a known separate limit; not asserted.
  });

  test('a 409 keeps the posted draft', async ({ page }) => {
    await openFixture(page);
    await parkDraft(page, 'valid credentials', 'Posted into a conflict');

    let refused = false;
    await page.route('**/api/file', async (route) => {
      if (route.request().method() === 'PUT' && !refused) {
        refused = true;
        await route.fulfill({
          status: 409,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'File was modified externally. Reload to see changes.' }),
        });
        return;
      }
      await route.continue();
    });

    await draftCard(page, 'Posted into a conflict')
      .getByRole('button', { name: 'Post draft' })
      .click();
    await expect.poll(() => refused).toBe(true);

    // Back as a draft with its text. Not anchor-failed: its selection is fine.
    const card = draftCard(page, 'Posted into a conflict');
    await expect(card).toBeVisible({ timeout: 5000 });
    // Its comment is still in the unsaved content, so Post waits on the save.
    const post = card.getByRole('button', { name: 'Post draft' });
    await expect(post).toBeDisabled();
    await expect(post).toHaveAttribute('title', 'Waiting for the file to save');
    await expect(card.getByRole('button', { name: 'Select new text' })).toHaveCount(0);
    // Nothing to edit while the post waits: the body does not open the composer.
    await expect(card.getByRole('button', { name: 'Resume draft' })).toBeDisabled();
    expect(readFileSync(fixturePath, 'utf8')).toBe(TEST_DOC_BASELINE);
    await expect
      .poll(storedDrafts, { timeout: 5000 })
      .toEqual([{ text: 'Posted into a conflict', failed: false }]);

    await page.unroute('**/api/file');
    await page.reload();
    await openFixture(page);

    // Still there after the reload, without its comment, on the same file:
    // postable straight from the card, and it posts once.
    await expect(card).toBeVisible();
    await expect(card.getByRole('button', { name: 'Select new text' })).toHaveCount(0);
    await expect(card.getByRole('button', { name: 'Post draft' })).toBeEnabled();
    await card.getByRole('button', { name: 'Post draft' }).click();
    await expect
      .poll(() => readFileSync(fixturePath, 'utf8'), { timeout: 5000 })
      .toMatch(/<!-- @comment\{[^\n]*Posted into a conflict[^\n]*\} -->valid credentials/);
    expect(commentMarkers(readFileSync(fixturePath, 'utf8'))).toBe(1);
    await expect(draftCards(page)).toHaveCount(0);
  });

  test('a lost response after the save went through does not post twice', async ({ page }) => {
    await openFixture(page);
    await parkDraft(page, 'valid credentials', 'Saved, but the answer was lost');

    let lost = false;
    let answerLost: () => void = () => {};
    const lostDone = new Promise<void>((r) => (answerLost = r));
    await page.route('**/api/file', async (route) => {
      if (route.request().method() === 'PUT' && !lost) {
        lost = true;
        // The server writes the file; the page never hears back.
        await route.fetch();
        await route.abort();
        answerLost();
        return;
      }
      await route.continue();
    });

    const card = draftCard(page, 'Saved, but the answer was lost');
    await card.getByRole('button', { name: 'Post draft' }).click();
    await lostDone;
    expect(readFileSync(fixturePath, 'utf8')).toContain('Saved, but the answer was lost');
    // The page saw a failed save, so the draft is back, waiting on that save.
    // That state lasts only until the file watcher reports the disk content,
    // which is the content the tab holds: the tab adopts it, the save counts
    // as done and the card goes. Either way the draft never offers Post.
    const post = card.getByRole('button', { name: 'Post draft' });
    await expect
      .poll(() => post.evaluateAll((els) => (els.length === 0 ? 'adopted' : els[0].title)))
      .toMatch(/^(adopted|Waiting for the file to save)$/);
    // The write did land, so once the watcher has seen it nothing reads as a
    // failed save, whichever came first (#384).
    await expect(page.locator('[data-save-failed-notice]')).toHaveCount(0);
    await expect(page.getByRole('button', { name: "Couldn't save. Show details" })).toHaveCount(0);

    await page.unroute('**/api/file');
    await page.reload();
    await openFixture(page);

    await expect(page.locator('mark.comment-highlight')).toHaveText(['valid credentials']);
    await expect(draftCards(page)).toHaveCount(0);
    await expect(draftMarks(page)).toHaveCount(0);
    expect(commentMarkers(readFileSync(fixturePath, 'utf8'))).toBe(1);
    await expect.poll(storedDraftTexts, { timeout: 5000 }).toEqual([]);
  });

  test('List density and the narrow drawer show Drafts (N)', async ({ page }) => {
    // Long enough that the drafted passages can scroll out of view.
    const filler = Array.from(
      { length: 40 },
      (_, i) => `Filler paragraph ${i + 1} keeps the document long enough to scroll.`,
    ).join('\n\n');
    writeFileSync(fixturePath, `${TEST_DOC_BASELINE}\n${filler}\n`);
    await openFixture(page);
    await parkDraft(page, 'valid credentials', 'First listed draft');
    await parkDraft(page, 'brute force attacks', 'Second listed draft');
    await expect(page.locator('[data-draft-marker]')).toHaveCount(0);
    // Drafts never reach the open count.
    await expect(commentsToggle(page)).toHaveText('');

    await switchToListDensity(page);
    await expect(page.getByText('Drafts (2)')).toBeVisible();
    await expect(draftCard(page, 'First listed draft')).toBeVisible();
    await expect(draftCard(page, 'Second listed draft')).toBeVisible();

    await setRailDensity(page, 'anchored');
    await page.setViewportSize({ width: 900, height: 900 });
    await expect(page.locator('[data-margin-notes]')).toHaveCount(0);
    await openCommentsDrawer(page);
    await expect(commentsDrawer(page).getByText('Drafts (2)')).toBeVisible();
    await expect(
      commentsDrawer(page).locator('[data-draft-card]', { hasText: 'First listed draft' }),
    ).toBeVisible();

    // Rows quote their passage, since no highlight sits beside them.
    await expect(
      commentsDrawer(page).locator('[data-draft-card]', { hasText: 'Second listed draft' }),
    ).toContainText('brute force attacks');

    // The passage scrolled out of view.
    const passage = page.locator('.prose p', { hasText: 'brute force attacks' });
    await page.evaluate(() => {
      const scroller = document.querySelector('[data-doc-page]')!.parentElement!;
      scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'instant' });
    });
    await expect(passage).not.toBeInViewport();

    // A row resumes its draft at its passage, scrolled into view.
    await commentsDrawer(page)
      .locator('[data-draft-card]', { hasText: 'Second listed draft' })
      .getByRole('button', { name: 'Resume draft' })
      .click();
    await expect(draftField(page)).toHaveValue('Second listed draft');
    await expect(passage).toBeInViewport();
    await expect(form(page)).toBeInViewport();
  });

  test('hand off notes drafts not included', async ({ page, context, browserName }) => {
    await grantClipboard(context, browserName);
    await openFixture(page);
    await addComment(page, 'authentication system', 'Needs more detail');
    await parkDraft(page, 'brute force attacks', 'Not ready for the agent');

    const handoff = page.getByTestId('handoff-button');
    await expect(handoff).toBeEnabled({ timeout: 10_000 });
    await handoff.click();
    await expect(
      page.getByText(
        'Copied agent instructions for 1 file. Now tracking changes. 1 draft not included.',
      ),
    ).toBeVisible();
    // The draft stays a draft.
    await expect(draftCard(page, 'Not ready for the agent')).toBeVisible();
    expect(readFileSync(fixturePath, 'utf8')).not.toContain('Not ready for the agent');
  });

  test('the page does not reflow when a draft is set aside on a comment-free file', async ({
    page,
  }) => {
    await openFixture(page);
    const firstParagraph = page.locator('.prose p').first();

    await selectText(page, 'valid credentials');
    await expandComposer(page);
    // The gutter opens as the composer expands: that one reflow is expected.
    const withComposer = await settledRect(firstParagraph);

    await draftField(page).fill('Set aside without moving the page');
    await selectText(page, 'brute force attacks');
    await expect(draftCard(page, 'Set aside without moving the page')).toBeVisible();

    expect(await settledRect(firstParagraph)).toEqual(withComposer);
  });
});
