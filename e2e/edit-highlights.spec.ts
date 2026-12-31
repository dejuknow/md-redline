import { expect, test, type Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'fs';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { editorSelectionText } from './helpers/pending-selection';
import { clearPersistedPreferences, resetTestAppState } from './helpers/test-state';

/** The highlights of comments on inline code and links in edit mode: where
 *  they are and how they look, as in the reading view. */

const DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '.playwright-home',
  'edit-highlights',
);
const DOC = resolve(DIR, 'doc.md');

let id = 0;
const on = (anchor: string, source = anchor, status = 'open') =>
  `<!-- @comment${JSON.stringify({ id: `c${++id}`, anchor, text: 'n', author: 'Sam', timestamp: '2026-01-01T00:00:00.000Z', status })} -->${source}`;

const SOURCE = [
  '# Marks',
  `On ${on('all code', '`all code`')} alone.`,
  `On ${on('some more code words', 'some `more code` words')} around.`,
  `On ${on('words into', 'words `into')} it\` partly.`,
  `On \`out ${on('of it', 'of` it')} partly.`,
  `On \`mid ${on('core')} only\` inside.`,
  `On \`one ${on('end two', 'end` `two')} start\` between.`,
  `On ${on('starred*', '`starred`*')} noted.`,
  `On ${on('two lines', '`two\nlines`')} joined.`,
  `On ${on('done code', '`done code`', 'resolved')} settled.`,
  `On ${on('one link', '[one link](https://example.com)')} alone.`,
  `On ${on('any other link words', 'any [other link](https://example.com) words')} around.`,
  `On ${on('linked code', '[`linked code`](https://example.com)')} alone.`,
  `> On ${on('quoted code', '`quoted code`')} in a quote.`,
  `Keys ${on('Tab', '<kbd>Tab</kbd>')} and ${on('the Enter key', 'the <kbd>Enter</kbd> key')}.`,
  `| A | B |\n| - | - |\n| ${on('any cell code words', 'any `cell code` words')} | \`in ${on('cell')} too\` |`,
  'Free `loose code here` then words.',
].join('\n\n');

test.beforeEach(async ({ page }) => {
  mkdirSync(DIR, { recursive: true });
  writeFileSync(DOC, `${SOURCE}\n`);
  await resetTestAppState(page, { enableEditMode: true });
  await page.setViewportSize({ width: 1300, height: 1000 });
  await page.goto(`/?file=${DOC}`);
  await expect(page.locator('[data-doc-page] .prose mark').first()).toBeVisible();
});
test.afterAll(() => clearPersistedPreferences());

async function toEdit(page: Page) {
  await page.getByTestId('live-edit-toggle').click();
  await expect(page.locator('[data-live-editor] .cm-content mark').first()).toBeVisible();
}

/** Each chip and highlight: its words, place and fill, and whether a link's
 *  own line shows over the highlight's. */
const drawn = (page: Page, chips: string, links: string) =>
  page.evaluate(
    ([chips, links]) => {
      const root = document.querySelector('[data-doc-page]')!;
      const top = document.querySelector('[data-doc-scroller]')!.scrollTop;
      return [...root.querySelectorAll(`mark[data-comment-ids], ${chips}`)]
        .map((el) => {
          const box = el.getBoundingClientRect();
          const look = getComputedStyle(el);
          const link = el.matches('mark') && el.querySelector(links);
          return {
            text: `${el.matches('mark') ? 'mark' : 'chip'} ${el.textContent!.replace(/\s+/g, ' ')}`,
            at: [box.left, box.top + top, box.width, box.height],
            look: `${look.backgroundColor} ${look.backgroundImage}`,
            linkLine: !!link && getComputedStyle(link).textDecorationLine === 'underline',
          };
        })
        .sort((a, b) => a.text.localeCompare(b.text));
    },
    [chips, links],
  );

test('a highlight on inline code or a link is drawn as in the reading view', async ({ page }) => {
  const read = await drawn(page, '.prose :is(code, kbd)', 'a');
  expect(read.filter((d) => d.text.startsWith('chip'))).toHaveLength(17);
  await toEdit(page);
  const edit = await drawn(page, '.cm-content :is(.cm-md-inline-code, code, kbd)', '.cm-md-link');
  const say = (list: typeof read) =>
    list.map(({ text, look, linkLine }) => ({ text, look, linkLine }));
  expect(say(edit)).toEqual(say(read));
  edit.forEach((d, i) =>
    d.at.forEach((v, n) =>
      expect(Math.abs(v - read[i].at[n]), `${d.text} ${n}`).toBeLessThanOrEqual(0.5),
    ),
  );
});

test('writing a comment on part of inline code moves nothing', async ({ page }) => {
  await toEdit(page);
  const chip = page.locator('.cm-md-inline-code', { hasText: 'code here' });
  const before = (await chip.boundingBox())!;
  await chip.dblclick({ position: { x: before.width / 2, y: before.height / 2 } });
  await page.getByTestId('pending-selection-commit').click();
  await expect(page.getByPlaceholder('Add your comment...')).toBeFocused();
  await expect.poll(() => editorSelectionText(page)).toBe('code');
  expect((await chip.boundingBox())!.width).toBeCloseTo(before.width, 1);

  // Set aside, the draft keeps its words marked inside the chip as well.
  await page.getByPlaceholder('Add your comment...').fill('Later');
  await page
    .locator('.cm-line', { hasText: 'then words' })
    .dblclick({ position: { x: 12, y: 12 } });
  await page.getByTestId('pending-selection-commit').click();
  await expect(chip.locator('mark[data-draft-ids]')).toHaveText('code');
  expect((await chip.boundingBox())!.width).toBeCloseTo(before.width, 1);
});

test('a selection that ends under the Comment button of the one before is the one commented on', async ({
  page,
}) => {
  writeFileSync(
    DOC,
    'The quick brown fox jumps over the lazy dog while seven wizards box.\n\n' +
      `Another line of words.\n\n${on('A comment')} below.\n`,
  );
  await page.goto(`/?file=${DOC}`);
  await toEdit(page);
  const [first, second] = ['quick', 'Another'].map((hasText) =>
    page.locator('.cm-line', { hasText }),
  );
  await first.dblclick({ position: { x: 480, y: 12 } });
  const button = page.getByTestId('pending-selection-commit');
  const pill = (await button.boundingBox())!;
  const line = (await second.boundingBox())!;
  await page.mouse.move(line.x + 1, line.y + line.height / 2);
  await page.mouse.down();
  await page.mouse.move(pill.x + pill.width / 2, pill.y + pill.height / 2, { steps: 5 });
  await page.mouse.up();
  // At once, as a double-click there would. (After 150 ms without a move the
  // button is gone and the release lands in the editor, which was never wrong.)
  await button.evaluate((el: HTMLElement) => el.click());
  await expect(page.getByPlaceholder('Add your comment...')).toBeFocused();
  await expect(page.locator('[data-comment-form]')).toContainText('“Another line of words.”');
});

test('the words a comment is written on are marked, and the text after them stays put', async ({
  page,
  browserName,
}) => {
  writeFileSync(
    DOC,
    'The quick brown fox jumps over the lazy dog while seven wizards box.\n\n' +
      'Some words, **bold ones**, [a link](https://example.com) and `chip code` then the tail.\n\n' +
      // The page moves over for the comments, so they are open from the start.
      `${on('A comment')} below.\n`,
  );
  await page.goto(`/?file=${DOC}`);
  await expect(page.locator('[data-doc-page] .prose mark').first()).toBeVisible();
  await toEdit(page);
  const placeOf = (words: string) =>
    page.locator('.cm-content').evaluate((root, words) => {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
        const at = n.data.indexOf(words);
        if (at === -1) continue;
        const range = document.createRange();
        range.setStart(n, at);
        range.setEnd(n, at + words.length);
        const { left, right, top, height } = range.getBoundingClientRect();
        return { left, right, y: top + height / 2 };
      }
      throw new Error(`"${words}" is not there`);
    }, words);
  for (const [first, last, after, said] of [
    ['jumps', 'lazy', 'dog', ['jumps over the lazy']],
    ['words,', 'then', 'the tail', ['bold ones', 'a link', 'chip code', 'then']],
  ] as const) {
    const [from, to, before] = [await placeOf(first), await placeOf(last), await placeOf(after)];
    await page.mouse.move(from.left + 1, from.y);
    await page.mouse.down();
    // (Syntax the selection touches opens once it is let go, not under the
    // pointer; WebKit opened it here after the first comment box.)
    await page.mouse.move(to.right - 1, to.y, { steps: 20 });
    expect((await placeOf(after)).left).toBe(before.left);
    await page.mouse.up();
    await page.getByTestId('pending-selection-commit').click();
    const field = page.getByPlaceholder('Add your comment...');
    await expect(field).toBeFocused();
    for (const words of said)
      await expect.poll(() => editorSelectionText(page), words).toContain(words);
    const now = await placeOf(after);
    expect(now.left).toBeCloseTo(before.left, 1);
    // A mark in the line moved the rest of it by 1/64 px in Chromium, which
    // draws its letters anew (#361).
    if (browserName === 'chromium') expect(now.left).toBe(before.left);
    await page.keyboard.press('Escape');
    await expect(field).toHaveCount(0);
    await expect.poll(() => editorSelectionText(page)).toBe('');
  }
});
