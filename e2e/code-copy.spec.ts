import { test, expect, type Page } from '@playwright/test';
import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { addComment, selectText } from './helpers/comments';
import { grantClipboard } from './helpers/clipboard';
import { resetTestAppState } from './helpers/test-state';
import { pendingSelectionText } from './helpers/pending-selection';

const __dirname = dirname(fileURLToPath(import.meta.url));
const TEMP_FIXTURE_DIR = resolve(__dirname, '..', 'node_modules', '.md-redline-e2e');

const DOC = `# Setup

Install the dependencies, then start the server.

\`\`\`bash
npm install
npm run dev -- --port 4000
\`\`\`

Inline \`code\` has no button.

1. Create the table:

   \`\`\`sql
   CREATE TABLE notes (id INTEGER PRIMARY KEY);
   \`\`\`
`;

let fixtureDir = '';
let fixturePath = '';

test.beforeEach(async ({ page, context, browserName }, testInfo) => {
  mkdirSync(TEMP_FIXTURE_DIR, { recursive: true });
  fixtureDir = resolve(
    TEMP_FIXTURE_DIR,
    `code-copy-${process.pid}-${testInfo.retry}-${Date.now()}`,
  );
  mkdirSync(fixtureDir, { recursive: true });
  fixturePath = resolve(fixtureDir, 'code-copy.md');
  writeFileSync(fixturePath, DOC);
  await grantClipboard(context, browserName);
  await resetTestAppState(page);
  await page.goto(`/?file=${fixturePath}`);
  await page.locator('.prose pre').first().waitFor({ timeout: 10_000 });
});

test.afterEach(() => {
  if (fixtureDir) rmSync(fixtureDir, { recursive: true, force: true });
});

const copyButton = (page: Page) => page.getByTestId('code-copy-button');
const clipboard = (page: Page) => page.evaluate(() => navigator.clipboard.readText());

test('hovering a code block shows a button that copies its code', async ({ page }) => {
  await expect(copyButton(page)).toHaveCount(0);
  await page.locator('.prose pre').first().hover();
  await expect(copyButton(page)).toBeVisible();
  await expect(copyButton(page)).toHaveAccessibleName('Copy code');

  await copyButton(page).click();
  await expect(copyButton(page)).toHaveText('Copied');
  await expect.poll(() => clipboard(page)).toBe('npm install\nnpm run dev -- --port 4000');
});

test('a code block inside a list item copies too', async ({ page }) => {
  await page.locator('.prose pre').nth(1).hover();
  await copyButton(page).click();
  await expect.poll(() => clipboard(page)).toBe('CREATE TABLE notes (id INTEGER PRIMARY KEY);');
});

test('the button leaves when the pointer leaves the block, and inline code has none', async ({
  page,
}) => {
  await page.locator('.prose pre').first().hover();
  await expect(copyButton(page)).toBeVisible();
  await page.locator('.prose p code').hover();
  await expect(copyButton(page)).toHaveCount(0);
});

test('a comment on code in the block does not reach the copied text', async ({ page }) => {
  await addComment(page, 'npm install', 'Pin the npm version?');
  await page.locator('.prose pre').first().hover();
  await copyButton(page).click();
  await expect.poll(() => clipboard(page)).toBe('npm install\nnpm run dev -- --port 4000');
});

test('copying keeps the reader’s selection and its comment pill', async ({ page }) => {
  await selectText(page, 'dependencies');
  await expect(page.locator('[data-comment-form]')).toBeVisible({ timeout: 5000 });

  await page.locator('.prose pre').first().hover();
  await copyButton(page).click();
  await expect.poll(() => clipboard(page)).toBe('npm install\nnpm run dev -- --port 4000');

  await expect(page.locator('[data-comment-form]')).toBeVisible();
  await expect.poll(() => pendingSelectionText(page)).toContain('dependencies');
});

test('a drag through code that ends where the button was still opens the composer', async ({
  page,
}) => {
  const pre = page.locator('.prose pre').first();
  await pre.hover();
  const spot = (await copyButton(page).boundingBox())!;
  const start = (await pre.boundingBox())!;

  await page.mouse.move(start.x + 18, start.y + 22);
  await page.mouse.down();
  await expect(copyButton(page)).toHaveCount(0);
  await page.mouse.move(spot.x + spot.width / 2, spot.y + spot.height / 2, { steps: 8 });
  await expect(copyButton(page)).toHaveCount(0);
  await page.mouse.up();

  await expect(page.locator('[data-comment-form]')).toBeVisible({ timeout: 5000 });
});

test('the right-click menu copies the whole code block, with or without the button', async ({
  page,
}) => {
  // A word inside the block: the selection menu, ending in Copy Code Block.
  await page.locator('.prose pre').first().getByText('npm install').click({ button: 'right' });
  const menu = page.locator('.context-menu-enter');
  await expect(menu.getByText('Copy Code Block', { exact: true })).toBeVisible();
  await menu.getByText('Copy Code Block', { exact: true }).click();
  await expect.poll(() => clipboard(page)).toBe('npm install\nnpm run dev -- --port 4000');

  // Blank space inside the block: a menu of just that item.
  const box = (await page.locator('.prose pre').nth(1).boundingBox())!;
  await page.mouse.click(box.x + box.width - 8, box.y + box.height - 4, { button: 'right' });
  await expect(menu.locator('button')).toHaveText(['Copy Code Block']);
  await menu.getByText('Copy Code Block', { exact: true }).click();
  await expect.poll(() => clipboard(page)).toBe('CREATE TABLE notes (id INTEGER PRIMARY KEY);');
});
