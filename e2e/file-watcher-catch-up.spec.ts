import { test, expect, type Page } from '@playwright/test';
import { readFileSync, writeFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { switchToListDensity } from './helpers/comments';
import { TEST_DOC_BASELINE } from './helpers/fixture-baselines';
import { resetTestAppState } from './helpers/test-state';

// The active tab reads its file again when the window gains focus, for a
// change the watcher missed without an error to show for it: an agent's edit
// that otherwise only appeared after closing and reopening the tab.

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
  await expect(page.getByRole('heading', { name: 'Test Document' })).toBeVisible({
    timeout: 10_000,
  });
}

test.describe('File watcher - catching up on focus', () => {
  const comment = {
    id: 'focus-c1',
    anchor: 'valid credentials',
    text: 'Should we say "active credentials"?',
    author: 'Dennis',
    timestamp: '2025-01-01T00:00:00.000Z',
  };
  const withMarker = (marker: object) =>
    FIXTURE_ORIGINAL.replace(
      'valid credentials',
      `<!-- @comment${JSON.stringify(marker)} -->valid credentials`,
    );

  test('an agent edit the watcher missed shows up when the window regains focus', async ({
    page,
  }) => {
    // The watcher never connects: a stand-in for a connection that went
    // quiet, or a server watcher that lost the file, which the page cannot
    // tell apart from no change at all.
    await page.route('**/api/watch**', (route) => route.abort());
    writeFileSync(FIXTURE, withMarker(comment));
    await openFixture(page);
    await switchToListDensity(page);
    await expect(page.getByText(comment.text)).toBeVisible();

    // The agent answers and resolves, writing the file in place.
    writeFileSync(
      FIXTURE,
      withMarker({
        ...comment,
        status: 'resolved',
        replies: [{ id: 'focus-r1', text: 'Changed it to "active".', author: 'Claude' }],
      }),
    );
    await page.waitForTimeout(1000);
    await expect(page.getByText('Changed it to "active".')).toHaveCount(0);

    // The reader comes back to the window.
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));

    await expect(page.getByText('Changed it to "active".')).toBeVisible({ timeout: 5_000 });
    // It came in as an external change, so the reply is stamped on disk like
    // one the watcher delivered.
    await expect
      .poll(() => /"id":"focus-r1"[^}]*"timestamp":"/.test(readFileSync(FIXTURE, 'utf-8')), {
        timeout: 10_000,
      })
      .toBe(true);
  });

  test('focus with nothing new on disk changes nothing', async ({ page }) => {
    await openFixture(page);
    await expect(page.getByRole('heading', { name: 'Section One' })).toBeVisible();
    await page.waitForTimeout(1000);
    const before = readFileSync(FIXTURE, 'utf-8');

    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.waitForTimeout(1500);

    expect(readFileSync(FIXTURE, 'utf-8')).toBe(before);
    await expect(page.getByText(/externally/i)).not.toBeVisible();
  });
});

test('a page opened during a server restart follows the new server', async ({ page }) => {
  // The page's first load is answered by the server that is going away, and
  // its watch stream by the one taking over.
  let reads = 0;
  await page.route('**/api/file?**', async (route) => {
    reads++;
    const response = await route.fetch();
    if (reads === 1) {
      return route.fulfill({ response, json: { ...(await response.json()), boot: 'old' } });
    }
    await new Promise((r) => setTimeout(r, 300));
    return route.fulfill({ response });
  });
  await openFixture(page);
  await expect.poll(() => reads).toBeGreaterThan(1);
  await page.waitForTimeout(500);
  writeFileSync(FIXTURE, FIXTURE_ORIGINAL.replace('# Test Document', '# Changed by an agent'));
  await expect(page.getByRole('heading', { name: 'Changed by an agent' })).toBeVisible();
});
