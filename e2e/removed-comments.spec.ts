import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import { parseComments, removeComment } from '../src/lib/comment-parser';
import { grantClipboard } from './helpers/clipboard';
import { addComment, clickCardAction, getCard, selectTextOccurrence } from './helpers/comments';
import { removeDir } from './helpers/remove-dir';
import { resetTestAppState } from './helpers/test-state';

// An agent saves the copy of the file it read before the reader commented on it. The
// comment is gone, as one it handled would be, so the reader is asked (#569).

const fixtures = resolve(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const PLAN = '# Launch plan\n\nThe beta opens in week one.\n\nInvites go out on Monday.\n';
let dir: string;
let file: string;

test.beforeEach(async ({ page, context, browserName }) => {
  await grantClipboard(context, browserName);
  dir = mkdtempSync(join(fixtures, '.removed-'));
  file = join(dir, 'plan.md');
  writeFileSync(file, PLAN);
  await resetTestAppState(page, { enableResolve: true });
});

test.afterEach(async ({ page }) => {
  await page.goto('about:blank');
  await removeDir(dir);
});

const onDisk = (path = file) => readFileSync(path, 'utf8');
const comments = (path = file) => parseComments(onDisk(path)).comments;
const notice = (page: Page) => page.getByText('A comment you had not handed off was removed.');
const putBack = (page: Page | Locator) => page.getByRole('button', { name: 'Put it back' });

async function open(page: Page, path = file) {
  await page.goto(`/?file=${encodeURIComponent(path)}`);
  await expect(page.getByRole('heading', { name: 'Launch plan' })).toBeVisible({ timeout: 10_000 });
}

/** Adds a comment, saved. */
async function comment(page: Page, words: string, text: string) {
  const before = comments().length;
  await addComment(page, words, text);
  await expect.poll(() => comments().length).toBe(before + 1);
}

/** Saves wait until the answer is called. */
async function holdSaves(page: Page | BrowserContext) {
  let letGo!: () => void;
  const held = new Promise<void>((done) => (letGo = done));
  await page.route('**/api/file', async (route) => {
    if (route.request().method() === 'PUT') await held;
    await route.continue();
  });
  return letGo;
}

/** The notice's time stands still while the page is out of view. */
const holdNotice = (page: Page) =>
  page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    document.dispatchEvent(new Event('visibilitychange'));
  });

/** Replies on the card of the only comment, without waiting for the save. */
async function reply(page: Page, on: string, text: string) {
  const card = getCard(page, on);
  await card.getByText(on).click();
  await card.getByRole('button', { name: 'Write a reply...' }).click();
  await card.getByPlaceholder('Write a reply...').fill(text);
  await page.keyboard.press('ControlOrMeta+Enter');
}
const said = () => comments().map((c) => [c.text, c.replies?.map((r) => r.text)]);

const menuEntry = (page: Page) => page.getByRole('menuitem', { name: /Removed comments/ });
async function openMenu(page: Page) {
  await page.getByRole('button', { name: 'Comment options' }).click();
  await expect(page.getByRole('menu', { name: 'Comment options' })).toBeVisible();
}

test('a new comment an agent’s older copy took out can be put back', async ({ page }) => {
  await open(page);
  const copy = onDisk();
  await comment(page, 'week one', 'Which week is that?');
  const [mine] = comments();

  writeFileSync(file, copy.replace('Invites go out', 'Invites are sent'));
  await expect(notice(page)).toBeVisible();
  await expect(page.getByText('externally')).toHaveCount(0);
  await expect(getCard(page, 'Which week is that?')).toHaveCount(0);

  await putBack(page).click();
  await expect(page.getByText('The comment is back.')).toBeVisible();
  await expect(getCard(page, 'Which week is that?')).toBeVisible();
  await expect.poll(() => comments().length).toBe(1);
  expect(comments()[0]).toEqual(mine);
  expect(parseComments(onDisk()).cleanMarkdown).toBe(
    copy.replace('Invites go out', 'Invites are sent'),
  );
  // Never given to an agent, so it is still to be handed off, and removed no more.
  await expect(page.getByTestId('handoff-button')).toContainText('1');
  await openMenu(page);
  await expect(menuEntry(page)).toHaveCount(0);
});

test('one whose notice was missed is in the menu, after a reload too', async ({ page }) => {
  const row = (n: number) => `## Part ${n}\n\nOwner: to be decided.\n\n`;
  writeFileSync(file, `${PLAN}\n${[1, 2, 3].map(row).join('')}`);
  await open(page);
  const copy = onDisk();
  // The same words are there three times; this is on the second.
  await selectTextOccurrence(page, 'to be decided', 2);
  await page.locator('[data-comment-form] button', { hasText: 'Comment' }).click();
  await page.getByPlaceholder('Add your comment...').fill('Name someone.');
  await page.locator('[data-comment-form]').getByRole('button', { name: 'Comment' }).click();
  await expect.poll(() => comments().length).toBe(1);

  writeFileSync(file, copy.replace('The beta', 'A new first line.\n\nThe beta'));
  await expect(notice(page)).toBeVisible();
  await page.getByRole('button', { name: 'Dismiss notification' }).click();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Launch plan' })).toBeVisible();

  await openMenu(page);
  await expect(menuEntry(page)).toHaveText('Removed comments…1');
  await menuEntry(page).click();
  const list = page.getByRole('dialog', { name: 'Removed comments' });
  await expect(list.getByRole('listitem')).toHaveCount(1);
  await expect(list.getByRole('listitem')).toContainText('“to be decided”Name someone.');
  await putBack(page).click();
  await expect(list).toHaveCount(0);
  await expect(getCard(page, 'Name someone.')).toBeVisible();
  await expect.poll(() => comments().length).toBe(1);
  expect(onDisk()).toMatch(/## Part 2\n\nOwner: <!-- @comment/);
});

test('several are put back at once, or one by one from the list', async ({ page }) => {
  await open(page);
  const copy = onDisk();
  await comment(page, 'week one', 'Which week is that?');
  await comment(page, 'Monday', 'Why Monday?');
  const all = page.getByText('2 comments you had not handed off were removed.');

  writeFileSync(file, copy.replace('Launch plan', 'Launch plan, revised'));
  await expect(all).toBeVisible();
  await page.getByRole('button', { name: 'Put them back' }).click();
  await expect(page.getByText('2 comments are back.')).toBeVisible();
  await expect.poll(() => comments().length).toBe(2);

  writeFileSync(file, copy);
  await expect(all).toBeVisible();
  await openMenu(page);
  await menuEntry(page).click();
  const list = page.getByRole('dialog', { name: 'Removed comments' });
  await list
    .getByRole('listitem')
    .filter({ hasText: 'Why Monday?' })
    .getByRole('button', { name: 'Put it back' })
    .click();
  await expect(list.getByRole('listitem')).toHaveCount(1);
  await expect.poll(() => comments().map((c) => c.text)).toEqual(['Why Monday?']);
  await page.keyboard.press('Escape');
  await expect(list).toHaveCount(0);
  await expect(getCard(page, 'Which week is that?')).toHaveCount(0);
});

test('one taken out of a file in another tab is told of by its name', async ({ page }) => {
  const other = join(dir, 'notes.md');
  writeFileSync(other, '# Launch plan\n\nNotes on it.\n');
  await open(page);
  const copy = onDisk();
  await comment(page, 'week one', 'Which week is that?');
  await open(page, other);
  await expect(page.getByText('Notes on it.')).toBeVisible();

  writeFileSync(file, copy.replace('Monday', 'Tuesday'));
  await expect(
    page.getByText('plan.md: A comment you had not handed off was removed.'),
  ).toBeVisible();
  await putBack(page).click();
  await expect.poll(() => comments().map((c) => c.text)).toEqual(['Which week is that?']);
  expect(onDisk()).toContain('Tuesday');
  await expect(page.getByText('Notes on it.')).toBeVisible();
});

async function handOff(page: Page) {
  await page.getByTestId('handoff-button').click();
  await expect(page.getByText('Copied 1 comment.')).toBeVisible();
}

test('one the agent was handed is not told of', async ({ page }) => {
  await open(page);
  await comment(page, 'week one', 'Which week is that?');
  await handOff(page);
  writeFileSync(file, removeComment(onDisk(), comments()[0].id));
  await expect(getCard(page, 'Which week is that?')).toHaveCount(0);
  await expect(page.getByText('All comments resolved. Diff reset.')).toBeVisible();
  await openMenu(page);
  await expect(menuEntry(page)).toHaveCount(0);
});

test('one added since the hand-off is told apart from those the agent addressed', async ({
  page,
}) => {
  await open(page);
  await comment(page, 'week one', 'Which week is that?');
  await handOff(page);
  const copy = onDisk();
  await comment(page, 'Monday', 'Why Monday?');

  writeFileSync(file, removeComment(copy, comments()[0].id).replace('week one', 'week two'));
  await expect(
    page.getByText('1 addressed externally. A comment you had not handed off was removed.'),
  ).toBeVisible();
  // The last open comment went, but unread: the round is not over.
  await expect(page.getByText('Diff reset')).toHaveCount(0);
  await putBack(page).click();
  await expect.poll(() => comments().map((c) => c.text)).toEqual(['Why Monday?']);
  expect(onDisk()).toContain('week two');
  // Back in the file, it is the last one like any other.
  await clickCardAction(page, 'Why Monday?', 'Delete');
  await expect(page.getByText('Comment deleted. Diff reset.')).toBeVisible();
});

test('deleting the last one left ends the round with others in the notice', async ({ page }) => {
  await open(page);
  await comment(page, 'week one', 'Which week is that?');
  await handOff(page);
  const copy = onDisk();
  await comment(page, 'Monday', 'Why Monday?');
  writeFileSync(file, copy);
  await expect(notice(page)).toBeVisible();
  await clickCardAction(page, 'Which week is that?', 'Delete');
  await expect(page.getByText('Comment deleted. Diff reset.')).toBeVisible();
});

test('one put back is the last one like any other before it has saved', async ({ page }) => {
  await open(page);
  await comment(page, 'week one', 'Which week is that?');
  await handOff(page);
  const copy = onDisk();
  await comment(page, 'Monday', 'Why Monday?');
  writeFileSync(file, removeComment(copy, comments()[0].id));
  await expect(page.getByText(/A comment you had not handed off was removed/)).toBeVisible();
  const letGo = await holdSaves(page);
  await putBack(page).click();
  await clickCardAction(page, 'Why Monday?', 'Delete');
  await expect(page.getByText('Comment deleted. Diff reset.')).toBeVisible();
  letGo();
  await expect.poll(onDisk).toBe(PLAN);
});

test('the list has the keys to itself, and says over it what came back', async ({ page }) => {
  await open(page);
  await comment(page, 'Launch', 'Whose launch?');
  const copy = onDisk();
  await comment(page, 'week one', 'Which week is that?');
  await comment(page, 'Monday', 'Why Monday?');
  writeFileSync(file, copy);
  await expect(page.getByText('2 comments you had not handed off were removed.')).toBeVisible();

  await getCard(page, 'Whose launch?').getByText('Whose launch?').click();
  // By keyboard from here on, so the focus shows and is given back.
  await page.keyboard.press('Tab');
  const options = page.getByRole('button', { name: 'Comment options' });
  await options.focus();
  await page.keyboard.press('Enter');
  await menuEntry(page).focus();
  await page.keyboard.press('Enter');
  const list = page.getByRole('dialog', { name: 'Removed comments' });
  await expect(list).toBeVisible();
  for (const key of ['d', 'x']) await page.keyboard.press(key);
  await page.keyboard.press('Escape');
  await expect(list).toHaveCount(0);
  await expect(options).toBeFocused();
  expect(comments().map((c) => [c.text, c.status ?? 'open'])).toEqual([['Whose launch?', 'open']]);
  // The same key does it once the list is closed.
  await page.keyboard.press('x');
  await expect.poll(() => comments()[0].status).toBe('resolved');

  await openMenu(page);
  await menuEntry(page).click();
  await putBack(list).first().click();
  await expect(list.getByRole('listitem')).toHaveCount(1);
  await page.getByRole('button', { name: 'Show', exact: true }).click();
  await expect(list).toHaveCount(0);
  await expect(getCard(page, 'Why Monday?')).toBeVisible();
});

test('the notice that is up goes with a file that is renamed', async ({ page }) => {
  await resetTestAppState(page, { enableResolve: true, enableEditMode: true });
  await open(page);
  const copy = onDisk();
  await comment(page, 'week one', 'Which week is that?');
  writeFileSync(file, copy.replace('Monday', 'Tuesday'));
  await expect(notice(page)).toBeVisible();
  await holdNotice(page);

  await page.locator(`[data-doc-strip] button[title^="${file}"]`).click({ button: 'right' });
  await page.locator('.context-menu-enter').getByText('Rename…').click();
  await page.getByRole('textbox', { name: 'File name' }).fill('renamed');
  await page.keyboard.press('Enter');
  const renamed = join(dir, 'renamed.md');
  await expect(page.locator(`[data-doc-strip] button[title^="${renamed}"]`)).toBeVisible();
  await putBack(page).click();
  await expect(page.getByText('The comment is back.')).toBeVisible();
  await expect.poll(() => comments(renamed).map((c) => c.text)).toEqual(['Which week is that?']);
  expect(onDisk(renamed)).toContain('Tuesday');
});

test('one deleted in another window is not told of', async ({ page, context }) => {
  await open(page);
  await comment(page, 'week one', 'Which week is that?');
  const other = await context.newPage();
  await open(other);
  await clickCardAction(other, 'Which week is that?', 'Delete');
  await expect.poll(comments).toEqual([]);
  await expect(getCard(page, 'Which week is that?')).toHaveCount(0);
  await expect(notice(page)).toHaveCount(0);
  await openMenu(page);
  await expect(menuEntry(page)).toHaveCount(0);
  await other.close();
});

test('two windows put it back once', async ({ page, context }) => {
  await open(page);
  const copy = onDisk();
  await comment(page, 'week one', 'Which week is that?');
  const other = await context.newPage();
  await open(other);
  writeFileSync(file, copy.replace('Monday', 'Tuesday'));
  await expect(notice(page)).toBeVisible();
  await expect(notice(other)).toBeVisible();
  await holdNotice(other);
  await putBack(page).click();
  await expect(getCard(other, 'Which week is that?')).toBeVisible();
  await openMenu(other);
  await expect(menuEntry(other)).toHaveCount(0);
  await other.keyboard.press('Escape');
  // Its notice is from before: the comment is where the reader wants it.
  await putBack(other).click();
  await expect(other.getByText('The comment is back.')).toBeVisible();
  await expect.poll(() => comments().length).toBe(1);
  await other.close();
});

test('two windows that put it back at the same time do so once', async ({ page, context }) => {
  await open(page);
  const copy = onDisk();
  await comment(page, 'week one', 'Which week is that?');
  const [mine] = comments();
  const other = await context.newPage();
  await open(other);
  writeFileSync(file, copy.replace('Monday', 'Tuesday'));
  for (const window of [page, other]) await expect(notice(window)).toBeVisible();
  const letGo = await holdSaves(context);
  for (const window of [page, other]) {
    await putBack(window).click();
    await expect(getCard(window, 'Which week is that?')).toBeVisible();
  }
  expect(comments()).toEqual([]);
  letGo();
  await expect.poll(comments).toEqual([mine]);
  // Both saves are through, and neither has it twice or offers it again.
  for (const window of [page, other]) {
    await expect(window.getByTestId('save-state')).toHaveCount(0);
    await openMenu(window);
    await expect(menuEntry(window)).toHaveCount(0);
    await expect(getCard(window, 'Which week is that?')).toHaveCount(1);
  }
  expect(comments()).toEqual([mine]);
  await other.close();
});

test('a put-back that never reached the file can be made again', async ({ page }) => {
  await open(page);
  const copy = onDisk();
  await comment(page, 'week one', 'Which week is that?');
  writeFileSync(file, copy.replace('Monday', 'Tuesday'));
  await expect(notice(page)).toBeVisible();
  await page.route('**/api/file', (route) =>
    route.request().method() === 'PUT' ? route.abort() : route.continue(),
  );
  await putBack(page).click();
  await expect(getCard(page, 'Which week is that?')).toBeVisible();
  await openMenu(page);
  await expect(menuEntry(page)).toHaveCount(0);
  await page.unroute('**/api/file');
  // Left without saving it.
  page.on('dialog', (dialog) => void dialog.accept());
  await page.goto('about:blank');
  expect(comments()).toEqual([]);

  await open(page);
  await openMenu(page);
  await menuEntry(page).click();
  await putBack(page).click();
  await expect.poll(() => comments().map((c) => c.text)).toEqual(['Which week is that?']);
});

test('a reply that had not saved yet comes back with its comment', async ({ page }) => {
  await open(page);
  const copy = onDisk();
  await comment(page, 'week one', 'Which week is that?');
  const letGo = await holdSaves(page);
  await reply(page, 'Which week is that?', 'Or the week after?');
  writeFileSync(file, copy.replace('Monday', 'Tuesday'));
  letGo();
  await expect(notice(page)).toBeVisible();
  await expect(page.locator('[data-card-draft-notice]')).toHaveCount(0);
  await putBack(page).click();
  await expect.poll(said).toEqual([['Which week is that?', ['Or the week after?']]]);
  expect(onDisk()).toContain('Tuesday');
});

test('one that comes back without its last reply can still have it', async ({ page }) => {
  await open(page);
  const copy = onDisk();
  await comment(page, 'week one', 'Which week is that?');
  const saved = onDisk();
  const letGo = await holdSaves(page);
  await reply(page, 'Which week is that?', 'Or the week after?');
  writeFileSync(file, copy.replace('Monday', 'Tuesday'));
  letGo();
  await expect(notice(page)).toBeVisible();

  // The agent writes back the comment it knew.
  writeFileSync(file, saved.replaceAll('Monday', 'Wednesday'));
  await expect(page.getByText('Invites go out on Wednesday.')).toBeVisible();
  await expect(getCard(page, 'Which week is that?')).toBeVisible();
  await expect(page.getByText('Or the week after?')).toHaveCount(0);
  await openMenu(page);
  await menuEntry(page).click();
  const list = page.getByRole('dialog', { name: 'Removed comments' });
  await expect(list.getByRole('listitem')).toHaveCount(1);
  await putBack(list).click();
  await expect.poll(said).toEqual([['Which week is that?', ['Or the week after?']]]);
  expect(onDisk()).toContain('Wednesday');
  await openMenu(page);
  await expect(menuEntry(page)).toHaveCount(0);
});

test.describe('in Edit mode', () => {
  test('goes back beside what is being typed', async ({ page }) => {
    await resetTestAppState(page, { enableResolve: true, enableEditMode: true });
    await open(page);
    const copy = onDisk();
    await comment(page, 'week one', 'Which week is that?');
    writeFileSync(file, copy.replace('Launch plan', 'Launch plan, revised'));
    await expect(notice(page)).toBeVisible();

    await page.getByTestId('live-edit-toggle').click();
    const editor = page.locator('[data-live-editor] .cm-content');
    await editor.getByText('Invites go out on Monday.').click();
    await page.keyboard.press('End');
    await page.keyboard.type(' Or later.');
    await openMenu(page);
    await menuEntry(page).click();
    await page
      .getByRole('dialog', { name: 'Removed comments' })
      .getByRole('button', { name: 'Put it back' })
      .click();
    await expect.poll(() => comments().map((c) => c.text)).toEqual(['Which week is that?']);
    expect(parseComments(onDisk()).cleanMarkdown).toBe(
      copy
        .replace('Launch plan', 'Launch plan, revised')
        .replace('on Monday.', 'on Monday. Or later.'),
    );
    await expect(editor).toContainText('Or later.');
  });
});
