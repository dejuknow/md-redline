import { test, expect, type Page } from '@playwright/test';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { EDIT_MODE_DOC_BASELINE } from './helpers/fixture-baselines';
import { insertComment, parseComments } from '../src/lib/comment-parser';
import { addComment, getCard, selectText } from './helpers/comments';
import { MOD_LABEL, withMod } from './helpers/shortcuts';
import { TEST_TRASH_DIR } from './helpers/test-trash';
import { clearPersistedPreferences, resetTestAppState } from './helpers/test-state';

// File actions (New file, Duplicate, Rename, Move to Trash) sit behind the
// "Editing (beta)" setting. Each test works in a folder of its own under the
// e2e home, never the shared fixtures, and Move to Trash goes to a folder in
// that home (the server runs with MD_REDLINE_INTERNAL_TEST_TRASH_DIR), so no
// run touches a real Trash.

const __dirname = dirname(fileURLToPath(import.meta.url));
const SCRATCH_ROOT = resolve(__dirname, '..', '.playwright-home', 'file-actions');

let dir = '';
let counter = 0;

test.beforeAll(async ({ request }) => {
  // Fail before any trash request is sent if this server would use the real Trash.
  const res = await request.get('/api/platform');
  const platform = (await res.json()) as { testTrash?: boolean };
  if (platform.testTrash !== true) {
    throw new Error('The e2e server is not running with the fake Trash folder; refusing to run.');
  }
  mkdirSync(TEST_TRASH_DIR, { recursive: true });
});

test.beforeEach(async ({ page }, testInfo) => {
  counter += 1;
  dir = resolve(SCRATCH_ROOT, `${testInfo.project.name}-${process.pid}-${counter}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  await page.setViewportSize({ width: 1500, height: 950 });
  await resetTestAppState(page, { enableEditMode: true });
});

test.afterAll(() => {
  clearPersistedPreferences();
});

const SPEC_DOC = '# Spec\n\nThe first paragraph of the spec.\n\nA second paragraph here.\n';

function seed(name: string, content = SPEC_DOC): string {
  const path = resolve(dir, name);
  writeFileSync(path, content);
  return path;
}

async function open(page: Page, path: string, heading = 'Spec') {
  await page.goto(`/?file=${path}`);
  await expect(page.getByRole('heading', { name: heading, exact: true }).first()).toBeVisible({
    timeout: 10_000,
  });
}

const panel = (page: Page) => page.locator('[data-sidebar-panel]');
const row = (page: Page, path: string) => page.locator(`[data-file-path="${path}"]`);
// The title is the path, then a line for edit mode or an error, so it is matched by its start.
const tabFor = (page: Page, path: string) =>
  page.locator(`[data-doc-strip] button[title^="${path}"]`);
const menu = (page: Page) => page.locator('.context-menu-enter');
const pencil = (page: Page) => page.getByTestId('live-edit-toggle');
const editor = (page: Page) => page.locator('[data-live-editor] .cm-content');
const nameField = (page: Page) => page.getByRole('textbox', { name: 'File name' });

async function showExplorer(page: Page) {
  if ((await panel(page).count()) === 0) {
    await page
      .locator(`[data-sidebar-rail] button[title="Show Explorer (${MOD_LABEL}+B)"]`)
      .click();
  }
  await expect(panel(page)).toBeVisible();
}

async function hideExplorer(page: Page) {
  await panel(page).locator('button[title="Close panel"]').click();
  await expect(panel(page)).toHaveCount(0);
}

async function openPalette(page: Page, query: string) {
  await page.keyboard.press(withMod('k'));
  const input = page.getByPlaceholder('Type a command...');
  await input.fill(query);
  return input;
}

test('with the setting off there is no New file button and no Rename in the file menu', async ({
  page,
}) => {
  const path = seed('spec.md');
  await resetTestAppState(page, { enableEditMode: false });
  await open(page, path);
  await showExplorer(page);
  await expect(panel(page).locator('button[title="New file"]')).toHaveCount(0);
  await row(page, path).click({ button: 'right' });
  await expect(menu(page).getByText('Copy Path')).toBeVisible();
  await expect(menu(page).getByText('Rename…')).toHaveCount(0);
  await expect(menu(page).getByText('Duplicate', { exact: true })).toHaveCount(0);
  await expect(menu(page).getByText('Move to Trash')).toHaveCount(0);
});

test('New file from the header opens an empty file in edit mode', async ({ page }) => {
  const path = seed('spec.md');
  await open(page, path);
  await showExplorer(page);
  await panel(page).locator('button[title="New file"]').click();
  await nameField(page).fill('ideas');
  await nameField(page).press('Enter');

  const created = resolve(dir, 'ideas.md');
  await expect(tabFor(page, created)).toBeVisible({ timeout: 10_000 });
  await expect(pencil(page)).toHaveAttribute('data-editing', 'true');
  await expect(editor(page)).toBeVisible();
  expect(existsSync(created)).toBe(true);
  expect(readFileSync(created, 'utf-8')).toBe('');
});

test('New File… on a subfolder opens it in place and creates the file there', async ({ page }) => {
  const path = seed('spec.md');
  const notes = resolve(dir, 'notes');
  mkdirSync(notes);
  writeFileSync(resolve(notes, 'old.md'), '# Old\n');
  await open(page, path);
  await showExplorer(page);
  const folderRow = panel(page).locator(`[data-folder-path="${notes}"]`);
  await expect(folderRow).toHaveAttribute('aria-expanded', 'false');
  await folderRow.click({ button: 'right' });
  await menu(page).getByText('New File…').click();

  // The folder opens below its row; the panel stays on the folder it showed.
  await expect(nameField(page)).toHaveValue('Untitled.md');
  await expect(folderRow).toHaveAttribute('aria-expanded', 'true');
  await expect(row(page, path)).toBeVisible();
  await expect(panel(page).getByRole('button', { name: /^Go up to notes/ })).toHaveCount(0);
  await expect(row(page, resolve(notes, 'old.md'))).toBeVisible();

  await nameField(page).fill('ideas');
  await nameField(page).press('Enter');
  const created = resolve(notes, 'ideas.md');
  await expect(tabFor(page, created)).toBeVisible({ timeout: 10_000 });
  await expect(pencil(page)).toHaveAttribute('data-editing', 'true');
  expect(existsSync(created)).toBe(true);
  // Listed inside the open folder as the active file, the root unchanged.
  await expect(row(page, created)).toHaveAttribute('aria-current', 'true');
  await expect(folderRow).toHaveAttribute('aria-expanded', 'true');
  await expect(row(page, path)).toBeVisible();
});

test('a new file refused after its folder was closed says so (#454)', async ({ page }) => {
  const path = seed('spec.md');
  const notes = resolve(dir, 'notes');
  mkdirSync(notes);
  writeFileSync(resolve(notes, 'old.md'), '# Old\n');
  await open(page, path);
  await showExplorer(page);
  let send!: () => void;
  const closed = new Promise<void>((resolve) => (send = resolve));
  await page.route('**/api/files/create', async (route) => {
    await closed;
    await route.continue();
  });
  const folderRow = panel(page).locator(`[data-folder-path="${notes}"]`);
  await folderRow.click({ button: 'right' });
  await menu(page).getByText('New File…').click();
  await nameField(page).fill('old');
  await nameField(page).press('Enter');
  await folderRow.click();
  await expect(nameField(page)).toHaveCount(0);
  send();
  await expect(
    page.getByText("Couldn't create old.md. A file named old.md already exists."),
  ).toBeVisible();
  expect(readFileSync(resolve(notes, 'old.md'), 'utf-8')).toBe('# Old\n');
});

test('closing the subfolder backs out of its new file without creating one', async ({ page }) => {
  const path = seed('spec.md');
  const notes = resolve(dir, 'notes');
  mkdirSync(notes);
  await open(page, path);
  await showExplorer(page);
  const folderRow = panel(page).locator(`[data-folder-path="${notes}"]`);
  await folderRow.click({ button: 'right' });
  await menu(page).getByText('New File…').click();
  await expect(nameField(page)).toHaveValue('Untitled.md');

  await folderRow.click();
  await expect(nameField(page)).toHaveCount(0);
  await expect(folderRow).toHaveAttribute('aria-expanded', 'false');
  await expect(folderRow).toBeFocused();
  expect(readdirSync(notes)).toEqual([]);
});

test('closing the subfolder cancels a rename in progress inside it', async ({ page }) => {
  const path = seed('spec.md');
  const notes = resolve(dir, 'notes');
  mkdirSync(notes);
  const old = resolve(notes, 'old.md');
  writeFileSync(old, '# Old\n');
  await open(page, path);
  await showExplorer(page);
  const folderRow = panel(page).locator(`[data-folder-path="${notes}"]`);
  await folderRow.click();
  await expect(row(page, old)).toBeVisible();
  await row(page, old).focus();
  await page.keyboard.press('F2');
  await expect(nameField(page)).toHaveValue('old.md');
  await nameField(page).fill('half typed.md');

  await folderRow.click();
  await expect(nameField(page)).toHaveCount(0);
  await expect(folderRow).toHaveAttribute('aria-expanded', 'false');
  await expect(folderRow).toBeFocused();
  expect(readdirSync(notes)).toEqual(['old.md']);
});

test('Duplicate twice lists spec copy.md then spec copy 2.md and leaves the original alone', async ({
  page,
}) => {
  const path = seed('spec.md');
  await open(page, path);
  await showExplorer(page);
  for (const copy of ['spec copy.md', 'spec copy 2.md']) {
    await row(page, path).click({ button: 'right' });
    await menu(page).getByText('Duplicate', { exact: true }).click();
    await expect(row(page, resolve(dir, copy))).toBeVisible({ timeout: 10_000 });
  }
  expect(readFileSync(path, 'utf-8')).toBe(SPEC_DOC);
  expect(readFileSync(resolve(dir, 'spec copy.md'), 'utf-8')).toBe(SPEC_DOC);
  expect(readFileSync(resolve(dir, 'spec copy 2.md'), 'utf-8')).toBe(SPEC_DOC);
  // Nothing opens: the original is still the only tab.
  await expect(page.locator('[data-doc-strip] button[title^="/"]')).toHaveCount(1);
});

// A save refused over an agent's write: the app takes the agent's version in and
// makes the reader's comment work again on it by itself (#517).
test.describe("a file action chosen while a save is refused over an agent's write", () => {
  const NOTED = insertComment(SPEC_DOC, 'first paragraph', 'Which one?', 'Dana');

  /** Opens the noted file, runs `write`, and holds its save until the agent has written. */
  async function refuseSaveOf(page: Page, write: () => Promise<void>) {
    const path = seed('spec.md', NOTED);
    await open(page, path);
    await showExplorer(page);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let saving = false;
    await page.route('**/api/file', async (route) => {
      if (route.request().method() !== 'PUT' || saving) return route.continue();
      saving = true;
      await gate;
      await route.continue();
    });
    await write();
    await expect.poll(() => saving).toBe(true);
    const agentWrites = () => {
      writeFileSync(path, NOTED.replace('A second paragraph here.', 'A second one by the agent.'));
      release();
    };
    return { path, agentWrites };
  }

  const reply = (page: Page) => async () => {
    const card = getCard(page, 'Which one?');
    await card.getByText('Which one?').click();
    await card.getByRole('button', { name: 'Write a reply...' }).click();
    await card.locator('textarea').fill('The short one.');
    await card.locator('textarea').press(withMod('Enter'));
  };
  const choose = async (page: Page, path: string, item: string) => {
    await row(page, path).click({ button: 'right' });
    await menu(page).getByText(item, { exact: true }).click();
  };
  const refusal = (page: Page) => page.getByText(/^Save or resolve the changes/);

  for (const action of ['Duplicate', 'Rename'] as const) {
    test(`${action} waits for a reply to be put back`, async ({ page }) => {
      const { path, agentWrites } = await refuseSaveOf(page, reply(page));
      await choose(page, path, action === 'Rename' ? 'Rename…' : action);
      if (action === 'Rename') {
        await nameField(page).fill('renamed.md');
        await nameField(page).press('Enter');
      }
      agentWrites();
      const result = resolve(dir, action === 'Rename' ? 'renamed.md' : 'spec copy.md');
      await expect(row(page, result)).toBeVisible({ timeout: 10_000 });
      const text = readFileSync(result, 'utf-8');
      expect(text).toContain('A second one by the agent.');
      const [comment] = parseComments(text).comments;
      expect(comment.replies?.map((r) => r.text)).toEqual(['The short one.']);
      await expect(refusal(page)).toHaveCount(0);
    });
  }

  test('Move to Trash does not warn of a reply that was put back', async ({ page }) => {
    const { path, agentWrites } = await refuseSaveOf(page, reply(page));
    await choose(page, path, 'Move to Trash');
    agentWrites();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    await expect(dialog).not.toContainText('Unsaved changes');
    expect(readFileSync(path, 'utf-8')).toContain('The short one.');
  });

  for (const action of ['Duplicate', 'Move to Trash'] as const) {
    test(`${action} still minds a new comment that is only a draft again`, async ({ page }) => {
      const { path, agentWrites } = await refuseSaveOf(page, () =>
        addComment(page, 'second paragraph', 'Drop this one?'),
      );
      await choose(page, path, action);
      agentWrites();
      if (action === 'Duplicate') {
        await expect(refusal(page)).toBeVisible({ timeout: 10_000 });
        expect(readdirSync(dir)).toEqual(['spec.md']);
      } else {
        const dialog = page.getByRole('alertdialog');
        await expect(dialog).toContainText('Unsaved changes', { timeout: 10_000 });
      }
      expect(readFileSync(path, 'utf-8')).not.toContain('Drop this one?');
    });
  }
});

test('rename keeps the tab, edit mode, a held keystroke, a reply and an unsent draft', async ({
  page,
}) => {
  const path = seed('spec.md', EDIT_MODE_DOC_BASELINE);
  const before = seed('a-before.md', '# Before\n');
  const after = seed('z-after.md', '# After\n');
  const renamed = resolve(dir, 'renamed.md');
  // Three tabs, spec.md in the middle, so the rename must keep its position.
  await open(page, before, 'Before');
  await showExplorer(page);
  await row(page, path).click();
  await row(page, after).click();
  await tabFor(page, path).click();
  await expect(
    page.getByRole('heading', { name: 'Product Specification: User Authentication System' }),
  ).toBeVisible();
  const tabPaths = () =>
    page
      .locator('[data-doc-strip] button[title^="/"]')
      .evaluateAll((bs) => bs.map((b) => (b.getAttribute('title') ?? '').split('\n')[0]));
  await expect.poll(tabPaths).toEqual([before, path, after]);
  // Park a draft before editing: a selection in the rendered view, set aside.
  await selectText(page, 'OAuth 2.0');
  await page.locator('[data-comment-form]').getByRole('button', { name: 'Comment' }).click();
  await page.getByPlaceholder('Add your comment...').fill('Parked before the rename');
  await page.keyboard.press('Escape');
  await expect(
    page.locator('[data-draft-card]', { hasText: 'Parked before the rename' }),
  ).toBeVisible();

  await pencil(page).click();
  await expect(editor(page)).toBeVisible();

  // Hold the rename request so the typing and the reply land while it is out.
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  let renameInFlight = false;
  await page.route('**/api/files/rename', async (route) => {
    renameInFlight = true;
    await gate;
    await route.continue();
  });

  await row(page, path).click({ button: 'right' });
  await menu(page).getByText('Rename…').click();
  await nameField(page).fill('renamed');
  await nameField(page).press('Enter');
  await expect.poll(() => renameInFlight).toBe(true);

  // While the request is held: type into the editor and reply to a comment.
  const line = editor(page).locator('.cm-line', { hasText: 'Overview' }).first();
  await line.click();
  await page.keyboard.press('End');
  await page.keyboard.type(' held');
  const card = page.locator('.group.rounded-lg', { hasText: 'Too aggressive' }).first();
  await card.getByText('Too aggressive').first().click();
  // The selected card shows a quiet "Write a reply..." line that opens the field.
  await card.getByText('Write a reply...').click();
  await page.getByPlaceholder('Write a reply...').fill('A reply during the rename');
  await page.getByPlaceholder('Write a reply...').press(withMod('Enter'));
  // The reply field closes once the reply is posted; only then let the rename through.
  await expect(page.getByPlaceholder('Write a reply...')).toHaveCount(0);
  release();

  await expect(tabFor(page, renamed)).toBeVisible({ timeout: 10_000 });
  await expect(tabFor(page, path)).toHaveCount(0);
  // Same position, still editing.
  await expect.poll(tabPaths).toEqual([before, renamed, after]);
  await expect(pencil(page)).toHaveAttribute('data-editing', 'true');
  await expect
    .poll(() => (existsSync(renamed) ? readFileSync(renamed, 'utf-8') : ''), { timeout: 10_000 })
    .toContain('## Overview held');
  await expect
    .poll(() => readFileSync(renamed, 'utf-8'), { timeout: 10_000 })
    .toContain('A reply during the rename');
  expect(existsSync(path)).toBe(false);

  // The parked draft is still there on the new name.
  await pencil(page).click();
  await expect(
    page.locator('[data-draft-card]', { hasText: 'Parked before the rename' }),
  ).toBeVisible();

  // Recent files list the new name and not the old one.
  await page.locator('button[title="Open file"]').click();
  const opener = page.locator('.fixed.inset-0').last();
  await expect(opener.getByText('renamed.md').first()).toBeVisible();
  await expect(opener.getByText('spec.md', { exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');

  // The server moved the stored draft too: a fresh load of the new name has it.
  await page.goto(`/?file=${renamed}`);
  await expect(
    page.locator('[data-draft-card]', { hasText: 'Parked before the rename' }),
  ).toBeVisible({ timeout: 10_000 });
});

test('rename onto an existing name shows an inline alert and changes nothing', async ({ page }) => {
  const path = seed('spec.md');
  const other = seed('other.md', '# Other\n');
  await open(page, path);
  await showExplorer(page);
  await row(page, path).click({ button: 'right' });
  await menu(page).getByText('Rename…').click();
  await nameField(page).fill('other');
  await nameField(page).press('Enter');
  await expect(page.getByRole('alert')).toHaveText('A file named other.md already exists.');
  expect(existsSync(path)).toBe(true);
  expect(readFileSync(other, 'utf-8')).toBe('# Other\n');
  await expect(tabFor(page, path)).toBeVisible();
});

test('on a Windows host it is the Recycle Bin, everywhere it is named', async ({ page }) => {
  await page.route('**/api/platform', (route) =>
    route.fulfill({ json: { platform: 'win32', canTrash: true, testTrash: true } }),
  );
  const path = seed('spec.md');
  await open(page, path);
  await showExplorer(page);
  await page.keyboard.press(withMod('k'));
  await page.getByPlaceholder('Type a command...').fill('recycle');
  await expect(page.getByText('Move file to Recycle Bin')).toBeVisible();
  await page.keyboard.press('Escape');

  await row(page, path).click({ button: 'right' });
  await expect(menu(page).getByText('Move to Trash')).toHaveCount(0);
  await menu(page).getByText('Move to Recycle Bin').click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog.getByText('Move spec.md to the Recycle Bin?')).toBeVisible();
  await expect(dialog.getByText('You can restore it from the Recycle Bin.')).toBeVisible();
  await dialog.getByRole('button', { name: 'Move to Recycle Bin' }).click();
  await expect(page.getByText('Moved spec.md to the Recycle Bin')).toBeVisible();
});

test('Move to Trash asks first, then closes the tab and forgets the file', async ({ page }) => {
  const path = seed('spec.md');
  const keep = seed('keep.md', '# Keep\n');
  await open(page, path);
  await showExplorer(page);
  // Visit keep.md and come back, so the file is in recent files and in the
  // app's Back history when it goes.
  await row(page, keep).click();
  await expect(tabFor(page, keep)).toBeVisible();
  await row(page, path).click();
  await expect(page.getByRole('heading', { name: 'Spec', exact: true })).toBeVisible();

  await row(page, path).click({ button: 'right' });
  await menu(page).getByText('Move to Trash').click();

  const dialog = page.getByRole('alertdialog');
  await expect(dialog.getByText('Move spec.md to the Trash?')).toBeVisible();
  await expect(dialog.getByText('You can restore it from the Trash.')).toBeVisible();
  await dialog.getByRole('button', { name: 'Move to Trash' }).click();

  await expect(tabFor(page, path)).toHaveCount(0);
  await expect(row(page, path)).toHaveCount(0);
  expect(existsSync(path)).toBe(false);
  expect(readdirSync(TEST_TRASH_DIR).some((n) => n.startsWith('spec'))).toBe(true);

  // Recent files keep keep.md and no longer list spec.md.
  await page.locator('button[title="Open file"]').click();
  const opener = page.locator('.fixed.inset-0').last();
  await expect(opener.getByText('keep.md').first()).toBeVisible();
  await expect(opener.getByText('spec.md', { exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');

  // Reopen Closed Tab has nothing to bring back. The control: closing keep.md
  // normally does put the command in the palette.
  await page.keyboard.press(withMod('k'));
  const palette = page.getByPlaceholder('Type a command...');
  await palette.fill('Reopen closed');
  await expect(page.locator('.fixed.inset-0').getByText('Reopen closed tab')).toHaveCount(0);
  await palette.fill('Rename file');
  await expect(page.locator('.fixed.inset-0').getByText('Rename file…')).toBeVisible();
  await page.keyboard.press('Escape');
  await tabFor(page, keep).hover();
  await tabFor(page, keep).click({ button: 'middle' });
  await expect(tabFor(page, keep)).toHaveCount(0);
  await page.keyboard.press(withMod('k'));
  await page.getByPlaceholder('Type a command...').fill('Reopen closed');
  await expect(page.locator('.fixed.inset-0').getByText('Reopen closed tab')).toBeVisible();
  await page.keyboard.press('Escape');
  await page.keyboard.press(withMod('k'));
  await page.getByPlaceholder('Type a command...').fill('Reopen closed');
  await page.getByPlaceholder('Type a command...').press('Enter');
  await expect(tabFor(page, keep)).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Keep', exact: true })).toBeVisible();

  // The app's Back (Cmd+[) does not go to the trashed file. Back is seen to
  // act first: it lands on a file that is not spec.md.
  await page.keyboard.press('ControlOrMeta+BracketLeft');
  await expect(page.getByRole('heading', { name: 'Keep', exact: true })).toBeVisible();
  await expect(tabFor(page, path)).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Try again' })).toHaveCount(0);
});

test('the editor takes no typing while a confirmed trash is out, and takes it again when it fails', async ({
  page,
}) => {
  const path = seed('spec.md');
  await open(page, path);
  await showExplorer(page);
  await pencil(page).click();
  await expect(editor(page)).toBeVisible();

  // Hold the trash request, then answer it with a failure.
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  let trashInFlight = false;
  await page.route('**/api/files/trash', async (route) => {
    trashInFlight = true;
    await gate;
    await route.fulfill({
      status: 500,
      json: {
        error: "Couldn't move spec.md to the Trash. The file was not deleted.",
        code: 'TRASH_FAILED',
      },
    });
  });

  await row(page, path).click({ button: 'right' });
  await menu(page).getByText('Move to Trash').click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog.getByText('Move spec.md to the Trash?')).toBeVisible();
  await expect(dialog.getByText('Unsaved changes will be lost.')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Move to Trash' }).click();
  await expect.poll(() => trashInFlight).toBe(true);

  // While the trash is out, typing goes nowhere.
  await expect(editor(page)).toHaveAttribute('contenteditable', 'false');
  const line = editor(page).locator('.cm-line', { hasText: 'first paragraph' }).first();
  await line.click();
  await page.keyboard.press('End');
  await page.keyboard.type(' lost');
  await expect(editor(page)).not.toContainText('lost');

  release();
  await expect(page.getByText("Couldn't move spec.md to the Trash.")).toBeVisible();
  await expect(tabFor(page, path)).toBeVisible();
  await expect(editor(page)).toHaveAttribute('contenteditable', 'true');
  await line.click();
  await page.keyboard.press('End');
  await page.keyboard.type(' kept');
  await expect
    .poll(() => readFileSync(path, 'utf-8'), { timeout: 10_000 })
    .toContain('The first paragraph of the spec. kept');
  expect(readFileSync(path, 'utf-8')).not.toContain('lost');
});

test('F2 renames and Delete asks to trash from a focused explorer row', async ({ page }) => {
  const path = seed('spec.md');
  await open(page, path);
  await showExplorer(page);
  await row(page, path).focus();
  await page.keyboard.press('F2');
  await expect(nameField(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(nameField(page)).toHaveCount(0);
  await expect(row(page, path)).toBeVisible();

  await row(page, path).focus();
  await page.keyboard.press('Delete');
  await expect(page.getByRole('alertdialog').getByText('Move spec.md to the Trash?')).toBeVisible();
  await page.keyboard.press('Escape');
  expect(existsSync(path)).toBe(true);
});

test('Undo after a rename undoes the typing in the same editor', async ({ page }) => {
  const path = seed('spec.md');
  const renamed = resolve(dir, 'renamed.md');
  await open(page, path);
  await pencil(page).click();
  await expect(editor(page)).toBeVisible();
  const line = editor(page).locator('.cm-line', { hasText: 'The first paragraph' }).first();
  await line.click();
  await page.keyboard.press('End');
  await page.keyboard.type(' typed');
  await expect(editor(page)).toContainText('The first paragraph of the spec. typed');
  await showExplorer(page);
  await row(page, path).click({ button: 'right' });
  await menu(page).getByText('Rename…').click();
  await nameField(page).fill('renamed');
  await nameField(page).press('Enter');
  await expect(tabFor(page, renamed)).toBeVisible({ timeout: 10_000 });

  // The editor is not remounted: mark its DOM node and check it survives.
  await editor(page).evaluate((el) => ((el as HTMLElement & { __kept?: boolean }).__kept = true));
  await editor(page).click();
  await page.keyboard.press(withMod('z'));
  await expect(editor(page)).not.toContainText(' typed');
  expect(
    await editor(page).evaluate((el) => (el as HTMLElement & { __kept?: boolean }).__kept === true),
  ).toBe(true);
  await expect
    .poll(() => readFileSync(renamed, 'utf-8'), { timeout: 10_000 })
    .not.toContain(' typed');
});

test('Shift+F10 on a focused explorer row opens its menu with the first item focused', async ({
  page,
}) => {
  const path = seed('spec.md');
  await open(page, path);
  await showExplorer(page);
  await row(page, path).focus();
  await page.keyboard.press('Shift+F10');
  await expect(menu(page)).toBeVisible();
  await expect(menu(page).getByRole('button').first()).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(row(page, path)).toBeFocused();
});

test('a keyboard-raised contextmenu on a row (no pointer position) focuses the menu first item', async ({
  page,
}) => {
  // The handler half of the test above, for every platform: what a browser
  // sends for Shift+F10 is a contextmenu event at (0, 0) with no real button.
  const path = seed('spec.md');
  await open(page, path);
  await showExplorer(page);
  await row(page, path).focus();
  await row(page, path).evaluate((el) =>
    el.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 0, clientY: 0 }),
    ),
  );
  await expect(menu(page)).toBeVisible();
  await expect(menu(page).getByRole('button').first()).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu(page)).toHaveCount(0);
  await expect(row(page, path)).toBeFocused();
});

test('Duplicate file from the palette with the explorer hidden shows the copy and opens nothing', async ({
  page,
}) => {
  const path = seed('spec.md');
  await open(page, path);
  await showExplorer(page);
  await hideExplorer(page);
  const input = await openPalette(page, 'Duplicate file');
  await input.press('Enter');
  await showExplorerIfNeeded(page);
  await expect(row(page, resolve(dir, 'spec copy.md'))).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('[data-doc-strip] button[title^="/"]')).toHaveCount(1);
});

async function showExplorerIfNeeded(page: Page) {
  // The palette command opens the explorer on the folder itself.
  await expect(panel(page)).toBeVisible({ timeout: 10_000 });
}

test('Rename from the tab menu opens the field in the explorer, and hiding the panel does not reopen it', async ({
  page,
}) => {
  const path = seed('spec.md');
  await open(page, path);
  await tabFor(page, path).click({ button: 'right' });
  await menu(page).getByText('Rename…').click();
  await expect(nameField(page)).toBeVisible({ timeout: 10_000 });
  await page.keyboard.press('Escape');
  await expect(nameField(page)).toHaveCount(0);

  await hideExplorer(page);
  await showExplorer(page);
  await expect(nameField(page)).toHaveCount(0);
});

test('a New File… that waits on its folder still opens its field after the panel hides and comes back', async ({
  page,
}) => {
  const path = seed('spec.md');
  const notes = resolve(dir, 'notes');
  mkdirSync(notes);
  await open(page, path);
  await showExplorer(page);

  // The folder's listing is held, so nothing has opened yet when the panel hides.
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  let held = 0;
  await page.route('**/api/browse?*', async (route) => {
    if (new URL(route.request().url()).searchParams.get('dir') === notes) {
      held += 1;
      await released;
    }
    await route.continue().catch(() => {});
  });
  const folderRow = panel(page).locator(`[data-folder-path="${notes}"]`);
  await folderRow.click({ button: 'right' });
  await menu(page).getByText('New File…').click();
  await expect.poll(() => held).toBeGreaterThan(0);
  await expect(nameField(page)).toHaveCount(0);
  await hideExplorer(page);
  release();

  await showExplorer(page);
  await expect(nameField(page)).toHaveValue('Untitled.md', { timeout: 10_000 });
  await expect(folderRow).toHaveAttribute('aria-expanded', 'true');
  await expect(row(page, path)).toBeVisible();
  await nameField(page).fill('ideas');
  await nameField(page).press('Enter');
  await expect(tabFor(page, resolve(notes, 'ideas.md'))).toBeVisible({ timeout: 10_000 });
});

test('a rename that waits on a reveal still opens its field after the panel hides and comes back', async ({
  page,
}) => {
  const path = seed('spec.md');
  const notes = resolve(dir, 'notes');
  mkdirSync(notes);
  const inner = resolve(notes, 'inner.md');
  writeFileSync(inner, '# Inner\n');
  await open(page, path);
  await showExplorer(page);
  const folderRow = panel(page).locator(`[data-folder-path="${notes}"]`);
  await folderRow.click();
  await row(page, inner).click();
  await expect(tabFor(page, inner)).toBeVisible();
  await folderRow.click();
  await expect(folderRow).toHaveAttribute('aria-expanded', 'false');

  // The folder's listing is held, so the rename's reveal is still on its way
  // when the panel hides.
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  let held = 0;
  await page.route('**/api/browse?*', async (route) => {
    if (new URL(route.request().url()).searchParams.get('dir') === notes) {
      held += 1;
      await released;
    }
    await route.continue().catch(() => {});
  });
  await tabFor(page, inner).click({ button: 'right' });
  await menu(page).getByText('Rename…').click();
  await expect(folderRow).toHaveAttribute('aria-expanded', 'true');
  await expect.poll(() => held).toBeGreaterThan(0);
  await hideExplorer(page);
  release();

  await showExplorer(page);
  await expect(nameField(page)).toHaveValue('inner.md', { timeout: 10_000 });
  await expect(row(page, path)).toBeVisible();
});
