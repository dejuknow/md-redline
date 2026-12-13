import { test, expect, type Page } from '@playwright/test';
import { writeFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { TEST_DOC_BASELINE } from './helpers/fixture-baselines';
import { resetTestAppState } from './helpers/test-state';

// Reordering comment templates in Settings. Runs in WebKit too: the desktop
// app draws with it, and its shell takes native drags, which is why the list
// reorders with pointer events.

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURE = resolve(__dirname, 'fixtures/test-doc.md');

test.beforeEach(async ({ page }) => {
  writeFileSync(FIXTURE, TEST_DOC_BASELINE);
  await resetTestAppState(page);
});

async function openFixture(page: Page) {
  await page.goto(`/?file=${FIXTURE}`);
  await expect(page.getByRole('heading', { name: 'Test Document' })).toBeVisible({
    timeout: 10_000,
  });
}

test.describe('Template reorder', () => {
  async function openTemplates(page: Page) {
    await page.locator('button[title*="Settings"]').click();
    const panel = page.locator('.fixed.inset-0');
    await panel.getByRole('button', { name: 'Templates' }).click();
    return panel;
  }

  async function labels(page: Page) {
    return page
      .locator('[data-template-row] .font-medium')
      .evaluateAll((els) => els.map((el) => el.textContent));
  }

  /**
   * Press a row and drag it in several steps (as a hand would) onto the top
   * or bottom edge of another row. Releases unless told to hold.
   */
  async function dragRow(page: Page, from: string, onto: string, below: boolean, hold = false) {
    const row = page.locator('[data-template-row]', { hasText: from });
    const target = page.locator('[data-template-row]', { hasText: onto });
    const a = (await row.boundingBox())!;
    const b = (await target.boundingBox())!;
    await page.mouse.move(a.x + 40, a.y + a.height / 2);
    await page.mouse.down();
    await page.mouse.move(a.x + 40, a.y + a.height / 2 + (below ? 8 : -8), { steps: 2 });
    await page.mouse.move(a.x + 40, b.y + (below ? b.height - 4 : 4), { steps: 8 });
    if (!hold) await page.mouse.up();
  }

  test('dragging a template moves it, and the new order is saved', async ({ page }) => {
    await openFixture(page);
    await openTemplates(page);
    expect((await labels(page)).slice(0, 4)).toEqual([
      'Agreed',
      'Rewrite this',
      'Add detail',
      'Remove',
    ]);

    // Up, onto the top row.
    await dragRow(page, 'Add detail', 'Agreed', false);
    await expect
      .poll(() => labels(page).then((l) => l.slice(0, 4)))
      .toEqual(['Add detail', 'Agreed', 'Rewrite this', 'Remove']);

    // Down, past the last row.
    await dragRow(page, 'Agreed', 'Out of scope', true);
    await expect.poll(() => labels(page).then((l) => l.at(-1))).toBe('Agreed');

    // Saved: still in that order after Settings closes and the page loads again.
    await page.keyboard.press('Escape');
    await openFixture(page);
    await openTemplates(page);
    const saved = await labels(page);
    expect(saved[0]).toBe('Add detail');
    expect(saved.at(-1)).toBe('Agreed');
  });

  test('Escape mid-drag puts the template back and keeps Settings open', async ({ page }) => {
    await openFixture(page);
    const panel = await openTemplates(page);
    const before = await labels(page);
    await dragRow(page, 'Add detail', 'Agreed', false, true);
    await expect.poll(() => labels(page).then((l) => l[0])).toBe('Add detail');
    await page.keyboard.press('Escape');
    await page.mouse.up();
    await expect.poll(() => labels(page)).toEqual(before);
    await expect(panel).toBeVisible();
  });

  test('releasing a drag over the backdrop keeps Settings open', async ({ page }) => {
    await openFixture(page);
    const panel = await openTemplates(page);
    const dialog = page.getByRole('dialog', { name: 'Settings' });
    await dragRow(page, 'Agreed', 'Out of scope', true, true);
    // Carry on below the panel, onto the backdrop, and let go there.
    const box = (await dialog.boundingBox())!;
    const viewport = page.viewportSize()!;
    await page.mouse.move(box.x + 40, Math.min(box.y + box.height + 20, viewport.height - 2), {
      steps: 4,
    });
    await page.mouse.up();
    await expect(panel).toBeVisible();
    await expect.poll(() => labels(page).then((l) => l.at(-1))).toBe('Agreed');

    // Saved, too.
    await page.keyboard.press('Escape');
    await openFixture(page);
    await openTemplates(page);
    expect((await labels(page)).at(-1)).toBe('Agreed');
  });
});
