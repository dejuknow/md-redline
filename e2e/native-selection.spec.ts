import { test, expect, type Page } from '@playwright/test';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { writeFileSync } from 'fs';
import { TEST_DOC_BASELINE } from './helpers/fixture-baselines';
import { withMod } from './helpers/shortcuts';
import { resetTestAppState } from './helpers/test-state';
import {
  expectNoPendingSelection,
  expectPendingSelection,
  pendingSelectionText,
} from './helpers/pending-selection';

// The browser's own selection around the viewer's painted one. This runs in
// WebKit as well as Chromium (see playwright.config.ts): the bug only ever
// showed in WebKit, whose selection behaves differently from Chromium's.

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURE = resolve(__dirname, 'fixtures/test-doc.md');

test.beforeEach(async ({ page }) => {
  writeFileSync(FIXTURE, TEST_DOC_BASELINE);
  await resetTestAppState(page);
  await page.goto(`/?file=${FIXTURE}`);
  await page.locator('.prose p').first().waitFor({ timeout: 10_000 });
});

test.afterAll(() => {
  writeFileSync(FIXTURE, TEST_DOC_BASELINE);
});

/** The viewport rect of the first occurrence of `text` in the rendered prose. */
async function textRect(page: Page, text: string) {
  return page.evaluate((target) => {
    const walker = document.createTreeWalker(
      document.querySelector('.prose')!,
      NodeFilter.SHOW_TEXT,
    );
    let node: Text | null;
    while ((node = walker.nextNode() as Text | null)) {
      const idx = node.data.indexOf(target);
      if (idx >= 0) {
        const range = document.createRange();
        range.setStart(node, idx);
        range.setEnd(node, idx + target.length);
        return range.getBoundingClientRect().toJSON() as DOMRect;
      }
    }
    throw new Error(`"${target}" not found`);
  }, text);
}

test('a committed selection leaves no native selection painting around it (#228)', async ({
  page,
}) => {
  // Drag with the real mouse across two paragraphs, as a reader would.
  const start = await textRect(page, 'valid credentials');
  const end = await textRect(page, 'brute force');
  await page.mouse.move(start.left + 1, start.top + start.height / 2);
  await page.mouse.down();
  await page.mouse.move(end.right - 1, end.top + end.height / 2, { steps: 12 });
  await page.mouse.up();

  await expectPendingSelection(page);
  // The viewer paints the selection itself. WebKit used to keep a corrupt
  // native range after that repaint, which painted and copied whole blocks.
  expect(await page.evaluate(() => window.getSelection()?.toString() ?? '')).toBe('');
});

/** Drags over `words` with the real mouse and waits for them to be painted. */
async function dragOver(page: Page, words: string) {
  let r = await textRect(page, words);
  // The comments margin opening moves the text for a few frames.
  await expect(async () => {
    const last = r;
    await page.waitForTimeout(100);
    r = await textRect(page, words);
    expect(r).toEqual(last);
  }).toPass();
  const y = r.top + r.height / 2;
  await page.mouse.move(r.left + 1, y);
  await page.mouse.down();
  await page.mouse.move(r.right - 1, y, { steps: 8 });
  await page.mouse.up();
  await expectPendingSelection(page);
}

test('a link and a comment take the first click while text is selected (#86)', async ({ page }) => {
  writeFileSync(
    FIXTURE,
    [
      '# Test Document',
      'Pick these words first.',
      // Clear of the comment box, which opens under the selection.
      ...Array.from({ length: 6 }, (_, i) => `Between ${i}.`),
      'Then [the jump](#far-below) or <!-- @comment{"id":"c1","anchor":"the remark","text":"Why?","author":"Sam","timestamp":"2026-01-01T00:00:00Z"} -->the remark.',
      ...Array.from({ length: 40 }, (_, i) => `Filler ${i}.`),
      '## Far below',
      'The end.',
    ].join('\n\n'),
  );
  await page.goto(`/?file=${FIXTURE}`);
  const remark = page.locator('.prose mark[data-comment-ids="c1"]');
  await expect(remark).toBeVisible({ timeout: 10_000 });

  await dragOver(page, 'these words');
  await remark.click();
  await expectNoPendingSelection(page);
  await expect(page.locator('.prose .comment-highlight-active')).toHaveText('the remark');

  await page.goto(`/?file=${FIXTURE}`);
  await expect(remark).toBeVisible({ timeout: 10_000 });
  await dragOver(page, 'these words');
  await page.getByRole('link', { name: 'the jump' }).click();
  await expect(page.getByRole('heading', { name: 'Far below' })).toBeInViewport();
});

test('a drag inside a highlight selects its words and leaves its comment closed (#86)', async ({
  page,
}) => {
  writeFileSync(
    FIXTURE,
    TEST_DOC_BASELINE.replace(
      'valid credentials',
      '<!-- @comment{"id":"c1","anchor":"valid credentials","text":"Why?","author":"Sam","timestamp":"2026-01-01T00:00:00Z"} -->valid credentials',
    ),
  );
  await page.goto(`/?file=${FIXTURE}`);
  await expect(page.locator('.prose mark[data-comment-ids="c1"]')).toBeVisible({ timeout: 10_000 });
  await dragOver(page, 'credentials');
  // The click that ends the drag has come and gone.
  await page.evaluate(() => new Promise((r) => setTimeout(r, 200)));
  expect(await pendingSelectionText(page)).toBe('credentials');
  await expect(page.locator('.prose .comment-highlight-active')).toHaveCount(0);
  // The same words again.
  await dragOver(page, 'credentials');
  await page.evaluate(() => new Promise((r) => setTimeout(r, 200)));
  await expect(page.locator('.prose .comment-highlight-active')).toHaveCount(0);
  // And a plain click still opens it.
  await page.locator('.prose mark[data-comment-ids="c1"]').click();
  await expect(page.locator('.prose .comment-highlight-active')).toHaveText('valid credentials');
});

test('opening a comment and searching keep the page as it is (#550)', async ({ page }) => {
  writeFileSync(
    FIXTURE,
    TEST_DOC_BASELINE.replace(
      'valid credentials',
      '<!-- @comment{"id":"c1","anchor":"valid credentials","text":"Why?","author":"Sam","timestamp":"2026-01-01T00:00:00Z"} -->valid credentials',
    ),
  );
  await page.goto(`/?file=${FIXTURE}`);
  const mark = page.locator('.prose mark[data-comment-ids="c1"]');
  await expect(mark).toBeVisible({ timeout: 10_000 });
  const paragraph = (await page.locator('.prose p').first().elementHandle())!;
  const kept = () => paragraph.evaluate((el) => el.isConnected);

  await mark.click();
  await expect(page.locator('.prose .comment-highlight-active')).toHaveText('valid credentials');
  await page.keyboard.press(withMod('f'));
  await page.keyboard.type('credentials');
  const matches = page.locator('.prose [data-search-mark]');
  await expect(matches.first()).toHaveText('credentials');
  const active = page.locator('.prose [data-search-active]');
  const first = await active.evaluate((el) => el.getBoundingClientRect().top);
  await page.keyboard.press('Enter');
  if ((await matches.count()) > 1) {
    await expect
      .poll(() => active.evaluate((el) => el.getBoundingClientRect().top))
      .not.toBe(first);
  }
  await page.keyboard.press('Escape');
  await expect(matches).toHaveCount(0);
  expect(await kept()).toBe(true);
});

test('Find and a comment open the folded section they go to (#550)', async ({ page }) => {
  writeFileSync(
    FIXTURE,
    [
      '# Test Document',
      ...Array.from({ length: 40 }, (_, i) => `Filler ${i}.`),
      '<details open><summary>More notes</summary>',
      'A needle and <!-- @comment{"id":"c1","anchor":"the remark","text":"Why?","author":"Sam","timestamp":"2026-01-01T00:00:00Z"} -->the remark.',
      '</details>',
      ...Array.from({ length: 40 }, (_, i) => `After ${i}.`),
    ].join('\n\n'),
  );
  await page.goto(`/?file=${FIXTURE}`);
  const section = page.locator('.prose details');
  await expect(section).toHaveAttribute('open', { timeout: 10_000 });
  const fold = () => section.locator('summary').click();
  await fold();
  await expect(section).not.toHaveAttribute('open');

  const pane = page.locator('.overflow-y-auto', { has: page.locator('.prose') }).first();
  await pane.evaluate((el) => el.scrollTo({ top: 0, behavior: 'instant' }));
  await page.keyboard.press(withMod('f'));
  await page.keyboard.type('needle');
  await expect(page.locator('.prose [data-search-active]')).toBeInViewport();
  await page.keyboard.press('Escape');
  await expect(section).toHaveAttribute('open');

  await fold();
  await expect(section).not.toHaveAttribute('open');
  await pane.evaluate((el) => el.scrollTo({ top: 0, behavior: 'instant' }));
  await page.keyboard.press('n');
  await expect(page.locator('.prose .comment-highlight-active')).toBeInViewport();
  await expect(section).toHaveAttribute('open');
});

test("a right-click on a plain word clears the old selection and keeps the word for the browser's menu (#229)", async ({
  page,
  browserName,
}) => {
  // Only WebKit selects the word under a right-click; Chromium selects nothing.
  test.skip(browserName !== 'webkit', 'WebKit-only right-click behaviour');
  const start = await textRect(page, 'valid credentials');
  await page.mouse.move(start.left + 1, start.top + start.height / 2);
  await page.mouse.down();
  await page.mouse.move(start.right - 1, start.top + start.height / 2, { steps: 6 });
  await page.mouse.up();
  await expectPendingSelection(page);

  const word = await textRect(page, 'brute');
  await page.mouse.click(word.left + word.width / 2, word.top + word.height / 2, {
    button: 'right',
  });

  // The old selection is cleared, and the viewer's rebuild for that did not
  // take the word Safari's own menu (Look Up, Copy) acts on.
  await expectNoPendingSelection(page);
  expect(await page.evaluate(() => window.getSelection()?.toString() ?? '')).toBe('brute');
});

/**
 * Where to drag from and to so the selection ends mid-line, and the rest of
 * that line (the text after the selection's end) as a screenshot clip.
 */
async function selectionEndingMidLine(page: Page) {
  return page.evaluate(() => {
    const p = [...document.querySelectorAll('.prose p')].find((el) =>
      el.textContent?.includes('valid credentials'),
    )!;
    const t = p.firstChild as Text;
    const s = t.data;
    const rects = (a: number, e: number) => {
      const r = document.createRange();
      r.setStart(t, a);
      r.setEnd(t, e);
      return r.getClientRects();
    };
    const a = s.indexOf('Users must');
    const e = s.indexOf(' to access');
    const start = rects(a, a + 1)[0];
    const end = rects(e - 1, e)[0];
    let k = e + 1;
    while (k < s.length && Math.abs(rects(k, k + 1)[0].top - end.top) < 2) k++;
    const tail = rects(e + 1, k - 1)[0];
    if (!tail || Math.abs(tail.top - end.top) > 2 || tail.width < 24) return null;
    return {
      start: { x: start.left + 1, y: start.top + start.height / 2 },
      end: { x: end.right - 0.5, y: end.top + end.height / 2 },
      clip: {
        x: Math.floor(tail.left) + 2,
        y: Math.floor(tail.top),
        width: Math.floor(tail.width) - 4,
        height: Math.ceil(tail.height),
      },
    };
  });
}

test.describe('the line after a selection', () => {
  // The desktop app draws at 125% on a 2x screen, 2.5 device pixels to the
  // CSS pixel, where the shift showed.
  test.use({ deviceScaleFactor: 2.5 });

  test('making and dropping a selection moves none of its letters', async ({ page }) => {
    // The selection used to be wrapped in a mark, which split the paragraph's
    // text in two at the selection's end. The rest of that line was laid out
    // again from a new fractional start, and its letters shifted by a fraction
    // of a pixel. Whether a given layout shows it depends on where the line's
    // fractions fall, so this tries several widths.
    let measured = 0;
    for (const width of [900, 960, 1020, 1080, 1140, 1200, 1260, 1320]) {
      await page.setViewportSize({ width, height: 900 });
      await page.mouse.move(2, 450);
      // The layout settles over a few frames after a resize.
      let geo = await selectionEndingMidLine(page);
      for (let settled = 0; settled < 3; ) {
        await page.waitForTimeout(100);
        const next = await selectionEndingMidLine(page);
        settled = JSON.stringify(next) === JSON.stringify(geo) ? settled + 1 : 0;
        geo = next;
      }
      if (!geo) continue;
      measured++;
      const before = await page.screenshot({ clip: geo.clip });
      await page.mouse.move(geo.start.x, geo.start.y);
      await page.mouse.down();
      await page.mouse.move(geo.end.x, geo.end.y, { steps: 8 });
      await page.mouse.up();
      await expectPendingSelection(page);
      await page.mouse.move(2, 450);
      expect(await page.screenshot({ clip: geo.clip }), `selected at ${width}px`).toEqual(before);
      await page.keyboard.press('Escape');
      await expectNoPendingSelection(page);
      expect(await page.screenshot({ clip: geo.clip }), `dropped at ${width}px`).toEqual(before);
    }
    expect(measured).toBeGreaterThan(3);
  });
});

test('text above a nested list is painted like any other, and leaves the page as it is (#551)', async ({
  page,
}) => {
  // WebKit painted no ::highlight() on text beside a block sibling until a fix
  // in October 2026 (WebKit bugs 290307 and 320445), so the viewer gives an
  // item's text a block of its own there. Playwright's WebKit has the bug.
  writeFileSync(
    FIXTURE,
    [
      '# Lists',
      'Intro line.',
      '- Parent item with **bold** and more words\n  - Child item',
      ...Array.from({ length: 6 }, (_, i) => `Between ${i}.`),
      'Then [the jump](#far-below).',
      ...Array.from({ length: 40 }, (_, i) => `Filler ${i}.`),
      '## Far below',
    ].join('\n\n'),
  );
  await page.goto(`/?file=${FIXTURE}`);
  await page.locator('.prose li').first().waitFor({ timeout: 10_000 });
  // What is behind the words, above their letters, and what is behind the line
  // where it has none: one plain colour each.
  const behind = async () => {
    const { x, y, right } = await textRect(page, 'Parent item with');
    const end = (await textRect(page, 'and more words')).right;
    const at = (left: number) =>
      page.screenshot({ clip: { x: Math.ceil(left), y: Math.ceil(y), width: 3, height: 1 } });
    return { words: await at(x + 1), last: await at(right - 6), line: await at(end + 8) };
  };
  await dragOver(page, 'Parent item with ');
  await expect.poll(() => pendingSelectionText(page)).toBe('Parent item with');
  await expect(page.locator('mark.selection-highlight')).toHaveCount(0);
  const painted = await behind();
  expect(painted.words).not.toEqual(painted.line);
  expect(painted.last).toEqual(painted.words);
  await page.getByRole('link', { name: 'the jump' }).click();
  await expect(page.getByRole('heading', { name: 'Far below' })).toBeInViewport();
  await expectNoPendingSelection(page);
  await page.locator('.prose li').first().scrollIntoViewIfNeeded();
  const dropped = await behind();
  expect(dropped.words).toEqual(dropped.line);
});
