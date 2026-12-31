import { expect, test, type Locator, type Page } from '@playwright/test';
import { mkdtempSync, readFileSync, unlinkSync, writeFileSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import { parseComments } from '../src/lib/comment-parser';
import { grantClipboard } from './helpers/clipboard';
import { getCard, openCommentsDrawer, selectText } from './helpers/comments';
import { removeDir } from './helpers/remove-dir';
import { switchView } from './helpers/strip';
import { resetTestAppState } from './helpers/test-state';

// While an agent has the file in a review the reader sends from, a comment can go to it
// right away, without the others (#502).

const fixtures = resolve(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const marker = (id: string, anchor: string, text: string, more = '') =>
  `<!-- @comment{"id":"${id}","anchor":"${anchor}","text":"${text}","author":"Dana","timestamp":"2026-01-01T00:00:00.000Z"${more}} -->${anchor}`;
const EARLIER = marker('c-earlier', 'week one', 'Which week is that?');
const PLAN = `# Launch plan\n\nThe beta opens in ${EARLIER}.\n\nInvites go out on Monday.\n`;
let dir: string;
let file: string;

test.beforeEach(async ({ page }) => {
  dir = mkdtempSync(join(fixtures, '.send-now-'));
  file = join(dir, 'plan.md');
  writeFileSync(file, PLAN);
  await resetTestAppState(page);
});

test.afterEach(async ({ page }) => {
  await page.goto('about:blank');
  const { sessions } = (await (await page.request.get('/api/review-sessions')).json()) as {
    sessions: { id: string }[];
  };
  for (const { id } of sessions) await abort(page, id);
  await removeDir(dir);
});

const abort = (page: Page, id: string) =>
  page.request.post(`/api/review-sessions/${id}/abort`, {
    headers: { 'content-type': 'application/json' },
  });
const comments = () => parseComments(readFileSync(file, 'utf8')).comments;
const row = (page: Page) => page.getByTestId('review-banner');
const box = (page: Page) => page.locator('[data-comment-form]');
const arrow = (within: Locator) => within.getByRole('button', { name: /^More ways to/ });
const item = (page: Page, name: string) => page.getByRole('menuitem', { name });

/** Starts a review of the file, and opens it once its row is there. */
async function review(page: Page, origin: 'user' | 'agent' = 'user', filePaths = [file]) {
  const made = await page.request.post('/api/review-sessions', {
    data: { filePaths, enableResolve: false, origin },
  });
  expect(made.status()).toBe(201);
  const { sessionId } = (await made.json()) as { sessionId: string };
  await page.goto(`/?review=${encodeURIComponent(sessionId)}`);
  await expect(row(page)).toBeVisible({ timeout: 12_000 });
  await expect(page.getByRole('heading', { name: 'Launch plan' })).toBeVisible();
  /** The agent asks for feedback, and gets it once there is some. */
  const wait = async () => {
    const res = await page.request.get(`/api/review-sessions/${sessionId}/wait`);
    return (await res.json()) as { status: string; prompt: string };
  };
  return { sessionId, wait };
}

/** Opens the comment box on `words` and writes `text` in it. */
async function write(page: Page, words: string, text: string) {
  await selectText(page, words);
  await box(page).getByRole('button', { name: 'Comment' }).click();
  const field = page.getByPlaceholder('Add your comment...');
  await field.fill(text);
  return field;
}

test('goes to the waiting agent by itself, and the others stay on offer', async ({ page }) => {
  const { wait } = await review(page);
  const answer = wait();
  await expect(row(page)).toContainText('Your turn');
  await write(page, 'Monday', 'Which Monday?');
  await arrow(box(page)).click();
  await expect(item(page, 'Comment')).toContainText('Goes along when you send the rest');
  await item(page, 'Send now').click();

  const { status, prompt } = await answer;
  const mine = comments().find((c) => c.text === 'Which Monday?')!;
  expect(status).toBe('batch');
  expect(prompt).toContain(`\`${mine.id}\``);
  expect(prompt).not.toContain('c-earlier');
  await expect(page.getByText('Sent 1 comment to the agent')).toBeVisible();
  await expect(getCard(page, 'Which Monday?').locator('[data-given="sent"]')).toHaveText('Sent');
  await expect(getCard(page, 'Which week is that?').locator('[data-given]')).toHaveCount(0);

  // The rest goes the usual way.
  const rest = wait();
  await row(page).getByRole('button', { name: 'Send 1 comment' }).click();
  expect((await rest).prompt).toContain('`c-earlier`');
  await expect(page.locator('[data-given="sent"]')).toHaveCount(2);
});

test('the keys say which: with Shift it goes at once', async ({ page }) => {
  const { wait } = await review(page);
  const answer = wait();
  await write(page, 'Monday', 'Which Monday?');
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect(row(page).getByRole('button', { name: 'Send 2 comments' })).toBeEnabled();
  await expect(page.locator('[data-given]')).toHaveCount(0);

  await write(page, 'Launch', 'Of what?');
  await page.keyboard.press('ControlOrMeta+Shift+Enter');
  const { prompt } = await answer;
  const ids = comments().filter((c) => prompt.includes(`\`${c.id}\``));
  expect(ids.map((c) => c.text)).toEqual(['Of what?']);
  await expect(row(page).getByRole('button', { name: 'Send 2 comments' })).toBeEnabled();
});

test('a reply can go at once too', async ({ page }) => {
  const { wait } = await review(page);
  const first = wait();
  await row(page).getByRole('button', { name: 'Send 1 comment' }).click();
  await first;
  const card = getCard(page, 'Which week is that?');
  await expect(card.locator('[data-given="sent"]')).toHaveText('Sent');

  const second = wait();
  await card.getByText('Which week is that?').click();
  await card.getByRole('button', { name: 'Write a reply...' }).click();
  await card.getByPlaceholder('Write a reply...').fill('The one after launch?');
  await arrow(card).click();
  await item(page, 'Send now').click();
  expect((await second).prompt).toContain('`c-earlier`');
  expect(comments()[0].replies?.map((r) => r.text)).toEqual(['The one after launch?']);
  await expect(card.locator('[data-given="sent"]')).toHaveText('Sent');
  await expect(row(page).getByRole('button', { name: /^Send/ })).toHaveCount(0);
});

test('waits for an agent that is at work', async ({ page }) => {
  const { wait } = await review(page);
  const first = wait();
  await row(page).getByRole('button', { name: 'Send 1 comment' }).click();
  await first;
  await expect(row(page)).toContainText("The agent's turn");

  await write(page, 'Monday', 'Which Monday?');
  await page.keyboard.press('ControlOrMeta+Shift+Enter');
  await expect(getCard(page, 'Which Monday?').locator('[data-given="sent"]')).toHaveText('Sent');
  const mine = comments().find((c) => c.text === 'Which Monday?')!;
  expect((await wait()).prompt).toContain(`\`${mine.id}\``);
});

test('stays on offer when the file did not save', async ({ page }) => {
  await review(page);
  await page.route('**/api/file', (route) =>
    route.request().method() === 'PUT' ? route.fulfill({ status: 500 }) : route.continue(),
  );
  const batches: string[] = [];
  page.on('request', (r) => {
    if (r.url().endsWith('/batch')) batches.push(r.url());
  });
  await write(page, 'Monday', 'Which Monday?');
  await page.keyboard.press('ControlOrMeta+Shift+Enter');
  await expect(
    page.getByText("plan.md didn't save, so an agent would miss your latest changes."),
  ).toBeVisible();
  await expect(getCard(page, 'Which Monday?').locator('[data-given]')).toHaveCount(0);
  await expect(row(page).getByRole('button', { name: 'Send 2 comments' })).toBeEnabled();
  expect(batches).toEqual([]);
});

test('goes with the end of the review when that comes first', async ({ page }) => {
  const { wait } = await review(page);
  const answer = wait();
  let letGo!: () => void;
  const held = new Promise<void>((done) => (letGo = done));
  await page.route('**/api/file', async (route) => {
    if (route.request().method() === 'PUT') await held;
    await route.continue();
  });
  await write(page, 'Monday', 'Which Monday?');
  await page.keyboard.press('ControlOrMeta+Shift+Enter');
  await row(page).getByRole('button', { name: 'End review' }).click();
  await page.getByRole('button', { name: 'Send and end' }).click();
  letGo();
  const { status, prompt } = await answer;
  expect(status).toBe('done');
  for (const { id } of comments()) expect(prompt).toContain(`\`${id}\``);
  expect(comments()).toHaveLength(2);
  await expect(page.locator('[data-given="sent"]')).toHaveCount(2);
});

test('goes too when the agent saved the file at that moment', async ({ page }) => {
  const { wait } = await review(page);
  const first = wait();
  await row(page).getByRole('button', { name: 'Send 1 comment' }).click();
  await first;
  const card = getCard(page, 'Which week is that?');
  await expect(card.locator('[data-given="sent"]')).toHaveText('Sent');

  // Its own version is on disk just before the reader's gets there, which is refused.
  let saves = 0;
  await page.route('**/api/file', async (route) => {
    if (route.request().method() === 'PUT' && ++saves === 1) {
      writeFileSync(file, PLAN.replace('Invites go out', 'Invites are sent'));
    }
    await route.continue();
  });
  const second = wait();
  await card.getByText('Which week is that?').click();
  await card.getByRole('button', { name: 'Write a reply...' }).click();
  await card.getByPlaceholder('Write a reply...').fill('The one after launch?');
  await page.keyboard.press('ControlOrMeta+Shift+Enter');
  expect((await second).prompt).toContain('`c-earlier`');
  expect(saves).toBeGreaterThan(1);
  expect(comments()[0].replies?.map((r) => r.text)).toEqual(['The one after launch?']);
  expect(readFileSync(file, 'utf8')).toContain('Invites are sent');
  await expect(card.locator('[data-given="sent"]')).toHaveText('Sent');
});

/** The next save is refused: the agent's version gets to disk just before it. */
async function agentSavesFirst(page: Page, says = 'Invites are sent') {
  let saves = 0;
  let asked!: () => void;
  const sent = new Promise<void>((done) => (asked = done));
  let letGo!: () => void;
  const held = new Promise<void>((done) => (letGo = done));
  await page.route('**/api/file', async (route) => {
    if (route.request().method() === 'PUT' && ++saves === 1) {
      asked();
      await held;
      writeFileSync(file, PLAN.replace('Invites go out', says));
    }
    await route.continue();
  });
  return { sent, letGo };
}

const BACK = "The file changed on disk before your comment saved. It's back as a draft.";

test('nothing goes when a comment is back in its box, with a send or with the end', async ({
  page,
}) => {
  const { wait } = await review(page);
  const batches: string[] = [];
  page.on('request', (r) => {
    if (/\/(batch|finish)$/.test(r.url())) batches.push(r.url());
  });
  for (const [words, send] of [
    ['Monday', () => row(page).getByRole('button', { name: 'Send 2 comments' }).click()],
    [
      'Launch',
      async () => {
        await row(page).getByRole('button', { name: 'End review' }).click();
        await page.getByRole('button', { name: 'Send and end' }).click();
      },
    ],
  ] as const) {
    const { sent, letGo } = await agentSavesFirst(page, `Invites, for ${words}, go out`);
    await write(page, words, `About ${words}`);
    await page.keyboard.press('ControlOrMeta+Enter');
    await sent;
    await send();
    letGo();
    await expect(page.getByText(BACK)).toBeVisible();
    // The other one is still there to send, and the draft to post.
    await expect(row(page).getByRole('button', { name: 'Send 1 comment' })).toBeEnabled();
    await expect(page.getByText(`About ${words}`)).toBeVisible();
    await page.unroute('**/api/file');
    await page.getByRole('button', { name: 'Dismiss notification' }).click();
  }
  expect(batches).toEqual([]);
  expect(comments()).toHaveLength(1);

  const answer = wait();
  await row(page).getByRole('button', { name: 'Send 1 comment' }).click();
  expect((await answer).prompt).toContain('following IDs: `c-earlier`.');
});

test('a file put back on what the agent saved is waited for, however soon the others are done', async ({
  page,
}) => {
  const other = join(dir, 'other.md');
  writeFileSync(other, '# Other\n\nSomething else.\n');
  const { wait } = await review(page, 'user', [file, other]);
  const gate = () => {
    let open!: () => void;
    return { passed: new Promise<void>((done) => (open = done)), open: () => open() };
  };
  const [refused, again, others] = [gate(), gate(), gate()];
  const saves: string[] = [];
  await page.route('**/api/file', async (route) => {
    if (route.request().method() !== 'PUT') return route.continue();
    const { path } = route.request().postDataJSON() as { path: string };
    const nth = saves.filter((p) => p === path).length;
    saves.push(path);
    if (path === other) await others.passed;
    else if (nth === 0) {
      await refused.passed;
      writeFileSync(file, PLAN.replace('Invites go out', 'Invites are sent'));
    } else await again.passed;
    await route.continue();
  });
  let onDisk: string | undefined;
  await page.route('**/batch', async (route) => {
    onDisk = readFileSync(file, 'utf8');
    await route.continue();
  });

  const card = getCard(page, 'Which week is that?');
  await card.getByText('Which week is that?').click();
  await card.getByRole('button', { name: 'Write a reply...' }).click();
  await card.getByPlaceholder('Write a reply...').fill('June?');
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect.poll(() => saves).toEqual([file]);
  await page.locator(`[data-doc-strip] button[title^="${other}"]`).click();
  await expect(page.getByRole('heading', { name: 'Other' })).toBeVisible();
  await write(page, 'Something', 'What?');
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect.poll(() => saves).toEqual([file, other]);

  const answer = wait();
  await row(page).getByRole('button', { name: 'Send 2 comments' }).click();
  refused.open();
  await expect.poll(() => saves).toEqual([file, other, file]);
  others.open();
  await expect.poll(() => readFileSync(other, 'utf8')).toContain('What?');
  // Long enough for a send that does not wait for the reply.
  await page.waitForTimeout(500);
  again.open();
  expect((await answer).status).toBe('batch');
  expect(onDisk).toContain('June?');
  expect(onDisk).toContain('Invites are sent');
});

test('a send pressed while what the agent saved is being read waits for that too', async ({
  page,
}) => {
  const { wait } = await review(page);
  let letGo!: () => void;
  const read = new Promise<void>((done) => (letGo = done));
  let isRefused = false;
  let reads = 0;
  await page.route('**/api/file?**', async (route) => {
    if (isRefused && ++reads) await read;
    await route.continue();
  });
  await page.route('**/api/file', async (route) => {
    if (route.request().method() === 'PUT' && !isRefused) {
      writeFileSync(file, PLAN.replace('Invites go out', 'Invites are sent'));
      isRefused = true;
    }
    await route.continue();
  });
  const card = getCard(page, 'Which week is that?');
  await card.getByText('Which week is that?').click();
  await card.getByRole('button', { name: 'Write a reply...' }).click();
  await card.getByPlaceholder('Write a reply...').fill('June?');
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect.poll(() => reads).toBeGreaterThan(0);

  const answer = wait();
  await row(page).getByRole('button', { name: 'Send 1 comment' }).click();
  letGo();
  expect((await answer).status).toBe('batch');
  expect(comments()[0].replies?.map((r) => r.text)).toEqual(['June?']);
  await expect(page.getByText(/didn't save/)).toHaveCount(0);
});

test('nor is it handed off', async ({ page, context, browserName }) => {
  await grantClipboard(context, browserName);
  await page.goto(`/?file=${encodeURIComponent(file)}`);
  await expect(page.getByRole('heading', { name: 'Launch plan' })).toBeVisible();
  await page.evaluate(() => navigator.clipboard.writeText('as it was'));
  const { sent, letGo } = await agentSavesFirst(page);
  await write(page, 'Monday', 'Which Monday?');
  await page.keyboard.press('ControlOrMeta+Enter');
  await sent;
  await page.getByTestId('handoff-button').click();
  letGo();
  await expect(page.getByText(BACK)).toBeVisible();
  // Long enough for a copy that does not mind.
  await page.waitForTimeout(500);
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('as it was');
  await page.getByTestId('handoff-button').click();
  await expect(page.getByText('Copied 1 comment. Now paste into your agent.')).toBeVisible();
});

test('nor sent once its file was closed before it saved', async ({ page }) => {
  const other = join(dir, 'other.md');
  writeFileSync(other, '# Other\n');
  await review(page, 'user', [file, other]);
  let letGo!: () => void;
  const held = new Promise<void>((done) => (letGo = done));
  await page.route('**/api/file', async (route) => {
    if (route.request().method() !== 'PUT') return route.continue();
    await held;
    return route.fulfill({ status: 500 });
  });
  const batches: string[] = [];
  page.on('request', (r) => {
    if (r.url().endsWith('/batch')) batches.push(r.url());
  });
  await write(page, 'Monday', 'Which Monday?');
  await page.keyboard.press('ControlOrMeta+Shift+Enter');
  await page.locator(`[data-doc-strip] button[title^="${file}"]`).click({ button: 'middle' });
  const leave = page.getByRole('alertdialog').getByRole('button', { name: /close/i });
  await leave.click();
  letGo();
  await expect(
    page.getByText('plan.md was closed or deleted before it saved, so nothing was sent.'),
  ).toBeVisible();
  expect(batches).toEqual([]);
});

test('says so when its file was closed before it went', async ({ page }) => {
  const other = join(dir, 'other.md');
  writeFileSync(other, '# Other\n');
  await review(page, 'user', [file, other]);
  let letGo!: () => void;
  const held = new Promise<void>((done) => (letGo = done));
  await page.route('**/batch', async (route) => {
    await held;
    await route.continue();
  });
  await row(page).getByRole('button', { name: 'Send 1 comment' }).click();
  await write(page, 'Monday', 'Which Monday?');
  await page.keyboard.press('ControlOrMeta+Shift+Enter');
  await expect.poll(() => comments().length).toBe(2);
  const tab = page.locator(`[data-doc-strip] button[title^="${file}"]`);
  await tab.click({ button: 'middle' });
  await expect(
    page.getByText('plan.md closed before your comment was sent. It is still in the file.'),
  ).toBeVisible();
  letGo();
});

test('says so when the review is gone before it went', async ({ page }) => {
  const { sessionId } = await review(page);
  let letGo!: () => void;
  const held = new Promise<void>((done) => (letGo = done));
  await page.route('**/batch', async (route) => {
    await held;
    await route.continue();
  });
  // The big button is still sending when this one is asked for.
  await row(page).getByRole('button', { name: 'Send 1 comment' }).click();
  await write(page, 'Monday', 'Which Monday?');
  await page.keyboard.press('ControlOrMeta+Shift+Enter');
  expect((await abort(page, sessionId)).ok()).toBe(true);
  await expect(
    page.getByText('The review closed before your comment was sent. It is still in the file.'),
  ).toBeVisible({ timeout: 12_000 });
  letGo();
  await expect.poll(() => comments().length).toBe(2);
  await expect(getCard(page, 'Which Monday?')).toBeVisible();
});

test('there is one button without a review, and in one the agent opened', async ({ page }) => {
  await page.goto(`/?file=${encodeURIComponent(file)}`);
  await expect(page.getByRole('heading', { name: 'Launch plan' })).toBeVisible();
  await write(page, 'Monday', 'Which Monday?');
  await expect(arrow(box(page))).toHaveCount(0);
  await expect(box(page).getByText(/^(Cmd|Ctrl)\+Enter$/)).toBeVisible();
  await page.keyboard.press('ControlOrMeta+Shift+Enter');
  await expect.poll(() => comments().length).toBe(2);

  await review(page, 'agent');
  await write(page, 'Launch', 'Of what?');
  await expect(arrow(box(page))).toHaveCount(0);
});

test('the menu is worked with the keys, and Escape leaves the box as it was', async ({ page }) => {
  await review(page);
  const field = await write(page, 'Monday', 'Which Monday?');
  // Focused here: WebKit leaves buttons out of Tab unless macOS is told otherwise.
  await arrow(box(page)).focus();
  await page.keyboard.press('Enter');
  await expect(item(page, 'Comment')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(item(page, 'Send now')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(item(page, 'Send now')).toHaveCount(0);
  await expect(arrow(box(page))).toBeFocused();
  await expect(field).toHaveValue('Which Monday?');

  // With the mouse the caret stays in the words, however the menu closes.
  await field.click();
  for (const close of [() => page.keyboard.press('Escape'), () => arrow(box(page)).click()]) {
    await arrow(box(page)).click();
    await expect(item(page, 'Send now')).toBeVisible();
    await close();
    await expect(item(page, 'Send now')).toHaveCount(0);
    await expect(field).toBeFocused();
    await page.keyboard.type(' Hm?');
  }
  await expect(field).toHaveValue('Which Monday? Hm? Hm?');
});

test('in edit mode, Escape goes back to the reply and not to the document', async ({ page }) => {
  await resetTestAppState(page, { enableEditMode: true });
  await review(page);
  await page.keyboard.press('ControlOrMeta+Shift+e');
  await expect(page.locator('.cm-content')).toBeVisible();
  const card = getCard(page, 'Which week is that?');
  await card.getByText('Which week is that?').click();
  await card.getByRole('button', { name: 'Write a reply...' }).click();
  await card.getByPlaceholder('Write a reply...').fill('June?');
  await arrow(card).focus();
  await page.keyboard.press('Enter');
  await expect(item(page, 'Reply')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(item(page, 'Reply')).toHaveCount(0);
  await expect(arrow(card)).toBeFocused();
});

test('the menu opens upwards at the bottom of the window', async ({ page }) => {
  writeFileSync(file, `${PLAN}\n${'Filler.\n\n'.repeat(60)}The last line.\n`);
  await review(page);
  await write(page, 'The last line', 'Is it?');
  const button = (await arrow(box(page)).boundingBox())!;
  await arrow(box(page)).click();
  const menu = (await page.getByRole('menu', { name: 'More ways to comment' }).boundingBox())!;
  const { height, width } = page.viewportSize()!;
  expect(menu.y + menu.height).toBeLessThanOrEqual(height);
  expect(menu.x + menu.width).toBeLessThanOrEqual(width);
  // Beside its button, never over it.
  expect(menu.y >= button.y + button.height || menu.y + menu.height <= button.y).toBe(true);
  await item(page, 'Send now').click();
  await expect(getCard(page, 'Is it?').locator('[data-given="sent"]')).toHaveText('Sent');
});

test('is there in the drawer, whose Escape waits for the menu’s', async ({ page }) => {
  await review(page);
  await switchView(page, 'raw');
  await openCommentsDrawer(page);
  const drawer = page.locator('[data-comments-drawer]');
  const card = drawer.locator('.group.rounded-lg', { hasText: 'Which week is that?' });
  await card.getByText('Which week is that?').click();
  await card.getByRole('button', { name: 'Write a reply...' }).click();
  await card.getByPlaceholder('Write a reply...').fill('June?');
  await arrow(card).click();
  await expect(item(page, 'Send now')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(item(page, 'Send now')).toHaveCount(0);
  await page.keyboard.type(' July?');
  await expect(card.getByPlaceholder('Write a reply...')).toHaveValue('June? July?');
  await arrow(card).click();
  await item(page, 'Send now').click();
  await expect(card.locator('[data-given="sent"]')).toHaveText('Sent');
  expect(comments()[0].replies?.map((r) => r.text)).toEqual(['June? July?']);
});

test('what is in a deleted file is not sent, nor marked as given', async ({ page }) => {
  const other = join(dir, 'other.md');
  writeFileSync(other, `# Other\n\nSee ${marker('c-other', 'the list', 'Which list?')}.\n`);
  const { wait } = await review(page, 'user', [file, other]);
  const send = (name: string) => row(page).getByRole('button', { name });
  await expect(send('Send 2 comments')).toBeEnabled();
  unlinkSync(file);
  await expect(page.getByRole('button', { name: 'Restore file' })).toBeVisible();

  const answer = wait();
  await send('Send 2 comments').click();
  await expect(
    page.getByText('Sent 1 comment to the agent. Not those in plan.md, which was deleted.'),
  ).toBeVisible();
  const { prompt } = await answer;
  expect(prompt).toContain('`c-other`');
  expect(prompt).not.toContain('plan.md');
  await expect(getCard(page, 'Which week is that?').locator('[data-given]')).toHaveCount(0);

  // There is only the one in it left to send, until it is back.
  const rest = wait();
  await send('Send 1 comment').click();
  await expect(page.getByText('plan.md was deleted, so nothing was sent.')).toBeVisible();
  await page.getByRole('button', { name: 'Restore file' }).click();
  await expect.poll(() => comments().length).toBe(1);
  await send('Send 1 comment').click();
  expect((await rest).prompt).toContain('`c-earlier`');
  await expect(getCard(page, 'Which week is that?').locator('[data-given="sent"]')).toHaveText(
    'Sent',
  );
});

test('nor handed off', async ({ page, context, browserName }) => {
  await grantClipboard(context, browserName);
  await page.goto(`/?file=${encodeURIComponent(file)}`);
  await expect(page.getByRole('heading', { name: 'Launch plan' })).toBeVisible();
  await page.evaluate(() => navigator.clipboard.writeText('as it was'));
  unlinkSync(file);
  await expect(page.getByRole('button', { name: 'Restore file' })).toBeVisible();
  await page.getByTestId('handoff-button').click();
  await expect(page.getByText("plan.md was deleted, so an agent can't read it.")).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('as it was');
});
