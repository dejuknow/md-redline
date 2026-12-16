import { test, expect, type Locator, type Page } from '@playwright/test';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { MOD_LABEL } from './helpers/shortcuts';
import { resetTestAppState } from './helpers/test-state';

// The Explorer lists the folders on screen again every couple of seconds
// (#440), so files an agent writes show up without a refresh.

const __dirname = dirname(fileURLToPath(import.meta.url));
const DIR = resolve(__dirname, 'fixtures/relist-440');
const SUB = resolve(DIR, 'sub');
const SPEC = resolve(DIR, 'spec.md');

/** Long enough for one re-list and a slow CI machine. */
const SEEN = { timeout: 8_000 };

test.beforeEach(async ({ page }) => {
  rmSync(DIR, { recursive: true, force: true });
  mkdirSync(SUB, { recursive: true });
  writeFileSync(SPEC, '# Spec\n');
  writeFileSync(resolve(SUB, 'one.md'), '# One\n');
  await resetTestAppState(page);
});

test.afterAll(() => {
  rmSync(DIR, { recursive: true, force: true });
});

async function openSpecWithExplorer(page: Page) {
  await page.goto(`/?file=${SPEC}`);
  await page.locator('.prose').waitFor({ timeout: 10_000 });
  if ((await page.locator('[data-sidebar-panel]').count()) === 0) {
    await page
      .locator(`[data-sidebar-rail] button[title="Show Explorer (${MOD_LABEL}+B)"]`)
      .click();
  }
  await expect(page.getByRole('tree', { name: 'Files in relist-440' })).toBeVisible();
}

/** Resolves once the element's scroll position has held for a few frames. */
async function settled(scroller: Locator) {
  await scroller.evaluate(
    (el) =>
      new Promise<void>((done) => {
        let last = el.scrollTop;
        let still = 0;
        const check = () => {
          still = el.scrollTop === last ? still + 1 : 0;
          last = el.scrollTop;
          if (still >= 3) done();
          else requestAnimationFrame(check);
        };
        requestAnimationFrame(check);
      }),
  );
}

const row = (page: Page, path: string) =>
  page.locator(`[data-sidebar-panel] [role="treeitem"][title="${path}"]`);

test('files added, renamed and deleted on disk show up in the folder on screen and in an open folder', async ({
  page,
}) => {
  await openSpecWithExplorer(page);
  const sub = page.locator(`[data-sidebar-panel] [data-folder-path="${SUB}"]`);
  await sub.click();
  await expect(row(page, resolve(SUB, 'one.md'))).toBeVisible();

  writeFileSync(resolve(DIR, 'added.md'), '# Added\n');
  writeFileSync(resolve(SUB, 'two.md'), '# Two\n');
  await expect(row(page, resolve(DIR, 'added.md'))).toBeVisible(SEEN);
  await expect(row(page, resolve(SUB, 'two.md'))).toBeVisible(SEEN);

  renameSync(resolve(SUB, 'one.md'), resolve(SUB, 'uno.md'));
  await expect(row(page, resolve(SUB, 'uno.md'))).toBeVisible(SEEN);
  await expect(row(page, resolve(SUB, 'one.md'))).toHaveCount(0);

  rmSync(resolve(DIR, 'added.md'));
  await expect(row(page, resolve(DIR, 'added.md'))).toHaveCount(0, SEEN);
  // Still the same folder on screen, the subfolder still open.
  await expect(sub).toHaveAttribute('aria-expanded', 'true');
});

test('with no file open, the Explorer still follows its folder', async ({ page }) => {
  await openSpecWithExplorer(page);
  await page.getByRole('button', { name: 'Close spec.md', exact: true }).click();
  await expect(page.getByText('No file open')).toBeVisible();
  const watches: string[] = [];
  page.on('request', (r) => {
    if (r.url().includes('/api/watch')) watches.push(r.url());
  });

  writeFileSync(resolve(DIR, 'fresh.md'), '# Fresh\n');
  await expect(row(page, resolve(DIR, 'fresh.md'))).toBeVisible(SEEN);
  // The re-list is plain requests: no watch stream is opened for it.
  expect(watches).toEqual([]);
});

test('a row added above the ones in view does not move them', async ({ page }) => {
  for (let i = 0; i < 60; i++) {
    writeFileSync(resolve(DIR, `f-${String(i).padStart(2, '0')}.md`), `# ${i}\n`);
  }
  await openSpecWithExplorer(page);
  const tree = page.getByRole('tree', { name: 'Files in relist-440' });
  const mid = row(page, resolve(DIR, 'f-30.md'));
  // The list scrolls smoothly (index.css): scroll with no animation, and
  // measure only once nothing is moving.
  await mid.evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
  await tree.evaluate((el) =>
    el.scrollTo({ top: el.scrollTop + 40, behavior: 'instant' as ScrollBehavior }),
  );
  await settled(tree);
  expect(await tree.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  const before = (await mid.boundingBox())!.y;

  writeFileSync(resolve(DIR, 'a-first.md'), '# First\n');
  // Measured in the first frame the new row is drawn in: a correction that
  // animated would still show the rows moved there.
  const after = await page.evaluate(
    ([first, midPath]) =>
      new Promise<number>((done) => {
        const check = () => {
          if (document.querySelector(`[role="treeitem"][title="${first}"]`)) {
            const el = document.querySelector(`[role="treeitem"][title="${midPath}"]`)!;
            done(el.getBoundingClientRect().y);
          } else requestAnimationFrame(check);
        };
        requestAnimationFrame(check);
      }),
    [resolve(DIR, 'a-first.md'), resolve(DIR, 'f-30.md')],
  );
  expect(Math.abs(after - before)).toBeLessThanOrEqual(1);
});
