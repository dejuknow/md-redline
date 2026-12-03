import { test, expect, type Page } from '@playwright/test';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { resetTestAppState } from './helpers/test-state';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BACK_FORWARD = resolve(__dirname, 'fixtures/local-links/back-forward.md');

/** Where a jump lands a block: below the floating section breadcrumb (see
 *  local-link-jumps.spec.ts). */
const LANDING_OFFSET = 16 + 28 + 8;

test.beforeEach(async ({ page }) => {
  await resetTestAppState(page);
});

async function openBackForward(page: Page) {
  await page.goto(`/?file=${BACK_FORWARD}`);
  await expect(page.locator('.prose h1', { hasText: 'Back and forward' })).toBeVisible({
    timeout: 10_000,
  });
}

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
      timeout: 5_000,
    })
    .toBeLessThanOrEqual(3);
}

/**
 * The mouse Back (3) or Forward (4) button. In Chromium through the DevTools
 * protocol, which presses a trusted button the browser itself would go back
 * on, so a pass shows the page kept it from the browser. Elsewhere a
 * synthetic event, which only shows the page acts on it.
 */
async function mouseButton(page: Page, button: 3 | 4) {
  if (page.context().browser()?.browserType().name() === 'chromium') {
    const cdp = await page.context().newCDPSession(page);
    for (const type of ['mousePressed', 'mouseReleased'] as const) {
      await cdp.send('Input.dispatchMouseEvent', {
        type,
        x: 600,
        y: 400,
        button: button === 3 ? 'back' : 'forward',
        clickCount: 1,
      });
    }
    await cdp.detach();
    return;
  }
  await page.evaluate((button) => {
    const target = document.querySelector('.prose')!;
    for (const type of ['mousedown', 'mouseup']) {
      target.dispatchEvent(
        new MouseEvent(type, { button, bubbles: true, cancelable: true, composed: true }),
      );
    }
  }, button);
}

test.describe('Back and Forward', () => {
  test('a link to a place in the same document lands below the breadcrumb, and the mouse buttons go back and forward', async ({
    page,
  }) => {
    await openBackForward(page);
    await page.locator('.prose a', { hasText: 'To the far section' }).click();
    await expectLandedOn(page, 'h2', 'Far Section');
    // The app handles the link: the address does not take the fragment.
    expect(new URL(page.url()).hash).toBe('');

    await mouseButton(page, 3);
    await expect.poll(() => scrollTop(page)).toBeLessThanOrEqual(1);

    await mouseButton(page, 4);
    await expectLandedOn(page, 'h2', 'Far Section');
  });

  test('Back after a link into another file returns to the tab and the place the link was clicked', async ({
    page,
  }) => {
    await openBackForward(page);
    const link = page.locator('.prose a', { hasText: 'Into the long doc' });
    await link.scrollIntoViewIfNeeded();
    // Let the smooth scroll settle before reading where the reader is.
    await expect.poll(() => scrollTop(page)).toBeGreaterThan(200);
    let before = -1;
    await expect
      .poll(async () => {
        const now = await scrollTop(page);
        const settled = now === before;
        before = now;
        return settled;
      })
      .toBe(true);

    await link.click();
    await expect(page.locator('.prose h1', { hasText: 'Long Document' })).toBeVisible();
    await expectLandedOn(page, 'h2', 'Deep Section');

    await page.keyboard.press('ControlOrMeta+BracketLeft');
    await expect(page.locator('.prose h1', { hasText: 'Back and forward' })).toBeAttached();
    await expect
      .poll(async () => Math.abs((await scrollTop(page)) - before))
      .toBeLessThanOrEqual(2);

    await page.keyboard.press('ControlOrMeta+BracketRight');
    await expect(page.locator('.prose h1', { hasText: 'Long Document' })).toBeAttached();
    await expectLandedOn(page, 'h2', 'Deep Section');
  });

  test('Back after opening a file from the explorer returns to the file before', async ({
    page,
  }) => {
    await openBackForward(page);
    await page.locator('.prose a', { hasText: 'To the far section' }).click();
    await expectLandedOn(page, 'h2', 'Far Section');
    const before = await scrollTop(page);

    if ((await page.locator('[data-sidebar-panel]').count()) === 0) {
      await page.keyboard.press('ControlOrMeta+b');
    }
    const longInExplorer = page.locator('button.w-full[title$="/long.md"]');
    await expect(longInExplorer).toBeVisible({ timeout: 5_000 });
    await longInExplorer.click();
    await expect(page.locator('.prose h1', { hasText: 'Long Document' })).toBeVisible();

    await page.keyboard.press('ControlOrMeta+BracketLeft');
    await expect(page.locator('.prose h1', { hasText: 'Back and forward' })).toBeVisible();
    await expect
      .poll(async () => Math.abs((await scrollTop(page)) - before))
      .toBeLessThanOrEqual(2);
  });

  test('Back after a file opened from outside (mdr foo.md, an mdr:// link) returns to the file before', async ({
    page,
  }) => {
    await openBackForward(page);
    const longPath = BACK_FORWARD.replace('back-forward.md', 'long.md');
    // The desktop shell's way in for `mdr foo.md` and mdr:// links.
    await page.evaluate((file) => window.__mdrOpenTarget?.({ file }), longPath);
    await expect(page.locator('.prose h1', { hasText: 'Long Document' })).toBeVisible();

    await page.keyboard.press('ControlOrMeta+BracketLeft');
    await expect(page.locator('.prose h1', { hasText: 'Back and forward' })).toBeVisible();
    // Opening the file already shown is no jump: nothing to go back to.
    await page.evaluate((file) => window.__mdrOpenTarget?.({ file }), BACK_FORWARD);
    await page.keyboard.press('ControlOrMeta+BracketRight');
    await expect(page.locator('.prose h1', { hasText: 'Long Document' })).toBeVisible();
  });

  test('Forward reopens a tab closed since', async ({ page }) => {
    await openBackForward(page);
    await page.locator('.prose a', { hasText: 'Into the long doc' }).click();
    await expect(page.locator('.prose h1', { hasText: 'Long Document' })).toBeVisible();
    await expectLandedOn(page, 'h2', 'Deep Section');

    await page.keyboard.press('ControlOrMeta+BracketLeft');
    await expect(page.locator('.prose h1', { hasText: 'Back and forward' })).toBeAttached();

    const longTab = page.locator('[data-doc-strip] button', { hasText: 'long.md' }).first();
    await longTab.click({ button: 'right' });
    await page
      .locator('.context-menu-enter')
      .getByRole('button', { name: 'Close', exact: true })
      .click();
    await expect(page.locator('[data-doc-strip] button', { hasText: 'long.md' })).toHaveCount(0);

    await page.keyboard.press('ControlOrMeta+BracketRight');
    await expect(page.locator('.prose h1', { hasText: 'Long Document' })).toBeAttached();
    await expectLandedOn(page, 'h2', 'Deep Section');
  });

  test('Back from the outline returns to where the reader was', async ({ page }) => {
    await openBackForward(page);
    await page.keyboard.press('ControlOrMeta+k');
    const input = page.getByPlaceholder('Type a command...');
    await expect(input).toBeVisible();
    await input.fill('far section');
    await page.locator('button[data-selected]', { hasText: 'Far Section' }).click();
    await expectLandedOn(page, 'h2', 'Far Section');

    await page.keyboard.press('Alt+ArrowLeft');
    await expect.poll(() => scrollTop(page)).toBeLessThanOrEqual(1);
  });

  test("the browser's own Back and Forward (the toolbar, a swipe) move through the jumps", async ({
    page,
  }) => {
    await openBackForward(page);
    await page.locator('.prose a', { hasText: 'To the far section' }).click();
    await expectLandedOn(page, 'h2', 'Far Section');

    await page.goBack();
    await expect.poll(() => scrollTop(page)).toBeLessThanOrEqual(1);
    await expect(page.locator('.prose h1', { hasText: 'Back and forward' })).toBeVisible();

    await page.goForward();
    await expectLandedOn(page, 'h2', 'Far Section');
  });

  test('a reload keeps the history', async ({ page }) => {
    await openBackForward(page);
    await page.locator('.prose a', { hasText: 'To the far section' }).click();
    await expectLandedOn(page, 'h2', 'Far Section');

    await page.reload();
    await expect(page.locator('.prose h1', { hasText: 'Back and forward' })).toBeAttached({
      timeout: 10_000,
    });
    await expectLandedOn(page, 'h2', 'Far Section');

    await page.keyboard.press('ControlOrMeta+BracketLeft');
    await expect.poll(() => scrollTop(page)).toBeLessThanOrEqual(1);
  });

  test("the mouse Back button with nowhere to go is the browser's Back", async ({
    page,
    browserName,
  }) => {
    test.skip(browserName !== 'chromium', 'needs a trusted button press (DevTools protocol)');
    await page.goto('data:text/html,<h1>Before md-redline</h1>');
    await openBackForward(page);
    await page.locator('.prose a', { hasText: 'To the far section' }).click();
    await expectLandedOn(page, 'h2', 'Far Section');

    // The first press is md-redline's, the second the browser's.
    await mouseButton(page, 3);
    await expect.poll(() => scrollTop(page)).toBeLessThanOrEqual(1);
    expect(page.url()).not.toMatch(/^data:/);
    await mouseButton(page, 3);
    await expect.poll(() => page.url()).toMatch(/^data:/);
  });
});
