import { test, expect, type Page } from '@playwright/test';
import { mkdirSync, symlinkSync, writeFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { removeDir } from './helpers/remove-dir';
import { resetTestAppState } from './helpers/test-state';

const __dirname = dirname(fileURLToPath(import.meta.url));
const JUMPS = resolve(__dirname, 'fixtures/local-links/jumps.md');
const LONG = resolve(__dirname, 'fixtures/local-links/long.md');
const LONG_MARKDOWN = resolve(__dirname, 'fixtures/local-links/long.markdown');
const EXT_LINKS = resolve(__dirname, 'fixtures/local-links/ext-links.md');
const BACK_FORWARD = resolve(__dirname, 'fixtures/local-links/back-forward.md');

/**
 * Where a jump lands a block: below the floating section breadcrumb
 * (App.tsx HEADING_JUMP_OFFSET), which the rendered view always reserves
 * room for outside the diff.
 */
const LANDING_OFFSET = 16 + 28 + 8;

test.beforeEach(async ({ page }) => {
  await resetTestAppState(page);
});

async function openJumps(page: Page) {
  await page.goto(`/?file=${JUMPS}`);
  await expect(page.locator('.prose h1', { hasText: 'Jump links' })).toBeVisible({
    timeout: 10_000,
  });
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
  await expect(page.locator('.prose h1', { hasText: 'Long Document' })).toBeAttached({
    timeout: 5_000,
  });
  await expect
    .poll(async () => Math.abs((await blockOffset(page, selector, text)) - LANDING_OFFSET), {
      timeout: 3_000,
    })
    .toBeLessThanOrEqual(3);
}

test.describe('opening a link in a background tab', () => {
  const tabFor = (page: Page, path: string) =>
    page.locator(`[data-doc-strip] button.group[title="${path}"]`);

  for (const [how, click] of [
    ['a middle click', { button: 'middle' }],
    ['Cmd/Ctrl-click', { modifiers: ['ControlOrMeta'] }],
  ] as const) {
    test(`${how} opens the file behind this one, landing on its line at the first visit`, async ({
      page,
      context,
    }) => {
      await openJumps(page);
      const popup = context.waitForEvent('page', { timeout: 1_000 }).catch(() => null);
      await page.locator('.prose a', { hasText: 'Item 80 by line suffix' }).click(click);

      await expect(tabFor(page, LONG)).toBeVisible();
      // The reader stays where they were, and the browser opened nothing.
      await expect(page.locator('.prose h1', { hasText: 'Jump links' })).toBeVisible();
      expect(await popup).toBeNull();
      expect(context.pages()).toHaveLength(1);

      await tabFor(page, LONG).click();
      await expectLandedOn(page, 'li', 'Item 80');
    });
  }

  test('a tab already open keeps the place the reader left it', async ({ page }) => {
    await openJumps(page);
    await page.locator('.prose a', { hasText: 'Item 80 by line suffix' }).click();
    await expectLandedOn(page, 'li', 'Item 80');
    await tabFor(page, JUMPS).click();
    await expect(page.locator('.prose h1', { hasText: 'Jump links' })).toBeVisible();

    await page
      .locator('.prose a', { hasText: 'Deep section by heading' })
      .click({ button: 'middle' });
    await expect(page.locator('.prose h1', { hasText: 'Jump links' })).toBeVisible();
    await tabFor(page, LONG).click();

    await expectLandedOn(page, 'li', 'Item 80');
  });

  test('a link clicked to the file afterwards lands where it points, not where the background open did', async ({
    page,
  }) => {
    await openJumps(page);
    await page
      .locator('.prose a', { hasText: 'Deep section by heading' })
      .click({ button: 'middle' });
    await expect(tabFor(page, LONG)).toBeVisible();

    await page.locator('.prose a', { hasText: 'Item 80 by line suffix' }).click();

    await expectLandedOn(page, 'li', 'Item 80');
  });
});

test.describe('opening a link into this document in the background', () => {
  const SAME_DOC_TOAST = 'That link points to this document';

  async function scrollTop(page: Page) {
    return page.evaluate(() => document.querySelector('[data-doc-page]')!.parentElement!.scrollTop);
  }

  test('a middle click on a #heading link keeps the reader in place and says why', async ({
    page,
    context,
  }) => {
    await page.goto(`/?file=${BACK_FORWARD}`);
    const link = page.locator('.prose a', { hasText: 'To the far section' });
    await expect(link).toBeVisible({ timeout: 10_000 });
    const historyLength = await page.evaluate(() => history.length);
    const popup = context.waitForEvent('page', { timeout: 1_000 }).catch(() => null);

    await link.click({ button: 'middle' });

    await expect(page.getByRole('status').filter({ hasText: SAME_DOC_TOAST })).toBeVisible();
    expect(await popup).toBeNull();
    expect(await scrollTop(page)).toBe(0);
    expect(await page.evaluate(() => history.length)).toBe(historyLength);

    // A plain click still goes there.
    await link.click();
    await expect.poll(() => scrollTop(page)).toBeGreaterThan(0);
  });

  test('Cmd/Ctrl-click on a link to this file by name keeps the reader in place', async ({
    page,
  }) => {
    await openJumps(page);
    const link = page.locator('.prose a', { hasText: 'This page by name' });
    await expect(link).toHaveAttribute('data-mdr-local-md', JUMPS);
    const historyLength = await page.evaluate(() => history.length);

    await link.click({ modifiers: ['ControlOrMeta'] });

    await expect(page.getByRole('status').filter({ hasText: SAME_DOC_TOAST })).toBeVisible();
    expect(await page.locator('[data-doc-strip] button.group').count()).toBe(1);
    // No jump recorded: a plain click would have pushed a Back entry.
    expect(await page.evaluate(() => history.length)).toBe(historyLength);
  });
});

// #291: links made for these two, in a folder of their own.
test.describe('opening odd links into this document in the background', () => {
  const DIR = resolve(__dirname, 'fixtures/local-links-tmp');
  const FILE = resolve(DIR, 'doc.md');

  test.beforeEach(async ({ page }) => {
    mkdirSync(DIR, { recursive: true });
    writeFileSync(
      FILE,
      '# Odd links\n\n[No such heading](#nowhere)\n\n[By another name](./alias.md)\n',
    );
    symlinkSync(FILE, resolve(DIR, 'alias.md'));
    await page.goto(`/?file=${encodeURIComponent(FILE)}`);
    await expect(page.locator('.prose h1')).toBeVisible({ timeout: 10_000 });
  });
  test.afterEach(() => removeDir(DIR));

  const toast = (page: Page) =>
    page.getByRole('status').filter({ hasText: 'That link points to this document' });

  test('one to a heading that is not there promises nothing', async ({ page, context }) => {
    const popup = context.waitForEvent('page', { timeout: 1_000 }).catch(() => null);
    await page.locator('.prose a', { hasText: 'No such heading' }).click({ button: 'middle' });
    expect(await popup).toBeNull();
    await expect(toast(page)).toHaveCount(0);
  });

  test('one through a symlink to this file says so, and opens no tab', async ({ page }) => {
    await page.locator('.prose a', { hasText: 'By another name' }).click({ button: 'middle' });
    await expect(toast(page)).toBeVisible();
    await expect(page.locator('[data-doc-strip] button.group')).toHaveCount(1);
  });
});

test.describe('links to a line or heading in another Markdown file', () => {
  test('a .md:N link opens the file at that line, counting comment markers', async ({ page }) => {
    await openJumps(page);
    const link = page.locator('.prose a', { hasText: 'Item 80 by line suffix' });
    await expect(link).toHaveAttribute('data-mdr-local-md', LONG);
    await expect(link).toHaveAttribute('data-mdr-line', '80');

    await link.click();

    // Line 80 of the file is "- Item 80". A standalone comment marker sits
    // above it, so landing there means the line was counted in the saved
    // file, not in the marker-free text.
    await expectLandedOn(page, 'li', 'Item 80');
  });

  test('a #L line fragment opens the file at that line', async ({ page }) => {
    await openJumps(page);
    await page.locator('.prose a', { hasText: 'Item 60 by line fragment' }).click();
    await expectLandedOn(page, 'li', 'Item 60');
  });

  test('a bare relative .md:N:C link is a local link, not a URL scheme', async ({ page }) => {
    await openJumps(page);
    const link = page.locator('.prose a', { hasText: 'with a column' });
    await expect(link).toHaveAttribute('href', '#');
    await link.click();
    await expectLandedOn(page, 'li', 'Item 90');
  });

  test('a heading fragment opens the file at that heading', async ({ page }) => {
    await openJumps(page);
    await page.locator('.prose a', { hasText: 'Deep section by heading' }).click();
    await expectLandedOn(page, 'h2', 'Deep Section');
  });

  test('a heading fragment in title case finds the lowercase heading id', async ({ page }) => {
    await openJumps(page);
    await page.locator('.prose a', { hasText: 'Deep section by title case' }).click();
    await expectLandedOn(page, 'h2', 'Deep Section');
  });

  test('a fragment with nowhere to land leaves the remembered position', async ({ page }) => {
    await openJumps(page);
    // Leave long.md reading Item 80, then come back to it through a link
    // whose heading does not exist.
    await page.locator('.prose a', { hasText: 'Item 80 by line suffix' }).click();
    await expectLandedOn(page, 'li', 'Item 80');
    await page.locator(`[data-doc-strip] button.group[title="${JUMPS}"]`).click();
    await expect(page.locator('.prose h1', { hasText: 'Jump links' })).toBeVisible();

    await page.locator('.prose a', { hasText: 'A heading that is not there' }).click();

    await expectLandedOn(page, 'li', 'Item 80');
  });

  async function expectRevealed(page: Page, act: () => Promise<void>) {
    const posts: unknown[] = [];
    await page.route('**/api/reveal', async (route) => {
      posts.push(route.request().postDataJSON());
      await route.fulfill({ status: 200, json: { success: true } });
    });
    await openJumps(page);
    // Survives only if the page is not reloaded.
    await page.evaluate(() => {
      (window as unknown as { __noReload?: boolean }).__noReload = true;
    });

    await act();

    await expect.poll(() => posts).toEqual([{ path: resolve(dirname(JUMPS), 'tool.sh') }]);
    expect(
      await page.evaluate(() => (window as unknown as { __noReload?: boolean }).__noReload),
    ).toBe(true);
    await expect(page.getByRole('status').filter({ hasText: /Could not/ })).toHaveCount(0);
    await expect(page.locator('.prose h1', { hasText: 'Jump links' })).toBeVisible();
  }

  test('a link to a non-Markdown local file reveals it instead of reloading the app', async ({
    page,
  }) => {
    await expectRevealed(page, () => page.locator('.prose a', { hasText: 'A script' }).click());
  });

  test('Enter on a focused non-Markdown link reveals it', async ({ page }) => {
    await expectRevealed(page, async () => {
      await page.locator('.prose a', { hasText: 'A script' }).focus();
      await page.keyboard.press('Enter');
    });
  });
});

test.describe('links to a .markdown file', () => {
  async function openExtLinks(page: Page) {
    await page.goto(`/?file=${EXT_LINKS}`);
    await expect(page.locator('.prose h1', { hasText: 'Markdown extension links' })).toBeVisible({
      timeout: 10_000,
    });
  }

  // The landing helper only looks for an element by text, so make sure the
  // link opened long.markdown and not some other document that has an Item 80.
  async function expectLongMarkdownActive(page: Page) {
    await expect(page.locator('.prose h1', { hasText: 'Long Document' })).toBeVisible();
    await expect(
      page.locator(`[data-doc-strip] button.group[title="${LONG_MARKDOWN}"]`),
    ).toBeVisible();
  }

  test('a plain link opens the file in a tab with its content', async ({ page }) => {
    await openExtLinks(page);
    const link = page.locator('.prose a', { hasText: 'Open the long file' });
    await expect(link).toHaveAttribute('data-mdr-local-md', LONG_MARKDOWN);
    await link.click();
    await expect(page.locator('.prose h1', { hasText: 'Long Document' })).toBeVisible();
    await expect(
      page.locator(`[data-doc-strip] button.group[title="${LONG_MARKDOWN}"]`),
    ).toBeVisible();
  });

  test('a .markdown:N link lands on that line', async ({ page }) => {
    await openExtLinks(page);
    const link = page.locator('.prose a', { hasText: 'Item 80 by line suffix' });
    await expect(link).toHaveAttribute('data-mdr-line', '80');
    await link.click();
    await expectLongMarkdownActive(page);
    await expectLandedOn(page, 'li', 'Item 80');
  });

  test('a .markdown:N:C link lands on its line', async ({ page }) => {
    await openExtLinks(page);
    await page.locator('.prose a', { hasText: 'Item 90 with a column' }).click();
    await expectLongMarkdownActive(page);
    await expectLandedOn(page, 'li', 'Item 90');
  });
});
