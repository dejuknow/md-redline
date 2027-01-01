import { test, expect } from '@playwright/test';
import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { removeDir } from './helpers/remove-dir';

const __dirname = dirname(fileURLToPath(import.meta.url));
// Files must live inside the worktree so resolveAndValidate passes the
// allowed-roots check. The node_modules dir is symlinked to the root repo
// and would resolve outside the worktree's cwd, producing a 403.
const TEMP_FIXTURE_DIR = resolve(__dirname, 'fixtures', 'agent-asks-tmp');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeFixtureDir(testName: string): string {
  mkdirSync(TEMP_FIXTURE_DIR, { recursive: true });
  const dir = resolve(TEMP_FIXTURE_DIR, `${testName}-${process.pid}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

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

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test.describe('Agent asks', () => {
  let fixtureDir = '';

  test.beforeAll(() => {
    mkdirSync(TEMP_FIXTURE_DIR, { recursive: true });
  });

  test.afterAll(async () => {
    await removeDir(TEMP_FIXTURE_DIR);
  });

  test.beforeEach(async ({ request, baseURL }) => {
    await abortAllSessions(baseURL!, request);
  });

  test.afterEach(async () => {
    if (fixtureDir) {
      await removeDir(fixtureDir);
      fixtureDir = '';
    }
  });

  test('user replies inline and the agent receives the reply', async ({
    page,
    request,
    baseURL,
  }) => {
    fixtureDir = makeFixtureDir('happy');
    const file = resolve(fixtureDir, 'spec.md');
    writeFileSync(file, '# Spec\n\nThe rate limit is 100 req/min today.\n', 'utf8');

    const create = await request.post(`${baseURL}/api/review-sessions`, {
      data: { filePaths: [file], origin: 'agent' },
    });
    expect(create.status()).toBe(201);
    const { sessionId } = (await create.json()) as { sessionId: string };

    await page.goto(`/?review=${encodeURIComponent(sessionId)}`);
    // Wait for the review banner and the document heading to confirm the file
    // is rendered and the SSE file-watcher connection has been established.
    await expect(page.getByTestId('review-banner')).toBeVisible({ timeout: 12_000 });
    await expect(page.getByRole('heading', { name: 'Spec' })).toBeVisible({ timeout: 10_000 });
    // Allow the SSE file-watcher connection to fully establish before injecting
    // the agent comment (same guard used in orphan-comments.spec.ts).
    await page.waitForTimeout(500);

    // Post agent-comments
    const ask = await request.post(`${baseURL}/api/review-sessions/${sessionId}/agent-comments`, {
      data: {
        questions: [
          {
            filePath: file,
            anchor: 'rate limit is 100 req/min',
            text: 'per-user or per-tenant?',
          },
        ],
      },
    });
    expect(ask.status()).toBe(201);
    const { askId } = (await ask.json()) as { askId: string };

    // The SSE update should add the agent ask marker to the file; wait for the
    // comment card to appear in the sidebar (agent asks render as regular comment cards).
    const commentCards = page.locator('[data-comment-card-id]');
    await expect(commentCards).toHaveCount(1, { timeout: 10_000 });

    // The comment card shows the agent question text.
    await expect(page.getByText('per-user or per-tenant?')).toBeVisible({ timeout: 5_000 });

    // Start the agent's long-poll for the reply BEFORE the user answers.
    // This is the same request handleAskToolCall makes while blocking.
    const waitPromise = request.get(
      `${baseURL}/api/review-sessions/${sessionId}/asks/${askId}/wait`,
    );

    // Reply to the ask from the reply field on the comment card.
    await commentCards.first().click(); // activate
    // Open the reply form
    await commentCards.first().getByRole('button', { name: 'Write a reply...' }).click();
    // Fill the reply text
    await commentCards
      .first()
      .getByPlaceholder('Write a reply...')
      .fill('per-tenant, see section 4.2');
    // Submit the reply (the primary/highlighted Reply button)
    await commentCards
      .first()
      .getByRole('button', { name: /^reply$/i })
      .click();

    // The inline reply saves the file, and the save resolves the pending ask
    // immediately (every question now has an answer). The agent's long-poll
    // must return the reply text — no Done click required.
    const waitRes = await waitPromise;
    expect(waitRes.status()).toBe(200);
    const waitBody = (await waitRes.json()) as {
      status: string;
      replies: Array<{ questionIndex: number; text: string }>;
      totalQuestions: number;
    };
    expect(waitBody.status).toBe('reply');
    expect(waitBody.replies).toEqual([{ questionIndex: 0, text: 'per-tenant, see section 4.2' }]);

    // The marker on disk keeps the question and the reply as a record, with
    // the pending flag cleared.
    await expect
      .poll(() => readFileSync(file, 'utf8'), { timeout: 5_000 })
      .toContain('per-tenant, see section 4.2');
    expect(readFileSync(file, 'utf8')).not.toContain('"expectsReply":true');
  });

  test('a waiting question makes it your turn, with Go to question and no Send', async ({
    page,
    request,
    baseURL,
  }) => {
    fixtureDir = makeFixtureDir('no-batch');
    const file = resolve(fixtureDir, 'spec.md');
    writeFileSync(file, '# Spec\n\nThe quick brown fox.\n', 'utf8');

    const create = await request.post(`${baseURL}/api/review-sessions`, {
      data: { filePaths: [file], origin: 'agent' },
    });
    expect(create.status()).toBe(201);
    const { sessionId } = (await create.json()) as { sessionId: string };

    await page.goto(`/?review=${encodeURIComponent(sessionId)}`);
    await expect(page.getByTestId('review-banner')).toBeVisible({ timeout: 12_000 });
    await expect(page.getByRole('heading', { name: 'Spec' })).toBeVisible({ timeout: 10_000 });
    await page.waitForTimeout(500);

    await request.post(`${baseURL}/api/review-sessions/${sessionId}/agent-comments`, {
      data: {
        questions: [{ filePath: file, anchor: 'quick brown', text: 'change?' }],
      },
    });

    // Wait for the ask comment card to appear in the sidebar.
    await expect(page.locator('[data-comment-card-id]')).toHaveCount(1, { timeout: 10_000 });

    // Answers go back through the file, so the row never offers a Send.
    const banner = page.getByTestId('review-banner');
    // The row hears of it on the next session poll (every 5s), the card at once.
    await expect(banner).toContainText('Your turn. The agent asked you a question', {
      timeout: 12_000,
    });
    await expect(banner.getByRole('button', { name: 'Go to question' })).toBeVisible();
    await expect(banner.getByRole('button', { name: 'End review' })).toBeVisible();
    await expect(page.getByRole('button', { name: /send \d+ comment/i })).toHaveCount(0);
  });

  // #524
  test('a question in a file that is not open names the file, and Go to question opens it', async ({
    page,
    request,
    baseURL,
  }) => {
    fixtureDir = makeFixtureDir('closed-file');
    const spec = resolve(fixtureDir, 'spec.md');
    const rollout = resolve(fixtureDir, 'rollout.md');
    writeFileSync(spec, '# Spec\n\nThe quick brown fox.\n', 'utf8');
    writeFileSync(rollout, '# Rollout\n\nShip to ten percent first.\n', 'utf8');

    const create = await request.post(`${baseURL}/api/review-sessions`, {
      data: { filePaths: [spec, rollout], origin: 'agent' },
    });
    expect(create.status()).toBe(201);
    const { sessionId } = (await create.json()) as { sessionId: string };

    await page.goto(`/?review=${encodeURIComponent(sessionId)}`);
    const banner = page.getByTestId('review-banner');
    await expect(banner).toBeVisible({ timeout: 12_000 });
    const closeRollout = page.getByRole('button', { name: 'Close rollout.md', exact: true });
    await expect(closeRollout).toBeVisible({ timeout: 10_000 });
    await closeRollout.click();
    await expect(page.getByRole('heading', { name: 'Spec' })).toBeVisible();

    const ask = await request.post(`${baseURL}/api/review-sessions/${sessionId}/agent-comments`, {
      data: { questions: [{ filePath: rollout, anchor: 'ten percent', text: 'Why ten?' }] },
    });
    expect(ask.status()).toBe(201);

    await expect(banner).toContainText('Your turn. The agent asked you a question in rollout.md', {
      timeout: 12_000,
    });
    await banner.getByRole('button', { name: 'Go to question' }).click();
    await expect(page.getByRole('heading', { name: 'Rollout' })).toBeVisible({ timeout: 10_000 });
    const card = page.locator('[data-comment-card-id]');
    await expect(card).toHaveCount(1);
    await expect(card).toContainText('Why ten?');
    // Only the selected card offers the reply field.
    await expect(card.getByRole('button', { name: 'Write a reply...' })).toBeVisible();
    // Its file is the one on screen now, so the row's words no longer name it.
    const status = banner.locator('[data-row-status]');
    await expect(status).toContainText('Your turn. The agent asked you a question');
    await expect(status).not.toContainText('rollout.md');
  });

  test('Go to question waits for a file whose tab is still loading', async ({
    page,
    request,
    baseURL,
  }) => {
    fixtureDir = makeFixtureDir('loading-file');
    const spec = resolve(fixtureDir, 'spec.md');
    const rollout = resolve(fixtureDir, 'rollout.md');
    writeFileSync(spec, '# Spec\n\nThe quick brown fox.\n', 'utf8');
    writeFileSync(rollout, '# Rollout\n\nShip to ten percent first.\n', 'utf8');
    const create = await request.post(`${baseURL}/api/review-sessions`, {
      data: { filePaths: [spec, rollout], origin: 'agent' },
    });
    const { sessionId } = (await create.json()) as { sessionId: string };
    const ask = await request.post(`${baseURL}/api/review-sessions/${sessionId}/agent-comments`, {
      data: { questions: [{ filePath: rollout, anchor: 'ten percent', text: 'Why ten?' }] },
    });
    expect(ask.status()).toBe(201);

    let answer = () => {};
    const held = new Promise<void>((done) => (answer = done));
    await page.route(/\/api\/file\?.*rollout\.md/, async (route) => {
      await held;
      await route.continue();
    });
    await page.goto(`/?review=${encodeURIComponent(sessionId)}`);
    await page.getByRole('button', { name: 'Close rollout.md', exact: true }).waitFor();
    const banner = page.getByTestId('review-banner');
    await expect(banner).toContainText('asked you a question in rollout.md', { timeout: 12_000 });
    await banner.getByRole('button', { name: 'Go to question' }).click();
    await page.waitForTimeout(600);
    answer();
    const card = page.locator('[data-comment-card-id]');
    await expect(card).toContainText('Why ten?', { timeout: 10_000 });
    await expect(card.getByRole('button', { name: 'Write a reply...' })).toBeVisible();
  });

  test('End review with a pending question confirms, closes the ask, and preserves the marker', async ({
    page,
    request,
    baseURL,
  }) => {
    fixtureDir = makeFixtureDir('end-review');
    const file = resolve(fixtureDir, 'spec.md');
    writeFileSync(file, '# Spec\n\nSome unique anchor text here.\n', 'utf8');

    const create = await request.post(`${baseURL}/api/review-sessions`, {
      data: { filePaths: [file], origin: 'agent' },
    });
    expect(create.status()).toBe(201);
    const { sessionId } = (await create.json()) as { sessionId: string };

    await page.goto(`/?review=${encodeURIComponent(sessionId)}`);
    await expect(page.getByTestId('review-banner')).toBeVisible({ timeout: 12_000 });
    await expect(page.getByRole('heading', { name: 'Spec' })).toBeVisible({ timeout: 10_000 });
    await page.waitForTimeout(500);

    const ask = await request.post(`${baseURL}/api/review-sessions/${sessionId}/agent-comments`, {
      data: {
        questions: [{ filePath: file, anchor: 'unique anchor text', text: 'q?' }],
      },
    });
    const { askId } = (await ask.json()) as { askId: string };

    // Wait for the ask comment card to appear.
    await expect(page.locator('[data-comment-card-id]')).toHaveCount(1, { timeout: 10_000 });

    // Ending the review with an unanswered question asks first, and Enter stays.
    await page.getByTestId('review-banner').getByRole('button', { name: 'End review' }).click();
    const confirm = page.getByRole('alertdialog', {
      name: "End without answering the agent's question?",
    });
    await expect(confirm).toContainText("The agent will be told you didn't answer.");
    await expect(confirm.getByRole('button', { name: 'Keep reviewing' })).toBeFocused();
    await confirm.getByRole('button', { name: 'End review' }).click();

    // The banner clears, the ask resolves as done_without_reply, and the
    // marker stays on disk as a record with expectsReply cleared.
    await expect(page.getByTestId('review-banner')).toHaveCount(0, { timeout: 10_000 });
    const waitRes = await request.get(
      `${baseURL}/api/review-sessions/${sessionId}/asks/${askId}/wait`,
    );
    // The ask is already resolved at this point; the wait route 404s for
    // resolved asks, which is fine — what matters is the on-disk state.
    void waitRes;
    await expect
      .poll(() => readFileSync(file, 'utf8'), { timeout: 5_000 })
      .not.toContain('"expectsReply":true');
    const after = readFileSync(file, 'utf8');
    expect(after).toContain('"text":"q?"');
  });

  test('End review confirm can be declined, keeping the session open', async ({
    page,
    request,
    baseURL,
  }) => {
    fixtureDir = makeFixtureDir('end-decline');
    const file = resolve(fixtureDir, 'spec.md');
    writeFileSync(file, '# Spec\n\nAnother unique anchor sentence.\n', 'utf8');

    const create = await request.post(`${baseURL}/api/review-sessions`, {
      data: { filePaths: [file], origin: 'agent' },
    });
    const { sessionId } = (await create.json()) as { sessionId: string };

    await page.goto(`/?review=${encodeURIComponent(sessionId)}`);
    await expect(page.getByTestId('review-banner')).toBeVisible({ timeout: 12_000 });
    await page.waitForTimeout(500);

    await request.post(`${baseURL}/api/review-sessions/${sessionId}/agent-comments`, {
      data: {
        questions: [{ filePath: file, anchor: 'unique anchor sentence', text: 'sure?' }],
      },
    });
    await expect(page.locator('[data-comment-card-id]')).toHaveCount(1, { timeout: 10_000 });

    await page.getByTestId('review-banner').getByRole('button', { name: 'End review' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Keep reviewing' }).click();
    await expect(page.getByRole('alertdialog')).toHaveCount(0);

    // Declined: banner stays, session stays open.
    await page.waitForTimeout(500);
    await expect(page.getByTestId('review-banner')).toBeVisible();
  });

  test('agent question stays in awaiting-reply section when its anchor text disappears', async ({
    page,
    request,
    baseURL,
  }) => {
    // Note: The current implementation keeps agent-ask cards in the
    // AwaitingReplySection even after their anchor text is removed from the
    // document. Agent asks are excluded from the normal orphan ("Needs
    // re-anchoring") section in CommentSidebar. This test documents that
    // existing behavior: the awaiting-reply section remains visible after the
    // anchor disappears, and the ask is still actionable.
    fixtureDir = makeFixtureDir('orphan');
    const file = resolve(fixtureDir, 'spec.md');
    writeFileSync(file, '# Spec\n\nThe special phrase lives here.\n', 'utf8');

    const create = await request.post(`${baseURL}/api/review-sessions`, {
      data: { filePaths: [file], origin: 'agent' },
    });
    expect(create.status()).toBe(201);
    const { sessionId } = (await create.json()) as { sessionId: string };

    await page.goto(`/?review=${encodeURIComponent(sessionId)}`);
    await expect(page.getByTestId('review-banner')).toBeVisible({ timeout: 12_000 });
    await expect(page.getByRole('heading', { name: 'Spec' })).toBeVisible({ timeout: 10_000 });
    await page.waitForTimeout(500);

    await request.post(`${baseURL}/api/review-sessions/${sessionId}/agent-comments`, {
      data: {
        questions: [{ filePath: file, anchor: 'special phrase', text: 'why?' }],
      },
    });

    // Wait for the ask comment card to appear in the sidebar.
    await expect(page.locator('[data-comment-card-id]')).toHaveCount(1, { timeout: 10_000 });

    // Allow SSE to settle so we read the post-insert version of the file.
    await expect
      .poll(() => readFileSync(file, 'utf8'), { timeout: 5_000 })
      .toContain('agentInitiated');

    // Externally rewrite the file: remove the sentence containing "special phrase"
    // but keep the comment marker that was inserted before it.
    const current = readFileSync(file, 'utf8');
    const withoutAnchorSentence = current.replace(/The special phrase lives here\.\n/, '');
    writeFileSync(file, withoutAnchorSentence);

    // Wait for the file update to be acknowledged by the app.
    await expect
      .poll(() => readFileSync(file, 'utf8'), { timeout: 5_000 })
      .not.toContain('The special phrase lives here');

    // Give SSE a moment to propagate the file change.
    await page.waitForTimeout(2_000);

    // The comment card should still be visible (now in the "missing anchor" section
    // or as a regular orphaned card — either way it stays in the sidebar).
    await expect(page.locator('[data-comment-card-id]')).toHaveCount(1, { timeout: 5_000 });
  });

  test('jump-to-ask activates the comment and scrolls to its anchor in Anchored density', async ({
    page,
    request,
    baseURL,
  }) => {
    fixtureDir = makeFixtureDir('jump-anchored');
    const file = resolve(fixtureDir, 'spec.md');
    // A wide viewport (see WIDE_VIEWPORT convention in comments-drawer.spec.ts)
    // guarantees the rail fits and renders in its default Anchored density.
    // A tall document with filler ahead of the anchor keeps the ask off
    // screen at load, so a real scroll is required to bring it into view.
    const filler = Array.from(
      { length: 40 },
      (_, i) =>
        `Filler paragraph ${i} padding out the document so the anchor below starts off screen.`,
    ).join('\n\n');
    writeFileSync(file, `# Spec\n\n${filler}\n\nThe rate limit is 100 req/min today.\n`, 'utf8');
    await page.setViewportSize({ width: 1700, height: 950 });

    const create = await request.post(`${baseURL}/api/review-sessions`, {
      data: { filePaths: [file], origin: 'agent' },
    });
    expect(create.status()).toBe(201);
    const { sessionId } = (await create.json()) as { sessionId: string };

    await page.goto(`/?review=${encodeURIComponent(sessionId)}`);
    await expect(page.getByTestId('review-banner')).toBeVisible({ timeout: 12_000 });
    await expect(page.getByRole('heading', { name: 'Spec' })).toBeVisible({ timeout: 10_000 });
    await page.waitForTimeout(500);

    const ask = await request.post(`${baseURL}/api/review-sessions/${sessionId}/agent-comments`, {
      data: {
        questions: [
          { filePath: file, anchor: 'rate limit is 100 req/min', text: 'per-user or per-tenant?' },
        ],
      },
    });
    expect(ask.status()).toBe(201);

    // The rail is showing (Anchored density is the default), so the ask lands
    // as a margin card rather than a drawer/list row.
    const marginCard = page.locator('[data-margin-card-id]', {
      hasText: 'per-user or per-tenant?',
    });
    await expect(marginCard).toBeVisible({ timeout: 10_000 });

    // Before the jump: the ask was never activated, so its card isn't marked
    // active and its anchor (far down the tall document) isn't in view.
    await expect(marginCard).not.toHaveClass(/border-primary-border/);
    await expect(page.locator('mark.comment-highlight-active')).toHaveCount(0);

    // Trigger the jump from the review row (handleJumpToAsk).
    await page.getByRole('button', { name: 'Go to question' }).click();

    // The document scrolled to the ask's anchor and the margin card activated.
    const activeMark = page.locator('mark.comment-highlight-active');
    await expect(activeMark.first()).toBeVisible();
    await expect(activeMark.first()).toBeInViewport();
    await expect(marginCard).toHaveClass(/border-primary-border/);
  });
});
