import { test, expect, type Locator, type Page } from '@playwright/test';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { MOD_LABEL, withMod } from './helpers/shortcuts';
import { resetTestAppState, setPersistedSettings } from './helpers/test-state';

// The Explorer lists the folders on screen again when they change on disk
// (#440, #445), so files an agent writes show up without a refresh.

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

test('a file added to an open folder shows up within a second', async ({ page }) => {
  await openSpecWithExplorer(page);
  await page.locator(`[data-sidebar-panel] [data-folder-path="${SUB}"]`).click();
  await expect(row(page, resolve(SUB, 'one.md'))).toBeVisible();
  const listings: string[] = [];
  page.on('request', (r) => {
    if (r.url().includes('/api/browse?')) listings.push(r.url());
  });
  // Nothing changed: nothing is listed again. Each folder is listed first, so
  // that the listing every ten seconds is not due.
  for (const dir of [DIR, SUB]) {
    writeFileSync(resolve(dir, 'first.md'), '# First\n');
    await expect(row(page, resolve(dir, 'first.md'))).toBeVisible(SEEN);
  }
  await page.waitForTimeout(1_000);
  listings.length = 0;
  await page.waitForTimeout(2_000);
  expect(listings).toEqual([]);

  const took: Record<string, number> = {};
  for (const [i, dir] of [SUB, DIR, SUB, DIR].entries()) {
    const file = resolve(dir, `soon-${i}.md`);
    await page.evaluate((title) => {
      const seen = new Promise<number>((done) => {
        const look = () =>
          document.querySelector(`[role="treeitem"][title="${title}"]`)
            ? done(Date.now())
            : requestAnimationFrame(look);
        look();
      });
      (window as unknown as { seen: Promise<number> }).seen = seen;
    }, file);
    const at = Date.now();
    writeFileSync(file, '# Soon\n');
    const seen = await page.evaluate(() => (window as unknown as { seen: Promise<number> }).seen);
    // The sooner of two in each, so that one hiccup of the machine is not a
    // failure.
    took[dir] = Math.min(took[dir] ?? Infinity, seen - at);
  }
  expect(took[SUB]).toBeLessThan(1_000);
  expect(took[DIR]).toBeLessThan(1_000);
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
  // Measure only once nothing is moving.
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
  // The browser's own scroll anchoring is back for real listings.
  await expect
    .poll(() => tree.evaluate((el) => el.style.getPropertyValue('overflow-anchor')))
    .toBe('');
});

test('rows in view stay put when the first of them is deleted as files are added above', async ({
  page,
}) => {
  for (let i = 0; i < 60; i++) {
    writeFileSync(resolve(DIR, `f-${String(i).padStart(2, '0')}.md`), `# ${i}\n`);
  }
  await openSpecWithExplorer(page);
  const tree = page.getByRole('tree', { name: 'Files in relist-440' });
  await row(page, resolve(DIR, 'f-30.md')).evaluate((el) =>
    el.scrollIntoView({ block: 'center', behavior: 'instant' }),
  );
  await tree.evaluate((el) =>
    el.scrollTo({ top: el.scrollTop + 40, behavior: 'instant' as ScrollBehavior }),
  );
  await settled(tree);
  // The first row fully in view, and the one after it.
  const [first, second] = await tree.evaluate((el) => {
    const top = el.getBoundingClientRect().top;
    const rows = Array.from(el.querySelectorAll<HTMLElement>('[role="treeitem"][title]')).filter(
      (r) => r.getBoundingClientRect().top >= top,
    );
    return [rows[0].title, rows[1].title];
  });
  const before = (await row(page, second).boundingBox())!.y;

  rmSync(first);
  writeFileSync(resolve(DIR, 'a-first.md'), '# First\n');
  writeFileSync(resolve(DIR, 'a-second.md'), '# Second\n');
  const after = await page.evaluate(
    ([added, gone, kept]) =>
      new Promise<number>((done) => {
        const check = () => {
          const has = (t: string) => document.querySelector(`[role="treeitem"][title="${t}"]`);
          if (has(added) && !has(gone)) done(has(kept)!.getBoundingClientRect().y);
          else requestAnimationFrame(check);
        };
        requestAnimationFrame(check);
      }),
    [resolve(DIR, 'a-second.md'), first, second],
  );
  expect(Math.abs(after - before)).toBeLessThanOrEqual(1);
});

// #446
test('a deleted folder on screen says so and keeps the path, and shows again when it is back', async ({
  page,
}) => {
  await openSpecWithExplorer(page);
  const panel = page.locator('[data-sidebar-panel]');
  await panel.locator(`[data-folder-path="${SUB}"]`).dblclick();
  await expect(panel.getByRole('tree', { name: 'Files in sub' })).toBeVisible();

  rmSync(SUB, { recursive: true });
  await expect(panel.getByRole('status')).toHaveText('Directory not found', SEEN);
  await expect(panel.getByRole('tree')).toHaveCount(0);
  await expect(panel.getByRole('button', { name: 'New file' })).toHaveCount(0);

  mkdirSync(SUB);
  writeFileSync(resolve(SUB, 'back.md'), '# Back\n');
  await expect(row(page, resolve(SUB, 'back.md'))).toBeVisible(SEEN);

  rmSync(SUB, { recursive: true });
  await expect(panel.getByRole('status')).toHaveText('Directory not found', SEEN);
  // The way out is the path above it.
  await panel.getByRole('button', { name: 'relist-440', exact: true }).click();
  await expect(row(page, SPEC)).toBeVisible(SEEN);
});

test('New file from the palette skips the deleted folder on screen', async ({ page }) => {
  setPersistedSettings({ enableEditMode: true });
  await openSpecWithExplorer(page);
  const panel = page.locator('[data-sidebar-panel]');
  await panel.locator(`[data-folder-path="${SUB}"]`).dblclick();
  await expect(panel.getByRole('tree', { name: 'Files in sub' })).toBeVisible();
  rmSync(SUB, { recursive: true });
  await expect(panel.getByRole('status')).toHaveText('Directory not found', SEEN);

  await page.keyboard.press(withMod('k'));
  await page.getByPlaceholder('Type a command...').fill('new file');
  await page.keyboard.press('Enter');
  // In the open file's folder instead.
  await expect(panel.getByRole('tree', { name: 'Files in relist-440' })).toBeVisible(SEEN);
  await expect(panel.getByRole('textbox')).toBeFocused();
});
