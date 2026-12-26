import { expect, test, type Page } from '@playwright/test';
import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { clearPersistedPreferences, resetTestAppState } from './helpers/test-state';

/** Find in edit mode: the matches it marks, and where a step to one takes the
 *  page, as in the reading view. */

const DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', '.playwright-home', 'edit-find');
const DOC = resolve(DIR, 'doc.md');
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

const text = (n: number) => Array.from({ length: n }, (_, i) => `Line ${i + 1}.`).join('\n\n');
const comment = (id: string, anchor: string) =>
  `<!-- @comment${JSON.stringify({ id, anchor, text: 'plan?', author: 'Sam', timestamp: '2026-01-01T00:00:00.000Z' })} -->`;

const SOURCE = [
  '# The plan',
  'A **pl**an, a [plan](https://plan.example/x), `the plan` and pl&#97;n. An outlier.',
  text(12),
  `| Plan | Who |\n| - | - |\n| the **pl**an | ${comment('c1', 'plan one')}plan one |\n| [who](https://plan.example/y) | \`plan\` |`,
  text(12),
  '<div align="center">\n\nThe plan, <b>plan</b>\n\n</div>',
  '<details>\n<summary>More</summary>\n\nA folded plan.\n\n</details>',
  '> **Plan 2.** Then the quoted plan is here, and [more](https://plan.example/z).\n\n- an item of the plan',
  '```\nplan = 1\n```',
  `| ${'A wide column of words | '.repeat(12)}Last |\n|${' - |'.repeat(13)}\n| twice, twice |${' `a_long_piece_of_code` |'.repeat(11)} the far plan |\n| outlier |`,
  '<div>\n<!-- a plan -->\n<ul><li>One plan &amp; co</li></ul>\n\n- a plan-item\n\n</div>',
  text(12),
].join('\n\n');

test.beforeEach(async ({ page }) => {
  mkdirSync(DIR, { recursive: true });
  writeFileSync(DOC, `${SOURCE}\n`);
  await resetTestAppState(page, { enableEditMode: true });
  await page.setViewportSize({ width: 1300, height: 800 });
  await page.goto(`/?file=${DOC}`);
  await expect(page.locator('[data-doc-page] .prose > *').first()).toBeAttached();
});
test.afterAll(() => clearPersistedPreferences());

async function toEdit(page: Page) {
  await page.getByTestId('live-edit-toggle').click();
  await expect(page.locator('[data-live-editor] .cm-content')).toBeVisible();
}

async function find(page: Page, query: string) {
  await page.keyboard.press(`${MOD}+f`);
  const box = page.getByPlaceholder(/find/i);
  await box.fill(query);
  await expect(page.getByTestId('search-match-count')).toHaveText(/of \d+/);
  return box;
}

/** The marks on the page, by what they read, where they are and their look. */
const marks = (page: Page) =>
  page.evaluate(() => {
    const scroller = document.querySelector('[data-doc-scroller]')!;
    const top = scroller.getBoundingClientRect().top - scroller.scrollTop;
    return [...scroller.querySelectorAll('mark.search-highlight')]
      .map((el) => ({ el, box: el.getBoundingClientRect(), look: getComputedStyle(el) }))
      .filter(({ box }) => box.width > 0)
      .map(({ el, box, look }) => ({
        text: el.textContent,
        x: box.left,
        y: box.top - top,
        width: box.width,
        height: box.height,
        look: `${look.color} ${look.backgroundColor}`,
      }));
  });

const activeMark = (page: Page) =>
  page.evaluate(() => {
    const el = [...document.querySelectorAll('mark[data-search-active]')].find(
      (m) => m.getClientRects().length,
    );
    const top = document.querySelector('[data-doc-scroller]')!.getBoundingClientRect().top;
    return el ? { text: el.textContent, y: el.getBoundingClientRect().top - top } : null;
  });

test('marks the matches the reading view marks, in tables and HTML too', async ({ page }) => {
  // All of it on screen, so that the editor draws all of it.
  await page.setViewportSize({ width: 1300, height: 3200 });
  await find(page, 'plan');
  const read = await marks(page);
  expect(read.length).toBeGreaterThan(14);
  await page.keyboard.press('Escape');
  await toEdit(page);
  await find(page, 'plan');
  await expect.poll(async () => (await marks(page)).length).toBe(read.length);
  const edit = await marks(page);
  read.forEach((mark, i) => {
    expect(edit[i].text).toBe(mark.text);
    expect(edit[i].look).toBe(mark.look);
    for (const key of ['x', 'y', 'width', 'height'] as const)
      expect(Math.abs(edit[i][key] - mark[key]), `${key} of match ${i + 1}`).toBeLessThan(1.5);
  });
  // Closed, the highlights go.
  await page.keyboard.press('Escape');
  await expect(page.locator('mark.search-highlight')).toHaveCount(0);
});

test('steps to a match in a table or HTML without opening its source', async ({ page }) => {
  const step = async (query: string, steps: number) => {
    const box = await find(page, query);
    for (let i = 0; i < steps; i++) await box.press('Enter');
    let last = NaN;
    await expect
      .poll(async () => {
        const y = (await activeMark(page))?.y ?? NaN;
        const still = y === last;
        last = y;
        return still;
      })
      .toBe(true);
    const found = await activeMark(page);
    await page.keyboard.press('Escape');
    return found!;
  };
  const cases = [
    ['plan one', 0],
    ['the plan, plan', 0],
    ['quoted plan', 0],
  ] as const;
  const read = [];
  for (const [query, n] of cases) read.push(await step(query, n));
  await toEdit(page);
  for (const [i, [query, n]] of cases.entries()) {
    const edit = await step(query, n);
    expect(edit.text).toBe(read[i].text);
    expect(Math.abs(edit.y - read[i].y), query).toBeLessThan(2);
    await expect(page.locator('.cm-md-source')).toHaveCount(0);
  }
  expect(readFileSync(DOC, 'utf-8')).toBe(`${SOURCE}\n`);
});

test('opens the source for a match that nothing drawn shows', async ({ page }) => {
  await toEdit(page);
  // Where a link in the table goes.
  const box = await find(page, 'example/y');
  await expect(page.locator('mark[data-search-active]')).toHaveText('example/y');
  await expect(page.locator('.cm-md-source').first()).toBeVisible();
  await expect(box).toBeFocused();
  // On to one the grid shows, and it is a grid again.
  await box.fill('plan one');
  await expect(page.locator('td mark[data-search-active]')).toHaveText('plan one');
  await expect(page.locator('.cm-md-source')).toHaveCount(0);
  // Text in a closed section opens it.
  await box.fill('folded plan');
  await expect(page.locator('mark[data-search-active]')).toBeVisible();
});

test('brings a match past the edge of a wide table into view', async ({ page }) => {
  await toEdit(page);
  await find(page, 'the far plan');
  const mark = page.locator('td mark[data-search-active]');
  await expect(mark).toHaveText('the far plan');
  await expect
    .poll(() =>
      mark.evaluate((el) => {
        const box = el.closest('.table-scroll__viewport')!.getBoundingClientRect();
        const at = el.getBoundingClientRect();
        return at.left >= box.left - 1 && at.right <= box.right + 1;
      }),
    )
    .toBe(true);
});

test('typing in a cell keeps it open when its own match becomes the active one', async ({
  page,
}) => {
  await toEdit(page);
  const box = await find(page, 'twice');
  await box.press('Enter');
  await expect(page.locator('td mark[data-search-active]')).toHaveText('twice');
  await page.locator('td', { hasText: 'twice, twice' }).click();
  // On a Mac the End key takes the page to its bottom, not the caret.
  await page.keyboard.press(MOD === 'Meta' ? 'Meta+ArrowRight' : 'End');
  await page.keyboard.press('Backspace');
  await expect(page.getByTestId('search-match-count')).toHaveText('1 of 1');
  await expect(page.locator('[data-cell-editing]')).toBeInViewport();
  await page.keyboard.type('y');
  await expect(page.locator('[data-cell-editing]')).toHaveText('twice, twicy');
  await expect(page.locator('.cm-md-source')).toHaveCount(0);
});

test('typing over the last match does not take the page to the one before it', async ({ page }) => {
  await toEdit(page);
  const scrolled = () =>
    page.evaluate(() => document.querySelector('[data-doc-scroller]')!.scrollTop);
  const box = await find(page, 'outlier');
  await box.press('Enter');
  await expect(page.locator('td mark[data-search-active]')).toBeInViewport({ ratio: 1 });
  await page.locator('td', { hasText: 'outlier' }).click();
  await expect(page.locator('[data-cell-editing]')).toBeFocused();
  // The step there glides.
  await page.waitForTimeout(600);
  const before = await scrolled();
  await page.keyboard.press('Backspace');
  await expect(page.getByTestId('search-match-count')).toHaveText('1 of 1');
  await page.waitForTimeout(600);
  expect(Math.abs((await scrolled()) - before)).toBeLessThan(20);
});

test('a table cell is edited in the grid while find is open', async ({ page }) => {
  await toEdit(page);
  await find(page, 'plan');
  const cell = page.locator('.cm-md-block-table td').nth(1);
  await expect(cell.locator('mark.search-highlight')).toHaveText('plan');
  await expect(cell.locator('mark.comment-highlight')).toHaveText('plan one');
  await cell.click();
  await expect(page.locator('[data-cell-editing]')).toHaveText('plan one');
  await page.keyboard.press('End');
  await page.keyboard.type(' plan');
  await expect
    .poll(() => readFileSync(DOC, 'utf-8'))
    .toContain(`${comment('c1', 'plan one')}plan one plan |`);
  // Out of the cell, its matches are marked again.
  await page.keyboard.press('Escape');
  await expect(cell.locator('mark.search-highlight')).toHaveCount(2);
  await expect(cell.locator('mark mark')).not.toHaveCount(0);
});
