import { expect, test, type Page } from '@playwright/test';
import { mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import {
  editComment,
  parseComments,
  removeComment,
  resolveComment,
} from '../src/lib/comment-parser';
import { grantClipboard } from './helpers/clipboard';
import { addComment, clickCardAction, getCard } from './helpers/comments';
import { removeDir } from './helpers/remove-dir';
import { resetTestAppState } from './helpers/test-state';

// An agent works on the comments it was handed while the reader goes on writing.
// What it finishes without having been given the newest words opens again (#531).

const fixtures = resolve(dirname(fileURLToPath(import.meta.url)), 'fixtures');
let dir: string;
let file: string;

test.beforeEach(async ({ page }) => {
  dir = mkdtempSync(join(fixtures, '.unheard-'));
  file = join(dir, 'plan.md');
  writeFileSync(
    file,
    '# Launch plan\n\nThe beta opens in week one.\n\nInvites go out on Monday.\n',
  );
  await resetTestAppState(page, { enableResolve: true });
});

test.afterEach(async ({ page }) => {
  await page.goto('about:blank');
  await removeDir(dir);
});

const onDisk = () => readFileSync(file, 'utf8');
const comments = () => parseComments(onDisk()).comments;
/** Changes the file as an agent does: read, change, write. */
const agent = (change: (text: string) => string) => writeFileSync(file, change(onDisk()));
const openAgain = (page: Page) =>
  page.getByText('The agent finished a comment before you sent your change to it.');

/** A comment opened again is saved two seconds later, so an agent can finish a batch. */
const pastTheNextSave = (page: Page) => page.waitForTimeout(2600);

async function open(page: Page) {
  await page.goto(`/?file=${encodeURIComponent(file)}`);
  await expect(page.getByRole('heading', { name: 'Launch plan' })).toBeVisible({ timeout: 10_000 });
}

/** Hands off one comment. */
async function handOff(page: Page) {
  await open(page);
  await addComment(page, 'week one', 'Which week is that?');
  await expect.poll(() => comments().length).toBe(1);
  await page.getByTestId('handoff-button').click();
  await expect(page.getByText('Copied 1 comment.')).toBeVisible();
}

async function reword(page: Page) {
  await clickCardAction(page, 'Which week is that?', 'Edit');
  await page.locator('.group.rounded-lg textarea').first().fill('Make it week two.');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
}

test.beforeEach(async ({ context, browserName }) => grantClipboard(context, browserName));

test('a comment resolved before its new words were sent opens again, once', async ({ page }) => {
  await handOff(page);
  const id = comments()[0].id;
  await reword(page);
  await expect.poll(() => comments()[0].text).toBe('Make it week two.');

  agent((text) => resolveComment(text, id));
  await expect(openAgain(page)).toBeVisible();
  await expect.poll(() => comments()[0].status).toBe('open');
  await expect(getCard(page, 'Make it week two.')).toBeVisible();
  // Still to be handed off.
  await expect(page.getByTestId('handoff-button')).toHaveText(/Hand off\s*1$/);

  // It could read the new words by now, so this time it stays finished, also in a
  // page that was loaded since.
  await page.reload();
  await expect(getCard(page, 'Make it week two.')).toBeVisible();
  agent((text) => resolveComment(text, id));
  await expect(getCard(page, 'Make it week two.')).toHaveCount(0);
  await pastTheNextSave(page);
  expect(comments()[0].status).toBe('resolved');
});

test('a comment taken out with its new words comes back on the rewritten text', async ({
  page,
}) => {
  await handOff(page);
  const id = comments()[0].id;
  await reword(page);
  await expect.poll(() => comments()[0].text).toBe('Make it week two.');

  agent((text) =>
    removeComment(text, id).replace('The beta opens in week one.', 'We open the beta in June.'),
  );
  await expect(openAgain(page)).toBeVisible();
  await expect(getCard(page, 'Make it week two.')).toBeVisible();
  await expect
    .poll(comments)
    .toMatchObject([
      { id, text: 'Make it week two.', recoveredAnchor: 'We open the beta in June.' },
    ]);
  // Resolved by the reader, it is finished.
  await clickCardAction(page, 'Make it week two.', 'Resolve');
  await expect.poll(() => comments()[0].status).toBe('resolved');
  await pastTheNextSave(page);
  expect(comments()[0].status).toBe('resolved');
});

test('words the page is still saving when the agent finishes are kept as well', async ({
  page,
}) => {
  await handOff(page);
  const id = comments()[0].id;
  let letGo!: () => void;
  const held = new Promise<void>((done) => (letGo = done));
  await page.route('**/api/file', async (route) => {
    if (route.request().method() === 'PUT') await held;
    await route.continue();
  });
  await reword(page);
  agent((text) => resolveComment(text, id));
  letGo();

  await expect(openAgain(page)).toBeVisible();
  await expect.poll(comments).toMatchObject([{ id, text: 'Make it week two.', status: 'open' }]);
});

test('an answer on a comment opened again leaves it to be handed off', async ({ page }) => {
  await handOff(page);
  const id = comments()[0].id;
  // Without the reader's new words: the agent read the file before them.
  const before = onDisk();
  const card = getCard(page, 'Which week is that?');
  await card.getByText('Which week is that?').click();
  await card.getByRole('button', { name: 'Write a reply...' }).click();
  await card.getByPlaceholder('Write a reply...').fill('Or week two?');
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect.poll(() => comments()[0].replies?.length).toBe(1);

  const answered = before.replace(/@comment\{/, () => {
    const reply = { id: 'r-agent', text: 'Week one.', author: 'Claude', agent: true };
    const replies = JSON.stringify([{ ...reply, timestamp: new Date().toISOString() }]);
    return `@comment{"replies":${replies},`;
  });
  writeFileSync(file, resolveComment(answered, id));
  await expect(openAgain(page)).toBeVisible();
  // One message for all of it.
  await expect(page.getByText(/It's open again\. .*1 reply added externally/)).toBeVisible();
  await expect
    .poll(() => comments()[0])
    .toMatchObject({ status: 'open', replies: [{ text: 'Week one.' }, { text: 'Or week two?' }] });
  await expect(page.getByTestId('handoff-button')).toHaveText(/Hand off\s*1$/);
});

test('two windows with the file open bring it back once, and the reader’s Resolve holds', async ({
  page,
  context,
}) => {
  await handOff(page);
  const id = comments()[0].id;
  const other = await context.newPage();
  await open(other);
  await reword(page);
  await expect(getCard(other, 'Make it week two.')).toBeVisible();

  agent((text) => removeComment(text, id));
  await expect(getCard(page, 'Make it week two.')).toBeVisible();
  await expect(getCard(other, 'Make it week two.')).toBeVisible();
  await expect.poll(comments).toMatchObject([{ id, text: 'Make it week two.' }]);
  await pastTheNextSave(page);
  expect(comments()).toHaveLength(1);

  await clickCardAction(page, 'Make it week two.', 'Resolve');
  await expect(getCard(other, 'Make it week two.')).toHaveCount(0);
  await pastTheNextSave(page);
  expect(comments()[0].status).toBe('resolved');
  await expect(openAgain(other)).toHaveCount(0);
  await other.close();
});

test('one deleted in another window stays deleted, and counts again once that is undone', async ({
  page,
  context,
}) => {
  await handOff(page);
  const id = comments()[0].id;
  await reword(page);
  await expect.poll(() => comments()[0].text).toBe('Make it week two.');
  const other = await context.newPage();
  await open(other);

  await clickCardAction(other, 'Make it week two.', 'Delete');
  await expect.poll(comments).toEqual([]);
  await expect(getCard(page, 'Make it week two.')).toHaveCount(0);
  await expect(openAgain(page)).toHaveCount(0);

  await other.getByRole('button', { name: 'Undo' }).click();
  await expect.poll(() => comments().length).toBe(1);
  await expect(getCard(page, 'Make it week two.')).toBeVisible();
  agent((text) => resolveComment(text, id));
  await expect.poll(() => comments()[0].status, { timeout: 8000 }).toBe('open');
  await other.close();
});

test('a comment finished as it was handed over stays finished', async ({ page }) => {
  await handOff(page);
  const id = comments()[0].id;
  agent((text) => resolveComment(text, id));
  await expect(getCard(page, 'Which week is that?')).toHaveCount(0);
  await pastTheNextSave(page);
  expect(comments()[0].status).toBe('resolved');
  // And one reworded by hand in the file is the agent's own doing.
  agent((text) => editComment(text, id, 'Done.'));
  await page.waitForTimeout(500);
  await expect(openAgain(page)).toHaveCount(0);
});
