import { test, expect, type Page } from '@playwright/test';
import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { TEST_DOC_BASELINE } from './helpers/fixture-baselines';
import { withMod } from './helpers/shortcuts';
import { resetTestAppState } from './helpers/test-state';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURE = resolve(__dirname, 'fixtures/test-doc.md');
const ROOT = resolve(__dirname, 'fixtures/open-folder-tmp');
const ALPHA = resolve(ROOT, 'alpha');
const NOTES_DIR = resolve(ROOT, 'notes.md');
const LOOSE = resolve(ROOT, 'loose.md');
const GRANTED = resolve(ROOT, 'granted');
const MISSING = resolve(ROOT, 'no-such-folder');

test.beforeEach(async ({ page }) => {
  writeFileSync(FIXTURE, TEST_DOC_BASELINE);
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(ALPHA, { recursive: true });
  mkdirSync(NOTES_DIR, { recursive: true });
  mkdirSync(GRANTED, { recursive: true });
  writeFileSync(resolve(ALPHA, 'alpha-one.md'), '# Alpha One\n');
  writeFileSync(resolve(ALPHA, 'alpha-two.md'), '# Alpha Two\n');
  writeFileSync(resolve(NOTES_DIR, 'inside-notes.md'), '# Inside Notes\n');
  writeFileSync(resolve(GRANTED, 'granted-one.md'), '# Granted One\n');
  writeFileSync(LOOSE, '# Loose File Heading\n');
  await resetTestAppState(page);
});

test.afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
  writeFileSync(FIXTURE, TEST_DOC_BASELINE);
});

const panel = (page: Page) => page.locator('[data-sidebar-panel]');

async function openFixture(page: Page) {
  await page.goto(`/?file=${FIXTURE}`);
  await expect(page.getByRole('heading', { name: 'Test Document' })).toBeVisible({
    timeout: 10_000,
  });
  // The explorer lists the fixture's folder, so there is a listing to replace.
  await expect(panel(page).getByText('test-doc.md').first()).toBeVisible({ timeout: 10_000 });
}

async function mockPick(page: Page, body: unknown, status = 200) {
  const urls: string[] = [];
  await page.route('**/api/pick-folder**', async (route) => {
    urls.push(route.request().url());
    await route.fulfill({
      status,
      contentType: 'application/json',
      body: JSON.stringify(body),
    });
  });
  return urls;
}

/** Refuses GRANTED with a 403 until `isGranted()` says it was trusted. */
async function refuseUntilGranted(page: Page, isGranted: () => boolean) {
  await page.route('**/api/browse**', async (route) => {
    const dir = new URL(route.request().url()).searchParams.get('dir');
    if (dir === GRANTED && !isGranted()) {
      await route.fulfill({
        status: 403,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Access denied: path outside allowed directories' }),
      });
    } else {
      await route.fallback();
    }
  });
}

async function openOpener(page: Page) {
  await page.keyboard.press(withMod('o'));
  await expect(page.getByPlaceholder('File path or name...')).toBeVisible({ timeout: 3_000 });
}

async function typeInOpener(page: Page, value: string) {
  await openOpener(page);
  await page.getByPlaceholder('File path or name...').fill(value);
  await page.keyboard.press('Enter');
}

test.describe('Open folder', () => {
  test('the palette command shows the picked folder in the explorer', async ({ page }) => {
    const urls = await mockPick(page, { path: ALPHA });
    await openFixture(page);
    await page.keyboard.press(withMod('k'));
    await page.getByPlaceholder('Type a command...').fill('Open folder');
    await page.keyboard.press('Enter');
    await expect(panel(page).getByText('alpha-one.md')).toBeVisible({ timeout: 10_000 });
    await expect(panel(page).getByText('alpha-two.md')).toBeVisible();
    expect(urls[0]).toContain('purpose=open');
  });

  test('the picker starts in the folder the reader navigated to in the panel', async ({ page }) => {
    const urls = await mockPick(page, { cancelled: true });
    await openFixture(page);
    // The fixtures folder lists the scratch root; step into it inside the panel.
    await panel(page).getByText('open-folder-tmp', { exact: true }).dblclick();
    await expect(panel(page).getByText('loose.md')).toBeVisible({ timeout: 10_000 });
    await page.keyboard.press(withMod('k'));
    await page.getByPlaceholder('Type a command...').fill('Open folder');
    await page.keyboard.press('Enter');
    await expect.poll(() => urls.length).toBe(1);
    expect(new URL(urls[0]).searchParams.get('defaultPath')).toBe(ROOT);
  });

  test('the picker starts at the folder the app placed, not the one listed before it', async ({
    page,
  }) => {
    const urls = await mockPick(page, { cancelled: true });
    await refuseUntilGranted(page, () => false);
    await openFixture(page);
    // The explorer remembers the fixtures folder (listed), then the app moves
    // it to a refused folder: that one is where the panel is now.
    await typeInOpener(page, GRANTED);
    await expect(panel(page).getByTestId('access-request-panel')).toBeVisible({ timeout: 10_000 });
    await page.keyboard.press(withMod('k'));
    await page.getByPlaceholder('Type a command...').fill('Open folder');
    await page.keyboard.press('Enter');
    await expect.poll(() => urls.length).toBe(1);
    expect(new URL(urls[0]).searchParams.get('defaultPath')).toBe(GRANTED);
  });

  test('a successful pick resubscribes the file watcher', async ({ page }) => {
    await mockPick(page, { path: ALPHA });
    let watchRequests = 0;
    page.on('request', (req) => {
      if (new URL(req.url()).pathname === '/api/watch') watchRequests++;
    });
    await openFixture(page);
    await expect.poll(() => watchRequests).toBeGreaterThan(0);
    await page.waitForTimeout(500);
    const before = watchRequests;
    await page.keyboard.press(withMod('k'));
    await page.getByPlaceholder('Type a command...').fill('Open folder');
    await page.keyboard.press('Enter');
    await expect(panel(page).getByText('alpha-one.md')).toBeVisible({ timeout: 10_000 });
    await expect.poll(() => watchRequests).toBeGreaterThan(before);
  });

  test('the Cmd+O row does the same', async ({ page }) => {
    await mockPick(page, { path: ALPHA });
    await openFixture(page);
    await openOpener(page);
    await page.getByRole('button', { name: 'Open folder…' }).click();
    await expect(panel(page).getByText('alpha-one.md')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByPlaceholder('File path or name...')).toBeHidden();
  });

  test('a cancelled pick leaves the explorer as it was and shows no toast', async ({ page }) => {
    await mockPick(page, { cancelled: true });
    await openFixture(page);
    await openOpener(page);
    await page.getByRole('button', { name: 'Open folder…' }).click();
    await expect(page.getByPlaceholder('File path or name...')).toBeHidden();
    await page.waitForTimeout(500);
    await expect(panel(page).getByText('test-doc.md').first()).toBeVisible();
    await expect(page.getByText('Could not open folder')).toHaveCount(0);
    await expect(page.locator('[role="alert"]')).toHaveCount(0);
  });

  test('a failed pick shows the toast after the opener closes', async ({ page }) => {
    await mockPick(page, { error: 'Could not open the folder picker' }, 500);
    await openFixture(page);
    await openOpener(page);
    await page.getByRole('button', { name: 'Open folder…' }).click();
    await expect(page.getByPlaceholder('File path or name...')).toBeHidden();
    await expect(page.getByText('Could not open folder', { exact: true })).toBeVisible();
    await expect(page.getByText('Could not open the folder picker')).toHaveCount(0);
  });

  test('a full trusted list shows the server message', async ({ page }) => {
    await mockPick(page, { error: 'Too many trusted folders' }, 409);
    await openFixture(page);
    await openOpener(page);
    await page.getByRole('button', { name: 'Open folder…' }).click();
    await expect(page.getByText('Too many trusted folders')).toBeVisible();
  });

  test('a failed pick with no message shows Could not open folder', async ({ page }) => {
    await mockPick(page, {}, 200);
    await openFixture(page);
    await page.keyboard.press(withMod('k'));
    await page.getByPlaceholder('Type a command...').fill('Open folder');
    await page.keyboard.press('Enter');
    await expect(page.getByText('Could not open folder')).toBeVisible();
  });
});

test.describe('Typed paths in the file opener', () => {
  test('a typed folder path lists that folder', async ({ page }) => {
    await openFixture(page);
    await typeInOpener(page, ALPHA);
    await expect(panel(page).getByText('alpha-one.md')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByPlaceholder('File path or name...')).toBeHidden();
  });

  test('a folder named notes.md opens as a folder', async ({ page }) => {
    await openFixture(page);
    await typeInOpener(page, NOTES_DIR);
    await expect(panel(page).getByText('inside-notes.md')).toBeVisible({ timeout: 10_000 });
  });

  test('a typed .md file opens as a tab', async ({ page }) => {
    await openFixture(page);
    await typeInOpener(page, LOOSE);
    await expect(page.getByRole('heading', { name: 'Loose File Heading' })).toBeVisible({
      timeout: 10_000,
    });
  });

  test('a typed folder outside the roots replaces the listing with the Allow card, and Allow lists it', async ({
    page,
  }) => {
    // Refuse the folder until the mocked picker "grants" it.
    let granted = false;
    await page.route('**/api/browse**', async (route) => {
      const dir = new URL(route.request().url()).searchParams.get('dir');
      if (dir === GRANTED && !granted) {
        await route.fulfill({
          status: 403,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Access denied: path outside allowed directories' }),
        });
      } else {
        await route.fallback();
      }
    });
    await page.route('**/api/pick-folder**', async (route) => {
      granted = true;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ path: GRANTED }),
      });
    });
    await openFixture(page);
    await typeInOpener(page, GRANTED);
    const card = panel(page).getByTestId('access-request-panel');
    await expect(card).toBeVisible({ timeout: 10_000 });
    await expect(card).toContainText('granted');
    // The old listing is gone, not left under the card.
    await expect(panel(page).getByText('test-doc.md')).toHaveCount(0);
    await card.getByTestId('access-request-panel-allow').click();
    await expect(panel(page).getByText('granted-one.md')).toBeVisible({ timeout: 10_000 });
  });

  test('an Allow that finishes after the panel moved on does not pull it back', async ({
    page,
  }) => {
    let granted = false;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    await refuseUntilGranted(page, () => granted);
    await page.route('**/api/pick-folder**', async (route) => {
      await gate;
      granted = true;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ path: GRANTED }),
      });
    });
    await openFixture(page);
    await typeInOpener(page, GRANTED);
    const card = panel(page).getByTestId('access-request-panel');
    await expect(card).toBeVisible({ timeout: 10_000 });
    await card.getByTestId('access-request-panel-allow').click();
    // While the dialog is open, a typed folder lands in the panel.
    await typeInOpener(page, ALPHA);
    await expect(panel(page).getByText('alpha-one.md')).toBeVisible({ timeout: 10_000 });
    release();
    await page.waitForTimeout(800);
    await expect(panel(page).getByText('alpha-one.md')).toBeVisible();
    await expect(panel(page).getByText('granted-one.md')).toHaveCount(0);
  });

  test('a typed missing folder shows the folder error, not the old listing', async ({ page }) => {
    await openFixture(page);
    await typeInOpener(page, MISSING);
    await expect(
      panel(page)
        .getByText('Not found')
        .or(panel(page).getByText(/not.*found|exist/i)),
    ).toBeVisible({ timeout: 10_000 });
    await expect(panel(page).getByText('test-doc.md')).toHaveCount(0);
  });
});
