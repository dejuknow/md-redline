import { test, expect, type Page } from '@playwright/test';
import { readFileSync, realpathSync, writeFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { addComment } from './helpers/comments';
import { TEST_DOC_BASELINE, TEST_DOC_2_BASELINE } from './helpers/fixture-baselines';
import { resetTestAppState } from './helpers/test-state';

// Each page's file watching is a long-lived /api/watch stream. The server
// speaks HTTP/1.1, where a browser opens at most six connections to one
// origin across all its tabs. Pages that held two streams each (the active
// file, and the other open files) used them all up with three pages, and
// every other request (reads, saves) queued behind them for good (#363).

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURE_1 = resolve(__dirname, 'fixtures/test-doc.md');
const FIXTURE_2 = resolve(__dirname, 'fixtures/test-doc-2.md');

test.beforeEach(async ({ page }) => {
  writeFileSync(FIXTURE_1, TEST_DOC_BASELINE);
  writeFileSync(FIXTURE_2, TEST_DOC_2_BASELINE);
  await resetTestAppState(page);
});

test.afterAll(() => {
  writeFileSync(FIXTURE_1, TEST_DOC_BASELINE);
  writeFileSync(FIXTURE_2, TEST_DOC_2_BASELINE);
});

/** A page with both fixtures open: the second active, the first behind it. */
async function openTwoFiles(page: Page) {
  await page.goto(`/?file=${FIXTURE_1}`);
  await expect(page.getByRole('heading', { name: 'Test Document', exact: true })).toBeVisible({
    timeout: 10_000,
  });
  await page.locator('button[title="Open file"]').click();
  const input = page.getByPlaceholder('File path or name...');
  await expect(input).toBeVisible({ timeout: 5_000 });
  await input.fill(FIXTURE_2);
  await input.press('Enter');
  await expect(page.getByRole('heading', { name: 'Second Test Document' })).toBeVisible({
    timeout: 10_000,
  });
}

test.describe('Watch streams and the connection limit', () => {
  test('a save still lands with three pages open, each with two files', async ({ page }) => {
    test.setTimeout(60_000);
    // Pages in one browser context share its connection pool, as tabs in one
    // browser do. Every Playwright page counts as visible, so none of them
    // drops its stream the way a hidden browser tab does.
    const pages = [page, await page.context().newPage(), await page.context().newPage()];
    for (const p of pages) await openTwoFiles(p);

    // Every page is watching both files before the save goes out, so the
    // save competes with all of their streams. Asked from Node, outside the
    // browser's connection pool.
    await expect
      .poll(
        async () => {
          const res = await page.request.get('/api/diagnostics/watch');
          const { watchers } = (await res.json()) as {
            watchers: { path: string; clients: number }[];
          };
          return [FIXTURE_1, FIXTURE_2].map(
            (f) => watchers.find((w) => w.path === realpathSync(f))?.clients ?? 0,
          );
        },
        { timeout: 10_000 },
      )
      .toEqual([3, 3]);

    await pages[0].bringToFront();
    await addComment(pages[0], 'second test document', 'Still saves with three pages open');
    await expect
      .poll(() => readFileSync(FIXTURE_2, 'utf-8').includes('Still saves with three pages open'), {
        timeout: 10_000,
      })
      .toBe(true);

    for (const p of pages.slice(1)) await p.close();
  });
});
