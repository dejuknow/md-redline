import { test, expect, type Page } from '@playwright/test';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { ANCHOR_EDGE_CASES_DOC_BASELINE } from './helpers/fixture-baselines';
import { withMod } from './helpers/shortcuts';
import { clearPersistedPreferences, resetTestAppState } from './helpers/test-state';
import {
  clickPendingSelection,
  expectPendingSelection,
  pendingSelectionText,
} from './helpers/pending-selection';
import { toggleSetting } from './helpers/settings';

const __dirname = dirname(fileURLToPath(import.meta.url));
const TEMP_FIXTURE_DIR = resolve(__dirname, '..', 'node_modules', '.md-redline-e2e');
let fixtureDir = '';
let fixturePath = '';

test.beforeEach(async ({ page }, testInfo) => {
  mkdirSync(TEMP_FIXTURE_DIR, { recursive: true });
  fixtureDir = resolve(
    TEMP_FIXTURE_DIR,
    `anchor-edges-${process.pid}-${testInfo.retry}-${Date.now()}`,
  );
  mkdirSync(fixtureDir, { recursive: true });
  fixturePath = resolve(fixtureDir, 'anchor-edge-cases-doc.md');
  writeFileSync(fixturePath, ANCHOR_EDGE_CASES_DOC_BASELINE);
  await resetTestAppState(page);
});

test.afterAll(() => clearPersistedPreferences());

test.afterEach(async () => {
  if (fixtureDir) rmSync(fixtureDir, { recursive: true, force: true });
});

async function openFixture(page: Page) {
  await page.goto(`/?file=${fixturePath}`);
  await expect(page.getByRole('heading', { name: 'Anchor Edge Cases' })).toBeVisible({
    timeout: 10_000,
  });
}

/**
 * Build a DOM Range that spans `startText` … `endText` inside the rendered
 * markdown. The range starts at the first occurrence of `startText` and ends
 * at the end of the first occurrence of `endText` after that. Used for
 * cross-element selections (e.g. multiple bullets in a blockquote).
 */
async function selectFromTo(page: Page, startText: string, endText: string) {
  await page.evaluate(
    ({ startText, endText }) => {
      const root = document.querySelector('.prose') ?? document.body;
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let startNode: Text | null = null;
      let startOffset = 0;
      let endNode: Text | null = null;
      let endOffset = 0;
      let node: Text | null;
      while ((node = walker.nextNode() as Text | null)) {
        if (!startNode) {
          const idx = node.textContent?.indexOf(startText) ?? -1;
          if (idx >= 0) {
            startNode = node;
            startOffset = idx;
          }
        }
        if (startNode) {
          const idx = node.textContent?.indexOf(endText) ?? -1;
          if (idx >= 0) {
            endNode = node;
            endOffset = idx + endText.length;
            break;
          }
        }
      }
      if (!startNode || !endNode) {
        throw new Error(
          `Could not build range "${startText}" … "${endText}" (start=${!!startNode}, end=${!!endNode})`,
        );
      }
      const range = document.createRange();
      range.setStart(startNode, startOffset);
      range.setEnd(endNode, endOffset);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
      const rect = range.getBoundingClientRect();
      endNode.parentElement?.dispatchEvent(
        new MouseEvent('mouseup', {
          bubbles: true,
          clientX: rect.left + rect.width / 2,
          clientY: rect.bottom - 2,
        }),
      );
    },
    { startText, endText },
  );
}

async function selectSingleText(page: Page, text: string) {
  await page.evaluate((target) => {
    const root = document.querySelector('.prose') ?? document.body;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node: Text | null;
    while ((node = walker.nextNode() as Text | null)) {
      const idx = node.textContent?.indexOf(target) ?? -1;
      if (idx >= 0) {
        const range = document.createRange();
        range.setStart(node, idx);
        range.setEnd(node, idx + target.length);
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
    throw new Error(`Text "${target}" not found in rendered markdown`);
  }, text);
}

async function submitCommentForm(page: Page, body: string) {
  const commentBtn = page.locator('[data-comment-form] button', { hasText: 'Comment' });
  await expect(commentBtn).toBeVisible({ timeout: 5000 });
  await commentBtn.click();
  await page.getByPlaceholder('Add your comment...').fill(body);
  await page.locator('[data-comment-form]').getByRole('button', { name: 'Comment' }).click();
  await expect(page.getByPlaceholder('Add your comment...')).not.toBeVisible({ timeout: 5000 });
}

test.describe('Comments anchor cleanly across markdown constructs', () => {
  test('blockquoted task list', async ({ page }) => {
    await openFixture(page);
    await selectFromTo(page, 'First item to address', 'Third item still pending');
    await submitCommentForm(page, 'check the launch checklist');

    await expect(page.getByText('check the launch checklist')).toBeVisible();
    await expect(page.getByText(/Needs re-anchoring/)).not.toBeVisible();
  });

  test('inline HTML kbd tags', async ({ page }) => {
    await openFixture(page);
    // Selection crosses multiple text nodes (text + `<kbd>` + text + `<kbd>` + text)
    await selectFromTo(page, 'Press', 'to copy the selection.');
    await submitCommentForm(page, 'simplify the keyboard hint');

    await expect(page.getByText('simplify the keyboard hint')).toBeVisible();
    await expect(page.getByText(/Needs re-anchoring/)).not.toBeVisible();
  });

  test('reference-style link span', async ({ page }) => {
    await openFixture(page);
    // Selection spans `[the docs][docs]` + " and " + `[the spec][spec]`
    await selectFromTo(page, 'See', 'for full details.');
    await submitCommentForm(page, 'fold these into a single link');

    await expect(page.getByText('fold these into a single link')).toBeVisible();
    await expect(page.getByText(/Needs re-anchoring/)).not.toBeVisible();
  });

  test('escaped characters in prose', async ({ page }) => {
    await openFixture(page);
    await selectSingleText(page, 'Use *literal asterisks* not bold');
    await submitCommentForm(page, 'this paragraph escapes asterisks');

    await expect(page.getByText('this paragraph escapes asterisks')).toBeVisible();
    await expect(page.getByText(/Needs re-anchoring/)).not.toBeVisible();
  });

  test('inline code: marker lands before the backticks and still highlights the code', async ({
    page,
  }) => {
    // #123. The marker used to go inside the backticks, where every other
    // renderer shows it as literal code.
    writeFileSync(
      fixturePath,
      '# Anchor Edge Cases\n\nCall `computeToken` first, and write `<!--` to open a note.\n\nLater text here.\n',
    );
    await openFixture(page);
    await selectSingleText(page, 'computeToken');
    await submitCommentForm(page, 'why this helper');

    await expect
      .poll(() => readFileSync(fixturePath, 'utf8'))
      .toMatch(/Call <!-- @comment\{.*?\} -->`computeToken` first/);
    await expect(page.locator('mark.comment-highlight')).toHaveText('computeToken');
    await expect(page.getByText(/Needs re-anchoring/)).not.toBeVisible();

    // The `<!--` in code no longer drags a later marker up into it.
    await selectSingleText(page, 'Later text');
    await submitCommentForm(page, 'and this one');
    await expect
      .poll(() => readFileSync(fixturePath, 'utf8'))
      .toMatch(/\n\n<!-- @comment\{.*?\} -->Later text here\.\n$/);
  });

  test('a selection from a heading through a table anchors where it started (#93)', async ({
    page,
  }) => {
    // A table renders as cells, not as its | source |, so an anchor crossing
    // one used to be a string the file did not contain, and the comment was
    // silently re-anchored, sometimes mid-word. The selection text now
    // separates cells with tabs, which the matcher finds.
    writeFileSync(
      fixturePath,
      '# Anchor Edge Cases\n\n## 2. Onboarding events\n\nFired during the wizard.\n\n| Event | Priority |\n|---|---|\n| signup | high |\n| invite | low |\n\nAfter the table.\n',
    );
    await openFixture(page);
    await selectFromTo(page, '2. Onboarding events', 'low');
    await submitCommentForm(page, 'covers the whole table');

    await expect
      .poll(() => readFileSync(fixturePath, 'utf8'))
      .toMatch(/## <!-- @comment\{.*?\} -->2\. Onboarding events/s);
    await expect(page.getByText(/Needs re-anchoring/)).not.toBeVisible();
    await expect(page.getByText(/re-anchored/i)).toHaveCount(0);
    const marked = await page.locator('mark.comment-highlight').allTextContents();
    expect(marked).toEqual(expect.arrayContaining(['2. Onboarding events', 'Event', 'low']));
  });
});

test.describe('HTML entities in the file', () => {
  test('comments on text with an html entity', async ({ page }) => {
    // `&amp;` renders as `&`. The anchor used to be searched for verbatim, so a
    // selection like this had no match and the comment fell back to a guess.
    writeFileSync(fixturePath, '# Anchor Edge Cases\n\nShip it once Tom &amp; Jerry sign off.\n');
    await openFixture(page);
    await selectSingleText(page, 'Tom & Jerry');
    await submitCommentForm(page, 'which Tom and which Jerry');

    await expect
      .poll(() => readFileSync(fixturePath, 'utf8'))
      .toMatch(/once <!-- @comment\{.*?\} -->Tom &amp; Jerry sign off\./);

    await openFixture(page);
    await expect(page.locator('mark.comment-highlight')).toHaveText('Tom & Jerry');
    await expect(page.getByText('which Tom and which Jerry')).toBeVisible();
    await expect(page.getByText(/Needs re-anchoring/)).not.toBeVisible();
  });
});

test.describe('Footnotes (#194)', () => {
  const DOC =
    '# Anchor Edge Cases\n\nClaim one[^z] and two[^a], as one[^z] said.\n\n' +
    '[^a]: The later note.\n\n[^z]: The first note.\n';

  test('a comment goes on words with a footnote number between them', async ({ page }) => {
    writeFileSync(fixturePath, DOC);
    await openFixture(page);
    await selectFromTo(page, 'one', 'two');
    await expectPendingSelection(page);
    // The number is painted with the words around it, and is no part of them.
    expect(await pendingSelectionText(page)).toBe('one1 and two');
    await submitCommentForm(page, 'which two');

    await expect
      .poll(() => readFileSync(fixturePath, 'utf8'))
      .toMatch(/Claim <!-- @comment\{[^\n]*"anchor":"one and two"[^\n]*\} -->one\[\^z\] and two/);
    await expect(page.locator('mark.comment-highlight')).toHaveText('one1 and two');
    await openFixture(page);
    await expect(page.locator('mark.comment-highlight')).toHaveText('one1 and two');
    await expect(page.getByText(/Needs re-anchoring/)).not.toBeVisible();

    // A footnote before it takes its number, and the comment stays on its words.
    const file = readFileSync(fixturePath, 'utf8');
    writeFileSync(fixturePath, file.replace('Claim ', 'Claims[^a] '));
    await expect(page.locator('mark.comment-highlight')).toHaveText('one2 and two', {
      timeout: 15_000,
    });
    await expect(page.getByText(/Needs re-anchoring/)).not.toBeVisible();
  });

  test('a comment goes on a whole footnote, with the arrows back to the text', async ({ page }) => {
    writeFileSync(fixturePath, DOC);
    await openFixture(page);
    await page.getByText('The first note.').click({ clickCount: 3 });
    await expectPendingSelection(page);
    await submitCommentForm(page, 'says who');

    await expect
      .poll(() => readFileSync(fixturePath, 'utf8'))
      .toMatch(/\[\^z\]: <!-- @comment\{[^\n]*"anchor":"The first note\."[^\n]*\} -->The first/);
    await expect(page.locator('mark.comment-highlight')).toHaveText('The first note.');
  });

  test('in edit mode a comment goes on words with a call between them', async ({ page }) => {
    await resetTestAppState(page, { enableEditMode: true });
    writeFileSync(fixturePath, DOC);
    await openFixture(page);
    await page.getByTestId('live-edit-toggle').click();
    const line = page.locator('.cm-content .cm-line', { hasText: 'Claim one' });
    await expect(line).toHaveText('Claim one^z and two^a, as one^z said.');
    const [from, to] = await line.evaluate((el) => {
      const range = document.createRange();
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      const boxes: { x: number; y: number }[] = [];
      for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
        for (const word of ['Claim one', ' and two']) {
          const at = n.data.indexOf(word);
          if (at === -1) continue;
          range.setStart(n, at);
          range.setEnd(n, at + word.length);
          const box = range.getBoundingClientRect();
          boxes.push({
            x: word === 'Claim one' ? box.left : box.right,
            y: box.top + box.height / 2,
          });
        }
      }
      return boxes;
    });
    await page.mouse.move(from.x + 1, from.y);
    await page.mouse.down();
    // Onto the number after them, which is no part of the words.
    await page.mouse.move(to.x + 3, to.y, { steps: 5 });
    await page.mouse.up();
    // The words stay marked while the comment is written.
    const form = page.locator('[data-comment-form]');
    await form.getByRole('button', { name: 'Comment' }).click();
    await form.getByPlaceholder('Add your comment...').fill('which two');
    await expect(page.locator('.cm-content mark.selection-highlight').first()).toContainText(
      'Claim one',
    );
    await form.getByRole('button', { name: 'Comment' }).click();
    await expect(form).toHaveCount(0);
    await expect
      .poll(() => readFileSync(fixturePath, 'utf8'))
      .toMatch(
        /<!-- @comment\{[^\n]*"anchor":"Claim one and two"[^\n]*\} -->Claim one\[\^z\] and two/,
      );
    await expect(page.getByText(/Needs re-anchoring/)).not.toBeVisible();
  });

  test('copying keeps the numbers the page shows', async ({ page, context, browserName }) => {
    test.skip(browserName !== 'chromium', 'reads the clipboard');
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    writeFileSync(fixturePath, DOC);
    await openFixture(page);
    await selectFromTo(page, 'one', 'two');
    await expectPendingSelection(page);
    await page.keyboard.press(withMod('c'));
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe('one1 and two');
  });
});

test.describe('A selection the file cannot place', () => {
  const NOTES_DOC =
    '# Anchor Edge Cases\n\nClaim one[^a] and two[^b].\n\n[^b]: Second note.\n\n[^a]: First note.\n';

  /** Select both footnotes. The page draws them in the order of their numbers
   *  and the file has them the other way round, so no part of it matches. */
  async function selectBothNotes(page: Page) {
    await selectFromTo(page, 'First', 'Second');
    await expectPendingSelection(page);
    expect(await pendingSelectionText(page)).toMatch(/First note\..*Second/s);
  }

  test('flags a selection of text the file has in another order', async ({ page }) => {
    writeFileSync(fixturePath, NOTES_DOC);
    await openFixture(page);
    await selectBothNotes(page);

    const form = page.locator('[data-comment-form]');
    await expect(form.getByRole('status')).toContainText('Can’t comment on this text.');
    await expect(form.getByRole('status')).toContainText('Try a shorter selection.');
    await expect(form.getByRole('button', { name: 'Comment' })).toHaveCount(0);
    await expect(page.getByPlaceholder('Add your comment...')).toHaveCount(0);

    // Cmd+Enter is the keyboard route to the composer, and it stays shut.
    await page.keyboard.press(withMod('Enter'));
    await expect(page.getByPlaceholder('Add your comment...')).toHaveCount(0);
    await expect(form.getByRole('status')).toBeVisible();

    // The context menu offers Comment, disabled.
    await clickPendingSelection(page, { button: 'right' });
    const menu = page.locator('.context-menu-enter');
    await expect(menu).toBeVisible();
    await expect(menu.getByRole('button', { name: 'Comment', exact: true })).toBeDisabled();
    await expect(page.getByPlaceholder('Add your comment...')).toHaveCount(0);
    expect(readFileSync(fixturePath, 'utf8')).toBe(NOTES_DOC);
  });

  test('quick comment does not open a form on a selection the file cannot place', async ({
    page,
  }) => {
    await page.request.put('/api/preferences', { data: { settings: { quickComment: true } } });
    writeFileSync(fixturePath, NOTES_DOC);
    await openFixture(page);
    await selectBothNotes(page);

    await expect(page.locator('[data-comment-form]').getByRole('status')).toContainText(
      'Can’t comment on this text.',
    );
    await expect(page.getByPlaceholder('Add your comment...')).toHaveCount(0);
    expect(readFileSync(fixturePath, 'utf8')).toBe(NOTES_DOC);
  });
});

test.describe('A comment the file cannot place', () => {
  test('keeps the form open with the draft when the file changes under it (#191, #212)', async ({
    page,
  }) => {
    // The selection places when it is made, so the up-front check passes. The
    // file then loses that text before Comment is pressed, which is the case
    // the failed-submit state still exists for.
    const original = '# Anchor Edge Cases\n\nShip the blue release today.\n\nOther text.\n';
    writeFileSync(fixturePath, original);
    await openFixture(page);
    await selectSingleText(page, 'blue release');

    const form = page.locator('[data-comment-form]');
    const commentBtn = form.getByRole('button', { name: 'Comment' });
    await expect(commentBtn).toBeVisible({ timeout: 5000 });
    await commentBtn.click();
    const draft = 'A long comment the reader should not have to type twice';
    await page.getByPlaceholder('Add your comment...').fill(draft);

    // Rewrite the file without the selected text and wait for the app to load it.
    // Any change to the file makes the selection unplaceable (#212), so the
    // form says why at once and Comment turns off, keeping the draft.
    const changed = '# Anchor Edge Cases\n\nShip the green launch today.\n\nOther text.\n';
    writeFileSync(fixturePath, changed);
    await expect(page.locator('.prose')).toContainText('green launch', { timeout: 15_000 });

    await expect(form.getByRole('alert')).toContainText(
      'The file changed since you selected this text',
    );
    await expect(form.getByRole('button', { name: 'Comment' })).toBeDisabled();
    await expect(page.getByPlaceholder('Add your comment...')).toHaveValue(draft);
    expect(readFileSync(fixturePath, 'utf8')).toBe(changed);

    // The text coming back clears the failure and Comment works again.
    writeFileSync(fixturePath, original);
    await expect(page.locator('.prose')).toContainText('blue release', { timeout: 15_000 });
    await expect(form.getByRole('alert')).toHaveCount(0);
    await expect(form.getByRole('button', { name: 'Comment' })).toBeEnabled();
  });
});

test.describe('A form the keyboard opened', () => {
  test('stays closed when the file loses and then regains the selected text', async ({ page }) => {
    const original = '# Anchor Edge Cases\n\nShip the blue release today.\n\nOther text.\n';
    const changed = '# Anchor Edge Cases\n\nShip the green launch today.\n\nOther text.\n';
    writeFileSync(fixturePath, original);
    await openFixture(page);
    await selectSingleText(page, 'blue release');

    const form = page.locator('[data-comment-form]');
    await expect(form.getByRole('button', { name: 'Comment' })).toBeVisible({ timeout: 5000 });
    // Cmd+Enter opens the composer, as the context menu's Comment does.
    await page.keyboard.press(withMod('Enter'));
    const input = page.getByPlaceholder('Add your comment...');
    await expect(input).toBeVisible();

    // Nothing typed, and the file loses the text: the empty form gives way.
    writeFileSync(fixturePath, changed);
    await expect(page.locator('.prose')).toContainText('green launch', { timeout: 15_000 });
    await expect(form.getByRole('status')).toContainText(
      'The file changed since you selected this text.',
    );
    await expect(input).toHaveCount(0);

    // The text comes back. The reader did not ask for the composer again, so
    // the pill offers Comment instead of reopening it.
    writeFileSync(fixturePath, original);
    await expect(page.locator('.prose')).toContainText('blue release', { timeout: 15_000 });
    await expect(form.getByRole('button', { name: 'Comment' })).toBeVisible();
    await expect(input).toHaveCount(0);

    // A new selection opens as the pill too, not as the composer.
    await selectSingleText(page, 'Other text');
    await expect(form.getByRole('button', { name: 'Comment' })).toBeVisible({ timeout: 5000 });
    await expect(input).toHaveCount(0);
  });
});

test.describe('A selection the file changes around', () => {
  test('keeps its pill when an edit lands elsewhere, and posts on its words', async ({ page }) => {
    const original =
      '# Anchor Edge Cases\n\nAn opening paragraph the agent will rewrite while the reader looks.\n\n' +
      'Ship the blue release today, once the checklist is signed off.\n\n' +
      'A closing paragraph that nobody touches during this test.\n';
    writeFileSync(fixturePath, original);
    await openFixture(page);
    await selectSingleText(page, 'blue release');

    const form = page.locator('[data-comment-form]');
    await expect(form.getByRole('button', { name: 'Comment' })).toBeVisible({ timeout: 5000 });

    // The agent rewrites the paragraph above: the selected words move down
    // the page, untouched.
    const changed = original.replace(
      'An opening paragraph the agent will rewrite',
      'An opening paragraph, now much longer, that the agent rewrote',
    );
    writeFileSync(fixturePath, changed);
    await expect(page.locator('.prose')).toContainText('now much longer', { timeout: 15_000 });

    await expect(form.getByRole('status')).not.toContainText('The file changed');
    await expect.poll(() => pendingSelectionText(page)).toBe('blue release');
    await form.getByRole('button', { name: 'Comment' }).click();
    await page.getByPlaceholder('Add your comment...').fill('Still the right words');
    await page.getByPlaceholder('Add your comment...').press(withMod('Enter'));
    await expect
      .poll(() => readFileSync(fixturePath, 'utf8'), { timeout: 5000 })
      .toMatch(/<!-- @comment\{[^\n]*Still the right words[^\n]*\} -->blue release/);
    expect(readFileSync(fixturePath, 'utf8')).toContain('now much longer');
  });

  test('is refused at once when its words move but the source can no longer place them', async ({
    page,
  }) => {
    const original =
      '# Anchor Edge Cases\n\nAn opening paragraph the agent will lengthen.\n\n' +
      'Ship the blue release today, once the checklist is signed off.\n';
    writeFileSync(fixturePath, original);
    await openFixture(page);
    // Hidden HTML comments leave the page's text alone, so the words still
    // read the same while the source has something between them.
    await toggleSetting(page, 'Render HTML comments');
    await selectSingleText(page, 'blue release');

    const form = page.locator('[data-comment-form]');
    await form.getByRole('button', { name: 'Comment' }).click();
    const draft = 'Typed before the agent edited the source';
    await page.getByPlaceholder('Add your comment...').fill(draft);

    const changed = original
      .replace('An opening paragraph', 'An opening paragraph, now much longer,')
      .replace('blue release', 'blue <!-- hidden -->release');
    writeFileSync(fixturePath, changed);
    await expect(page.locator('.prose')).toContainText('now much longer', { timeout: 15_000 });

    await expect(form.getByRole('alert')).toContainText(
      'The file changed since you selected this text',
      { timeout: 5000 },
    );
    await expect(form.getByRole('button', { name: 'Comment' })).toBeDisabled();
    await expect(page.getByPlaceholder('Add your comment...')).toHaveValue(draft);
    expect(readFileSync(fixturePath, 'utf8')).toBe(changed);
  });
});
