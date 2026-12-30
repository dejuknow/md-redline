import { test, expect, type Page } from '@playwright/test';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { TEST_DOC_BASELINE } from './helpers/fixture-baselines';
import { selectText } from './helpers/comments';
import { persistedDraftsFile, resetTestAppState } from './helpers/test-state';

/**
 * One unsent comment open in two windows: what is typed in each is kept, and
 * neither window brings back what the other posted or discarded.
 */

const __dirname = dirname(fileURLToPath(import.meta.url));
const TEMP_FIXTURE_DIR = resolve(__dirname, '..', 'node_modules', '.md-redline-e2e');

let fixtureDir = '';
let fixturePath = '';
let other: Page;

test.beforeEach(async ({ page, context }, testInfo) => {
  mkdirSync(TEMP_FIXTURE_DIR, { recursive: true });
  fixtureDir = resolve(
    TEMP_FIXTURE_DIR,
    `draft-windows-${process.pid}-${testInfo.retry}-${Date.now()}`,
  );
  mkdirSync(fixtureDir, { recursive: true });
  fixturePath = resolve(fixtureDir, 'drafts-doc.md');
  writeFileSync(fixturePath, TEST_DOC_BASELINE);
  await resetTestAppState(page);

  // Both windows show the one draft.
  await open(page);
  await selectText(page, 'valid credentials');
  await form(page).getByRole('button', { name: 'Comment' }).click();
  await field(page).fill('As first written');
  await page.keyboard.press('Escape');
  await expect(card(page, 'As first written')).toBeVisible();
  await expect.poll(storedTexts, { timeout: 5000 }).toEqual(['As first written']);
  other = await context.newPage();
  await open(other);
  await expect(card(other, 'As first written')).toBeVisible();
});

test.afterEach(() => {
  if (fixtureDir) rmSync(fixtureDir, { recursive: true, force: true });
});

const form = (page: Page) => page.locator('[data-comment-form]');
const field = (page: Page) => page.getByPlaceholder('Add your comment...');
const cards = (page: Page) => page.locator('[data-draft-card]');
const card = (page: Page, text: string) => page.locator('[data-draft-card]', { hasText: text });

async function open(page: Page) {
  // Wide enough for the margin rail.
  await page.setViewportSize({ width: 1500, height: 950 });
  await page.goto(`/?file=${fixturePath}`);
  await expect(page.getByRole('heading', { name: 'Test Document', exact: true })).toBeVisible({
    timeout: 10_000,
  });
}

/** Resumes the draft `from`, types `to` in its place and sets it aside. */
async function reword(page: Page, from: string, to: string) {
  await card(page, from).getByRole('button', { name: 'Resume draft' }).click();
  await expect(field(page)).toHaveValue(from);
  await field(page).fill(to);
  await page.keyboard.press('Escape');
  await expect(card(page, to)).toBeVisible();
}

/** The reader comes to this window from the other one. */
const focus = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event('focus')));

function storedTexts(): string[] {
  const { drafts } = JSON.parse(readFileSync(persistedDraftsFile, 'utf8')) as {
    drafts: Record<string, { text: string }>;
  };
  return Object.values(drafts)
    .map((d) => d.text)
    .sort();
}

const posted = () =>
  [...readFileSync(fixturePath, 'utf8').matchAll(/"text":"([^"]*)"/g)].map((m) => m[1]);

test('reworded in both, both texts are kept', async ({ page }) => {
  await reword(page, 'As first written', 'Reworded here');
  await expect.poll(storedTexts, { timeout: 5000 }).toEqual(['Reworded here']);
  await reword(other, 'As first written', 'Reworded there');
  await expect.poll(storedTexts, { timeout: 5000 }).toEqual(['Reworded here', 'Reworded there']);
  // The second window hears of the first one's text with its own save.
  await expect(card(other, 'Reworded here')).toBeVisible();

  for (const p of [page, other]) {
    await p.reload();
    await expect(cards(p)).toHaveCount(2, { timeout: 10_000 });
    await expect(card(p, 'Reworded here')).toBeVisible();
    await expect(card(p, 'Reworded there')).toBeVisible();
  }
  expect(readFileSync(fixturePath, 'utf8')).toBe(TEST_DOC_BASELINE);
});

test('posted in one, what is being typed in the other stays an unsent comment', async ({
  page,
}) => {
  await card(other, 'As first written').getByRole('button', { name: 'Resume draft' }).click();
  await field(other).fill('Still typing there');

  await card(page, 'As first written').getByRole('button', { name: 'Post draft' }).click();
  await expect.poll(posted, { timeout: 5000 }).toEqual(['As first written']);
  await expect(cards(page)).toHaveCount(0);

  // The other window takes in the posted comment with its box still open.
  await expect(other.locator('mark[data-comment-ids]').first()).toBeVisible({ timeout: 10_000 });
  await expect(field(other)).toHaveValue('Still typing there');
  await other.keyboard.press('Escape');
  await expect(card(other, 'Still typing there')).toBeVisible();
  await expect.poll(storedTexts, { timeout: 5000 }).toEqual(['Still typing there']);
  expect(posted()).toEqual(['As first written']);
});

test('coming back to a window shows what became of its drafts in the other', async ({ page }) => {
  await reword(other, 'As first written', 'Reworded there');
  await expect.poll(storedTexts, { timeout: 5000 }).toEqual(['Reworded there']);
  await focus(page);
  await expect(card(page, 'Reworded there')).toBeVisible();
  await expect(cards(page)).toHaveCount(1);

  // Reworded and posted there: the file brings the comment, the old card goes.
  await card(page, 'Reworded there').getByRole('button', { name: 'Resume draft' }).click();
  await field(page).fill('The final words');
  await form(page).getByRole('button', { name: 'Comment' }).click();
  await expect.poll(posted, { timeout: 5000 }).toEqual(['The final words']);
  await expect(cards(other)).toHaveCount(0, { timeout: 10_000 });
  await expect.poll(storedTexts, { timeout: 5000 }).toEqual([]);

  await other.reload();
  await expect(other.locator('mark[data-comment-ids]').first()).toBeVisible({ timeout: 10_000 });
  await expect(cards(other)).toHaveCount(0);
});
