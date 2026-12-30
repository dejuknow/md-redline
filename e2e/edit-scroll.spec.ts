import { mkdtempSync, writeFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { removeDir } from './helpers/remove-dir';
import { switchView } from './helpers/strip';
import { resetTestAppState, setPersistedSettings } from './helpers/test-state';

// The editors scroll for themselves only when asked to: a jump glides, the
// caret is followed at once (#398).

const __dirname = dirname(fileURLToPath(import.meta.url));
let dir: string;
let file: string;
const para = (i: number) => `Filler paragraph ${i} holds enough words to read as one line.`;
const table = (cell: string) => `| Plan | Seats |\n| --- | --- |\n| Free | ${cell} |`;
const doc = Array.from({ length: 70 }, (_, i) => (i === 30 ? table('three') : para(i)));

test.beforeEach(async ({ page }) => {
  dir = mkdtempSync(join(__dirname, 'fixtures', '.edit-scroll-'));
  file = join(dir, 'spec.md');
  writeFileSync(file, `# Spec\n\n${doc.join('\n\n')}\n`);
  await resetTestAppState(page);
  setPersistedSettings({ enableEditMode: true });
});
test.afterEach(() => removeDir(dir));

const scroller = (page: Page) => page.locator('[data-doc-scroller]');
const editor = (page: Page) => page.locator('[data-live-editor] .cm-content');

/** Opens the document in edit mode with three changes marked: a reworded
 *  paragraph, a table's cell, and a paragraph gone. */
async function openChanged(
  page: Page,
  baseURL: string,
  change = (next: string[]) => {
    next[12] = para(12).replace('enough', 'more than enough');
    next[30] = table('five');
    next.splice(50, 1);
  },
) {
  await page.request.post(`${baseURL}/api/baselines`, {
    data: { filePaths: [file], agentName: 'Agent' },
  });
  const next = doc.slice();
  change(next);
  writeFileSync(file, `# Spec\n\n${next.join('\n\n')}\n`);
  await page.goto(`/?file=${encodeURIComponent(file)}`);
  await expect(page.getByRole('heading', { name: 'Spec' })).toBeVisible();
}

/** How far `el` is below the top of the page, once it holds still. */
async function restingTop(page: Page, el: Locator) {
  const top = async () => {
    const [box, page_] = [await el.boundingBox(), await scroller(page).boundingBox()];
    return box && page_ ? Math.round(box.y - page_.y) : NaN;
  };
  let last = NaN;
  await expect
    .poll(async () => {
      const now = await top();
      const still = now === last;
      last = now;
      return still;
    })
    .toBe(true);
  return last;
}

test('each change stepped to in edit mode lands where the reading view puts it', async ({
  page,
  baseURL,
}) => {
  await openChanged(page, baseURL!);
  await page.locator('button[title="Show diff"]').click();
  await page.keyboard.press('ControlOrMeta+Shift+E');
  await expect(editor(page)).toBeVisible();
  const next = page.getByRole('button', { name: 'Next change' });
  // A changed cell has no mark of its own in the editor: its table is shown.
  for (const change of [
    page.locator('.cm-diff-modified', { hasText: 'more than enough' }),
    page.locator('.cm-md-block-table', { hasText: 'five' }),
    page.locator('.cm-diff-removed', { hasText: 'Filler paragraph 50' }),
  ]) {
    await next.click();
    await expect(change).toBeInViewport();
    expect(Math.abs((await restingTop(page, change)) - 40)).toBeLessThanOrEqual(1);
  }
});

test('a change that starts in a table and goes on below it lands on the table', async ({
  page,
  baseURL,
}) => {
  await openChanged(page, baseURL!, (next) => {
    next[30] = `${table('five')}\n### Seats, as given`;
  });
  await page.locator('button[title="Show diff"]').click();
  await page.keyboard.press('ControlOrMeta+Shift+E');
  await expect(editor(page)).toBeVisible();
  await page.getByRole('button', { name: 'Next change' }).click();
  const changed = page.locator('.cm-md-block-table', { hasText: 'five' });
  await expect(changed).toBeInViewport();
  expect(Math.abs((await restingTop(page, changed)) - 40)).toBeLessThanOrEqual(1);
});

test('the page follows the caret at once, with nothing in between', async ({ page }) => {
  await page.goto(`/?file=${encodeURIComponent(file)}`);
  await expect(page.getByRole('heading', { name: 'Spec' })).toBeVisible();
  await page.keyboard.press('ControlOrMeta+Shift+E');
  await editor(page).locator('.cm-line', { hasText: 'Filler paragraph 5 ' }).click();
  // Down to a line the page ends on, and on past it.
  const top = () => scroller(page).evaluate((el) => el.scrollTop);
  const from = await top();
  while ((await top()) === from) await page.keyboard.press('ArrowDown');
  await scroller(page).evaluate((el) => {
    const seen: number[] = [];
    (window as unknown as { seen: number[] }).seen = seen;
    const watch = () => {
      if (seen.at(-1) !== el.scrollTop) seen.push(el.scrollTop);
      requestAnimationFrame(watch);
    };
    watch();
  });
  await page.keyboard.press('Enter');
  await page.keyboard.type('More');
  await page.waitForTimeout(600);
  const seen = await page.evaluate(() => (window as unknown as { seen: number[] }).seen);
  // Where it was, and one step for the new line (Enter may open a gap too).
  expect(seen.length).toBeLessThanOrEqual(3);
});

test('find in the raw editor glides to the match and rests with it mid-page', async ({ page }) => {
  await page.goto(`/?file=${encodeURIComponent(file)}`);
  await expect(page.getByRole('heading', { name: 'Spec' })).toBeVisible();
  await switchView(page, 'raw');
  await page.keyboard.press('ControlOrMeta+Shift+E');
  await expect(page.getByTestId('raw-source-editor')).toBeVisible();
  await page.keyboard.press('ControlOrMeta+f');
  await page.getByPlaceholder(/^Find/).fill('paragraph 60');
  const match = page.locator('.cm-line', { hasText: 'Filler paragraph 60' });
  await expect(match).toBeInViewport();
  const top = await restingTop(page, match);
  const height = await scroller(page).evaluate((el) => el.clientHeight);
  expect(Math.abs(top - height / 2)).toBeLessThan(40);
});
