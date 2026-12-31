import { test, expect } from '@playwright/test';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { TEST_DOC_BASELINE } from './helpers/fixture-baselines';
import { addComment } from './helpers/comments';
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

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test.describe('Error states', () => {
  // Anything under /tmp is outside the e2e webServer's cwd, so resolveAndValidate
  // 403s before the file is ever stat'd and before the .md check. These paths
  // therefore land on the permission card, NOT on a 404 or an unsupported-type
  // error, and asserting "some problem was reported" would pass even with those
  // server branches deleted. Assert the card specifically; the 404 and 400
  // branches are the server's own tests to cover.
  const accessCard = (page: import('@playwright/test').Page) => page.getByTestId('access-request');

  test('a non-existent file under a denied root shows the permission card', async ({ page }) => {
    await page.goto('/?file=/tmp/nonexistent-file-abc123.md');

    await expect(accessCard(page)).toBeVisible({ timeout: 10_000 });
    // The heading uses a typographic apostrophe, so match around it.
    await expect(accessCard(page)).toContainText(/read this folder/);
    await expect(accessCard(page).getByTestId('access-request-allow')).toBeVisible();
  });

  test('a file whose folder is gone, under an allowed root, shows the load-error card, with no permission card', async ({
    page,
  }) => {
    // A tab left on a deleted worktree: an Allow card here led nowhere, since
    // no grant can make a missing folder readable.
    const gone = resolve(__dirname, 'fixtures/deleted-worktree/docs/guide.md');
    await page.goto(`/?file=${gone}`);

    const card = page.getByTestId('load-error');
    await expect(card).toBeVisible({ timeout: 10_000 });
    await expect(card).toContainText('guide.md');
    await expect(card).toContainText('moved, renamed or deleted');
    await expect(accessCard(page)).toHaveCount(0);
    // The card owns the error; the page notice does not repeat it.
    await expect(page.locator('[data-page-notices]')).toHaveCount(0);

    // Show folder skips the folders that went with the file and opens the
    // closest one still there.
    await card.getByTestId('load-error-show-folder').click();
    await expect(page.locator('[data-explorer-path] [aria-current]')).toHaveText('fixtures');

    // Close tab takes the dead tab away.
    await card.getByTestId('load-error-close').click();
    await expect(card).toHaveCount(0);
    await expect(page.getByRole('tab', { name: /guide\.md/ })).toHaveCount(0);
  });

  test('Try again on the load-error card loads the file once it is back', async ({ page }) => {
    const missing = resolve(__dirname, 'fixtures/test-doc-retry-missing.md');
    let calls = 0;
    await page.route(
      (url) => url.pathname === '/api/file' && url.searchParams.get('path') === missing,
      async (route) => {
        calls++;
        if (calls === 1) {
          await route.fulfill({
            status: 404,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'File not found or not readable' }),
          });
        } else {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ content: '# Back again\n', path: missing, mtime: 1 }),
          });
        }
      },
    );
    await page.goto(`/?file=${missing}`);
    const card = page.getByTestId('load-error');
    await expect(card).toBeVisible({ timeout: 10_000 });
    await card.getByTestId('load-error-retry').click();
    await expect(page.getByRole('heading', { name: 'Back again' })).toBeVisible();
    await expect(card).toHaveCount(0);
  });

  test('a file loads by itself, and its folder is listed, once they are there', async ({
    page,
  }) => {
    const folder = resolve(__dirname, 'fixtures/comes-back');
    const missing = resolve(folder, 'here-now.md');
    rmSync(folder, { recursive: true, force: true });
    try {
      await page.goto(`/?file=${missing}`);
      const card = page.getByTestId('load-error');
      await expect(card).toBeVisible({ timeout: 10_000 });
      mkdirSync(folder);
      writeFileSync(missing, '# Here now\n');
      await expect(page.getByRole('heading', { name: 'Here now' })).toBeVisible();
      await expect(card).toHaveCount(0);
      await expect(page.locator('[data-explorer-path] [aria-current]')).toHaveText('comes-back');
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  test('on a drive that gives an error, the card, Show folder and the file list say so until it works', async ({
    page,
  }) => {
    const error = 'The drive gave an error. Check that it is connected, then try again.';
    const failing = (url: URL) => ['/api/file', '/api/browse'].includes(url.pathname);
    await page.route(failing, (route) => route.fulfill({ status: 503, json: { error } }));
    await page.goto(`/?file=${FIXTURE}`);
    const card = page.getByTestId('load-error');
    await expect(card).toContainText(error);
    // In the file list as well.
    await expect(page.getByText(error)).toHaveCount(2);
    await card.getByTestId('load-error-show-folder').click();
    await expect(page.getByRole('alert').or(page.getByRole('status')).getByText(error)).toHaveCount(
      2,
    );
    await expect(page.getByText('That folder is gone too.')).toHaveCount(0);

    await page.unroute(failing);
    await card.getByTestId('load-error-retry').click();
    await expect(page.getByText('valid credentials').first()).toBeVisible();
    await expect(page.locator('[data-explorer-path] [aria-current]')).toHaveText('fixtures');
  });

  test('a comment its drive would not take is saved once the file is there again', async ({
    page,
  }) => {
    await page.goto(`/?file=${FIXTURE}`);
    await expect(page.getByText('valid credentials').first()).toBeVisible();
    await page.route('**/api/file', (route) =>
      route.request().method() === 'PUT'
        ? route.fulfill({
            status: 503,
            json: {
              error: 'The drive gave an error. Check that it is connected, then try again.',
            },
          })
        : route.continue(),
    );
    await addComment(page, 'valid credentials', 'Valid until when?');
    const notice = page.locator('[data-save-failed-notice]');
    await expect(notice).toContainText('The drive gave an error.');
    await page.unroute('**/api/file');
    // The page's stream ends while it is hidden, and starts again after.
    for (const state of ['hidden', 'visible']) {
      await page.evaluate((to) => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => to });
        document.dispatchEvent(new Event('visibilitychange'));
      }, state);
    }
    await expect(notice).toHaveCount(0);
    expect(readFileSync(FIXTURE, 'utf8')).toContain('Valid until when?');
  });

  test('a non-.md file under a denied root shows the permission card', async ({ page }) => {
    // Create a temporary .txt file
    const txtFile = '/tmp/md-redline-test-error.txt';
    writeFileSync(txtFile, 'This is a plain text file.');

    await page.goto(`/?file=${txtFile}`);

    await expect(accessCard(page)).toBeVisible({ timeout: 10_000 });
  });

  test('app does not crash on error — navigation still works', async ({ page }) => {
    // Load a bad file first
    await page.goto('/?file=/tmp/nonexistent-file-abc123.md');
    await expect(accessCard(page)).toBeVisible({ timeout: 10_000 });

    // Now open a valid file via the file opener
    await page.locator('button[title="Open file"]').click();
    await page.getByPlaceholder('File path or name...').fill(FIXTURE);
    await page.getByPlaceholder('File path or name...').press('Enter');

    // Should successfully load the valid file
    await expect(page.getByRole('heading', { name: 'Test Document' })).toBeVisible({
      timeout: 10_000,
    });
  });

  test('access-denied shows the permission card in the document area', async ({ page }) => {
    // /tmp is outside the e2e webServer's cwd, so this file (even if it
    // existed) would 403 with Access denied. We don't need it to exist; the
    // 403 fires before stat.
    const outOfRootFile = '/tmp/md-redline-e2e-trust-prompt-test.md';
    await page.goto(`/?file=${encodeURIComponent(outOfRootFile)}`);

    // The document area owns the ask: the folder's name, the reason, and the button.
    const card = page.getByTestId('access-request');
    await expect(card).toBeVisible({ timeout: 10_000 });
    await expect(card).toContainText('tmp');
    await expect(card.getByTestId('access-request-allow')).toBeVisible();

    // And no surface repeats it as a red error strip. Scoped by role rather
    // than by the toolbar's height utility, which the card's own icon box also
    // happens to carry.
    await expect(page.locator('.text-danger')).toHaveCount(0);
    await expect(page.getByTestId('toolbar-allow-access')).toHaveCount(0);
  });

  test('allowing the folder retries access-denied tabs after grant', async ({ page }) => {
    const testFile = '/tmp/md-redline-e2e-trust-retry-test.md';
    let fileFetchCount = 0;

    // Intercept GET /api/file for our test path. The first call falls through
    // to the real server (which returns 403 because /tmp is outside cwd). The
    // second call (the retry triggered by retryAllAccessDenied) is mocked to
    // return success — simulating the state after the picker grants access.
    await page.route(
      (url) => url.pathname === '/api/file' && url.searchParams.get('path') === testFile,
      async (route) => {
        fileFetchCount++;
        if (fileFetchCount === 1) {
          await route.fallback();
        } else {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              path: testFile,
              content: '# Mocked Trust Retry Doc\n\nIt loaded.\n',
              mtime: Date.now(),
            }),
          });
        }
      },
    );

    // Mock the OS picker so we don't pop a real native dialog in CI.
    // Use '**' suffix to match regardless of ?defaultPath=… query param.
    await page.route('**/api/pick-folder**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ path: testFile }),
      });
    });

    // Navigate to the test file. Real server returns 403 (first /api/file call).
    await page.goto(`/?file=${encodeURIComponent(testFile)}`);

    // Wait for the permission card. The explorer renders its own quieter
    // version of the same ask, so scope to the document area's card.
    const trustButton = page.getByTestId('access-request').getByTestId('access-request-allow');
    await expect(trustButton).toBeVisible({ timeout: 10_000 });

    // Click the button → /api/pick-folder (mocked) → retryAllAccessDenied → second /api/file (mocked).
    await trustButton.click();

    // The mock response should be rendered as a heading.
    await expect(page.getByRole('heading', { name: 'Mocked Trust Retry Doc' })).toBeVisible({
      timeout: 10_000,
    });

    // The error and trust button should be gone after the successful retry.
    await expect(trustButton).toBeHidden();

    // The document that comes back has to have LIVE geometry. The card covers
    // the viewer rather than replacing it because usePageGeometry observes the
    // scroll container once, with deps that do not change when the card
    // clears: replacing the container left the ResizeObserver attached to a
    // detached node, so the sheet kept whatever width it measured before the
    // refusal and stopped tracking the window for the rest of the session.
    //
    // Resize and assert the width follows. The rendered width alone proves
    // nothing here — the stale value is a plausible one, and the sheet's
    // `max-width: calc(100% - 24px)` makes even a dead layout appear to
    // respond — so read the inline width usePageGeometry actually sets.
    const sheet = page.locator('[data-doc-page]');
    await expect(sheet).toBeVisible();
    const widthStyle = () => sheet.evaluate((el) => (el as HTMLElement).style.width);
    const before = await widthStyle();
    expect(before).not.toBe('');

    await page.setViewportSize({ width: 900, height: 720 });
    await expect.poll(widthStyle).not.toBe(before);

    // Sanity check the route handler ran twice.
    expect(fileFetchCount).toBeGreaterThanOrEqual(2);
  });
});

test.describe('Allow card refusal', () => {
  test('a full trusted list shows the server message when Allow is clicked', async ({ page }) => {
    const testFile = '/tmp/md-redline-allow-409/doc.md';
    await page.route('**/api/pick-folder**', (route) =>
      route.fulfill({
        status: 409,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Too many trusted folders' }),
      }),
    );
    await page.goto(`/?file=${encodeURIComponent(testFile)}`);
    const trustButton = page.getByTestId('access-request').getByTestId('access-request-allow');
    await expect(trustButton).toBeVisible({ timeout: 10_000 });
    await trustButton.click();
    await expect(page.getByText('Too many trusted folders')).toBeVisible();
    await expect(trustButton).toBeVisible();
  });
});

test.describe('Open file picker refusal', () => {
  test('a refused pick closes the opener and shows the server message', async ({ page }) => {
    const message = 'Only markdown files (.md, .markdown) are supported';
    await page.route('**/api/pick-file', (route) =>
      route.fulfill({
        status: 400,
        contentType: 'application/json',
        body: JSON.stringify({ error: message }),
      }),
    );
    await page.goto(`/?file=${FIXTURE}`);
    await page.locator('.prose').waitFor({ timeout: 10_000 });

    await page.locator('button[title="Open file"]').click();
    const input = page.getByPlaceholder('File path or name...');
    await expect(input).toBeVisible();
    await input.press('Enter');

    await expect(input).toBeHidden();
    await expect(page.getByText(message)).toBeVisible();
  });
});

test('a failed comment save with editing off can be dismissed and brought back from the toolbar', async ({
  page,
}) => {
  await page.goto(`/?file=${FIXTURE}`);
  await expect(page.getByRole('heading', { name: 'Test Document' })).toBeVisible({
    timeout: 10_000,
  });
  await page.route('**/api/file', (route) =>
    route.request().method() === 'PUT'
      ? route.fulfill({ status: 500, body: '{"error":"Disk full"}' })
      : route.continue(),
  );
  await addComment(page, 'valid credentials', 'Unsaved note');
  const notice = page.locator('[data-save-failed-notice]');
  await expect(notice).toContainText("Couldn't save test-doc.md");
  // No Edit button (the beta is off), and the failed icon still shows.
  await expect(page.getByTestId('live-edit-toggle')).toHaveCount(0);
  const failedIcon = page.getByRole('button', { name: "Couldn't save. Show details" });
  await expect(failedIcon).toBeVisible();
  await notice.getByRole('button', { name: 'Dismiss notification' }).click();
  await expect(notice).toHaveCount(0);
  await failedIcon.click();
  await expect(notice).toBeVisible();
  await page.unroute('**/api/file');
  await notice.getByRole('button', { name: 'Retry' }).click();
  await expect(notice).toHaveCount(0);
  await expect(failedIcon).toHaveCount(0);
  await expect.poll(() => readFileSync(FIXTURE, 'utf-8')).toContain('Unsaved note');
});

test('a comment refused by a restarted server whose clock went back comes back as a draft that posts', async ({
  page,
}) => {
  await page.goto(`/?file=${FIXTURE}`);
  await expect(page.getByRole('heading', { name: 'Test Document' })).toBeVisible({
    timeout: 10_000,
  });
  // A refusal from a server process whose start sorts before the page's.
  await page.route('**/api/file', (route) =>
    route.request().method() === 'PUT'
      ? route.fulfill({
          status: 409,
          contentType: 'application/json',
          body: JSON.stringify({
            code: 'CONFLICT',
            error: 'File was modified externally.',
            currentContent: '# Someone else\n',
            rev: 'rev-elsewhere',
            seq: 1,
            boot: '0',
          }),
        })
      : route.continue(),
  );
  await addComment(page, 'valid credentials', 'Unsaved note');
  // The page follows that server: it takes its version and the file as read
  // from it, and offers no choice, since only a comment was unsaved.
  const post = page.getByRole('button', { name: 'Post draft' });
  await expect(post).toBeVisible();
  await expect(page.getByText('Unsaved note').first()).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Test Document' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Use the file on disk' })).toHaveCount(0);
  await expect(page.locator('[data-save-failed-notice]')).toHaveCount(0);
  await page.unroute('**/api/file');
  await post.click();
  await expect.poll(() => readFileSync(FIXTURE, 'utf-8')).toContain('Unsaved note');
});
