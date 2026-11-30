import { test, expect, type Page } from '@playwright/test';
import { writeFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { TEST_DOC_BASELINE, TEST_DOC_2_BASELINE } from './helpers/fixture-baselines';
import { resetTestAppState } from './helpers/test-state';
import { MOD_KEY } from './helpers/shortcuts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURE_1 = resolve(__dirname, 'fixtures/test-doc.md');
const FIXTURE_2 = resolve(__dirname, 'fixtures/test-doc-2.md');

test.beforeEach(async ({ page }) => {
  writeFileSync(FIXTURE_1, TEST_DOC_BASELINE);
  writeFileSync(FIXTURE_2, TEST_DOC_2_BASELINE);
  await resetTestAppState(page);
});

const tab = (page: Page, path: string) => page.locator(`[data-doc-strip] button[title="${path}"]`);

async function openBoth(page: Page) {
  await page.goto(`/?file=${FIXTURE_1}`);
  await page.locator('.prose').waitFor({ timeout: 10_000 });
  await page.locator('button[title="Open file"]').click();
  await page.getByPlaceholder('File path or name...').fill(FIXTURE_2);
  await page.getByPlaceholder('File path or name...').press('Enter');
  await expect(page.getByRole('heading', { name: 'Second Test Document' })).toBeVisible({
    timeout: 10_000,
  });
  await expect(tab(page, FIXTURE_1)).toBeVisible();
  await expect(tab(page, FIXTURE_2)).toBeVisible();
}

async function dragTab(page: Page, path: string, toX: number) {
  const box = (await tab(page, path).boundingBox())!;
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + 20, y);
  await page.mouse.down();
  // Several steps, as a hand would: the drag starts past a few pixels.
  await page.mouse.move(box.x + 30, y, { steps: 3 });
  await page.mouse.move(toX, y, { steps: 10 });
  await page.mouse.up();
}

test('dragging a tab past its neighbour reorders the strip and keeps the active tab', async ({
  page,
}) => {
  await openBoth(page);
  const paths = () =>
    page
      .locator('[data-doc-strip] button[title^="/"]')
      .evaluateAll((buttons) => buttons.map((b) => b.getAttribute('title')));
  await expect.poll(paths).toEqual([FIXTURE_1, FIXTURE_2]);

  const second = (await tab(page, FIXTURE_2).boundingBox())!;
  await dragTab(page, FIXTURE_1, second.x + second.width - 5);

  await expect.poll(paths).toEqual([FIXTURE_2, FIXTURE_1]);
  // The drag moved test-doc.md; the tab being read is still test-doc-2.md.
  await expect(page.getByRole('heading', { name: 'Second Test Document' })).toBeVisible();
  await expect(tab(page, FIXTURE_1)).not.toHaveAttribute('data-tab-dragging', '');

  // The new order is the one a restart brings back.
  await expect
    .poll(() =>
      page.evaluate(() => JSON.parse(localStorage.getItem('md-redline-session') ?? '{}').openTabs),
    )
    .toEqual([FIXTURE_2, FIXTURE_1]);
});

test('Escape during a drag puts the tab back', async ({ page }) => {
  await openBoth(page);
  const paths = () =>
    page
      .locator('[data-doc-strip] button[title^="/"]')
      .evaluateAll((buttons) => buttons.map((b) => b.getAttribute('title')));

  const first = (await tab(page, FIXTURE_1).boundingBox())!;
  const second = (await tab(page, FIXTURE_2).boundingBox())!;
  const y = first.y + first.height / 2;
  await page.mouse.move(first.x + 20, y);
  await page.mouse.down();
  await page.mouse.move(first.x + 30, y, { steps: 3 });
  await page.mouse.move(second.x + second.width - 5, y, { steps: 10 });
  await expect.poll(paths).toEqual([FIXTURE_2, FIXTURE_1]);

  await page.keyboard.press('Escape');
  await expect.poll(paths).toEqual([FIXTURE_1, FIXTURE_2]);
  await page.mouse.up();
  await expect.poll(paths).toEqual([FIXTURE_1, FIXTURE_2]);
});

test('the keyboard moves the active tab left and right', async ({ page }) => {
  await openBoth(page);
  const paths = () =>
    page
      .locator('[data-doc-strip] button[title^="/"]')
      .evaluateAll((buttons) => buttons.map((b) => b.getAttribute('title')));

  // test-doc-2.md is active and last: move it left, then back.
  await page.locator('.prose').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press(`${MOD_KEY}+Alt+Shift+BracketLeft`);
  await expect.poll(paths).toEqual([FIXTURE_2, FIXTURE_1]);
  // Already first: another press does nothing rather than wrap.
  await page.keyboard.press(`${MOD_KEY}+Alt+Shift+BracketLeft`);
  await expect.poll(paths).toEqual([FIXTURE_2, FIXTURE_1]);
  await page.keyboard.press(`${MOD_KEY}+Alt+Shift+BracketRight`);
  await expect.poll(paths).toEqual([FIXTURE_1, FIXTURE_2]);
  await expect(page.getByRole('heading', { name: 'Second Test Document' })).toBeVisible();
});
