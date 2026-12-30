import { test, expect, type Locator, type Page } from '@playwright/test';
import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { TEST_DOC_BASELINE } from './helpers/fixture-baselines';
import {
  clearPersistedPreferences,
  resetTestAppState,
  setPersistedSettings,
} from './helpers/test-state';
import { withMod } from './helpers/shortcuts';
import { switchView } from './helpers/strip';

// The page notice floats over the top of the page's scroller and gives it
// room for what it covers, so nothing on screen moves when it comes or goes.

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURE = resolve(__dirname, 'fixtures/test-doc.md');
const TEMP_FIXTURE_DIR = resolve(__dirname, 'fixtures', 'page-notice-tmp');

const yOf = async (locator: Locator) => (await locator.boundingBox())!.y;

async function failReloads(page: Page) {
  let fail = true;
  await page.route(
    (url) => url.pathname === '/api/file',
    (route) => (route.request().method() === 'GET' && fail ? route.abort() : route.fallback()),
  );
  await page.keyboard.press(withMod('k'));
  await page.getByPlaceholder('Type a command...').fill('Reload file');
  await page.keyboard.press('Enter');
  return () => {
    fail = false;
  };
}

test.describe('Page notice', () => {
  test.afterAll(() => {
    writeFileSync(FIXTURE, TEST_DOC_BASELINE);
    rmSync(TEMP_FIXTURE_DIR, { recursive: true, force: true });
    clearPersistedPreferences();
  });

  test('a failed reload floats a bar over the page without moving it, and Retry clears it', async ({
    page,
  }) => {
    writeFileSync(FIXTURE, TEST_DOC_BASELINE);
    await resetTestAppState(page);
    // Taller than the document: its sheet's min-height must not eat the room.
    await page.setViewportSize({ width: 1280, height: 1500 });
    await page.goto(`/?file=${encodeURIComponent(FIXTURE)}`);
    const title = page.locator('h1').first();
    await expect(title).toBeVisible({ timeout: 10_000 });
    const before = await yOf(title);
    const succeed = await failReloads(page);

    const notice = page.locator('[data-page-notices]');
    await expect(notice).toContainText('Failed to reload file');
    await expect(notice).toContainText('Showing the last version loaded.');
    // Over the page, not above it: the document stays where it was.
    expect(await yOf(title)).toBe(before);

    // What the bar covers can be scrolled clear of it.
    const scroller = page.locator('[data-doc-scroller]');
    await scroller.evaluate((el) => el.scrollTo({ top: 0, behavior: 'instant' }));
    const bar = (await notice.boundingBox())!;
    expect(await yOf(title)).toBeGreaterThan(bar.y + bar.height);

    // Find opens at the top right: the bar keeps clear of it.
    await page.keyboard.press(withMod('f'));
    const find = page.getByPlaceholder(/find/i);
    await expect(find).toBeVisible();
    const findBox = (await find.locator('xpath=..').boundingBox())!;
    const barBox = (await notice.boundingBox())!;
    const overlaps =
      barBox.x < findBox.x + findBox.width &&
      findBox.x < barBox.x + barBox.width &&
      barBox.y < findBox.y + findBox.height &&
      findBox.y < barBox.y + barBox.height;
    expect(overlaps).toBe(false);
    await page.keyboard.press('Escape');

    // The raw view scrolls in its own element: its first line clears the bar too.
    await switchView(page, 'raw');
    const firstLine = page.locator('.raw-line').first();
    await expect(firstLine).toBeVisible();
    await firstLine.evaluate((el) =>
      el.closest<HTMLElement>('.overflow-y-auto')?.scrollTo({ top: 0, behavior: 'instant' }),
    );
    const rawBar = (await notice.boundingBox())!;
    expect(await yOf(firstLine)).toBeGreaterThan(rawBar.y + rawBar.height);
    await switchView(page, 'rendered');

    // Read where the reader is, not at the top: the bar clearing takes its
    // room and moves nothing on screen.
    await scroller.evaluate((el) =>
      el.scrollTo({ top: parseFloat(el.style.scrollPaddingTop), behavior: 'instant' }),
    );
    const readingAt = await yOf(title);
    succeed();
    await notice.getByRole('button', { name: 'Retry' }).click();
    await expect(notice).toHaveCount(0);
    expect(await yOf(title)).toBe(readingAt);
    // The room went with the bar: the title is back where it began.
    expect(readingAt).toBe(before);
  });

  test('a reload refused with 403 asks for the folder, and Allow reloads the tab', async ({
    page,
  }) => {
    writeFileSync(FIXTURE, TEST_DOC_BASELINE);
    await resetTestAppState(page);
    await page.goto(`/?file=${encodeURIComponent(FIXTURE)}`);
    const title = page.locator('h1').first();
    await expect(title).toBeVisible({ timeout: 10_000 });

    // The folder stops being readable: the server answers 403.
    let refuse = true;
    let readsAfterAllow = 0;
    await page.route(
      (url) => url.pathname === '/api/file',
      (route) => {
        if (route.request().method() !== 'GET') return route.fallback();
        if (refuse) {
          return route.fulfill({
            status: 403,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'Access denied: path outside allowed directories' }),
          });
        }
        readsAfterAllow++;
        return route.fallback();
      },
    );
    // Mocked so no native dialog opens; the grant is the route letting reads through.
    await page.route('**/api/pick-folder**', async (route) => {
      refuse = false;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ path: dirname(FIXTURE) }),
      });
    });
    await page.keyboard.press(withMod('k'));
    await page.getByPlaceholder('Type a command...').fill('Reload file');
    await page.keyboard.press('Enter');

    const notice = page.locator('[data-page-notices]');
    await expect(notice).toContainText('Lost access to this file’s folder');
    await expect(notice.getByRole('button', { name: 'Retry' })).toHaveCount(0);
    // The document stays on screen, not behind the full-page card.
    await expect(title).toBeVisible();
    await expect(page.getByTestId('access-request')).toHaveCount(0);

    await notice.getByTestId('toolbar-allow-access').click();
    await expect(notice).toHaveCount(0);
    expect(readsAfterAllow).toBeGreaterThanOrEqual(1);
    await expect(title).toHaveText('Test Document');
  });

  test('an empty file whose folder is lost stays open under the notice (#428)', async ({
    page,
  }) => {
    writeFileSync(FIXTURE, '');
    await resetTestAppState(page);
    const loaded = page.waitForResponse(
      (r) => new URL(r.url()).pathname === '/api/file' && r.request().method() === 'GET' && r.ok(),
    );
    await page.goto(`/?file=${encodeURIComponent(FIXTURE)}`);
    await loaded;
    await page.route(
      (url) => url.pathname === '/api/file',
      (route) =>
        route.request().method() !== 'GET'
          ? route.fallback()
          : route.fulfill({
              status: 403,
              contentType: 'application/json',
              body: JSON.stringify({ error: 'Access denied: path outside allowed directories' }),
            }),
    );
    await page.keyboard.press(withMod('k'));
    await page.getByPlaceholder('Type a command...').fill('Reload file');
    await page.keyboard.press('Enter');
    await expect(page.locator('[data-page-notices]')).toContainText(
      'Lost access to this file’s folder',
    );
    await expect(page.getByTestId('access-request')).toHaveCount(0);
  });

  test('a change on disk seen by the watcher clears a failed reload once the server reads again', async ({
    page,
  }) => {
    writeFileSync(FIXTURE, TEST_DOC_BASELINE);
    await resetTestAppState(page);
    await page.goto(`/?file=${encodeURIComponent(FIXTURE)}`);
    await expect(page.locator('h1').first()).toBeVisible({ timeout: 10_000 });
    const succeed = await failReloads(page);
    const notice = page.locator('[data-page-notices]');
    await expect(notice).toContainText('Failed to reload file');

    // The server reads again, and an agent writes the file: the watcher's
    // frame starts a read of the app's own, which clears the bar.
    succeed();
    writeFileSync(FIXTURE, TEST_DOC_BASELINE.replace('# Test Document', '# Test Document v2'));
    await expect(page.locator('h1').first()).toHaveText('Test Document v2', { timeout: 10_000 });
    await expect(notice).toHaveCount(0);
  });

  test('a file that grew too large to read says so, and the notice goes once it fits (#357)', async ({
    page,
  }) => {
    writeFileSync(FIXTURE, TEST_DOC_BASELINE);
    await resetTestAppState(page);
    await page.goto(`/?file=${encodeURIComponent(FIXTURE)}`);
    await expect(page.locator('h1').first()).toBeVisible({ timeout: 10_000 });
    const notice = page.locator('[data-page-notices]');
    await expect(notice).toHaveCount(0);

    // Past the server's 25 MB limit: it sends no text, only that there is some.
    writeFileSync(FIXTURE, 'x'.repeat(26 * 1024 * 1024));
    await expect(notice).toContainText('Showing the last version loaded.', { timeout: 10_000 });
    await expect(page.locator('h1').first()).toHaveText('Test Document');

    // The same text as before: nothing new to show, but the notice is over.
    writeFileSync(FIXTURE, TEST_DOC_BASELINE);
    await expect(notice).toHaveCount(0, { timeout: 10_000 });
    await expect(page.locator('h1').first()).toHaveText('Test Document');
  });

  test('edit mode can be left while a failed reload shows, and not entered', async ({ page }) => {
    writeFileSync(FIXTURE, TEST_DOC_BASELINE);
    await resetTestAppState(page);
    setPersistedSettings({ enableEditMode: true });
    await page.goto(`/?file=${encodeURIComponent(FIXTURE)}`);
    await expect(page.locator('h1').first()).toBeVisible({ timeout: 10_000 });
    const editor = page.locator('.cm-editor .cm-content');
    await page.keyboard.press('ControlOrMeta+Shift+E');
    await expect(editor).toBeVisible();

    writeFileSync(FIXTURE, 'x'.repeat(26 * 1024 * 1024));
    const notice = page.locator('[data-page-notices]');
    await expect(notice).toContainText('This file is now too large to show', { timeout: 10_000 });
    // Reading it again gives the same answer.
    await expect(notice.getByRole('button', { name: 'Retry' })).toHaveCount(0);
    await page.getByTestId('live-edit-toggle').click();
    await expect(editor).toHaveCount(0);
    await expect(page.locator('h1').first()).toHaveText('Test Document');
    await expect(page.getByTestId('live-edit-toggle')).toBeDisabled();
    await page.keyboard.press('ControlOrMeta+Shift+E');
    await page.waitForTimeout(300);
    await expect(editor).toHaveCount(0);
  });

  test('a file deleted under a short card floats its notice over the deck without moving it', async ({
    page,
    request,
    baseURL,
  }) => {
    await resetTestAppState(page);
    // The beta gate: decks need "Critique (beta)" on.
    setPersistedSettings({ enableFocus: true });
    mkdirSync(TEMP_FIXTURE_DIR, { recursive: true });
    const file = resolve(TEMP_FIXTURE_DIR, `spec-${Date.now()}.md`);
    writeFileSync(file, '# Spec\n\n## 4. Pricing\n\nThe free tier is capped at 3 seats.\n', 'utf8');
    const create = await request.post(`${baseURL}/api/review-sessions`, {
      data: { filePaths: [file], origin: 'agent' },
    });
    const { sessionId } = (await create.json()) as { sessionId: string };
    await request.post(`${baseURL}/api/review-sessions/${sessionId}/focus`, {
      data: {
        filePath: file,
        author: 'Claude',
        decisions: [
          {
            anchor: 'capped at 3 seats',
            question: 'Cap at 3?',
            why: 'Only lever.',
            stakes: 'blocks',
            options: [{ label: 'Keep' }, { label: 'Raise' }],
          },
        ],
      },
    });
    // Narrow, so the deck covers the document pane, and shorter than the
    // card: no spacer needed under it yet.
    await page.setViewportSize({ width: 860, height: 700 });
    await page.goto(`/?review=${encodeURIComponent(sessionId)}`);
    const question = page.getByRole('heading', { name: 'Cap at 3?' });
    await expect(question).toBeVisible({ timeout: 15_000 });
    const before = await yOf(question);

    rmSync(file);
    const notice = page.locator('[data-page-notices]');
    await expect(notice).toContainText('Deleted on disk');
    await expect(notice.getByRole('button', { name: 'Restore file' })).toBeVisible();
    expect(await yOf(question)).toBe(before);

    // Taller only: the card now fits, and the room it needs comes from a
    // spacer under it; taller again, the spacer grows with the scroller.
    await page.setViewportSize({ width: 860, height: 1600 });
    await expect.poll(() => yOf(question)).toBe(before);
    await page.setViewportSize({ width: 860, height: 1800 });
    await expect.poll(() => yOf(question)).toBe(before);

    // Wide: the notice moves to the document pane, and the card stays put.
    await page.setViewportSize({ width: 1400, height: 1800 });
    await expect(page.locator('[data-focus-doc-pane] [data-page-notices]')).toBeVisible();
    expect(await yOf(question)).toBe(before);

    await request.post(`${baseURL}/api/review-sessions/${sessionId}/abort`, {
      headers: { 'content-type': 'application/json' },
    });
  });
});
