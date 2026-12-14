import { test, expect, type Page } from '@playwright/test';
import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { ALL_THEMES } from '../src/lib/themes';
import { withMod } from './helpers/shortcuts';
import { clearPersistedPreferences, resetTestAppState } from './helpers/test-state';

const __dirname = dirname(fileURLToPath(import.meta.url));
const TEMP_FIXTURE_DIR = resolve(__dirname, '..', 'node_modules', '.md-redline-e2e');
let fixtureDir = '';
let fixturePath = '';

// One column per delimiter-row alignment, plus a column with none.
const ALIGN_DOC = [
  '# Column Alignment',
  '',
  '| Plain | Left | Center | Right |',
  '| ----- | :--- | :----: | ----: |',
  '| one   | two  | three  | four  |',
  '',
].join('\n');

const COLUMNS = [
  { name: 'Plain', cell: 'one', reading: 'start' },
  { name: 'Left', cell: 'two', reading: 'left' },
  { name: 'Center', cell: 'three', reading: 'center' },
  { name: 'Right', cell: 'four', reading: 'right' },
] as const;

test.beforeEach(async ({ page }, testInfo) => {
  mkdirSync(TEMP_FIXTURE_DIR, { recursive: true });
  fixtureDir = resolve(
    TEMP_FIXTURE_DIR,
    `table-align-${process.pid}-${testInfo.retry}-${Date.now()}`,
  );
  mkdirSync(fixtureDir, { recursive: true });
  fixturePath = resolve(fixtureDir, 'align-doc.md');
  writeFileSync(fixturePath, ALIGN_DOC);
  await resetTestAppState(page, { enableEditMode: true });
});

test.afterEach(() => {
  if (fixtureDir) rmSync(fixtureDir, { recursive: true, force: true });
});

test.afterAll(() => {
  // The theme loop persists a theme server-side into the prefs file every spec shares.
  clearPersistedPreferences();
});

async function openFixture(page: Page) {
  await page.goto(`/?file=${fixturePath}`);
  await expect(page.getByRole('heading', { name: 'Column Alignment' })).toBeVisible({
    timeout: 10_000,
  });
}

const textAlign = (loc: ReturnType<Page['locator']>) =>
  loc.evaluate((el) => getComputedStyle(el).textAlign);

test('a column aligned in the delimiter row reads aligned, header and cells, in every theme', async ({
  page,
}) => {
  await openFixture(page);
  for (const theme of ALL_THEMES) {
    await page.keyboard.press(withMod('k'));
    await page.getByPlaceholder('Type a command...').fill(`Theme: ${theme.label}`);
    await page.keyboard.press('Enter');
    await expect(page.getByPlaceholder('Type a command...')).not.toBeVisible();
    await expect(page.locator(`html[data-theme="${theme.key}"]`)).toBeVisible();

    const table = page.locator('[data-prose-column] table').first();
    for (const col of COLUMNS) {
      expect(
        await textAlign(table.locator('th', { hasText: new RegExp(`^${col.name}$`) })),
        `${theme.key} ${col.name} th`,
      ).toBe(col.reading);
      expect(
        await textAlign(table.locator('td', { hasText: new RegExp(`^${col.cell}$`) })),
        `${theme.key} ${col.name} td`,
      ).toBe(col.reading);
    }
  }
});

test('the editor grid aligns a centered column the same way', async ({ page }) => {
  await openFixture(page);
  await page.getByTestId('live-edit-toggle').click();
  const grid = page.locator('[data-live-editor] .cm-md-block-table').first();
  await expect(grid.locator('td', { hasText: /^three$/ })).toBeVisible();
  const cell = (text: string) => grid.locator('td', { hasText: new RegExp(`^${text}$`) });
  expect(await textAlign(cell('one'))).toBe('start');
  expect(await textAlign(cell('two'))).toBe('left');
  expect(await textAlign(cell('three'))).toBe('center');
  expect(await textAlign(cell('four'))).toBe('right');
});
