import { test, expect, type Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'fs';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { withMod } from './helpers/shortcuts';
import { clearPersistedPreferences, resetTestAppState } from './helpers/test-state';

// Favorites: kept by the server in <home>/.md-redline/favorite-files.json,
// shown above Recent in the opener and on the empty page. Each test works on
// files of its own under the e2e home, and starts from an empty Favorites list.

const __dirname = dirname(fileURLToPath(import.meta.url));
const SCRATCH_ROOT = resolve(__dirname, '..', '.playwright-home', 'favorite-files');

let dir = '';
let counter = 0;

async function clearFavorites(page: Page) {
  const res = await page.request.get('/api/favorite-files');
  const { paths } = (await res.json()) as { paths: string[] };
  for (const path of paths) {
    await page.request.post('/api/favorite-files', { data: { op: 'remove', path } });
  }
  const after = await page.request.get('/api/favorite-files');
  expect(((await after.json()) as { paths: string[] }).paths).toEqual([]);
}

test.beforeEach(async ({ page }, testInfo) => {
  counter += 1;
  dir = resolve(SCRATCH_ROOT, `${testInfo.project.name}-${process.pid}-${counter}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  await page.setViewportSize({ width: 1500, height: 950 });
  await resetTestAppState(page);
  await clearFavorites(page);
});

test.afterAll(() => {
  clearPersistedPreferences();
});

function seed(name: string, title: string): string {
  const path = resolve(dir, name);
  writeFileSync(path, `# ${title}\n\nA plain paragraph of neutral text.\n`);
  return path;
}

async function open(page: Page, path: string, title: string) {
  await page.goto(`/?file=${path}`);
  await expect(page.getByRole('heading', { name: title, exact: true }).first()).toBeVisible({
    timeout: 10_000,
  });
}

const opener = (page: Page) => page.locator('.fixed.inset-0').last();
const openerRow = (page: Page, name: string) =>
  opener(page).locator('[data-selected]', { hasText: name });
const empty = (page: Page) => page.getByTestId('no-file-open');

async function openOpener(page: Page) {
  await page.locator('button[title="Open file"]').first().click();
  await expect(page.getByPlaceholder('File path or name...')).toBeVisible();
}

async function favoritePaths(page: Page): Promise<string[]> {
  const res = await page.request.get('/api/favorite-files');
  return ((await res.json()) as { paths: string[] }).paths;
}

async function closeTab(page: Page, name: string) {
  await page.getByRole('button', { name: `Close ${name}`, exact: true }).click();
}

/**
 * Reload once the closed tab is saved: the open tabs are written a moment
 * after they change, and a reload before that would bring the tab back.
 */
async function reloadWithNoTabs(page: Page) {
  await expect
    .poll(() =>
      page.evaluate(() => {
        const raw = localStorage.getItem('md-redline-session');
        if (!raw) return 0;
        try {
          return (JSON.parse(raw) as { openTabs?: unknown[] }).openTabs?.length ?? 0;
        } catch {
          return 0;
        }
      }),
    )
    .toBe(0);
  await page.reload();
}

test('adding a recent file to Favorites from the opener moves it up and the favorite survives a reload', async ({
  page,
}) => {
  const a = seed('alpha-notes.md', 'Alpha Notes');
  await open(page, a, 'Alpha Notes');

  await openOpener(page);
  await expect(openerRow(page, 'alpha-notes.md')).toBeVisible();
  await expect(opener(page).getByText('Favorites', { exact: true })).toHaveCount(0);
  await expect(opener(page).getByText('Recent', { exact: true })).toBeVisible();

  await opener(page)
    .getByRole('button', { name: 'Add alpha-notes.md to Favorites', exact: true })
    .click();
  await expect(opener(page).getByText('Favorites', { exact: true })).toBeVisible();
  await expect(
    opener(page).getByRole('button', { name: 'Remove alpha-notes.md from Favorites' }),
  ).toBeVisible();
  // The only file is a favorite, so nothing is left under Recent.
  await expect(
    opener(page).getByRole('button', { name: 'Add alpha-notes.md to Favorites', exact: true }),
  ).toHaveCount(0);
  await expect(opener(page).getByText('Recent', { exact: true })).toHaveCount(0);
  await expect.poll(() => favoritePaths(page)).toHaveLength(1);

  await page.keyboard.press('Escape');
  await closeTab(page, 'alpha-notes.md');
  await expect(empty(page)).toBeVisible({ timeout: 10_000 });
  await reloadWithNoTabs(page);

  await expect(empty(page)).toBeVisible({ timeout: 10_000 });
  await expect(empty(page).getByText('Favorites', { exact: true })).toBeVisible();
  await expect(
    empty(page).getByRole('button', { name: 'Remove alpha-notes.md from Favorites' }),
  ).toBeAttached();
  await expect(
    empty(page).getByRole('button', { name: 'Add alpha-notes.md to Favorites', exact: true }),
  ).toHaveCount(0);
  // A favorite is not listed under Recent as well.
  await expect(empty(page).getByRole('button', { name: /^alpha-notes\.md/ })).toHaveCount(1);
  await expect(
    empty(page).getByRole('button', { name: 'Remove alpha-notes.md from Recent' }),
  ).toHaveCount(0);

  // The opener agrees after the reload.
  await openOpener(page);
  await expect(opener(page).getByText('Favorites', { exact: true })).toBeVisible();
  await expect(
    opener(page).getByRole('button', { name: 'Remove alpha-notes.md from Favorites' }),
  ).toBeVisible();
});

test('Ctrl/Cmd+D in the opener adds the selected row to Favorites and keeps it selected, and again removes it', async ({
  page,
}) => {
  const a = seed('first-doc.md', 'First Doc');
  const b = seed('second-doc.md', 'Second Doc');
  await open(page, a, 'First Doc');
  await open(page, b, 'Second Doc');

  await openOpener(page);
  await expect(openerRow(page, 'first-doc.md')).toBeVisible();
  await expect(openerRow(page, 'second-doc.md')).toBeVisible();

  // Arrow to first-doc.md, whatever its position among the recents.
  const input = page.getByPlaceholder('File path or name...');
  for (let i = 0; i < 6; i++) {
    if ((await openerRow(page, 'first-doc.md').getAttribute('data-selected')) === 'true') break;
    await input.press('ArrowDown');
  }
  await expect(openerRow(page, 'first-doc.md')).toHaveAttribute('data-selected', 'true');

  await input.press(withMod('d'));
  await expect(
    opener(page).getByRole('button', { name: 'Remove first-doc.md from Favorites' }),
  ).toBeVisible();
  await expect(opener(page).getByText('Favorites', { exact: true })).toBeVisible();
  await expect(openerRow(page, 'first-doc.md')).toHaveAttribute('data-selected', 'true');
  await expect(openerRow(page, 'second-doc.md')).toHaveAttribute('data-selected', 'false');
  await expect.poll(() => favoritePaths(page)).toEqual([expect.stringMatching(/first-doc\.md$/)]);

  await input.press(withMod('d'));
  await expect(
    opener(page).getByRole('button', { name: 'Add first-doc.md to Favorites', exact: true }),
  ).toBeVisible();
  await expect(opener(page).getByText('Favorites', { exact: true })).toHaveCount(0);
  await expect(openerRow(page, 'first-doc.md')).toHaveAttribute('data-selected', 'true');
  await expect.poll(() => favoritePaths(page)).toEqual([]);
});

test('the empty page removes a file from Favorites with its star button', async ({ page }) => {
  const a = seed('kept-doc.md', 'Kept Doc');
  await open(page, a, 'Kept Doc');
  const res = await page.request.post('/api/favorite-files', { data: { op: 'add', path: a } });
  expect(res.ok()).toBe(true);
  await closeTab(page, 'kept-doc.md');
  await expect(empty(page)).toBeVisible({ timeout: 10_000 });
  await reloadWithNoTabs(page);
  await expect(empty(page)).toBeVisible({ timeout: 10_000 });

  await expect(empty(page).getByText('Favorites', { exact: true })).toBeVisible();
  const favoriteRow = empty(page).getByRole('button', { name: /^kept-doc\.md/ });
  await favoriteRow.hover();
  await empty(page).getByRole('button', { name: 'Remove kept-doc.md from Favorites' }).click();

  await expect(empty(page).getByText('Favorites', { exact: true })).toHaveCount(0);
  await expect(
    empty(page).getByRole('button', { name: 'Remove kept-doc.md from Favorites' }),
  ).toHaveCount(0);
  await expect.poll(() => favoritePaths(page)).toEqual([]);
  // The file is an ordinary recent again.
  await expect(
    empty(page).getByRole('button', { name: 'Add kept-doc.md to Favorites', exact: true }),
  ).toBeAttached();

  // From the keyboard, focus follows the file to its new place each way.
  await empty(page)
    .getByRole('button', { name: 'Add kept-doc.md to Favorites', exact: true })
    .focus();
  await page.keyboard.press('Enter');
  await expect(
    empty(page).getByRole('button', { name: 'Remove kept-doc.md from Favorites' }),
  ).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(
    empty(page).getByRole('button', { name: 'Add kept-doc.md to Favorites', exact: true }),
  ).toBeFocused();
  await expect.poll(() => favoritePaths(page)).toEqual([]);
});

test('the command palette adds and removes the open file', async ({ page }) => {
  const a = seed('palette-doc.md', 'Palette Doc');
  await open(page, a, 'Palette Doc');

  await page.keyboard.press(withMod('k'));
  const input = page.getByPlaceholder('Type a command...');
  await input.fill('favorites');
  await expect(page.getByText('Remove this file from Favorites')).toHaveCount(0);
  await page.getByText('Add this file to Favorites', { exact: true }).click();
  await expect.poll(() => favoritePaths(page)).toEqual([expect.stringMatching(/palette-doc\.md$/)]);

  await page.keyboard.press(withMod('k'));
  await page.getByPlaceholder('Type a command...').fill('favorites');
  await expect(page.getByText('Remove this file from Favorites', { exact: true })).toBeVisible();
  await expect(page.getByText('Add this file to Favorites', { exact: true })).toHaveCount(0);
  await page.getByText('Remove this file from Favorites', { exact: true }).click();
  await expect.poll(() => favoritePaths(page)).toEqual([]);
});

test('renaming a favorite in the app carries it to the new name', async ({ page }) => {
  await resetTestAppState(page, { enableEditMode: true });
  const a = seed('draft-name.md', 'Draft Name');
  await open(page, a, 'Draft Name');
  await page.keyboard.press(withMod('k'));
  await page.getByPlaceholder('Type a command...').fill('favorites');
  await page.getByText('Add this file to Favorites', { exact: true }).click();
  await expect.poll(() => favoritePaths(page)).toEqual([expect.stringMatching(/draft-name\.md$/)]);

  // Rename from the explorer row's menu, as the file-actions specs do.
  const panel = page.locator('[data-sidebar-panel]');
  if ((await panel.count()) === 0) {
    await page.locator('[data-sidebar-rail] button[title^="Show Explorer"]').click();
  }
  await expect(panel).toBeVisible();
  await panel.locator(`[data-file-path="${a}"]`).click({ button: 'right' });
  await page.locator('.context-menu-enter').getByText('Rename…').click();
  const field = page.getByRole('textbox', { name: 'File name' });
  await field.fill('final-name');
  await field.press('Enter');
  const renamed = resolve(dir, 'final-name.md');
  await expect(page.locator(`[data-doc-strip] button[title^="${renamed}"]`)).toBeVisible({
    timeout: 10_000,
  });

  await expect.poll(() => favoritePaths(page)).toEqual([expect.stringMatching(/final-name\.md$/)]);
  await openOpener(page);
  await expect(opener(page).getByText('Favorites', { exact: true })).toBeVisible();
  await expect(
    opener(page).getByRole('button', { name: 'Remove final-name.md from Favorites' }),
  ).toBeVisible();
  await expect(opener(page).getByText('draft-name.md', { exact: true })).toHaveCount(0);
});

test('Add to Favorites in the explorer row menu adds, and Remove from Favorites in the tab menu removes', async ({
  page,
}) => {
  const a = seed('menu-doc.md', 'Menu Doc');
  await open(page, a, 'Menu Doc');

  const panel = page.locator('[data-sidebar-panel]');
  if ((await panel.count()) === 0) {
    await page.locator('[data-sidebar-rail] button[title^="Show Explorer"]').click();
  }
  await expect(panel).toBeVisible();
  await panel.locator(`[data-file-path="${a}"]`).click({ button: 'right' });
  const menu = page.locator('.context-menu-enter');
  await expect(menu.getByText('Remove from Favorites', { exact: true })).toHaveCount(0);
  await menu.getByText('Add to Favorites', { exact: true }).click();
  await expect.poll(() => favoritePaths(page)).toEqual([expect.stringMatching(/menu-doc\.md$/)]);

  await page.locator(`[data-doc-strip] button[title^="${a}"]`).first().click({ button: 'right' });
  await expect(menu.getByText('Add to Favorites', { exact: true })).toHaveCount(0);
  await menu.getByText('Remove from Favorites', { exact: true }).click();
  await expect.poll(() => favoritePaths(page)).toEqual([]);
});

async function showExplorer(page: Page) {
  const panel = page.locator('[data-sidebar-panel]');
  if ((await panel.count()) === 0) {
    await page.locator('[data-sidebar-rail] button[title^="Show Explorer"]').click();
  }
  await expect(panel).toBeVisible();
  return panel;
}

test('a menu change says so with Undo, and the explorer row shows a star', async ({ page }) => {
  const a = seed('notice-host.md', 'Notice Host');
  // Never opened: undoing its add must not put it in Recent.
  const b = seed('notice-doc.md', 'Notice Doc');
  await open(page, a, 'Notice Host');
  const panel = await showExplorer(page);
  const row = panel.locator(`[data-file-path="${b}"]`);
  await expect(row.locator('[title="Favorite"]')).toHaveCount(0);

  await row.click({ button: 'right' });
  await page.locator('.context-menu-enter').getByText('Add to Favorites', { exact: true }).click();
  await expect(page.getByText('Added notice-doc.md to Favorites.')).toBeVisible();
  await expect(row.locator('[title="Favorite"]')).toBeVisible();
  await expect.poll(() => favoritePaths(page)).toEqual([expect.stringMatching(/notice-doc\.md$/)]);

  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect.poll(() => favoritePaths(page)).toEqual([]);
  await expect(row.locator('[title="Favorite"]')).toHaveCount(0);

  await openOpener(page);
  await expect(openerRow(page, 'notice-host.md')).toBeVisible();
  await expect(openerRow(page, 'notice-doc.md')).toHaveCount(0);
});
