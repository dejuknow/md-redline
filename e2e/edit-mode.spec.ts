import {
  chromium,
  test,
  expect,
  type BrowserContext,
  type Locator,
  type Page,
} from '@playwright/test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join, resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { addReply, insertComment, parseComments, removeComment } from '../src/lib/comment-parser';
import {
  addComment,
  clickCardAction,
  clickReplyAction,
  getCard,
  selectText,
} from './helpers/comments';
import { EDIT_MODE_DOC_BASELINE } from './helpers/fixture-baselines';
import {
  compareBlocks,
  differingRows,
  measureEditorBlocks,
  measureReadingBlocks,
} from './helpers/layout-parity';
import { clearPersistedPreferences, resetTestAppState } from './helpers/test-state';
import { withMod } from './helpers/shortcuts';
import { grantClipboard } from './helpers/clipboard';
import { waitForOverlayToSettle } from './helpers/overlay';
import { editorSelectionText } from './helpers/pending-selection';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURE = resolve(__dirname, 'fixtures/edit-mode-doc.md');
// Images of every kind the editor draws, with local files (never the network).
const IMAGES = resolve(__dirname, 'fixtures/edit-images/images.md');
const SECOND = resolve(__dirname, 'fixtures/test-doc.md');

test.beforeEach(async ({ page }) => {
  writeFileSync(FIXTURE, EDIT_MODE_DOC_BASELINE);
  // Edit mode is a beta behind "Editing (beta)" in Settings.
  await resetTestAppState(page, { enableEditMode: true });
});
test.afterAll(() => {
  writeFileSync(FIXTURE, EDIT_MODE_DOC_BASELINE);
  clearPersistedPreferences();
});

async function openFixture(page: Page) {
  await page.goto(`/?file=${FIXTURE}`);
  await expect(page.getByRole('heading', { name: /Product Specification/ })).toBeVisible({
    timeout: 10_000,
  });
  // The diagram is drawn after the text, in place of its source, and is a
  // different height, so everything below it moves when it lands. A test that
  // selects text below it first can lose the selection or its pill (#410).
  await expect(page.locator('[data-mermaid-pending]')).toHaveCount(0, { timeout: 10_000 });
}

const pencil = (page: Page) => page.getByTestId('live-edit-toggle');
/** Back to reading; a no-op when the tab is not being edited. */
async function toReading(page: Page) {
  if ((await pencil(page).textContent()) === 'Done') await pencil(page).click();
}
const editor = (page: Page) => page.locator('[data-live-editor] .cm-content');

/**
 * Same technique as diff-view.spec.ts's takeSnapshotViaHandoff: add a comment
 * and hand off, which is what creates the diff snapshot the pencil's
 * disabled-while-diff-shows state depends on. Reimplemented locally with an
 * anchor that exists in this spec's own fixture.
 */
async function takeSnapshotViaHandoff(page: Page, context: BrowserContext, browserName: string) {
  await grantClipboard(context, browserName);
  await addComment(page, 'OAuth 2.0', 'placeholder');
  await expect(page.getByTestId('handoff-button')).toBeVisible({ timeout: 10_000 });
  await page.getByTestId('handoff-button').click();
  await expect(page.getByText(/^Copied /)).toBeVisible({ timeout: 5_000 });
}

test('edit mode is off until its beta setting is turned on', async ({ page }) => {
  await resetTestAppState(page);
  await openFixture(page);
  await expect(pencil(page)).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+Shift+E');
  await expect(editor(page)).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+k');
  const palette = page.getByPlaceholder('Type a command...');
  await palette.fill('Edit document');
  await expect(page.locator('.fixed.inset-0').getByText('Edit document')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.locator('button[title*="Settings"]').click();
  const settings = page.getByRole('dialog', { name: 'Settings' });
  await waitForOverlayToSettle(settings);
  await page.getByRole('switch', { name: 'Editing (beta)' }).click();
  await waitForOverlayToSettle(settings);
  await page.keyboard.press('Escape');
  await pencil(page).click();
  await expect(editor(page)).toBeVisible();
});

test('the Edit button and Cmd+Shift+E toggle edit mode', async ({ page }) => {
  await openFixture(page);
  await pencil(page).click();
  await expect(editor(page)).toBeVisible();
  await expect(pencil(page)).toHaveText('Done');
  await page.keyboard.press('Escape');
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('ControlOrMeta+Shift+e');
  await expect(editor(page)).not.toBeVisible();
});

test('the diff overlay draws on the editor lines and follows the typing', async ({
  page,
  context,
  browserName,
}) => {
  await openFixture(page);
  await takeSnapshotViaHandoff(page, context, browserName);
  await pencil(page).click();
  await expect(editor(page)).toBeVisible();
  const line = editor(page).locator('.cm-line', { hasText: 'Overview' }).first();
  await line.click();
  await page.keyboard.press('End');
  await page.keyboard.type(' (edited)');

  await page.locator('button[title="Show diff"]').click();
  // Edit mode stays on; the edited line is marked in place and keeps its
  // old text as its title.
  await expect(editor(page)).toBeVisible();
  await expect(pencil(page)).toBeEnabled();
  await expect(line).toHaveClass(/cm-diff-modified/);
  await expect(line).toHaveAttribute('title', 'Was: ## Overview');
  await expect(page.locator('[data-diff-count]')).toContainText('1');

  // A new line is an added row; deleting one leaves a removed block. (The
  // toggle took focus, so the editor is clicked back into first.)
  await line.click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('New line');
  // Enter after a heading opens the line with a blank line before it, as
  // after a paragraph: two added rows.
  await expect(editor(page).locator('.cm-diff-added')).toHaveCount(2);
  const gone = editor(page).locator('.cm-line', { hasText: 'Clicking the link authenticates' });
  await page.locator('button[title="Document outline"]').click();
  await page.locator('[data-toc-panel] button[title="US-003: Magic Link Authentication"]').click();
  await gone.click();
  // As in a word processor: the item's text goes, then its bullet, then the
  // emptied line joins the item above.
  await page.keyboard.press('Home');
  await page.keyboard.press('Shift+End');
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Backspace');
  await expect(editor(page).locator('.cm-diff-removed')).toContainText(
    'Clicking the link authenticates',
  );

  // The scroll strip marks each change, as in Read, and a mark goes to it.
  const marks = page.locator('[data-diff-strip] [data-diff-mark-index]');
  await expect(marks).toHaveCount(2);
  await expect(marks.first()).toHaveAttribute('aria-label', /^Changed: Overview \(edited\)/);
  const removedMark = marks.nth(1);
  await expect(removedMark).toHaveAttribute('aria-label', /^Removed: Clicking the link/);
  await page
    .locator('[data-doc-page]')
    .locator('..')
    .evaluate((el) => (el.scrollTop = 0));
  await expect(editor(page).locator('.cm-diff-removed')).not.toBeInViewport();
  await removedMark.click();
  await expect(editor(page).locator('.cm-diff-removed')).toBeInViewport();

  // Mark reviewed clears every row; the editor keeps editing.
  await page.locator('button[title="Mark reviewed"]').click();
  await expect(
    editor(page).locator('.cm-diff-modified, .cm-diff-added, .cm-diff-removed'),
  ).toHaveCount(0);
  await expect(editor(page)).toBeVisible();
});

test('typing saves byte-exactly', async ({ page }) => {
  await openFixture(page);
  await pencil(page).click();
  const line = editor(page).locator('.cm-line', { hasText: 'Overview' }).first();
  await line.click();
  await page.keyboard.press('End');
  await page.keyboard.type(' (edited)');
  await expect
    .poll(() => readFileSync(FIXTURE, 'utf-8'))
    .toBe(EDIT_MODE_DOC_BASELINE.replace('## Overview', '## Overview (edited)'));
});

/**
 * An agent writing the file while the reader types: one key every 100ms keeps
 * the 300ms save debounce from ever firing, so the watcher's change lands
 * while the typing is still unsaved.
 */
async function typeThroughAgentWrite(page: Page, agentText: string) {
  const line = editor(page).locator('.cm-line', { hasText: 'Overview' }).first();
  await line.click();
  await page.keyboard.press('End');
  for (let i = 0; i < 20; i++) {
    await page.keyboard.type('x');
    if (i === 3) writeFileSync(FIXTURE, agentText);
    await page.waitForTimeout(100);
  }
}

const AGENT_TEXT = EDIT_MODE_DOC_BASELINE.replace('## Overview', '## Overview by the agent');
const MINE = EDIT_MODE_DOC_BASELINE.replace('## Overview', `## Overview${'x'.repeat(20)}`);
const conflictNotice = (page: Page) => page.getByTestId('edit-conflict');

test('an agent write during unsaved typing keeps both versions until the reader picks', async ({
  page,
}) => {
  await openFixture(page);
  await pencil(page).click();
  await typeThroughAgentWrite(page, AGENT_TEXT);
  await expect(conflictNotice(page)).toBeVisible();
  // Neither side is lost: the agent's text stays on disk, the typing in the editor.
  await page.waitForTimeout(800);
  expect(readFileSync(FIXTURE, 'utf-8')).toBe(AGENT_TEXT);
  await expect(editor(page)).toContainText(`Overview${'x'.repeat(20)}`);
  await expect(page.getByTestId('save-status')).not.toHaveText('Saved');
  // More typing while the conflict stands is kept, not saved.
  await page.keyboard.type('y');
  await page.waitForTimeout(600);
  expect(readFileSync(FIXTURE, 'utf-8')).toBe(AGENT_TEXT);
  await conflictNotice(page).getByRole('button', { name: 'Keep my edits' }).click();
  await expect
    .poll(() => readFileSync(FIXTURE, 'utf-8'))
    .toBe(MINE.replace('x'.repeat(20), `${'x'.repeat(20)}y`));
  await expect(conflictNotice(page)).toHaveCount(0);
});

test('edits undone back to the file as it was take the agent version by themselves', async ({
  page,
}) => {
  await openFixture(page);
  await pencil(page).click();
  await typeThroughAgentWrite(page, AGENT_TEXT);
  await expect(conflictNotice(page)).toBeVisible();
  for (let i = 0; i < 25; i++) await page.keyboard.press('ControlOrMeta+z');
  await expect(editor(page)).toContainText('Overview by the agent');
  await expect(conflictNotice(page)).toHaveCount(0);
  await page.waitForTimeout(800);
  expect(readFileSync(FIXTURE, 'utf-8')).toBe(AGENT_TEXT);
});

test('an agent write during unsaved typing can be taken instead', async ({ page }) => {
  await openFixture(page);
  await pencil(page).click();
  await typeThroughAgentWrite(page, AGENT_TEXT);
  await conflictNotice(page).getByRole('button', { name: 'Use the file on disk' }).click();
  await expect(editor(page)).toContainText('Overview by the agent');
  await expect(editor(page)).not.toContainText('xxxx');
  await expect(conflictNotice(page)).toHaveCount(0);
  // The editor now builds on the agent's version.
  await editor(page).locator('.cm-line', { hasText: 'Overview by the agent' }).first().click();
  await page.keyboard.press('End');
  await page.keyboard.type(' plus mine');
  await expect
    .poll(() => readFileSync(FIXTURE, 'utf-8'))
    .toBe(AGENT_TEXT.replace('by the agent', 'by the agent plus mine'));
});

/** Holds the first PUT of the file until `release` is called. */
async function holdFirstSave(page: Page) {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const state = { held: false };
  await page.route('**/api/file', async (route) => {
    if (route.request().method() === 'PUT' && !state.held) {
      state.held = true;
      await held;
    }
    await route.continue();
  });
  return { release, state };
}

test('a slow save shows a clock then a check beside the toggle, and nothing in the row moves', async ({
  page,
}) => {
  await openFixture(page);
  const x = async () => (await pencil(page).boundingBox())!.x;
  const atRest = await x();
  await pencil(page).click();
  await expect(pencil(page)).toHaveText('Done');
  expect(await x()).toBe(atRest);
  const slot = page.getByTestId('save-state');
  await expect(slot).toHaveAttribute('data-state', 'idle');
  const { release, state } = await holdFirstSave(page);
  const line = editor(page).locator('.cm-line', { hasText: 'Overview' }).first();
  await line.click();
  await page.keyboard.press('End');
  await page.keyboard.type('Q');
  await expect.poll(() => state.held).toBe(true);
  await expect(slot).toHaveAttribute('data-state', 'saving');
  await expect(page.getByTestId('save-status')).toHaveText('Saving…');
  expect(await x()).toBe(atRest);
  release();
  await expect(slot).toHaveAttribute('data-state', 'saved');
  await expect(page.getByTestId('save-status')).toHaveText('Saved');
  expect(await x()).toBe(atRest);
  await expect(slot).toHaveAttribute('data-state', 'idle', { timeout: 4000 });
  expect(await x()).toBe(atRest);
  // A quick save shows nothing at all.
  await page.keyboard.type('R');
  await expect.poll(() => readFileSync(FIXTURE, 'utf-8')).toContain('OverviewQR');
  await page.waitForTimeout(300);
  await expect(slot).toHaveAttribute('data-state', 'idle');
});

test('a save refused because the file changed is held as a conflict, not an overwrite', async ({
  page,
}) => {
  // No watcher: the refused save alone has to find the conflict.
  await page.route('**/api/watch**', (route) => route.abort());
  await openFixture(page);
  await pencil(page).click();
  const { release, state } = await holdFirstSave(page);
  const line = editor(page).locator('.cm-line', { hasText: 'Overview' }).first();
  await line.click();
  await page.keyboard.press('End');
  await page.keyboard.type('Q');
  await expect.poll(() => state.held).toBe(true);
  writeFileSync(FIXTURE, AGENT_TEXT);
  release();
  await expect(conflictNotice(page)).toBeVisible();
  await page.waitForTimeout(600);
  expect(readFileSync(FIXTURE, 'utf-8')).toBe(AGENT_TEXT);
  await expect(editor(page)).toContainText('OverviewQ');
});

test('typing whose save is still out when the reader switches to Read is held the same way', async ({
  page,
}) => {
  await openFixture(page);
  await pencil(page).click();
  const { release, state } = await holdFirstSave(page);
  const line = editor(page).locator('.cm-line', { hasText: 'Overview' }).first();
  await line.click();
  await page.keyboard.press('End');
  await page.keyboard.type('Q');
  // The switch flushes the typing; its save is held out above.
  await pencil(page).click();
  await expect(editor(page)).toHaveCount(0);
  await expect.poll(() => state.held).toBe(true);
  writeFileSync(FIXTURE, AGENT_TEXT);
  await expect(conflictNotice(page)).toBeVisible();
  release();
  await page.waitForTimeout(600);
  expect(readFileSync(FIXTURE, 'utf-8')).toBe(AGENT_TEXT);
  await expect(page.getByRole('heading', { name: 'OverviewQ' })).toBeVisible();
});

test("an agent write right after the typing stops does not go under the typing's save", async ({
  page,
}) => {
  await openFixture(page);
  await pencil(page).click();
  const line = editor(page).locator('.cm-line', { hasText: 'Overview' }).first();
  await line.click();
  await page.keyboard.press('End');
  await page.keyboard.type('xxxxx');
  // Inside the save debounce: the watcher's change lands before the save.
  writeFileSync(FIXTURE, AGENT_TEXT);
  await expect(conflictNotice(page)).toBeVisible();
  await page.waitForTimeout(800);
  expect(readFileSync(FIXTURE, 'utf-8')).toBe(AGENT_TEXT);
  await expect(editor(page)).toContainText('Overviewxxxxx');
});

test('a save is refused when an agent write kept the file mtime', async ({ page }) => {
  // No watcher: only the save's version check can see the change, and the
  // mtime it would once have compared is put back as it was.
  await page.route('**/api/watch**', (route) => route.abort());
  await openFixture(page);
  await pencil(page).click();
  const { release, state } = await holdFirstSave(page);
  const before = statSync(FIXTURE);
  const line = editor(page).locator('.cm-line', { hasText: 'Overview' }).first();
  await line.click();
  await page.keyboard.press('End');
  await page.keyboard.type('Q');
  await expect.poll(() => state.held).toBe(true);
  writeFileSync(FIXTURE, AGENT_TEXT);
  utimesSync(FIXTURE, before.atime, before.mtime);
  release();
  await expect(conflictNotice(page)).toBeVisible();
  await page.waitForTimeout(600);
  expect(readFileSync(FIXTURE, 'utf-8')).toBe(AGENT_TEXT);
});

test("a comment refused in Read mode comes back as a draft and never goes over the agent's text", async ({
  page,
}) => {
  await page.route('**/api/watch**', (route) => route.abort());
  await openFixture(page);
  const { release, state } = await holdFirstSave(page);
  await addComment(page, 'verification email', 'Read mode note');
  await expect.poll(() => state.held).toBe(true);
  writeFileSync(FIXTURE, AGENT_TEXT);
  release();
  // The agent's version is taken in at once: nothing offers to write the
  // reader's older copy over it.
  await expect(page.getByText("It's back as a draft.")).toBeVisible();
  await expect(conflictNotice(page)).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Overview by the agent' })).toBeVisible();
  await page.waitForTimeout(600);
  expect(readFileSync(FIXTURE, 'utf-8')).toBe(AGENT_TEXT);
  // Its words came through the agent's edit, so the draft sits on them again.
  await expect(page.locator('[data-draft-card]', { hasText: 'Read mode note' })).toBeVisible();
  await expect(page.locator('mark.comment-highlight-draft')).toContainText('verification email');
});

test('a refused comment whose words the agent rewrote comes back as a draft to place again', async ({
  page,
}) => {
  await page.route('**/api/watch**', (route) => route.abort());
  await openFixture(page);
  const { release, state } = await holdFirstSave(page);
  await addComment(page, 'verification email', 'Read mode note');
  await expect.poll(() => state.held).toBe(true);
  const rewritten = EDIT_MODE_DOC_BASELINE.replace('verification email', 'confirmation message');
  writeFileSync(FIXTURE, rewritten);
  release();
  await expect(page.getByText("It's back as a draft.")).toBeVisible();
  await expect(conflictNotice(page)).toHaveCount(0);
  await page.waitForTimeout(600);
  expect(readFileSync(FIXTURE, 'utf-8')).toBe(rewritten);
  await expect(page.locator('[data-draft-card]', { hasText: 'Read mode note' })).toBeVisible();
  await expect(page.locator('mark.comment-highlight-draft')).toHaveCount(0);
});

/** The document with one saved comment on it, as the file and as an agent's version of it. */
const NOTED = insertComment(
  EDIT_MODE_DOC_BASELINE,
  'verification email',
  'Which template?',
  'Dennis',
  undefined,
  undefined,
  undefined,
  'noted',
);
const NOTED_BY_AGENT = addReply(
  NOTED.replace('## Overview', '## Overview by the agent'),
  'noted',
  'The welcome one.',
  'Claude',
);
const notedOnDisk = () =>
  parseComments(readFileSync(FIXTURE, 'utf-8')).comments.find((c) => c.id === 'noted');

const fileTab = (page: Page, name: string) =>
  page.locator('[data-doc-strip] button', { hasText: name }).first();

async function replyTo(page: Page, commentText: string, text: string) {
  const card = getCard(page, commentText);
  await card.getByText(commentText).first().click();
  await card.getByRole('button', { name: 'Write a reply...' }).click();
  await card.getByPlaceholder('Write a reply...').fill(text);
  await card.locator('textarea + div').getByRole('button', { name: 'Reply' }).click();
}

test("a reply refused because an agent wrote the file is put back on the agent's version", async ({
  page,
}) => {
  writeFileSync(FIXTURE, NOTED);
  await page.route('**/api/watch**', (route) => route.abort());
  await openFixture(page);
  const { release, state } = await holdFirstSave(page);
  await replyTo(page, 'Which template?', 'The short one, please.');
  await expect.poll(() => state.held).toBe(true);
  writeFileSync(FIXTURE, NOTED_BY_AGENT);
  release();
  await expect(page.getByRole('heading', { name: 'Overview by the agent' })).toBeVisible();
  await expect
    .poll(() => notedOnDisk()?.replies?.map((r) => r.text))
    .toEqual(['The welcome one.', 'The short one, please.']);
  expect(readFileSync(FIXTURE, 'utf-8')).toContain('## Overview by the agent');
  await expect(conflictNotice(page)).toHaveCount(0);
  const card = getCard(page, 'Which template?');
  await expect(card.getByText('The welcome one.')).toBeVisible();
  await expect(card.getByText('The short one, please.')).toBeVisible();
  // All of it is there, so there is nothing to tell the reader to make again.
  await expect(page.getByText(/before your changes? saved/)).toHaveCount(0);
});

test("an agent's reply taken in beside a refused one keeps the time and mark the app gave it", async ({
  page,
}) => {
  const two = insertComment(
    NOTED,
    'Product Specification',
    'Rename it?',
    'Dennis',
    undefined,
    undefined,
    undefined,
    'title',
  );
  writeFileSync(FIXTURE, two);
  await page.route('**/api/watch**', (route) => route.abort());
  await openFixture(page);
  const { release, state } = await holdFirstSave(page);
  await replyTo(page, 'Which template?', 'The short one, please.');
  await expect.poll(() => state.held).toBe(true);
  // Typed into the file by hand, with a made-up time and nothing to say who.
  const madeUp = '2020-01-01T00:00:00.000Z';
  const reply = `{"id":"r1","text":"To what?","author":"Claude","timestamp":"${madeUp}"}`;
  writeFileSync(
    FIXTURE,
    two.replace('"text":"Rename it?"', `"text":"Rename it?","replies":[${reply}]`),
  );
  release();
  await expect.poll(() => notedOnDisk()?.replies?.length).toBe(1);
  const theirs = () =>
    parseComments(readFileSync(FIXTURE, 'utf-8')).comments.find((c) => c.id === 'title')
      ?.replies?.[0];
  await expect.poll(() => theirs()?.agent).toBe(true);
  expect(theirs()).toMatchObject({ id: 'r1', text: 'To what?' });
  expect(theirs()?.timestamp).not.toBe(madeUp);
  await page.waitForTimeout(600);
  expect(theirs()?.agent).toBe(true);
});

test("a resolve and a delete refused the same way are made again on the agent's version", async ({
  page,
}) => {
  const two = insertComment(
    NOTED,
    'Product Specification',
    'Rename it?',
    'Dennis',
    undefined,
    undefined,
    undefined,
    'title',
  );
  await resetTestAppState(page, { enableEditMode: true, enableResolve: true });
  writeFileSync(FIXTURE, two);
  await page.route('**/api/watch**', (route) => route.abort());
  await openFixture(page);
  const { release, state } = await holdFirstSave(page);
  await clickCardAction(page, 'Rename it?', 'Delete');
  await expect.poll(() => state.held).toBe(true);
  // The notice that offers Undo lies over the other card.
  await page.getByRole('button', { name: 'Dismiss notification' }).click();
  await clickCardAction(page, 'Which template?', 'Resolve');
  writeFileSync(FIXTURE, two.replace('## Overview', '## Overview by the agent'));
  release();
  await expect(page.getByRole('heading', { name: 'Overview by the agent' })).toBeVisible();
  await expect.poll(() => notedOnDisk()?.status).toBe('resolved');
  const onDisk = readFileSync(FIXTURE, 'utf-8');
  expect(onDisk).toContain('## Overview by the agent');
  expect(onDisk).not.toContain('Rename it?');
  await expect(getCard(page, 'Rename it?')).toHaveCount(0);
});

/** A reply leaves the page at its comment, which may be too far down for the
 *  editor to draw the document's first lines. */
async function toTopOfPage(page: Page) {
  await page
    .locator('[data-doc-page]')
    .locator('..')
    .evaluate((el) => (el.scrollTop = 0));
}

test('a reply put back while the file is open for editing leaves the editor on the same text', async ({
  page,
}) => {
  writeFileSync(FIXTURE, NOTED);
  await page.route('**/api/watch**', (route) => route.abort());
  await openFixture(page);
  await pencil(page).click();
  const { release, state } = await holdFirstSave(page);
  await replyTo(page, 'Which template?', 'The short one, please.');
  await expect.poll(() => state.held).toBe(true);
  writeFileSync(FIXTURE, NOTED_BY_AGENT);
  release();
  await expect(getCard(page, 'Which template?')).toContainText('The welcome one.');
  await toTopOfPage(page);
  const line = editor(page).locator('.cm-line', { hasText: 'Overview by the agent' }).first();
  await expect(line).toBeVisible();
  await expect.poll(() => notedOnDisk()?.replies?.length).toBe(2);
  await line.click();
  await page.keyboard.press('End');
  await page.keyboard.type(' and me');
  await expect
    .poll(() => readFileSync(FIXTURE, 'utf-8'))
    .toContain('## Overview by the agent and me');
  expect(notedOnDisk()?.replies?.map((r) => r.text)).toEqual([
    'The welcome one.',
    'The short one, please.',
  ]);
  await expect(conflictNotice(page)).toHaveCount(0);
});

test("edit mode opened while the agent's version is being read gets the reply put back on it", async ({
  page,
}) => {
  writeFileSync(FIXTURE, NOTED);
  await page.route('**/api/watch**', (route) => route.abort());
  await openFixture(page);
  const { release, state } = await holdFirstSave(page);
  await replyTo(page, 'Which template?', 'The short one, please.');
  await expect.poll(() => state.held).toBe(true);
  writeFileSync(FIXTURE, NOTED_BY_AGENT);
  let answerRead!: () => void;
  const gate = new Promise<void>((r) => (answerRead = r));
  let reading = false;
  await page.route('**/api/file?*', async (route) => {
    if (route.request().method() !== 'GET' || reading) return route.fallback();
    reading = true;
    await gate;
    return route.fallback();
  });
  release();
  await expect.poll(() => reading).toBe(true);
  await pencil(page).click();
  await expect(editor(page)).toBeVisible();
  answerRead();
  await expect.poll(() => notedOnDisk()?.replies?.length).toBe(2);
  await toTopOfPage(page);
  const line = editor(page).locator('.cm-line', { hasText: 'Overview by the agent' }).first();
  await expect(line).toBeVisible();
  await line.click();
  await page.keyboard.press('End');
  await page.keyboard.type(' and me');
  await expect
    .poll(() => readFileSync(FIXTURE, 'utf-8'))
    .toContain('## Overview by the agent and me');
  expect(notedOnDisk()?.replies?.map((r) => r.text)).toEqual([
    'The welcome one.',
    'The short one, please.',
  ]);
});

test("a deleted thread and a deleted reply refused the same way are not taken for an agent's", async ({
  page,
}) => {
  const both = addReply(
    insertComment(
      addReply(NOTED, 'noted', 'Never mind.', 'User'),
      'Product Specification',
      'Rename it?',
      'Dennis',
      undefined,
      undefined,
      undefined,
      'title',
    ),
    'title',
    'To what?',
    'Claude',
  );
  writeFileSync(FIXTURE, both);
  await page.route('**/api/watch**', (route) => route.abort());
  await openFixture(page);
  const { release, state } = await holdFirstSave(page);
  await clickCardAction(page, 'Rename it?', 'Delete');
  await expect.poll(() => state.held).toBe(true);
  const card = getCard(page, 'Which template?');
  await card.getByText('Which template?').first().click();
  await clickReplyAction(
    card.locator('[data-reply-id]', { hasText: 'Never mind.' }),
    'Delete reply',
  );
  await expect(card.locator('[data-reply-id]')).toHaveCount(0);
  writeFileSync(FIXTURE, both.replace('## Overview', '## Overview by the agent'));
  release();
  await expect(page.getByRole('heading', { name: 'Overview by the agent' })).toBeVisible();
  await expect.poll(() => notedOnDisk() && !notedOnDisk()!.replies).toBe(true);
  expect(readFileSync(FIXTURE, 'utf-8')).not.toContain('Rename it?');
  // Nobody else replied to anything, and nothing was lost.
  await expect(page.getByText(/externally|before your changes? saved/)).toHaveCount(0);
});

test('a reply to a comment whose own save lands under it is not lost to an agent write', async ({
  page,
}) => {
  // The page hears nothing from the watcher until the agent has written, so
  // it never sees its own save on disk by itself.
  await page.route('**/api/watch**', (route) => route.abort());
  await openFixture(page);
  // The first save reaches the disk, but its answer is late.
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let landed = false;
  await page.route('**/api/file', async (route) => {
    if (route.request().method() !== 'PUT' || landed) return route.continue();
    const response = await route.fetch();
    landed = true;
    await gate;
    await route.fulfill({ response });
  });
  await addComment(page, 'verification email', 'Read mode note');
  await expect.poll(() => landed).toBe(true);
  await replyTo(page, 'Read mode note', 'And one more thing.');
  writeFileSync(
    FIXTURE,
    readFileSync(FIXTURE, 'utf-8').replace('## Overview', '## Overview by the agent'),
  );
  const heard = page.waitForResponse('**/api/watch**');
  await page.unroute('**/api/watch**');
  await heard;
  await page.waitForTimeout(500);
  release();
  await expect(page.getByRole('heading', { name: 'Overview by the agent' })).toBeVisible();
  await expect
    .poll(() => {
      const [c] = parseComments(readFileSync(FIXTURE, 'utf-8')).comments;
      return [c?.text, c?.replies?.map((r) => r.text)];
    })
    .toEqual(['Read mode note', ['And one more thing.']]);
});

test('a comment reworded after a save whose answer was lost keeps the new words', async ({
  page,
}) => {
  await page.route('**/api/watch**', (route) => route.abort());
  await openFixture(page);
  // The comment reaches the disk, but the page only sees the request fail.
  let landed = false;
  await page.route('**/api/file', async (route) => {
    if (route.request().method() !== 'PUT' || landed) return route.continue();
    await route.fetch();
    landed = true;
    await route.abort();
  });
  await addComment(page, 'verification email', 'Read mode note');
  await expect.poll(() => landed).toBe(true);
  writeFileSync(
    FIXTURE,
    addReply(
      readFileSync(FIXTURE, 'utf-8').replace('## Overview', '## Overview by the agent'),
      parseComments(readFileSync(FIXTURE, 'utf-8')).comments[0].id,
      'The welcome one.',
      'Claude',
    ),
  );
  await clickCardAction(page, 'Read mode note', 'Edit');
  const field = page.locator('[data-comment-card-id] textarea').first();
  await field.fill('Which template do we send?');
  await field.press('ControlOrMeta+Enter');
  await expect(page.getByRole('heading', { name: 'Overview by the agent' })).toBeVisible();
  await expect
    .poll(() => {
      const [c] = parseComments(readFileSync(FIXTURE, 'utf-8')).comments;
      return [c?.text, c?.replies?.map((r) => r.text)];
    })
    .toEqual(['Which template do we send?', ['The welcome one.']]);
  await expect(page.getByText(/kept aside|before your changes? saved/)).toHaveCount(0);
});

test('a refused reply whose comment the agent took away can be put back with it', async ({
  page,
}) => {
  writeFileSync(FIXTURE, NOTED);
  await page.route('**/api/watch**', (route) => route.abort());
  await openFixture(page);
  const { release, state } = await holdFirstSave(page);
  await replyTo(page, 'Which template?', 'The short one, please.');
  await expect.poll(() => state.held).toBe(true);
  writeFileSync(FIXTURE, AGENT_TEXT);
  release();
  await expect(page.getByText('A comment you had not handed off was removed.')).toBeVisible();
  // Kept with its comment, not a second time beside it.
  await expect(page.locator('[data-card-draft-notice]')).toHaveCount(0);
  await page.waitForTimeout(600);
  expect(readFileSync(FIXTURE, 'utf-8')).toBe(AGENT_TEXT);
  await page.getByRole('button', { name: 'Put it back' }).click();
  await expect
    .poll(() => notedOnDisk()?.replies?.map((r) => r.text))
    .toEqual(['The short one, please.']);
  expect(removeComment(readFileSync(FIXTURE, 'utf-8'), 'noted')).toBe(AGENT_TEXT);
});

test('a comment replied to before it could save comes back as a draft with both', async ({
  page,
}) => {
  await page.route('**/api/watch**', (route) => route.abort());
  await openFixture(page);
  const { release, state } = await holdFirstSave(page);
  await addComment(page, 'verification email', 'Read mode note');
  await expect.poll(() => state.held).toBe(true);
  await replyTo(page, 'Read mode note', 'And one more thing.');
  writeFileSync(FIXTURE, AGENT_TEXT);
  release();
  await expect(page.getByText("It's back as a draft.")).toBeVisible();
  const draft = page.locator('[data-draft-card]', { hasText: 'Read mode note' });
  await expect(draft).toContainText('And one more thing.');
  await page.waitForTimeout(600);
  expect(readFileSync(FIXTURE, 'utf-8')).toBe(AGENT_TEXT);
});

test("a reply refused in a tab left for another is put back on the agent's version", async ({
  page,
}) => {
  writeFileSync(FIXTURE, NOTED);
  await page.route('**/api/watch**', (route) => route.abort());
  await openFixture(page);
  const first = await page.locator('.prose h1').first().innerText();
  await page.locator('button[title="Open file"]').click();
  await page.getByPlaceholder('File path or name...').fill(SECOND);
  await page.getByPlaceholder('File path or name...').press('Enter');
  const heading = page.locator('.prose h1').first();
  await expect(heading).not.toHaveText(first, { timeout: 10_000 });
  const second = await heading.innerText();
  await fileTab(page, 'edit-mode-doc.md').click();
  await expect(heading).toHaveText(first);
  const { release, state } = await holdFirstSave(page);
  await replyTo(page, 'Which template?', 'The short one, please.');
  await expect.poll(() => state.held).toBe(true);
  await fileTab(page, 'test-doc.md').click();
  await expect(heading).toHaveText(second);
  writeFileSync(FIXTURE, NOTED_BY_AGENT);
  release();
  await expect
    .poll(() => notedOnDisk()?.replies?.map((r) => r.text))
    .toEqual(['The welcome one.', 'The short one, please.']);
  // The file on screen is not touched by it.
  await expect(heading).toHaveText(second);
  await fileTab(page, 'edit-mode-doc.md').click();
  await expect(page.getByRole('heading', { name: 'Overview by the agent' })).toBeVisible();
  await expect(getCard(page, 'Which template?')).toBeVisible();
});

test("undo after an agent's reply brings back deleted words and keeps the reply (#394)", async ({
  page,
}) => {
  const saved = () => {
    const { cleanMarkdown } = parseComments(readFileSync(FIXTURE, 'utf-8'));
    const c = notedOnDisk();
    return [cleanMarkdown, c?.anchor, c?.replies?.map((r) => r.text)];
  };
  const { cleanMarkdown: whole } = parseComments(NOTED);
  writeFileSync(FIXTURE, NOTED);
  await openFixture(page);
  await pencil(page).click();
  const line = editor(page).locator('.cm-line', { hasText: 'System sends' }).first();
  // On its first words: a click on the comment's own opens it.
  await line.getByText('System sends').click({ clickCount: 3, position: { x: 20, y: 8 } });
  await page.keyboard.press('Backspace');
  await expect.poll(() => saved()[0]).not.toContain('System sends verification email');
  const [without] = saved();
  writeFileSync(
    FIXTURE,
    addReply(readFileSync(FIXTURE, 'utf-8'), 'noted', 'The welcome one.', 'Claude'),
  );
  await expect(page.getByText(/1 reply added/)).toBeVisible();
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(saved).toEqual([whole, 'verification email', ['The welcome one.']]);
  await expect(line.locator('.cm-comment-anchor')).toHaveText('verification email');
  await page.keyboard.press('ControlOrMeta+Shift+Z');
  await expect.poll(() => saved()[0]).toBe(without);
  expect(notedOnDisk()?.replies?.map((r) => r.text)).toEqual(['The welcome one.']);
});

test('leaving the page asks first while typing has not reached the disk', async ({ page }) => {
  await openFixture(page);
  await pencil(page).click();
  const { release, state } = await holdFirstSave(page);
  const line = editor(page).locator('.cm-line', { hasText: 'Overview' }).first();
  await line.click();
  await page.keyboard.press('End');
  await page.keyboard.type('Q');
  await expect.poll(() => state.held).toBe(true);
  // Typed while the first write is out: it cannot go until that one answers.
  await page.keyboard.type('R');
  const asked: string[] = [];
  page.on('dialog', (dialog) => {
    asked.push(dialog.type());
    void dialog.dismiss();
  });
  await page.close({ runBeforeUnload: true });
  await expect.poll(() => asked).toEqual(['beforeunload']);
  expect(page.isClosed()).toBe(false);
  release();
  await expect.poll(() => readFileSync(FIXTURE, 'utf-8')).toContain('## OverviewQR');
  // The disk can show the text before the write's answer reaches the page,
  // and until it does the page still counts the typing as unsaved.
  await expect.poll(() => page.evaluate(() => window.__mdrDocsPending?.())).toBe(0);
  // Everything is on disk now: leaving asks nothing.
  await page.close({ runBeforeUnload: true });
  await expect.poll(() => page.isClosed()).toBe(true);
  expect(asked).toEqual(['beforeunload']);
});

// The desktop shell's quit (src-tauri/src/main.rs) waits while
// __mdrDocsPending reports writes out or due, then asks __mdrConfirmQuit and
// polls __mdrQuitAnswer. Driven here as the shell's evals do (#359).
const docsPending = (page: Page) => page.evaluate(() => window.__mdrDocsPending?.());
const confirmQuit = (page: Page, cycle?: number) =>
  page.evaluate((n) => window.__mdrConfirmQuit?.(n), cycle);
const quitAnswer = (page: Page) => page.evaluate(() => window.__mdrQuitAnswer?.());
const quitDialog = (page: Page) => page.getByRole('alertdialog', { name: 'Unsaved edits' });

test('the desktop quit asks before dropping typing a held version keeps off disk', async ({
  page,
}) => {
  await page.addInitScript(() => {
    window.__mdrDesktop = true;
  });
  await openFixture(page);
  await pencil(page).click();
  await typeThroughAgentWrite(page, AGENT_TEXT);
  await expect(conflictNotice(page)).toBeVisible();
  // Nothing will be sent while the version is held, so the quit's wait ends.
  await page.evaluate(() => window.__mdrFlushDocs?.());
  expect(await docsPending(page)).toBe(0);
  // Then the quit asks, rather than exiting with the typing.
  expect(await confirmQuit(page)).toBe('asking');
  await expect(quitDialog(page)).toContainText('edit-mode-doc.md');
  await expect(quitDialog(page).getByRole('button', { name: 'Keep editing' })).toBeFocused();
  // Asked again while it is up: still the one question.
  expect(await confirmQuit(page)).toBe('asking');
  expect(await quitAnswer(page)).toBe('asking');
  await quitDialog(page).getByRole('button', { name: 'Keep editing' }).click();
  await expect(quitDialog(page)).toHaveCount(0);
  expect(await quitAnswer(page)).toBe('stay');
  await expect(editor(page)).toContainText(`Overview${'x'.repeat(20)}`);
  // A second quit asks again; Quit anyway is the reader's to pick. The shell
  // asking again within that quit (its first reply came too late) gets the
  // answer already given, not the question a second time.
  expect(await confirmQuit(page, 7)).toBe('asking');
  await quitDialog(page).getByRole('button', { name: 'Quit anyway' }).click();
  expect(await quitAnswer(page)).toBe('quit');
  expect(await confirmQuit(page, 7)).toBe('quit');
  await expect(quitDialog(page)).toHaveCount(0);
  // A quit the shell gave up on (the page went silent) closes the question
  // it opened; another quit's cancel leaves it alone.
  expect(await confirmQuit(page, 9)).toBe('asking');
  await page.evaluate(() => window.__mdrCancelQuit?.(3));
  await expect(quitDialog(page)).toBeVisible();
  await page.evaluate(() => window.__mdrCancelQuit?.(9));
  await expect(quitDialog(page)).toHaveCount(0);
  expect(await quitAnswer(page)).toBe('stay');
  // Once the typing is on disk there is nothing to ask about. Asking has a
  // side effect, so it waits for the write to settle rather than polling it.
  await conflictNotice(page).getByRole('button', { name: 'Keep my edits' }).click();
  await expect.poll(() => readFileSync(FIXTURE, 'utf-8')).toBe(MINE);
  await expect(conflictNotice(page)).toHaveCount(0);
  await expect.poll(() => docsPending(page)).toBe(0);
  expect(await confirmQuit(page, 10)).toBe('quit');
  await expect(quitDialog(page)).toHaveCount(0);
});

test('the desktop quit asks before dropping typing whose save failed', async ({ page }) => {
  await page.addInitScript(() => {
    window.__mdrDesktop = true;
  });
  await openFixture(page);
  await pencil(page).click();
  await page.route('**/api/file', (route) =>
    route.request().method() === 'PUT'
      ? route.fulfill({ status: 500, body: JSON.stringify({ error: 'Disk full' }) })
      : route.continue(),
  );
  const line = editor(page).locator('.cm-line', { hasText: 'Overview' }).first();
  await line.click();
  await page.keyboard.press('End');
  await page.keyboard.type('Q');
  await page.evaluate(() => window.__mdrFlushDocs?.());
  // The failed write is not retried until the next edit: the wait ends.
  await expect.poll(() => docsPending(page)).toBe(0);
  expect(await confirmQuit(page)).toBe('asking');
  await expect(quitDialog(page)).toContainText('edit-mode-doc.md');
  // The dialog shows before its Escape listener is attached; focus lands in
  // the same effect, so wait for it before pressing the key.
  await expect(quitDialog(page).getByRole('button', { name: 'Keep editing' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(quitDialog(page)).toHaveCount(0);
  expect(await quitAnswer(page)).toBe('stay');
  await expect(editor(page)).toContainText('OverviewQ');
});

/** A file of its own, so deleting it leaves the shared fixtures alone. */
const DELETED = resolve(__dirname, 'fixtures/deleted-on-disk.md');
const closeDeletedTab = (page: Page) =>
  page.getByRole('button', { name: 'Close deleted-on-disk.md', exact: true });

async function openDeletable(page: Page) {
  writeFileSync(DELETED, EDIT_MODE_DOC_BASELINE);
  await page.goto(`/?file=${DELETED}`);
  await expect(page.getByRole('heading', { name: /Product Specification/ })).toBeVisible({
    timeout: 10_000,
  });
}

test.describe('a file deleted on disk', () => {
  test.afterEach(() => rmSync(DELETED, { force: true }));

  test('says so at once with nothing unsaved, and can be restored or closed', async ({ page }) => {
    await openDeletable(page);
    rmSync(DELETED);
    // No typing first: the notice comes from the deletion alone (#358).
    await expect(conflictNotice(page)).toContainText('Deleted on disk');
    await expect(conflictNotice(page)).not.toContainText('while you were editing');
    // Nothing of the reader's is at risk, so leaving asks nothing.
    expect(await page.evaluate(() => window.__mdrConfirmQuit?.())).toBe('quit');
    // The watch stream looks for a deleted file to come back about once a
    // second, and reads it once it has: only then is a second deletion seen.
    const watchedAgain = page.waitForRequest(
      (r) => r.method() === 'GET' && r.url().includes('/api/file?path='),
      { timeout: 5000 },
    );
    await conflictNotice(page).getByRole('button', { name: 'Restore file' }).click();
    await expect
      .poll(() => existsSync(DELETED) && readFileSync(DELETED, 'utf-8'))
      .toBe(EDIT_MODE_DOC_BASELINE);
    await expect(conflictNotice(page)).toHaveCount(0);
    await watchedAgain;
    // Deleted again: Close tab closes it without asking.
    rmSync(DELETED);
    await expect(conflictNotice(page)).toContainText('Deleted on disk');
    await conflictNotice(page).getByRole('button', { name: 'Close tab' }).click();
    await expect(closeDeletedTab(page)).toHaveCount(0);
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
    expect(existsSync(DELETED)).toBe(false);
  });

  test('while typing, offers to keep the edits or discard them and close', async ({ page }) => {
    await openDeletable(page);
    await pencil(page).click();
    const line = editor(page).locator('.cm-line', { hasText: 'Overview' }).first();
    await line.click();
    await page.keyboard.press('End');
    await page.keyboard.type('xxxxx');
    // Inside the save debounce: the deletion lands before the save.
    rmSync(DELETED);
    await expect(conflictNotice(page)).toContainText('Deleted on disk while you were editing');
    await expect(conflictNotice(page).getByRole('button', { name: 'Keep my edits' })).toBeVisible();
    await conflictNotice(page).getByRole('button', { name: 'Discard and close' }).click();
    await expect(closeDeletedTab(page)).toHaveCount(0);
    // Closed without the unsaved-changes dialog, and nothing written back.
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
    await page.waitForTimeout(600);
    expect(existsSync(DELETED)).toBe(false);
  });
});

test('typing while Use the file on disk reads the file keeps the typing', async ({ page }) => {
  await openFixture(page);
  await pencil(page).click();
  await typeThroughAgentWrite(page, AGENT_TEXT);
  await expect(conflictNotice(page)).toBeVisible();
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const reading = { started: false };
  await page.route('**/api/file?**', async (route) => {
    if (route.request().method() === 'GET' && !reading.started) {
      reading.started = true;
      await held;
    }
    await route.continue();
  });
  await conflictNotice(page).getByRole('button', { name: 'Use the file on disk' }).click();
  await expect.poll(() => reading.started).toBe(true);
  // The click moved focus to the notice; back into the line being typed.
  await editor(page).locator('.cm-line', { hasText: 'Overview' }).first().click();
  await page.keyboard.press('End');
  await page.keyboard.type('Z');
  release();
  // The disk's text did not replace the new typing; it is held beside it.
  await expect(editor(page)).toContainText('Z');
  await expect(conflictNotice(page)).toBeVisible();
  await page.waitForTimeout(600);
  expect(readFileSync(FIXTURE, 'utf-8')).toBe(AGENT_TEXT);
});

test('typing while an arriving reply is restamped saves both, with no conflict', async ({
  page,
}) => {
  await openFixture(page);
  await pencil(page).click();
  await expect(editor(page)).toBeFocused();
  const withReply = EDIT_MODE_DOC_BASELINE.replace(
    '"text":"Too aggressive. Change to exponential backoff.",',
    '"text":"Too aggressive. Change to exponential backoff.","replies":[{"id":"r-sync","text":"Switched to backoff","author":"Agent","timestamp":"2020-01-01T00:00:00.000Z","agent":true}],',
  );
  expect(withReply).not.toBe(EDIT_MODE_DOC_BASELINE);
  writeFileSync(FIXTURE, withReply);
  // The reply arrives and is restamped; its write waits 2s for the agent.
  await expect(page.getByText('1 reply added externally')).toBeVisible();
  const line = editor(page).locator('.cm-line', { hasText: 'Overview' }).first();
  await line.click();
  await page.keyboard.press('End');
  await page.keyboard.type(' (mine)');
  await expect
    .poll(() => readFileSync(FIXTURE, 'utf-8'), { timeout: 8_000 })
    .toContain('## Overview (mine)');
  await expect
    .poll(() => readFileSync(FIXTURE, 'utf-8'), { timeout: 8_000 })
    .not.toContain('2020-01-01T00:00:00.000Z');
  expect(readFileSync(FIXTURE, 'utf-8')).toContain('Switched to backoff');
  await page.waitForTimeout(2500);
  await expect(conflictNotice(page)).toHaveCount(0);
});

test('a reply that arrives through Reload file is marked and restamped', async ({ page }) => {
  // No watcher: the reload is the only way the reply reaches the tab.
  await page.route('**/api/watch**', (route) => route.abort());
  await openFixture(page);
  const withReply = EDIT_MODE_DOC_BASELINE.replace(
    '"text":"Too aggressive. Change to exponential backoff.",',
    '"text":"Too aggressive. Change to exponential backoff.","replies":[{"id":"r-reload","text":"Switched to backoff","author":"Agent","timestamp":"2020-01-01T00:00:00.000Z","agent":true}],',
  );
  expect(withReply).not.toBe(EDIT_MODE_DOC_BASELINE);
  writeFileSync(FIXTURE, withReply);
  await page.keyboard.press(withMod('k'));
  await page.getByPlaceholder('Type a command...').fill('Reload file');
  await page.keyboard.press('Enter');
  await expect(page.getByText('1 reply added externally')).toBeVisible();
  await expect
    .poll(() => readFileSync(FIXTURE, 'utf-8'), { timeout: 8_000 })
    .not.toContain('2020-01-01T00:00:00.000Z');
});

test('Saved shows only once the write has landed', async ({ page }) => {
  await openFixture(page);
  await pencil(page).click();
  await page.route('**/api/file', (route) =>
    route.request().method() === 'PUT'
      ? route.fulfill({ status: 500, body: '{"error":"disk full"}' })
      : route.continue(),
  );
  const line = editor(page).locator('.cm-line', { hasText: 'Overview' }).first();
  await line.click();
  await page.keyboard.press('End');
  await page.keyboard.type('Q');
  await page.waitForTimeout(1000);
  await expect(page.getByTestId('save-status')).not.toHaveText('Saved');
});

test('a failed save shows in the corner, folds into the toolbar when dismissed, and Retry sends it', async ({
  page,
}) => {
  await openFixture(page);
  await pencil(page).click();
  await page.route('**/api/file', (route) =>
    route.request().method() === 'PUT'
      ? route.fulfill({ status: 500, body: '{"error":"Disk full"}' })
      : route.continue(),
  );
  const line = editor(page).locator('.cm-line', { hasText: 'Overview' }).first();
  await line.click();
  await page.keyboard.press('End');
  await page.keyboard.type('Q');
  const notice = page.locator('[data-save-failed-notice]');
  await expect(notice).toContainText("Couldn't save edit-mode-doc.md");
  await expect(notice).toContainText('Disk full. Your edits are kept here.');
  // In the corner, not in the page notice: a failed save is no page's alone.
  await expect(page.locator('[data-page-notices]')).toHaveCount(0);
  const failedIcon = page.getByRole('button', { name: "Couldn't save. Show details" });
  await expect(failedIcon).toBeVisible();
  // A failed save is not a failed load: Done still works.
  await expect(pencil(page)).toBeEnabled();

  // Dismissed, it stays dismissed through more failing edits; the icon stays.
  await notice.getByRole('button', { name: 'Dismiss notification' }).click();
  await expect(notice).toHaveCount(0);
  const failedAgain = page.waitForResponse(
    (r) => r.url().includes('/api/file') && r.request().method() === 'PUT',
  );
  await line.click();
  await page.keyboard.press('End');
  await page.keyboard.type('R');
  await failedAgain;
  await expect(failedIcon).toBeVisible();
  await expect(notice).toHaveCount(0);

  // The icon brings the notice back, and Retry sends the edits once the disk
  // takes them.
  await failedIcon.click();
  await expect(notice).toBeVisible();
  await page.unroute('**/api/file');
  await notice.getByRole('button', { name: 'Retry' }).click();
  await expect.poll(() => readFileSync(FIXTURE, 'utf-8')).toContain('## OverviewQR');
  await expect(notice).toHaveCount(0);
  await expect(failedIcon).toHaveCount(0);
});

test('typing in a file written with \\r\\n keeps its line endings', async ({ page }) => {
  const crlf = EDIT_MODE_DOC_BASELINE.replace(/\n/g, '\r\n');
  writeFileSync(FIXTURE, crlf);
  await openFixture(page);
  await pencil(page).click();
  const line = editor(page).locator('.cm-line', { hasText: 'Overview' }).first();
  await line.click();
  await page.keyboard.press('End');
  await page.keyboard.type(' (edited)');
  await expect
    .poll(() => readFileSync(FIXTURE, 'utf-8'))
    .toBe(crlf.replace('## Overview', '## Overview (edited)'));
});

test('a parked draft keeps its highlight and card in edit mode, and a click resumes it', async ({
  page,
}) => {
  await openFixture(page);
  await selectText(page, 'verification email within 30 seconds');
  await page.locator('[data-comment-form]').getByRole('button', { name: 'Comment' }).click();
  await page.getByPlaceholder('Add your comment...').fill('Parked note');
  await page.keyboard.press('Escape');
  const card = page.locator('[data-draft-card]');
  await expect(card).toBeVisible();
  await pencil(page).click();
  const mark = page.locator('[data-live-editor] mark.comment-highlight-draft');
  await expect(mark).toHaveText('verification email within 30 seconds');
  await expect(card).toBeVisible();
  await expect
    .poll(async () => {
      const [m, c] = [await mark.boundingBox(), await card.boundingBox()];
      return m && c ? Math.abs(m.y - c.y) : Infinity;
    })
    .toBeLessThan(2);
  await mark.click();
  await expect(page.getByPlaceholder('Add your comment...')).toHaveValue('Parked note');
});

test('a draft parked on a table cell is drawn in the grid beside its card', async ({ page }) => {
  await openFixture(page);
  await selectText(page, 'Active refresh token sessions');
  await page.locator('[data-comment-form]').getByRole('button', { name: 'Comment' }).click();
  await page.getByPlaceholder('Add your comment...').fill('Table draft');
  await page.keyboard.press('Escape');
  const card = page.locator('[data-draft-card]');
  await expect(card).toBeVisible();
  await pencil(page).click();
  const mark = page.locator('[data-live-editor] .cm-md-block-table mark.comment-highlight-draft');
  await expect(mark).toHaveText('Active refresh token sessions');
  await expect
    .poll(async () => {
      const [m, c] = [await mark.boundingBox(), await card.boundingBox()];
      return m && c ? Math.abs(m.y - c.y) : Infinity;
    })
    .toBeLessThan(24);
});

/**
 * Selects `text` in the editor with a mouse drag, as a reader does. A range
 * set on the editor's page by script (selectText) is not the editor's own:
 * an update the editor runs before it has read that range writes its caret
 * back over it, and the pill on the selection goes (#362). A drag goes
 * through the editor's mouse handling, so the editor and the page agree.
 * With `through`, the drag ends on that text; both have to be on screen.
 */
async function dragSelectInEditor(page: Page, text: string, through = text) {
  const from = await textEndsInEditor(page, text);
  const to = through === text ? from : await textEndsInEditor(page, through);
  await page.mouse.move(from.from.x, from.from.y);
  await page.mouse.down();
  await page.mouse.move(to.to.x, to.to.y, { steps: 5 });
  await page.mouse.up();
}

/** Points just inside the first and last characters of `text` in the editor. */
function textEndsInEditor(page: Page, text: string) {
  return page.evaluate((target) => {
    const root = document.querySelector('[data-live-editor] .cm-content')!;
    const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      const at = n.textContent?.indexOf(target) ?? -1;
      if (at < 0) continue;
      n.parentElement!.scrollIntoView({ block: 'nearest', behavior: 'instant' });
      const charRect = (i: number) => {
        const range = document.createRange();
        range.setStart(n, i);
        range.setEnd(n, i + 1);
        return range.getBoundingClientRect();
      };
      const first = charRect(at);
      const last = charRect(at + target.length - 1);
      return {
        from: { x: first.left + 1, y: first.top + first.height / 2 },
        to: { x: last.right - 1, y: last.top + last.height / 2 },
      };
    }
    throw new Error(`"${target}" is not in the editor`);
  }, text);
}

test('a comment added in edit mode lands on disk with an aligned card', async ({ page }) => {
  await openFixture(page);
  await pencil(page).click();
  // Entering Edit mode focuses the editor with the caret at the top; a
  // selection made before that lands would be replaced by it.
  await expect(editor(page)).toBeFocused();
  await dragSelectInEditor(page, 'verification email');
  await page.locator('[data-comment-form]').getByRole('button', { name: 'Comment' }).click();
  await page.getByPlaceholder('Add your comment...').fill('From the editor');
  await page.locator('[data-comment-form]').getByRole('button', { name: 'Comment' }).click();
  await expect(page.getByPlaceholder('Add your comment...')).not.toBeVisible();
  await expect.poll(() => readFileSync(FIXTURE, 'utf-8')).toContain('"text":"From the editor"');
  const mark = page.locator('[data-live-editor] mark[data-comment-ids]', {
    hasText: 'verification email',
  });
  await expect(mark).toBeVisible();
  const card = page.locator('.group.rounded-lg', { hasText: 'From the editor' });
  await expect(card).toBeVisible();
  // The rail re-aligns the card to the mark's anchorTop asynchronously (an
  // onHighlightsPainted -> requestAnimationFrame chain in LiveEditor/App), so
  // poll for the gap to settle rather than reading both boxes on the first
  // frame they're merely attached.
  await expect
    .poll(async () => {
      const markBox = (await mark.boundingBox())!;
      const cardBox = (await card.boundingBox())!;
      return Math.abs(markBox.y - cardBox.y);
    })
    .toBeLessThan(24);
});

test('Backspace next to a marker leaves the marker intact', async ({ page }) => {
  await openFixture(page);
  await pencil(page).click();
  await page.locator('button[title="Document outline"]').click();
  await page.locator('[data-toc-panel] button[title="US-003: Magic Link Authentication"]').click();
  const line = editor(page).locator('.cm-line', { hasText: 'Each link can only be used once' });
  await line.click();
  // Home is the start of the item's text; Left from there is the spot right
  // after the marker, on the line above.
  await page.keyboard.press('Home');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Backspace');
  // The change filter refuses the Backspaces (they only nibble the marker's
  // edge). A keystroke that does land forces a save, so the file on disk
  // can be checked after it rather than before anything happened.
  await line.click();
  await page.keyboard.press('End');
  await page.keyboard.type(' (kept)');
  await expect.poll(() => readFileSync(FIXTURE, 'utf-8')).toContain('used once (kept)');
  expect((readFileSync(FIXTURE, 'utf-8').match(/@comment\{/g) ?? []).length).toBe(2);
});

test('search count matches the reading view', async ({ page }) => {
  await openFixture(page);
  await page.keyboard.press('Meta+f');
  await page.getByPlaceholder(/find/i).fill('token');
  const readingCount = await page.getByTestId('search-match-count').textContent();
  await page.keyboard.press('Escape');

  await pencil(page).click();
  await page.keyboard.press('Meta+f');
  await page.getByPlaceholder(/find/i).fill('token');
  await expect(page.getByTestId('search-match-count')).toHaveText(readingCount!);
});

test('outline follows the cursor in edit mode', async ({ page }) => {
  await openFixture(page);
  await pencil(page).click();
  await page.locator('button[title="Document outline"]').click();
  await page.locator('[data-toc-panel] button[title="Open Questions"]').click();
  await expect(page.locator('[data-toc-panel] button[title="Open Questions"]')).toHaveClass(
    /bg-primary-bg/,
  );
});

// CodeMirror only builds DOM for lines near its current viewport, so a block
// deep in a long document has no `.cm-line`/widget node to find until the
// editor has scrolled there. The outline's scrollToHeading uses CodeMirror's
// own EditorView.scrollIntoView effect (not pixel math), so jumping to the
// nearest heading is a reliable way to bring a target into the render window.
async function jumpToHeading(page: Page, heading: string) {
  await page.locator('button[title="Document outline"]').click();
  await page.locator(`[data-toc-panel] button[title="${heading}"]`).click();
}

test('tables and diagrams render as widgets, and a click edits the table cell in place', async ({
  page,
}) => {
  await openFixture(page);
  await pencil(page).click();

  await jumpToHeading(page, 'Database Schema');
  const table = page.locator('[data-live-editor] .cm-md-block-table').first();
  await expect(table.locator('table')).toBeVisible();
  await table.locator('td', { hasText: 'Linked OAuth provider accounts' }).click();
  // The table stays a grid: only the clicked cell opens, holding its markdown.
  const open = table.locator('[data-cell-editing]');
  await expect(open).toHaveText('Linked OAuth provider accounts');
  await expect(open).toBeFocused();
  await expect(page.locator('[data-live-editor] .cm-md-source')).toHaveCount(0);

  await jumpToHeading(page, 'Authentication Flow');
  const mermaid = page.locator('[data-live-editor] .cm-md-block-mermaid');
  // .first(): the block also carries the fullscreen-expand button's own
  // (tiny) icon svg, appended after the diagram's svg in the DOM.
  await expect(mermaid.locator('svg').first()).toBeVisible();
});

/** The text of the line holding the editor's caret. */
function caretLineText(page: Page) {
  return page.evaluate(() => {
    const n = getSelection()?.focusNode;
    const el = n instanceof Element ? n : n?.parentElement;
    return el?.closest('.cm-line')?.textContent ?? null;
  });
}

test('a click leaves a diagram drawn; Edit diagram, a double-click or arrowing in opens its source', async ({
  page,
}) => {
  await openFixture(page);
  await pencil(page).click();
  await jumpToHeading(page, 'Authentication Flow');
  const diagram = page.locator('[data-live-editor] .cm-md-block-mermaid');
  await expect(diagram.locator('.mermaid-svg svg')).toBeVisible();
  await settled(diagram);

  await diagram.click({ position: { x: 30, y: 30 } });
  await expect(diagram).toHaveCount(1);
  await expect(page.getByText('sequenceDiagram')).toHaveCount(0);

  // A real button: reachable from the keyboard, opened with Enter. The
  // caret waits on the first source line.
  await diagram.getByRole('button', { name: 'Edit diagram' }).focus();
  await page.keyboard.press('Enter');
  await expect(diagram).toHaveCount(0);
  await expect.poll(() => caretLineText(page)).toBe('sequenceDiagram');

  // Leaving the source draws the diagram again; arrowing back in opens it.
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowUp');
  await expect(diagram).toHaveCount(1);
  await page.keyboard.press('ArrowDown');
  await expect(diagram).toHaveCount(0);
  await expect.poll(() => caretLineText(page)).toBe('sequenceDiagram');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowUp');
  await expect(diagram).toHaveCount(1);
  // From below, one press (the space between blocks is not a stop) lands at
  // the end of the last source line.
  await editor(page).getByText('User submits credentials (email/password').click();
  await page.keyboard.press('ArrowUp');
  await expect(diagram).toHaveCount(0);
  await expect.poll(() => caretLineText(page)).toBe('    S-->>C: New JWT + rotated refresh token');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await expect(diagram).toHaveCount(1);

  await diagram.dblclick({ position: { x: 30, y: 30 } });
  await expect(diagram).toHaveCount(0);
  await expect.poll(() => caretLineText(page)).toBe('sequenceDiagram');
});

/** How far below `label` the card's text sits, once the cards have stopped
 *  moving into place. */
async function settledGap(note: Locator, label: Locator): Promise<number> {
  let last = NaN;
  let gap = NaN;
  await expect
    .poll(async () => {
      gap = (await note.boundingBox())!.y - (await label.boundingBox())!.y;
      const still = gap === last;
      last = gap;
      return still;
    })
    .toBe(true);
  return gap;
}

test('a comment on a diagram label shows on the label in edit mode, as it does in read mode', async ({
  page,
  browserName,
}) => {
  const marker =
    '<!-- @comment{"id":"diagram-note","text":"Which store does this read?","author":"Dennis","timestamp":"2026-04-04T10:05:00.000Z","anchor":"Validate credentials"} -->\n';
  writeFileSync(
    FIXTURE,
    EDIT_MODE_DOC_BASELINE.replace('```mermaid\n', `${marker}\`\`\`mermaid\n`),
  );
  await openFixture(page);
  const note = page.getByText('Which store does this read?', { exact: true });
  const readLabel = page.locator('.mermaid-block svg text', { hasText: 'Validate credentials' });
  await expect(readLabel).toHaveClass(/mermaid-comment-highlight/);
  await readLabel.scrollIntoViewIfNeeded();
  const readGap = await settledGap(note, readLabel);

  await pencil(page).click();
  const label = page.locator('[data-live-editor] .cm-md-block-mermaid svg text', {
    hasText: 'Validate credentials',
  });
  await expect(label).toHaveClass(/mermaid-comment-highlight/);
  await expect(
    page.locator('[data-live-editor] .cm-md-block-mermaid rect.mermaid-svg-text-highlight-bg'),
  ).toHaveCount(2);
  // The card sits by the label, where the reading view put it.
  expect(await settledGap(note, label)).toBeCloseTo(readGap, 0);

  // A click on the label opens its comment and leaves the diagram drawn.
  // Not in Playwright's WebKit: its hit test inside a sequence diagram
  // returns the top-left actor box wherever the pointer is, in read mode as
  // well. Real Safari hits the label and opens the comment in both modes.
  if (browserName === 'webkit') return;
  await label.click();
  await expect(label).toHaveClass(/mermaid-comment-highlight-active/);
  await expect(page.locator('[data-live-editor] .cm-md-block-mermaid')).toHaveCount(1);
});

test('a resolved comment shows as the same faint trace in edit mode', async ({ page }) => {
  writeFileSync(
    FIXTURE,
    EDIT_MODE_DOC_BASELINE.replace(
      '"anchor":"Each link can only be used once"',
      '"anchor":"Each link can only be used once","status":"resolved"',
    ),
  );
  await openFixture(page);
  await pencil(page).click();
  await jumpToHeading(page, 'US-003: Magic Link Authentication');
  const trace = page.locator('[data-live-editor] mark[data-comment-ids="demo-comment-2"]');
  await expect(trace).toHaveClass('comment-highlight-resolved');
  await expect(trace).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  // A click opens the resolved thread, as it does in read mode.
  await trace.click();
  await expect(page.getByRole('button', { name: 'Reopen' })).toBeVisible();
});

test('a highlight that wraps stops at the last word of each line, as in read mode', async ({
  page,
}) => {
  const words =
    'Guests can check out without an account, but the order page asks them to save their address for next time, and the confirmation email repeats that offer with a single link that signs them in and keeps the cart they had open.';
  writeFileSync(
    FIXTURE,
    `# Product Specification\n\nIntro. <!-- @comment{"id":"wrap","anchor":${JSON.stringify(words)},"text":"check","author":"Tester","timestamp":"2026-01-01T00:00:00Z","status":"open"} -->${words} The end.\n`,
  );
  await openFixture(page);
  // The right edge of the painted highlight on each line it covers, from the
  // left of the text column, so the two views compare as numbers.
  const paintedEnds = (scope: string) =>
    page.evaluate((scope) => {
      const marks = [...document.querySelectorAll(`${scope} mark[data-comment-ids="wrap"]`)];
      const column = marks[0].closest('p, .cm-line')!.getBoundingClientRect().left;
      const ends = new Map<number, number>();
      for (const m of marks) {
        // Inside a wrap gap the mark draws nothing (anchorWrapGaps.ts).
        if (m.closest('.cm-anchor-wrap-gap')) continue;
        for (const r of m.getClientRects()) {
          const top = Math.round(r.top);
          ends.set(top, Math.max(ends.get(top) ?? 0, Math.round(r.right - column)));
        }
      }
      return [...ends.entries()].sort((a, b) => a[0] - b[0]).map(([, end]) => end);
    }, scope);
  const reading = await paintedEnds('.prose');
  expect(reading.length).toBeGreaterThan(2);
  await pencil(page).click();
  await expect(page.locator('[data-live-editor] .cm-anchor-wrap-gap')).toHaveCount(
    reading.length - 1,
  );
  const editing = await paintedEnds('[data-live-editor]');
  expect(editing.length).toBe(reading.length);
  editing.forEach((end, i) => expect(Math.abs(end - reading[i])).toBeLessThanOrEqual(1));
  // Split at the wraps, the highlight still lights on every line under the
  // pointer, as the reading view's one mark does.
  const pieces = page.locator('[data-live-editor] mark[data-comment-ids="wrap"]');
  const rest = await pieces.last().evaluate((m) => getComputedStyle(m).backgroundColor);
  await pieces.first().hover();
  await expect(pieces.last()).not.toHaveCSS('background-color', rest);
  await expect(page.locator('[data-live-editor] .cm-anchor-wrap-gap mark').first()).toHaveCSS(
    'background-color',
    'rgba(0, 0, 0, 0)',
  );
});

test('edit mode is per tab', async ({ page }) => {
  await openFixture(page);
  await pencil(page).click();
  await expect(editor(page)).toBeVisible();

  // Open a second file as a new tab through the app's own file opener rather
  // than page.goto: a hard navigation reboots the SPA and restores tabs from
  // the session-persistence localStorage write, which is debounced 500ms
  // (useSessionPersistence.ts) and may not have landed yet, dropping the
  // first tab from the restored session.
  await page.locator('button[title="Open file"]').click();
  await page.getByPlaceholder('File path or name...').fill(SECOND);
  await page.getByPlaceholder('File path or name...').press('Enter');
  await expect(page.getByRole('heading', { name: 'Test Document' })).toBeVisible({
    timeout: 10_000,
  });
  await expect(editor(page)).not.toBeVisible();

  await page.locator('[data-doc-strip] button', { hasText: 'edit-mode-doc.md' }).first().click();
  await expect(editor(page)).toBeVisible();
});

test('coming back to a tab left in edit mode does not send keys into the file', async ({
  page,
}) => {
  await openFixture(page);
  await pencil(page).click();
  // Turning edit mode on hands the editor the keyboard.
  await expect(editor(page)).toBeFocused();

  await page.locator('button[title="Open file"]').click();
  await page.getByPlaceholder('File path or name...').fill(SECOND);
  await page.getByPlaceholder('File path or name...').press('Enter');
  await expect(page.getByRole('heading', { name: 'Test Document' })).toBeVisible({
    timeout: 10_000,
  });
  // The tab left behind keeps its pencil.
  await expect(
    page.locator('[data-doc-strip] [title*="edit-mode-doc.md"] [data-tab-editing]').first(),
  ).toBeVisible();

  await page.locator('[data-doc-strip] button', { hasText: 'edit-mode-doc.md' }).first().click();
  await expect(editor(page)).toBeVisible();
  await expect(editor(page)).not.toBeFocused();
  await page.keyboard.type('zq');
  // Longer than the editor's save debounce, so a stray save would have landed.
  await page.waitForTimeout(1_500);
  expect(readFileSync(FIXTURE, 'utf-8')).toBe(EDIT_MODE_DOC_BASELINE);

  // One click into the text and typing works as before.
  const line = editor(page).locator('.cm-line', { hasText: 'Overview' }).first();
  await line.click();
  await page.keyboard.press('End');
  await page.keyboard.type(' (edited)');
  await expect
    .poll(() => readFileSync(FIXTURE, 'utf-8'))
    .toBe(EDIT_MODE_DOC_BASELINE.replace('## Overview', '## Overview (edited)'));
});

test('the selection pill formats the selection while editing', async ({ page }) => {
  await openFixture(page);
  await pencil(page).click();
  const line = editor(page).locator('.cm-line', { hasText: 'Overview' }).first();
  // A mouse selection on the heading's word brings up the pill with the
  // formatting cluster; Bold wraps the word and the file records it.
  await line.dblclick({ position: { x: 30, y: 10 } });
  // The toolbar's edit cluster carries a Bold too; this is the pill's.
  const bold = page.locator('[data-comment-form]').getByRole('button', { name: 'Bold' });
  await expect(bold).toBeVisible();
  await bold.click();
  await expect.poll(() => readFileSync(FIXTURE, 'utf-8')).toContain('## **Overview**');
  await expect(bold).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('block-picker').click();
  await page.getByRole('menuitemradio', { name: /Heading 3/ }).click();
  await expect.poll(() => readFileSync(FIXTURE, 'utf-8')).toContain('### **Overview**');
});

test('the line handle opens the block picker for the caret line', async ({ page }) => {
  await openFixture(page);
  await pencil(page).click();
  const line = editor(page).locator('.cm-line', { hasText: 'Overview' }).first();
  // Pointing at a line shows its handle; the caret is elsewhere.
  await line.hover();
  const handle = page.locator('[data-live-editor] [data-line-handle]');
  await expect(handle).toBeVisible();
  await handle.click();
  await page.getByRole('menuitemradio', { name: /Heading 3/ }).click();
  await expect.poll(() => readFileSync(FIXTURE, 'utf-8')).toContain('### Overview');
  await expect(editor(page)).toBeFocused();
  await expect(pencil(page)).toHaveText('Done');
});

/** The fixture's first table as it stands on disk, one string per line. */
function schemaTableLines(): string[] {
  const lines = readFileSync(FIXTURE, 'utf-8').split('\n');
  const at = lines.findIndex((l) => l.startsWith('| Table'));
  const out: string[] = [];
  for (let i = at; i < lines.length && lines[i].startsWith('|'); i++) out.push(lines[i]);
  return out;
}

async function openSchemaCell(page: Page, text: string) {
  await jumpToHeading(page, 'Database Schema');
  const table = page.locator('[data-live-editor] .cm-md-block-table').first();
  await table.locator('td, th', { hasText: text }).first().click();
  await expect(table.locator('[data-cell-editing]')).toBeFocused();
  return table;
}

test('a table edits as a grid: Tab walks cells, typing saves, and the menu adds rows', async ({
  page,
}) => {
  await openFixture(page);
  await pencil(page).click();
  const table = await openSchemaCell(page, 'users');
  const open = table.locator('[data-cell-editing]');
  await expect(open).toHaveText('`users`');
  await page.keyboard.press('Tab');
  await expect(open).toHaveText('Core user records with email and hashed password');
  await page.keyboard.press('End');
  await page.keyboard.type(' | salted');
  // A typed pipe is escaped, so it stays inside its cell.
  await expect
    .poll(() => readFileSync(FIXTURE, 'utf-8'))
    .toContain('Core user records with email and hashed password \\| salted');

  await table.locator('[data-table-handle]').click();
  await page.getByRole('menuitem', { name: 'Row below' }).click();
  await expect(table.locator('tr')).toHaveCount(7);
  await expect(open).toBeFocused();
  await expect(open).toHaveAttribute('data-row', '2');
  await page.keyboard.type('audit_log');
  await page.keyboard.press('Escape');
  await expect(editor(page)).toBeFocused();
  // Leaving the table aligns its source: every row the same width.
  await expect
    .poll(() => {
      const lines = schemaTableLines();
      return lines.length === 8 && new Set(lines.map((l) => l.length)).size === 1;
    })
    .toBe(true);
  expect(schemaTableLines()[3]).toContain('audit_log');
});

test('Enter in the last row adds a row, and Enter on it while empty takes it away again', async ({
  page,
}) => {
  await openFixture(page);
  await pencil(page).click();
  const table = await openSchemaCell(page, 'Pending magic link tokens');
  await page.keyboard.press('Enter');
  await expect(table.locator('tr')).toHaveCount(7);
  await expect(table.locator('[data-cell-editing]')).toHaveAttribute('data-row', '6');
  await page.keyboard.press('Enter');
  await expect(table.locator('tr')).toHaveCount(6);
  await expect(editor(page)).toBeFocused();
  await expect.poll(() => schemaTableLines().length).toBe(7);
});

test('an empty row added with Enter is dropped when the table is left', async ({ page }) => {
  await openFixture(page);
  await pencil(page).click();
  const table = await openSchemaCell(page, 'Pending magic link tokens');
  await page.keyboard.press('Enter');
  await expect(table.locator('tr')).toHaveCount(7);
  await editor(page).locator('.cm-line', { hasText: 'The authentication system' }).click();
  await expect(table.locator('tr')).toHaveCount(6);
  await expect.poll(() => schemaTableLines().length).toBe(7);
});

test('a row added with Tab and never typed in is not saved by a switch to Read', async ({
  page,
}) => {
  await openFixture(page);
  await pencil(page).click();
  const before = schemaTableLines();
  await openSchemaCell(page, 'Pending magic link tokens');
  await page.keyboard.press('Tab');
  await expect.poll(() => schemaTableLines().length).toBe(before.length + 1);
  await page.keyboard.press('ControlOrMeta+Shift+E');
  await expect(editor(page)).toHaveCount(0);
  await expect.poll(() => schemaTableLines().length).toBe(before.length);
});

test('two rows added with Tab and left empty both go when the table is left', async ({ page }) => {
  await openFixture(page);
  await pencil(page).click();
  const before = schemaTableLines();
  await openSchemaCell(page, 'Pending magic link tokens');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect.poll(() => schemaTableLines().length).toBe(before.length + 2);
  await page.keyboard.press('Escape');
  await expect.poll(() => schemaTableLines().length).toBe(before.length);
});

test('arrowing down onto a table opens its first cell instead of skipping it', async ({ page }) => {
  await openFixture(page);
  await pencil(page).click();
  await jumpToHeading(page, 'Database Schema');
  await editor(page).locator('.cm-line', { hasText: 'The authentication system' }).click();
  await page.keyboard.press('End');
  // One press: the space between the paragraph and the table is not a stop.
  await page.keyboard.press('ArrowDown');
  const table = page.locator('[data-live-editor] .cm-md-block-table').first();
  await expect(table.locator('[data-cell-editing]')).toHaveText('Table');
  await expect(page.locator('[data-live-editor] .cm-md-source')).toHaveCount(0);
});

test('aligning a column writes the delimiter row and shows in both views', async ({ page }) => {
  await openFixture(page);
  await pencil(page).click();
  const table = await openSchemaCell(page, 'Linked OAuth provider accounts');
  await table.locator('td', { hasText: 'Linked OAuth' }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Align right' }).click();
  // The grid stays open on the cell rather than falling back to source.
  await expect(table.locator('[data-cell-editing]')).toBeFocused();
  await expect(page.locator('[data-live-editor] .cm-md-source')).toHaveCount(0);
  await expect.poll(() => schemaTableLines()[1]).toMatch(/\| -+: \|$/);
  const align = (loc: ReturnType<Page['locator']>) =>
    loc.evaluate((el) => getComputedStyle(el).textAlign);
  expect(await align(table.locator('td', { hasText: 'Pending magic link' }))).toBe('right');
  await page.keyboard.press('Escape');
  await pencil(page).click();
  await expect(editor(page)).not.toBeVisible();
  const read = page.locator('[data-prose-column] td', { hasText: 'Pending magic link' }).first();
  expect(await align(read)).toBe('right');
});

test('Edit as markdown shows the table source until the caret leaves the table', async ({
  page,
}) => {
  await openFixture(page);
  await pencil(page).click();
  const table = await openSchemaCell(page, 'Linked OAuth provider accounts');
  await table.locator('td', { hasText: 'Linked OAuth' }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Edit as markdown' }).click();
  const source = page.locator('[data-live-editor] .cm-line', { hasText: '| `oauth_accounts` |' });
  await expect(source).toBeVisible();
  await expect(editor(page)).toBeFocused();
  // The caret stays in the cell the menu was opened on.
  await page.keyboard.type(' (linked)');
  await expect
    .poll(() => schemaTableLines().find((l) => l.includes('oauth_accounts')) ?? '')
    .toContain('Linked OAuth provider accounts (linked)');
  // Moving the caret within the table keeps the source; leaving it draws the grid.
  await page.keyboard.press('ArrowUp');
  await expect(source).toBeVisible();
  for (let i = 0; i < 8; i++) await page.keyboard.press('ArrowDown');
  await expect(source).toHaveCount(0);
  await expect(page.locator('[data-live-editor] .cm-md-block-table').first()).toBeVisible();
});

/** Drag across `words` inside `cell` with the mouse, start to end. */
async function dragAcross(page: Page, cell: ReturnType<Page['locator']>, words: string) {
  const box = await cell.evaluate((el, words) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
      const i = n.data.indexOf(words);
      if (i < 0) continue;
      const r = document.createRange();
      r.setStart(n, i);
      r.setEnd(n, i + words.length);
      const b = r.getBoundingClientRect();
      return { x: b.left, y: b.top + b.height / 2, w: b.width };
    }
    return null;
  }, words);
  expect(box).not.toBeNull();
  await page.mouse.move(box!.x + 1, box!.y);
  await page.mouse.down();
  await page.mouse.move(box!.x + box!.w / 2, box!.y, { steps: 4 });
  await page.mouse.move(box!.x + box!.w - 1, box!.y, { steps: 4 });
  await page.mouse.up();
}

/** Waits until `el` holds still: the outline's jump scrolls smoothly, and
 *  a drag measured mid-scroll lands on whatever has moved under it. */
async function settled(el: ReturnType<Page['locator']>) {
  let last = NaN;
  await expect
    .poll(async () => {
      const y = (await el.boundingBox())?.y ?? NaN;
      const still = y === last;
      last = y;
      return still;
    })
    .toBe(true);
}

async function commentOnTableWords(page: Page, words: string, text: string) {
  await jumpToHeading(page, 'Database Schema');
  const table = page.locator('[data-live-editor] .cm-md-block-table').first();
  await settled(table);
  await dragAcross(page, table.locator('td', { hasText: words }), words);
  // A drag selects for a comment; it does not open the cell.
  await expect(table.locator('[data-cell-editing]')).toHaveCount(0);
  await page.getByTestId('pending-selection-commit').click();
  await page.getByPlaceholder('Add your comment...').fill(text);
  await page.locator('[data-comment-form]').getByRole('button', { name: 'Comment' }).click();
  await expect(page.getByPlaceholder('Add your comment...')).not.toBeVisible();
  return table;
}

test('a drag across a table cell comments on it, with the highlight beside its card', async ({
  page,
}) => {
  await openFixture(page);
  await pencil(page).click();
  const table = await commentOnTableWords(page, 'hashed password', 'Which algorithm?');
  await expect
    .poll(() => schemaTableLines().find((l) => l.includes('Which algorithm?')) ?? '')
    .toMatch(/^\| `users` .*-->hashed password \|$/);
  // The table stays a grid, with the comment drawn in its cell.
  await expect(page.locator('[data-live-editor] .cm-md-source')).toHaveCount(0);
  const mark = table.locator('mark[data-comment-ids]', { hasText: 'hashed password' });
  await expect(mark).toBeVisible();
  const card = page.locator('.group.rounded-lg', { hasText: 'Which algorithm?' });
  await expect
    .poll(async () => Math.abs((await mark.boundingBox())!.y - (await card.boundingBox())!.y))
    .toBeLessThan(24);
});

/** A small table with a line of text on each side, open in edit mode. */
async function openTableNotes(page: Page) {
  writeFileSync(
    FIXTURE,
    '# Notes\n\nBefore words.\n\n| Col | Two |\n| --- | --- |\n| 1. A **bold** cell | b1  |\n\nAfter words.\n',
  );
  await page.goto(`/?file=${FIXTURE}`);
  await expect(page.locator('.prose table')).toBeVisible();
  await pencil(page).click();
  await expect(page.locator('[data-live-editor] .cm-md-block-table')).toBeVisible();
}

async function dragTo(page: Page, end: { x: number; y: number }) {
  await page.mouse.move(end.x, end.y - 4, { steps: 5 });
  await page.mouse.move(end.x, end.y, { steps: 3 });
}

for (const [from, to, anchor, read] of [
  ['bold', 'After', 'bold** cell | b1  |\n\nAfter', 'bold cell b1 After'],
  ['cell', 'Before', 'Before words.\n\n| Col | Two |\n', 'Before words. Col Two 1. A bold cell'],
] as const) {
  test(`a drag from a table cell to the text, "${to}", comments on all of it (#536)`, async ({
    page,
  }) => {
    await openTableNotes(page);
    const a = await textEndsInEditor(page, from);
    const b = await textEndsInEditor(page, to);
    const start = to === 'After' ? a.from : a.to;
    // Mouse positions are whole pixels, and the last letter is a thin one.
    await page.mouse.move(Math.ceil(start.x), start.y);
    await page.mouse.down();
    await dragTo(page, to === 'After' ? b.to : b.from);
    await page.mouse.up();
    await page.getByTestId('pending-selection-commit').click();
    await page.getByPlaceholder('Add your comment...').fill('Both?');
    await page.locator('[data-comment-form]').getByRole('button', { name: 'Comment' }).click();
    const words = () => parseComments(readFileSync(FIXTURE, 'utf-8')).comments[0]?.anchor ?? '';
    await expect.poll(words).toContain(anchor);
    // Back in the reading view the highlight covers the cells' words too.
    await page.reload();
    await expect(page.locator('.prose mark').first()).toBeVisible();
    const marks = (await page.locator('.prose mark').allTextContents()).join('');
    expect(marks.replace(/\s/g, '')).toBe(read.replace(/\s/g, ''));
  });
}

test('a drag out of a table cell and back into it still selects its words (#536)', async ({
  page,
}) => {
  await openTableNotes(page);
  const start = (await textEndsInEditor(page, 'bold')).from;
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await dragTo(page, (await textEndsInEditor(page, 'After')).to);
  // The table is its source by now, so the words have moved.
  await expect(page.locator('[data-live-editor] .cm-md-block-table')).toHaveCount(0);
  await dragTo(page, (await textEndsInEditor(page, 'cell')).to);
  await page.mouse.up();
  await expect(page.locator('[data-cell-editing]')).toHaveCount(0);
  expect(await page.evaluate(() => getSelection()!.toString())).toBe('bold** cell');
  await expect(page.getByTestId('pending-selection-commit')).toBeVisible();
});

test('a cell holding a comment edits in place and the comment stays on its words', async ({
  page,
}) => {
  await openFixture(page);
  await pencil(page).click();
  const table = await commentOnTableWords(page, 'hashed password', 'Which algorithm?');
  await table.locator('mark[data-comment-ids]', { hasText: 'hashed password' }).click();
  const open = table.locator('[data-cell-editing]');
  await expect(open).toBeFocused();
  // The field shows the cell's text, not the marker, with the highlight.
  await expect(open).toHaveText('Core user records with email and hashed password');
  await expect(open.locator('mark[data-comment-ids]')).toHaveText('hashed password');
  // Typed inside the anchored words, so the comment's marker is rewritten
  // with its new anchor and context (which reads the row's pipes).
  await page.keyboard.press('End');
  for (let i = 0; i < 'password'.length; i++) await page.keyboard.press('ArrowLeft');
  await page.keyboard.type('salted ');
  await expect(open.locator('mark[data-comment-ids]')).toHaveText('hashed salted password');
  await page.keyboard.press('Escape');
  await expect
    .poll(() => schemaTableLines().find((l) => l.includes('Which algorithm?')) ?? '')
    .toMatch(/"anchor":"hashed salted password".*-->hashed salted password +\|$/);
  // The table keeps its shape: the marker holds no bare pipe.
  expect(schemaTableLines().every((l) => (l.match(/(?<!\\)\|/g) ?? []).length === 3)).toBe(true);
  await pencil(page).click();
  await expect(
    page.locator('[data-prose-column] table mark[data-comment-ids]', {
      hasText: 'hashed salted password',
    }),
  ).toBeVisible();
});

test('a selection across numbered items comments without their numbers', async ({ page }) => {
  await openFixture(page);
  await pencil(page).click();
  await jumpToHeading(page, 'Identity Linking Rules');
  const first = editor(page).locator('.cm-line', { hasText: 'User submits credentials' });
  const third = editor(page).locator('.cm-line', { hasText: 'On success, server issues' });
  await first.scrollIntoViewIfNeeded();
  const a = (await first.boundingBox())!;
  const b = (await third.boundingBox())!;
  await page.mouse.move(a.x + a.width * 0.6, a.y + 12);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width * 0.5, b.y + 12, { steps: 8 });
  await page.mouse.up();
  // The numbers are source text drawn where the reading view puts its
  // counters; read into the anchor they matched neither view.
  await page.getByTestId('pending-selection-commit').click();
  // The selection stays drawn while the comment box has the keyboard.
  await expect(page.getByPlaceholder('Add your comment...')).toBeFocused();
  await expect.poll(() => editorSelectionText(page)).toContain('Server validates');
  await page.getByPlaceholder('Add your comment...').fill('Across the steps');
  await page.locator('[data-comment-form]').getByRole('button', { name: 'Comment' }).click();
  await expect
    .poll(() => readFileSync(FIXTURE, 'utf-8'))
    .toMatch(/"anchor":"[^"]*request\)\\nServer validates[^"]*\\nOn success[^"]*"/);
  await expect(
    editor(page).locator('mark[data-comment-ids]', { hasText: 'Server validates' }),
  ).toBeVisible();
});

// Blank lines between the items make a list loose, and the editor spaces a
// loose item with a strut holding a zero-width space.
const LOOSE_LIST = resolve(__dirname, 'fixtures/loose-list-selection-tmp.md');

test.describe('a selection across the items of a loose list', () => {
  test.afterEach(() => rmSync(LOOSE_LIST, { force: true }));

  for (const [kind, first, second] of [
    ['numbered', '1.', '3.'],
    ['bulleted', '-', '-'],
  ]) {
    test(`takes a comment when the list is ${kind}`, async ({ page }) => {
      writeFileSync(
        LOOSE_LIST,
        `Before the list\n\n${first} Alpha question\n\n${second} Bravo question\n\nAfter the list\n`,
      );
      await page.goto(`/?file=${LOOSE_LIST}`);
      await expect(page.getByText('Alpha question')).toBeVisible({ timeout: 10_000 });
      await pencil(page).click();
      // A selection made before the entry caret lands would be replaced by it.
      await expect(editor(page)).toBeFocused();
      await dragSelectInEditor(page, 'Before the list', 'Bravo question');
      await expect(page.getByTestId('pending-selection-commit')).toBeVisible();
      await page.getByTestId('pending-selection-commit').click();
      await expect(page.getByPlaceholder('Add your comment...')).toBeFocused();
      // The selection stays drawn while the comment box has the keyboard.
      await expect.poll(() => editorSelectionText(page)).toContain('Bravo question');
      await page.getByPlaceholder('Add your comment...').fill('Across the items');
      await page.locator('[data-comment-form]').getByRole('button', { name: 'Comment' }).click();
      await expect
        .poll(() => readFileSync(LOOSE_LIST, 'utf-8'))
        .toMatch(/"anchor":"Before the list\\n\\nAlpha question\\n\\nBravo question"/);
      const painted = (text: string) => page.locator('mark[data-comment-ids]', { hasText: text });
      await expect(painted('Bravo question')).toBeVisible();
      await toReading(page);
      await expect(painted('Bravo question')).toBeVisible();
    });
  }
});

test('the comment button waits for the mouse to be let go, and takes the whole selection', async ({
  page,
}) => {
  await openFixture(page);
  await pencil(page).click();
  await expect(editor(page)).toBeFocused();
  const { from, to } = await textEndsInEditor(page, 'This document outlines the authentication');
  const button = page.getByTestId('pending-selection-commit');
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move((from.x + to.x) / 2, to.y, { steps: 3 });
  // Longer than the pause the button waits for once a selection settles.
  await page.waitForTimeout(500);
  await expect(button).toHaveCount(0);
  await page.mouse.move(to.x, to.y, { steps: 3 });
  await page.mouse.up();
  await button.click();
  await expect(page.locator('[data-comment-form]')).toContainText(
    '“This document outlines the authentication”',
  );
});

// The page joins the lines of a paragraph with a space unless Keep line breaks
// is on, and the comment box's copy of the selection has what the page shows.
const WRAPPED = resolve(__dirname, 'fixtures/wrapped-selection-tmp.md');

test.describe('a selection across a line break inside one block', () => {
  test.afterEach(() => rmSync(WRAPPED, { force: true }));

  for (const keepLineBreaks of [false, true]) {
    for (const [kind, first, second] of [
      ['a paragraph', 'Alpha words', 'Bravo words'],
      ['a list item', 'Charlie words', 'Delta words'],
      ['a quote', 'Echo words', 'Foxtrot words'],
    ]) {
      test(`stays drawn under the comment box in ${kind} (keep line breaks ${keepLineBreaks ? 'on' : 'off'})`, async ({
        page,
      }) => {
        await resetTestAppState(page, { enableEditMode: true, keepLineBreaks });
        writeFileSync(
          WRAPPED,
          'Top line\n\nAlpha words\nBravo words\n\n- Charlie words\n  Delta words\n\n> Echo words\n> Foxtrot words\n',
        );
        await page.goto(`/?file=${WRAPPED}`);
        await expect(page.getByText('Alpha words')).toBeVisible({ timeout: 10_000 });
        await pencil(page).click();
        await expect(editor(page)).toBeFocused();
        await dragSelectInEditor(page, first, second);
        await page.getByTestId('pending-selection-commit').click();
        await expect(page.getByPlaceholder('Add your comment...')).toBeFocused();
        for (const words of [first, second])
          await expect.poll(() => editorSelectionText(page)).toContain(words);
      });
    }
  }
});

test('typing over a cell holding a comment keeps the comment', async ({ page }) => {
  await openFixture(page);
  await pencil(page).click();
  const table = await commentOnTableWords(page, 'hashed password', 'Which algorithm?');
  await table.locator('td', { hasText: 'Core user records' }).click();
  const open = table.locator('[data-cell-editing]');
  await expect(open).toBeFocused();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('Accounts');
  await page.keyboard.press('Escape');
  // The marker is put back before the text that replaced its words.
  await expect
    .poll(() => schemaTableLines().find((l) => l.includes('Which algorithm?')) ?? '')
    .toMatch(/^\| `users` +\| <!-- @comment.*-->Accounts +\|$/);
  await expect(page.locator('.group.rounded-lg', { hasText: 'Which algorithm?' })).toBeVisible();
});

test('typing over a sentence holding a comment keeps the comment', async ({ page }) => {
  await openFixture(page);
  await pencil(page).click();
  await page.locator('button[title="Document outline"]').click();
  await page.locator('[data-toc-panel] button[title="US-003: Magic Link Authentication"]').click();
  await editor(page)
    .locator('.cm-line', { hasText: 'Clicking the link authenticates the user' })
    .click();
  await page.keyboard.press('End');
  await page.keyboard.press('Shift+ArrowDown');
  await page.keyboard.press('Shift+End');
  await page.keyboard.type(' and signs them in.');
  await expect.poll(() => readFileSync(FIXTURE, 'utf-8')).toContain('and signs them in.');
  const saved = readFileSync(FIXTURE, 'utf-8');
  expect(saved).not.toContain('- Each link can only be used once');
  expect(saved.match(/"id":"demo-comment-2"/g) ?? []).toHaveLength(1);
  // Its words are gone; the marker kept its place, so the comment follows
  // it to the text that replaced them, drawn and badged for a look.
  // A highlight that wraps is split at each wrap (anchorWrapGaps.ts), so its
  // words are read across all of its pieces.
  await expect
    .poll(() =>
      editor(page)
        .locator('mark[data-comment-ids="demo-comment-2"]')
        .evaluateAll((marks) => marks.map((m) => m.textContent).join('')),
    )
    .toContain('and signs them in.');
  const card = page.locator('.group.rounded-lg', { hasText: 'requests a second magic link' });
  await expect(card).toBeVisible();
  await expect(card.getByText('Re-anchored')).toBeVisible();
});

test('Copy from the menu writes only the words, with none of the editor around them', async ({
  page,
  context,
  browserName,
}) => {
  await grantClipboard(context, browserName);
  writeFileSync(FIXTURE, '# Notes\n\n- First item\n\n- Second item\n\nAfter.\n');
  await page.goto(`/?file=${FIXTURE}`);
  await pencil(page).click();
  const line = (text: string) => editor(page).locator('.cm-line', { hasText: text });
  // Dragged, across a list whose items have a blank line between them.
  const from = (await line('First item').getByText('First item').boundingBox())!;
  const to = (await line('Second item').getByText('Second item').boundingBox())!;
  await page.mouse.move(from.x + 1, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width - 1, to.y + to.height / 2, { steps: 5 });
  await page.mouse.up();
  await line('Second item')
    .getByText('Second item')
    .click({ button: 'right', position: { x: 20, y: 8 } });
  await page.getByText('Copy', { exact: true }).click();
  const copied = () =>
    page.evaluate(async () => {
      const [item] = await navigator.clipboard.read();
      return { types: item.types, text: await (await item.getType('text/plain')).text() };
    });
  await expect.poll(async () => (await copied()).text).toMatch(/^First item\n+Second item$/);
  expect((await copied()).types).not.toContain('text/html');
});

test('a right-click on a bare word opens the app menu in both views', async ({
  page,
  context,
  browserName,
}) => {
  await grantClipboard(context, browserName);
  await openFixture(page);
  const para = page.locator('[data-doc-page] p').first();
  await para.click({ button: 'right', position: { x: 40, y: 8 } });
  await expect(page.getByText('Copy as Markdown')).toBeVisible();
  // The word stays selected under the menu.
  await expect
    .poll(() => page.evaluate(() => getSelection()!.toString().trim().length))
    .toBeGreaterThan(0);
  await page.keyboard.press('Escape');
  await page.locator('body').click({ position: { x: 5, y: 5 } });

  await pencil(page).click();
  const line = editor(page).locator('.cm-line', { hasText: 'Overview' }).first();
  await line.click({ button: 'right', position: { x: 30, y: 10 } });
  await expect(page.getByText('Copy as Markdown')).toBeVisible();
  await page.getByText('Copy as Markdown').click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('Overview');
});

test('a slash on an empty line opens the block picker for the keyboard', async ({ page }) => {
  await openFixture(page);
  await pencil(page).click();
  const line = editor(page).locator('.cm-line', { hasText: 'Overview' }).first();
  await line.click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.keyboard.type('/');
  await expect(page.locator('[data-block-menu]')).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(page.locator('[data-block-menu]')).toHaveCount(0);
  await page.keyboard.type('Scope');
  await expect.poll(() => readFileSync(FIXTURE, 'utf-8')).toContain('## Overview\n\n## Scope');
});

/**
 * Opens the fixture as it is on disk and checks that switching to Edit moves
 * no block on the page and keeps the page's height.
 */
async function expectSwitchMovesNothing(page: Page) {
  // Tall enough that CodeMirror draws every line, so one pass measures the
  // whole document with settled heights instead of estimates.
  await page.setViewportSize({ width: 1440, height: 9000 });
  await openFixture(page);
  await expect(page.locator('.mermaid-block .mermaid-svg svg').first()).toBeVisible({
    timeout: 15_000,
  });
  const scroller = page.locator('[data-doc-page]').locator('..');
  // Measure once the typefaces are in and the page has stopped reflowing.
  await page.evaluate(() => document.fonts.ready);
  const settledHeight = async () => {
    let last = -1;
    await expect
      .poll(async () => {
        const h = await scroller.evaluate((el) => el.scrollHeight);
        const same = h === last;
        last = h;
        return same;
      })
      .toBe(true);
    return last;
  };
  const readingHeight = await settledHeight();
  const reading = await measureReadingBlocks(page);
  expect(reading.length).toBeGreaterThan(40);

  await pencil(page).click();
  await expect(editor(page)).toBeVisible();
  await expect(editor(page).locator('.cm-md-block-mermaid svg').first()).toBeVisible({
    timeout: 15_000,
  });
  expect(await settledHeight(), 'page height').toBe(readingHeight);
  const editing = await measureEditorBlocks(page);
  const report = compareBlocks(reading, editing, 0.5);
  // Every reading block has a counterpart at the same place. The list is
  // printed whole on failure, so a regression names the block that moved.
  expect(report.matched, `unmatched blocks: ${report.missing.join(' | ')}`).toBe(reading.length);
  expect(report.shifted, JSON.stringify(report.shifted, null, 1)).toEqual([]);
}

// Once per prose size: the editor's spacing is derived from the rendered
// view's, which mixes rem (headings, tables) and em (paragraphs, lists), and
// a constant tuned for one size drifts at the others.
for (const proseSize of ['default', 'large', 'small'] as const) {
  test(`switching modes moves nothing on the page (${proseSize} prose)`, async ({ page }) => {
    await resetTestAppState(page, { enableEditMode: true, proseSize });
    await expectSwitchMovesNothing(page);
  });
}

test('a comment marker glued in front of a list item moves past its dash (#457)', async ({
  page,
}) => {
  // The marker glued to its item, as a Backspace in an early build left it.
  // A line that starts with `<!--` is an HTML comment to the editor's parser,
  // so it drew the item as plain text, out of the list, and every block
  // below it sat higher than in Read. Edit moves the marker past the dash,
  // where mdr writes one; Read strips markers, so it draws the same.
  const glued = EDIT_MODE_DOC_BASELINE.replace(
    ' -->\n- Each link can only',
    ' -->- Each link can only',
  );
  expect(glued).not.toBe(EDIT_MODE_DOC_BASELINE);
  writeFileSync(FIXTURE, glued);
  await expectSwitchMovesNothing(page);
  const item = editor(page).locator('.cm-line', { hasText: 'Each link can only be used once' });
  await expect(item).toHaveClass(/cm-md-li/);
  await expect(item.locator('.cm-md-bullet')).toHaveCount(1);
  // The marker stays hidden and its comment stays drawn on its words.
  await expect(item).not.toContainText('@comment');
  await expect(item.locator('mark[data-comment-ids="demo-comment-2"]')).toHaveText(
    'Each link can only be used once',
  );
  // Saved with the marker moved: the dash first, then the marker.
  await expect
    .poll(() => readFileSync(FIXTURE, 'utf-8'))
    .toMatch(/\n- <!-- @comment\{"id":"demo-comment-2"[^\n]*\} -->Each link can only/);
  // And the move is not something Undo takes back.
  await item.click();
  await page.keyboard.press(withMod('z'));
  await expect(item).toHaveClass(/cm-md-li/);
  // Back in Read, the saved file draws the item and its comment as before.
  await pencil(page).click();
  await expect(editor(page)).toBeHidden();
  await expect(
    page.locator('[data-doc-page] li mark[data-comment-ids="demo-comment-2"]'),
  ).toHaveText('Each link can only be used once');
});

test('body text sets at the same width in both views on a dark theme', async ({ page }) => {
  await openFixture(page);
  // Dark themes thin body copy to 350; the editor's lines must follow, or
  // every line sets about 1% wider than in Read.
  await page.keyboard.press(withMod('k'));
  await page.getByPlaceholder('Type a command...').fill('Theme: Dark');
  await page.keyboard.press('Enter');
  await expect(page.locator('[data-theme="dark"]')).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  const width = (root: string) =>
    page.evaluate((root) => {
      const walker = document.createTreeWalker(document.querySelector(root)!, NodeFilter.SHOW_TEXT);
      let n: Node | null;
      while ((n = walker.nextNode())) {
        if (!n.textContent!.includes('User provides email')) continue;
        const r = document.createRange();
        r.selectNodeContents(n);
        return r.getBoundingClientRect().width;
      }
      return 0;
    }, root);
  const reading = await width('[data-doc-page]');
  expect(reading).toBeGreaterThan(100);
  await pencil(page).click();
  await expect(editor(page)).toBeVisible();
  expect(Math.abs((await width('[data-live-editor]')) - reading)).toBeLessThan(0.5);
});

// At a window height a person actually uses, so CodeMirror draws only a
// window of lines and sizes the rest from measurements it keeps or from
// estimates. The tall-viewport test above cannot see that: a line height
// re-estimated off-screen moves everything below it and the rail marks. The
// switch is screenshotted both ways at several scroll offsets and the two
// images compared pixel by pixel; only the caret's line may differ (it shows
// its source).
// Two configurations: the default one, and a large prose size in a wide
// column at a bigger window, where the lines that fall at the top of each
// scroll position differ (which is what once made CodeMirror re-sample its
// line height and re-estimate the rest).
for (const [proseSize, docWidth, width, height] of [
  ['default', 'default', 1440, 900],
  ['large', 'wide', 1680, 1050],
] as const) {
  test(`the switch is pixel-identical at a normal window height (${proseSize} prose, ${docWidth} column)`, async ({
    page,
    browserName,
  }) => {
    await resetTestAppState(page, { enableEditMode: true, proseSize, docWidth });
    await page.setViewportSize({ width, height });
    await openFixture(page);
    await expect(page.locator('.mermaid-block .mermaid-svg svg').first()).toBeVisible({
      timeout: 15_000,
    });
    await page.evaluate(() => document.fonts.ready);
    const scroller = page.locator('[data-doc-page]').locator('..');
    // The prose column, below the sheet's top border.
    const clip = () =>
      page.evaluate(() => {
        const s = document.querySelector('[data-doc-page]')!.parentElement!.getBoundingClientRect();
        const sheet = document.querySelector('[data-doc-page]')!.getBoundingClientRect();
        const c = document.querySelector('[data-prose-column]')!.getBoundingClientRect();
        const top = Math.max(Math.round(s.top), Math.round(sheet.top) + 2);
        return {
          x: Math.round(c.left) - 2,
          y: top,
          width: Math.round(c.width) + 4,
          height: Math.round(s.bottom) - top,
        };
      });
    const shot = async () => page.screenshot({ clip: await clip(), scale: 'device' });
    const caretRows = () =>
      page.evaluate(() => {
        const n = getSelection()?.anchorNode;
        const line = (n instanceof Element ? n : n?.parentElement)?.closest('.cm-line');
        if (!line) return null;
        const s = document.querySelector('[data-doc-page]')!.parentElement!.getBoundingClientRect();
        const sheet = document.querySelector('[data-doc-page]')!.getBoundingClientRect();
        const top = Math.max(Math.round(s.top), Math.round(sheet.top) + 2);
        const r = line.getBoundingClientRect();
        return [r.top - top, r.bottom - top, line.textContent?.slice(0, 30) ?? ''] as [
          number,
          number,
          string,
        ];
      });
    for (const scrollTop of [0, 600, 1400, 2600]) {
      await scroller.evaluate((el, v) => {
        el.style.scrollBehavior = 'auto';
        el.scrollTop = v;
      }, scrollTop);
      await page.mouse.move(2, 2);
      await page.waitForTimeout(300);
      const readTop = await scroller.evaluate((el) => el.scrollTop);
      const readHeight = await scroller.evaluate((el) => el.scrollHeight);
      // A block cut by the top edge rasterises a shade differently between the
      // two views (same place, different anti-aliasing), so the comparison
      // starts at the first block that is whole.
      const firstWhole = await page.evaluate(() => {
        const s = document.querySelector('[data-doc-page]')!.parentElement!.getBoundingClientRect();
        const sheet = document.querySelector('[data-doc-page]')!.getBoundingClientRect();
        const top = Math.max(Math.round(s.top), Math.round(sheet.top) + 2);
        let first = Infinity;
        for (const el of document.querySelectorAll(
          '[data-prose-column] p, [data-prose-column] li, [data-prose-column] h1, [data-prose-column] h2, [data-prose-column] h3, [data-prose-column] pre, [data-prose-column] .table-scroll, [data-prose-column] .mermaid-block',
        )) {
          const r = el.getBoundingClientRect();
          if (r.top >= top && r.top - top < first) first = r.top - top;
        }
        return first === Infinity ? 0 : first;
      });
      const reading = await shot();
      await pencil(page).click();
      // Off the control, or its tooltip reaches into the column.
      await page.mouse.move(2, 2);
      await expect(editor(page)).toBeVisible();
      await page.waitForTimeout(700);
      expect(await scroller.evaluate((el) => el.scrollTop), `scrollTop at ${scrollTop}`).toBe(
        readTop,
      );
      expect(await scroller.evaluate((el) => el.scrollHeight), `page height at ${scrollTop}`).toBe(
        readHeight,
      );
      // Scrolling through the document must not change its height: a line
      // CodeMirror re-estimates once it is out of view would.
      for (const fraction of [0, 0.5, 1, 0.25]) {
        await scroller.evaluate((el, f) => {
          el.scrollTop = (el.scrollHeight - el.clientHeight) * f;
        }, fraction);
        await page.waitForTimeout(150);
        expect(
          await scroller.evaluate((el) => el.scrollHeight),
          `page height after scrolling to ${fraction * 100}% while editing (from ${scrollTop})`,
        ).toBe(readHeight);
      }
      await scroller.evaluate((el, v) => {
        el.scrollTop = v;
      }, readTop);
      await page.waitForTimeout(300);
      const editing = await shot();
      const caret = await caretRows();
      // The clip's 2px lead plus the list's 1.625em padding, in device pixels.
      const gutter = await page.evaluate(() => {
        const li = document.querySelector('[data-live-editor] .cm-md-li')!;
        return (2 + parseFloat(getComputedStyle(li).fontSize) * 1.625) * devicePixelRatio;
      });
      const moved = (await differingRows(page, reading, editing, (await clip()).width)).filter(
        ({ top, bottom, right }) =>
          bottom >= firstWhole &&
          !(caret && bottom >= caret[0] - 2 && top <= caret[1] + 2) &&
          // Playwright's WebKit sets list numbers a space further from their
          // text than Safari and the desktop app do (measured in Safari 27,
          // which matches Chromium), and snaps its markers to the pixel grid;
          // only the marker gutter, left of the list's padding edge, is
          // excused, and only there.
          !(browserName === 'webkit' && right < gutter),
      );
      expect(
        moved,
        `rows that differ at scrollTop ${scrollTop} (outside the caret line ${JSON.stringify(caret)}, first whole block at ${firstWhole}, focus on ${await page.evaluate(() => document.activeElement?.className.slice(0, 40))})`,
      ).toEqual([]);
      await toReading(page);
      await page.mouse.move(2, 2);
      await expect(page.locator('[data-doc-page] h1')).toBeVisible();
      await page.waitForTimeout(500);
      const back = await shot();
      const movedBack = (await differingRows(page, reading, back, (await clip()).width)).filter(
        ({ bottom }) => bottom >= firstWhole,
      );
      expect(movedBack, `rows that differ after switching back at ${scrollTop}`).toEqual([]);
    }
  });
}

/** Where each text run starts on the page, keyed by its first words. */
async function textTops(page: Page, root: string) {
  return page.evaluate((sel) => {
    const out: Record<string, number> = {};
    const host = document.querySelector(sel)!;
    const walk = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      const text = n.textContent ?? '';
      const words = text.trim().split('\n')[0].slice(0, 16);
      if (words.length < 3 || words in out) continue;
      const at = text.indexOf(words[0]);
      const range = document.createRange();
      range.setStart(n, at);
      range.setEnd(n, at + 1);
      out[words] = range.getBoundingClientRect().top;
    }
    return out;
  }, root);
}

/** Where a phrase starts on the page, wherever text runs split it. */
async function phraseAt(page: Page, root: string, phrase: string) {
  return page.evaluate(
    ([sel, want]) => {
      const host = document.querySelector(sel)!;
      const walk = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
      for (let n = walk.nextNode(); n; n = walk.nextNode()) {
        const at = (n.textContent ?? '').indexOf(want);
        if (at < 0) continue;
        const range = document.createRange();
        range.setStart(n, at);
        range.setEnd(n, at + 1);
        const r = range.getBoundingClientRect();
        return { top: Math.round(r.top * 2) / 2, left: Math.round(r.left * 2) / 2 };
      }
      return null;
    },
    [root, phrase] as const,
  );
}

test('the space between blocks is not a place to type', async ({ page }) => {
  const doc = '# Product Specification\n\nMore text here.\n\n## Section\n\nThe last paragraph.\n';
  writeFileSync(FIXTURE, doc);
  await openFixture(page);
  await pencil(page).click();
  const line = (text: string) => editor(page).locator('.cm-line', { hasText: text }).first();
  // A click in the space under a paragraph puts the caret at its end.
  const above = (await line('More text here.').boundingBox())!;
  await page.mouse.click(above.x + 40, above.y + above.height + 4);
  await page.keyboard.type('X');
  await expect.poll(() => readFileSync(FIXTURE, 'utf-8')).toBe(doc.replace('here.', 'here.X'));
  await page.keyboard.press('Backspace');
  await expect.poll(() => readFileSync(FIXTURE, 'utf-8')).toBe(doc);
  // Down steps over the space into the heading, past its hidden `##`.
  await line('More text here.').click();
  await page.keyboard.press('Home');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.type('New ');
  await expect
    .poll(() => readFileSync(FIXTURE, 'utf-8'))
    .toBe(doc.replace('## Section', '## New Section'));
  // Up steps back over it to the paragraph above.
  await line('The last paragraph.').click();
  await page.keyboard.press('Home');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.type('Y');
  await expect
    .poll(() => readFileSync(FIXTURE, 'utf-8'))
    .toBe(doc.replace('## Section', '## New Section').replace('More', 'YMore'));
  // Enter at a paragraph's end still starts a new one.
  await line('The last paragraph.').click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('abc');
  await expect
    .poll(() => readFileSync(FIXTURE, 'utf-8'))
    .toBe(
      doc
        .replace('## Section', '## New Section')
        .replace('More', 'YMore')
        .replace('paragraph.\n', 'paragraph.\n\nabc\n'),
    );
  // Emptied again, one more Backspace takes the empty line away whole and
  // the caret is back at the end of the paragraph above.
  for (let i = 0; i < 4; i++) await page.keyboard.press('Backspace');
  await page.keyboard.type('Z');
  await expect
    .poll(() => readFileSync(FIXTURE, 'utf-8'))
    .toBe(
      doc
        .replace('## Section', '## New Section')
        .replace('More', 'YMore')
        .replace('paragraph.\n', 'paragraph.Z\n'),
    );
});

test('an empty line opened to type into keeps its height and goes if left empty', async ({
  page,
}) => {
  const doc = '# Product Specification\n\nMore text here.\n\nThe last paragraph.\n\n- one\n- two\n';
  writeFileSync(FIXTURE, doc);
  await openFixture(page);
  await pencil(page).click();
  const line = (text: string) => editor(page).locator('.cm-line', { hasText: text }).first();
  const top = async (text: string) => (await line(text).boundingBox())!.y;
  // The first keystroke on the line Enter opens moves nothing below it.
  await line('More text here.').click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  const before = await top('The last paragraph.');
  await page.keyboard.type('X');
  await expect.poll(() => top('The last paragraph.')).toBe(before);
  // Emptied and left (a click elsewhere), it closes back up.
  await page.keyboard.press('Backspace');
  await line('two').click();
  await expect.poll(() => readFileSync(FIXTURE, 'utf-8')).toBe(doc);
  // So does one Shift+Enter opens in a list item, line break and all, and
  // the item below does not move while it is open.
  await line('one').click();
  await page.keyboard.press('End');
  const item = await top('two');
  await page.keyboard.press('Shift+Enter');
  const open = await top('two');
  await page.keyboard.type('X');
  await expect.poll(() => top('two')).toBe(open);
  expect(open).toBeGreaterThan(item);
  await page.keyboard.press('Backspace');
  await page.keyboard.press('ArrowDown');
  await expect.poll(() => readFileSync(FIXTURE, 'utf-8')).toBe(doc);
  // Leaving edit mode tidies a line still open.
  await line('More text here.').click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await pencil(page).click();
  await expect.poll(() => readFileSync(FIXTURE, 'utf-8')).toBe(doc);
});

test('a line Shift+Enter opens in a loose list item moves nothing below when typed in', async ({
  page,
}) => {
  const doc = '# Product Specification\n\n- Alpha\n\n- Bravo\n\nThe last paragraph.\n';
  writeFileSync(FIXTURE, doc);
  await openFixture(page);
  await pencil(page).click();
  const line = (text: string) => editor(page).locator('.cm-line', { hasText: text }).first();
  const top = async (text: string) => (await line(text).boundingBox())!.y;
  await line('Alpha').click();
  await page.keyboard.press('End');
  await page.keyboard.press('Shift+Enter');
  // The open line already has the item paragraph's line height.
  const item = await top('Bravo');
  const last = await top('The last paragraph.');
  await page.keyboard.type('x');
  await expect
    .poll(() => readFileSync(FIXTURE, 'utf-8'))
    .toBe(doc.replace('Alpha', 'Alpha  \n  x'));
  expect(await top('Bravo')).toBe(item);
  expect(await top('The last paragraph.')).toBe(last);
});

/**
 * Where each of `texts` starts, in CSS px from the top of the document's
 * scroller: the first text node holding it, inside `root`.
 */
async function phraseTops(page: Page, root: string, texts: string[]) {
  return page.evaluate(
    ({ root, texts }) => {
      const top0 = document
        .querySelector('[data-doc-page]')!
        .parentElement!.getBoundingClientRect().top;
      const out: Record<string, number> = {};
      const walker = document.createTreeWalker(document.querySelector(root)!, NodeFilter.SHOW_TEXT);
      let n: Node | null;
      while ((n = walker.nextNode())) {
        for (const t of texts) {
          const i = n.textContent!.indexOf(t);
          if (i < 0 || t in out) continue;
          const r = document.createRange();
          r.setStart(n, i);
          r.setEnd(n, i + 1);
          out[t] = r.getBoundingClientRect().top - top0;
        }
      }
      return out;
    },
    { root, texts },
  );
}

// The reading view counts a list up from its first number, whatever the file
// has after it; edit mode drew the file's own numbers, so a list with a gap
// changed its numbers on the switch. The file's number shows on the caret's
// line only, and a wider or narrower one moves nothing.
test("draws the reading view's list numbers, and the file's on the caret's line", async ({
  page,
}) => {
  const doc =
    '1. Alpha\n3. Bravo\n   1. Nested one\n   5. Nested two\n12. Charlie\n\n' +
    'Between.\n\n8. Delta\n8. Echo\n8. Foxtrot\n\n> 1) Golf\n> 1) Hotel\n\nAfter.\n';
  writeFileSync(FIXTURE, doc);
  const texts = ['Alpha', 'Bravo', 'Nested one', 'Nested two', 'Charlie', 'Delta', 'Echo'];
  texts.push('Foxtrot', 'Golf', 'Hotel', 'After.');
  await page.goto(`/?file=${FIXTURE}`);
  await expect(page.locator('[data-doc-page]')).toContainText('Foxtrot');
  await page.evaluate(() => document.fonts.ready);
  const places = (root: string) =>
    page.evaluate(
      ({ root, texts }) => {
        const walker = document.createTreeWalker(
          document.querySelector(root)!,
          NodeFilter.SHOW_TEXT,
        );
        const out: Record<string, { x: number; y: number }> = {};
        for (let n = walker.nextNode(); n; n = walker.nextNode())
          for (const t of texts) {
            const i = n.textContent!.indexOf(t);
            if (i < 0 || t in out) continue;
            const r = document.createRange();
            r.setStart(n, i);
            r.setEnd(n, i + 1);
            const box = r.getBoundingClientRect();
            out[t] = { x: box.left, y: box.top };
          }
        return out;
      },
      { root, texts },
    );
  const expectSame = (
    now: Record<string, { x: number; y: number }>,
    then: Record<string, { x: number; y: number }>,
  ) => {
    for (const t of texts) {
      expect(Math.abs(now[t].x - then[t].x), `${t} across`).toBeLessThan(0.5);
      expect(Math.abs(now[t].y - then[t].y), `${t} down`).toBeLessThan(0.5);
    }
  };
  const readNumbers = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLLIElement>('[data-doc-page] ol > li')].map((li) => {
      const list = li.parentElement as HTMLOListElement;
      return `${list.start + [...list.children].indexOf(li)}.`;
    }),
  );
  expect(readNumbers).toEqual(['1.', '2.', '1.', '2.', '3.', '8.', '9.', '10.', '1.', '2.']);
  const reading = await places('[data-doc-page]');

  await pencil(page).click();
  await expect(editor(page)).toBeVisible();
  const nums = page.locator('[data-live-editor] .cm-md-num');
  // The opening caret is on the first item, whose number is the same.
  await expect(nums).toHaveText(readNumbers);
  const editing = await places('[data-live-editor]');
  expectSame(editing, reading);

  // 3 for 12 and 10 for 8: narrower and wider than the number drawn.
  for (const [text, index, own] of [
    ['Bravo', 1, '3.'],
    ['Charlie', 4, '12.'],
    ['Foxtrot', 7, '8.'],
    ['Hotel', 9, '1)'],
  ] as const) {
    await page.locator('[data-live-editor] .cm-line', { hasText: text }).click();
    await expect(nums).toHaveText(readNumbers.map((n, i) => (i === index ? own : n)));
    expectSame(await places('[data-live-editor]'), editing);
  }
  await page.locator('[data-live-editor] .cm-line', { hasText: 'After.' }).click();
  await expect(nums).toHaveText(readNumbers);
  expectSame(await places('[data-live-editor]'), editing);
  // Drawing them writes nothing.
  expect(readFileSync(FIXTURE, 'utf8')).toBe(doc);
});

// Deleting an item left a gap in the file: 1, 3, 4.
test('deleting a numbered item numbers the ones below it on, in one undo step', async ({
  page,
}) => {
  const doc = '1. Alpha\n2. Bravo\n3. Charlie\n4. Delta\n';
  writeFileSync(FIXTURE, doc);
  await page.goto(`/?file=${FIXTURE}`);
  await expect(page.locator('[data-doc-page] li').first()).toBeVisible({ timeout: 10_000 });
  await pencil(page).click();
  await expect(editor(page)).toBeVisible();
  const bravo = page.locator('[data-live-editor] .cm-line', { hasText: 'Bravo' });
  const saved = (text: string) =>
    expect.poll(() => readFileSync(FIXTURE, 'utf8'), { timeout: 5_000 }).toBe(text);

  // The whole line, selected.
  await bravo.click({ clickCount: 3 });
  await page.keyboard.press('Backspace');
  await saved('1. Alpha\n2. Charlie\n3. Delta\n');
  await page.keyboard.press('ControlOrMeta+z');
  await saved(doc);

  // One key at a time: the text, the marker, then the line.
  await bravo.click();
  await page.keyboard.press('End');
  for (let i = 0; i < 'Bravo'.length; i++) await page.keyboard.press('Backspace');
  await saved('1. Alpha\n2. \n3. Charlie\n4. Delta\n');
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Backspace');
  await saved('1. Alpha\n2. Charlie\n3. Delta\n');
});

// The page's first block loses its top margin in the reading view, but a
// list loses only its own: its first item's margin, and the paragraph or
// heading that item opens with, still sit above it. The editor drew the
// first line flush, so every line moved up by that much on the switch, or
// by what was left of it when the page was scrolled a little (#465).
for (const keepLineBreaks of [false, true]) {
  for (const [name, doc] of [
    ['a tight list', '1. Alpha one  \n   Alpha two\n2. Bravo\n\nAfter.\n'],
    ['a task list', '- [ ] Alpha one\n- [x] Bravo\n\nAfter.\n'],
    ['a loose list', '1. Alpha one\n\n2. Bravo\n\nAfter.\n'],
    ['a list opening with a heading', '- ## Alpha one\n- Bravo\n\nAfter.\n'],
    ['a level 2 heading', '## Alpha one\n\nBravo\n\n- After.\n'],
    ['a level 3 heading', '### Alpha one\n\nBravo\n\n- After.\n'],
    ['a level 5 heading', '##### Alpha one\n\nBravo\n\n- After.\n'],
    ['a code block', '```\nAlpha one\n```\n\nBravo\n\n- After.\n'],
  ] as const) {
    test(`${name} that opens the document moves nothing on the switch (keep line breaks ${keepLineBreaks ? 'on' : 'off'})`, async ({
      page,
    }) => {
      await resetTestAppState(page, { enableEditMode: true, keepLineBreaks });
      writeFileSync(FIXTURE, doc);
      await page.goto(`/?file=${FIXTURE}`);
      await expect(page.locator('[data-doc-page] li').first()).toBeVisible({ timeout: 10_000 });
      await page.evaluate(() => document.fonts.ready);
      const texts = ['Alpha one', 'Bravo', 'After.'];
      const reading = await phraseTops(page, '[data-doc-page]', texts);
      expect(Object.keys(reading)).toEqual(texts);
      await pencil(page).click();
      await expect(editor(page)).toBeVisible();
      const editing = await phraseTops(page, '[data-live-editor]', texts);
      for (const t of texts) expect(editing[t] - reading[t], t).toBeCloseTo(0, 1);
    });
  }
}

// Enter at the end of a list item's later line (after a line break, or any
// newline with Keep line breaks on) wrote only the item's indent: a blank
// line in markdown, so the list turned loose and every item's spacing
// changed, moving the lines above. It also numbered the items below on as if
// it had added one, with no number on the new line. It starts the next item
// now, as Enter at the end of the item's first line does (#465).
for (const keepLineBreaks of [false, true]) {
  test(`Enter on a list item's second line starts the next item and moves nothing above (keep line breaks ${keepLineBreaks ? 'on' : 'off'})`, async ({
    page,
  }) => {
    await resetTestAppState(page, { enableEditMode: true, keepLineBreaks });
    const doc =
      '1. What are you most proud of this year?' +
      (keepLineBreaks ? '' : '  ') +
      '\n   What achievements would you like to celebrate?\n2. What could have gone better?\n';
    writeFileSync(FIXTURE, doc);
    await page.goto(`/?file=${FIXTURE}`);
    await expect(page.locator('[data-doc-page] li').first()).toBeVisible({ timeout: 10_000 });
    await pencil(page).click();
    await expect(editor(page)).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    const texts = ['What are you', 'What achievements'];
    await editor(page).locator('.cm-line', { hasText: 'What achievements' }).click();
    await page.keyboard.press('End');
    const before = await phraseTops(page, '[data-live-editor]', texts);
    await page.keyboard.press('Enter');
    await expect
      .poll(() => readFileSync(FIXTURE, 'utf-8'))
      .toBe(doc.replace('celebrate?\n2.', 'celebrate?\n2. \n3.'));
    const after = await phraseTops(page, '[data-live-editor]', texts);
    for (const t of texts) expect(after[t], t).toBeCloseTo(before[t], 1);
    // The new line is the second item, numbered as such.
    const caretLine = await page.evaluate(() => {
      const n = getSelection()!.anchorNode;
      const line = (n instanceof Element ? n : n?.parentElement)?.closest('.cm-line');
      return { cls: line?.className ?? '', text: line?.textContent ?? '' };
    });
    expect(caretLine.cls).toMatch(/\bcm-md-li\b/);
    expect(caretLine.text).toContain('2.');
    await expect(editor(page).locator('.cm-line', { hasText: 'What could' })).toContainText('3.');
  });
}

// A frontmatter line at the editor's top has no block in the reading view:
// the switch back once put the first heading there, and the page jumped down
// past the frontmatter. Every line keeps its place both ways.
test('a document with frontmatter keeps its place on the switch and back', async ({ page }) => {
  await resetTestAppState(page, { enableEditMode: true });
  const front = Array.from({ length: 12 }, (_, i) => `key${i}: value ${i}`).join('\n');
  const body = Array.from({ length: 30 }, (_, i) => `Paragraph ${i} of the body.`).join('\n\n');
  writeFileSync(FIXTURE, `---\n${front}\n---\n\n# Title\n\n${body}\n`);
  await page.goto(`/?file=${FIXTURE}`);
  await expect(page.locator('[data-doc-page] h1')).toBeVisible({ timeout: 10_000 });
  await page.evaluate(() => document.fonts.ready);
  const scroller = page.locator('[data-doc-scroller]');
  for (const [at, texts] of [
    [0, ['Title', 'Paragraph 0 ', 'Paragraph 1 ']],
    [400, ['Paragraph 4 ', 'Paragraph 5 ', 'Paragraph 6 ']],
  ] as const) {
    await scroller.evaluate((el, y) => (el.scrollTop = y), at);
    const reading = await phraseTops(page, '[data-doc-page]', [...texts]);
    expect(Object.keys(reading).sort()).toEqual([...texts].sort());
    await pencil(page).click();
    await expect(editor(page)).toBeVisible();
    const editing = await phraseTops(page, '[data-live-editor]', [...texts]);
    for (const t of texts)
      expect(Math.abs(editing[t] - reading[t]), `${t} at ${at}`).toBeLessThan(0.6);
    await pencil(page).click();
    await expect(editor(page)).not.toBeVisible();
    const back = await phraseTops(page, '[data-doc-page]', [...texts]);
    for (const t of texts)
      expect(Math.abs(back[t] - reading[t]), `${t} back at ${at}`).toBeLessThan(0.6);
  }
});

// When the two pages differ in height the switch back goes by the block at the
// top. The editor knows that place by its line, the reading view by its block:
// the start of a list item once went where a line far inside it had been, and
// an HTML block, which has no place there, gave its own to the next heading.
// The long quote and code block start too far up for the editor to have drawn.
test('the switch back keeps the place from inside every kind of block', async ({ page }) => {
  test.setTimeout(120_000);
  await resetTestAppState(page, { enableEditMode: true });
  const lines = (n: number, f: (i: number) => string) => Array.from({ length: n }, (_, i) => f(i));
  const filler = (name: string) => lines(5, (i) => `Filler ${name}${i} text.`).join('\n\n');
  const marker = (id: string, anchor: string) =>
    `<!-- @comment${JSON.stringify({ id, anchor, text: 'Hi', author: 'A', timestamp: '2026-01-01T00:00:00.000Z' })} -->`;
  const parts = [
    '# Title',
    // Each marker's line is gone from the text the reading view has: enough of
    // them that a place counted with their line breaks is in the next block.
    lines(20, (i) => `${marker(`k${i}`, `Noted ${i}`)}\nNoted ${i}.`).join('\n\n'),
    ['- Top item', ...lines(6, (i) => `  - Nested n${i}\n    - Deeper d${i}`)].join('\n'),
    ['1. Loose item', ...lines(5, (i) => `   Loose para l${i}.`)].join('\n\n'),
    ['> Quote start', ...lines(48, (i) => `> Quote para q${i}.`)].join('\n>\n'),
    ['> - Quoted item', ...lines(5, (i) => `> - Quoted item u${i}`)].join('\n'),
    ['```js', ...lines(76, (i) => `const c${i} = ${i};`), '```'].join('\n'),
    lines(5, (i) => `Broken line b${i}`).join('  \n'),
    ['| Head | Col |', '|---|---|', ...lines(6, (i) => `| Cell t${i} | x |`)].join('\n'),
    '<div>\n' + lines(4, (i) => `<div>Html line h${i}</div>`).join('\n') + '\n</div>',
    '## Heading after html',
    '<table>\n' + lines(6, (i) => `<tr><td>Raw row r${i}</td></tr>`).join('\n') + '\n</table>',
    ['- Marked item', marker('m', 'Marked m0'), ...lines(6, (i) => `  - Marked m${i}`)].join('\n'),
    '```mermaid\nnot a diagram\n```',
    ' - Indented one\n - Indented two\n   - Indented child',
    '***',
  ];
  writeFileSync(
    FIXTURE,
    [
      ...parts.map((p, i) => `${p}\n\n${filler(`f${i}x`)}`),
      ...lines(30, (i) => `Tail ${i} text.`),
    ].join('\n\n') + '\n',
  );
  await page.goto(`/?file=${FIXTURE}`);
  await expect(page.locator('[data-doc-page] h1')).toBeVisible({ timeout: 10_000 });
  await page.evaluate(() => document.fonts.ready);
  await expect(page.locator('.mermaid-error')).toBeVisible({ timeout: 15_000 });
  await page.addStyleTag({
    content:
      '[data-doc-page]:not(:has([data-live-editor]))::after{content:"";display:block;height:40px}',
  });
  const scroller = page.locator('[data-doc-scroller]');
  const moved: string[] = [];
  for (const at of [
    'Nested n4',
    'Deeper d4',
    'Loose para l3.',
    'Quote para q3.',
    'Quote para q45.',
    'Quoted item u3',
    'const c6 = 6;',
    'const c72 = 72;',
    'Broken line b3',
    'Cell t3',
    'Html line h2',
    'Heading after html',
    'Raw row r4',
    'Marked m4',
    'Indented two',
    'Indented child',
    'Mermaid error',
    'Filler f15x0 text.',
  ]) {
    // The line's middle at the top edge: it straddles it in both views.
    const place = () =>
      page.evaluate(
        (text) => {
          const root = document.querySelector('[data-doc-page]')!;
          const range = document.createRange();
          const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
          const own = [...text];
          for (let n = walk.nextNode(); n; n = walk.nextNode()) {
            const host = n.parentElement!.closest('.cm-line, td, code, li, p, h2, div')!;
            if (!host.textContent!.includes(text) || !n.textContent!.trim()) continue;
            // Code is split into coloured pieces: its last one ends the line.
            const at = n.textContent!.indexOf(text);
            if (at < 0) continue;
            range.setStart(n, at);
            range.setEnd(n, at + own.length);
            const r = range.getBoundingClientRect();
            return (
              (r.top + r.bottom) / 2 -
              document.querySelector('[data-doc-scroller]')!.getBoundingClientRect().top
            );
          }
          return null;
        },
        at.startsWith('const') ? at.split(' ')[1] + ' ' : at,
      );
    const y = await place();
    expect(y, at).not.toBeNull();
    await scroller.evaluate((el, by) => el.scrollBy({ top: by, behavior: 'instant' }), y!);
    const reading = (await place())!;
    await pencil(page).click();
    await expect(editor(page)).toBeVisible();
    const editing = (await place()) ?? NaN;
    await pencil(page).click();
    await expect(editor(page)).not.toBeVisible();
    const back = (await place())!;
    // Edit shows an HTML block as its source, which is another height, draws a
    // comment's own line in a list, and words a diagram's error its own way.
    if (!/^(Html|Raw|Marked|Mermaid)/.test(at) && !(Math.abs(editing - reading) < 1))
      moved.push(`${at}: into Edit ${editing - reading}`);
    if (!(Math.abs(back - reading) < 1)) moved.push(`${at}: back ${back - reading}`);
  }
  expect(moved).toEqual([]);
});

// The browser gives editable content line-break: after-white-space, and a
// table widget in the editor inherited it: a wrapped line kept its last
// space, the cell measured a few pixels wider than its column, and the table
// showed a scrollbar the reading view has not. Its lines break as the
// reading view's do.
test('a table in Edit breaks its lines as the reading view does', async ({ page }) => {
  await resetTestAppState(page, { enableEditMode: true });
  const words = 'Updated automatically on Monday · 3 added · 2 changed · 4 not added';
  writeFileSync(
    FIXTURE,
    `# Table\n\n| ID | Name | Panel text that runs long | Line |\n|---|---|---|---|\n` +
      `| S05 | Weekly | ${'Updated on a day. Next update on a later day. '.repeat(4)}| ${words} |\n`,
  );
  await page.goto(`/?file=${FIXTURE}`);
  await expect(page.locator('[data-doc-page] table')).toBeVisible({ timeout: 10_000 });
  // The long last cell wraps in both views, and neither scrolls sideways.
  const cell = (root: string) =>
    page
      .locator(`${root} td`)
      .last()
      .evaluate((td) => {
        const v = td.closest('.table-scroll__viewport')!;
        const r = document.createRange();
        r.selectNodeContents(td);
        const tops = new Set([...r.getClientRects()].map((x) => Math.round(x.top)));
        return { lines: tops.size, overflow: v.scrollWidth - v.clientWidth };
      });
  const readCell = await cell('[data-doc-page]');
  expect(readCell.lines).toBeGreaterThan(1);
  expect(readCell.overflow).toBe(0);
  const cellBreak = (root: string) =>
    page
      .locator(`${root} td`)
      .last()
      .evaluate((td) => getComputedStyle(td).lineBreak);
  const reading = await cellBreak('[data-doc-page]');
  await pencil(page).click();
  await expect(editor(page)).toBeVisible();
  expect(await cellBreak('[data-live-editor]')).toBe(reading);
  expect(await cell('[data-live-editor]')).toEqual(readCell);
});

// CodeMirror sets an invisible image beside every hidden mark, and in the flow
// a line could break there: the ")" after a bold word wrapped alone, where the
// reading view keeps it. The filler grows a few pixels at a time, so for each
// kind of mark the bracket meets the end of a line in some paragraph.
test('lines beside hidden marks break where the reading view breaks them', async ({
  page,
  browserName,
}) => {
  await resetTestAppState(page, { enableEditMode: true });
  const marker = (n: number) =>
    `<!-- @comment{"id":"brk-${n}","text":"Check","author":"Reviewer","timestamp":"2026-12-07T10:00:00.000Z","anchor":"noted"} -->`;
  const kinds: Record<string, (n: number) => string> = {
    bold: () => '(**bold words**), "**bold**".',
    code: () => '(`some code`), "`code`".',
    link: () => '([a link](https://example.com)), "[link](https://example.com)".',
    address: () => '([www.example.com](https://example.com)), "[link](https://example.com)".',
    struck: () => '(~~old words~~), (*new words*).',
    escape: () => 'left\\*right, (\\*starred\\*).',
    marker: (n) => `joined/${marker(n)}noted words.`,
  };
  const paragraphs = Object.values(kinds).flatMap((kind, k) =>
    Array.from({ length: 16 }, (_, n) =>
      [0, 1, 2]
        .map((i) => `Filler ${'i'.repeat(n + 1)} ${kind(k * 100 + n * 3 + i)}`)
        .concat('Then enough plain words to fill the rest of the line.')
        .join(' and some more words before '),
    ),
  );
  writeFileSync(FIXTURE, `# Product Specification\n\n${paragraphs.join('\n\n')}\n`);
  await page.setViewportSize({ width: 1200, height: 900 });
  await openFixture(page);
  // Chromium kerns a bracket with the word past a mark's edge in the reading
  // view, which the hidden mark keeps the editor from doing. That is a fifth of
  // a pixel, and enough to move a word that only just fits. WebKit breaks the
  // lines alike as they are, and not with this.
  if (browserName === 'chromium') {
    await page.addStyleTag({ content: '* { font-kerning: none !important; }' });
  }
  // The text of every row of every paragraph, in order.
  const rows = (root: string) =>
    page.locator(root).evaluate((el) => {
      const range = document.createRange();
      return [...el.querySelectorAll('p, .cm-line')]
        .filter((p) => p.textContent!.startsWith('Filler'))
        .map((p) => {
          const out: string[] = [];
          let bottom = -Infinity;
          const walk = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
          for (let n = walk.nextNode(); n; n = walk.nextNode()) {
            for (let i = 0; i < n.textContent!.length; i += 1) {
              range.setStart(n, i);
              range.setEnd(n, i + 1);
              const r = range.getBoundingClientRect();
              if (!n.textContent![i].trim() || !r.width) continue;
              // Code is smaller than the text beside it, so a row is told by
              // where the last one ended, not by an equal top.
              if ((r.top + r.bottom) / 2 > bottom) out.push('');
              if ((r.top + r.bottom) / 2 > bottom) bottom = r.bottom;
              out[out.length - 1] += n.textContent![i];
            }
          }
          return out;
        });
    });
  const reading = await rows('[data-doc-page] .prose');
  expect(reading).toHaveLength(paragraphs.length);
  expect(Math.min(...reading.map((r) => r.length))).toBeGreaterThan(1);
  await pencil(page).click();
  await expect(editor(page)).toBeVisible();
  // Tall enough that the editor draws every paragraph.
  await page.setViewportSize({ width: 1200, height: 16_000 });
  await expect(editor(page).locator('.cm-line', { hasText: /^Filler/ })).toHaveCount(
    paragraphs.length,
  );
  expect(await rows('[data-live-editor]')).toEqual(reading);
});

// A line of nothing but hidden marks has no text to give it a height: the thin
// edge on each hidden mark's empty span does (index.css), as the invisible
// images CodeMirror sets beside them are out of the flow.
test('a line holding only hidden marks keeps its height', async ({ page }) => {
  await resetTestAppState(page, { enableEditMode: true });
  // Wider than the page, in one piece.
  const address = `https://example.com/${'a'.repeat(160)}/`;
  writeFileSync(
    FIXTURE,
    `# Product Specification\n\n> Quote.\n>\n> - item\n>\n> More.\n\n[${address}](${address})\n\nEnd.\n`,
  );
  await openFixture(page);
  await pencil(page).click();
  const lines = editor(page).locator('.cm-line');
  const heights = () =>
    lines.evaluateAll((all) => all.map((l) => l.getBoundingClientRect().height));
  // The quote's blank lines, each more than half a line of its text.
  const quote = await heights();
  expect(quote[3]).toBeGreaterThan(12);
  expect(quote[5]).toBeGreaterThan(12);
  // The mark after a word too long for its row opens no row of its own.
  const long = lines.filter({ hasText: address });
  const row = (await lines.filter({ hasText: 'End.' }).boundingBox())!.height;
  expect((await long.boundingBox())!.height).toBeLessThan(row * 1.5);
  // A heading and a quote just begun: the line and its caret are there to see,
  // before the space that makes the mark one and after it.
  await lines.filter({ hasText: 'End.' }).click();
  await page.keyboard.press('End');
  for (const [mark, kind] of [
    ['#', /cm-md-h1/],
    ['>', /cm-md-quote/],
  ] as const) {
    await page.keyboard.press('Enter');
    let alone = 0;
    for (const key of [mark, ' ']) {
      await page.keyboard.type(key);
      // The file's last line is the blank one after it.
      const begun = lines.nth(-2);
      await expect(begun).toHaveClass(kind);
      const height = (await begun.boundingBox())!.height;
      expect(height, mark).toBeGreaterThan(20);
      // The space moves nothing below.
      if (key === mark) alone = height;
      else expect(Math.abs(height - alone), mark).toBeLessThan(0.5);
      await expect
        .poll(async () => (await page.locator('.cm-cursor-primary').boundingBox())?.height, mark)
        .toBeGreaterThan(12);
    }
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Backspace');
  }
});

test('moving through blank lines already in the file never changes it', async ({ page }) => {
  // A code line ending in a backslash and a loose list item ending in a line
  // break both sit above a blank line that is the file's own, not one a key
  // opened: the caret passing over them must leave them alone.
  const doc =
    '# Product Specification\n\nIntro.\n\n```sh\ndocker run \\\n\n  --rm\n```\n\n- one  \n\n- two\n\nP one.\n\nQ two.\n';
  writeFileSync(FIXTURE, doc);
  await openFixture(page);
  await pencil(page).click();
  const line = (text: string) => editor(page).locator('.cm-line', { hasText: text }).first();
  await line('Intro.').click();
  for (let i = 0; i < 10; i++) await page.keyboard.press('ArrowDown');
  await line('Intro.').click();
  await page.keyboard.press('End');
  await page.keyboard.type('X');
  await expect.poll(() => readFileSync(FIXTURE, 'utf-8')).toBe(doc.replace('Intro.', 'Intro.X'));
  // Down from a line Enter opened goes on to the block below.
  await line('P one.').click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.type('Y');
  await expect
    .poll(() => readFileSync(FIXTURE, 'utf-8'))
    .toBe(doc.replace('Intro.', 'Intro.X').replace('Q two.', 'YQ two.'));
});

test('Shift+Enter breaks the line, and Enter, Delete, Home and Tab keep blocks whole', async ({
  page,
}) => {
  const doc =
    '# Product Specification\n\nFirst paragraph.\n\n## Section\n\nSecond paragraph.\n\n- one\n- two\n';
  const line = (text: string | RegExp) =>
    editor(page).locator('.cm-line', { hasText: text }).first();
  const file = () => readFileSync(FIXTURE, 'utf-8');
  const fresh = async () => {
    writeFileSync(FIXTURE, doc);
    await openFixture(page);
    if ((await pencil(page).textContent()) !== 'Done') await pencil(page).click();
    await expect(editor(page)).toBeVisible();
  };
  await fresh();
  // Shift+Enter: a line break in the paragraph, the next line straight under.
  await line('First paragraph.').click();
  await page.keyboard.press('End');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('Next line');
  await expect.poll(file).toBe(doc.replace('First paragraph.', 'First paragraph.  \nNext line'));
  const a = (await line('First paragraph.').boundingBox())!;
  const b = (await line('Next line').boundingBox())!;
  expect(b.y - a.y).toBeLessThan(a.height * 1.5);
  // In a list item it stays in the item, its text under the item's text.
  await line(/^two$/).click();
  await page.keyboard.press('End');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('more');
  await expect.poll(file).toContain('- two  \n  more\n');
  // Where each line's text starts on screen.
  const textX = (text: string) =>
    page.evaluate((t) => {
      const walker = document.createTreeWalker(
        document.querySelector('.cm-content')!,
        NodeFilter.SHOW_TEXT,
      );
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const i = n.textContent!.indexOf(t);
        if (i < 0) continue;
        const r = document.createRange();
        r.setStart(n, i);
        r.setEnd(n, i + 1);
        return r.getBoundingClientRect().x;
      }
      return null;
    }, text);
  expect(Math.abs((await textX('more'))! - (await textX('two'))!)).toBeLessThan(1);

  await fresh();
  // Enter at a heading's start opens a line above it, the heading intact.
  await line('Section').click();
  await page.keyboard.press('Home');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Above');
  await expect.poll(file).toBe(doc.replace('## Section', 'Above\n\n## Section'));

  await fresh();
  // Delete at a paragraph's end takes the heading's text, not its `##`.
  await line('First paragraph.').click();
  await page.keyboard.press('End');
  await page.keyboard.press('Delete');
  await expect
    .poll(file)
    .toBe(doc.replace('First paragraph.\n\n## Section', 'First paragraph.Section'));

  await fresh();
  // Home in a list item is the start of its text, never before the `- `.
  await line(/^two$/).click();
  await page.keyboard.press('End');
  await page.keyboard.press('Home');
  await page.keyboard.type('X');
  await expect.poll(file).toBe(doc.replace('- two', '- Xtwo'));
  // Tab in a paragraph adds no indent (four spaces would make it code).
  await line('Second paragraph.').click();
  await page.keyboard.press('End');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await page.keyboard.type('Y');
  await expect
    .poll(file)
    .toBe(doc.replace('- two', '- Xtwo').replace('Second paragraph.', 'Second paragraph.Y'));
});

test('a paragraph wrapped in the file flows the same in both views', async ({ page }) => {
  // The reading view draws a single newline inside a paragraph as a space;
  // the editor joins those lines, including a list item's and a quote's, and
  // a line that starts with a comment marker.
  const marker =
    '<!-- @comment{"id":"wrap-1","text":"Check","author":"Reviewer","timestamp":"2026-12-07T10:00:00.000Z","anchor":"the second line"} -->';
  writeFileSync(
    FIXTURE,
    [
      '# Product Specification',
      '',
      'This paragraph is wrapped at a fixed width the way agents often',
      'write files, so each sentence runs over several lines in the',
      'source but reads as one paragraph.',
      `${marker}the second line carries a marker and **keeps its bold**.`,
      '',
      '- A list item that also wraps onto',
      '  a second line in the source.',
      '- A short item.',
      '',
      '> A quote that wraps onto',
      '> a second line as well.',
      '',
      'Hard break here  ',
      'stays on its own line.',
      '',
      'A paragraph with a list',
      'straight after it',
      '- and no blank line between',
      '',
    ].join('\n'),
  );
  await openFixture(page);
  await page.mouse.move(2, 2);
  const reading = await textTops(page, '[data-doc-page]');
  await pencil(page).click();
  await expect(editor(page)).toBeVisible();
  await page.mouse.move(2, 2);
  await page.waitForTimeout(300);
  const editing = await textTops(page, '[data-live-editor]');
  // Runs in both (the reading view's page also holds the comment cards).
  // The words each joined line starts with sit where the reading view sets
  // them, across and down.
  const phrases = [
    'source but reads',
    'the second line',
    'a second line in',
    'a second line as',
    'straight after',
  ];
  for (const phrase of phrases) {
    await toReading(page);
    await expect(page.locator('[data-doc-page] h1')).toBeVisible();
    await page.mouse.move(2, 2);
    await page.waitForTimeout(200);
    const inReading = await phraseAt(page, '[data-doc-page]', phrase);
    await pencil(page).click();
    await expect(editor(page)).toBeVisible();
    await page.mouse.move(2, 2);
    await page.waitForTimeout(200);
    expect(inReading, phrase).not.toBeNull();
    expect(await phraseAt(page, '[data-live-editor]', phrase), phrase).toEqual(inReading);
  }
  const shared = Object.keys(editing).filter((words) => words in reading);
  expect(shared.length).toBeGreaterThan(10);
  const moved = shared
    .filter((words) => Math.abs(editing[words] - reading[words]) > 0.5)
    .map((words) => ({ words, reading: reading[words], editing: editing[words] }));
  expect(moved).toEqual([]);
  // Enter at the end of a paragraph starts a new one, not an invisible line.
  await page.getByText('stays on its own line.').click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Next paragraph.');
  await expect
    .poll(() => readFileSync(FIXTURE, 'utf8'))
    .toContain('stays on its own line.\n\nNext paragraph.');
});

test('undo after a save selects the restored text without refusing a comment', async ({ page }) => {
  await openFixture(page);
  await pencil(page).click();
  await expect(editor(page)).toBeVisible();
  const line = page.locator('.cm-line', { hasText: 'This document outlines' });
  const box = await line.evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const rects = range.getClientRects();
    const a = rects[0];
    const z = rects[rects.length - 1];
    return { x0: a.left + 1, y0: a.top + a.height / 2, x1: z.right - 1, y1: z.top + z.height / 2 };
  });
  await page.mouse.move(box.x0, box.y0);
  await page.mouse.down();
  await page.mouse.move(box.x1, box.y1, { steps: 8 });
  await page.mouse.up();
  const saved = page.waitForResponse(
    (r) => r.url().includes('/api/file') && r.request().method() === 'PUT' && r.ok(),
  );
  await page.keyboard.type('abc');
  // Past the save debounce, so the app's copy of the file is the edited one.
  await saved;
  await expect.poll(() => readFileSync(FIXTURE, 'utf-8')).toContain('abc');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(line).toBeVisible();
  // Undo selects what it restored while the app's copy still trails it.
  for (let i = 0; i < 12; i++) {
    await expect(page.getByText('Can’t comment on this text.')).toHaveCount(0);
    await page.waitForTimeout(40);
  }
  // And the restored text takes a comment.
  await page.locator('[data-comment-form]').getByRole('button', { name: 'Comment' }).click();
  await expect(page.getByPlaceholder('Add your comment...')).toBeVisible();
});

test('the switch moves nothing at Chrome page zoom', async ({ browserName }) => {
  // Page zoom rounds every length to a layout unit at the zoomed size, so
  // two layouts that agree at 100% can drift apart by a layout unit a line
  // until a line lands a pixel off, and a list marker placed by a measured
  // margin lands pixels away from the rendered one. Neither an emulated
  // scale factor nor CSS zoom rounds this way: only Chrome's own page zoom,
  // set here per host in a throwaway profile. Skipped without Chrome.
  test.skip(browserName !== 'chromium', 'page zoom is a Chrome setting');
  const baseURL = test.info().project.use.baseURL!;
  for (const zoom of [1.1, 1.25]) {
    const dir = mkdtempSync(join(tmpdir(), 'mdr-zoom-'));
    mkdirSync(join(dir, 'Default'));
    writeFileSync(
      join(dir, 'Default', 'Preferences'),
      JSON.stringify({
        partition: {
          per_host_zoom_levels: {
            x: { [new URL(baseURL).hostname]: { zoom_level: Math.log(zoom) / Math.log(1.2) } },
          },
        },
      }),
    );
    let context: BrowserContext;
    try {
      context = await chromium.launchPersistentContext(dir, {
        channel: 'chrome',
        viewport: { width: 1400, height: 1000 },
      });
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      // Only a missing Chrome skips; any other launch failure is a failure.
      if (!/is not found|not installed/i.test(String(error))) throw error;
      test.skip(true, 'Chrome is not installed');
      return;
    }
    try {
      const page = context.pages()[0] ?? (await context.newPage());
      await page.goto(`${baseURL}/?file=${FIXTURE}`);
      await expect(page.getByRole('heading', { name: /Product Specification/ })).toBeVisible({
        timeout: 10_000,
      });
      expect(await page.evaluate(() => devicePixelRatio)).toBeCloseTo(zoom, 2);
      await page.mouse.move(2, 2);
      await page.waitForTimeout(500);
      // The bullet column beside the first list, in device pixels.
      const clip = await page.evaluate(() => {
        const li = document.querySelector('[data-doc-page] li')!;
        li.scrollIntoView({ block: 'center' });
        const r = li.getBoundingClientRect();
        const z = devicePixelRatio;
        return {
          x: Math.round((r.left - 28) * z),
          y: Math.round(r.top * z),
          width: Math.round(24 * z),
          height: Math.round(150 * z),
        };
      });
      await page.waitForTimeout(300);
      const reading = await textTops(page, '[data-doc-page]');
      const readingBullets = await page.screenshot({ clip });
      await pencil(page).click();
      await expect(page.locator('[data-live-editor] .cm-content')).toBeVisible();
      await page.mouse.move(2, 2);
      await page.waitForTimeout(500);
      const editing = await textTops(page, '[data-live-editor]');
      const shared = Object.keys(editing).filter((words) => words in reading);
      expect(shared.length).toBeGreaterThan(5);
      // A layout unit is 1/64 of a zoomed pixel; anything near one is drift.
      const drifted = shared
        .filter((words) => Math.abs(editing[words] - reading[words]) > 0.005)
        .map((words) => ({ words, reading: reading[words], editing: editing[words] }));
      expect(drifted, `drift at ${Math.round(zoom * 100)}%`).toEqual([]);
      expect(
        (await page.screenshot({ clip })).equals(readingBullets),
        `bullets at ${Math.round(zoom * 100)}%`,
      ).toBe(true);
    } finally {
      await context.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

/**
 * Every ordered pair of block kinds once, separated by a blank line (an
 * Eulerian walk; a list never follows a list of its own kind, which would
 * merge them), each block tagged k### so both views can find it.
 */
const BLOCK_WALK =
  'P MER MER HR MER H4 MER TABLE MER CODE MER Q MER OL MER UL MER H3 MER H2 MER P HR H4 HR TABLE HR CODE HR Q HR OL HR UL HR H3 HR H2 HR P H4 H4 TABLE H4 CODE H4 Q H4 OL H4 UL H4 H3 H4 H2 H4 P TABLE TABLE CODE TABLE Q TABLE OL TABLE UL TABLE H3 TABLE H2 TABLE P CODE CODE Q CODE OL CODE UL CODE H3 CODE H2 CODE P Q Q OL Q UL Q H3 Q H2 Q P OL UL OL H3 OL H2 OL P UL H3 UL H2 UL P H3 H3 H2 H3 P H2 H2 P P';

function blockPairsDoc(): string {
  const block = (kind: string, k: string, i: number): string[] => {
    switch (kind) {
      case 'P':
        return [`Para ${k} some words here.`];
      case 'H2':
        return [`## Head ${k}`];
      case 'H3':
        return [`### Head ${k}`];
      case 'H4':
        return [`#### Head ${k}`];
      case 'UL':
        return [`- Bullet ${k} one`, `- Bullet ${k}b two`];
      case 'OL':
        return [`1. Number ${k} one`, `2. Number ${k}b two`];
      case 'Q':
        return [`> Quote ${k} words.`];
      case 'CODE':
        return ['```', `Code ${k} line`, '```'];
      case 'TABLE':
        return ['| Col | Val |', '|-----|-----|', `| Cell ${k} | x |`];
      case 'HR':
        return ['---'];
      default:
        return ['```mermaid', 'flowchart LR', `    A${i}[${k}] --> B${i}[next]`, '```'];
    }
  };
  const out = ['# Block pairs', ''];
  BLOCK_WALK.split(' ').forEach((kind, i) => {
    out.push(...block(kind, `k${String(i).padStart(3, '0')}`, i), '');
  });
  // Blocks with no blank line between them.
  out.push(
    'Para k900 before a heading.',
    '## Head k901 straight after text',
    'Text k902 straight after a heading.',
    '### Head k903 straight after text',
    '- List k904 straight after a heading',
    '- two',
    '',
    'Text k905 before code.',
    '```',
    'Code k906 line',
    '```',
    'Text k907 straight after code.',
    '#### Head k908 here',
    'Body k909 straight after an h4.',
    '',
    '```',
    'Code k910 line',
    '```',
    '> Quote k911 straight after code.',
    '',
    'Setext k912 heading',
    '------------------',
    '',
    'Para k913 after a setext heading.',
    '',
    // Loose lists: one blank line anywhere in a list sets every item's text
    // as a paragraph, so every item takes paragraph spacing and line height.
    'Intro k914 to a loose list:',
    '',
    '- **One.** k915 first item, long enough to wrap onto a second line in the column at every prose size, so the line height of item text shows in the items below it.',
    '- **Two.** k916 second item.',
    '',
    '- **Three.** k917 after the only blank line.',
    '- [ ] Task k918 in the loose list',
    '',
    'Para k919 after the loose list.',
    '',
    '- Tight k920 parent',
    '  - Nested k921 loose',
    '',
    '  - Nested k922 second',
    '- Tight k923 again',
    '',
    'Para k924 between lists.',
    '',
    '1. Numbered k925 loose',
    '',
    '   Second k926 paragraph of the item.',
    '2. Numbered k927 next',
    '   - Inner k928 tight',
    '3. Numbered k929 last',
    '',
    '### Head k930 before a loose list',
    '- Loose k931 straight after a heading',
    '',
    '- Loose k932 second',
    '',
    'Para k933 between lists.',
    '',
    '- Parent k934 text',
    '',
    '  - Child k935 after a blank',
    '- Parent k936 next',
    '',
    'Para k937 between lists.',
    '',
    '- Before k938 a blank',
    '',
    '- Before k939 the marker',
    '<!-- @comment{"id":"loose-c1","text":"Note","author":"Tester","timestamp":"2026-01-01T00:00:00.000Z","anchor":"Marked"} -->',
    '- Marked k940 item, one list with the two above in the reading view',
    '',
    'Para k941 between lists.',
    '',
    // The parser strips an indented marker but keeps its line, blank.
    '- Item k942 before an indented marker',
    '  <!-- @comment{"id":"loose-c2","text":"Note","author":"Tester","timestamp":"2026-01-01T00:00:00.000Z","anchor":"Indented"} -->',
    '- Indented k943 marker above, loose like the rest',
    '- Item k944 last',
    '',
    'Para k945 between blocks.',
    '',
    '> - Quoted k946 loose list',
    '> - Quoted k947 second',
    '>',
    '> - Quoted k948 after the empty quote line',
    '',
    'Para k949 between quotes.',
    '',
    '> - Quoted k950 tight list',
    '> - Quoted k951 second',
    '',
    'Para k952 between lists.',
    '',
    // A heading as an item's text, in a loose list and nested under a
    // loose item, and in a tight list.
    '- Loose k953 item',
    '',
    '- Loose k954 item',
    '- ## Head k955 item',
    '- After k956 the heading',
    '',
    'Para k957 between lists.',
    '',
    '- Loose k958 outer',
    '',
    '  - ## Sub k959 heading',
    '  - Sub k960 after it',
    '',
    'Para k961 between lists.',
    '',
    '- Tight k962 item',
    '- ### Head k963 tight',
    '- Tight k964 after',
    '',
    'Para k965 straight before a heading item.',
    '- ## Head k966 after text',
    '- Tight k967 after',
    '',
    'Para k968 between lists.',
    '',
    // A quoted list: a nested item's line after a break, and a heading item.
    '> - Quoted k969 outer',
    '>   - Quoted k970 nested  ',
    '>     cont k971 line',
    '',
    'Para k972 between quotes.',
    '',
    '> - Quoted k973 plain',
    '> - ## Head k974 in a quote',
    '',
    'Para k975 between lists.',
    '',
    // A loose list's items that open with a fence, or with nothing, have no
    // paragraph on their first line. (Not tagged: the code in a list item,
    // which the editor does not indent to the item's text.)
    '- Loose k976 item',
    '',
    '- ```',
    '  fence code first',
    '  ```',
    '',
    '-',
    '',
    '- After k977 the empty item',
    '',
    'Para k978 between lists.',
    '',
    // A quote's empty lines between blocks of one item, one of them a fence.
    '> - Quoted k979 item',
    '>',
    '>   ```',
    '>   code in the item',
    '>   ```',
    '>',
    '>   After k980 the fence',
    '',
    'Para k981 at the end.',
    '',
  );
  return out.join('\n');
}

/**
 * HTML comments and quoted paragraphs, each line tagged k##. Comments sit
 * between paragraphs, beside each other, under a heading, against other
 * blocks with no blank line, and inside a quote and a sentence.
 */
const COMMENTS_AND_QUOTES = [
  '# Notes',
  '',
  'Alpha k01.',
  '',
  '<!-- note k02 -->',
  '',
  'Bravo k03.',
  '',
  '<!-- /answer k04 -->',
  '<!-- answer: How does it work k05 -->',
  'Charlie k06.',
  '<!-- straight after text k07 -->',
  '',
  '<!--',
  'first body line k08',
  '',
  'after a blank line k09',
  '-->',
  '',
  '> Quote first k10.',
  '>',
  '> Quote second k11.',
  '>',
  '> Quote third k12.',
  '<!-- straight after a quote k13 -->',
  '> Quote again k14.',
  '',
  '## Head k15',
  '',
  '<!--',
  'under a heading k16',
  '-->',
  '',
  'Delta k17.',
  '',
  '> In a quote <!-- inline k18 --> here.',
  '>',
  '> <!-- quoted k19 -->',
  '',
  'Text with <!-- inline k20 --> inside.',
  '',
  '- item k21',
  '',
  '<!-- after a list k22 -->',
  '```',
  'code k23',
  '```',
  '<!-- after code k24 -->',
  '',
  'Last k25.',
  '',
].join('\n');

/** Where each k## tag is drawn, and the type it is set in. */
async function taggedRuns(page: Page, root: string) {
  return page.evaluate((sel) => {
    const out: Record<string, { top: number; left: number; type: string[] }> = {};
    const base = document.querySelector('[data-doc-page]')!.getBoundingClientRect();
    const walk = document.createTreeWalker(document.querySelector(sel)!, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      // One text node can hold several tags (a comment body spanning lines).
      for (const m of (n.textContent ?? '').matchAll(/k\d\d/g)) {
        if (m[0] in out) continue;
        const range = document.createRange();
        range.setStart(n, m.index);
        range.setEnd(n, m.index + 1);
        // The last: WebKit also gives a word that starts a wrapped line an
        // empty box at the end of the line above.
        const r = [...range.getClientRects()].at(-1) ?? range.getBoundingClientRect();
        const cs = getComputedStyle(n.parentElement!);
        out[m[0]] = {
          top: r.top - base.top,
          left: r.left - base.left,
          type: [
            cs.fontFamily,
            cs.fontSize,
            cs.fontStyle,
            cs.fontWeight,
            cs.color,
            cs.fontVariantLigatures,
          ],
        };
      }
    }
    return out;
  }, root);
}

for (const proseSize of ['small', 'default', 'large'] as const) {
  test(`HTML comments and quoted paragraphs do not move or restyle (${proseSize} prose)`, async ({
    page,
    browserName,
  }) => {
    writeFileSync(FIXTURE, COMMENTS_AND_QUOTES);
    await resetTestAppState(page, { enableEditMode: true, proseSize });
    await page.setViewportSize({ width: 1440, height: 4000 });
    await page.goto(`/?file=${FIXTURE}`);
    await expect(page.getByRole('heading', { name: 'Notes' })).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    const reading = await taggedRuns(page, '[data-doc-page]');
    expect(Object.keys(reading)).toHaveLength(25);
    await pencil(page).click();
    await expect(editor(page)).toBeVisible();
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.waitForTimeout(500);
    const editing = await taggedRuns(page, '[data-live-editor]');
    // Chromium reports sub-pixel lefts and the two views agree within one
    // layout unit (0.02px). WebKit snaps a glyph run to whole pixels, so that
    // same 0.02px can land either side of a pixel boundary and read as 1px.
    const leftTolerance = browserName === 'webkit' ? 1 : 0.5;
    const moved = Object.keys(reading).filter(
      (k) =>
        !editing[k] ||
        Math.abs(editing[k].top - reading[k].top) > 0.5 ||
        Math.abs(editing[k].left - reading[k].left) > leftTolerance,
    );
    expect(moved.map((k) => ({ k, reading: reading[k], editing: editing[k] }))).toEqual([]);
    // Family, size, style, weight, colour and ligatures of every comment.
    const comments = ['02', '04', '05', '07', '08', '09', '13', '16', '18', '19', '20', '22', '24'];
    for (const k of comments.map((n) => `k${n}`))
      expect(editing[k].type, k).toEqual(reading[k].type);

    // The caret's line keeps its font and height, on a comment and on the
    // `>` between two quoted paragraphs.
    const lines = editor(page).locator('.cm-line');
    const boxes = () =>
      lines.evaluateAll((els) =>
        els.map((el) => {
          const r = el.getBoundingClientRect();
          return [r.top, r.height];
        }),
      );
    const before = await boxes();
    await lines.filter({ hasText: 'note k02' }).click();
    expect(await boxes()).toEqual(before);
    const gap = editor(page).locator('.cm-md-quote-gap').first();
    const box = (await gap.boundingBox())!;
    await page.mouse.click(box.x + 40, box.y + box.height / 2);
    await expect(editor(page).locator('.cm-md-quote-gap .cm-md-mark-quote')).toHaveText('>');
    expect(await boxes()).toEqual(before);
  });
}

test('a `>` line beside a review marker is not a paragraph margin', async ({ page }) => {
  // The reading view strips the marker, so the quote holds one paragraph and
  // the `>` is no gap between two.
  const marker =
    '<!-- @comment{"id":"q1","text":"note","author":"A","timestamp":"2026-01-01T00:00:00.000Z","anchor":"Quote only"} -->';
  writeFileSync(FIXTURE, `# Notes\n\n> Quote only k01.\n>\n> ${marker}\n\nAfter k02.\n`);
  await page.goto(`/?file=${FIXTURE}`);
  await expect(page.getByRole('heading', { name: 'Notes' })).toBeVisible();
  await pencil(page).click();
  await expect(editor(page)).toBeVisible();
  await expect(editor(page).locator('.cm-md-quote')).not.toHaveCount(0);
  await expect(editor(page).locator('.cm-md-quote-gap')).toHaveCount(0);
});

test('a line opened between quoted paragraphs is full height before it is typed in', async ({
  page,
}) => {
  writeFileSync(FIXTURE, '# Notes\n\n> Quote first.\n>\n> Quote second.\n');
  await page.goto(`/?file=${FIXTURE}`);
  await expect(page.getByRole('heading', { name: 'Notes' })).toBeVisible();
  await pencil(page).click();
  await editor(page).locator('.cm-line', { hasText: 'Quote first.' }).click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  const second = async () => (await phraseAt(page, '[data-live-editor]', 'Quote second.'))!.top;
  const opened = await second();
  await page.keyboard.type('x');
  expect(await second()).toBe(opened);
});

test('Enter at the end of a quote moves nothing below on the first keystroke', async ({ page }) => {
  writeFileSync(FIXTURE, '# Notes\n\n> Alpha k01.\n\nAfter k02.\n');
  await page.goto(`/?file=${FIXTURE}`);
  await expect(page.getByRole('heading', { name: 'Notes' })).toBeVisible();
  await pencil(page).click();
  await editor(page).locator('.cm-line', { hasText: 'Alpha k01.' }).click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  const after = async () => (await phraseAt(page, '[data-live-editor]', 'After k02.'))!.top;
  const opened = await after();
  await page.keyboard.type('x');
  expect(await after()).toBe(opened);
  await page.keyboard.type('yz');
  expect(await after()).toBe(opened);
});

/**
 * Comment and quote layouts the reading view spaces on its own terms: each
 * case opened in both views at every prose size, every k## tag at the same
 * place, and each comment's tag set in the same type.
 */
/** Text that has to wrap, whatever the prose size. */
const RUN_ON =
  'and it runs on past the end of the column, so that it has to wrap onto another line, where the words should hang under the text above them and not under the bullet at all';

interface LayoutCase {
  name: string;
  doc: string;
  comments: string[];
  /** Settings beyond edit mode and the prose size. */
  settings?: Record<string, unknown>;
  /** Words in comments the reading view hides: neither view shows them. */
  hidden?: string[];
}

const COMMENT_QUOTE_CASES: LayoutCase[] = [
  {
    // The reading view strips the marker and keeps one paragraph gap.
    name: 'a quoted review marker between two quoted paragraphs',
    doc: [
      '# Notes',
      '',
      '> Alpha k01.',
      '>',
      '> <!-- @comment{"id":"qm1","text":"note","author":"A","timestamp":"2026-01-01T00:00:00.000Z","anchor":"Bravo k02."} -->',
      '>',
      '> Bravo k02.',
      '',
      'After k03.',
      '',
    ].join('\n'),
    comments: [],
  },
  {
    name: 'a comment directly between two quoted paragraphs',
    doc: [
      '# Notes',
      '',
      '> Alpha k01.',
      '> <!-- note k02 -->',
      '> Bravo k03.',
      '',
      'After k04.',
      '',
    ].join('\n'),
    comments: ['k02'],
  },
  {
    name: 'a list followed directly by a comment',
    doc: ['# Notes', '', '- Item k01', '<!-- note k02 -->', '', 'After k03.', ''].join('\n'),
    comments: ['k02'],
  },
  {
    name: 'a comment over several lines inside a quote',
    doc: [
      '# Notes',
      '',
      '> Alpha k01.',
      '>',
      '> <!--',
      '> body k02',
      '> more k03',
      '> -->',
      '>',
      '> Bravo k04.',
      '',
      'After k05.',
      '',
    ].join('\n'),
    comments: ['k02', 'k03'],
  },
];

/**
 * Comments the reading view hides (#379): a hidden prefix's directive, an
 * empty `<!-- -->`, or every comment with Render HTML comments off. Edit mode
 * hides the same ones, in the same space, until the caret reaches one.
 */
const HIDDEN_COMMENT_CASES: LayoutCase[] = [
  {
    name: 'comments with Render HTML comments off',
    doc: [
      '# Notes',
      '',
      'Alpha k01.',
      '',
      '<!-- note zzone -->',
      '',
      'Bravo k02 <!-- aside zztwo --> and k03.',
      '',
      '<!--',
      'a longer zzthree',
      'over lines',
      '-->',
      '',
      '> Quote k04.',
      '>',
      '> <!-- quoted zzfour -->',
      '>',
      '> Quote k05.',
      '',
      'After k06.',
      '',
    ].join('\n'),
    comments: [],
    settings: { renderHtmlComments: false },
    hidden: ['zzone', 'zztwo', 'zzthree', 'zzfour'],
  },
  {
    name: 'hidden directives between paragraphs, with blank lines and without',
    doc: [
      '<!-- markdownlint-disable MD013 zzone -->',
      '',
      '# Notes',
      '',
      'Alpha k01.',
      '',
      '<!-- markdownlint-disable MD041 zztwo -->',
      '',
      'Bravo k02.',
      '<!-- prettier-ignore zzthree -->',
      'Charlie k03.',
      '',
      '<!-- note k04 -->',
      '<!-- prettier-ignore zzfour -->',
      '',
      'After k05.',
      '',
    ].join('\n'),
    comments: ['k04'],
    hidden: ['zzone', 'zztwo', 'zzthree', 'zzfour'],
  },
  {
    name: 'hidden directives inside a line of text and a heading',
    doc: [
      '# Notes',
      '',
      '## Setup k01 <!-- omit from toc -->',
      '',
      'Alpha k02 <!-- vale off --> bravo k03.',
      'Charlie k04 <!-- vale on -->',
      'Delta k05.',
      '',
      '### <!-- prettier-ignore --> Echo k06',
      '',
      'Foxtrot<!-- vale off --> golf k07.',
      '',
      'After k08.',
      '',
    ].join('\n'),
    comments: [],
    hidden: ['vale', 'omit', 'prettier'],
  },
  {
    name: 'an empty comment between two lists',
    doc: [
      '# Notes',
      '',
      '- Alpha k01',
      '- Bravo k02',
      '',
      '<!-- -->',
      '',
      '- Charlie k03',
      '- Delta k04',
      '<!-- -->',
      '- Echo k05',
      '',
      'After k06.',
      '',
    ].join('\n'),
    comments: [],
    hidden: ['<!--'],
  },
  {
    name: 'a hidden directive inside a quote',
    doc: [
      '# Notes',
      '',
      '> Alpha k01.',
      '>',
      '> <!-- markdownlint-disable zzone -->',
      '>',
      '> Bravo k02.',
      '',
      '> Charlie k03.',
      '> <!-- prettier-ignore zztwo -->',
      '> Delta k04.',
      '',
      '> <!-- markdownlint-disable zzthree -->',
      '> Echo k05.',
      '> <!-- vale on zzfour -->',
      '',
      'After k06.',
      '',
    ].join('\n'),
    comments: [],
    hidden: ['zzone', 'zztwo', 'zzthree', 'zzfour'],
  },
];

/**
 * Blocks inside blocks. The reading view nests boxes; the editor has one flat
 * run of lines, so each line of a nested block is set in to where its box
 * would be, its source indent hidden, and every gap is worked out from what
 * the block is in. `comments` are the tags whose type is compared too.
 */
const NESTED_BLOCK_CASES: LayoutCase[] = [
  {
    name: 'code in list items',
    doc: [
      '# Notes',
      '',
      '1. Tight k01',
      '   ```js',
      '   const k02 = 1;',
      '',
      '     indented k03;',
      '   ```',
      '2. After k04',
      '',
      '- Loose k05',
      '',
      '  ```',
      '  code k06',
      '  ```',
      '',
      '  Later text k07.',
      '',
      '- Two k08',
      '  ```',
      '  code k09',
      '  ```',
      '  ```',
      '  code k10',
      '  ```',
      '',
      'Between k11.',
      '',
      '- Outer k12',
      '  - Inner k13',
      '    ```',
      '    code k14',
      '    ```',
      '  - Next k15',
      '',
      '1. Last k16',
      '   ```',
      '   code k17',
      '   ```',
      '',
      'End k18.',
      '',
    ].join('\n'),
    comments: ['k02', 'k03', 'k06', 'k14'],
  },
  {
    name: 'code in quotes',
    doc: [
      '# Notes',
      '',
      '> Lead k01.',
      '>',
      '> ```js',
      '> const k02 = 1;',
      '>',
      '>   indented k03;',
      '> ```',
      '>',
      '> Tail k04.',
      '',
      '> ```',
      '> only k05',
      '> ```',
      '',
      'Between k06.',
      '',
      '> Tight k07.',
      '> ```',
      '> code k08',
      '> ```',
      '> Under k09.',
      '',
      '- Item k10',
      '',
      '  > Said k11.',
      '  >',
      '  > ```',
      '  > code k12',
      '  > ```',
      '',
      'End k13.',
      '',
    ].join('\n'),
    comments: ['k02', 'k05', 'k12'],
  },
  {
    name: 'quotes in list items',
    doc: [
      '# Notes',
      '',
      '- Item k01',
      `  > Said k02 ${RUN_ON} k03`,
      '- Next k04',
      '',
      '1. Loose k05',
      '',
      '   > Said k06.',
      '   >',
      '   > More k07.',
      '',
      '2. Outer k08',
      '   - Inner k09',
      '',
      '     > Deep k10.',
      '',
      '- > Opens k11.',
      '- Plain k12',
      '',
      'End k13.',
      '',
    ].join('\n'),
    comments: ['k02', 'k06', 'k10', 'k11'],
  },
  {
    name: 'lists, headings and rules in quotes',
    doc: [
      '# Notes',
      '',
      '> Lead k01:',
      '>',
      '> - One k02',
      '> - Two k03',
      '>   - Inner k04',
      '>',
      '> Tail k05.',
      '',
      '> Tight k06:',
      '> - One k07',
      '> - Two k08',
      '',
      '> 1. Loose k09',
      '>',
      '> 2. Two k10',
      '>',
      '> After **bold k11**.',
      '',
      '> ### Head k12',
      '>',
      '> Text k13.',
      '> ## Head k14',
      '>',
      '> - One k15',
      '>',
      '> ---',
      '>',
      '> Text k16.',
      '',
      'End k17.',
      '',
    ].join('\n'),
    comments: ['k11', 'k12', 'k14'],
  },
  {
    // The reading view sets an h5 and an h6 as body text with tighter
    // tracking, and no margins.
    name: 'level 5 and 6 headings',
    doc: [
      '# Notes',
      '',
      'Text k01.',
      '',
      '##### Five k02',
      '',
      'Text k03.',
      '###### Six k04',
      'Text k05.',
      '',
      '## Two k06',
      '',
      `##### Five k07 ${RUN_ON} k08`,
      '',
      '- Item k09',
      '',
      '###### Six k10',
      '',
      '```',
      'code k11',
      '```',
      '##### Five `chip` k12',
      '###### Six k13',
      '',
      '> ##### Five k14',
      '>',
      '> Text k15.',
      '',
      '- ##### Five k16',
      '- Item k17',
      '',
      'End k18.',
      '',
    ].join('\n'),
    comments: ['k02', 'k04', 'k07', 'k14', 'k16'],
  },
  {
    // The code itself has no tag: WebKit draws its text a pixel off there.
    name: 'code that opens list items',
    doc: [
      '# Notes',
      '',
      '#### Head k01',
      '',
      '- ```',
      '  code',
      '  ```',
      '- Tight k02',
      '- ```',
      '  code',
      '  ```',
      '  Under k03.',
      '- Outer k04',
      '  - ```',
      '    code',
      '    ```',
      '  - Inner k05',
      '',
      '1. Loose k06',
      '',
      '2. ```',
      '   code',
      '   ```',
      '',
      '   Later k07.',
      '',
      '> Said k08.',
      '> - ```',
      '>   code',
      '>   ```',
      '> - ```',
      '>   code',
      '>   ```',
      '',
      'Text k09.',
      '- ```',
      '  code',
      '  ```',
      '',
      '#### Head k10',
      '',
      '- > Quote k11',
      '',
      'End k12.',
      '',
    ].join('\n'),
    comments: [],
  },
  {
    name: 'blocks touching inside a quote',
    doc: [
      '# Notes',
      '',
      '> ```',
      '> code k01',
      '> ```',
      '> ```',
      '> code k02',
      '> ```',
      '> ---',
      '> Text k03.',
      '',
      '> ```',
      '> code k04',
      '> ```',
      '> > Deeper.',
      '>',
      '> Back k05.',
      '',
      '> - Item k06',
      '>   ```',
      '>   code k07',
      '>   ```',
      '> - Next k08',
      '> ```',
      '> code k09',
      '> ```',
      '',
      'End k10.',
      '',
    ].join('\n'),
    comments: ['k01', 'k07'],
  },
  {
    name: 'comments beside other blocks in a quote',
    doc: [
      '# Notes',
      '',
      '> - Alpha k01',
      '> <!-- note k02 -->',
      '>',
      '> ### Head k03',
      '> <!-- note k04 -->',
      '> ```',
      '> code k05',
      '> ```',
      '> <!-- note k06 -->',
      '> - Item k07',
      '>',
      '> <!-- note k08 -->',
      '>',
      '> - Item k09',
      '',
      'End k10.',
      '',
    ].join('\n'),
    comments: ['k02', 'k04', 'k06', 'k08'],
  },
  {
    name: 'blocks straight under a list',
    doc: [
      '# Notes',
      '',
      '- One k01',
      '- Two k02',
      '## Head k03',
      '',
      '- One k04',
      '```',
      'code k05',
      '```',
      '- One k06',
      '  - Inner k07',
      '> Quote k08.',
      '',
      '1. One k09',
      '### Head k10',
      '',
      '- One k11',
      '',
      '  Later k12.',
      '#### Head k13',
      '',
      '- ```',
      '  code',
      '  ```',
      '',
      '  Later k14.',
      '## Head k15',
      '',
      'End k16.',
      '',
    ].join('\n'),
    comments: [],
  },
];

const SOURCE_SPACING_CASES: LayoutCase[] = [
  {
    name: 'a list set in by a space or three',
    doc: [
      '# Notes',
      '',
      ' - One k01',
      ' - Two k02',
      '',
      'Between k03.',
      '',
      '  1. One k04',
      '  2. Two k05',
      '     - Inner k06',
      '',
      '   * Loose k07',
      '',
      '   * Loose k08',
      '',
      'End k09.',
      '',
    ].join('\n'),
    comments: [],
  },
  {
    name: 'several blank lines in a row',
    doc: [
      '# Notes',
      '',
      '',
      'Text k01.',
      '',
      '',
      '',
      '## Head k02',
      '',
      '',
      'Text k03.',
      '',
      '',
      '- Item k04',
      '- Item k05',
      '',
      '',
      '### Head k06',
      '',
      '',
      '```',
      'code k07',
      '```',
      '',
      '',
      '',
      '> Quote k08.',
      '',
      '',
      '## Head k09',
      '',
      '',
      '',
      '### Head k10',
      '',
      '',
      '---',
      '',
      '',
      '#### Head k11',
      '',
      'End k12.',
      '',
    ].join('\n'),
    comments: ['k07'],
  },
  {
    name: 'a list of another kind straight under the last one',
    doc: [
      '# Notes',
      '',
      '- Dash k01',
      '- Dash k02',
      '1. First k03',
      '2. Second k04',
      '- Dash k05',
      '* Star k06',
      '',
      '- Outer k07',
      '  - Inner k08',
      '  1. First k09',
      '- Outer k10',
      '',
      'End k11.',
      '',
    ].join('\n'),
    comments: [],
  },
  {
    name: 'inline code over a line break, with line breaks kept',
    doc: [
      '# Notes',
      '',
      'Run k01 `npm k02 run',
      'test k03` and k04 wait',
      'for it k05.',
      '',
      '- Run k06 `npm k07 run',
      '  test k08` and k09 wait',
      '',
      '> Run k10 `npm k11 run',
      '> test k12` and k13 wait',
      '',
      'End k14.',
      '',
    ].join('\n'),
    comments: ['k03', 'k08', 'k12'],
    settings: { keepLineBreaks: true },
  },
  {
    // The curly quotes are drawn once, at the paragraph's ends.
    name: 'quoted text whose marks run over a line break',
    doc: [
      '# Notes',
      '',
      '> Run k01 `npm k02 run',
      '> test k03` and k04 wait.',
      '',
      '> Some k05 **bold k06',
      '> text k07** and k08 more.',
      '',
      '> Code k09 `alone k10',
      '> `',
      '',
      '> See k11 [the k12 link',
      '> text k13](https://example.com) and k14 more.',
      '',
      '> Last k15 quote.',
      '',
      'End k16.',
      '',
    ].join('\n'),
    comments: ['k03', 'k07'],
  },
  {
    // An address breaks across rows as a link does, not as a word.
    name: 'bare web addresses',
    doc: [
      '# Notes',
      '',
      `See k01 https://example.com/k02/${'long-path/'.repeat(16)}k03 and k04.`,
      '',
      `- See k05 www.example.com/k06/${'long-path/'.repeat(16)}k07 and k08.`,
      '',
      'Mail someone@example.com k09.',
      '',
    ].join('\n'),
    comments: ['k02', 'k06'],
  },
];

for (const { name, doc, comments, settings, hidden } of [
  ...COMMENT_QUOTE_CASES,
  ...HIDDEN_COMMENT_CASES,
  ...NESTED_BLOCK_CASES,
  ...SOURCE_SPACING_CASES,
]) {
  test(`${name} moves nothing on the switch`, async ({ page, browserName }) => {
    const leftTolerance = browserName === 'webkit' ? 1 : 0.5;
    for (const proseSize of ['small', 'default', 'large'] as const) {
      writeFileSync(FIXTURE, doc);
      await resetTestAppState(page, { enableEditMode: true, proseSize, ...settings });
      await page.setViewportSize({ width: 1440, height: 1600 });
      await page.goto(`/?file=${FIXTURE}`);
      await expect(page.getByRole('heading', { name: 'Notes' })).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      const reading = await taggedRuns(page, '[data-doc-page]');
      // Every tag in the file is drawn, so none escapes the comparison.
      expect(Object.keys(reading).sort(), proseSize).toEqual(
        [...new Set(doc.match(/k\d\d/g))].sort(),
      );
      for (const word of hidden ?? [])
        await expect(page.locator('[data-doc-page]')).not.toContainText(word);
      await pencil(page).click();
      await expect(editor(page)).toBeVisible();
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await page.waitForTimeout(500);
      const editing = await taggedRuns(page, '[data-live-editor]');
      const moved = Object.keys(reading).filter(
        (k) =>
          !editing[k] ||
          Math.abs(editing[k].top - reading[k].top) > 0.5 ||
          Math.abs(editing[k].left - reading[k].left) > leftTolerance,
      );
      expect(
        moved.map((k) => ({ k, reading: reading[k], editing: editing[k] })),
        proseSize,
      ).toEqual([]);
      for (const k of comments)
        expect(editing[k].type, `${k} ${proseSize}`).toEqual(reading[k].type);
      for (const word of hidden ?? []) await expect(editor(page)).not.toContainText(word);
    }
  });
}

// A newline inside inline code draws as a space in both views, even with
// line breaks kept, so Enter there has to close the code and open it again.
test('Enter and Delete in inline code with line breaks kept', async ({ page }) => {
  writeFileSync(FIXTURE, '# Notes\n\nRun `alphabravo` now.\n\nThen `charlie\ndelta` too.\n');
  await resetTestAppState(page, { enableEditMode: true, keepLineBreaks: true });
  await page.goto(`/?file=${FIXTURE}`);
  await expect(page.getByRole('heading', { name: 'Notes' })).toBeVisible();
  await pencil(page).click();
  await expect(editor(page)).toBeVisible();
  const line = (text: string) => editor(page).locator('.cm-line', { hasText: text }).first();
  // The line break in the code draws as a space, on one line.
  await expect(line('charlie')).toContainText('charlie delta');
  await line('alphabravo').click();
  await page.keyboard.press('Home');
  // One press more than the letters: the hidden mark takes one.
  for (let i = 0; i <= 'Run alpha'.length; i++) await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Enter');
  await page.keyboard.type('x');
  await expect.poll(() => readFileSync(FIXTURE, 'utf-8')).toContain('Run `alpha`\n`xbravo` now.\n');
  await line('charlie').click();
  await page.keyboard.press('Home');
  for (let i = 0; i <= 'Then charlie'.length; i++) await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Delete');
  await expect.poll(() => readFileSync(FIXTURE, 'utf-8')).toContain('Then `charliedelta` too.\n');
});

// The four causes behind most of the shifting on real documents: the
// frontmatter box, the wrapped lines of nested list items, code lines longer
// than the column, and inline code in a quote. A tag sits at the start and
// the end of each long run, so a line that wraps elsewhere shows.
const LONG_CODE = `const result = await fetchEverything({ ${Array.from({ length: 16 }, (_, i) => `option${i}: 'value ${i}'`).join(', ')} });`;
const LAYOUT_DOC = [
  '---',
  'name: k01',
  `description: Words k02 ${RUN_ON}, ${RUN_ON} k03`,
  'tags:',
  '  - k04',
  '',
  'owner: k05',
  '---',
  '',
  '# Notes',
  '',
  `- Top k06 ${RUN_ON} k07`,
  `  - Second k08 ${RUN_ON} k09`,
  `    - Third k10 ${RUN_ON} k11`,
  `      - Fourth k12 ${RUN_ON} k13`,
  `        - Level 5`,
  `          - Level 6`,
  `            - Level 7`,
  `              - Level 8 k35 ${RUN_ON} k36`,
  `  - Back k14 ${RUN_ON} k15`,
  '',
  '1. One k16',
  `   1. Inner k17 ${RUN_ON} k18`,
  '2. Two',
  `   - [ ] Task k19 ${RUN_ON} k20`,
  '',
  `> - Quoted k21 ${RUN_ON} k22`,
  `>   - Nested k23 ${RUN_ON} k24`,
  '',
  `- Loose k25 ${RUN_ON} k26`,
  '',
  `  - Inside k27 ${RUN_ON} k28`,
  '',
  '```js',
  '// k29',
  LONG_CODE,
  '',
  '// k30',
  '```',
  '',
  `> A \`quoted\` chip k31 ${RUN_ON} k32`,
  '',
  '#### Heading with `code` k33',
  '',
  'Last k34.',
  '',
].join('\n');

for (const proseSize of ['small', 'default', 'large'] as const) {
  test(`frontmatter, nested lists, long code and code in a quote move nothing (${proseSize} prose)`, async ({
    page,
    browserName,
  }) => {
    writeFileSync(FIXTURE, LAYOUT_DOC);
    await resetTestAppState(page, { enableEditMode: true, proseSize });
    await page.setViewportSize({ width: 1280, height: 4000 });
    await page.goto(`/?file=${FIXTURE}`);
    await expect(page.getByRole('heading', { name: 'Notes' })).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    const reading = await taggedRuns(page, '[data-doc-page]');
    expect(Object.keys(reading)).toHaveLength(36);
    await pencil(page).click();
    await expect(editor(page)).toBeVisible();
    await page.waitForTimeout(500);
    const editing = await taggedRuns(page, '[data-live-editor]');
    // WebKit snaps a rendered list item's box before placing its text.
    const leftTolerance = browserName === 'webkit' ? 1 : 0.5;
    const moved = Object.keys(reading).flatMap((k) => {
      if (!editing[k]) return [`${k} missing`];
      const down = editing[k].top - reading[k].top;
      const right = editing[k].left - reading[k].left;
      return Math.abs(down) > 0.5 || Math.abs(right) > leftTolerance
        ? [`${k} down ${down.toFixed(2)} right ${right.toFixed(2)}`]
        : [];
    });
    expect(moved).toEqual([]);
    for (const k of ['k01', 'k03', 'k05']) expect(editing[k].type, k).toEqual(reading[k].type);
  });
}

test('a caret put in frontmatter shows its fences and moves nothing', async ({ page }) => {
  writeFileSync(FIXTURE, '---\ntitle: One\nstatus: draft\n---\n\n# Notes\n\nText.\n');
  await page.goto(`/?file=${FIXTURE}`);
  await expect(page.getByRole('heading', { name: 'Notes' })).toBeVisible();
  await pencil(page).click();
  const fence = editor(page).locator('.cm-md-frontmatter-open');
  await expect(fence).toHaveClass(/cm-md-frontmatter-fence-hidden/);
  // The opening caret is on the first field, not on the hidden fence.
  const caretOnFirstField = () =>
    page.evaluate(() => {
      const c = document.querySelector('.cm-cursor-primary')!.getBoundingClientRect();
      const l = document.querySelectorAll('.cm-line')[1].getBoundingClientRect();
      return c.top >= l.top - 3 && c.bottom <= l.bottom + 3;
    });
  await expect.poll(caretOnFirstField).toBe(true);
  const tops = () =>
    editor(page)
      .locator('.cm-line')
      .evaluateAll((ls) => ls.map((l) => l.getBoundingClientRect().top));
  const before = await tops();
  await editor(page).locator('.cm-line', { hasText: 'status: draft' }).click();
  await expect(fence).not.toHaveClass(/cm-md-frontmatter-fence-hidden/);
  expect(await tops()).toEqual(before);
  await page.keyboard.press('End');
  await page.keyboard.type('ed');
  await page.keyboard.press('Enter');
  await page.keyboard.type('owner: me');
  await expect
    .poll(() => readFileSync(FIXTURE, 'utf-8'))
    .toContain('---\ntitle: One\nstatus: drafted\nowner: me\n---\n\n# Notes');
});

test('deleting back from text under the frontmatter shows its hidden fence and saves nothing', async ({
  page,
}) => {
  const doc = '---\ntitle: One\n---\nBody text.\n\n# Notes\n';
  writeFileSync(FIXTURE, doc);
  await page.goto(`/?file=${FIXTURE}`);
  await expect(page.getByRole('heading', { name: 'Notes' })).toBeVisible();
  await pencil(page).click();
  const fence = editor(page).locator('.cm-md-frontmatter-close');
  const body = editor(page).locator('.cm-line', { hasText: 'Body text.' });
  await body.click();
  await page.keyboard.press('Home');
  // Backspace joins nothing onto frontmatter; a word delete goes to the fence.
  await page.keyboard.press('Backspace');
  await expect(fence).toHaveClass(/cm-md-frontmatter-fence-hidden/);
  await page.keyboard.press(process.platform === 'darwin' ? 'Alt+Backspace' : 'Control+Backspace');
  await expect(fence).not.toHaveClass(/cm-md-frontmatter-fence-hidden/);
  // Something to save: the only change that reaches the file.
  await body.click();
  await page.keyboard.press('End');
  await page.keyboard.type(' More.');
  await expect
    .poll(() => readFileSync(FIXTURE, 'utf-8'))
    .toBe(doc.replace('Body text.', 'Body text. More.'));
});

test('a code line longer than the column scrolls in edit mode, and the caret stays in view', async ({
  page,
}) => {
  writeFileSync(
    FIXTURE,
    `# Notes\n\n\`\`\`js\nshort();\n  ${LONG_CODE}\n\`\`\`\n\nBetween.\n\n\`\`\`js\n${LONG_CODE}\n\`\`\`\n`,
  );
  await page.setViewportSize({ width: 1100, height: 900 });
  await page.goto(`/?file=${FIXTURE}`);
  await expect(page.getByRole('heading', { name: 'Notes' })).toBeVisible();
  await pencil(page).click();
  const boxes = editor(page).locator('.cm-md-code-scroll');
  await expect(boxes).toHaveCount(2);
  const at = () =>
    page.evaluate(() => {
      const [a, b] = document.querySelectorAll('.cm-md-code-scroll');
      const caret = document.querySelector('.cm-cursor-primary')?.getBoundingClientRect();
      const box = a.getBoundingClientRect();
      return {
        first: a.scrollLeft,
        second: b.scrollLeft,
        caret: caret?.left ?? NaN,
        inView: !!caret && caret.left >= box.left && caret.left <= box.right + 1,
      };
    });
  await editor(page).locator('.cm-line', { hasText: 'short();' }).click();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('End');
  await expect.poll(async () => (await at()).first).toBeGreaterThan(100);
  await expect.poll(async () => (await at()).inView).toBe(true);
  expect((await at()).second).toBe(0);
  await page.keyboard.type('//end');
  await expect.poll(() => readFileSync(FIXTURE, 'utf-8')).toContain(`${LONG_CODE}//end\n`);
  await expect.poll(async () => (await at()).inView).toBe(true);
  // A scroll by hand carries the drawn caret with the text.
  const before = await at();
  await boxes.first().evaluate((el) => (el.scrollLeft -= 60));
  await expect.poll(async () => Math.round((await at()).caret - before.caret)).toBe(60);
  // Selected from the start, now scrolled out of sight: the comment form
  // stays on the page, not over the sidebar.
  await page.keyboard.press('Shift+Home');
  await page.keyboard.press('End');
  await page.keyboard.press('Home');
  await expect.poll(async () => (await at()).first).toBe(0);
  await page.keyboard.press('Shift+End');
  const form = page.locator('[data-comment-form]');
  await expect(form).toBeVisible();
  const page0 = await page.locator('[data-doc-page]').boundingBox();
  await expect.poll(async () => (await form.boundingBox())!.x).toBeGreaterThanOrEqual(page0!.x);
  // Home went to the indent's end first, so the two spaces are not selected.
  expect(await page.evaluate(() => getSelection()!.toString())).toBe(`${LONG_CODE}//end`);
});

test('a tall code block keeps its sideways scroll once its longest line is far away', async ({
  page,
}) => {
  const tabbed = `\t${LONG_CODE.replaceAll(' ', '\t')}`;
  const short = Array.from({ length: 300 }, (_, i) => `line${i}();`);
  writeFileSync(FIXTURE, ['# Notes', '', '```js', tabbed, ...short, '```', ''].join('\n'));
  await page.goto(`/?file=${FIXTURE}`);
  await expect(page.getByRole('heading', { name: 'Notes' })).toBeVisible();
  await pencil(page).click();
  const box = editor(page).locator('.cm-md-code-scroll');
  // To the far right, past what the box's own width holds without that line.
  const left = await box.evaluate((el) => ((el.scrollLeft = 1e6), el.scrollLeft));
  expect(left).toBeGreaterThan(300);
  await expect(editor(page)).toContainText('option0');
  // From the editor, not the block: the block's element is redrawn on the way.
  const scrollPage = (to: number) =>
    editor(page).evaluate((el, top) => {
      let up = el.parentElement!;
      while (up.scrollHeight <= up.clientHeight || getComputedStyle(up).overflowY === 'visible')
        up = up.parentElement!;
      // Not smoothly: WebKit lets an unfinished scroll override the next.
      up.scrollTo({ top, behavior: 'instant' });
    }, to);
  await scrollPage(5000);
  await expect(editor(page)).not.toContainText('option0');
  await expect.poll(() => box.evaluate((el) => el.scrollLeft)).toBeGreaterThan(left - 80);
  await scrollPage(0);
  await expect(editor(page)).toContainText('option0');
  await expect.poll(() => box.evaluate((el) => el.scrollLeft)).toBe(left);
});

test("the caret shows in the margin after a new heading's hashes, and not there from scrolled-off code", async ({
  page,
}) => {
  writeFileSync(FIXTURE, `# Notes\n\n## Part\n\n\`\`\`js\n${LONG_CODE}\n\`\`\`\n`);
  await page.goto(`/?file=${FIXTURE}`);
  await expect(page.getByRole('heading', { name: 'Notes' })).toBeVisible();
  await pencil(page).click();
  // How far left of its column the caret's layer draws, and where the caret is.
  const layer = () =>
    page.evaluate(() => {
      const caret = document.querySelector('.cm-cursor-primary')!;
      const clip = getComputedStyle(caret.parentElement!).clipPath.match(/-?[\d.]+/g)!;
      const column = document.querySelector('.cm-content')!.getBoundingClientRect().left;
      const offset = caret.getBoundingClientRect().left - column;
      return { offset, shown: offset >= Number(clip.at(-1)) };
    });
  await editor(page).locator('.cm-line', { hasText: 'Part' }).click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('##');
  await expect.poll(async () => (await layer()).offset).toBeLessThan(-5);
  expect((await layer()).shown).toBe(true);
  // The code's start scrolled off to the left: the caret there is cut.
  await editor(page)
    .locator('.cm-line', { hasText: 'option0' })
    .click({ position: { x: 30, y: 8 } });
  await editor(page)
    .locator('.cm-md-code-scroll')
    .evaluate((el) => (el.scrollLeft = 200));
  await expect.poll(async () => (await layer()).offset).toBeLessThan(-50);
  await expect.poll(async () => (await layer()).shown).toBe(false);
});

test('a changed code line shows its diff bar and does not make the block scroll', async ({
  page,
  context,
  browserName,
}) => {
  // The helper that takes the snapshot comments on "OAuth 2.0".
  writeFileSync(FIXTURE, '# Notes\n\nOAuth 2.0\n\n```js\none();\ntwo();\n```\n');
  await page.goto(`/?file=${FIXTURE}`);
  await expect(page.getByRole('heading', { name: 'Notes' })).toBeVisible();
  await takeSnapshotViaHandoff(page, context, browserName);
  await pencil(page).click();
  const line = editor(page).locator('.cm-line', { hasText: 'two();' });
  await line.click();
  await page.keyboard.press('End');
  await page.keyboard.type(' // more');
  await page.locator('button[title="Show diff"]').click();
  await expect(line).toHaveClass(/cm-diff-modified/);
  const box = await editor(page)
    .locator('.cm-md-code-scroll')
    .evaluate((el) => ({ over: el.scrollWidth - el.clientWidth, left: el.scrollLeft }));
  expect(box).toEqual({ over: 0, left: 0 });
  expect(await line.evaluate((el) => getComputedStyle(el, '::after').left)).toBe('0px');
});

const HIDDEN_DOC = [
  '# Notes',
  '',
  'Alpha k01.',
  '',
  '<!-- markdownlint-disable MD013 -->',
  '',
  'Bravo k02.',
  '',
  'Charlie <!-- vale off --> k03.',
  '',
].join('\n');

/** Opens HIDDEN_DOC in edit mode with the caret at the end of `text`'s line. */
async function caretAtEnd(page: Page, text: string) {
  writeFileSync(FIXTURE, HIDDEN_DOC);
  await page.goto(`/?file=${FIXTURE}`);
  await expect(page.getByRole('heading', { name: 'Notes' })).toBeVisible();
  await pencil(page).click();
  await editor(page).locator('.cm-line', { hasText: text }).first().click();
  await page.keyboard.press('End');
}

test('a hidden comment opens as source when the caret reaches it, and hides when it leaves', async ({
  page,
}) => {
  await caretAtEnd(page, 'Alpha k01.');
  await expect(editor(page)).not.toContainText('markdownlint-disable');
  await page.keyboard.press('ArrowDown');
  await expect(editor(page)).toContainText('<!-- markdownlint-disable MD013 -->');
  await page.keyboard.press('ArrowDown');
  await expect(editor(page)).not.toContainText('markdownlint-disable');
  await page.keyboard.press('ArrowUp');
  await expect(editor(page)).toContainText('<!-- markdownlint-disable MD013 -->');
  // In a line of text it opens from either edge, as a span's marks do.
  const charlie = editor(page).locator('.cm-line', { hasText: 'Charlie' });
  await charlie.click();
  await page.keyboard.press('Home');
  await expect(charlie).toHaveText('Charlie k03.');
  for (let i = 0; i < 'Charlie '.length; i++) await page.keyboard.press('ArrowRight');
  await expect(charlie).toHaveText('Charlie <!-- vale off --> k03.');
  await page.keyboard.press('Home');
  await expect(charlie).toHaveText('Charlie k03.');
});

test('Backspace or Delete toward a hidden comment goes to it and deletes nothing', async ({
  page,
}) => {
  await caretAtEnd(page, 'Bravo k02.');
  await page.keyboard.press('Home');
  // Pressed again, or held, it stops there: never into the comment's `-->`.
  for (let i = 0; i < 3; i++) await page.keyboard.press('Backspace');
  await expect(editor(page)).toContainText('<!-- markdownlint-disable MD013 -->');
  await editor(page).locator('.cm-line', { hasText: 'Alpha k01.' }).click();
  await page.keyboard.press('End');
  await expect(editor(page)).not.toContainText('markdownlint-disable');
  for (let i = 0; i < 3; i++) await page.keyboard.press('Delete');
  await expect(editor(page)).toContainText('<!-- markdownlint-disable MD013 -->');
  await page.waitForTimeout(500);
  expect(readFileSync(FIXTURE, 'utf-8')).toBe(HIDDEN_DOC);
});

test('a word delete or a held Backspace never takes a hidden comment', async ({ page }) => {
  const doc = '# Notes\n\nAlpha <!-- vale off --> Bravo.\n\n> <!-- vale on -->\n\nAfter.\n';
  writeFileSync(FIXTURE, doc);
  await page.goto(`/?file=${FIXTURE}`);
  await expect(page.getByRole('heading', { name: 'Notes' })).toBeVisible();
  await pencil(page).click();
  const alpha = editor(page).locator('.cm-line', { hasText: 'Bravo.' });
  await alpha.click();
  await page.keyboard.press('Home');
  for (let i = 0; i < 'Alpha'.length; i++) await page.keyboard.press('ArrowRight');
  await expect(alpha).toHaveText('Alpha Bravo.');
  // Word delete skips the space and would take `<!--`: it shows the comment.
  await page.keyboard.press(process.platform === 'darwin' ? 'Alt+Delete' : 'Control+Delete');
  await expect(alpha).toHaveText('Alpha <!-- vale off --> Bravo.');
  // Held away from it, Backspace goes on deleting what the reader sees.
  for (let i = 0; i < 3; i++) await page.keyboard.down('Backspace');
  await page.keyboard.up('Backspace');
  await expect(alpha).toHaveText('Alp<!-- vale off --> Bravo.');
  // Held from the block below a quoted one, Backspace stops at it.
  await editor(page).locator('.cm-line', { hasText: 'After.' }).click();
  await page.keyboard.press('Home');
  for (let i = 0; i < 5; i++) await page.keyboard.down('Backspace');
  await page.keyboard.up('Backspace');
  await expect(editor(page)).toContainText('<!-- vale on -->');
  await page.waitForTimeout(500);
  expect(readFileSync(FIXTURE, 'utf-8')).toBe(doc.replace('Alpha ', 'Alp'));
});

test('a word delete right after entering edit mode only shows the comment it would take', async ({
  page,
}) => {
  const doc = '<!-- vale off --> Alpha k01.\n';
  writeFileSync(FIXTURE, doc);
  await page.goto(`/?file=${FIXTURE}`);
  await expect(page.locator('[data-doc-page]')).toContainText('Alpha k01.');
  await pencil(page).click();
  await expect(editor(page)).toBeVisible();
  await expect(editor(page)).not.toContainText('vale off');
  // The caret enters quietly at the comment's start, where it is still
  // hidden: the first press shows it, and deletes nothing.
  await page.keyboard.press(process.platform === 'darwin' ? 'Alt+Delete' : 'Control+Delete');
  await expect(editor(page)).toContainText('<!-- vale off -->');
  await page.waitForTimeout(500);
  expect(readFileSync(FIXTURE, 'utf-8')).toBe(doc);
});

test('a held delete to the line end stops at the hidden comment it reached', async ({ page }) => {
  const doc = '# Notes\n\nAlpha <!-- vale off --> Bravo.\n';
  writeFileSync(FIXTURE, doc);
  await page.goto(`/?file=${FIXTURE}`);
  await expect(page.getByRole('heading', { name: 'Notes' })).toBeVisible();
  await pencil(page).click();
  const line = editor(page).locator('.cm-line', { hasText: 'Bravo.' });
  await line.click();
  await page.keyboard.press('Home');
  for (let i = 0; i < 'Alpha'.length; i++) await page.keyboard.press('ArrowRight');
  await expect(line).toHaveText('Alpha Bravo.');
  // Ctrl+K deletes to the line's end on a Mac; elsewhere Ctrl+Delete, a word
  // delete forward. The first press goes to the comment; the repeats of the
  // same hold stop there.
  const key = process.platform === 'darwin' ? 'k' : 'Delete';
  await page.keyboard.down('Control');
  for (let i = 0; i < 4; i++) await page.keyboard.down(key);
  await page.keyboard.up(key);
  await page.keyboard.up('Control');
  await expect(line).toHaveText('Alpha <!-- vale off --> Bravo.');
  await page.waitForTimeout(500);
  expect(readFileSync(FIXTURE, 'utf-8')).toBe(doc);
});

test('select-all copies hidden comments, and undo brings back one deleted with its line', async ({
  page,
  context,
  browserName,
}) => {
  await grantClipboard(context, browserName);
  await caretAtEnd(page, 'Alpha k01.');
  await page.keyboard.press(withMod('a'));
  await page.keyboard.press(withMod('c'));
  await expect
    .poll(() => page.evaluate(async () => (await navigator.clipboard.readText()).trimEnd()))
    .toBe(HIDDEN_DOC.trimEnd());
  // A selection over a hidden comment shows it before a key deletes it.
  const charlie = editor(page).locator('.cm-line', { hasText: 'Charlie' });
  await charlie.click();
  await page.keyboard.press('Home');
  await page.keyboard.press('Shift+End');
  await expect(charlie).toHaveText('Charlie <!-- vale off --> k03.');
  await page.keyboard.press('Backspace');
  await expect.poll(() => readFileSync(FIXTURE, 'utf-8')).not.toContain('vale off');
  await page.keyboard.press(withMod('z'));
  await expect.poll(() => readFileSync(FIXTURE, 'utf-8')).toBe(HIDDEN_DOC);
});

// The indent of a list's or a quote's code is hidden, so the keys work from
// where the text starts: Backspace there once took the `> ` the reader could
// not see and split the block (the file was saved so).
test('keys in a nested code block keep it in its list or quote', async ({ page }) => {
  const doc = (item: string[], quote: string[]) =>
    [
      '# Notes',
      '',
      '- Item',
      '',
      ...['```js', ...item, '```'].map((l) => `  ${l}`),
      '',
      '> Said',
      '>',
      ...['```js', ...quote, '```'].map((l) => `> ${l}`),
      '',
      'After.',
      '',
    ].join('\n');
  writeFileSync(FIXTURE, doc(['alpha', 'bravo'], ['charlie', 'delta']));
  await page.goto(`/?file=${FIXTURE}`);
  await expect(page.getByRole('heading', { name: 'Notes' })).toBeVisible();
  await pencil(page).click();
  await expect(editor(page)).toBeVisible();
  const saved = () => readFileSync(FIXTURE, 'utf-8');
  for (const word of ['bravo', 'delta']) {
    // A click in the code puts the caret where it was clicked, and Home at
    // the text's start.
    await clickInWord(page, word);
    await page.keyboard.type('_');
    await expect.poll(saved).toMatch(new RegExp(`${word[0]}${word[1]}?_`));
    await page.keyboard.press('Backspace');
    await expect.poll(saved).toBe(doc(['alpha', 'bravo'], ['charlie', 'delta']));
    await page.keyboard.press('Home');
    await page.keyboard.press('Backspace');
    await expect
      .poll(saved)
      .toBe(
        word === 'bravo'
          ? doc(['alphabravo'], ['charlie', 'delta'])
          : doc(['alpha', 'bravo'], ['charliedelta']),
      );
    await page.keyboard.press('Enter');
    await expect.poll(saved).toBe(doc(['alpha', 'bravo'], ['charlie', 'delta']));
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('Delete');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Tab');
    await expect
      .poll(saved)
      .toBe(
        word === 'bravo'
          ? doc(['alpha', '  bravo'], ['charlie', 'delta'])
          : doc(['alpha', 'bravo'], ['charlie', '  delta']),
      );
    await page.keyboard.press('Shift+Tab');
    await expect.poll(saved).toBe(doc(['alpha', 'bravo'], ['charlie', 'delta']));
  }
});

test("a quote's rule runs unbroken past the code in it", async ({ page }) => {
  writeFileSync(
    FIXTURE,
    [
      '# Notes',
      '',
      '> Said',
      '>',
      '> ```',
      '> one',
      '> ```',
      '> ```',
      '> two',
      '> ```',
      '> ---',
      '> - Item',
      '>   ```',
      '>   three',
      '>   ```',
      '',
      '- > ```',
      '  > four',
      '  > ```',
      '  >',
      '  > Said',
      '',
    ].join('\n'),
  );
  await page.goto(`/?file=${FIXTURE}`);
  await expect(page.getByRole('heading', { name: 'Notes' })).toBeVisible();
  // Where each quote's rule is, from the reading view.
  const rules = await page.locator('[data-doc-page] .prose blockquote').evaluateAll((els) =>
    els.map((el) => {
      const r = el.getBoundingClientRect();
      return { x: r.left, y: r.top, height: r.height };
    }),
  );
  expect(rules).toHaveLength(2);
  await pencil(page).click();
  await expect(editor(page)).toBeVisible();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.waitForTimeout(300);
  for (const { x, y, height } of rules) {
    // One pixel wide, down the middle of the rule, clear of its ends.
    const clip = { x: Math.round(x) + 1, y: Math.ceil(y) + 5, width: 1, height: height - 12 };
    const shot = (await page.screenshot({ clip })).toString('base64');
    const spread = await page.evaluate(async (src) => {
      const img = new Image();
      img.src = `data:image/png;base64,${src}`;
      await img.decode();
      const canvas = document.createElement('canvas');
      canvas.width = 1;
      canvas.height = img.height;
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(img, 0, 0);
      const reds = Array.from(
        { length: img.height },
        (_, n) => ctx.getImageData(0, n, 1, 1).data[0],
      );
      const rule = [...reds].sort((a, b) => a - b)[reds.length >> 1];
      return { rule, off: reds.filter((r) => Math.abs(r - rule) > 20).length };
    }, shot);
    // The rule's grey, not the page's white, and nowhere anything else.
    expect(spread.rule).toBeLessThan(240);
    expect(spread.off).toBe(0);
  }
});

// The view, not the test, works out what was typed and where the caret goes.
test('typing over a triple-clicked line of nested code stays in the block', async ({ page }) => {
  const doc = (alpha: string, charlie: string) =>
    [
      '# Notes',
      '',
      '- Item',
      '',
      '  ```js',
      ...alpha.split('\n').map((l) => l && `  ${l}`),
      '  bravo',
      '  ```',
      '',
      '> ```',
      ...charlie.split('\n').map((l) => (l ? `> ${l}` : '>')),
      '> delta',
      '> ```',
      '',
      'End.',
      '',
    ].join('\n');
  writeFileSync(FIXTURE, doc('alpha\n', 'charlie\n'));
  await page.goto(`/?file=${FIXTURE}`);
  await expect(page.getByRole('heading', { name: 'Notes' })).toBeVisible();
  await pencil(page).click();
  await expect(editor(page)).toBeVisible();
  const saved = () => readFileSync(FIXTURE, 'utf-8');
  for (const [word, want] of [
    ['alpha', doc('zulu', 'charlie\n')],
    ['charlie', doc('zulu', 'zulu')],
  ]) {
    // The first click shows the fences, which moves the line.
    await clickInWord(page, word);
    await page.waitForTimeout(700);
    const at = await editor(page)
      .locator('.cm-line', { hasText: word })
      .evaluate((line) => {
        const r = line.getBoundingClientRect();
        return { x: r.left + 40, y: r.top + r.height / 2 };
      });
    await page.mouse.click(at.x, at.y, { clickCount: 3 });
    await page.keyboard.type('zulu');
    await expect.poll(saved).toBe(want);
  }
});

// Not on the code's own lines, where the fences it shows take room, as any
// code block's do.
test('the caret beside a nested code block moves nothing', async ({ page }) => {
  const doc = [
    '# Notes',
    '',
    '- Item k01',
    '  ```',
    '  code k02',
    '  more k03',
    '  ```',
    '  > Said k04.',
    '- Next k05',
    '',
    '> Lead k06.',
    '>',
    '> ```',
    '> code k07',
    '> ```',
    '>',
    '> - One k08',
    '>',
    '> Tail k09.',
    '',
    'End k10.',
    '',
  ].join('\n');
  writeFileSync(FIXTURE, doc);
  await page.goto(`/?file=${FIXTURE}`);
  await expect(page.getByRole('heading', { name: 'Notes' })).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  const reading = await taggedRuns(page, '[data-doc-page]');
  await pencil(page).click();
  await expect(editor(page)).toBeVisible();
  const tags = Object.keys(reading);
  expect(tags).toHaveLength(10);
  for (const tag of tags.filter((k) => !['k02', 'k03', 'k07'].includes(k))) {
    await clickInWord(page, tag);
    await page.waitForTimeout(100);
    const now = await taggedRuns(page, '[data-live-editor]');
    for (const k of tags)
      expect(Math.abs(now[k].top - reading[k].top), `${k}, caret in ${tag}`).toBeLessThan(0.6);
  }
  expect(readFileSync(FIXTURE, 'utf-8')).toBe(doc);
});

test("a quote's rule stays put while the long code in it scrolls", async ({ page }) => {
  writeFileSync(
    FIXTURE,
    [
      '# Notes',
      '',
      '> Said',
      '>',
      '> ```js',
      `> ${LONG_CODE}`,
      '> ```',
      '',
      '- Item',
      '  ```js',
      `  ${LONG_CODE}`,
      '  ```',
      '',
    ].join('\n'),
  );
  await page.goto(`/?file=${FIXTURE}`);
  await expect(page.getByRole('heading', { name: 'Notes' })).toBeVisible();
  const boxes = (root: string, sel: string) =>
    page.locator(`${root} ${sel}`).evaluateAll((els) =>
      els.map((el) => ({
        scrolls: el.scrollWidth - el.clientWidth,
        right: el.getBoundingClientRect().right,
        height: el.getBoundingClientRect().height,
      })),
    );
  const reading = await boxes('[data-doc-page]', 'pre');
  await pencil(page).click();
  await expect(editor(page)).toBeVisible();
  await page.waitForTimeout(300);
  const editing = await boxes('[data-live-editor]', '.cm-md-code-scroll');
  expect(reading).toHaveLength(2);
  expect(editing).toHaveLength(2);
  for (const [i, box] of editing.entries()) {
    expect(box.scrolls).toBeGreaterThan(100);
    expect(Math.abs(box.right - reading[i].right)).toBeLessThan(1);
  }
  // The rule is the box's own background, which does not scroll with it.
  const rule = () =>
    page.locator('[data-live-editor] .cm-md-code-scroll-quoted').evaluate((el) => {
      const style = getComputedStyle(el);
      return [style.backgroundImage, style.backgroundAttachment, el.scrollLeft] as const;
    });
  expect(await rule()).toEqual([expect.stringContaining('linear-gradient'), 'scroll', 0]);
  await editor(page).locator('.cm-line', { hasText: 'option0' }).first().click();
  await page.keyboard.press('End');
  await expect.poll(async () => (await rule())[2]).toBeGreaterThan(100);
  await page.keyboard.press('Home');
  await expect.poll(async () => (await rule())[2]).toBe(0);
});

for (const proseSize of ['small', 'default', 'large'] as const) {
  test(`every pair of blocks is spaced as in the reading view (${proseSize} prose)`, async ({
    page,
  }) => {
    // The gap between two blocks is the larger of their margins (they
    // collapse), less what the blocks' edge lines already draw; the
    // h2/h3/h4/hr + * rule drops the next block's top margin. Every pair,
    // and blocks with no blank line between, checked in one document.
    writeFileSync(FIXTURE, blockPairsDoc());
    await resetTestAppState(page, { enableEditMode: true, proseSize });
    await page.setViewportSize({ width: 1440, height: 15000 });
    await page.goto(`/?file=${FIXTURE}`);
    await expect(page.getByRole('heading', { name: 'Block pairs' })).toBeVisible();
    await expect(page.locator('.mermaid-block .mermaid-svg svg')).toHaveCount(11, {
      timeout: 20_000,
    });
    await page.evaluate(() => document.fonts.ready);
    const tops = (root: string) =>
      page.evaluate((sel) => {
        const out: Record<string, { top: number; left: number }> = {};
        const base = document.querySelector('[data-doc-page]')!.getBoundingClientRect();
        const walk = document.createTreeWalker(document.querySelector(sel)!, NodeFilter.SHOW_TEXT);
        for (let n = walk.nextNode(); n; n = walk.nextNode()) {
          const m = /k\d{3}b?/.exec(n.textContent ?? '');
          if (!m || m[0] in out) continue;
          const range = document.createRange();
          range.setStart(n, m.index);
          range.setEnd(n, m.index + 1);
          const r = range.getBoundingClientRect();
          out[m[0]] = { top: r.top - base.top, left: r.left - base.left };
        }
        // The drawn rules, in document order.
        const rules = sel.includes('live') ? '.cm-md-hr' : 'hr';
        document.querySelectorAll(sel + ' ' + rules).forEach((hr, i) => {
          const r = hr.getBoundingClientRect();
          out[`rule${i}`] = { top: r.top + r.height / 2 - base.top, left: r.left - base.left };
        });
        return out;
      }, root);
    await page.mouse.move(2, 2);
    await page.waitForTimeout(300);
    const reading = await tops('[data-doc-page]');
    await pencil(page).click();
    await expect(editor(page)).toBeVisible();
    await expect(page.locator('[data-live-editor] .mermaid-svg svg')).toHaveCount(11, {
      timeout: 20_000,
    });
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.waitForTimeout(500);
    const editing = await tops('[data-live-editor]');
    const walk = BLOCK_WALK.split(' ');
    const key = (i: number) => `k${String(i).padStart(3, '0')}`;
    const expected = [
      ...walk.flatMap((kind, i) =>
        kind === 'HR' ? [] : kind === 'UL' || kind === 'OL' ? [key(i), `${key(i)}b`] : [key(i)],
      ),
      ...Array.from({ length: 82 }, (_, i) => key(900 + i)),
      ...walk.filter((kind) => kind === 'HR').map((_, i) => `rule${i}`),
    ];
    expect(Object.keys(reading).sort()).toEqual([...expected].sort());
    expect(Object.keys(editing).sort()).toEqual([...expected].sort());
    const moved = expected
      .filter(
        (k) =>
          Math.abs(editing[k].top - reading[k].top) > 0.5 ||
          // WebKit snaps a rendered list item's box before placing its text,
          // which one padded editor line cannot copy: up to 0.75px at small
          // prose. Anything wider is a real indent difference.
          Math.abs(editing[k].left - reading[k].left) > 1,
      )
      .map((k) => ({
        block: k,
        kind: walk[Number(k.slice(1, 4))] ?? k,
        reading: reading[k],
        editing: editing[k],
      }));
    expect(moved).toEqual([]);
  });
}

/** Clicks the middle of the second letter of `word` in the editor. */
async function clickInWord(page: Page, word: string) {
  const at = await page.evaluate((want) => {
    const root = document.querySelector('[data-live-editor] .cm-content')!;
    const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      const i = (n.textContent ?? '').indexOf(want);
      if (i < 0) continue;
      const range = document.createRange();
      range.setStart(n, i + 1);
      range.setEnd(n, i + 2);
      const r = range.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }
    return null;
  }, word);
  expect(at, word).not.toBeNull();
  await page.mouse.click(at!.x, at!.y);
}

test('inline syntax shows only for the span the caret touches', async ({ page }) => {
  writeFileSync(
    FIXTURE,
    [
      '# Product Specification',
      '',
      'Plain words then **a bold phrase** and [a link](https://example.test/page) to finish.',
      '',
      'Another paragraph below.',
      '',
    ].join('\n'),
  );
  await openFixture(page);
  await pencil(page).click();
  await expect(editor(page)).toBeVisible();
  const before = await phraseAt(page, '[data-live-editor]', 'to finish');
  // A plain word on the line: nothing inline reveals, so nothing moves.
  await clickInWord(page, 'words');
  await expect.poll(() => caretLineText(page)).toContain('Plain words');
  expect(await caretLineText(page)).toBe('Plain words then a bold phrase and a link to finish.');
  expect(await phraseAt(page, '[data-live-editor]', 'to finish')).toEqual(before);
  // Into the bold: its marks show, the link's URL stays hidden.
  await clickInWord(page, 'bold');
  await expect
    .poll(() => caretLineText(page))
    .toBe('Plain words then **a bold phrase** and a link to finish.');
  // Back to the plain text: the bold hides again.
  await clickInWord(page, 'Plain');
  await expect
    .poll(() => caretLineText(page))
    .toBe('Plain words then a bold phrase and a link to finish.');
});

test('links, references and code-block markers draw as the reading view draws them', async ({
  page,
  browserName,
}) => {
  // A titled link mid-paragraph (its tail hides whole, the space before the
  // title too), a reference with no definition (literal, as CommonMark
  // reads it), defined references, and a comment marker inside a code block
  // (code, shown in both views). The badge is last: both views draw its
  // image (a broken one here), so its run is left out of the comparison.
  const example = '<!-- @comment{"id":"ex","anchor":"text"} -->';
  writeFileSync(
    FIXTURE,
    [
      '# Product Specification',
      '',
      'Ask about the first answer [#1](/notes/interview.md:68 "1. The opening question"). Then k01 the',
      'reader moves on to the next part of the page and the sentence wraps k02 across lines in both',
      'views, so any extra width on the first line shows further on k03.',
      '',
      'Products people trust. [Bridge] k04 stays literal, while [the guide][ref] k05 and',
      '[Guide][] k06 are links.',
      '',
      '```md',
      `Some ${example}highlighted k07`,
      '```',
      '',
      'After the code k08.',
      '',
      '[![npm version](https://img.example.test/badge.svg)](https://example.test/pkg) k09',
      '',
      '[ref]: https://example.test/guide "The guide"',
      '[guide]: https://example.test/g',
      '',
    ].join('\n'),
  );
  await page.setViewportSize({ width: 1440, height: 2000 });
  await openFixture(page);
  await page.evaluate(() => document.fonts.ready);
  await expect(page.locator('[data-doc-page]')).toContainText('[Bridge] k04');
  const reading = await taggedRuns(page, '[data-doc-page]');
  expect(Object.keys(reading).sort()).toEqual(
    ['k01', 'k02', 'k03', 'k04', 'k05', 'k06', 'k07', 'k08', 'k09'].sort(),
  );
  await pencil(page).click();
  await expect(editor(page)).toBeVisible();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.waitForTimeout(300);
  const lines = editor(page).locator('.cm-line');
  await expect(lines.filter({ hasText: 'Ask about' })).toHaveText(
    'Ask about the first answer #1. Then k01 the ' +
      'reader moves on to the next part of the page and the sentence wraps k02 across lines in both ' +
      'views, so any extra width on the first line shows further on k03.',
  );
  await expect(lines.filter({ hasText: 'Products' })).toHaveText(
    'Products people trust. [Bridge] k04 stays literal, while the guide k05 and Guide k06 are links.',
  );
  await expect(editor(page).locator('.cm-md-link')).toHaveText(['#1', 'the guide', 'Guide', '']);
  await expect(lines.filter({ hasText: 'highlighted' })).toHaveText(
    `Some ${example}highlighted k07`,
  );
  await expect(lines.filter({ hasText: 'k09' })).toHaveText('k09');
  const editing = await taggedRuns(page, '[data-live-editor]');
  const leftTolerance = browserName === 'webkit' ? 1 : 0.5;
  const moved = Object.keys(reading)
    .filter((k) => k !== 'k09')
    .filter(
      (k) =>
        !editing[k] ||
        Math.abs(editing[k].top - reading[k].top) > 0.5 ||
        Math.abs(editing[k].left - reading[k].left) > leftTolerance,
    );
  expect(moved.map((k) => ({ k, reading: reading[k], editing: editing[k] }))).toEqual([]);

  // The marker in the code block is code: it is typed in like the rest.
  await lines.filter({ hasText: 'highlighted' }).click();
  await page.keyboard.press('End');
  await page.keyboard.press('Home');
  await page.keyboard.type('X');
  await expect.poll(() => readFileSync(FIXTURE, 'utf8')).toContain(`XSome ${example}highlighted`);
});

test('entering edit mode on a line that opens with bold moves nothing', async ({ page }) => {
  const filler = (n: number) =>
    `Filler paragraph ${n} holds plain words so the page has room to scroll past the line under test.`;
  writeFileSync(
    FIXTURE,
    [
      '# Product Specification',
      '',
      filler(1),
      '',
      filler(2),
      '',
      '**Bold opening** then words that carry the paragraph on long enough to wrap onto a second row in the column, so marks shown at its start would push words along and move the text below it.',
      '',
      'Following paragraph under the bold one.',
      '',
      ...Array.from({ length: 30 }, (_, i) => [filler(i + 3), '']).flat(),
    ].join('\n'),
  );
  await openFixture(page);
  await page.evaluate(() => document.fonts.ready);
  // Scroll the reading view so the bold paragraph is the first line fully
  // inside the viewport, where the entry caret goes.
  const scroller = page.locator('[data-doc-page]').locator('..');
  await scroller.evaluate((el) => {
    el.style.scrollBehavior = 'auto';
    const p = [...el.querySelectorAll('[data-doc-page] p')].find((x) =>
      x.textContent?.startsWith('Bold opening'),
    )!;
    el.scrollTop += p.getBoundingClientRect().top - el.getBoundingClientRect().top - 8;
  });
  await page.mouse.move(2, 2);
  await page.waitForTimeout(300);
  const phrases = ['Bold opening', 'then words that', 'Following paragraph'];
  const reading = await Promise.all(phrases.map((p) => phraseAt(page, '[data-doc-page]', p)));
  await pencil(page).click();
  await page.mouse.move(2, 2);
  await expect(editor(page)).toBeVisible();
  await page.waitForTimeout(500);
  // The caret is on that line, past the bold, which stays hidden.
  await expect.poll(() => caretLineText(page)).toContain('Bold opening then words');
  expect(await caretLineText(page)).not.toContain('**');
  const editing = await Promise.all(phrases.map((p) => phraseAt(page, '[data-live-editor]', p)));
  expect(editing).toEqual(reading);
});

/** The left and right edges of `word` in the editor, at its row's middle. */
async function wordEdges(page: Page, word: string) {
  const at = await page.evaluate((want) => {
    const root = document.querySelector('[data-live-editor] .cm-content')!;
    const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      const i = (n.textContent ?? '').indexOf(want);
      if (i < 0) continue;
      const range = document.createRange();
      range.setStart(n, i);
      range.setEnd(n, i + want.length);
      const r = range.getBoundingClientRect();
      return { left: r.left, right: r.right, y: r.top + r.height / 2 };
    }
    return null;
  }, word);
  expect(at, word).not.toBeNull();
  return at!;
}

test('a mouse selection across a link ends where the pointer is released', async ({ page }) => {
  writeFileSync(
    FIXTURE,
    [
      '# Product Specification',
      '',
      'Begin here then [a link](https://example.test/a/rather/long/path/to/push/words) and release on target now.',
      '',
      'Another paragraph below.',
      '',
    ].join('\n'),
  );
  await openFixture(page);
  await pencil(page).click();
  await expect(editor(page)).toBeVisible();
  const from = await wordEdges(page, 'here');
  const to = await wordEdges(page, 'target');
  const before = await phraseAt(page, '[data-live-editor]', 'target');
  await page.mouse.move(from.left + 1, from.y);
  await page.mouse.down();
  await page.mouse.move((from.left + to.right) / 2, to.y, { steps: 5 });
  await page.mouse.move(to.right - 1, to.y, { steps: 5 });
  // Mid-drag nothing has been revealed, so the words have not moved.
  expect(await phraseAt(page, '[data-live-editor]', 'target')).toEqual(before);
  await page.mouse.up();
  const selected = await page.evaluate(() => getSelection()!.toString());
  expect(selected.startsWith('here')).toBe(true);
  expect(selected.endsWith('target')).toBe(true);
});

test('a viewport of lines that are each one link keeps the entry caret off the page below', async ({
  page,
}) => {
  writeFileSync(
    FIXTURE,
    [
      '# Product Specification',
      '',
      'Plain paragraph above the links.',
      '',
      ...Array.from({ length: 40 }, (_, i) => [
        `[Link number ${i + 1}](https://example.test/${i + 1})`,
        '',
      ]).flat(),
      'Plain paragraph far below.',
      '',
    ].join('\n'),
  );
  await openFixture(page);
  const scroller = page.locator('[data-doc-page]').locator('..');
  await scroller.evaluate((el) => {
    el.style.scrollBehavior = 'auto';
    const p = [...el.querySelectorAll('[data-doc-page] p')].find(
      (x) => x.textContent === 'Link number 1',
    )!;
    el.scrollTop += p.getBoundingClientRect().top - el.getBoundingClientRect().top - 8;
  });
  await page.mouse.move(2, 2);
  await page.waitForTimeout(300);
  const scrollTop = await scroller.evaluate((el) => el.scrollTop);
  await pencil(page).click();
  await page.mouse.move(2, 2);
  await expect(editor(page)).toBeVisible();
  // Every line in view is all link, so the caret takes the nearest line
  // above, never the paragraph far below the viewport.
  await expect.poll(() => caretLineText(page)).toBe('Plain paragraph above the links.');
  expect(await scroller.evaluate((el) => el.scrollTop)).toBe(scrollTop);
  expect(await editor(page).textContent()).not.toContain('https://example.test');
});

test('the line handle on an item that opens with bold leaves the bold hidden', async ({ page }) => {
  writeFileSync(
    FIXTURE,
    ['# Product Specification', '', 'A plain paragraph.', '', '- **Bold** item text', ''].join(
      '\n',
    ),
  );
  await openFixture(page);
  await pencil(page).click();
  await expect(editor(page)).toBeVisible();
  await editor(page).locator('.cm-line', { hasText: 'item text' }).hover();
  const handle = page.locator('[data-live-editor] [data-line-handle]');
  await expect(handle).toBeVisible();
  await handle.click();
  await expect(page.getByRole('menuitemradio', { name: /Heading 3/ })).toBeVisible();
  // The caret moved to the item, past the bold, which stays hidden.
  await expect.poll(() => caretLineText(page)).toContain('item text');
  expect(await caretLineText(page)).not.toContain('**');
  await page.keyboard.press('Escape');
});

test('a table taller than the viewport at the top of the file stays drawn on entering edit mode', async ({
  page,
}) => {
  writeFileSync(
    FIXTURE,
    [
      '| Item | Note |',
      '| --- | --- |',
      ...Array.from({ length: 40 }, (_, i) => `| Row ${i + 1} | Plain cell text |`),
      '',
      'The paragraph after the table.',
      '',
    ].join('\n'),
  );
  await page.goto(`/?file=${FIXTURE}`);
  await expect(page.locator('[data-doc-page] table')).toBeVisible({ timeout: 10_000 });
  const scroller = page.locator('[data-doc-page]').locator('..');
  await scroller.evaluate((el) => {
    el.style.scrollBehavior = 'auto';
    el.scrollTop = 0;
  });
  await page.mouse.move(2, 2);
  await page.waitForTimeout(300);
  // The table fills the viewport and runs past its bottom.
  expect(
    await page.evaluate(() => {
      const t = document.querySelector('[data-doc-page] table')!.getBoundingClientRect();
      const s = document.querySelector('[data-doc-page]')!.parentElement!.getBoundingClientRect();
      return t.bottom > s.bottom;
    }),
  ).toBe(true);
  await pencil(page).click();
  await page.mouse.move(2, 2);
  await expect(editor(page)).toBeVisible();
  await page.waitForTimeout(500);
  // The caret goes past the table, which stays drawn; nothing moves.
  await expect.poll(() => caretLineText(page)).toBe('The paragraph after the table.');
  await expect(page.locator('[data-live-editor] .cm-md-block-table')).toHaveCount(1);
  expect(await scroller.evaluate((el) => el.scrollTop)).toBe(0);
  // Still drawn a moment later: the caret did not open it.
  const row = await phraseAt(page, '[data-live-editor]', 'Row 3');
  await page.waitForTimeout(300);
  expect(await phraseAt(page, '[data-live-editor]', 'Row 3')).toEqual(row);
  expect(await editor(page).textContent()).not.toContain('| Row 3 |');
});

test('a file that is one long link enters edit mode with the URL still hidden', async ({
  page,
}) => {
  const url = `https://example.test/${'segment/'.repeat(20)}end`;
  writeFileSync(FIXTURE, `[A single link as the whole file](${url})\n`);
  await page.goto(`/?file=${FIXTURE}`);
  await expect(page.locator('[data-doc-page] a')).toBeVisible({ timeout: 10_000 });
  await page.mouse.move(2, 2);
  await page.waitForTimeout(300);
  const reading = await phraseAt(page, '[data-doc-page]', 'A single link');
  await pencil(page).click();
  await page.mouse.move(2, 2);
  await expect(editor(page)).toBeVisible();
  await page.waitForTimeout(300);
  // The caret had nowhere safe to go; it entered quiet, so nothing shows.
  await expect.poll(() => caretLineText(page)).toBe('A single link as the whole file');
  expect(await editor(page).textContent()).not.toContain('https://');
  const line = editor(page).locator('.cm-line', { hasText: 'A single link' });
  const height = (await line.boundingBox())!.height;
  expect((await phraseAt(page, '[data-live-editor]', 'A single link'))!.left).toBe(reading!.left);
  // The reader's first move ends quiet entry: the link's source shows.
  await page.keyboard.press('ArrowRight');
  await expect(editor(page)).toContainText(url);
  expect((await line.boundingBox())!.height).toBeGreaterThan(height);
});

test('the line handle never puts the caret inside a review marker', async ({ page }) => {
  const marker =
    '<!-- @comment{"id":"handle-marker","text":"Check","author":"Reviewer","timestamp":"2026-12-07T10:00:00.000Z","anchor":"then plain"} -->';
  writeFileSync(
    FIXTURE,
    [
      '# Product Specification',
      '',
      'A plain paragraph.',
      '',
      `- **Bold**${marker}, then plain text`,
      '',
    ].join('\n'),
  );
  await openFixture(page);
  await pencil(page).click();
  await expect(editor(page)).toBeVisible();
  await editor(page).locator('.cm-line', { hasText: 'then plain' }).hover();
  const handle = page.locator('[data-live-editor] [data-line-handle]');
  await expect(handle).toBeVisible();
  await handle.click();
  await expect(page.getByRole('menuitemradio', { name: /Heading 3/ })).toBeVisible();
  // The caret sits right after the marker, before the comma: on neither
  // the bold's edge nor inside the atomic marker. Read from the editor's
  // own state (CodeMirror's internal tile link; the DOM selection cannot
  // say which side of a hidden range it is on).
  const around = await page.evaluate(() => {
    type Tile = {
      root?: {
        view?: {
          state: {
            selection: { main: { head: number } };
            doc: { sliceString: (a: number, b: number) => string };
          };
        };
      };
    };
    const content = document.querySelector('[data-live-editor] .cm-content') as
      | (Element & { cmTile?: Tile })
      | null;
    const state = content?.cmTile?.root?.view?.state;
    if (!state) return null;
    const head = state.selection.main.head;
    return [state.doc.sliceString(head - 4, head), state.doc.sliceString(head, head + 6)];
  });
  expect(around).toEqual([' -->', ', then']);
});

test('on a file that is one link, the first keys edit what the reader sees', async ({ page }) => {
  writeFileSync(FIXTURE, '[a link](https://example.test/path)\n');
  await page.goto(`/?file=${FIXTURE}`);
  await expect(page.locator('[data-doc-page] a')).toBeVisible({ timeout: 10_000 });
  await pencil(page).click();
  await expect(editor(page)).toBeVisible();
  await expect.poll(() => caretLineText(page)).toBe('a link');
  // Delete takes the first visible letter, not the hidden `[`; the edit
  // also ends quiet entry, so the link's source shows from here on.
  await page.keyboard.press('Delete');
  await expect
    .poll(() => readFileSync(FIXTURE, 'utf-8'))
    .toBe('[ link](https://example.test/path)\n');
  await expect(editor(page)).toContainText('[ link](https://example.test/path)');
  // Backspace then takes the `[` the reader can now see.
  await page.keyboard.press('Backspace');
  await expect
    .poll(() => readFileSync(FIXTURE, 'utf-8'))
    .toBe(' link](https://example.test/path)\n');
});

test('on a file that is one link, a first Backspace shows the hidden bracket and keeps the file', async ({
  page,
}) => {
  writeFileSync(FIXTURE, '[a link](https://example.test/path)\n');
  await page.goto(`/?file=${FIXTURE}`);
  await expect(page.locator('[data-doc-page] a')).toBeVisible({ timeout: 10_000 });
  await pencil(page).click();
  await expect(editor(page)).toBeVisible();
  await expect.poll(() => caretLineText(page)).toBe('a link');
  await page.keyboard.press('Backspace');
  await expect(editor(page)).toContainText('[a link](https://example.test/path)');
  await page.keyboard.press('Backspace');
  await expect
    .poll(() => readFileSync(FIXTURE, 'utf-8'))
    .toBe('a link](https://example.test/path)\n');
});

/** Waits for every image under `root` to load or fail, then for the fonts. */
async function imagesSettled(page: Page, root: string) {
  await page.evaluate(async (sel) => {
    await document.fonts.ready;
    const imgs = [...document.querySelectorAll<HTMLImageElement>(`${sel} img`)];
    await Promise.all(
      imgs.map((i) =>
        i.complete
          ? null
          : new Promise((r) => {
              i.addEventListener('load', r, { once: true });
              i.addEventListener('error', r, { once: true });
            }),
      ),
    );
  }, root);
  // CodeMirror measures on the next frame after a load.
  await page.evaluate(
    () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
  );
}

/** imageLayout once it holds still: a broken image can still be taking its
 *  final size after its error event, so one read can catch it half way. */
async function settledLayout(page: Page, root: string) {
  let last = JSON.stringify(await imageLayout(page, root));
  for (let i = 0; i < 20; i++) {
    await page.waitForTimeout(100);
    const now = JSON.stringify(await imageLayout(page, root));
    if (now === last) return JSON.parse(now) as Awaited<ReturnType<typeof imageLayout>>;
    last = now;
  }
  throw new Error(`the layout under ${root} never settled`);
}

/** Where the text after each image sits, and the images themselves, relative
 *  to the page, in the view under `root`. */
async function imageLayout(page: Page, root: string) {
  const phrases = [
    'Image samples',
    'image in the middle',
    'Text before a badge',
    'and text after it',
    'Text after the lone image',
    'Text after the HTML image',
    'Next item',
    'inline.',
    'Final paragraph',
  ];
  return page.evaluate(
    ([sel, want]) => {
      const top0 = document.querySelector('[data-doc-page]')!.getBoundingClientRect().top;
      const host = document.querySelector(sel)!;
      const round = (n: number) => Math.round(n * 2) / 2;
      const text: Record<string, [number, number]> = {};
      const walk = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
      for (let n = walk.nextNode(); n; n = walk.nextNode()) {
        for (const w of want) {
          const at = (n.textContent ?? '').indexOf(w);
          if (at < 0 || text[w]) continue;
          const range = document.createRange();
          range.setStart(n, at);
          range.setEnd(n, at + 1);
          const r = range.getBoundingClientRect();
          text[w] = [round(r.top - top0), round(r.left)];
        }
      }
      const images = [...host.querySelectorAll('img:not(.cm-widgetBuffer)')].map((img) => {
        const r = img.getBoundingClientRect();
        return [img.getAttribute('alt'), round(r.top - top0), round(r.left), round(r.height)];
      });
      return { text, images };
    },
    ['' + root, phrases] as const,
  );
}

test('images draw where the reading view draws them, and the text after each stays put', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 4000 });
  await page.goto(`/?file=${IMAGES}`);
  await expect(page.locator('.prose img[alt="small photo"]')).toBeVisible({ timeout: 10_000 });
  await imagesSettled(page, '.prose');
  const reading = await settledLayout(page, '.prose');
  // Every text phrase was found, and so was every image.
  expect(Object.keys(reading.text)).toHaveLength(9);
  expect(reading.images).toHaveLength(10);
  const height = await page.locator('[data-doc-page]').evaluate((el) => el.scrollHeight);

  await pencil(page).click();
  await expect(editor(page)).toBeVisible();
  // Nothing revealed: the comparison is of the drawn page.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  // The inline kinds: mid-sentence, a badge, in a heading, an HTML block.
  await expect(editor(page).locator('img.cm-md-image')).toHaveCount(9);
  await expect(editor(page).locator('.cm-md-block-image img')).toHaveCount(1);
  await imagesSettled(page, '[data-live-editor]');
  const editing = await settledLayout(page, '[data-live-editor] .cm-content');
  expect(editing.text).toEqual(reading.text);
  expect(editing.images).toEqual(reading.images);
  expect(await page.locator('[data-doc-page]').evaluate((el) => el.scrollHeight)).toBe(height);
});

test('a broken image laid out while it loads still draws its alt text when reading', async ({
  page,
}) => {
  // Lays the page out every frame, so the broken image is measured while it
  // is still loading. WebKit kept that empty box after the load failed, so
  // the reading view drew nothing where edit mode drew the alt text (#389).
  await page.addInitScript(() => {
    const frame = () => {
      document.querySelector('.prose img[alt="missing image"]')?.getBoundingClientRect();
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  });
  await page.goto(`/?file=${IMAGES}`);
  const broken = page.locator('.prose img[alt="missing image"]');
  await expect(broken).toHaveJSProperty('complete', true);
  await imagesSettled(page, '.prose');
  await expect
    .poll(() => broken.evaluate((img) => img.getBoundingClientRect().height))
    .toBeGreaterThan(0);
});

test('an image that loads after edit mode opens is measured, so clicks below it land', async ({
  page,
}) => {
  const original = readFileSync(IMAGES, 'utf-8');
  try {
    await page.setViewportSize({ width: 1280, height: 4000 });
    // Hold every local image back, so the editor draws them before they
    // have a size, and they load into it.
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    await page.route('**/api/asset?*', async (route) => {
      await held;
      await route.continue();
    });
    await page.goto(`/?file=${IMAGES}`);
    await expect(page.getByRole('heading', { name: 'Image samples' })).toBeVisible({
      timeout: 10_000,
    });
    await pencil(page).click();
    await expect(editor(page)).toBeVisible();
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    release();
    await imagesSettled(page, '[data-live-editor]');
    await expect
      .poll(() =>
        editor(page)
          .locator('img[alt="small photo"]')
          .evaluate((i) => (i as HTMLImageElement).naturalWidth),
      )
      .toBeGreaterThan(0);
    // A click on the last paragraph puts the caret there, and End and a
    // keystroke edit that paragraph: the editor's own map of line heights
    // took in the images' sizes.
    await clickInWord(page, 'Final');
    await page.keyboard.press('End');
    await page.keyboard.type('!');
    await expect.poll(() => readFileSync(IMAGES, 'utf-8')).toContain('Final paragraph.!');
  } finally {
    writeFileSync(IMAGES, original);
  }
});

test("an image's source shows while the caret touches it, and the image is drawn again after", async ({
  page,
}) => {
  // Tall enough that the editor draws the whole file.
  await page.setViewportSize({ width: 1280, height: 4000 });
  await page.goto(`/?file=${IMAGES}`);
  await expect(page.locator('.prose img[alt="small photo"]')).toBeVisible({ timeout: 10_000 });
  await pencil(page).click();
  await expect(editor(page)).toBeVisible();
  await imagesSettled(page, '[data-live-editor]');
  const after = await phraseAt(page, '[data-live-editor]', 'Text after the lone image');
  const line = editor(page).locator('.cm-line', { hasText: 'Text before a badge' });
  // A plain word on the badge's line: the badge stays drawn.
  await clickInWord(page, 'before');
  await expect(line).toHaveText('Text before a badge and text after it.');
  // Arrowing right reaches the link (its syntax shows) and then the image.
  // Home from the first word goes to the line's start: the badge splits
  // the line into two rows, and the caret is on the first.
  await page.keyboard.press('Home');
  for (let i = 0; i < 'Text before a badge '.length + 1; i++)
    await page.keyboard.press('ArrowRight');
  await expect(line).toHaveText(
    'Text before a badge [![coverage](badge.png)](https://example.com/cov) and text after it.',
  );
  await expect(editor(page).locator('img[alt="coverage"]')).toHaveCount(0);
  // Away from it, the badge is drawn again and the text below is back.
  await clickInWord(page, 'Final');
  await expect(editor(page).locator('img[alt="coverage"]')).toHaveCount(1);
  await imagesSettled(page, '[data-live-editor]');
  expect(await phraseAt(page, '[data-live-editor]', 'Text after the lone image')).toEqual(after);
});

test('the Code block command keeps the comment on what it fences, and gives it its place back (#395)', async ({
  page,
}) => {
  const noted = insertComment(
    EDIT_MODE_DOC_BASELINE,
    'authentication system for the application',
    'Which one?',
    'Dennis',
    undefined,
    undefined,
    undefined,
    'which',
  );
  writeFileSync(FIXTURE, noted);
  const onDisk = () => readFileSync(FIXTURE, 'utf-8');
  await openFixture(page);
  await pencil(page).click();
  await editor(page).getByText('authentication system for the application').click();
  await page.keyboard.press('ControlOrMeta+Alt+c');
  await expect.poll(onDisk).toMatch(/"id":"which".* -->\n```\nThis document outlines the auth/);
  expect(parseComments(onDisk()).comments).toHaveLength(parseComments(noted).comments.length);
  await expect(getCard(page, 'Which one?')).toBeVisible();
  await expect(
    editor(page).locator('.comment-highlight', {
      hasText: 'authentication system for the application',
    }),
  ).toBeVisible();
  await page.keyboard.press('ControlOrMeta+Alt+c');
  await expect.poll(onDisk).toBe(noted);
});
