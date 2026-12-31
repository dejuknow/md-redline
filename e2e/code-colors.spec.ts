import { test, expect, type Page } from '@playwright/test';
import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { addComment, selectText } from './helpers/comments';
import { removeDir } from './helpers/remove-dir';
import { clearPersistedPreferences, resetTestAppState } from './helpers/test-state';

const __dirname = dirname(fileURLToPath(import.meta.url));
const TEMP_FIXTURE_DIR = resolve(__dirname, '..', 'node_modules', '.md-redline-e2e');

const DOC = `# Limits

\`\`\`ts
// Fifty for now
const MAX_OPEN = 50;
throw new Error("too many");
\`\`\`

\`\`\`text
const plain = "words";
\`\`\`

1. In a list:

   \`\`\`yaml
   open: 50
   who: owners
   \`\`\`

> \`\`\`js
> return false;
> \`\`\`

<pre><code class="language-js">let html = 1;
</code></pre>
`;

const COLORED = [
  'comment:// Fifty for now',
  'keyword:const',
  'number:MAX_OPEN',
  'number:50',
  'keyword:throw',
  'keyword:new',
  'type:Error',
  'string:"too many"',
  'number:50',
  'string:owners',
  'keyword:return',
  'number:false',
  'keyword:let',
  'number:1',
];

let fixtureDir = '';
let fixturePath = '';

test.beforeEach(() => {
  fixtureDir = resolve(TEMP_FIXTURE_DIR, `code-colors-${process.pid}-${Date.now()}`);
  mkdirSync(fixtureDir, { recursive: true });
  fixturePath = resolve(fixtureDir, 'limits.md');
});

test.afterEach(async () => {
  if (fixtureDir) await removeDir(fixtureDir);
});

test.afterAll(() => clearPersistedPreferences());

async function open(page: Page, text: string) {
  writeFileSync(fixturePath, text);
  await resetTestAppState(page, { enableEditMode: true });
  await page.goto(`/?file=${fixturePath}`);
  await page.locator('.prose pre').first().waitFor({ timeout: 10_000 });
}

/** The coloured words on the page, `kind:word`, from the top of it down. */
async function colored(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const words: { node: Node; at: number; word: string }[] = [];
    for (const [name, highlight] of CSS.highlights as unknown as Map<string, Set<AbstractRange>>) {
      if (!name.startsWith('code-')) continue;
      for (const r of highlight) {
        const word = r.startContainer.textContent!.slice(r.startOffset, r.endOffset);
        const live = r.startContainer.isConnected ? '' : ' (gone)';
        words.push({
          node: r.startContainer,
          at: r.startOffset,
          word: `${name.slice(5)}:${word}${live}`,
        });
      }
    }
    return words
      .sort((a, b) =>
        a.node === b.node
          ? a.at - b.at
          : a.node.compareDocumentPosition(b.node) & Node.DOCUMENT_POSITION_FOLLOWING
            ? -1
            : 1,
      )
      .map((w) => w.word);
  });
}

/** How far the nearest pixel drawn at `word` is from a theme's ink. */
async function inkAt(page: Page, word: string, ink: string): Promise<number> {
  const box = await page.evaluate((word) => {
    const code = document.querySelector('.prose pre code, .cm-md-code-scroll')!;
    const nodes = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
    for (let n = nodes.nextNode() as Text | null; n; n = nodes.nextNode() as Text | null) {
      const at = n.data.indexOf(word);
      if (at < 0) continue;
      const r = document.createRange();
      r.setStart(n, at);
      r.setEnd(n, at + word.length);
      const { x, y, width, height } = r.getBoundingClientRect();
      return { x, y, width, height };
    }
    throw new Error(`no ${word}`);
  }, word);
  const png = (await page.screenshot({ clip: box })).toString('base64');
  return page.evaluate(
    async ({ png, ink }) => {
      const canvas = document.createElement('canvas');
      const g = canvas.getContext('2d')!;
      g.fillStyle = getComputedStyle(document.documentElement).getPropertyValue(ink).trim();
      g.fillRect(0, 0, 1, 1);
      const want = g.getImageData(0, 0, 1, 1).data;
      const image = new Image();
      image.src = `data:image/png;base64,${png}`;
      await image.decode();
      canvas.width = image.width;
      canvas.height = image.height;
      g.drawImage(image, 0, 0);
      const { data } = g.getImageData(0, 0, canvas.width, canvas.height);
      let nearest = Infinity;
      for (let i = 0; i < data.length; i += 4) {
        const off = [0, 1, 2].map((c) => Math.abs(data[i + c] - want[c]));
        nearest = Math.min(nearest, Math.max(...off));
      }
      return nearest;
    },
    { png, ink },
  );
}

const editButton = (page: Page) => page.getByRole('button', { name: /^Edit/ }).first();

test('a code block has its words coloured, by the language it names', async ({ page }) => {
  await open(page, DOC);
  await expect.poll(() => colored(page)).toEqual(COLORED);
  // Drawn too, not only asked for, and in the theme's ink.
  for (const theme of ['light', 'dark']) {
    await page.evaluate((t) => (document.documentElement.dataset.theme = t), theme);
    await expect.poll(() => inkAt(page, 'const', '--theme-code-keyword')).toBeLessThan(40);
    await expect.poll(() => inkAt(page, '"too many"', '--theme-code-string')).toBeLessThan(40);
    expect(await inkAt(page, 'Error', '--theme-code-type')).toBeLessThan(
      await inkAt(page, 'Error', '--theme-code-string'),
    );
  }
});

test('edit mode colours the same words, and keeps up with typing', async ({ page }) => {
  await open(page, DOC);
  await expect.poll(() => colored(page)).toEqual(COLORED);
  await editButton(page).click();
  await page.locator('.mdr-live-editor').waitFor();
  await expect.poll(() => colored(page)).toEqual(COLORED);
  await expect.poll(() => inkAt(page, 'const', '--theme-code-keyword')).toBeLessThan(40);

  await page.locator('.cm-line', { hasText: 'throw new Error' }).click();
  await page.keyboard.press('End');
  await page.keyboard.type(' return 7;');
  await expect
    .poll(() => colored(page))
    .toEqual([...COLORED.slice(0, 8), 'keyword:return', 'number:7', ...COLORED.slice(8)]);

  await page.getByRole('button', { name: /^Done/ }).first().click();
  await page.locator('.mdr-live-editor').waitFor({ state: 'detached' });
  await expect
    .poll(() => colored(page))
    .toEqual([...COLORED.slice(0, 8), 'keyword:return', 'number:7', ...COLORED.slice(8)]);
});

test('words with a comment on them keep its look, and the rest of the block its colours', async ({
  page,
}) => {
  await open(page, DOC);
  await expect.poll(() => colored(page)).toEqual(COLORED);
  await addComment(page, 'new Error("too', 'Which one?');
  const mark = page.locator('.prose pre mark.comment-highlight');
  await expect(mark).toHaveText('new Error("too');
  const left = [...COLORED];
  left.splice(5, 3, 'string: many"');
  await expect.poll(() => colored(page)).toEqual(left);
  expect(readFileSync(fixturePath, 'utf-8')).toContain('"anchor":"new Error(\\"too"');

  await editButton(page).click();
  await page.locator('.mdr-live-editor').waitFor();
  await expect(page.locator('.mdr-live-editor mark.comment-highlight')).toHaveText(
    'new Error("too',
  );
  await expect.poll(() => colored(page)).toEqual(left);
});

test('a search takes the colour of what it finds, until it is closed', async ({ page }) => {
  await open(page, DOC);
  await expect.poll(() => colored(page)).toEqual(COLORED);
  await page.keyboard.press('ControlOrMeta+f');
  await page.keyboard.type('owners');
  await expect(page.locator('.prose mark.search-highlight')).toHaveCount(1);
  await expect.poll(() => colored(page)).toEqual(COLORED.filter((w) => w !== 'string:owners'));
  await page.keyboard.press('Escape');
  await expect.poll(() => colored(page)).toEqual(COLORED);
  // Selecting colours nothing anew and takes nothing away.
  await selectText(page, 'const MAX_OPEN');
  await expect.poll(() => colored(page)).toEqual(COLORED);
});

test('a search in edit mode does the same, in code in the file’s own HTML too', async ({
  page,
}) => {
  await open(page, DOC);
  await editButton(page).click();
  await page.locator('.mdr-live-editor').waitFor();
  await expect.poll(() => colored(page)).toEqual(COLORED);
  await page.keyboard.press('ControlOrMeta+f');
  for (const word of ['let', 'html']) {
    await page.keyboard.type(word);
    await expect(page.locator('.cm-md-block-html mark.search-highlight')).toHaveText(word);
    await expect.poll(() => colored(page)).toEqual(COLORED.filter((w) => w !== `keyword:${word}`));
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('Backspace');
    await expect(page.locator('mark.search-highlight')).toHaveCount(0);
    await expect.poll(() => colored(page)).toEqual(COLORED);
  }
});

test('a short document has its colours each time edit mode is opened', async ({ page }) => {
  await open(page, '# Short\n\n```js\nlet a = 1;\n```\n');
  const words = ['keyword:let', 'number:1'];
  for (let i = 0; i < 2; i++) {
    await expect.poll(() => colored(page)).toEqual(words);
    await editButton(page).click();
    await page.locator('.mdr-live-editor').waitFor();
    await expect.poll(() => colored(page)).toEqual(words);
    await page.getByRole('button', { name: /^Done/ }).first().click();
    await page.locator('.mdr-live-editor').waitFor({ state: 'detached' });
  }
});

test('Enter goes by the language of a fence that names it in part', async ({ page }) => {
  await open(page, '```cpp\nreturn;\n```\n\n```cpp17\nvoid f() {}\n```\n');
  await expect.poll(() => colored(page)).toEqual(['keyword:return']);
  await editButton(page).click();
  await page.locator('.cm-line', { hasText: 'void f()' }).click();
  await page.keyboard.press('End');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('Enter');
  await page.keyboard.type('return;');
  await expect
    .poll(() => readFileSync(fixturePath, 'utf-8'))
    .toContain('```cpp17\nvoid f() {\n  return;\n}\n```');
  await expect.poll(() => colored(page)).toEqual(['keyword:return']);
});

test('a block in a quote is as long in edit mode as in the reading view', async ({ page }) => {
  // 99,989 characters, and as much as is coloured is 100,000.
  const lines = Array.from({ length: 1010 }, () => `> let ${'a'.repeat(90)} = 1`.padEnd(100));
  await open(page, `# Quoted\n\n> \`\`\`js\n${lines.join('\n')}\n> \`\`\`\n`);
  await expect.poll(async () => (await colored(page))[0]).toBe('keyword:let');
  await editButton(page).click();
  await page.locator('.mdr-live-editor').waitFor();
  await expect.poll(async () => (await colored(page))[0]).toBe('keyword:let');
});

// Joined, they are slow to scroll in WebKit (see cutLongCode).
test('dragging a comment’s end leaves a long block in its pieces', async ({ page }) => {
  const code = Array.from({ length: 35 }, (_, i) => `let a${i} = ${i};`).join('\n');
  await open(page, `# Long\n\nWhat is said about the code below.\n\n\`\`\`js\n${code}\n\`\`\`\n`);
  await addComment(page, 'about the code', 'Which code?');
  await page.locator('.prose mark.comment-highlight').click();
  const handle = page.locator('[data-drag-handle]').first();
  await expect(handle).toBeVisible();
  const pieces = () =>
    page.evaluate(() => document.querySelector('.prose pre code')!.childNodes.length);
  expect(await pieces()).toBe(4);
  const box = (await handle.boundingBox())!;
  const mark = page.locator('.prose mark.comment-highlight-active');
  await handle.hover();
  await page.mouse.down();
  await page.mouse.move(box.x - 60, box.y + box.height / 2, { steps: 5 });
  await expect(mark).not.toHaveText('about the code');
  expect(await pieces()).toBe(4);
  await page.keyboard.press('Escape');
  await expect(mark).toHaveText('about the code');
  expect(await pieces()).toBe(4);
  await page.mouse.up();
});

test('only code near the screen is coloured, more as it is scrolled to', async ({ page }) => {
  const line = (n: number) => `const line${n} = ${n};`;
  const lines = Array.from({ length: 1000 }, (_, i) => line(i)).join('\n');
  await open(
    page,
    `# Long\n\n\`\`\`ts\n${lines}\n\`\`\`\n\nAfter it.\n\n\`\`\`ts\nlet last = 1;\n\`\`\`\n`,
  );
  const numbers = async () =>
    (await colored(page)).filter((w) => w.startsWith('number:')).map((w) => Number(w.slice(7)));
  await expect.poll(async () => (await numbers())[0]).toBe(0);
  const first = await numbers();
  // What is on the screen and a screen below it, of a thousand.
  const onScreen = await page.evaluate(
    () => document.querySelector('.prose')!.closest('.overflow-y-auto')!.clientHeight / 24,
  );
  expect(first.length).toBeGreaterThan(1.5 * onScreen - 10);
  expect(first.length).toBeLessThan(400);

  const scrollTo = (top: number) =>
    page.evaluate((top) => {
      document.querySelector('.prose')!.closest('.overflow-y-auto')!.scrollTop = top;
    }, top);
  await scrollTo(9000);
  await expect.poll(async () => (await numbers())[0]).toBeGreaterThan(200);
  expect((await numbers()).length).toBeLessThan(600);
  // Every line on the screen has its number coloured.
  const seen = await page.evaluate(() => {
    const code = document.querySelector('.prose pre code')!;
    const pre = code.parentElement!.getBoundingClientRect();
    const view = document
      .querySelector('.prose')!
      .closest('.overflow-y-auto')!
      .getBoundingClientRect();
    const at = (y: number) => Math.floor(((y - pre.top) / pre.height) * 1000);
    return [at(view.top) + 2, at(view.bottom) - 2];
  });
  const now = await numbers();
  expect(now[0]).toBeLessThanOrEqual(seen[0]);
  expect(now[now.length - 1]).toBeGreaterThanOrEqual(seen[1]);

  await scrollTo(1e6);
  await expect
    .poll(async () => (await colored(page)).slice(-2))
    .toEqual(['keyword:let', 'number:1']);
  await scrollTo(0);
  await expect.poll(numbers).toEqual(first);
});
