import { test, expect, type Page } from '@playwright/test';
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { addComment, selectText } from './helpers/comments';
import { removeDir } from './helpers/remove-dir';
import { openSettings } from './helpers/settings';
import {
  e2eHome,
  persistedDraftsFile,
  resetTestAppState,
  setTrustedFolders,
} from './helpers/test-state';

// The trusted folders in Settings (#412): the list, taking one back, and what the
// files open from it do then. The folder is outside the one the server was started
// in, which stays open whatever the list says.

let folder: string;
let file: string;

test.beforeEach(async ({ page }) => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), 'mdr-trusted-')));
  file = join(folder, 'plan.md');
  writeFileSync(file, '# Launch plan\n\nThe beta opens in week one.\n');
  await resetTestAppState(page);
  await setTrustedFolders(page, [e2eHome, folder]);
});

test.afterEach(async ({ page }) => {
  await setTrustedFolders(page, [e2eHome]);
  await page.goto('about:blank');
  await removeDir(folder);
});

const rows = (page: Page) =>
  page.getByRole('list', { name: 'Trusted folders' }).getByRole('listitem');
const removeButton = (page: Page) => page.getByRole('button', { name: `Remove ${folder}` });

async function openFile(page: Page) {
  await page.goto(`/?file=${encodeURIComponent(file)}`);
  await expect(page.getByRole('heading', { name: 'Launch plan' })).toBeVisible({ timeout: 10_000 });
}

async function removeFolder(page: Page) {
  const settings = await openSettings(page, 'General');
  await removeButton(page).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Remove' }).click();
  await expect(removeButton(page)).toHaveCount(0);
  return settings;
}

test('lists the folders, and asks before it takes one off', async ({ page }) => {
  await openFile(page);
  const settings = await openSettings(page, 'General');
  await expect(rows(page)).toHaveCount(2);
  await expect(rows(page).first()).toContainText('Your home folder');
  await expect(rows(page).nth(1)).toHaveText(folder);

  // Escape takes back the question, not Settings.
  await removeButton(page).click();
  const question = page.getByRole('alertdialog');
  await expect(question).toContainText(`Remove ${folder}?`);
  await page.keyboard.press('Escape');
  await expect(question).toHaveCount(0);
  await expect(settings).toBeVisible();
  // Nor does a click beside the question close Settings.
  await removeButton(page).click();
  await page.mouse.click(5, 5);
  await expect(question).toHaveCount(0);
  await expect(settings).toBeVisible();
  await expect(rows(page)).toHaveCount(2);
  await page.keyboard.press('Escape');
  await expect(settings).toHaveCount(0);
});

test('a file open from a folder taken off keeps its text, and saves again once it is allowed', async ({
  page,
}) => {
  await openFile(page);
  await removeFolder(page);
  await page.keyboard.press('Escape');

  const notice = page.locator('[data-page-notices]');
  await expect(notice).toContainText('Lost access to this file’s folder');
  await expect(page.getByRole('heading', { name: 'Launch plan' })).toBeVisible();

  await addComment(page, 'week one', 'Which week is that?');
  await expect(page.locator('[data-save-failed-notice]')).toBeVisible();
  expect(readFileSync(file, 'utf8')).not.toContain('Which week');

  // Stands in for the system's folder dialog.
  await page.route('**/api/pick-folder**', async (route) => {
    await setTrustedFolders(page, [e2eHome, folder]);
    await route.fulfill({ json: { path: folder } });
  });
  await notice.getByTestId('toolbar-allow-access').click();
  await expect(notice).toHaveCount(0);
  await expect.poll(() => readFileSync(file, 'utf8')).toContain('Which week is that?');
  await expect(page.locator('[data-save-failed-notice]')).toHaveCount(0);
});

test('picking the file again with Open file… brings it back the same way', async ({ page }) => {
  await openFile(page);
  await removeFolder(page);
  await page.keyboard.press('Escape');
  const notice = page.locator('[data-page-notices]');
  await expect(notice).toContainText('Lost access to this file’s folder');
  await addComment(page, 'week one', 'Which week is that?');
  await expect(page.locator('[data-save-failed-notice]')).toBeVisible();

  await page.route('**/api/pick-file', async (route) => {
    await setTrustedFolders(page, [e2eHome, folder]);
    await route.fulfill({ json: { path: file } });
  });
  await page.keyboard.press('ControlOrMeta+o');
  await page.getByText('Open file…').click();
  await expect(notice).toHaveCount(0);
  await expect.poll(() => readFileSync(file, 'utf8')).toContain('Which week is that?');
  await expect(page.locator('[data-save-failed-notice]')).toHaveCount(0);

  // And it is followed again.
  writeFileSync(file, `${readFileSync(file, 'utf8')}\nInvites go out on Monday.\n`);
  await expect(page.getByText('Invites go out on Monday.')).toBeVisible();
});

test('another window says so too, and carries on once the folder is allowed', async ({
  page,
  context,
}) => {
  await openFile(page);
  const other = await context.newPage();
  await openFile(other);
  await removeFolder(page);
  const notice = other.locator('[data-page-notices]');
  await expect(notice).toContainText('Lost access to this file’s folder');
  await addComment(other, 'week one', 'Which week is that?');
  await expect(other.locator('[data-save-failed-notice]')).toBeVisible();

  await setTrustedFolders(page, [e2eHome, folder]);
  await expect(notice).toHaveCount(0);
  await expect.poll(() => readFileSync(file, 'utf8')).toContain('Which week is that?');
  writeFileSync(file, `${readFileSync(file, 'utf8')}\nInvites go out on Monday.\n`);
  await expect(other.getByText('Invites go out on Monday.')).toBeVisible();
  await other.close();
});

test('an unsent comment written meanwhile is there after a reload, once the folder is allowed', async ({
  page,
}) => {
  await openFile(page);
  await removeFolder(page);
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-page-notices]')).toContainText('Lost access');
  await selectText(page, 'week one');
  await page.locator('[data-comment-form] button', { hasText: 'Comment' }).click();
  await page.getByPlaceholder('Add your comment...').fill('Which week is that?');
  await expect
    .poll(() => existsSync(persistedDraftsFile) && readFileSync(persistedDraftsFile, 'utf8'))
    .toContain('Which week is that?');
  await expect(page.locator('[data-draft-save-notice]')).toHaveCount(0);

  await page.reload();
  await page.route('**/api/pick-folder**', async (route) => {
    await setTrustedFolders(page, [e2eHome, folder]);
    await route.fulfill({ json: { path: folder } });
  });
  await page.getByTestId('access-request-allow').first().click();
  await expect(page.getByRole('heading', { name: 'Launch plan' })).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText('Which week is that?')).toBeVisible();
});

test('a window that opens its stream after the removal hears of the folder being allowed', async ({
  page,
  context,
}) => {
  await setTrustedFolders(page, [e2eHome]);
  await page.goto(`/?file=${encodeURIComponent(file)}`);
  await expect(page.getByTestId('access-request').first()).toBeVisible({ timeout: 10_000 });
  // Allowed in another window.
  const other = await context.newPage();
  await setTrustedFolders(other, [e2eHome, folder]);
  await expect(page.getByRole('heading', { name: 'Launch plan' })).toBeVisible({ timeout: 10_000 });
  writeFileSync(file, `${readFileSync(file, 'utf8')}\nInvites go out on Monday.\n`);
  await expect(page.getByText('Invites go out on Monday.')).toBeVisible();
  await other.close();
});

test('nothing opens from a folder taken off until it is allowed', async ({ page }) => {
  await openFile(page);
  await removeFolder(page);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Close plan.md', exact: true }).click();

  await page.goto(`/?file=${encodeURIComponent(file)}`);
  await expect(page.getByTestId('access-request').first()).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole('heading', { name: 'Launch plan' })).toHaveCount(0);
});

test('says so when a folder could be allowed only for now (#420)', async ({ page }) => {
  await setTrustedFolders(page, [e2eHome]);
  await page.goto(`/?file=${encodeURIComponent(file)}`);
  await page.route('**/api/pick-folder**', async (route) => {
    await setTrustedFolders(page, [e2eHome, folder]);
    await route.fulfill({ json: { path: folder, saved: false } });
  });
  await page.getByTestId('access-request-allow').first().click();
  await expect(page.getByRole('heading', { name: 'Launch plan' })).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText('could not save that')).toBeVisible();
});
