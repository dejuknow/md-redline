import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { readFileSync, rmSync, writeFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { clearPersistedPreferences, resetTestAppState } from './helpers/test-state';

// A review the reader answers by editing the file: the agent wrote the text it
// knows, so the end of the review has to say the file moved on.

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLAN = resolve(__dirname, 'fixtures/review-edits-plan.md');
const NOTES = resolve(__dirname, 'fixtures/review-edits-notes.md');
const PLAN_TEXT = '# Launch plan\n\nShip in Q2.\n';

test.beforeEach(async ({ page, request }) => {
  writeFileSync(PLAN, PLAN_TEXT);
  writeFileSync(NOTES, '# Notes\n\nNothing yet.\n');
  const { sessions } = (await (await request.get('/api/review-sessions')).json()) as {
    sessions: { id: string }[];
  };
  for (const s of sessions) {
    await request.post(`/api/review-sessions/${s.id}/abort`, {
      headers: { 'content-type': 'application/json' },
    });
  }
  await resetTestAppState(page, { enableEditMode: true });
});
test.afterAll(() => {
  rmSync(PLAN, { force: true });
  rmSync(NOTES, { force: true });
  clearPersistedPreferences();
});

async function openReview(
  request: APIRequestContext,
  filePath: string,
  origin: 'user' | 'agent' = 'user',
) {
  const res = await request.post('/api/review-sessions', {
    data: { filePaths: [filePath], enableResolve: false, origin },
  });
  expect(res.status()).toBe(201);
  return ((await res.json()) as { sessionId: string }).sessionId;
}

const banner = (page: Page) => page.getByTestId('review-banner');

/** Opens the review's page and types at the end of the plan's paragraph. */
async function editPlan(page: Page, sessionId: string, text: string) {
  await page.goto(`/?review=${encodeURIComponent(sessionId)}`);
  await expect(banner(page)).toBeVisible({ timeout: 12_000 });
  await typeInPlan(page, text);
}

async function typeInPlan(page: Page, text: string) {
  await page.getByTestId('live-edit-toggle').click();
  await page.locator('[data-live-editor] .cm-line', { hasText: 'Ship in Q2.' }).click();
  await page.keyboard.press('End');
  await page.keyboard.type(text);
}

test('End review right after typing saves the edit and names the file to the agent', async ({
  page,
  request,
}) => {
  const id = await openReview(request, PLAN);
  // The save is held until the test lets it go, so the order is certain.
  let letSaveGo!: () => void;
  const held = new Promise<void>((resolve) => (letSaveGo = resolve));
  let saves = 0;
  await page.route('**/api/file', async (route) => {
    if (route.request().method() === 'PUT') {
      saves++;
      await held;
    }
    await route.fallback();
  });
  let finishes = 0;
  page.on('request', (r) => {
    if (r.url().endsWith(`/${id}/finish`)) finishes++;
  });
  await editPlan(page, id, ' Then rest.');
  const waiting = request.get(`/api/review-sessions/${id}/wait?timeout=20`);
  const end = banner(page).getByRole('button', { name: 'End review' });
  await end.click();

  await expect.poll(() => saves).toBeGreaterThan(0);
  await expect(end).toBeDisabled();
  expect(finishes).toBe(0);
  letSaveGo();

  expect(await (await waiting).json()).toEqual({ status: 'done', editedFiles: [PLAN] });
  expect(finishes).toBe(1);
  expect(readFileSync(PLAN, 'utf-8')).toContain('Ship in Q2. Then rest.');
});

test("End review saves the edit and names the file on an agent's review", async ({
  page,
  request,
}) => {
  const id = await openReview(request, PLAN, 'agent');
  await editPlan(page, id, ' Then rest.');
  await banner(page).getByRole('button', { name: 'End review' }).click();
  await expect(banner(page)).toBeHidden();

  const ended = await request.get(`/api/review-sessions/${id}/agent-wait?timeout=5`);
  expect(await ended.json()).toEqual({ status: 'done', editedFiles: [PLAN] });
  expect(readFileSync(PLAN, 'utf-8')).toContain('Ship in Q2. Then rest.');
});

test('Hand off keeps an edit from before the review, and drops one the review told of', async ({
  page,
  request,
}) => {
  const handOff = page.getByTestId('handoff-button');
  const end = banner(page).getByRole('button', { name: 'End review' });
  await page.goto(`/?file=${encodeURIComponent(PLAN)}`);
  await typeInPlan(page, ' Then rest.');
  await expect.poll(() => readFileSync(PLAN, 'utf-8')).toContain('Then rest.');

  // The server was not keeping track yet, so the review tells its agent nothing.
  const first = await openReview(request, PLAN);
  await page.goto(`/?review=${encodeURIComponent(first)}`);
  const heard = request.get(`/api/review-sessions/${first}/wait?timeout=20`);
  await end.click();
  expect(await (await heard).json()).toEqual({ status: 'done' });
  await expect(handOff).toHaveAttribute('title', /^You edited this file\./);

  const second = await openReview(request, PLAN);
  const told = request.get(`/api/review-sessions/${second}/wait?timeout=20`);
  await editPlan(page, second, ' Twice.');
  await end.click();
  expect(await (await told).json()).toEqual({ status: 'done', editedFiles: [PLAN] });
  await expect(handOff).toHaveAttribute('title', /^Handed off at .*Click to copy again/);
});

test('End review asks before it leaves out an edit held beside a newer version', async ({
  page,
  request,
}) => {
  const id = await openReview(request, PLAN);
  // The save is refused as if the agent had just written the file.
  const theirs = PLAN_TEXT.replace('Launch', 'Release');
  await page.route('**/api/file', async (route) => {
    if (route.request().method() === 'PUT') writeFileSync(PLAN, theirs);
    await route.fallback();
  });
  await editPlan(page, id, ' Then rest.');
  const end = banner(page).getByRole('button', { name: 'End review' });
  await end.click();

  const ask = page.getByRole('alertdialog', { name: "review-edits-plan.md didn't save" });
  await expect(ask).toContainText(
    "If you end the review now, the agent won't see your latest changes to this file.",
  );
  const keep = ask.getByRole('button', { name: 'Keep reviewing' });
  await expect(keep).toBeFocused();
  await keep.click();
  await expect(ask).toBeHidden();
  await expect(end).toBeEnabled();
  const session = await (await request.get(`/api/review-sessions/${id}`)).json();
  expect(session).toMatchObject({ status: 'open' });

  await page.unroute('**/api/file');
  await page.getByRole('button', { name: 'Keep my edits' }).click();
  const waiting = request.get(`/api/review-sessions/${id}/wait?timeout=20`);
  await end.click();
  expect(await (await waiting).json()).toEqual({ status: 'done', editedFiles: [PLAN] });
  expect(readFileSync(PLAN, 'utf-8')).toContain('Ship in Q2. Then rest.');
});

test('End anyway ends a review whose file will not save', async ({ page, request }) => {
  const id = await openReview(request, PLAN);
  await page.route('**/api/file', async (route) => {
    if (route.request().method() !== 'PUT') return route.fallback();
    await route.fulfill({ status: 500, json: { error: 'Disk full' } });
  });
  await editPlan(page, id, ' Then rest.');
  const waiting = request.get(`/api/review-sessions/${id}/wait?timeout=20`);
  await banner(page).getByRole('button', { name: 'End review' }).click();
  await page.getByRole('button', { name: 'End anyway' }).click();

  // The edit is not on disk, so the agent is told of none, only that it may
  // not have everything.
  expect(await (await waiting).json()).toEqual({ status: 'done', leftUnsent: true });
  await expect(banner(page)).toBeHidden();
  expect(readFileSync(PLAN, 'utf-8')).toBe(PLAN_TEXT);
  // It is still in the page, not thrown away with the review.
  await expect(page.locator('[data-live-editor]')).toContainText('Then rest.');
});

test('the row follows the open file, and the other review waits behind +1', async ({
  page,
  request,
}) => {
  await openReview(request, PLAN);
  await openReview(request, NOTES);
  await page.goto(`/?file=${encodeURIComponent(PLAN)}`);
  await expect(banner(page)).toContainText('review-edits-plan.md', { timeout: 12_000 });
  await page.locator('button[title="Open file"]').click();
  await page.getByPlaceholder('File path or name...').fill(NOTES);
  await page.getByPlaceholder('File path or name...').press('Enter');

  // Neither review needs the reader more: only the open file decides.
  await expect(banner(page)).toContainText('review-edits-notes.md', { timeout: 12_000 });
  await expect(banner(page).getByRole('button', { name: 'Other reviews' })).toHaveText('+1');
  await page
    .locator('[data-doc-strip]')
    .locator('button', { hasText: 'review-edits-plan.md' })
    .first()
    .click();
  await expect(banner(page)).toContainText('review-edits-plan.md');
  await expect(banner(page)).not.toContainText('review-edits-notes.md');
});

test('Escape in the Other reviews list closes it and keeps the selected text (#249)', async ({
  page,
  request,
}) => {
  await openReview(request, PLAN);
  await openReview(request, NOTES);
  await page.goto(`/?file=${encodeURIComponent(NOTES)}`);
  await expect(banner(page)).toContainText('review-edits-notes.md', { timeout: 12_000 });
  await page.locator('button[title="Open file"]').click();
  await page.getByPlaceholder('File path or name...').fill(PLAN);
  await page.getByPlaceholder('File path or name...').press('Enter');
  await expect(banner(page)).toContainText('review-edits-plan.md');
  await page.locator('.prose p', { hasText: 'Ship in Q2.' }).dblclick({ position: { x: 8, y: 8 } });
  const comment = page.getByRole('button', { name: 'Comment', exact: true });
  await expect(comment).toBeVisible();
  // By keyboard: a click elsewhere would drop the selection by itself.
  await banner(page).getByRole('button', { name: 'Other reviews' }).press('Enter');
  const list = page.getByRole('dialog', { name: 'Other reviews' });
  await expect(list).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(list).toHaveCount(0);
  await expect(comment).toBeVisible();
  // The next one is the page's own again.
  await page.keyboard.press('Escape');
  await expect(comment).toHaveCount(0);
});
