import { test, expect, type Locator, type Page } from '@playwright/test';
import { mkdirSync, readFileSync, rmSync, writeFileSync, renameSync } from 'fs';
import { resolve, dirname, join } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';
import { withMod } from './helpers/shortcuts';
import { TEST_DOC_2_BASELINE, TEST_DOC_BASELINE } from './helpers/fixture-baselines';
import { resetTestAppState } from './helpers/test-state';
import { switchView } from './helpers/strip';
import { toggleSetting } from './helpers/settings';
import { setSavedTabs } from './helpers/session';

const __dirname = dirname(fileURLToPath(import.meta.url));
const TEMP_FIXTURE_ROOT = resolve(__dirname, '..', 'node_modules', '.md-redline-e2e');
const FIXTURE_1_ORIGINAL = TEST_DOC_BASELINE;
const FIXTURE_2_ORIGINAL = TEST_DOC_2_BASELINE;
let fixtureDir = '';
let FIXTURE_1 = '';
let FIXTURE_2 = '';
let OVERFLOW_FIXTURES: string[] = [];

function resetOverflowFixtures() {
  OVERFLOW_FIXTURES.forEach((fixture, index) => {
    writeFileSync(
      fixture,
      FIXTURE_1_ORIGINAL.replace('# Test Document', `# Overflow Tab ${index + 1}`),
    );
  });
}

test.beforeEach(async ({ page }, testInfo) => {
  mkdirSync(TEMP_FIXTURE_ROOT, { recursive: true });
  fixtureDir = resolve(
    TEMP_FIXTURE_ROOT,
    `advanced-${process.pid}-${testInfo.retry}-${Date.now()}`,
  );
  mkdirSync(fixtureDir, { recursive: true });
  FIXTURE_1 = resolve(fixtureDir, 'test-doc.md');
  FIXTURE_2 = resolve(fixtureDir, 'test-doc-2.md');
  OVERFLOW_FIXTURES = Array.from({ length: 6 }, (_, index) =>
    resolve(fixtureDir, `overflow-tab-${index + 1}.md`),
  );
  writeFileSync(FIXTURE_1, FIXTURE_1_ORIGINAL);
  writeFileSync(FIXTURE_2, FIXTURE_2_ORIGINAL);
  resetOverflowFixtures();
  await resetTestAppState(page);
});

test.afterEach(() => {
  if (fixtureDir) rmSync(fixtureDir, { recursive: true, force: true });
});

async function openFixture(page: Page, fixture: string = FIXTURE_1) {
  await page.goto(`/?file=${fixture}`);
  await page.locator('.prose').waitFor({ timeout: 10_000 });
}

async function selectText(page: Page, text: string) {
  await page.evaluate((targetText) => {
    const walker = document.createTreeWalker(
      document.querySelector('.prose') || document.body,
      NodeFilter.SHOW_TEXT,
    );
    let node: Text | null;
    while ((node = walker.nextNode() as Text | null)) {
      const idx = node.textContent?.indexOf(targetText) ?? -1;
      if (idx >= 0) {
        const range = document.createRange();
        range.setStart(node, idx);
        range.setEnd(node, idx + targetText.length);
        const sel = window.getSelection()!;
        sel.removeAllRanges();
        sel.addRange(range);
        // Keep the anchor on-screen so the pill isn't hidden by its
        // anchorOffscreen guard (see helpers/comments.ts selectText).
        node.parentElement?.scrollIntoView({ block: 'nearest' });
        const rect = range.getBoundingClientRect();
        node.parentElement?.dispatchEvent(
          new MouseEvent('mouseup', {
            bubbles: true,
            clientX: rect.left + rect.width / 2,
            clientY: rect.top + rect.height / 2,
          }),
        );
        return;
      }
    }
    throw new Error(`Text "${targetText}" not found in rendered markdown`);
  }, text);
}

async function addComment(page: Page, anchorText: string, commentText: string) {
  await selectText(page, anchorText);
  const commentBtn = page.locator('[data-comment-form] button', { hasText: 'Comment' });
  await expect(commentBtn).toBeVisible({ timeout: 5000 });
  await commentBtn.click();
  await page.getByPlaceholder('Add your comment...').fill(commentText);
  await page.locator('[data-comment-form]').getByRole('button', { name: 'Comment' }).click();
  await expect(page.getByText(commentText, { exact: true })).toBeVisible();
}

function getCard(page: Page, commentText: string) {
  return page.locator('.group.rounded-lg', { hasText: commentText });
}

async function openFile(page: Page, fixture: string, expectedHeading: string) {
  await page.locator('button[title="Open file"]').click();
  await page.getByPlaceholder('File path or name...').fill(fixture);
  await page.getByPlaceholder('File path or name...').press('Enter');
  await expect(page.getByRole('heading', { name: expectedHeading })).toBeVisible({
    timeout: 10_000,
  });
}

/** Open a second file via the + tab button and the file input form. */
async function openSecondFile(page: Page) {
  await openFile(page, FIXTURE_2, 'Second Test Document');
}

// ---------------------------------------------------------------------------
// 1. Multi-tab support
// ---------------------------------------------------------------------------

test.describe('Multi-tab support', () => {
  test('open two files in separate tabs and switch between them', async ({ page }) => {
    await openFixture(page, FIXTURE_1);
    await expect(page.getByRole('heading', { name: 'Test Document' })).toBeVisible();

    await openSecondFile(page);

    // Both tabs should be visible in the tab bar
    const tabBar = page.locator('[data-doc-strip]');
    const tab1 = tabBar.locator('button', { hasText: 'test-doc.md' }).first();
    const tab2 = tabBar.locator('button', { hasText: 'test-doc-2.md' });
    await expect(tab1).toBeVisible();
    await expect(tab2).toBeVisible();

    // Switch to first tab
    await tab1.click();
    await expect(page.getByRole('heading', { name: 'Test Document' })).toBeVisible();

    // Switch back to second tab
    await tab2.click();
    await expect(page.getByRole('heading', { name: 'Second Test Document' })).toBeVisible();
  });

  test('open file shortcut handler opens the picker and loads a second tab', async ({ page }) => {
    await openFixture(page, FIXTURE_1);

    await page.evaluate((isMac) => {
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'o',
          bubbles: true,
          cancelable: true,
          metaKey: isMac,
          ctrlKey: !isMac,
        }),
      );
    }, process.platform === 'darwin');
    const fileInput = page.getByPlaceholder('File path or name...');
    await expect(fileInput).toBeVisible();
    await fileInput.fill(FIXTURE_2);
    await fileInput.press('Enter');

    await expect(page.getByRole('heading', { name: 'Second Test Document' })).toBeVisible();
    await expect(
      page.locator('[data-doc-strip] button', { hasText: 'test-doc.md' }).first(),
    ).toBeVisible();
  });

  test('closing a tab switches to an adjacent tab', async ({ page }) => {
    await openFixture(page, FIXTURE_1);
    await openSecondFile(page);

    // Close the active (second) tab — the X is a span with an SVG inside
    const tabBar = page.locator('[data-doc-strip]');
    const tab2 = tabBar.locator('button', { hasText: 'test-doc-2.md' });
    // Click the close span (the one with the SVG X icon)
    await tab2.locator('svg').click();

    // Should switch to the first tab
    await expect(page.getByRole('heading', { name: 'Test Document' })).toBeVisible();
    await expect(tab2).not.toBeVisible();
  });

  test('closing a loading tab does not poison reopening the same file', async ({ page }) => {
    await openFixture(page, FIXTURE_1);

    let delayNextLoad = true;
    await page.route('**/api/file?path=*test-doc-2.md*', async (route) => {
      if (delayNextLoad) {
        delayNextLoad = false;
        await new Promise((resolve) => setTimeout(resolve, 1200));
      }
      await route.continue();
    });

    await openSecondFile(page);

    const tabBar = page.locator('[data-doc-strip]');
    const loadingTab = tabBar.locator('button', { hasText: 'test-doc-2.md' });
    await expect(loadingTab).toBeVisible();
    await loadingTab.click({ button: 'middle' });
    await expect(loadingTab).not.toBeVisible();

    // Let the delayed response resolve; it should not reinsert hidden tab state.
    await page.waitForTimeout(1500);

    await openSecondFile(page);

    await expect(page.getByRole('heading', { name: 'Second Test Document' })).toBeVisible({
      timeout: 10_000,
    });
    await expect(tabBar.locator('button', { hasText: 'test-doc-2.md' })).toBeVisible();
  });

  test('tab badges show comment counts', async ({ page }) => {
    await openFixture(page, FIXTURE_1);

    await addComment(page, 'valid credentials', 'Tab badge test comment');

    const tabBar = page.locator('[data-doc-strip]');
    const tab1 = tabBar.locator('button', { hasText: 'test-doc.md' }).first();
    const badge = tab1.locator('span.rounded-full');
    await expect(badge).toHaveText('1');

    await addComment(page, 'brute force attacks', 'Second tab badge comment');
    await expect(badge).toHaveText('2');
  });

  test('a fully resolved file shows the resolved check, not a count, in the strip and the tab list', async ({
    page,
  }) => {
    // With the resolve workflow on, a resolved comment leaves the open count.
    // A file whose threads are all resolved has no open-count badge; it draws
    // the resolved check instead (#160), in both tab sites, with the count in
    // its tooltip.
    const marker = (id: string, anchor: string, status: 'open' | 'resolved') =>
      `<!-- @comment${JSON.stringify({
        id,
        anchor,
        text: `Comment ${id}`,
        author: 'User',
        timestamp: '2024-01-01T00:00:00.000Z',
        status,
        replies: [],
      })} -->`;
    writeFileSync(
      FIXTURE_1,
      FIXTURE_1_ORIGINAL.replace(
        'valid credentials',
        `${marker('r1', 'valid credentials', 'resolved')}valid credentials`,
      ).replace(
        'brute force attacks',
        `${marker('r2', 'brute force attacks', 'resolved')}brute force attacks`,
      ),
    );
    // Control: one open comment in another tab, so the badge locator is shown
    // to find a badge where one exists.
    writeFileSync(
      OVERFLOW_FIXTURES[0],
      FIXTURE_1_ORIGINAL.replace('# Test Document', '# Overflow Tab 1').replace(
        'valid credentials',
        `${marker('o1', 'valid credentials', 'open')}valid credentials`,
      ),
    );

    await page.setViewportSize({ width: 900, height: 900 });
    await openFixture(page, FIXTURE_1);
    await toggleSetting(page, 'Enable resolve workflow');

    // The open count has no title; the resolved check is titled "N resolved".
    const tabButton = (scope: Locator, fileName: string) =>
      scope.locator('button', { hasText: fileName }).first();
    const openBadge = (scope: Locator, fileName: string) =>
      tabButton(scope, fileName).locator('span.rounded-full:not([title])', { hasText: /\d/ });
    const resolvedBadge = (scope: Locator, fileName: string) =>
      tabButton(scope, fileName).locator('[data-resolved-mark]');
    const tabBar = page.locator('[data-doc-strip]');

    // Active tab.
    await expect(openBadge(tabBar, 'test-doc.md')).toHaveCount(0);
    await expect(resolvedBadge(tabBar, 'test-doc.md')).toHaveAttribute('title', '2 resolved');

    for (const [index, fixture] of OVERFLOW_FIXTURES.entries()) {
      await openFile(page, fixture, `Overflow Tab ${index + 1}`);
    }

    // Inactive tabs, in the strip and in the overflow list. The file with an
    // open comment shows its count and no resolved check.
    await expect(openBadge(tabBar, 'overflow-tab-1.md')).toHaveText('1');
    await expect(resolvedBadge(tabBar, 'overflow-tab-1.md')).toHaveCount(0);
    await expect(openBadge(tabBar, 'test-doc.md')).toHaveCount(0);
    await expect(resolvedBadge(tabBar, 'test-doc.md')).toHaveAttribute('title', '2 resolved');

    await page.getByTestId('tab-list-button').click();
    const tabListMenu = page.getByTestId('tab-list-menu');
    await expect(tabListMenu).toBeVisible();
    await expect(openBadge(tabListMenu, 'overflow-tab-1.md')).toHaveText('1');
    await expect(resolvedBadge(tabListMenu, 'overflow-tab-1.md')).toHaveCount(0);
    await expect(openBadge(tabListMenu, 'test-doc.md')).toHaveCount(0);
    await expect(resolvedBadge(tabListMenu, 'test-doc.md')).toHaveAttribute('title', '2 resolved');
  });

  test('Cmd+Shift+[ / ] cycle tabs', async ({ page }) => {
    await openFixture(page, FIXTURE_1);
    await openSecondFile(page);

    await expect(page.getByRole('heading', { name: 'Second Test Document' })).toBeVisible();

    await page.keyboard.press(withMod('Shift+BracketLeft'));
    await expect(page.getByRole('heading', { name: 'Test Document' })).toBeVisible();

    await page.keyboard.press(withMod('Shift+BracketRight'));
    await expect(page.getByRole('heading', { name: 'Second Test Document' })).toBeVisible();
  });

  test('overflow keeps open-file control visible and exposes hidden tabs via menu', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 900, height: 900 });
    await openFixture(page, FIXTURE_1);

    for (const [index, fixture] of OVERFLOW_FIXTURES.entries()) {
      await openFile(page, fixture, `Overflow Tab ${index + 1}`);
    }

    await expect(page.locator('button[title="Open file"]')).toBeVisible();
    // One button for the tabs past the strip, with how many are open in all.
    await expect(page.getByTestId('tab-list-button')).toHaveText(
      String(OVERFLOW_FIXTURES.length + 1),
    );

    await page.getByTestId('tab-list-button').click();
    const tabListMenu = page.getByTestId('tab-list-menu');
    await expect(tabListMenu).toBeVisible();
    await tabListMenu.locator('button', { hasText: 'test-doc.md' }).click();

    await expect(page.getByRole('heading', { name: 'Test Document' })).toBeVisible();
    await expect(page.locator('button[title="Open file"]')).toBeVisible();
  });

  test('the tab list stays inside the window, on a wrapped strip too', async ({ page }) => {
    const dir = resolve(dirname(FIXTURE_1), `.tab-list-${process.pid}`);
    mkdirSync(dir, { recursive: true });
    try {
      const many = Array.from({ length: 24 }, (_, i) => resolve(dir, `file-${i}.md`));
      for (const path of many) writeFileSync(path, '# A file\n');
      await setSavedTabs(page, many, many[0]);
      await page.goto('/');
      const button = page.getByTestId('tab-list-button');
      const menu = page.getByTestId('tab-list-menu');
      for (const width of [1100, 620, 480]) {
        await page.setViewportSize({ width, height: 500 });
        await button.click();
        await expect(menu).toBeInViewport({ ratio: 1 });
        // Every tab can be reached in it.
        await menu.getByRole('menuitem').last().scrollIntoViewIfNeeded();
        await expect(menu.getByRole('menuitem').last()).toBeInViewport({ ratio: 1 });
        await page.keyboard.press('Escape');
        await expect(menu).toBeHidden();
      }
      await expect(page.locator('[data-doc-strip]')).toHaveAttribute('data-wrapped', 'true');
    } finally {
      await page.goto('about:blank');
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('the page squares its corner under whichever active tab stands on it', async ({ page }) => {
    await page.setViewportSize({ width: 900, height: 900 });
    await setSavedTabs(page, [FIXTURE_1, ...OVERFLOW_FIXTURES], FIXTURE_1);
    await page.goto('/');
    await expect(page.getByTestId('tab-list-button')).toBeVisible();

    const corner = () =>
      page
        .locator('[data-doc-page-surface]')
        .evaluate((el) => getComputedStyle(el).borderTopLeftRadius);
    const port = page.locator('[data-doc-strip] .overflow-x-auto');
    const tab = (path: string) => page.locator(`[data-doc-strip] button[title="${path}"]`);
    /** Scrolls the row until `path` starts `x` from its left end. */
    const placeAt = async (path: string, x: number) => {
      const left = await tab(path).evaluate((el) => (el as HTMLElement).offsetLeft);
      await port.evaluate((el, to) => el.scrollTo({ left: to }), left - x);
    };

    // The first tab, with the others running past the row's far end.
    await expect.poll(corner).toBe('0px');

    // Another one, cut by the row's near end, then clear of the corner.
    await tab(OVERFLOW_FIXTURES[0]).click();
    await expect(page.getByRole('heading', { name: 'Overflow Tab 1' })).toBeVisible();
    await placeAt(OVERFLOW_FIXTURES[0], -30);
    await expect.poll(corner).toBe('0px');
    await placeAt(OVERFLOW_FIXTURES[0], 40);
    await expect.poll(corner).toBe('10px');
  });

  test.describe('a comment count that arrives after its tab is in place', () => {
    // The count comes with the file. It used to grow the tab under the
    // open-file button, with nothing to scroll it back.
    let dir: string;
    let file: string;
    test.beforeEach(() => {
      dir = resolve(dirname(FIXTURE_1), `.tab-count-${process.pid}`);
      file = resolve(dir, 'rollout-plan.md');
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        file,
        '# Rollout\n\nStart with <!-- @comment{"id":"c1","anchor":"our own team","text":"Who?","author":"Dana","timestamp":"2026-01-01T00:00:00.000Z"} -->our own team.\n',
      );
    });
    test.afterEach(async ({ page }) => {
      await page.goto('about:blank');
      rmSync(dir, { recursive: true, force: true });
    });

    const port = (page: Page) => page.locator('[data-doc-strip] .overflow-x-auto');
    const active = (page: Page) => page.locator(`[data-doc-strip] button[title="${file}"]`);
    /** How far the active tab reaches past either end of the strip. */
    const cutOff = async (page: Page) => {
      const tab = (await active(page).boundingBox())!;
      const strip = (await port(page).boundingBox())!;
      const right = tab.x + tab.width - strip.x - strip.width;
      return Math.max(0, Math.round(strip.x - tab.x), Math.round(right));
    };
    /** Opens the tabs with the file held back, and returns what lets it through. */
    const openHeld = async (page: Page, tabs: string[]) => {
      let letGo!: () => void;
      const held = new Promise<void>((done) => (letGo = done));
      await page.route(
        (url) => url.pathname === '/api/file' && url.href.includes('rollout-plan.md'),
        async (route) => {
          await held;
          await route.continue();
        },
      );
      await setSavedTabs(page, tabs, file);
      await page.goto('/');
      await expect(active(page)).toBeVisible();
      await expect.poll(() => cutOff(page)).toBe(0);
      return letGo;
    };
    const count = (page: Page) => active(page).locator('span.rounded-full', { hasText: '1' });

    test('leaves the active tab whole', async ({ page }) => {
      await page.setViewportSize({ width: 900, height: 900 });
      const letGo = await openHeld(page, [...OVERFLOW_FIXTURES, file]);
      await expect(count(page)).toHaveCount(0);
      letGo();
      await expect(count(page)).toBeVisible();
      await expect.poll(() => cutOff(page)).toBe(0);
    });

    test('brings up the tab list when it is what no longer fits', async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 900 });
      const letGo = await openHeld(page, [...OVERFLOW_FIXTURES.slice(0, 3), file]);
      // Narrowed to where the tabs, at their least, only just fit.
      const spare = () => port(page).evaluate((el) => el.scrollWidth - el.clientWidth);
      let width = 1280;
      while ((await spare()) <= 1 && width > 600) {
        width -= 8;
        await page.setViewportSize({ width, height: 900 });
        await page.waitForTimeout(30);
      }
      // The button is up now. Back at the width before it, it goes again: the
      // room it takes does not count against the tabs.
      await expect(page.getByTestId('tab-list-button')).toBeVisible();
      await page.setViewportSize({ width: width + 8, height: 900 });
      await expect.poll(spare).toBeLessThanOrEqual(1);
      await expect(page.getByTestId('tab-list-button')).toHaveCount(0);
      letGo();
      await expect(count(page)).toBeVisible();
      await expect(page.getByTestId('tab-list-button')).toBeVisible();
      await expect.poll(() => cutOff(page)).toBe(0);
    });
  });

  test('a file opened on top of a full tab strip lands fully in view', async ({ page }) => {
    // Regression: the new tab was scrolled into view before the tab list's
    // button mounted and narrowed the strip, and scrollIntoView knows nothing
    // about the open-file button pinned to the right edge. Both left the tab
    // clipped in half.
    await page.setViewportSize({ width: 900, height: 900 });
    await setSavedTabs(page, OVERFLOW_FIXTURES, OVERFLOW_FIXTURES.at(-1)!);

    await page.goto(`/?file=${FIXTURE_1}`);
    await expect(page.getByRole('heading', { name: 'Test Document' })).toBeVisible({
      timeout: 10_000,
    });
    await expect(page.getByTestId('tab-list-button')).toBeVisible();

    const activeTab = page.locator(`[data-doc-strip] button[title="${FIXTURE_1}"]`);
    const openFileButton = page.locator('button[title="Open file"]');
    const tabStrip = page.locator('[data-doc-strip] .overflow-x-auto');

    // Both edges matter: clearing the sticky button is satisfied by any tab
    // left of it, including one scrolled off the start of the strip entirely.
    await expect
      .poll(async () => {
        const tab = await activeTab.boundingBox();
        const openButton = await openFileButton.boundingBox();
        const strip = await tabStrip.boundingBox();
        if (!tab || !openButton || !strip) return null;
        return {
          clearsOpenFileButton: Math.round(openButton.x - (tab.x + tab.width)) >= 0,
          startsInsideStrip: Math.round(tab.x - strip.x) >= 0,
        };
      })
      .toEqual({ clearsOpenFileButton: true, startsInsideStrip: true });
  });
});

// ---------------------------------------------------------------------------
// 2. Overlapping comments
// ---------------------------------------------------------------------------

test.describe('Overlapping comments', () => {
  test('two comments on overlapping text both appear in sidebar', async ({ page }) => {
    // Pre-create a file with two overlapping comments baked in, then open it.
    // Comment 1 anchors "email and password login"
    // Comment 2 anchors "password login"
    // These overlap on "password login".
    const withOverlapping = FIXTURE_1_ORIGINAL.replace(
      'email and password login',
      '<!-- @comment{"id":"overlap-1","anchor":"email and password login","text":"Comment on full phrase","author":"User","timestamp":"2026-03-22T00:00:00.000Z","replies":[]} -->email and <!-- @comment{"id":"overlap-2","anchor":"password login","text":"Comment on password login","author":"User","timestamp":"2026-03-22T00:00:01.000Z","replies":[]} -->password login',
    );
    writeFileSync(FIXTURE_1, withOverlapping);

    await openFixture(page);

    // Both comments should be in the sidebar
    await expect(page.getByText('Comment on full phrase')).toBeVisible();
    await expect(page.getByText('Comment on password login')).toBeVisible();

    // Both should have highlights in the rendered view
    const highlights = page.locator('mark.comment-highlight');
    const count = await highlights.count();
    expect(count).toBeGreaterThanOrEqual(2);
  });

  test('clicking overlapping highlight activates a comment in sidebar', async ({ page }) => {
    const withOverlapping = FIXTURE_1_ORIGINAL.replace(
      'email and password login',
      '<!-- @comment{"id":"ov-a","anchor":"email and password login","text":"Overlap Alpha","author":"User","timestamp":"2026-03-22T00:00:00.000Z","replies":[]} -->email and <!-- @comment{"id":"ov-b","anchor":"password login","text":"Overlap Beta","author":"User","timestamp":"2026-03-22T00:00:01.000Z","replies":[]} -->password login',
    );
    writeFileSync(FIXTURE_1, withOverlapping);

    await openFixture(page);

    // Click a highlight
    await page.locator('mark.comment-highlight').first().click();

    // One of the cards should become active
    const activeCards = page.locator('.group.rounded-lg.ring-1');
    await expect(activeCards).toHaveCount(1);
  });
});

// ---------------------------------------------------------------------------
// 3. Highlight ↔ sidebar sync
// ---------------------------------------------------------------------------

test.describe('Highlight and sidebar sync', () => {
  test('clicking a highlight in the viewer activates the comment in sidebar', async ({ page }) => {
    await openFixture(page);
    await addComment(page, 'valid credentials', 'Sync test comment');

    // Click the heading to move focus away (won't deactivate, but that's fine)
    await page.locator('h1').first().click();

    // Click the highlight
    const highlight = page.locator('mark.comment-highlight').first();
    await expect(highlight).toBeVisible();
    await highlight.click();

    // The comment card should become active
    const card = getCard(page, 'Sync test comment');
    await expect(card).toHaveClass(/ring-1/);
  });

  test('activating a comment in sidebar scrolls to and highlights it in viewer', async ({
    page,
  }) => {
    await openFixture(page);

    await addComment(page, 'double-submit cookie pattern', 'Scroll sync comment');

    // Scroll viewer to top
    await page.evaluate(() => {
      document.querySelector('.overflow-y-auto')?.scrollTo(0, 0);
    });

    // Click the comment card in the sidebar
    const card = getCard(page, 'Scroll sync comment');
    await card.click();

    // The active highlight should be visible in the viewport
    const activeMark = page.locator('mark.comment-highlight-active');
    await expect(activeMark.first()).toBeVisible();
    await expect(activeMark.first()).toBeInViewport();
  });
});

// ---------------------------------------------------------------------------
// 4. Session persistence
// ---------------------------------------------------------------------------

test.describe('Session persistence', () => {
  test('open tabs and active tab survive page reload', async ({ page }) => {
    await openFixture(page, FIXTURE_1);
    await openSecondFile(page);

    // Wait for session to persist (debounce is 500ms)
    await page.waitForTimeout(1000);

    await page.reload();

    // Both tabs should still be open
    const tabBar = page.locator('[data-doc-strip]');
    await expect(tabBar.locator('button', { hasText: 'test-doc.md' }).first()).toBeVisible({
      timeout: 10_000,
    });
    await expect(tabBar.locator('button', { hasText: 'test-doc-2.md' })).toBeVisible();

    // Active tab should be the second file
    await expect(page.getByRole('heading', { name: 'Second Test Document' })).toBeVisible({
      timeout: 10_000,
    });
  });

  test('rail visibility persists across reload', async ({ page }) => {
    // A comment, so the rail has a card to show: on a comment-free file the
    // toggle reads off until it brings up the rail's empty note.
    writeFileSync(
      FIXTURE_1,
      FIXTURE_1_ORIGINAL.replace(
        'valid credentials',
        '<!-- @comment{"id":"persist-1","anchor":"valid credentials","text":"Keep me","author":"User","timestamp":"2024-01-01T00:00:00.000Z","replies":[]} -->valid credentials',
      ),
    );
    await openFixture(page);
    await expect(page.locator('[data-comments-rail]')).toBeVisible();
    await expect(page.locator('button[title*="Toggle comments rail"]')).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    // Use the toolbar button instead of keyboard shortcut (unreliable in headless)
    const toggleBtn = page.locator('button[title*="Toggle comments rail"]');
    await toggleBtn.click();
    await expect(toggleBtn).toHaveAttribute('aria-pressed', 'false');
    await expect(page.locator('[data-comments-rail]')).not.toBeVisible();

    await page.waitForTimeout(1000);
    await page.reload();
    await page.locator('.prose').waitFor({ timeout: 10_000 });

    // Rail should still be hidden after reload (toggle not active)
    await expect(page.locator('button[title*="Toggle comments rail"]')).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    await expect(page.locator('[data-comments-rail]')).not.toBeVisible();
  });

  test('view mode persists across reload', async ({ page }) => {
    await openFixture(page);

    await switchView(page, 'raw');
    await expect(page.locator('.raw-view-table', { hasText: '# Test Document' })).toBeVisible();

    await page.waitForTimeout(1000);
    await page.reload();

    await expect(page.locator('.raw-view-table', { hasText: '# Test Document' })).toBeVisible({
      timeout: 10_000,
    });
  });

  test('URL file parameter opens on top of restored tabs', async ({ page }) => {
    await setSavedTabs(page, [FIXTURE_1, FIXTURE_2], FIXTURE_2);

    await page.goto(`/?file=${FIXTURE_1}`);

    const tabBar = page.locator('[data-doc-strip]');
    // The URL file is the active tab...
    await expect(tabBar.locator('button', { hasText: 'test-doc.md' }).first()).toBeVisible({
      timeout: 10_000,
    });
    await expect(page.getByRole('heading', { name: 'Test Document' })).toBeVisible();
    // ...and the saved session is restored in the background, not dropped.
    await expect(tabBar.locator('button', { hasText: 'test-doc-2.md' })).toBeVisible();
  });

  test('URL dir parameter re-roots the explorer and keeps restored tabs', async ({ page }) => {
    await setSavedTabs(page, [FIXTURE_1, FIXTURE_2], FIXTURE_2);

    await page.goto(`/?dir=${fixtureDir}`);

    // The saved session is restored, with its saved active tab still active.
    const tabBar = page.locator('[data-doc-strip]');
    await expect(tabBar.locator('button', { hasText: 'test-doc.md' }).first()).toBeVisible({
      timeout: 10_000,
    });
    await expect(tabBar.locator('button', { hasText: 'test-doc-2.md' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Second Test Document' })).toBeVisible();

    // The explorer opens rooted at the URL dir.
    await expect(page.locator('[data-sidebar-panel]')).toBeVisible();
    await expect(page.locator(`button.w-full.text-left[title="${FIXTURE_1}"]`)).toBeVisible();
  });

  test('reopening a mid-order saved tab keeps the saved tab order', async ({ page }) => {
    const savedOrder = [() => FIXTURE_1, () => FIXTURE_2, () => OVERFLOW_FIXTURES[0]].map((f) =>
      f(),
    );
    await setSavedTabs(page, savedOrder, OVERFLOW_FIXTURES[0]);

    // Reopen the MIDDLE saved tab via URL, as the desktop shell's first
    // navigation does. It must activate in place, not jump to the end.
    await page.goto(`/?file=${FIXTURE_2}`);

    const tabBar = page.locator('[data-doc-strip]');
    await expect(tabBar.locator('button', { hasText: 'overflow-tab-1.md' })).toBeVisible({
      timeout: 10_000,
    });
    await expect(page.getByRole('heading', { name: 'Second Test Document' })).toBeVisible();

    const texts = await tabBar.locator('button').allTextContents();
    const tabTitles = texts.map((t) => /[\w.-]+\.md/.exec(t)?.[0] ?? '').filter(Boolean);
    expect(tabTitles).toEqual(['test-doc.md', 'test-doc-2.md', 'overflow-tab-1.md']);
  });

  test('restore keeps saved order when the active tab is mid-list', async ({ page }) => {
    // Guards the restore loop itself: a regression to the old
    // "background-open the rest, open the active tab last" pattern passes
    // every other test (they all seed the active tab as the last element)
    // but reorders this arrangement to [test-doc, overflow-tab-1, test-doc-2].
    await setSavedTabs(page, [FIXTURE_1, FIXTURE_2, OVERFLOW_FIXTURES[0]], FIXTURE_2);

    await page.goto('/');

    const tabBar = page.locator('[data-doc-strip]');
    await expect(tabBar.locator('button', { hasText: 'overflow-tab-1.md' })).toBeVisible({
      timeout: 10_000,
    });
    await expect(page.getByRole('heading', { name: 'Second Test Document' })).toBeVisible();

    const texts = await tabBar.locator('button').allTextContents();
    const tabTitles = texts.map((t) => /[\w.-]+\.md/.exec(t)?.[0] ?? '').filter(Boolean);
    expect(tabTitles).toEqual(['test-doc.md', 'test-doc-2.md', 'overflow-tab-1.md']);
  });
});

// ---------------------------------------------------------------------------
// Desktop app open hook (window.__mdrOpenTarget)
// ---------------------------------------------------------------------------

test.describe('Desktop app open hook', () => {
  test('opens a file as a tab in place, keeping the tabs already open', async ({ page }) => {
    await openFixture(page);

    await page.evaluate((fixture2) => {
      window.__mdrOpenTarget?.({ file: fixture2 });
    }, FIXTURE_2);

    const tabBar = page.locator('[data-doc-strip]');
    await expect(tabBar.locator('button', { hasText: 'test-doc-2.md' })).toBeVisible({
      timeout: 10_000,
    });
    await expect(page.getByRole('heading', { name: 'Second Test Document' })).toBeVisible();
    await expect(tabBar.locator('button', { hasText: 'test-doc.md' }).first()).toBeVisible();
  });

  test('shows another folder in the explorer without touching the tabs', async ({ page }) => {
    const notesDir = resolve(fixtureDir, 'open-hook-notes');
    const note = resolve(notesDir, 'folder-note.md');
    mkdirSync(notesDir, { recursive: true });
    writeFileSync(note, '# Folder note\n');

    await openFixture(page, FIXTURE_2);
    const tabBar = page.locator('[data-doc-strip]');

    // Start from the Outline view, so the open has to switch the panel back.
    const sidebarTop = page.locator('[data-sidebar-top]');
    await sidebarTop.getByRole('button', { name: 'Outline' }).click();
    await expect(page.locator(`button.w-full.text-left[title="${FIXTURE_1}"]`)).toBeHidden();

    await page.evaluate((dir) => {
      window.__mdrOpenTarget?.({ dir });
    }, notesDir);

    await expect(page.locator(`button.w-full.text-left[title="${note}"]`)).toBeVisible({
      timeout: 10_000,
    });
    await expect(tabBar.locator('button', { hasText: 'test-doc-2.md' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Second Test Document' })).toBeVisible();
  });

  test("opens a review session's files via the review target", async ({
    page,
    request,
    baseURL,
  }) => {
    await openFixture(page);

    const create = await request.post(`${baseURL}/api/review-sessions`, {
      data: { filePaths: [FIXTURE_2], origin: 'agent' },
    });
    expect(create.status()).toBe(201);
    const { sessionId } = (await create.json()) as { sessionId: string };

    try {
      // The MCP flow hands the app only the review id; the hook opens the
      // session's files as tabs on top of what is already open.
      await page.evaluate((id) => {
        window.__mdrOpenTarget?.({ review: id });
      }, sessionId);

      const tabBar = page.locator('[data-doc-strip]');
      await expect(tabBar.locator('button', { hasText: 'test-doc-2.md' })).toBeVisible({
        timeout: 10_000,
      });
      await expect(page.getByRole('heading', { name: 'Second Test Document' })).toBeVisible();
      await expect(tabBar.locator('button', { hasText: 'test-doc.md' }).first()).toBeVisible();
    } finally {
      await request.post(`${baseURL}/api/review-sessions/${sessionId}/abort`, {
        headers: { 'content-type': 'application/json' },
      });
    }
  });
});

// ---------------------------------------------------------------------------
// 5. SSE file watching
// ---------------------------------------------------------------------------

test.describe('SSE file watching', () => {
  test('adding a comment does not trigger the Changed badge', async ({ page }) => {
    await openFixture(page);

    // Wait for SSE connection to establish
    await page.waitForTimeout(1500);

    await addComment(page, 'valid credentials', 'Self-write test');

    // Wait long enough for any false SSE notification to arrive (150ms debounce + margin)
    await page.waitForTimeout(1000);

    // The "Changed" badge should NOT appear for our own save
    await expect(page.getByText('Changed')).not.toBeVisible();
  });

  test('external file modification triggers content reload', async ({ page }) => {
    await openFixture(page);
    await expect(page.getByRole('heading', { name: 'Section One' })).toBeVisible();

    // Wait for SSE connection to establish and any recentWrites guard to clear.
    // The server needs time to set up the fs.watch after the SSE connection opens.
    await page.waitForTimeout(1500);

    // Modify the file externally
    const modified = FIXTURE_1_ORIGINAL.replace('## Section One', '## Modified Section');
    writeFileSync(FIXTURE_1, modified);

    // The content should update via SSE (150ms debounce + rendering time)
    await expect(page.getByRole('heading', { name: 'Modified Section' })).toBeVisible({
      timeout: 15_000,
    });
  });

  test('external reply addition shows toast notification', async ({ page }) => {
    await openFixture(page);
    await addComment(page, 'valid credentials', 'Waiting for reply');

    await page.waitForTimeout(1500);

    // Add a reply externally by injecting a replies array into the comment JSON.
    const currentContent = readFileSync(FIXTURE_1, 'utf-8');
    // Find the comment marker and inject replies before the closing }
    const withReply = currentContent.replace(
      /(@comment\{[^}]*"text":"Waiting for reply"[^}]*)\}/,
      '$1,"replies":[{"id":"ext-reply-1","text":"Done!","author":"Agent","timestamp":"2026-03-22T00:00:00.000Z"}]}',
    );
    writeFileSync(FIXTURE_1, withReply);

    await expect(page.getByText(/1 reply added externally/)).toBeVisible({ timeout: 15_000 });
  });

  test('background tab picks up external changes', async ({ page }) => {
    // Open file 1
    await openFixture(page, FIXTURE_1);
    await expect(page.getByRole('heading', { name: 'Section One' })).toBeVisible();

    // Open file 2 in a new tab — file 1 becomes a background tab
    await page.locator('button[title="Open file"]').click();
    const input = page.getByPlaceholder('File path or name...');
    await expect(input).toBeVisible({ timeout: 5_000 });
    await input.fill(FIXTURE_2);
    await input.press('Enter');
    await expect(page.getByRole('heading', { name: 'Second Test Document' })).toBeVisible({
      timeout: 10_000,
    });

    // Wait for background SSE connection to establish
    await page.waitForTimeout(1500);

    // Modify file 1 externally while file 2 is the active tab
    function atomicWrite(path: string, content: string) {
      const tmp = join(tmpdir(), `mdr-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
      writeFileSync(tmp, content);
      renameSync(tmp, path);
    }
    const modified = FIXTURE_1_ORIGINAL.replace('## Section One', '## Background Edit');
    atomicWrite(FIXTURE_1, modified);

    // Wait for the SSE event to be processed
    await page.waitForTimeout(2000);

    // Switch back to file 1 — should already show the updated heading
    await page.locator('button', { hasText: 'test-doc.md' }).first().click();
    await expect(page.getByRole('heading', { name: 'Background Edit' })).toBeVisible({
      timeout: 5_000,
    });
  });

  test('multiple sequential atomic writes are all detected', async ({ page }) => {
    await openFixture(page);
    await expect(page.getByRole('heading', { name: 'Section One' })).toBeVisible();

    await page.waitForTimeout(1500);

    // Atomic write: write to temp file then rename over the original.
    // This changes the file's inode each time — the same mechanism that
    // Claude Code's Edit tool, sed -i, and vim use.  Before the fix,
    // fs.watch() (kqueue) lost track after the first rename event.
    function atomicWrite(path: string, content: string) {
      const tmp = join(tmpdir(), `mdr-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
      writeFileSync(tmp, content);
      renameSync(tmp, path);
    }

    const edits = [
      { from: '## Section One', to: '## Edit One', heading: 'Edit One' },
      { from: '## Section Two', to: '## Edit Two', heading: 'Edit Two' },
      { from: '## Section Three', to: '## Edit Three', heading: 'Edit Three' },
    ];

    let content = readFileSync(FIXTURE_1, 'utf-8');
    for (const { from, to, heading } of edits) {
      content = content.replace(from, to);
      atomicWrite(FIXTURE_1, content);
      await expect(page.getByRole('heading', { name: heading })).toBeVisible({
        timeout: 15_000,
      });
    }
  });
});

// ---------------------------------------------------------------------------
// 6. Drag-resize anchors
// ---------------------------------------------------------------------------

test.describe('Drag-resize anchors', () => {
  test('drag handles appear when a comment is active', async ({ page }) => {
    await openFixture(page);
    await addComment(page, 'valid credentials', 'Drag handle test');

    const card = getCard(page, 'Drag handle test');
    await card.click();

    const handles = page.locator('[data-drag-handle]');
    await expect(handles).toHaveCount(2);
  });

  test('drag handles disappear when switching to raw view', async ({ page }) => {
    await openFixture(page);
    await addComment(page, 'valid credentials', 'Handle visibility test');

    // Activate the comment
    const card = getCard(page, 'Handle visibility test');
    await card.click();
    await expect(page.locator('[data-drag-handle]')).toHaveCount(2);

    // Switch to raw view — highlights and handles are not rendered
    await switchView(page, 'raw');
    await expect(page.locator('[data-drag-handle]')).toHaveCount(0);
  });

  test('dragging the end handle expands the anchor', async ({ page }) => {
    await openFixture(page);
    await addComment(page, 'email and password', 'Drag expand test');

    const card = getCard(page, 'Drag expand test');
    await card.click();
    await expect(page.locator('[data-drag-handle]')).toHaveCount(2);

    const endHandle = page.locator('[data-drag-handle]').last();
    const handleBox = await endHandle.boundingBox();
    expect(handleBox).not.toBeNull();

    // Drag the end handle to the right to expand
    await endHandle.hover();
    await page.mouse.down();
    await page.mouse.move(
      handleBox!.x + handleBox!.width + 80,
      handleBox!.y + handleBox!.height / 2,
    );
    await page.mouse.up();

    await page.waitForTimeout(500);

    // The anchor in the card should now be longer
    const anchorPreview = card.locator('[data-anchor-quote]').first();
    const anchorText = await anchorPreview.textContent();
    const cleanAnchor = anchorText?.replace(/["\u201C\u201D]/g, '').trim() ?? '';
    expect(cleanAnchor.length).toBeGreaterThan('email and password'.length);
  });

  test('pressing Escape during drag cancels it', async ({ page }) => {
    await openFixture(page);
    await addComment(page, 'valid credentials', 'Escape drag test');

    const card = getCard(page, 'Escape drag test');
    await card.click();

    const endHandle = page.locator('[data-drag-handle]').last();
    const handleBox = await endHandle.boundingBox();

    await endHandle.hover();
    await page.mouse.down();
    await page.mouse.move(handleBox!.x + 100, handleBox!.y);

    await page.keyboard.press('Escape');

    // Anchor should remain unchanged
    const anchorPreview = card.locator('[data-anchor-quote]').first();
    const anchorText = await anchorPreview.textContent();
    const cleanAnchor = anchorText?.replace(/["\u201C\u201D]/g, '').trim() ?? '';
    expect(cleanAnchor).toBe('valid credentials');
  });
});
