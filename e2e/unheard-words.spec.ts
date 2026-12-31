import { expect, test, type Page } from '@playwright/test';
import { mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import {
  addReply,
  editComment,
  parseComments,
  removeComment,
  resolveComment,
  unresolveComment,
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

test('an agent that finishes them one by one does not get a save between two', async ({ page }) => {
  await handOff(page);
  await addComment(page, 'Monday', 'Why Monday?');
  await expect.poll(() => comments().length).toBe(2);
  await page.getByTestId('handoff-button').click();
  await reword(page);
  await expect.poll(() => comments()[0].text).toBe('Make it week two.');
  const [first, second] = comments();

  const puts: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'PUT' && r.url().endsWith('/api/file')) puts.push(r.postData() ?? '');
  });
  agent((text) => resolveComment(text, first.id));
  await expect(openAgain(page)).toBeVisible();
  agent((text) => resolveComment(text, second.id));
  await expect(getCard(page, 'Why Monday?')).toHaveCount(0);
  await page.waitForTimeout(500);
  expect(puts).toEqual([]);
  await expect.poll(comments).toMatchObject([
    { id: first.id, text: 'Make it week two.', status: 'open' },
    { id: second.id, status: 'resolved' },
  ]);
});

test('one the reader’s refused delete left in place still counts', async ({ page }) => {
  await handOff(page);
  const id = comments()[0].id;
  await reword(page);
  await expect.poll(() => comments()[0].text).toBe('Make it week two.');
  await page.route('**/api/file', (route) =>
    route.request().method() === 'PUT'
      ? route.fulfill({ status: 500, json: { error: 'disk trouble' } })
      : route.continue(),
  );
  await clickCardAction(page, 'Make it week two.', 'Delete');
  await expect(getCard(page, 'Make it week two.')).toHaveCount(0);
  await expect(page.getByText("Couldn't save").first()).toBeVisible();
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(getCard(page, 'Make it week two.')).toBeVisible();
  await page.unroute('**/api/file');

  agent((text) => resolveComment(text, id));
  await expect(openAgain(page)).toBeVisible();
  await expect.poll(() => comments()[0].status).toBe('open');
});

test('one the agent answered before it finished it opens again too', async ({ page }) => {
  await handOff(page);
  const id = comments()[0].id;
  const card = getCard(page, 'Which week is that?');
  await card.getByText('Which week is that?').click();
  await card.getByRole('button', { name: 'Write a reply...' }).click();
  await card.getByPlaceholder('Write a reply...').fill('Or week two?');
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect.poll(() => comments()[0].replies?.length).toBe(1);

  // It says what it did about the comment it was given, and takes it out after.
  agent((text) => addReply(text, id, 'Week one it is.', 'Claude'));
  await expect(getCard(page, 'Week one it is.')).toBeVisible();
  agent((text) => removeComment(text, id));
  await expect(openAgain(page)).toBeVisible();
  await expect
    .poll(comments)
    .toMatchObject([{ id, replies: [{ text: 'Or week two?' }, { text: 'Week one it is.' }] }]);
});

test('a window that missed the newest words does not put its own over them', async ({
  page,
  context,
}) => {
  await handOff(page);
  const id = comments()[0].id;
  await reword(page);
  await expect.poll(() => comments()[0].text).toBe('Make it week two.');
  // It hears of no change, as one the system put to sleep.
  const other = await context.newPage();
  await other.route('**/api/watch**', (route) => route.abort());
  await open(other);
  await expect(getCard(other, 'Make it week two.')).toBeVisible();

  await clickCardAction(page, 'Make it week two.', 'Edit');
  await page.locator('.group.rounded-lg textarea').first().fill('No, week three.');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => comments()[0].text).toBe('No, week three.');
  await page.goto('about:blank');
  agent((text) => resolveComment(text, id));
  await other.unroute('**/api/watch**');
  await expect(getCard(other, 'Make it week two.')).toHaveCount(0, { timeout: 15_000 });
  await pastTheNextSave(other);
  expect(comments()).toMatchObject([{ id, text: 'No, week three.', status: 'resolved' }]);
  await other.close();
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

test.describe('an older copy an agent saves over the newest words (#561)', () => {
  const changesBack = (page: Page) =>
    page.getByText(/An older copy of this file was saved over your changes? to/);
  const changeUndone = (page: Page) =>
    page.getByText('Your change to a comment was undone in the file.');
  /** Rewrites the file from `copy`, as an agent that read it a while ago does. */
  const saveOver = (copy: string) =>
    writeFileSync(file, copy.replaceAll('Invites go out on Monday.', 'Invites go out on Tuesday.'));

  test('gets them back, beside what the agent wrote', async ({ page }) => {
    // Nothing was handed off: the agent was told of the file some other way.
    await open(page);
    await addComment(page, 'week one', 'Which week is that?');
    await expect.poll(() => comments().length).toBe(1);
    const copy = onDisk();
    await reword(page);
    await expect.poll(() => comments()[0].text).toBe('Make it week two.');

    saveOver(copy);
    await expect(changesBack(page)).toBeVisible();
    await expect(page.getByText('Invites go out on Tuesday.')).toBeVisible();
    await expect(getCard(page, 'Make it week two.')).toBeVisible();
    await expect.poll(() => comments()[0].text).toBe('Make it week two.');
    expect(onDisk()).toContain('Invites go out on Tuesday.');

    // Also when it does so again.
    writeFileSync(file, copy.replace('Launch plan', 'Launch plan, revised'));
    await expect(page.getByRole('heading', { name: 'Launch plan, revised' })).toBeVisible();
    await expect.poll(() => comments()[0].text).toBe('Make it week two.');
  });

  test('gets a reply back, and the agent’s answer stays', async ({ page }) => {
    await handOff(page);
    const id = comments()[0].id;
    const copy = onDisk();
    const card = getCard(page, 'Which week is that?');
    await card.getByText('Which week is that?').click();
    await card.getByRole('button', { name: 'Write a reply...' }).click();
    await card.getByPlaceholder('Write a reply...').fill('Or week two?');
    await page.keyboard.press('ControlOrMeta+Enter');
    await expect.poll(() => comments()[0].replies?.length).toBe(1);

    writeFileSync(file, addReply(copy, id, 'Week one it is.', 'Claude'));
    await expect(changesBack(page)).toBeVisible();
    await expect
      .poll(() =>
        comments()[0]
          .replies?.map((r) => r.text)
          .sort(),
      )
      .toEqual(['Or week two?', 'Week one it is.']);
    await expect(getCard(page, 'Week one it is.')).toBeVisible();
    await expect(getCard(page, 'Or week two?')).toBeVisible();
    await expect(page.getByTestId('handoff-button')).toHaveText(/Hand off\s*1$/);
  });

  test('does not bring back what the reader deleted or resolved', async ({ page }) => {
    await handOff(page);
    await addComment(page, 'Monday', 'Why Monday?');
    await expect.poll(() => comments().length).toBe(2);
    const [first, second] = comments();
    const copy = onDisk();
    await clickCardAction(page, first.text, 'Delete');
    await expect.poll(() => comments().length).toBe(1);
    await clickCardAction(page, second.text, 'Resolve');
    await expect.poll(() => comments()[0].status).toBe('resolved');

    writeFileSync(file, copy.replace('Launch plan', 'Launch plan, revised'));
    await expect(page.getByText(/saved over your changes to 2 comments/)).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Launch plan, revised' })).toBeVisible();
    await expect(getCard(page, first.text)).toHaveCount(0);
    await expect.poll(comments).toMatchObject([{ id: second.id, status: 'resolved' }]);
    expect(comments()).toHaveLength(1);
  });

  test('is told apart from the file put back as it was', async ({ page }) => {
    await handOff(page);
    const copy = onDisk();
    await reword(page);
    await expect.poll(() => comments()[0].text).toBe('Make it week two.');
    // git stash, say, and git stash pop, which wants the file as git left it.
    const after = onDisk();
    writeFileSync(file, copy);
    await expect(changeUndone(page)).toBeVisible();
    await expect(getCard(page, 'Which week is that?')).toBeVisible();
    await pastTheNextSave(page);
    expect(onDisk()).toBe(copy);
    writeFileSync(file, after);
    await expect(getCard(page, 'Make it week two.')).toBeVisible();
    await pastTheNextSave(page);
    expect(onDisk()).toBe(after);

    // An older copy is still one after that.
    saveOver(copy);
    await expect(changesBack(page)).toBeVisible();
    await expect.poll(() => comments()[0].text).toBe('Make it week two.');
  });

  test('is told apart from a change made in another app', async ({ page }) => {
    await handOff(page);
    await addComment(page, 'Monday', 'Why Monday?');
    await expect.poll(() => comments().length).toBe(2);
    const [{ id }] = comments();
    await clickCardAction(page, 'Which week is that?', 'Resolve');
    await expect.poll(() => comments()[0].status).toBe('resolved');
    await clickCardAction(page, 'Why Monday?', 'Delete');
    await expect.poll(() => comments().length).toBe(1);

    // Reopened there: the file never read like this, and nothing else in it is new.
    agent((text) => unresolveComment(text, id));
    const reopened = onDisk();
    await expect(changeUndone(page)).toBeVisible();
    await expect(getCard(page, 'Which week is that?')).toBeVisible();
    await pastTheNextSave(page);
    expect(onDisk()).toBe(reopened);
  });

  test('has no news in a thread that was brought back in another app', async ({ page }) => {
    await handOff(page);
    await addComment(page, 'Monday', 'Why Monday?');
    await expect.poll(() => comments().length).toBe(2);
    const [first, second] = comments();
    agent((text) => addReply(text, first.id, 'Week one it is.', 'Claude'));
    await expect(getCard(page, first.text)).toContainText('1 new reply');
    await pastTheNextSave(page);
    const had = onDisk();
    await clickCardAction(page, first.text, 'Delete');
    await expect.poll(() => comments().length).toBe(1);
    await clickCardAction(page, second.text, 'Delete');
    await expect.poll(() => comments().length).toBe(0);

    const back = removeComment(had, second.id);
    writeFileSync(file, back);
    await expect(changeUndone(page)).toBeVisible();
    await expect(getCard(page, first.text)).toContainText('1 reply');
    // The answer keeps the time it had.
    await pastTheNextSave(page);
    expect(onDisk()).toBe(back);
  });

  test('two windows with the file open agree on it', async ({ page, context }) => {
    await handOff(page);
    const copy = onDisk();
    const other = await context.newPage();
    await open(other);
    await reword(page);
    await expect(getCard(other, 'Make it week two.')).toBeVisible();

    saveOver(copy);
    for (const window of [page, other]) {
      await expect(getCard(window, 'Make it week two.')).toBeVisible();
      await expect(window.getByText('Invites go out on Tuesday.')).toBeVisible();
    }
    await expect.poll(() => comments()[0].text).toBe('Make it week two.');
    const settled = onDisk();
    await pastTheNextSave(page);
    expect(onDisk()).toBe(settled);
    for (const window of [page, other]) {
      await expect(getCard(window, 'Make it week two.')).toBeVisible();
      await expect(window.getByText(/changed on disk|Couldn't save/)).toHaveCount(0);
    }
    await other.close();
  });

  test('gets words back that were saved, and ones that were not yet', async ({ page }) => {
    await handOff(page);
    await addComment(page, 'Monday', 'Why Monday?');
    await expect.poll(() => comments().length).toBe(2);
    const copy = onDisk();
    await reword(page);
    await expect.poll(() => comments()[0].text).toBe('Make it week two.');
    let letGo!: () => void;
    const held = new Promise<void>((done) => (letGo = done));
    await page.route('**/api/file', async (route) => {
      if (route.request().method() === 'PUT') await held;
      await route.continue();
    });
    await clickCardAction(page, 'Why Monday?', 'Delete');
    writeFileSync(file, copy.replace('Launch plan', 'Launch plan, revised'));
    letGo();

    await expect(page.getByRole('heading', { name: 'Launch plan, revised' })).toBeVisible();
    await expect(getCard(page, 'Make it week two.')).toBeVisible();
    await expect(getCard(page, 'Why Monday?')).toHaveCount(0);
    await expect.poll(comments).toMatchObject([{ text: 'Make it week two.' }]);
    expect(comments()).toHaveLength(1);
    expect(onDisk()).toContain('Launch plan, revised');
  });
});
