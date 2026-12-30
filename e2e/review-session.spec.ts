import { test, expect } from '@playwright/test';
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'fs';
import { resolve, dirname, basename } from 'path';
import { fileURLToPath } from 'url';
import { clickCardAction, getCard } from './helpers/comments';
import { removeDir } from './helpers/remove-dir';

const __dirname = dirname(fileURLToPath(import.meta.url));

// Use a fixture file inside the worktree so it's within the server's allowed
// roots (the cwd root). Files in /tmp are outside allowed roots and cannot be
// granted access via /api/grant-access.
const FIXTURE_PATH = resolve(__dirname, 'fixtures/review-session-fixture.md');
const FIXTURE_CONTENT =
  '# Review Session Fixture\n\nThis file is used by the review-session E2E tests.\n\n<!-- @comment{"id":"e2e-c1","anchor":"Fixture","text":"Test comment for E2E","author":"e2e-test","replies":[]} -->Fixture paragraph.\n';
const FIXTURE_BASENAME = basename(FIXTURE_PATH);

test.beforeAll(() => {
  writeFileSync(FIXTURE_PATH, FIXTURE_CONTENT);
});

test.afterAll(() => {
  if (existsSync(FIXTURE_PATH)) {
    unlinkSync(FIXTURE_PATH);
  }
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Abort every open session so retries don't see stale sessions from a prior run. */
async function abortAllSessions(
  baseURL: string,
  request: import('@playwright/test').APIRequestContext,
) {
  const res = await request.get(`${baseURL}/api/review-sessions`);
  if (!res.ok()) return;
  const { sessions } = (await res.json()) as { sessions: { id: string; status: string }[] };
  for (const s of sessions.filter((s) => s.status === 'open')) {
    await request.post(`${baseURL}/api/review-sessions/${s.id}/abort`, {
      headers: { 'content-type': 'application/json' },
    });
  }
}

async function createSession(
  baseURL: string,
  request: import('@playwright/test').APIRequestContext,
): Promise<string> {
  const res = await request.post(`${baseURL}/api/review-sessions`, {
    data: { filePaths: [FIXTURE_PATH], enableResolve: false },
  });
  expect(res.status()).toBe(201);
  const body = (await res.json()) as { sessionId: string };
  return body.sessionId;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test.describe('Review session banner', () => {
  // Clean up stale sessions from prior runs/retries so each test starts with a single session.
  test.beforeEach(async ({ request, baseURL }) => {
    await abortAllSessions(baseURL!, request);
  });

  test('End review with an unsent comment asks, and Send and end hands it over', async ({
    page,
    request,
    baseURL,
  }) => {
    const sessionId = await createSession(baseURL!, request);
    await page.goto(`/?review=${encodeURIComponent(sessionId)}`);

    const banner = page.getByTestId('review-banner');
    await expect(banner).toBeVisible({ timeout: 12_000 });
    await expect(banner).toContainText(`Your turn. Review ${FIXTURE_BASENAME}`);
    await expect(banner.getByRole('button', { name: 'Send 1 comment' })).toBeEnabled({
      timeout: 10_000,
    });

    const waitPromise = request.get(`${baseURL}/api/review-sessions/${sessionId}/wait`);

    await banner.getByRole('button', { name: 'End review' }).click();
    const ask = page.getByRole('alertdialog', { name: 'Send your comment before ending?' });
    const sendAndEnd = ask.getByRole('button', { name: 'Send and end' });
    await expect(sendAndEnd).toBeFocused();

    // Keep reviewing changes nothing.
    await ask.getByRole('button', { name: 'Keep reviewing' }).click();
    await expect(ask).toBeHidden();
    await expect(banner.getByRole('button', { name: 'Send 1 comment' })).toBeEnabled();

    await banner.getByRole('button', { name: 'End review' }).click();
    await sendAndEnd.click();
    await expect(page.getByText('Sent 1 comment and ended the review')).toBeVisible();
    await expect(banner).toBeHidden();
    // The card keeps saying where the comment went.
    await expect(page.locator('[data-given="sent"]')).toHaveText('Sent');

    const waitRes = await waitPromise;
    expect(waitRes.status()).toBe(200);
    const waitBody = (await waitRes.json()) as { status: string; prompt?: string };
    expect(waitBody.status).toBe('done');
    expect(typeof waitBody.prompt).toBe('string');
    expect(waitBody.prompt).toContain(FIXTURE_PATH);
  });

  test('End without sending ends the review and tells the agent comments were left', async ({
    page,
    request,
    baseURL,
  }) => {
    const sessionId = await createSession(baseURL!, request);

    await page.goto(`/?review=${encodeURIComponent(sessionId)}`);

    const banner = page.getByTestId('review-banner');
    await expect(banner).toBeVisible({ timeout: 12_000 });

    await expect(banner.getByRole('button', { name: 'Send 1 comment' })).toBeEnabled({
      timeout: 10_000,
    });

    // Start the /wait long-poll before ending the review, to avoid a race.
    const waitPromise = request.get(`${baseURL}/api/review-sessions/${sessionId}/wait`);

    await banner.getByRole('button', { name: 'End review' }).click();
    await page
      .getByRole('alertdialog')
      .getByRole('button', { name: 'End without sending' })
      .click();
    await expect(banner).toBeHidden();

    const waitRes = await waitPromise;
    expect(waitRes.status()).toBe(200);
    expect(await waitRes.json()).toEqual({ status: 'done', leftUnsent: true });
    // Nothing went out, so the card says nothing, and Hand off has it.
    await expect(page.locator('[data-given]')).toHaveCount(0);
    await expect(page.getByTestId('handoff-button')).toContainText('1');
  });

  test('batched review: a send passes the turn to the agent, End review closes it', async ({
    page,
    request,
    baseURL,
  }) => {
    const sessionId = await createSession(baseURL!, request);
    await page.goto(`/?review=${encodeURIComponent(sessionId)}`);

    const banner = page.getByTestId('review-banner');
    await expect(banner).toBeVisible({ timeout: 12_000 });

    // Wait for the file to load (Send N comments button should be enabled once files are ready)
    const batchButton = banner.getByRole('button', { name: /Send \d+ comments?/i });
    await expect(batchButton).toBeEnabled({ timeout: 10_000 });

    // Start /wait long-poll, then click Send batch
    const waitPromise = request.get(`${baseURL}/api/review-sessions/${sessionId}/wait`);
    await batchButton.click();

    const batchResponse = await waitPromise;
    expect(batchResponse.status()).toBe(200);
    const batchBody = (await batchResponse.json()) as { status: string };
    expect(batchBody.status).toBe('batch');

    // The agent has it now, and there is nothing to send again.
    await expect(banner).toContainText("The agent's turn. You sent 1 comment");
    await expect(page.locator('[data-given="sent"]')).toHaveText('Sent');
    await expect(banner.getByRole('button', { name: /^Send/ })).toHaveCount(0);

    // The agent comes back for more.
    const waitPromise2 = request.get(`${baseURL}/api/review-sessions/${sessionId}/wait`);
    await expect(banner).toContainText('Your turn. The agent is ready for more feedback', {
      timeout: 12_000,
    });

    // Nothing is left unsent, so ending it asks nothing.
    await banner.getByRole('button', { name: 'End review' }).click();

    const finishResponse = await waitPromise2;
    expect(finishResponse.status()).toBe(200);
    const finishBody = (await finishResponse.json()) as { status: string };
    expect(finishBody.status).toBe('done');
  });

  test('a comment reworded after it was sent can be sent again', async ({
    page,
    request,
    baseURL,
  }) => {
    writeFileSync(FIXTURE_PATH, FIXTURE_CONTENT);
    const sessionId = await createSession(baseURL!, request);
    const wait = () => request.get(`${baseURL}/api/review-sessions/${sessionId}/wait`);
    const first = wait();
    await page.goto(`/?review=${encodeURIComponent(sessionId)}`);
    const banner = page.getByTestId('review-banner');
    const send = banner.getByRole('button', { name: 'Send 1 comment' });
    const mark = page.locator('[data-given="sent"]');
    await send.click({ timeout: 12_000 });
    await first;
    await expect(mark).toHaveText('Sent');
    await expect(send).toHaveCount(0);

    const reword = async (from: string, to: string) => {
      await clickCardAction(page, from, 'Edit');
      await page.locator('.group.rounded-lg textarea').first().fill(to);
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await expect(getCard(page, to)).toBeVisible();
    };
    await reword('Test comment for E2E', 'Say what the fixture is for');
    await expect(mark).toHaveCount(0);

    const second = wait();
    await expect(send).toBeEnabled({ timeout: 12_000 });
    await send.click();
    expect(((await (await second).json()) as { status: string }).status).toBe('batch');
    await expect(mark).toHaveText('Sent');
    await expect(send).toHaveCount(0);

    // Back to the first wording: the agent has the other one now.
    await reword('Say what the fixture is for', 'Test comment for E2E');
    await expect(mark).toHaveCount(0);
    const third = wait();
    await expect(send).toBeEnabled({ timeout: 12_000 });
    await send.click();
    await third;
    await expect(mark).toHaveText('Sent');
  });

  test("review session navigates the Explorer to the file's parent directory", async ({
    page,
    request,
    baseURL,
  }) => {
    const sessionId = await createSession(baseURL!, request);
    await page.goto(`/?review=${encodeURIComponent(sessionId)}`);

    // Wait for the review banner so we know the review flow has executed.
    await expect(page.getByTestId('review-banner')).toBeVisible({ timeout: 12_000 });

    // The Explorer is visible by default and should have navigated to the
    // fixture's parent directory, listing the fixture file as a sibling entry.
    // Scope to the Explorer's file-row styling to disambiguate from the tab
    // button, which also uses the file path as its title.
    await expect(page.locator(`button.w-full.text-left[title="${FIXTURE_PATH}"]`)).toBeVisible({
      timeout: 5_000,
    });
  });

  test('no banner without an active session', async ({ page }) => {
    // Navigate to the app with no review param and no active session.
    await page.goto('/');

    // The hook polls /api/review-sessions every 5s starting on mount, so if
    // a banner were going to appear it would do so within the first poll
    // cycle. Playwright's expect+toHaveCount polls continuously; a generous
    // timeout gives the banner a fair chance to appear if the test ever
    // regresses, and fails fast if it does.
    await expect(page.getByTestId('review-banner')).toHaveCount(0, { timeout: 8_000 });
  });
});

test.describe('Reloading a review', () => {
  const SECOND_PATH = resolve(__dirname, 'fixtures/review-session-second.md');
  const tabFor = (page: import('@playwright/test').Page, path: string) =>
    page.locator(`[data-doc-strip] button.group[title="${path}"]`);

  test.beforeEach(async ({ request, baseURL }) => {
    await abortAllSessions(baseURL!, request);
    writeFileSync(SECOND_PATH, '# Second Review File\n\nThe second file in the session.\n');
  });

  test.afterEach(() => {
    if (existsSync(SECOND_PATH)) unlinkSync(SECOND_PATH);
  });

  test('returns to the document that was active, not the first one', async ({
    page,
    request,
    baseURL,
  }) => {
    const res = await request.post(`${baseURL}/api/review-sessions`, {
      data: { filePaths: [FIXTURE_PATH, SECOND_PATH], enableResolve: false },
    });
    expect(res.status()).toBe(201);
    const { sessionId } = (await res.json()) as { sessionId: string };

    await page.goto(`/?review=${encodeURIComponent(sessionId)}`);
    await expect(page.getByRole('heading', { name: 'Review Session Fixture' })).toBeVisible({
      timeout: 12_000,
    });
    await tabFor(page, SECOND_PATH).click();
    await expect(page.getByRole('heading', { name: 'Second Review File' })).toBeVisible();

    await page.reload();
    await expect(page.getByRole('heading', { name: 'Second Review File' })).toBeVisible({
      timeout: 12_000,
    });
    await expect(page.getByRole('heading', { name: 'Review Session Fixture' })).toHaveCount(0);
  });

  test('opens the explorer beside the document that was active', async ({
    page,
    request,
    baseURL,
  }) => {
    // The two files live in different folders, so the folder the explorer
    // lists says which of them start-up placed it beside.
    const nestedDir = resolve(__dirname, 'fixtures', `review-reload-nested-${process.pid}`);
    const nestedPath = resolve(nestedDir, 'nested.md');
    mkdirSync(nestedDir, { recursive: true });
    writeFileSync(nestedPath, '# Nested Review File\n\nIn a folder of its own.\n');
    try {
      const res = await request.post(`${baseURL}/api/review-sessions`, {
        data: { filePaths: [FIXTURE_PATH, nestedPath], enableResolve: false },
      });
      expect(res.status()).toBe(201);
      const { sessionId } = (await res.json()) as { sessionId: string };

      await page.goto(`/?review=${encodeURIComponent(sessionId)}`);
      await expect(page.getByRole('heading', { name: 'Review Session Fixture' })).toBeVisible({
        timeout: 12_000,
      });
      await tabFor(page, nestedPath).click();
      await expect(page.getByRole('heading', { name: 'Nested Review File' })).toBeVisible();

      await page.reload();
      await expect(page.getByRole('heading', { name: 'Nested Review File' })).toBeVisible({
        timeout: 12_000,
      });
      const explorerRow = (path: string) =>
        page.locator(`button.w-full.text-left[title="${path}"]`);
      await expect(explorerRow(nestedPath)).toBeVisible({ timeout: 5_000 });
      await expect(explorerRow(FIXTURE_PATH)).toHaveCount(0);
    } finally {
      await removeDir(nestedDir);
    }
  });
});

// ---------------------------------------------------------------------------
// #117: an agent adds a file to a review this tab is showing
// ---------------------------------------------------------------------------

test.describe('Adding a file to an open review', () => {
  const ADDED_PATH = resolve(__dirname, 'fixtures/review-session-added.md');
  const ADDED_BASENAME = basename(ADDED_PATH);
  // The tab bar's own element: Explorer rows carry the same title but not
  // this class, and the Explorer lists the file whether or not a tab opened.
  const tabFor = (page: import('@playwright/test').Page, path: string) =>
    page.locator(`[data-doc-strip] button.group[title="${path}"]`);

  test.beforeEach(async ({ request, baseURL }) => {
    await abortAllSessions(baseURL!, request);
    writeFileSync(ADDED_PATH, '# Added File\n\nAdded mid-review.\n');
  });

  test.afterEach(() => {
    if (existsSync(ADDED_PATH)) unlinkSync(ADDED_PATH);
  });

  test('opens the added file in the background and says who added it', async ({
    page,
    request,
    baseURL,
  }) => {
    const sessionId = await createSession(baseURL!, request);
    await page.goto(`/?review=${encodeURIComponent(sessionId)}`);
    await expect(page.getByTestId('review-banner')).toBeVisible({ timeout: 12_000 });
    await expect(tabFor(page, FIXTURE_PATH)).toBeVisible({ timeout: 5_000 });
    await expect(tabFor(page, ADDED_PATH)).toHaveCount(0);

    const add = await request.post(`${baseURL}/api/review-sessions/${sessionId}/files`, {
      data: { filePaths: [ADDED_PATH] },
    });
    expect(add.status()).toBe(200);
    expect(((await add.json()) as { added: string[] }).added).toEqual([ADDED_PATH]);

    // Picked up on the next session poll (every 5s).
    await expect(tabFor(page, ADDED_PATH)).toBeVisible({ timeout: 12_000 });
    await expect(page.getByRole('status').filter({ hasText: 'added' })).toContainText(
      `Agent added ${ADDED_BASENAME} to this review`,
    );
    // In the background: the reader stays on the file they were reading.
    await expect(page.getByRole('heading', { name: 'Review Session Fixture' })).toBeVisible();
  });

  test('a comment can be sent while another file of the review is closed', async ({
    page,
    request,
    baseURL,
  }) => {
    writeFileSync(FIXTURE_PATH, FIXTURE_CONTENT);
    const res = await request.post(`${baseURL}/api/review-sessions`, {
      data: { filePaths: [FIXTURE_PATH, ADDED_PATH], enableResolve: false },
    });
    const { sessionId } = (await res.json()) as { sessionId: string };
    const waiting = request.get(`${baseURL}/api/review-sessions/${sessionId}/wait`);
    await page.goto(`/?review=${encodeURIComponent(sessionId)}`);
    const send = page.getByTestId('review-banner').getByRole('button', { name: 'Send 1 comment' });
    await expect(send).toBeEnabled({ timeout: 12_000 });

    await tabFor(page, ADDED_PATH).click({ button: 'right' });
    await page
      .locator('.context-menu-enter')
      .getByRole('button', { name: 'Close', exact: true })
      .click();
    await expect(tabFor(page, ADDED_PATH)).toHaveCount(0);
    await expect(send).toBeEnabled();
    await send.click();
    const { status, prompt } = (await (await waiting).json()) as Record<string, string>;
    expect(status).toBe('batch');
    expect(prompt).toContain(FIXTURE_PATH);
    await expect(page.locator('[data-given="sent"]')).toHaveText('Sent');
  });
});
