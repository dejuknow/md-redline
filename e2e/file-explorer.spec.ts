import { test, expect, type Page } from '@playwright/test';
import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { TEST_DOC_BASELINE } from './helpers/fixture-baselines';
import { MOD_LABEL } from './helpers/shortcuts';
import { resetTestAppState } from './helpers/test-state';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURE = resolve(__dirname, 'fixtures/test-doc.md');
const FIXTURE_ORIGINAL = TEST_DOC_BASELINE;

test.beforeEach(async ({ page }) => {
  writeFileSync(FIXTURE, FIXTURE_ORIGINAL);
  await resetTestAppState(page);
});

test.afterAll(() => {
  writeFileSync(FIXTURE, FIXTURE_ORIGINAL);
});

async function openFixture(page: Page) {
  await page.goto(`/?file=${FIXTURE}`);
  await page.locator('.prose').waitFor({ timeout: 10_000 });
}

// ---------------------------------------------------------------------------
// File explorer tests
// ---------------------------------------------------------------------------

/** Open state: the expanded sidebar panel exists; collapsed shows the icon rail. */
async function isExplorerOpen(page: Page) {
  return (await page.locator('[data-sidebar-panel]').count()) > 0;
}

/** Toggle via the sidebar chrome: rail icon opens, Close panel collapses. */
async function toggleExplorer(page: Page) {
  if (await isExplorerOpen(page)) {
    await page.locator('[data-sidebar-panel] button[title="Close panel"]').click();
  } else {
    await page
      .locator(`[data-sidebar-rail] button[title="Show Explorer (${MOD_LABEL}+B)"]`)
      .click();
  }
}

async function ensureExplorerVisible(page: Page) {
  if (!(await isExplorerOpen(page))) {
    await toggleExplorer(page);
    // Wait for the file listing to load inside the panel
    await page.waitForTimeout(300);
  }
}

test.describe('File explorer', () => {
  test('sidebar rail and close button toggle file explorer visibility', async ({ page }) => {
    await openFixture(page);

    await ensureExplorerVisible(page);
    expect(await isExplorerOpen(page)).toBe(true);

    // Toggle off
    await toggleExplorer(page);
    expect(await isExplorerOpen(page)).toBe(false);

    // Toggle on
    await toggleExplorer(page);
    expect(await isExplorerOpen(page)).toBe(true);
  });

  test('explorer shows directories and markdown files', async ({ page }) => {
    // Open with dir param to ensure explorer shows fixtures directory
    await page.goto(`/?file=${FIXTURE}`);
    await page.locator('.prose').waitFor({ timeout: 10_000 });

    // Ensure explorer is visible
    await ensureExplorerVisible(page);

    // The explorer should list markdown files in its current directory
    // It should show at least one .md file
    const fileButtons = page.locator('button[title]').filter({ hasText: '.md' });
    const count = await fileButtons.count();
    expect(count).toBeGreaterThanOrEqual(1);
  });

  test('opens explorer at the file parent directory when launched with ?file=', async ({
    page,
  }) => {
    // Regression: when ?file= is in the URL, the explorer used to fall back to
    // the server's cwd (the repo root) instead of the file's parent directory,
    // so siblings weren't immediately browsable.
    await page.goto(`/?file=${FIXTURE}`);
    await page.locator('.prose').waitFor({ timeout: 10_000 });
    await ensureExplorerVisible(page);

    // The explorer's file buttons use `w-full text-left` classes; the TabBar's
    // tab buttons (which also carry title=filePath) do not. Scoping by
    // `w-full` distinguishes the two.
    //
    // test-doc.md exists only inside e2e/fixtures; it is NOT at the repo root.
    // Its visibility in the explorer panel confirms the explorer is pointing
    // at e2e/fixtures, the file's actual parent directory. If the regression
    // returns (explorer falls back to cwd), this assertion fails.
    await expect(page.locator(`button.w-full[title$="/test-doc.md"]`)).toBeVisible({
      timeout: 5_000,
    });
  });

  test('clicking a file in explorer opens it', async ({ page }) => {
    await page.goto('/');
    await page.waitForTimeout(500);
    await ensureExplorerVisible(page);

    // Navigate into e2e/ then fixtures/ from the project root
    await page.locator('button', { hasText: 'e2e' }).dblclick();
    await expect(page.locator('button', { hasText: 'fixtures' })).toBeVisible({ timeout: 5000 });
    await page.locator('button', { hasText: 'fixtures' }).dblclick();

    // Click on the test-doc.md file
    await expect(page.locator('button', { hasText: 'test-doc.md' }).first()).toBeVisible({
      timeout: 5000,
    });
    await page.locator('button', { hasText: 'test-doc.md' }).first().click();

    // The file should open and render
    await expect(page.getByRole('heading', { name: 'Test Document' })).toBeVisible({
      timeout: 10_000,
    });
  });

  test('double-clicking a directory goes into it', async ({ page }) => {
    await openFixture(page);

    await ensureExplorerVisible(page);

    // Find any directory button (they have folder icons with text-warning class)
    const dirButtons = page.locator('button').filter({
      has: page.locator('svg.text-warning'),
    });
    const dirCount = await dirButtons.count();

    if (dirCount > 0) {
      await dirButtons.first().dblclick();

      // After navigating, the "Go up" row should appear
      await expect(page.locator('button[title^="Go up to "]')).toBeVisible();
    }
  });

  test('Go up button navigates to parent directory', async ({ page }) => {
    await page.goto('/');
    await page.waitForTimeout(500);
    await ensureExplorerVisible(page);

    // Navigate into e2e/ directory
    await page.locator('button', { hasText: 'e2e' }).dblclick();
    await expect(page.locator('button', { hasText: 'fixtures' })).toBeVisible({ timeout: 5000 });

    // Navigate into fixtures/
    await page.locator('button', { hasText: 'fixtures' }).dblclick();
    await expect(page.locator('button', { hasText: 'test-doc.md' }).first()).toBeVisible({
      timeout: 5000,
    });

    // Click Go up — should navigate back to e2e/
    await page.locator('button[title^="Go up to "]').click();
    await expect(page.locator('button', { hasText: 'fixtures' })).toBeVisible({ timeout: 5000 });
  });

  // The explorer unmounts whenever it is hidden; it should come back where the
  // reader left it, not at the folder it started in.
  async function browseIntoLocalLinks(page: Page) {
    await openFixture(page);
    await ensureExplorerVisible(page);
    await page.locator('[data-sidebar-panel] button', { hasText: 'local-links' }).dblclick();
    await expect(page.locator('button.w-full[title$="/local-links/sibling.md"]')).toBeVisible({
      timeout: 5_000,
    });
  }

  test('the explorer keeps its folder across a switch to the Outline and back', async ({
    page,
  }) => {
    await browseIntoLocalLinks(page);

    await page.locator('button[title="Document outline"]').click();
    await expect(page.locator('[data-toc-panel]')).toBeVisible();
    await page.locator('button[title="File explorer"]').click();

    await expect(page.locator('button.w-full[title$="/local-links/sibling.md"]')).toBeVisible({
      timeout: 5_000,
    });
    await expect(page.locator('[data-explorer-path] [aria-current]')).toHaveText('local-links');
  });

  test('the explorer keeps its folder when the panel is closed and reopened', async ({ page }) => {
    await browseIntoLocalLinks(page);

    await toggleExplorer(page);
    expect(await isExplorerOpen(page)).toBe(false);
    await toggleExplorer(page);

    await expect(page.locator('button.w-full[title$="/local-links/sibling.md"]')).toBeVisible({
      timeout: 5_000,
    });
  });

  test('a remembered folder deleted while the panel was hidden falls back to where it started', async ({
    page,
  }) => {
    const gone = resolve(__dirname, 'fixtures/explorer-gone');
    rmSync(gone, { recursive: true, force: true });
    mkdirSync(gone);
    writeFileSync(resolve(gone, 'gone.md'), '# Gone\n');
    try {
      await openFixture(page);
      await ensureExplorerVisible(page);
      await page.locator('[data-sidebar-panel] button', { hasText: 'explorer-gone' }).dblclick();
      await expect(page.locator('[data-explorer-path] [aria-current]')).toHaveText('explorer-gone');

      await page.locator('button[title="Document outline"]').click();
      rmSync(gone, { recursive: true, force: true });
      await page.locator('button[title="File explorer"]').click();

      await expect(page.locator('[data-explorer-path] [aria-current]')).toHaveText('fixtures');
      await expect(page.locator(`button.w-full.text-left[title="${FIXTURE}"]`)).toBeVisible();
    } finally {
      rmSync(gone, { recursive: true, force: true });
    }
  });

  test('files opened from outside while the panel is hidden move it, even back to where it started', async ({
    page,
  }) => {
    await openFixture(page);
    await ensureExplorerVisible(page);
    await page.locator('[data-sidebar-panel] button', { hasText: 'baselines' }).dblclick();
    await expect(page.locator('[data-explorer-path] [aria-current]')).toHaveText('baselines');
    await toggleExplorer(page);

    // Into another folder, then back into the one the panel started in.
    const elsewhere = resolve(__dirname, 'fixtures/local-links/note.md');
    await page.evaluate((file) => window.__mdrOpenTarget?.({ file }), elsewhere);
    await expect(page.locator('[data-doc-strip] button', { hasText: 'note.md' })).toBeVisible();
    await page.evaluate((file) => window.__mdrOpenTarget?.({ file }), FIXTURE);
    await expect(page.locator('.prose h1', { hasText: 'Test Document' })).toBeVisible();

    await toggleExplorer(page);
    await expect(page.locator('[data-explorer-path] [aria-current]')).toHaveText('fixtures');
  });

  test('a reveal while the panel is hidden wins over where it was left', async ({ page }) => {
    await browseIntoLocalLinks(page);
    await toggleExplorer(page);

    const tab = page.locator('[data-doc-strip] button', { hasText: 'test-doc.md' }).first();
    await tab.click({ button: 'right' });
    await page.locator('.context-menu-enter').getByText('Reveal in Explorer Sidebar').click();

    await expect(page.locator(`button.w-full.text-left[title="${FIXTURE}"]`)).toBeVisible({
      timeout: 5_000,
    });
  });

  test('each folder in the path above the one on screen goes there in one click', async ({
    page,
  }) => {
    // Wide enough that no folder folds into the "…" menu.
    await page.addInitScript(() => {
      localStorage.setItem(
        'md-redline-panel-widths',
        JSON.stringify({ explorer: 480, sidebar: 320, mermaidPanel: 320 }),
      );
    });
    await browseIntoLocalLinks(page);
    await expect(page.getByRole('button', { name: 'More folders' })).toHaveCount(0);

    const path = page.locator('[data-explorer-path]');
    await expect(path.locator('[aria-current]')).toHaveText('local-links');
    await expect(path.getByRole('button', { name: 'fixtures', exact: true })).toBeVisible();

    // Two levels up at once.
    await path.getByRole('button', { name: 'e2e', exact: true }).click();
    await expect(path.locator('[aria-current]')).toHaveText('e2e');
    await expect(
      page.locator('[data-sidebar-panel] button.w-full', { hasText: 'fixtures' }),
    ).toBeVisible();
  });

  test('folders that do not fit fold into a menu, and the folder on screen always shows', async ({
    page,
  }) => {
    // The narrowest panel, so the path to e2e/fixtures/local-links overflows.
    await page.addInitScript(() => {
      localStorage.setItem(
        'md-redline-panel-widths',
        JSON.stringify({ explorer: 160, sidebar: 320, mermaidPanel: 320 }),
      );
    });
    await browseIntoLocalLinks(page);

    const path = page.locator('[data-explorer-path]');
    await expect(path.locator('[aria-current]')).toHaveText('local-links');
    const more = path.getByRole('button', { name: 'More folders' });
    await expect(more).toBeVisible();
    // The path stays on one line, inside the panel.
    const box = (await path.boundingBox())!;
    const panel = (await page.locator('[data-sidebar-panel]').boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(panel.x + panel.width);

    await more.click();
    const menu = page.getByRole('menu', { name: 'More folders' });
    await expect(menu).toBeVisible();
    // The repo root is the outermost folder the test server allows.
    const first = menu.getByRole('menuitem').first();
    const target = await first.getAttribute('title');
    await first.click();
    await expect(menu).toBeHidden();
    await expect(path.locator('[aria-current]')).toHaveAttribute('title', target!);

    // Escape closes the menu without going anywhere.
    await page.locator('[data-sidebar-panel] button', { hasText: 'e2e' }).first().dblclick();
    await page.locator('[data-sidebar-panel] button', { hasText: 'fixtures' }).first().dblclick();
    await page
      .locator('[data-sidebar-panel] button', { hasText: 'local-links' })
      .first()
      .dblclick();
    await expect(path.locator('[aria-current]')).toHaveText('local-links');
    await more.click();
    await expect(menu).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(path.locator('[aria-current]')).toHaveText('local-links');
  });

  test('the arrow after a folder lists the folders in it, to go to a sibling', async ({ page }) => {
    await browseIntoLocalLinks(page);
    const path = page.locator('[data-explorer-path]');

    await path.getByRole('button', { name: 'Folders in fixtures' }).click();
    const menu = page.getByRole('menu', { name: 'Folders in fixtures' });
    await expect(menu).toBeVisible();
    // The folder on the path is marked; its siblings are there to pick.
    await expect(menu.getByRole('menuitemradio', { name: 'local-links' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await expect(menu.getByRole('menuitemradio', { name: 'baselines' })).toHaveAttribute(
      'aria-checked',
      'false',
    );

    // Another arrow switches the menu.
    await path.getByRole('button', { name: 'Folders in e2e' }).click();
    await expect(menu).toBeHidden();
    await expect(page.getByRole('menu', { name: 'Folders in e2e' })).toBeVisible();
    await path.getByRole('button', { name: 'Folders in fixtures' }).click();

    await menu.getByRole('menuitemradio', { name: 'baselines' }).click();
    await expect(menu).toBeHidden();
    await expect(path.locator('[aria-current]')).toHaveText('baselines');
  });

  test('the path menus work from the keyboard', async ({ page }) => {
    await browseIntoLocalLinks(page);
    const arrow = page.getByRole('button', { name: 'Folders in fixtures' });
    await arrow.focus();
    await page.keyboard.press('Enter');

    // Focus lands on the folder on the path, and the arrow keys move it.
    const menu = page.getByRole('menu', { name: 'Folders in fixtures' });
    await expect(menu.getByRole('menuitemradio', { name: 'local-links' })).toBeFocused();
    await page.keyboard.press('Home');
    await expect(menu.getByRole('menuitemradio').first()).toBeFocused();

    // Escape hands the focus back to the arrow.
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(arrow).toBeFocused();
  });

  test('the first row of the list goes up a folder', async ({ page }) => {
    await browseIntoLocalLinks(page);
    const up = page.locator('[data-sidebar-panel] button[title="Go up to fixtures"]');
    await expect(up).toHaveText('..');
    await up.click();
    await expect(page.locator('[data-explorer-path] [aria-current]')).toHaveText('fixtures');
  });

  test('close button hides the explorer', async ({ page }) => {
    await openFixture(page);

    await ensureExplorerVisible(page);
    expect(await isExplorerOpen(page)).toBe(true);

    await page.locator('button[title="Close panel"]').click();
    // The toolbar toggle button should lose its active state
    expect(await isExplorerOpen(page)).toBe(false);
  });
});

test.describe('Other files', () => {
  const OTHER_DIR = resolve(__dirname, 'fixtures/other-files');
  const OTHER_SPEC = resolve(OTHER_DIR, 'spec.md');
  const MOCK_PNG = resolve(OTHER_DIR, 'mock.png');

  test.beforeEach(async () => {
    rmSync(OTHER_DIR, { recursive: true, force: true });
    mkdirSync(OTHER_DIR, { recursive: true });
    writeFileSync(OTHER_SPEC, '# Other files spec\n');
    writeFileSync(MOCK_PNG, 'png');
    writeFileSync(resolve(OTHER_DIR, 'data.csv'), 'a,b\n');
    writeFileSync(resolve(OTHER_DIR, '.hidden'), 'secret');
  });

  test.afterAll(() => {
    rmSync(OTHER_DIR, { recursive: true, force: true });
  });

  /** Intercepts every reveal so nothing ever opens on the machine running the tests. */
  async function stubReveal(page: Page, status: 200 | 404 = 200) {
    const bodies: unknown[] = [];
    await page.route('**/api/reveal', async (route) => {
      bodies.push(route.request().postDataJSON());
      await route.fulfill({
        status,
        contentType: 'application/json',
        body: JSON.stringify(status === 200 ? { success: true } : { error: 'Not found' }),
      });
    });
    return bodies;
  }

  async function openOtherFolder(page: Page) {
    await page.goto(`/?file=${OTHER_SPEC}`);
    await page.locator('.prose').waitFor({ timeout: 10_000 });
    await ensureExplorerVisible(page);
    await expect(page.getByRole('treeitem', { name: /other files?$/ })).toBeVisible({
      timeout: 5_000,
    });
  }

  const rowFor = (page: Page, name: string) =>
    page.locator('[data-sidebar-panel] button.w-full', { hasText: name });

  test('other files sit behind a collapsed line under the markdown files', async ({ page }) => {
    await resetTestAppState(page);
    await openOtherFolder(page);

    const header = page.getByRole('treeitem', { name: /other files?$/ });
    await expect(header).toHaveText('Show 2 other files');
    await expect(header).toHaveAttribute('aria-expanded', 'false');
    await expect(rowFor(page, 'mock.png')).toHaveCount(0);
    await expect(rowFor(page, 'data.csv')).toHaveCount(0);

    await header.click();
    await expect(rowFor(page, 'mock.png')).toBeVisible();
    await expect(rowFor(page, 'data.csv')).toBeVisible();
    await expect(rowFor(page, '.hidden')).toHaveCount(0);
  });

  test('a .markdown file is listed with the markdown files and opens a tab', async ({ page }) => {
    await resetTestAppState(page);
    const notes = resolve(OTHER_DIR, 'notes.markdown');
    writeFileSync(notes, '# Markdown extension notes\n');
    await openOtherFolder(page);

    // Still two other files: the .markdown file is not one of them.
    await expect(page.getByRole('treeitem', { name: /other files?$/ })).toHaveText(
      'Show 2 other files',
    );
    await rowFor(page, 'notes.markdown').click();

    await expect(page.locator('.prose h1', { hasText: 'Markdown extension notes' })).toBeVisible();
    await expect(page.locator(`[data-doc-strip] button.group[title="${notes}"]`)).toBeVisible();
  });

  test('clicking an other file asks to reveal it and opens no tab', async ({ page }) => {
    await resetTestAppState(page);
    const bodies = await stubReveal(page);
    await openOtherFolder(page);

    const tabs = page.locator('[data-doc-strip] button');
    const before = await tabs.count();

    await page.getByRole('treeitem', { name: /other files?$/ }).click();
    await rowFor(page, 'mock.png').click();

    await expect.poll(() => bodies).toEqual([{ path: MOCK_PNG }]);
    await expect(page.getByRole('status').filter({ hasText: /Could not/ })).toHaveCount(0);
    expect(await tabs.count()).toBe(before);
  });

  test('the group stays open across a panel toggle', async ({ page }) => {
    await resetTestAppState(page);
    await openOtherFolder(page);

    await page.getByRole('treeitem', { name: /other files?$/ }).click();
    await expect(rowFor(page, 'mock.png')).toBeVisible();

    await toggleExplorer(page);
    await toggleExplorer(page);

    await expect(page.getByRole('treeitem', { name: /other files?$/ })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    await expect(rowFor(page, 'mock.png')).toBeVisible();
  });

  test('a file deleted after listing says it cannot be found', async ({ page }) => {
    await resetTestAppState(page);
    const bodies = await stubReveal(page, 404);
    await openOtherFolder(page);

    await page.getByRole('treeitem', { name: /other files?$/ }).click();
    await rowFor(page, 'data.csv').click();

    await expect(
      page.getByRole('status').filter({ hasText: 'Could not find data.csv' }),
    ).toBeVisible();
    expect(bodies).toEqual([{ path: resolve(OTHER_DIR, 'data.csv') }]);
  });
});

test.describe('Folders expanded in place', () => {
  const localLinks = () => '[data-sidebar-panel] [data-folder-path$="/local-links"]';
  const row = (page: Page, file: string) =>
    page.locator(`[data-sidebar-panel] button.w-full[title$="/local-links/${file}"]`);

  test('a click opens a folder in place, its files open, and a double-click goes in', async ({
    page,
  }) => {
    await openFixture(page);
    await ensureExplorerVisible(page);
    const folder = page.locator(localLinks());
    await folder.click();
    await expect(folder).toHaveAttribute('aria-expanded', 'true');
    await expect(row(page, 'sibling.md')).toBeVisible();
    // Still the same folder on screen.
    await expect(page.locator('[data-explorer-path] [aria-current]')).toHaveText('fixtures');

    await row(page, 'sibling.md').click();
    await expect(page.locator('[data-doc-strip] button', { hasText: 'sibling.md' })).toBeVisible();
    await expect(row(page, 'sibling.md')).toHaveAttribute('aria-current', 'true');

    // Open across a switch to the Outline and back.
    await page.locator('button[title="Document outline"]').click();
    await expect(page.locator('[data-toc-panel]')).toBeVisible();
    await page.locator('button[title="File explorer"]').click();
    await expect(row(page, 'sibling.md')).toBeVisible();

    // A double-click goes in; going back up finds it still open.
    await page.locator(localLinks()).dblclick();
    await expect(page.locator('[data-explorer-path] [aria-current]')).toHaveText('local-links');
    await page.locator('button[title^="Go up to "]').click();
    await expect(page.locator(localLinks())).toHaveAttribute('aria-expanded', 'true');
    await expect(row(page, 'sibling.md')).toBeVisible();
  });

  test('Reveal in Explorer Sidebar opens the folders down to a file below the folder on screen', async ({
    page,
  }) => {
    await openFixture(page);
    await ensureExplorerVisible(page);
    const folder = page.locator(localLinks());
    await folder.click();
    await row(page, 'note.md').click();
    await expect(page.locator('[data-doc-strip] button', { hasText: 'note.md' })).toBeVisible();
    await folder.click();
    await expect(folder).toHaveAttribute('aria-expanded', 'false');

    const tab = page.locator('[data-doc-strip] button', { hasText: 'note.md' }).first();
    await tab.click({ button: 'right' });
    await page.locator('.context-menu-enter').getByText('Reveal in Explorer Sidebar').click();

    await expect(folder).toHaveAttribute('aria-expanded', 'true');
    await expect(row(page, 'note.md')).toBeVisible();
    await expect(page.locator('[data-explorer-path] [aria-current]')).toHaveText('fixtures');
  });

  test('the tree is one Tab stop and the arrow keys move through it and open folders', async ({
    page,
  }) => {
    await openFixture(page);
    await ensureExplorerVisible(page);
    const tree = page.getByRole('tree', { name: 'Files in fixtures' });
    const stop = tree.locator('[role="treeitem"][tabindex="0"]');
    // The open file is the one row Tab reaches.
    await expect(stop).toHaveCount(1);
    await expect(stop).toHaveAttribute('title', FIXTURE);

    const folder = page.locator(localLinks());
    await folder.focus();
    await page.keyboard.press('ArrowRight');
    await expect(folder).toHaveAttribute('aria-expanded', 'true');
    await expect(folder).toBeFocused();
    await expect(row(page, 'sibling.md')).toBeVisible();

    // Right again steps to the folder's first row, Down to the next.
    await page.keyboard.press('ArrowRight');
    const first = page.locator(':focus');
    await expect(first).toHaveAttribute('data-tree-parent', /\/local-links$/);
    const firstTitle = await first.getAttribute('title');
    await page.keyboard.press('ArrowDown');
    await expect(page.locator(':focus')).toHaveAttribute('data-tree-parent', /\/local-links$/);
    await expect(page.locator(':focus')).not.toHaveAttribute('title', firstTitle!);

    // Left steps back up to the folder, then closes it.
    await page.keyboard.press('ArrowLeft');
    await expect(folder).toBeFocused();
    await page.keyboard.press('ArrowLeft');
    await expect(folder).toHaveAttribute('aria-expanded', 'false');
    await expect(row(page, 'sibling.md')).toHaveCount(0);

    // Home goes to the first row (..), End to the last; Enter on .. goes up.
    await page.keyboard.press('End');
    await expect(tree.locator('[role="treeitem"]').last()).toBeFocused();
    await page.keyboard.press('Home');
    const up = tree.locator('button[title^="Go up to "]');
    await expect(up).toBeFocused();

    // The row last on is where Tab comes back to.
    await expect(stop).toHaveCount(1);
    await expect(up).toHaveAttribute('tabindex', '0');
    await page.keyboard.press('Enter');
    await expect(page.locator('[data-explorer-path] [aria-current]')).toHaveText('e2e');
  });
});
