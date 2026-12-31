import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { readFileSync, rmSync, writeFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { addReply, insertComment, parseComments } from '../src/lib/comment-parser';
import { addComment, commentsDrawer, getCard, openCommentsDrawer } from './helpers/comments';
import { RAW_EDIT_DOC_BASELINE } from './helpers/fixture-baselines';
import { differingRows } from './helpers/layout-parity';
import { clearPersistedPreferences, resetTestAppState } from './helpers/test-state';
import { switchView, openViewMenu } from './helpers/strip';
import { MOD_LABEL, withMod } from './helpers/shortcuts';
import { grantClipboard } from './helpers/clipboard';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURE = resolve(__dirname, 'fixtures/raw-edit.md');
const CRLF_FIXTURE = resolve(__dirname, 'fixtures/raw-edit-crlf.md');
const LONG_FIXTURE = resolve(__dirname, 'fixtures/raw-edit-long.md');
const WRAP_FIXTURE = resolve(__dirname, 'fixtures/raw-edit-wrap.md');
const VARIED_FIXTURE = resolve(__dirname, 'fixtures/raw-edit-varied.md');
const BASELINE = RAW_EDIT_DOC_BASELINE;
const CRLF_TEXT = BASELINE.replace(/\n/g, '\r\n');
const LONG_TEXT =
  Array.from({ length: 3000 }, (_, i) =>
    i % 250 === 0 ? `## Part ${i / 250 + 1}` : `Line ${i + 1} of the long document.`,
  ).join('\n') + '\n';
// 179 lines: headings, short lines and, every tenth block, a paragraph that
// wraps taller than the window, each ending in its own words.
const WRAP_FILLER = 'the quick garden path winds past the beds and the shed ';
const WRAP_TEXT =
  Array.from({ length: 90 }, (_, i) =>
    i % 10 === 0
      ? `## Stretch ${i / 10 + 1}`
      : i % 10 === 6
        ? `Paragraph ${i} ${WRAP_FILLER.repeat(45)}ends here ${i}.`
        : `Short line ${i} of the wrapped notes.`,
  ).join('\n\n') + '\n';
// 3,000 lines of mixed length, so the editor's estimates for lines it never
// drew are not exact.
const VARIED_TEXT =
  Array.from({ length: 3000 }, (_, i) =>
    i % 7 === 3
      ? `Line ${i + 1} ${'runs on with more words until it wraps '.repeat(7)}`
      : `Line ${i + 1} is short.`,
  ).join('\n') + '\n';
const MARKER_1 = BASELINE.match(/<!-- @comment\{"id":"raw-edit-c1".*? -->/)![0];

test.beforeEach(async ({ page }) => {
  writeFileSync(FIXTURE, BASELINE);
  writeFileSync(CRLF_FIXTURE, CRLF_TEXT);
  writeFileSync(LONG_FIXTURE, LONG_TEXT);
  writeFileSync(WRAP_FIXTURE, WRAP_TEXT);
  writeFileSync(VARIED_FIXTURE, VARIED_TEXT);
  await resetTestAppState(page, { enableEditMode: true });
});
test.afterAll(() => {
  writeFileSync(FIXTURE, BASELINE);
  rmSync(CRLF_FIXTURE, { force: true });
  rmSync(LONG_FIXTURE, { force: true });
  rmSync(WRAP_FIXTURE, { force: true });
  rmSync(VARIED_FIXTURE, { force: true });
  clearPersistedPreferences();
});

const toggle = (page: Page) => page.getByTestId('live-edit-toggle');
const sourceEditor = (page: Page) => page.getByTestId('raw-source-editor');
const sourceText = (page: Page) => sourceEditor(page).locator('.cm-content');
/** RawView's rows (the source editor's host is a .raw-view-table too). */
const rawRows = (page: Page) => page.locator('.raw-view-table:not(.raw-source-editor) .raw-line');
const scroller = (page: Page) => page.locator('.raw-view > .overflow-y-auto');

async function openRaw(page: Page, file = FIXTURE) {
  await page.goto(`/?file=${file}`);
  await page.locator('.prose').waitFor({ timeout: 10_000 });
  await switchView(page, 'raw');
  await expect(rawRows(page).first()).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
}

async function startEditing(page: Page) {
  await toggle(page).click();
  await expect(sourceText(page)).toBeVisible();
  await expect(toggle(page)).toHaveText('Done');
}

async function stopEditing(page: Page) {
  await toggle(page).click();
  await expect(sourceEditor(page)).toHaveCount(0);
  await expect(rawRows(page).first()).toBeVisible();
}

async function setScrollTop(page: Page, top: number | 'bottom') {
  await scroller(page).evaluate((el, v) => {
    el.style.scrollBehavior = 'auto';
    el.scrollTop = v === 'bottom' ? el.scrollHeight : v;
  }, top);
}

const scrollTopOf = (page: Page) => scroller(page).evaluate((el) => el.scrollTop);

/** A line in the source editor, by its text. Marker lines are left out:
 *  a folded marker's JSON is in the DOM (hidden), and its pill is wide, so a
 *  click there folds or unfolds it instead of placing the caret. */
const editorLine = (page: Page, text: string) =>
  sourceText(page).locator('.cm-line:not(:has(.raw-comment-marker))', { hasText: text }).first();

interface Box {
  top: number;
  left: number;
  width: number;
  height: number;
}
interface RowGeometry {
  numeral: Box;
  text: { top: number; left: number } | null;
  pills: Box[];
}

/**
 * Every source line inside the scroller's viewport, keyed by its line
 * number: the numeral's box, where the line's first character sits (a Range
 * over it, so line boxes compare as text, not as differently sized
 * containers) and each comment marker's box. Reading uses RawView's rows;
 * editing, the source editor's gutter numbers and the line at the same top.
 */
async function measureRows(page: Page): Promise<Record<string, RowGeometry>> {
  return page.evaluate(() => {
    const scrollEl = document.querySelector('.raw-view > .overflow-y-auto')!;
    const sr = scrollEl.getBoundingClientRect();
    const box = (r: DOMRect) => ({ top: r.top, left: r.left, width: r.width, height: r.height });
    const inView = (r: DOMRect) => r.height > 0 && r.bottom > sr.top && r.top < sr.bottom;
    const firstChar = (root: Element) => {
      const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let n = walk.nextNode(); n; n = walk.nextNode()) {
        if (!n.textContent) continue;
        if (n.parentElement && n.parentElement.getClientRects().length === 0) continue;
        const range = document.createRange();
        range.setStart(n, 0);
        range.setEnd(n, 1);
        const r = range.getBoundingClientRect();
        return { top: r.top, left: r.left };
      }
      return null;
    };
    const pills = (root: Element) =>
      [...root.querySelectorAll('.raw-comment-marker')].flatMap((el) =>
        [...el.getClientRects()].map((r) => box(r)),
      );
    const out: Record<string, { numeral: Box; text: unknown; pills: Box[] }> = {};
    const editor = document.querySelector('[data-testid="raw-source-editor"]');
    if (editor) {
      const lines = [...editor.querySelectorAll('.cm-content > .cm-line')];
      const tops = lines.map((l) => l.getBoundingClientRect().top);
      for (const num of editor.querySelectorAll<HTMLElement>(
        '.raw-source-gutter .cm-gutterElement .raw-line-number',
      )) {
        const cell = num.closest<HTMLElement>('.cm-gutterElement')!;
        if (getComputedStyle(cell).visibility === 'hidden') continue;
        const r = num.getBoundingClientRect();
        if (!inView(r)) continue;
        const at = tops.findIndex((t) => Math.abs(t - r.top) < 2);
        const line = lines[at];
        out[num.textContent ?? ''] = {
          numeral: box(r),
          text: line ? firstChar(line) : 'no line',
          pills: line ? pills(line) : [],
        };
      }
    } else {
      for (const row of document.querySelectorAll(
        '.raw-view-table:not(.raw-source-editor) .raw-line',
      )) {
        const num = row.querySelector('.raw-line-number')!;
        const r = num.getBoundingClientRect();
        if (!inView(r)) continue;
        const content = row.querySelector('.raw-line-content')!;
        out[num.textContent ?? ''] = {
          numeral: box(r),
          text: firstChar(content),
          pills: pills(content),
        };
      }
    }
    return out as Record<string, RowGeometry>;
  });
}

/** Rows that moved by more than half a pixel between two measurements. */
function rowDifferences(a: Record<string, RowGeometry>, b: Record<string, RowGeometry>) {
  const common = Object.keys(a).filter((k) => k in b);
  const off: string[] = [];
  const near = (x: number, y: number) => Math.abs(x - y) <= 0.5;
  const sameBox = (p: Box, q: Box) =>
    near(p.top, q.top) &&
    near(p.left, q.left) &&
    near(p.width, q.width) &&
    near(p.height, q.height);
  for (const k of common) {
    const [p, q] = [a[k], b[k]];
    if (!sameBox(p.numeral, q.numeral))
      off.push(`line ${k} numeral ${JSON.stringify(p.numeral)} vs ${JSON.stringify(q.numeral)}`);
    const pt = p.text;
    const qt = q.text;
    if (
      (pt === null) !== (qt === null) ||
      (pt && qt && !(near(pt.top, qt.top) && near(pt.left, qt.left)))
    )
      off.push(`line ${k} text ${JSON.stringify(pt)} vs ${JSON.stringify(qt)}`);
    if (p.pills.length !== q.pills.length || p.pills.some((x, i) => !sameBox(x, q.pills[i])))
      off.push(`line ${k} pills ${JSON.stringify(p.pills)} vs ${JSON.stringify(q.pills)}`);
  }
  return { common: common.length, off };
}

for (const folds of ['every marker folded', 'one marker unfolded'] as const) {
  test(`toggling edit in the raw view moves nothing (${folds})`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openRaw(page);
    if (folds === 'one marker unfolded') {
      await page
        .locator('.raw-view-table:not(.raw-source-editor) [data-comment-id="raw-edit-c1"]')
        .first()
        .click();
      await expect(
        page.locator('.raw-view-table:not(.raw-source-editor) [data-comment-id="raw-edit-c1"]'),
      ).not.toHaveClass(/raw-marker-folded/);
    }
    for (const at of [0, 400, 1200, 'bottom'] as const) {
      await setScrollTop(page, at);
      await page.mouse.move(2, 2);
      await page.waitForTimeout(300);
      const top = await scrollTopOf(page);
      const reading = await measureRows(page);
      await startEditing(page);
      await page.waitForTimeout(700);
      expect(await scrollTopOf(page), `scrollTop entering at ${at}`).toBe(top);
      const editing = await measureRows(page);
      const there = rowDifferences(reading, editing);
      expect(there.common, `rows compared at ${at}`).toBeGreaterThan(15);
      expect(there.off, `rows that moved entering at ${at}`).toEqual([]);
      if (folds === 'one marker unfolded' && at === 0) {
        await expect(
          sourceText(page).locator('[data-comment-id="raw-edit-c1"]').first(),
        ).not.toHaveClass(/raw-marker-folded/);
      }
      await stopEditing(page);
      await page.waitForTimeout(500);
      expect(await scrollTopOf(page), `scrollTop leaving at ${at}`).toBe(top);
      const back = rowDifferences(reading, await measureRows(page));
      expect(back.common, `rows compared after leaving at ${at}`).toBeGreaterThan(15);
      expect(back.off, `rows that moved leaving at ${at}`).toEqual([]);
    }
  });
}

test('the toggle is pixel-identical at a normal window height', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openRaw(page);
  // The text column, gutter included, inside the scroller's viewport.
  const clip = () =>
    page.evaluate(() => {
      const s = document.querySelector('.raw-view > .overflow-y-auto')!.getBoundingClientRect();
      const c = document.querySelector('.raw-view .max-w-3xl')!.getBoundingClientRect();
      const top = Math.max(Math.round(s.top), Math.round(c.top));
      return {
        x: Math.round(c.left) - 2,
        y: top,
        width: Math.round(c.width) + 4,
        height: Math.min(Math.round(s.bottom), Math.round(c.bottom)) - top,
      };
    });
  const shot = async () => page.screenshot({ clip: await clip(), scale: 'device' });
  const caretRows = () =>
    page.evaluate(() => {
      const n = getSelection()?.anchorNode;
      const line = (n instanceof Element ? n : n?.parentElement)?.closest('.cm-line');
      if (!line) return null;
      const s = document.querySelector('.raw-view > .overflow-y-auto')!.getBoundingClientRect();
      const c = document.querySelector('.raw-view .max-w-3xl')!.getBoundingClientRect();
      const top = Math.max(Math.round(s.top), Math.round(c.top));
      const r = line.getBoundingClientRect();
      return [r.top - top, r.bottom - top] as [number, number];
    });
  for (const at of [0, 400, 1200, 'bottom'] as const) {
    await setScrollTop(page, at);
    await page.mouse.move(2, 2);
    await page.waitForTimeout(300);
    const box = await clip();
    const reading = await shot();
    await startEditing(page);
    // Off the control, or its tooltip reaches into the column.
    await page.mouse.move(2, 2);
    await page.waitForTimeout(700);
    expect(await clip(), `column box at ${at}`).toEqual(box);
    const editing = await shot();
    const caret = await caretRows();
    const moved = (await differingRows(page, reading, editing, box.width)).filter(
      ({ top, bottom }) => !(caret && bottom >= caret[0] - 2 && top <= caret[1] + 2),
    );
    expect(moved, `rows that differ at ${at} (caret line ${JSON.stringify(caret)})`).toEqual([]);
    await stopEditing(page);
    await page.mouse.move(2, 2);
    await page.waitForTimeout(500);
    const back = await shot();
    expect(
      await differingRows(page, reading, back, box.width),
      `rows that differ after Done at ${at}`,
    ).toEqual([]);
  }
});

test('typing saves, undo works, Done shows the text in RawView', async ({ page }) => {
  await openRaw(page);
  await startEditing(page);
  await editorLine(page, 'Bed two holds beans').click();
  await page.keyboard.press('End');
  await page.keyboard.type(' and peas');
  await expect
    .poll(() => readFileSync(FIXTURE, 'utf-8'))
    .toBe(BASELINE.replace('beans that climb the fence', 'beans that climb the fence and peas'));
  await page.keyboard.press(withMod('z'));
  await expect(sourceText(page)).not.toContainText('and peas');
  await expect.poll(() => readFileSync(FIXTURE, 'utf-8')).toBe(BASELINE);
  await page.keyboard.type(' and squash');
  await expect.poll(() => readFileSync(FIXTURE, 'utf-8')).toContain('fence and squash');
  await stopEditing(page);
  await expect(rawRows(page).filter({ hasText: 'fence and squash' })).toHaveCount(1);
});

test('markers survive typing against them', async ({ page }) => {
  await openRaw(page);
  await startEditing(page);
  // The marker sits on its own line above the anchored text: Backspace at
  // that line's end is right after the pill.
  await editorLine(page, 'Water them early').click();
  await page.keyboard.press('Home');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('Backspace');
  // Delete at the marker line's start is right before it.
  await page.keyboard.press('Home');
  await page.keyboard.press('Delete');
  // Refused, so nothing changes, in the editor or on disk, for longer than
  // the save debounce.
  const markerLine = sourceText(page).locator('.cm-line:has([data-comment-id="raw-edit-c1"])');
  for (let elapsed = 0; elapsed <= 1_200; elapsed += 100) {
    expect(readFileSync(FIXTURE, 'utf-8'), `file at ${elapsed}ms`).toBe(BASELINE);
    expect(await markerLine.count(), `marker lines at ${elapsed}ms`).toBe(1);
    expect(await editorLine(page, 'The north beds').textContent()).toBe(
      'The north beds get the most light in the afternoon.',
    );
    expect(await editorLine(page, 'Water them early').textContent()).toBe(
      'Water them early in the morning so the leaves dry before the sun is high.',
    );
    await page.waitForTimeout(100);
  }
  await expect(sourceText(page).locator('[data-comment-id="raw-edit-c1"]')).toHaveCount(1);

  // A selection over the pill, replaced by typing: the marker stays.
  await editorLine(page, 'The north beds').click();
  await page.keyboard.press('End');
  await page.keyboard.press('Shift+ArrowDown');
  await page.keyboard.press('Shift+ArrowDown');
  await page.keyboard.type('x');
  await expect.poll(() => readFileSync(FIXTURE, 'utf-8')).not.toBe(BASELINE);
  await page.waitForTimeout(600);
  expect(readFileSync(FIXTURE, 'utf-8')).toContain(MARKER_1);
});

test('find and heading jump work while editing', async ({ page }) => {
  await openRaw(page);
  const searchBar = page.locator('[data-testid="search-bar"]');
  const matchCount = searchBar.locator('[data-testid="search-match-count"]');
  await page.keyboard.press(withMod('f'));
  await searchBar.getByPlaceholder('Find...').fill('wrap');
  await expect(matchCount).toHaveText(/of \d+/);
  const readingCount = await matchCount.textContent();
  await page.keyboard.press('Escape');
  await expect(searchBar).not.toBeVisible();

  await startEditing(page);
  await sourceText(page).click();
  await page.keyboard.press(withMod('f'));
  await searchBar.getByPlaceholder('Find...').fill('wrap');
  await expect(matchCount).toHaveText(readingCount!);
  await page.keyboard.press('Escape');

  // The outline's heading scrolls that heading's line to the top.
  const outline = page.locator('button[title="Document outline"]');
  if (!(await outline.isVisible())) {
    await page.locator(`button[title="Toggle file explorer sidebar (${MOD_LABEL}+B)"]`).click();
  }
  await outline.click();
  await page.locator('[data-toc-panel] button[title="Seasons"]').click();
  await expect
    .poll(async () => {
      const line = await editorLine(page, '## Seasons').boundingBox();
      const box = await scroller(page).boundingBox();
      return line && box ? Math.round(Math.abs(line.y - box.y)) : -1;
    })
    .toBeLessThanOrEqual(1);
});

test('find lands in the middle of the page on lines a resize left unmeasured', async ({ page }) => {
  await page.setViewportSize({ width: 1500, height: 800 });
  await openRaw(page, VARIED_FIXTURE);
  await startEditing(page);
  await page.setViewportSize({ width: 760, height: 800 });
  await sourceText(page).click();
  await page.keyboard.press(withMod('f'));
  const field = page.locator('[data-testid="search-bar"]').getByPlaceholder('Find...');
  const match = sourceText(page).locator('[data-search-active]');
  // Down, then back up.
  for (const query of ['Line 2501 is', 'Line 402 is']) {
    await field.fill(query);
    await expect(match).toHaveText(query);
    // At rest: the same place twice, some frames apart.
    let last = NaN;
    await expect
      .poll(async () => {
        const before = last;
        last = await scrollTopOf(page);
        return last === before;
      })
      .toBe(true);
    const box = (await match.boundingBox())!;
    const view = (await scroller(page).boundingBox())!;
    const off = box.y + box.height / 2 - (view.y + view.height / 2);
    expect(Math.abs(off)).toBeLessThanOrEqual(3);
  }
});

test('drawer card scrolls to the pill and flashes it', async ({ page }) => {
  await openRaw(page);
  await startEditing(page);
  await openCommentsDrawer(page);
  await commentsDrawer(page)
    .locator('.group.rounded-lg', { hasText: 'Two hours feels long' })
    .click();
  const pill = sourceText(page).locator('[data-comment-id="raw-edit-c2"]').first();
  await expect(pill).toHaveClass(/raw-comment-marker-flash/);
  await expect(pill).toBeInViewport();
});

async function seedReference(page: Page, context: BrowserContext, browserName: string) {
  await grantClipboard(context, browserName);
  await addComment(page, 'seed swap', 'placeholder');
  await expect(page.getByTestId('handoff-button')).toBeVisible({ timeout: 10_000 });
  await page.getByTestId('handoff-button').click();
  await expect(page.getByText(/^Copied /)).toBeVisible({ timeout: 5_000 });
  // An agent's edit after the handoff: one line, well down the file.
  const now = readFileSync(FIXTURE, 'utf-8');
  writeFileSync(
    FIXTURE,
    now.replace('Plain line 30 for', 'Plain line 30 changed by the agent for'),
  );
  await expect(page.locator('[data-diff-count]')).toBeVisible({ timeout: 10_000 });
}

test('diff toggle is unavailable while raw editing and the overlay returns on Done', async ({
  page,
  context,
  browserName,
}) => {
  await page.goto(`/?file=${FIXTURE}`);
  await page.locator('.prose').waitFor({ timeout: 10_000 });
  await seedReference(page, context, browserName);
  await switchView(page, 'raw');
  // Raw view opens its diff on entry when there are changes.
  await expect(page.locator('.raw-line-diff-added').first()).toBeVisible();
  await startEditing(page);
  await expect(page.locator('.raw-line-diff-added')).toHaveCount(0);
  const reason = "Diff isn't shown while editing in Raw view";
  const barToggle = page.locator('[data-diff-bar-toggle]');
  await expect(barToggle).toBeDisabled();
  await expect(barToggle).toHaveAttribute('title', reason);
  await expect(page.locator('[data-diff-count]')).toBeVisible();
  await expect(page.locator('[data-diff-bar] button[title="Previous change"]')).toHaveCount(0);
  await expect(page.locator('[data-diff-bar] button[title="Next change"]')).toHaveCount(0);
  const menu = await openViewMenu(page);
  await expect(menu.getByRole('menuitemcheckbox')).toBeDisabled();
  await expect(menu.getByRole('menuitemcheckbox')).toHaveAttribute('title', reason);
  // Nothing is drawn, so the item reads as off.
  await expect(menu.getByRole('menuitemcheckbox')).toHaveAttribute('aria-checked', 'false');
  await expect(menu.getByRole('menuitemcheckbox')).toContainText('Show diff');
  await page.keyboard.press('Escape');
  await stopEditing(page);
  await expect(page.locator('.raw-line-diff-added').first()).toBeVisible();
  await expect(barToggle).toBeEnabled();
});

test('diff on: Edit places the top source line, Done lands on the first change', async ({
  page,
  context,
  browserName,
}) => {
  // A raw place saved before the diff: leaving the raw view for the
  // rendered one keeps 600 for this file. The diff then opens on raw entry,
  // and its view keeps no place.
  await openRaw(page);
  await setScrollTop(page, 600);
  await page.waitForTimeout(200);
  await switchView(page, 'rendered');
  await page.locator('.prose').waitFor({ timeout: 10_000 });
  await seedReference(page, context, browserName);
  await switchView(page, 'raw');
  await expect(page.locator('.raw-line-diff-added').first()).toBeVisible();
  await page.waitForTimeout(800);
  await setScrollTop(page, 1500);
  await page.waitForTimeout(300);
  // The first source line whose bottom is below the scroller's top.
  const readingTop = await page.evaluate(() => {
    const s = document.querySelector('.raw-view > .overflow-y-auto')!.getBoundingClientRect();
    for (const row of document.querySelectorAll<HTMLElement>('.raw-line[data-source-line]')) {
      const r = row.getBoundingClientRect();
      if (r.bottom > s.top)
        return { line: Number(row.dataset.sourceLine) + 1, offset: r.top - s.top };
    }
    return null;
  });
  expect(readingTop).not.toBeNull();
  // Edit makes the raw view's place count again (the diff's view keeps
  // none), which must not put the saved 600 back over the editor's place.
  // In the dev build React mounts the editor twice and its second mount
  // places the line again, which would hide such a restore from the end
  // position, so the restore's own instant scroll is watched for too.
  await scroller(page).evaluate((el) => {
    const w = window as unknown as { __instantScrolls: number[] };
    w.__instantScrolls = [];
    const original = el.scrollTo.bind(el) as (...args: unknown[]) => void;
    el.scrollTo = ((...args: unknown[]) => {
      const opts = args[0] as ScrollToOptions | undefined;
      if (opts && typeof opts === 'object' && opts.behavior === 'instant')
        w.__instantScrolls.push(opts.top ?? Number.NaN);
      original(...args);
    }) as typeof el.scrollTo;
  });
  await startEditing(page);
  await page.waitForTimeout(700);
  expect(
    await page.evaluate(
      () => (window as unknown as { __instantScrolls: number[] }).__instantScrolls,
    ),
    'instant scrolls made while entering edit mode',
  ).toEqual([]);
  const editingTop = await page.evaluate(() => {
    const s = document.querySelector('.raw-view > .overflow-y-auto')!.getBoundingClientRect();
    for (const num of document.querySelectorAll<HTMLElement>(
      '.raw-source-gutter .cm-gutterElement .raw-line-number',
    )) {
      const cell = num.closest<HTMLElement>('.cm-gutterElement')!;
      if (getComputedStyle(cell).visibility === 'hidden') continue;
      const r = cell.getBoundingClientRect();
      if (r.bottom > s.top) return { line: Number(num.textContent), offset: r.top - s.top };
    }
    return null;
  });
  expect(editingTop!.line).toBe(readingTop!.line);
  expect(Math.abs(editingTop!.offset - readingTop!.offset)).toBeLessThanOrEqual(1);

  await stopEditing(page);
  // RawView's first-change scroll: the first changed row 40px below the top.
  await expect
    .poll(async () => {
      const row = await page.locator('.raw-line[data-chunk-index="0"]').first().boundingBox();
      const box = await scroller(page).boundingBox();
      return row && box ? Math.round(row.y - box.y) : null;
    })
    .toBe(40);
});

test('keeps CRLF line endings', async ({ page }) => {
  await openRaw(page, CRLF_FIXTURE);
  await startEditing(page);
  await editorLine(page, 'Bed two holds beans').click();
  await page.keyboard.press('End');
  await page.keyboard.type(' and peas');
  await expect
    .poll(() => readFileSync(CRLF_FIXTURE, 'utf-8'))
    .toBe(CRLF_TEXT.replace('climb the fence', 'climb the fence and peas'));
});

test('long document keeps its place', async ({ page }) => {
  await openRaw(page, LONG_FIXTURE);
  await scroller(page).evaluate((el) => {
    el.style.scrollBehavior = 'auto';
    const row = el.querySelector<HTMLElement>('.raw-line[data-source-line="2499"]')!;
    el.scrollTop += row.getBoundingClientRect().top - el.getBoundingClientRect().top;
  });
  await page.waitForTimeout(300);
  const firstVisible = (selector: string) =>
    page.evaluate((sel) => {
      const s = document.querySelector('.raw-view > .overflow-y-auto')!.getBoundingClientRect();
      for (const num of document.querySelectorAll<HTMLElement>(sel)) {
        const cell = num.closest<HTMLElement>('.cm-gutterElement');
        if (cell && getComputedStyle(cell).visibility === 'hidden') continue;
        const r = num.getBoundingClientRect();
        if (r.height > 0 && r.bottom > s.top + 1) return num.textContent;
      }
      return null;
    }, selector);
  const reading = await firstVisible('.raw-view-table:not(.raw-source-editor) .raw-line-number');
  expect(reading).toBe('2500');
  const top = await scrollTopOf(page);
  await startEditing(page);
  await page.waitForTimeout(700);
  expect(await firstVisible('.raw-source-gutter .raw-line-number')).toBe(reading);
  expect(await scrollTopOf(page)).toBe(top);
});

test('agent write while raw editing shows in the editor, or is held against unsaved typing', async ({
  page,
}) => {
  await openRaw(page);
  await startEditing(page);
  // No typing: the write lands in the editor.
  writeFileSync(FIXTURE, BASELINE.replace('Bed three is left fallow', 'Bed three grows squash'));
  await expect(editorLine(page, 'Bed three grows squash')).toBeVisible();

  // Typing whose save is held out: the write is a conflict.
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const state = { held: false };
  await page.route('**/api/file', async (route) => {
    if (route.request().method() === 'PUT' && !state.held) {
      state.held = true;
      await held;
    }
    await route.continue();
  });
  await editorLine(page, 'Bed one holds').click();
  await page.keyboard.press('End');
  await page.keyboard.type('Q');
  await expect.poll(() => state.held).toBe(true);
  const agent = BASELINE.replace('Bed one holds tomatoes', 'Bed one holds peppers');
  writeFileSync(FIXTURE, agent);
  release();
  await expect(page.getByTestId('edit-conflict')).toBeVisible();
  await expect(page.getByTestId('edit-conflict')).toContainText(
    'Changed on disk while you were editing',
  );
  await page.waitForTimeout(600);
  expect(readFileSync(FIXTURE, 'utf-8')).toBe(agent);
  await expect(sourceText(page)).toContainText('basilQ');
});

test('Cmd+Shift+E from inside the source text leaves edit mode', async ({ page }) => {
  await openRaw(page);
  await startEditing(page);
  await editorLine(page, 'Bed one holds').click();
  await page.keyboard.press(withMod('Shift+E'));
  await expect(sourceEditor(page)).toHaveCount(0);
  await expect(rawRows(page).first()).toBeVisible();
  expect(readFileSync(FIXTURE, 'utf-8')).toBe(BASELINE);
});

test("Cmd+Shift+E and the palette's Edit document work in the raw view", async ({ page }) => {
  await openRaw(page);
  await expect(toggle(page)).toBeEnabled();
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press(withMod('Shift+E'));
  await expect(sourceText(page)).toBeVisible();
  await expect(toggle(page)).toHaveText('Done');
  await page.keyboard.press(withMod('Shift+E'));
  await expect(sourceEditor(page)).toHaveCount(0);

  await page.keyboard.press(withMod('k'));
  await page.getByPlaceholder('Type a command...').fill('Edit document');
  await page.keyboard.press('Enter');
  await expect(sourceText(page)).toBeVisible();
  await page.keyboard.press(withMod('k'));
  await page.getByPlaceholder('Type a command...').fill('Done editing');
  await page.keyboard.press('Enter');
  await expect(sourceEditor(page)).toHaveCount(0);
  await expect(rawRows(page).first()).toBeVisible();
});

const richText = (page: Page) => page.locator('.mdr-live-editor .cm-content');
const richLine = (page: Page, text: string) =>
  richText(page).locator('.cm-line', { hasText: text }).first();
const fileText = () => readFileSync(FIXTURE, 'utf-8');

async function openRenderedEditing(page: Page) {
  await page.goto(`/?file=${FIXTURE}`);
  await page.locator('.prose').waitFor({ timeout: 10_000 });
  await page.evaluate(() => document.fonts.ready);
  await toggle(page).click();
  await expect(richText(page)).toBeVisible();
  await expect(toggle(page)).toHaveText('Done');
}

/** The text of the editor line holding the DOM caret. */
const caretLineText = (page: Page) =>
  page.evaluate(() => {
    const node = window.getSelection()?.focusNode;
    const el = node instanceof Element ? node : node?.parentElement;
    return el?.closest('.cm-line')?.textContent ?? null;
  });

/**
 * Switches the view through the View menu with synthetic clicks, which
 * focus nothing: the editor still holds the keyboard (and whatever it has
 * open) when the switch runs, as it does for a keyboard-driven switch.
 */
async function switchViewKeepingFocus(page: Page, view: 'raw' | 'rendered') {
  await page
    .locator('[data-doc-strip]')
    .getByRole('button', { name: 'View options' })
    .dispatchEvent('click');
  const menu = page.getByRole('menu', { name: 'View options' });
  await expect(menu).toBeVisible();
  await menu
    .getByRole('menuitemradio', { name: view === 'raw' ? /raw markdown/i : /rendered view/i })
    .dispatchEvent('click');
}

test('switching views while editing keeps the caret and undo', async ({ page }) => {
  await openRenderedEditing(page);
  await richLine(page, 'Bed two holds beans').click();
  await page.keyboard.press('End');
  await page.keyboard.type('Q');
  await expect.poll(fileText).toBe(BASELINE.replace('climb the fence', 'climb the fenceQ'));

  await switchView(page, 'raw');
  await expect(sourceText(page)).toBeFocused();
  await expect(toggle(page)).toHaveText('Done');
  await page.keyboard.type('R');
  await expect.poll(fileText).toBe(BASELINE.replace('climb the fence', 'climb the fenceQR'));
  // The caret's line is on screen.
  const line = await editorLine(page, 'fenceQR').boundingBox();
  const view = await scroller(page).boundingBox();
  expect(line && view).toBeTruthy();
  expect(line!.y).toBeGreaterThanOrEqual(view!.y);
  expect(line!.y + line!.height).toBeLessThanOrEqual(view!.y + view!.height);

  // R was typed here, Q in the rendered editor: undo walks back both.
  await page.keyboard.press(withMod('z'));
  await expect(sourceText(page)).not.toContainText('fenceQR');
  await page.keyboard.press(withMod('z'));
  await expect(sourceText(page)).not.toContainText('fenceQ');
  await expect.poll(fileText).toBe(BASELINE);

  await switchView(page, 'rendered');
  await expect(richText(page)).toBeFocused();
  await expect(toggle(page)).toHaveText('Done');
  expect(await caretLineText(page)).toContain('Bed two holds beans');
  await page.keyboard.type('Z');
  await expect.poll(fileText).toBe(BASELINE.replace('climb the fence', 'climb the fenceZ'));
});

test('a view switch while editing leaves no table row or open line behind', async ({ page }) => {
  await openRenderedEditing(page);
  // Enter at a heading's end opens an empty line below it.
  await richLine(page, 'Watering').click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await expect.poll(fileText).not.toBe(BASELINE);
  await expect(richText(page)).toBeFocused();

  await switchViewKeepingFocus(page, 'raw');
  await expect(sourceText(page)).toBeVisible();
  await expect.poll(fileText).toBe(BASELINE);
  const around = await sourceText(page).evaluate((el) => {
    const lines = [...el.querySelectorAll('.cm-line')].map((l) => l.textContent);
    const at = lines.indexOf('## Watering');
    return lines.slice(at, at + 3);
  });
  expect(around).toEqual([
    '## Watering',
    '',
    '> Water deeply and less often, so roots grow down rather than wrap around the surface.',
  ]);

  // A row Tab added to a table and never typed in.
  await switchView(page, 'rendered');
  await expect(richText(page)).toBeFocused();
  const table = page.locator('[data-live-editor] .cm-md-block-table').first();
  await table.locator('td', { hasText: 'None' }).click();
  await expect(table.locator('[data-cell-editing]')).toBeFocused();
  await page.keyboard.press('Tab');
  const lineCount = BASELINE.split('\n').length;
  await expect.poll(() => fileText().split('\n').length).toBe(lineCount + 1);

  await switchViewKeepingFocus(page, 'raw');
  await expect(sourceText(page)).toBeVisible();
  await expect.poll(() => fileText().split('\n').length).toBe(lineCount);
  expect(fileText()).not.toMatch(/^\|[\s|]*\|$/m);
  const rows = await sourceText(page).evaluate(
    (el) =>
      [...el.querySelectorAll('.cm-line')].filter((l) => l.textContent?.startsWith('|')).length,
  );
  expect(rows).toBe(5);
});

/** The first line number whose row is in view in the raw scroller, and
 *  how far its top sits below the scroller's top: RawView's rows, or the
 *  source editor's gutter while editing. */
const topLine = (page: Page) =>
  page.evaluate(() => {
    const s = document.querySelector('.raw-view > .overflow-y-auto')!.getBoundingClientRect();
    const editing = document.querySelector('[data-testid="raw-source-editor"]');
    const sel = editing
      ? '.raw-source-gutter .raw-line-number'
      : '.raw-view-table:not(.raw-source-editor) .raw-line-number';
    for (const num of document.querySelectorAll<HTMLElement>(sel)) {
      const cell = num.closest<HTMLElement>('.cm-gutterElement');
      if (cell && getComputedStyle(cell).visibility === 'hidden') continue;
      const r = num.getBoundingClientRect();
      if (r.height > 0 && r.bottom > s.top + 1)
        return { line: num.textContent, offset: r.top - s.top };
    }
    return null;
  });

test('Done in the raw view opens on the line the editor showed, past its measuring walk', async ({
  page,
}) => {
  await openRaw(page, VARIED_FIXTURE);
  await startEditing(page);
  // A jump (a scrollbar drag): the lines above were never drawn, so the
  // editor's scroll offset rests on estimated heights.
  await setScrollTop(page, 60_000);
  await page.waitForTimeout(300);
  const editing = await topLine(page);
  expect(editing).not.toBeNull();
  await stopEditing(page);
  const reading = await topLine(page);
  expect(reading?.line).toBe(editing!.line);
  expect(Math.abs(reading!.offset - editing!.offset)).toBeLessThanOrEqual(1);
});

test('the outline keeps its headings when Done comes right after typing', async ({ page }) => {
  await openRaw(page);
  const outline = page.locator('button[title="Document outline"]');
  if (!(await outline.isVisible())) {
    await page.locator(`button[title="Toggle file explorer sidebar (${MOD_LABEL}+B)"]`).click();
  }
  await outline.click();
  const seasons = page.locator('[data-toc-panel] button[title="Seasons"]');
  await expect(seasons).toBeVisible();
  await startEditing(page);
  await editorLine(page, 'Bed one holds').click();
  // Done inside the save's debounce: the save goes out with the switch.
  await page.keyboard.type('Q');
  await page.keyboard.press(withMod('Shift+E'));
  await expect(sourceEditor(page)).toHaveCount(0);
  await expect.poll(() => readFileSync(FIXTURE, 'utf-8')).not.toBe(BASELINE);
  await expect(seasons).toBeVisible();
  await page.waitForTimeout(500);
  await expect(seasons).toBeVisible();
  await expect(page.locator('[data-toc-panel] button[title="Watering"]')).toBeVisible();
});

/** The scroller around the editor in either view. */
const docScroller = (page: Page) =>
  page
    .locator('[data-live-editor]')
    .locator('xpath=ancestor::div[contains(@class, "overflow-y-auto")][1]');

/**
 * Scrolls the document until the editor line holding `text` is drawn, then
 * puts that line's bottom at 55% of the viewport, so a paragraph taller
 * than the window starts above it.
 */
async function bringLineUp(page: Page, text: string) {
  await page.evaluate(async (t) => {
    const editor = document.querySelector('[data-live-editor]')!;
    let s = editor.parentElement!;
    while (getComputedStyle(s).overflowY !== 'auto') s = s.parentElement!;
    const jump = (top: number) => s.scrollTo({ top, behavior: 'instant' });
    const frame = () => new Promise((r) => requestAnimationFrame(() => r(null)));
    const find = () =>
      [...s.querySelectorAll<HTMLElement>('.cm-content > .cm-line')].find((l) =>
        l.textContent?.includes(t),
      );
    for (let y = 0; !find() && y <= s.scrollHeight; y += 300) {
      jump(y);
      await frame();
      await frame();
    }
    const line = find()!;
    const r = line.getBoundingClientRect();
    const sr = s.getBoundingClientRect();
    jump(s.scrollTop + r.bottom - (sr.top + sr.height * 0.55));
    await frame();
    await frame();
  }, text);
}

/** Puts the caret at the end of the long paragraph ending in `text`, on its
 *  last row, and checks the paragraph starts above the viewport. */
async function caretAtParagraphEnd(page: Page, text: string) {
  await bringLineUp(page, text);
  const line = page.locator('[data-live-editor] .cm-line', { hasText: text }).first();
  const box = (await line.boundingBox())!;
  const view = (await docScroller(page).boundingBox())!;
  expect(box.y).toBeLessThan(view.y);
  await page.mouse.click(box.x + 40, box.y + box.height - 6);
  await page.keyboard.press('End');
  expect(await caretLineText(page)).toContain(text);
}

/** The caret's row is inside the scroller's viewport and the page is not
 *  at its top; read before any keystroke, so nothing has scrolled it in. */
async function expectCaretInView(page: Page) {
  await expect
    .poll(async () => {
      const caret = await page.locator('[data-live-editor] .cm-cursor-primary').boundingBox();
      const view = await docScroller(page).boundingBox();
      if (!caret || !view) return 'no caret';
      return caret.y >= view.y && caret.y + caret.height <= view.y + view.height
        ? 'in view'
        : `caret at ${caret.y}, viewport ${view.y} to ${view.y + view.height}`;
    })
    .toBe('in view');
  expect(await docScroller(page).evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
}

test('a view switch while editing keeps a deep caret in view, both ways', async ({ page }) => {
  await page.goto(`/?file=${WRAP_FIXTURE}`);
  await page.locator('.prose').waitFor({ timeout: 10_000 });
  await page.evaluate(() => document.fonts.ready);
  await toggle(page).click();
  await expect(richText(page)).toBeVisible();

  // Rendered to raw: the caret at the end of the paragraph on line 133.
  await caretAtParagraphEnd(page, 'ends here 66.');
  await switchView(page, 'raw');
  await expect(sourceText(page)).toBeFocused();
  await expectCaretInView(page);
  expect(await caretLineText(page)).toContain('ends here 66.');

  // Raw to rendered: the caret at the end of the paragraph on line 153.
  await caretAtParagraphEnd(page, 'ends here 76.');
  await switchView(page, 'rendered');
  await expect(richText(page)).toBeFocused();
  await expectCaretInView(page);
  expect(await caretLineText(page)).toContain('ends here 76.');
  expect(readFileSync(WRAP_FIXTURE, 'utf-8')).toBe(WRAP_TEXT);
});

test("undo after an agent's reply keeps the reply and the comment's marker whole (#394)", async ({
  page,
}) => {
  const words = parseComments(BASELINE).comments[0].anchor;
  await openRaw(page);
  await startEditing(page);
  const saved = () => {
    const { cleanMarkdown, comments } = parseComments(readFileSync(FIXTURE, 'utf-8'));
    const c = comments.find((x) => x.id === 'raw-edit-c1');
    return [cleanMarkdown, c?.anchor, c?.replies?.map((r) => r.text)];
  };
  // Typing in the commented words rewrites the marker as well.
  await editorLine(page, words).click();
  await page.keyboard.press('Home');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.type('XX');
  const typed = `${words.slice(0, 2)}XX${words.slice(2)}`;
  await expect.poll(() => saved()[1]).toBe(typed);
  writeFileSync(
    FIXTURE,
    addReply(readFileSync(FIXTURE, 'utf-8'), 'raw-edit-c1', 'Noted, thanks.', 'Claude'),
  );
  await expect(page.getByText(/1 reply added/)).toBeVisible();
  const before = parseComments(BASELINE);
  const had = (before.comments[0].replies ?? []).map((r) => r.text);
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(saved).toEqual([before.cleanMarkdown, words, [...had, 'Noted, thanks.']]);
  await page.keyboard.press('ControlOrMeta+Shift+Z');
  await expect
    .poll(saved)
    .toEqual([before.cleanMarkdown.replace(words, typed), typed, [...had, 'Noted, thanks.']]);
  // The rendered editor takes the history over, and the same goes for its undo.
  await switchView(page, 'rendered');
  await expect(richText(page)).toBeFocused();
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(saved).toEqual([before.cleanMarkdown, words, [...had, 'Noted, thanks.']]);
});

test('a code fence typed around commented lines keeps their comments, above the block (#395)', async ({
  page,
}) => {
  const comment = (raw: string, words: string, text: string, id: string) =>
    insertComment(raw, words, text, 'Dennis', undefined, undefined, undefined, id);
  const noted = comment(
    comment(BASELINE, 'most light', 'By how much?', 'light'),
    'second quoted line',
    'Quoted from where?',
    'quoted',
  );
  writeFileSync(FIXTURE, noted);
  /** The file, with each comment's marker as its id. */
  const saved = () => fileText().replace(/<!-- @comment\{.*?"id":"([^"]*)".*?\} -->/g, '[$1]');
  const before = saved();
  expect(before).toContain('get the [light]most light in the afternoon.\n[raw-edit-c1]\nWater');

  await openRaw(page);
  await startEditing(page);
  await editorLine(page, 'an indented item under bed three').click();
  await page.keyboard.press('End');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Home');
  await page.keyboard.type('```');
  await page.keyboard.press('Enter');
  // Until it is closed the block runs on to the next fence, and takes in the quote too.
  await expect
    .poll(saved)
    .toContain('\n[light]\n[raw-edit-c1]\n[quoted]\n```\nThe north beds get the most light');
  // A comment has its pill; its JSON would lie open in the code otherwise.
  const pill = (id: string) =>
    sourceText(page).locator(`[data-comment-id="${id}"] .raw-marker-pill`);
  for (const id of ['light', 'raw-edit-c1', 'quoted']) await expect(pill(id)).toBeVisible();

  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('```');
  const fenced = before
    .replace(
      'The north beds get the [light]most light in the afternoon.\n[raw-edit-c1]\nWater',
      '[light]\n[raw-edit-c1]\n```\nThe north beds get the most light in the afternoon.\nWater',
    )
    .replace('before the sun is high.\n', 'before the sun is high.\n```\n');
  await expect.poll(saved).toBe(fenced);
  await expect(pill('light')).toBeVisible();

  // The markers go with the fences, both ways.
  for (let i = 0; i < 12; i++) await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(fileText).toBe(noted);
  // A capital Z, as a keyboard sends it: with a small one Linux undoes first.
  for (let i = 0; i < 12; i++) await page.keyboard.press('ControlOrMeta+Shift+Z');
  await expect.poll(saved).toBe(fenced);

  // Read as comments on the words in the block.
  await stopEditing(page);
  await switchView(page, 'rendered');
  await expect(page.locator('pre mark.comment-highlight', { hasText: 'most light' })).toBeVisible();
  await expect(getCard(page, 'By how much?')).toBeVisible();
  await expect(page.getByText('Re-anchored')).toHaveCount(0);
});
