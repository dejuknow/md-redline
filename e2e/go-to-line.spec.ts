import { test, expect, type Page } from '@playwright/test';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { resetTestAppState } from './helpers/test-state';
import { withMod } from './helpers/shortcuts';
import { switchView } from './helpers/strip';

const __dirname = dirname(fileURLToPath(import.meta.url));
// "Item N" sits on line N; line 3 is a comment marker on its own line.
const LONG = resolve(__dirname, 'fixtures/local-links/long.md');
// "Para N." sits on line N; a closed <details> holds line 63.
const DETAILS = resolve(__dirname, 'fixtures/go-to-line/details.md');

/** Where a jump lands a block: below the floating section breadcrumb
 *  (App.tsx HEADING_JUMP_OFFSET). */
const LANDING_OFFSET = 16 + 28 + 8;

test.beforeEach(async ({ page }) => {
  await resetTestAppState(page);
});

async function openLong(page: Page) {
  await page.goto(`/?file=${LONG}`);
  await expect(page.locator('.prose h1', { hasText: 'Long Document' })).toBeVisible({
    timeout: 10_000,
  });
}

const paletteInput = (page: Page) => page.getByPlaceholder('Type a command...');

function scrollTop(page: Page): Promise<number> {
  return page.evaluate(() => document.querySelector('[data-doc-page]')!.parentElement!.scrollTop);
}

/** How far the block with exactly this text sits below the scroller's top. */
function blockOffset(page: Page, selector: string, text: string): Promise<number> {
  return page.evaluate(
    ({ selector, text }) => {
      const scroller = document.querySelector('[data-doc-page]')!.parentElement!;
      const el = Array.from(scroller.querySelectorAll(selector)).find(
        (e) => e.textContent?.trim() === text,
      );
      if (!el) return Number.NaN;
      return el.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    },
    { selector, text },
  );
}

async function expectLandedOn(page: Page, selector: string, text: string) {
  await expect
    .poll(async () => Math.abs((await blockOffset(page, selector, text)) - LANDING_OFFSET), {
      timeout: 3_000,
    })
    .toBeLessThanOrEqual(3);
}

async function goToLine(page: Page, line: number) {
  await page.keyboard.press('Control+g');
  await expect(paletteInput(page)).toHaveValue(':');
  await expect(paletteInput(page)).toBeFocused();
  await page.keyboard.type(String(line));
  await page.keyboard.press('Enter');
  await expect(paletteInput(page)).toBeHidden();
}

test.describe('Go to line', () => {
  test('Ctrl+G lands the rendered view on the block holding the line, and flashes it', async ({
    page,
  }) => {
    await openLong(page);
    await goToLine(page, 80);
    // The flash waits for the smooth scroll to settle: when it shows, the
    // block is already in place.
    await expect(page.locator('.prose li', { hasText: /^Item 80$/ })).toHaveClass(
      /line-jump-flash/,
    );
    expect(
      Math.abs((await blockOffset(page, 'li', 'Item 80')) - LANDING_OFFSET),
    ).toBeLessThanOrEqual(3);
  });

  test('Back returns to where the reader was', async ({ page }) => {
    await openLong(page);
    await goToLine(page, 80);
    await expectLandedOn(page, 'li', 'Item 80');
    await page.keyboard.press('Alt+ArrowLeft');
    await expect.poll(() => scrollTop(page)).toBeLessThanOrEqual(1);
  });

  test('a line holding only a comment marker lands on the next block', async ({ page }) => {
    await openLong(page);
    await goToLine(page, 80);
    await expectLandedOn(page, 'li', 'Item 80');
    await goToLine(page, 3);
    await expect(page.locator('.prose p', { hasText: 'Intro paragraph.' })).toBeInViewport();
    await expect(page.locator('.prose li', { hasText: /^Item 80$/ })).not.toBeInViewport();
  });

  test('the palette command fills in the colon', async ({ page }) => {
    await openLong(page);
    await page.keyboard.press(withMod('k'));
    await paletteInput(page).fill('go to line');
    await page.keyboard.press('Enter');
    await expect(paletteInput(page)).toHaveValue(':');
    await expect(page.locator('[data-go-to-line]')).toHaveText('Type a line number (1–145)');
  });

  test('a line past the end goes nowhere', async ({ page }) => {
    await openLong(page);
    await page.keyboard.press('Control+g');
    await paletteInput(page).fill(':9999');
    await expect(page.locator('[data-go-to-line]')).toHaveText(
      'Line 9999 is past the end (145 lines)',
    );
    await page.keyboard.press('Enter');
    await expect(paletteInput(page)).toBeVisible();
    expect(await scrollTop(page)).toBeLessThanOrEqual(1);
  });

  test('the raw view lands on the numbered row, and flashes it', async ({ page }) => {
    await openLong(page);
    await switchView(page, 'raw');
    await expect(page.locator('.raw-view-table')).toBeVisible();
    await goToLine(page, 80);
    const row = page.locator('.raw-line[data-source-line="79"]');
    await expect(row).toHaveClass(/line-jump-flash/);
    await expect
      .poll(() =>
        // In the top third of the window, where a heading jump puts a row.
        row.evaluate((el) => el.getBoundingClientRect().top / window.innerHeight),
      )
      .toBeLessThan(0.34);
    await expect(row).toBeInViewport();
  });

  test('Ctrl+G in another text field does nothing', async ({ page }) => {
    await openLong(page);
    await page.keyboard.press(withMod('f'));
    const find = page.getByPlaceholder(/find/i);
    await expect(find).toBeFocused();
    await page.keyboard.press('Control+g');
    await expect(paletteInput(page)).toBeHidden();
  });

  test('Back after a jump that opened a <details> returns to where the reader was', async ({
    page,
  }) => {
    await page.goto(`/?file=${DETAILS}`);
    await expect(page.locator('.prose h1', { hasText: 'Details Document' })).toBeVisible({
      timeout: 10_000,
    });
    await goToLine(page, 101);
    await expectLandedOn(page, 'p', 'Para 101.');
    await goToLine(page, 63);
    await expectLandedOn(page, 'p', 'Inside the details.');
    await page.keyboard.press('Alt+ArrowLeft');
    await expectLandedOn(page, 'p', 'Para 101.');
  });
});
