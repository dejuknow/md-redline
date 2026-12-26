import { expect, test, type Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'fs';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { clearPersistedPreferences, resetTestAppState } from './helpers/test-state';

/**
 * The outline, the section label over the page, and where a click in either or
 * on a comment's card takes the page: in edit mode as in the reading view.
 */

const DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '.playwright-home',
  'edit-jumps',
);
const DOC = resolve(DIR, 'doc.md');

const text = (n: number) =>
  Array.from({ length: n }, (_, i) => `Paragraph ${i + 1} of this section.`).join('\n\n');

const comment = (id: string, anchor: string, text: string) =>
  `<!-- @comment${JSON.stringify({ id, anchor, text, author: 'Sam', timestamp: '2026-01-01T00:00:00.000Z' })} -->`;

const SOURCE = [
  '---\ntitle: Release plan\nowner: Sam\n---',
  text(4),
  '# Release plan',
  text(8),
  '<h2 align="center">Goals &amp; limits</h2>',
  text(8),
  '<div>\n\n## In a block\n\n' + text(12) + '\n\n### Deeper in it\n\n' + text(12) + '\n\n</div>',
  '- ## In a list\n\n  Its text.',
  text(12),
  '## Last steps',
  text(20),
  `Then ${comment('c1', 'the vote', 'When?')}the vote.`,
  text(20),
  `| Step | Who |\n| - | - |\n${'| Next | Sam |\n'.repeat(25)}| <h5>Totals</h5> | |\n${'| Next | Sam |\n'.repeat(5)}| Last | ${comment('c2', 'the owner', 'Who?')}the owner |`,
  text(20),
  `${comment('c3', 'its_end', 'Why?')}\n\`\`\`\n${'a long line '.repeat(20)}its_end\n\`\`\``,
  text(20),
].join('\n\n');

test.beforeAll(() => {
  mkdirSync(DIR, { recursive: true });
  writeFileSync(DOC, `${SOURCE}\n`);
});
test.afterAll(() => clearPersistedPreferences());

const items = (page: Page) => page.locator('[data-toc-panel] button');

async function openWithOutline(page: Page) {
  await resetTestAppState(page, { enableEditMode: true });
  await page.setViewportSize({ width: 1500, height: 800 });
  await page.goto(`/?file=${DOC}`);
  await expect(page.locator('[data-doc-page] .prose > *').first()).toBeAttached();
  const tab = page.locator('button[title="Document outline"]');
  if (!(await tab.isVisible()))
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+b' : 'Control+b');
  if (!(await page.locator('[data-toc-panel]').count())) await tab.click();
  await expect(items(page).first()).toBeVisible();
}

async function toEdit(page: Page) {
  await page.getByTestId('live-edit-toggle').click();
  await expect(page.locator('[data-live-editor] .cm-content')).toBeVisible();
}

/** The outline's items, each with its indent, and the label and the active
 *  item with the page scrolled to each of `tops`. */
async function navigation(page: Page, tops: number[]) {
  const outline = await items(page).evaluateAll((all) =>
    all.map((el) => [el.textContent, /pl-\d+/.exec(el.className)?.[0]]),
  );
  const at = [];
  for (const top of tops)
    at.push(
      await page.evaluate(async (y) => {
        const el = document.querySelector('[data-doc-scroller]')!;
        el.scrollTo({ top: y, behavior: 'instant' });
        for (let i = 0; i < 10; i++) await new Promise((r) => requestAnimationFrame(r));
        return [
          y,
          document.querySelector('[data-section-breadcrumb]')?.textContent ?? '',
          document.querySelector('[data-toc-panel] button.font-medium')?.textContent ?? '',
        ];
      }, top),
    );
  return { outline, at };
}

test('the outline and the section label are those of the reading view', async ({ page }) => {
  await openWithOutline(page);
  const tops = [0, 150, 350, 700, 1000, 1500, 1900, 2300, 0];
  const read = await navigation(page, tops);
  expect(read.outline.map(([name]) => name)).toEqual([
    'Release plan',
    'Goals & limits',
    'In a block',
    'Deeper in it',
    'In a list',
    'Last steps',
    'Totals',
  ]);
  expect(read.at[0][1]).toBe('');
  await toEdit(page);
  await expect.poll(() => navigation(page, tops)).toEqual(read);
});

/** Where the text `words` starts, from the top of the page, once the page has
 *  stopped: a click may glide there. */
async function restingTop(page: Page, words: string): Promise<number> {
  const top = () =>
    page.evaluate((words) => {
      const scroller = document.querySelector('[data-doc-scroller]')!;
      const texts = document.createTreeWalker(
        scroller.querySelector('.cm-content') ?? scroller.querySelector('.prose')!,
        NodeFilter.SHOW_TEXT,
      );
      for (let t = texts.nextNode(); t; t = texts.nextNode()) {
        if ((t as Text).data.trim() !== words) continue;
        const range = document.createRange();
        range.selectNodeContents(t);
        return range.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      }
      return null;
    }, words);
  let last: number | null = null;
  await expect
    .poll(
      async () => {
        const [before, now] = [last, await top()];
        last = now;
        return now !== null && now === before && now > -50 && now < 800;
      },
      { message: words, intervals: [250] },
    )
    .toBe(true);
  return last!;
}

const toTop = (page: Page) =>
  page.evaluate(() =>
    document.querySelector('[data-doc-scroller]')!.scrollTo({ top: 0, behavior: 'instant' }),
  );

// (WebKit stops a scroll at a whole pixel.)
test('a click in the outline puts the heading where the reading view does', async ({ page }) => {
  await openWithOutline(page);
  const landings = async () => {
    await toTop(page);
    const found: [string, number][] = [];
    // From the list to the block is a page and a half up.
    for (const name of [
      'Last steps',
      'Deeper in it',
      'In a list',
      'In a block',
      'Totals',
      'Goals & limits',
    ]) {
      await items(page).filter({ hasText: name }).click();
      found.push([name, await restingTop(page, name)]);
    }
    return found;
  };
  const read = await landings();
  for (const [name, top] of read) expect(Math.abs(top - 55), name).toBeLessThan(8);
  await toEdit(page);
  (await landings()).forEach(([name, top], i) =>
    expect(Math.abs(top - read[i][1]), name).toBeLessThanOrEqual(1.5),
  );
});

test("a click on a comment's card brings its words where the reading view does", async ({
  page,
}) => {
  await openWithOutline(page);
  const landings = async () => {
    await toTop(page);
    const found: number[] = [];
    // In a line far below, then in a late row of a table taller than the page,
    // then back up to the line.
    for (const [note, words] of [
      ['When?', 'the vote'],
      ['Who?', 'the owner'],
      ['When?', 'the vote'],
    ]) {
      await page.getByText(note, { exact: true }).dispatchEvent('click');
      found.push(await restingTop(page, words));
    }
    return found;
  };
  const read = await landings();
  await toEdit(page);
  (await landings()).forEach((top, i) =>
    expect(Math.abs(top - read[i]), String(i)).toBeLessThanOrEqual(2),
  );

  // Past the edge of code that scrolls sideways.
  await page.getByText('Why?', { exact: true }).dispatchEvent('click');
  await restingTop(page, 'its_end');
  const end = page.locator('.cm-content [data-comment-ids]', { hasText: 'its_end' });
  await expect(end).toBeInViewport();
  // Back goes to where the last card was clicked from.
  await page.goBack();
  await restingTop(page, 'the vote');

  // Its words near the bottom edge: a click on them leaves the page there.
  const scrollTop = () =>
    page.evaluate(() => document.querySelector('[data-doc-scroller]')!.scrollTop);
  await page.keyboard.press('Escape');
  const top = await restingTop(page, 'the vote');
  await page.evaluate(
    (by) =>
      document.querySelector('[data-doc-scroller]')!.scrollBy({ top: by, behavior: 'instant' }),
    top - 690,
  );
  const before = await scrollTop();
  await page.locator('.cm-content [data-comment-ids]', { hasText: 'the vote' }).click();
  await page.waitForTimeout(500);
  expect(await scrollTop()).toBe(before);
});

test('one Back undoes a run of steps from comment to comment', async ({ page }) => {
  await openWithOutline(page);
  await toEdit(page);
  await toTop(page);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press('n');
  await restingTop(page, 'the vote');
  await page.keyboard.press('n');
  await restingTop(page, 'the owner');
  await page.goBack();
  await expect
    .poll(() => page.evaluate(() => document.querySelector('[data-doc-scroller]')!.scrollTop))
    .toBe(0);
});
