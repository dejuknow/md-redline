import { expect, test, type Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'fs';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { clearPersistedPreferences, resetTestAppState } from './helpers/test-state';

/** Find, in a diagram's labels: SVG text, which holds no <mark>, so a match is
 *  drawn there as a box behind words that stay where they were. */

const DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', '.playwright-home', 'diagrams');
const DOC = resolve(DIR, 'doc.md');
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

const comment = JSON.stringify({
  id: 'c1',
  anchor: 'Pick apples',
  text: 'When?',
  author: 'Sam',
  timestamp: '2026-01-01T00:00:00.000Z',
});
/** Wider than a row of a label. */
const LONG = 'Order a new ladder from the village shop before the spring';
const lines = (n: number) => Array.from({ length: n }, (_, i) => `Line ${i + 1}.`).join('\n\n');
const SOURCE = [
  '# Orchard',
  'The apple rows are first.',
  `<!-- @comment${comment} -->\n` +
    '```mermaid\nflowchart TD\n  soil[Prepare the ground] --> B[Plant apple trees]\n' +
    `  soil --> C[Plant pear trees]\n  B --> D[Pick apples in autumn]\n  C --> E[${LONG}]\n` +
    '  E --> F[Examine Every greenhouse]\n  F --> G[Eleven Elder trees here]\n  classDef hot fill:#fee,color:#a00\n  class B hot\n```',
  lines(30),
  '```mermaid\njourney\n  title A picking day\n  section Morning\n    Sharpen the shears: 5: Sam\n```',
  '```mermaid\nsequenceDiagram\n  Picker->>Barn: Twenty crates\n```',
  lines(30),
].join('\n\n');

test.beforeEach(async ({ page }) => {
  mkdirSync(DIR, { recursive: true });
  writeFileSync(DOC, `${SOURCE}\n`);
  await resetTestAppState(page, { enableEditMode: true });
  await page.setViewportSize({ width: 1300, height: 900 });
  await page.goto(`/?file=${DOC}`);
  await expect(page.locator('.mermaid-block .mermaid-svg svg')).toHaveCount(3);
});
test.afterAll(() => clearPersistedPreferences());

async function toEdit(page: Page) {
  await page.getByTestId('live-edit-toggle').click();
  await expect(page.locator('[data-live-editor] .mermaid-svg svg').first()).toBeVisible();
}

/** A diagram's first line, where edit mode shows its source. */
const openSource = (page: Page) =>
  page.locator('.cm-line', { hasText: /^(flowchart TD|journey)$/ });

async function find(page: Page, query: string) {
  await page.keyboard.press(`${MOD}+f`);
  const box = page.getByPlaceholder(/find/i);
  await box.fill(query);
  await expect(page.getByTestId('search-match-count')).toHaveText(/of \d+/);
  return box;
}

/** Every label on the page: its words, and the box each word is drawn in. */
const labels = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll<SVGTextElement>('.mermaid-svg text')].map((el) => {
      const { x, y, width, height } = el.getBBox();
      return { text: el.textContent, box: [x, y, width, height].map((n) => Math.round(n)) };
    }),
  );

/** The matches drawn in labels, each with how far its box is off its words. */
const matches = (page: Page) =>
  page.evaluate(() => {
    const boxes = [...document.querySelectorAll('[data-search-label-box]')].map((el) => ({
      at: el.getBoundingClientRect(),
      look: getComputedStyle(el).fill,
      first: el.parentElement?.closest('switch') != null,
    }));
    return [...document.querySelectorAll<SVGTSpanElement>('.mermaid-svg tspan.search-highlight')]
      .map((el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        const at = range.getBoundingClientRect();
        const box = boxes.find(
          (b) =>
            b.at.left < at.left + 2 &&
            b.at.right > at.right - 2 &&
            b.at.top < at.top + 3 &&
            b.at.bottom > at.bottom - 3,
        );
        return {
          text: el.textContent,
          label: el.closest('text')!.textContent,
          active: el.matches('[data-search-active]'),
          fill: getComputedStyle(el).fill,
          box: box?.look ?? null,
        };
      })
      .sort((a, b) => a.label!.localeCompare(b.label!));
  });

const activeText = (page: Page) =>
  page.evaluate(() => {
    const el = document.querySelector('[data-search-active]');
    return el && (el.closest('text') ?? el).textContent;
  });

test('a match in a label is drawn behind its words, the same in both views', async ({ page }) => {
  const before = await labels(page);
  await find(page, 'apple');
  await expect.poll(async () => (await matches(page)).length).toBe(2);
  const read = await matches(page);
  expect(read.map((m) => m.label)).toEqual(['Pick apples in autumn', 'Plant apple trees']);
  for (const m of read) {
    expect(m.text).toBe('apple');
    expect(m.box, `the box behind "${m.label}"`).not.toBeNull();
  }
  // The words have not moved.
  expect(await labels(page)).toEqual(before);
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-search-label-box], tspan.search-highlight')).toHaveCount(0);
  expect(await labels(page)).toEqual(before);
  // A message in a sequence, which is centred on its line another way.
  await find(page, 'crates');
  await expect.poll(async () => (await matches(page)).length).toBe(1);
  expect(await labels(page)).toEqual(before);
  await page.keyboard.press('Escape');

  await toEdit(page);
  await find(page, 'apple');
  await expect.poll(() => matches(page)).toEqual(read);
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-search-label-box], tspan.search-highlight')).toHaveCount(0);
});

for (const view of ['read', 'edit'] as const) {
  test(`steps to a label, over the diagram's own colours (${view})`, async ({ page }) => {
    if (view === 'edit') await toEdit(page);
    const box = await find(page, 'plant apple');
    await expect.poll(() => activeText(page)).toBe('Plant apple trees');
    const theme = await page.evaluate(() => {
      const probe = document.createElement('i');
      probe.style.color = 'var(--theme-search-active-text)';
      probe.style.backgroundColor = 'var(--theme-search-active-bg)';
      document.body.append(probe);
      const { color, backgroundColor } = getComputedStyle(probe);
      probe.remove();
      return { color, backgroundColor };
    });
    // Two words, each its own piece of the label, on one box.
    const active = await matches(page);
    expect(active.map((m) => m.text)).toEqual(['Plant', ' apple']);
    for (const m of active) {
      expect(m.fill).toBe(theme.color);
      expect(m.box).toBe(theme.backgroundColor);
    }
    await expect(page.locator('[data-search-label-box]')).toHaveCount(1);
    await expect(openSource(page)).toHaveCount(0);

    // A phrase the label breaks over its rows, on a box for each.
    await box.fill(LONG);
    await expect.poll(async () => (await matches(page)).length).toBe(LONG.split(' ').length);
    expect((await matches(page)).every((m) => m.active && m.box)).toBe(true);
    const rows = page.locator('.mermaid-svg text', { hasText: 'Order a' }).locator('tspan[x]');
    expect(await rows.count()).toBeGreaterThan(1);
    await expect(page.locator('[data-search-label-box]')).toHaveCount(await rows.count());
    await expect(openSource(page)).toHaveCount(0);

    // Far down the page, in a label that is one of a set to choose from.
    await box.fill('sharpen');
    await expect.poll(() => activeText(page)).toBe('Sharpen the shears');
    await expect(page.locator('[data-search-active]').first()).toBeInViewport();
    await expect.poll(async () => (await matches(page))[0].box).toBe(theme.backgroundColor);
    const words = page.locator('.mermaid-svg text', { hasText: 'Sharpen the shears' });
    expect((await words.first().boundingBox())!.width).toBeGreaterThan(20);
    await expect(openSource(page)).toHaveCount(0);
  });
}

test('a label keeps its shape however many letters of it match', async ({ page }) => {
  // Each match can take the kerning with the letter beside it, and no more.
  const off = async (was: Awaited<ReturnType<typeof labels>>) =>
    (await labels(page)).flatMap(({ text, box }, i) => {
      expect(text).toBe(was[i].text);
      const by = Math.max(...box.map((n, k) => Math.abs(n - was[i].box[k])));
      return by > 3 ? [`${text}: ${by}`] : [];
    });
  await toEdit(page);
  const was = await labels(page);
  const box = await find(page, 'e');
  // The first is in a paragraph, and the second in another letter's place.
  for (const query of ['e', 'r', 'e']) {
    await box.fill(query);
    await expect.poll(async () => (await matches(page)).length).toBeGreaterThan(8);
    expect(await off(was)).toEqual([]);
  }
  await page.keyboard.press('Escape');
  await expect(page.locator('tspan.search-highlight')).toHaveCount(0);
  expect(await off(was)).toEqual([]);
});

test('edit mode opens the source for what no label shows', async ({ page }) => {
  await toEdit(page);
  const box = await find(page, 'soil');
  await expect(page.locator('mark[data-search-active]')).toHaveText('soil');
  await expect(openSource(page)).toBeVisible();
  // On to a label, and it is a diagram again.
  await box.fill('ground');
  await expect.poll(() => activeText(page)).toBe('Prepare the ground');
  await expect(openSource(page)).toHaveCount(0);
});

test('a comment on a label shows under the match in it', async ({ page }) => {
  const order = () =>
    page.evaluate(() => {
      const label = [...document.querySelectorAll('.mermaid-svg text')].find((el) =>
        el.textContent!.startsWith('Pick apples'),
      )!;
      return [...label.parentElement!.children]
        .slice(0, [...label.parentElement!.children].indexOf(label))
        .filter((el) => el.matches('.mermaid-svg-text-highlight-bg, [data-search-label-box]'))
        .map((el) => (el.matches('[data-search-label-box]') ? 'match' : 'comment'));
    });
  await find(page, 'apples');
  await expect.poll(order).toEqual(['comment', 'comment', 'match']);
  await page.keyboard.press('Escape');
  await toEdit(page);
  await find(page, 'apples');
  await expect.poll(order).toEqual(['comment', 'comment', 'match']);
  // Making it the active comment draws it again, still under the match.
  await page.locator('.mermaid-svg tspan.search-highlight').click();
  await expect(page.locator('.mermaid-comment-highlight-active')).toHaveCount(1);
  await expect.poll(order).toEqual(['comment', 'comment', 'match']);
});
