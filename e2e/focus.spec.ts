import { test, expect } from '@playwright/test';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { withMod } from './helpers/shortcuts';
import { selectText } from './helpers/comments';
import { clearPersistedPreferences, setPersistedSettings } from './helpers/test-state';

const __dirname = dirname(fileURLToPath(import.meta.url));
const TEMP_FIXTURE_DIR = resolve(__dirname, 'fixtures', 'focus-tmp');

function makeFixtureDir(name: string): string {
  mkdirSync(TEMP_FIXTURE_DIR, { recursive: true });
  const dir = resolve(TEMP_FIXTURE_DIR, `${name}-${process.pid}-${Date.now()}`);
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

const DOC =
  '# Spec\n\n## 4. Pricing\n\nThe free tier is capped at 3 seats.\n\n## 5. Onboarding\n\nThe invite step is optional.\n';

test.describe('Focus', () => {
  let fixtureDir = '';
  test.beforeAll(() => mkdirSync(TEMP_FIXTURE_DIR, { recursive: true }));
  test.afterAll(() => {
    rmSync(TEMP_FIXTURE_DIR, { recursive: true, force: true });
    // The prefs file is shared across specs; leave it as the default.
    clearPersistedPreferences();
  });
  test.beforeEach(async ({ request, baseURL }) => {
    // The beta gate: decks need "Critique (beta)" on.
    setPersistedSettings({ enableFocus: true });
    await abortAllSessions(baseURL!, request);
  });
  test.afterEach(() => {
    if (fixtureDir) rmSync(fixtureDir, { recursive: true, force: true });
    fixtureDir = '';
  });

  test('a cite written in markdown is painted and its block stays undimmed', async ({
    page,
    request,
    baseURL,
  }) => {
    fixtureDir = makeFixtureDir('cite-md');
    const file = resolve(fixtureDir, 'spec.md');
    writeFileSync(
      file,
      '# Spec\n\n## 4. Pricing\n\nThe free tier is capped at 3 seats.\n\n## 5. Onboarding\n\nThe **invite step** is optional.\n',
      'utf8',
    );
    const create = await request.post(`${baseURL}/api/review-sessions`, {
      data: { filePaths: [file], origin: 'agent' },
    });
    const { sessionId } = (await create.json()) as { sessionId: string };
    const focus = await request.post(`${baseURL}/api/review-sessions/${sessionId}/focus`, {
      data: {
        filePath: file,
        author: 'Claude',
        decisions: [
          {
            anchor: 'capped at 3 seats',
            question: 'Cap at 3?',
            why: 'Only lever.',
            stakes: 'blocks',
            options: [{ label: 'Keep' }, { label: 'Raise' }],
            cites: [{ anchor: 'The **invite step** is optional', note: 'day-1 invites' }],
          },
        ],
      },
    });
    expect(focus.status()).toBe(201);

    await page.goto(`/?review=${encodeURIComponent(sessionId)}`);
    await expect(page.getByRole('heading', { name: 'Cap at 3?' })).toBeVisible({
      timeout: 15_000,
    });
    // Found in the rendered text (the chip is not flagged as missing).
    await expect(page.getByRole('button', { name: 'day-1 invites' })).toBeEnabled();
    const pane = page.locator('[data-focus-doc-pane]');
    await expect(pane.locator('p', { hasText: 'The invite step is optional.' })).not.toHaveClass(
      /focus-dim/,
    );
    await expect(pane.locator('p', { hasText: 'free tier' })).not.toHaveClass(/focus-dim/);
    await expect(pane.locator('h2', { hasText: '5. Onboarding' })).toHaveClass(/focus-dim/);
  });

  test('a deck is answered card by card and sent back as one batch', async ({
    page,
    request,
    baseURL,
  }) => {
    fixtureDir = makeFixtureDir('deck');
    const file = resolve(fixtureDir, 'spec.md');
    writeFileSync(file, DOC, 'utf8');

    const create = await request.post(`${baseURL}/api/review-sessions`, {
      data: { filePaths: [file], origin: 'agent' },
    });
    expect(create.status()).toBe(201);
    const { sessionId } = (await create.json()) as { sessionId: string };

    const focus = await request.post(`${baseURL}/api/review-sessions/${sessionId}/focus`, {
      data: {
        filePath: file,
        author: 'Claude',
        decisions: [
          {
            anchor: 'capped at 3 seats',
            question: 'Cap at 3?',
            why: 'Only lever.',
            stakes: 'blocks',
            options: [{ label: 'Keep' }, { label: 'Raise' }],
            suggested: 0,
            unless: 'Seats stop mattering.',
            cites: [{ anchor: 'invite step is optional', note: 'day-1 invites' }],
          },
          {
            anchor: 'invite step is optional',
            question: 'Require invites?',
            why: 'Seeds teams.',
            stakes: 'shapes',
            options: [{ label: 'Optional' }, { label: 'Required' }],
          },
          {
            anchor: 'Spec',
            question: 'Rename the doc?',
            why: 'Cosmetic.',
            stakes: 'minor',
            options: [{ label: 'No' }, { label: 'Yes' }],
          },
        ],
      },
    });
    expect(focus.status()).toBe(201);
    const { askId } = (await focus.json()) as { askId: string };
    const waitPromise = request.get(
      `${baseURL}/api/review-sessions/${sessionId}/asks/${askId}/wait`,
    );

    await page.goto(`/?review=${encodeURIComponent(sessionId)}`);
    const deck = page.locator('[data-focus-deck]');
    await expect(deck).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('heading', { name: 'Cap at 3?' })).toBeVisible();
    await expect(page.getByText('Decision 1 of 3 · §4. Pricing')).toBeVisible();
    await expect(page.locator('[data-focus-doc-pane] mark.comment-highlight-active')).toBeVisible();
    await expect(page.getByRole('button', { name: 'day-1 invites' })).toBeVisible();

    await page.keyboard.press('2');
    await expect(page.getByRole('radio', { name: /Raise/ })).toBeChecked();
    await expect(page.getByRole('heading', { name: 'Cap at 3?' })).toBeVisible();
    await page.getByRole('button', { name: 'Next' }).click();

    await expect(page.getByRole('heading', { name: 'Require invites?' })).toBeVisible();
    await page.keyboard.press('a');
    await page.locator('[data-decision-note]').fill('why optional at all?');
    await page.getByRole('radio', { name: 'Ask before deciding' }).click();
    await page.getByRole('button', { name: 'Next' }).click();

    await expect(page.getByRole('heading', { name: 'Rename the doc?' })).toBeVisible();
    await page.keyboard.press('s');
    await expect(page.locator('[data-focus-summary]')).toBeVisible();
    await expect(page.getByText('Skipped earlier')).toBeVisible();
    await page.getByRole('button', { name: 'Send 2 decisions' }).click();
    await page.getByRole('button', { name: 'Send anyway' }).click();

    const waitRes = await waitPromise;
    expect(waitRes.status()).toBe(200);
    const result = (await waitRes.json()) as {
      status: string;
      decisions: Array<{ question: string; verdict: unknown; note?: string }>;
    };
    expect(result.status).toBe('decided');
    expect(result.decisions.map((d) => d.verdict)).toEqual([
      { option: 1, label: 'Raise' },
      { discuss: true },
      { skipped: true },
    ]);
    expect(result.decisions[1].note).toBe('why optional at all?');

    await expect(deck).toBeHidden();
    await expect(page.getByText('Sent 2 decisions, 1 skipped')).toBeVisible();
    // The banner stops asking and says what went out, with End review quiet.
    await expect(page.getByText('Sent 2 decisions to Claude.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Review and send' })).toBeHidden();
    await expect(page.getByRole('button', { name: 'End review with Claude' })).not.toHaveClass(
      /bg-primary/,
    );
    const after = readFileSync(file, 'utf8');
    expect(after).not.toContain('"expectsReply":true');
    // Sent decisions are compacted: the verdict stays, the decision becomes a
    // record, and the unanswered card is removed.
    expect(after).toContain('"verdict":{"option":1,"label":"Raise"}');
    expect(after).toContain('"text":"Decided: Raise"');
    expect(after).toContain('"text":"Discuss: why optional at all?"');
    expect(after).not.toContain('"decision":{');
    expect(after).not.toContain('Rename the doc?');
    expect(
      await (await request.get(`${baseURL}/api/review-sessions/${sessionId}/asks`)).json(),
    ).toEqual({ asks: [] });
  });

  test('a sent Discuss is a thread the agent can ask on and the reader answers in the card', async ({
    page,
    request,
    baseURL,
  }) => {
    fixtureDir = makeFixtureDir('follow-up');
    const file = resolve(fixtureDir, 'spec.md');
    writeFileSync(file, DOC, 'utf8');
    const create = await request.post(`${baseURL}/api/review-sessions`, {
      data: { filePaths: [file], origin: 'agent' },
    });
    const { sessionId } = (await create.json()) as { sessionId: string };
    const focus = await request.post(`${baseURL}/api/review-sessions/${sessionId}/focus`, {
      data: {
        filePath: file,
        author: 'Claude',
        decisions: [
          {
            anchor: 'invite step is optional',
            question: 'Require invites?',
            why: 'Seeds teams.',
            stakes: 'shapes',
            options: [{ label: 'Optional' }, { label: 'Required' }],
          },
        ],
      },
    });
    const { askId, commentIds } = (await focus.json()) as { askId: string; commentIds: string[] };
    const deckWait = request.get(`${baseURL}/api/review-sessions/${sessionId}/asks/${askId}/wait`);

    await page.goto(`/?review=${encodeURIComponent(sessionId)}`);
    await expect(page.locator('[data-focus-deck]')).toBeVisible({ timeout: 15_000 });
    await page.keyboard.press('a');
    await page.locator('[data-decision-note]').fill('why optional at all?');
    await page.locator('[data-focus-progress]').click();
    await page.getByRole('button', { name: 'Send 1 decision' }).click();
    expect((await deckWait).status()).toBe(200);
    await expect(page.locator('[data-focus-deck]')).toBeHidden();

    // The sent decision is now an ordinary thread, tagged as a decision.
    const card = page.locator(`[data-comment-card-id="${commentIds[0]}"]`);
    await expect(card).toBeVisible({ timeout: 10_000 });
    await expect(card).toContainText(/Decision · sent/);
    await expect(card).not.toHaveAttribute('data-decision-rail-card', /.*/);

    // The agent asks on that thread.
    const ask = await request.post(`${baseURL}/api/review-sessions/${sessionId}/agent-comments`, {
      data: {
        mode: 'ask',
        questions: [
          {
            filePath: file,
            commentId: commentIds[0],
            text: 'Because invites seed teams. Fine to keep it optional?',
            author: 'Claude',
          },
        ],
      },
    });
    expect(ask.status()).toBe(201);
    const { askId: followUpId } = (await ask.json()) as { askId: string };
    const followUpWait = request.get(
      `${baseURL}/api/review-sessions/${sessionId}/asks/${followUpId}/wait`,
    );

    // The reader answers in the card's reply field.
    await expect(card).toContainText('1 new reply from Claude', { timeout: 10_000 });
    await card.click();
    await expect(card).toContainText('Because invites seed teams.');
    await card.getByRole('button', { name: 'Write a reply...' }).click();
    await card.getByPlaceholder('Write a reply...').fill('Yes, optional is fine.');
    await card.getByRole('button', { name: 'Reply', exact: true }).click();

    const followUp = await followUpWait;
    expect(followUp.status()).toBe(200);
    expect(JSON.stringify(await followUp.json())).toContain('Yes, optional is fine.');
  });

  test('a deck that arrives on an open tab opens straight into its cards', async ({
    page,
    request,
    baseURL,
  }) => {
    fixtureDir = makeFixtureDir('arrive');
    const file = resolve(fixtureDir, 'spec.md');
    writeFileSync(file, DOC, 'utf8');
    await page.goto(`/?file=${encodeURIComponent(file)}`);
    await expect(page.getByRole('heading', { name: 'Spec' })).toBeVisible({ timeout: 10_000 });
    // Long past the first seconds of the tab: the desktop app hands a review
    // to the window it already has.
    await page.waitForTimeout(500);
    const create = await request.post(`${baseURL}/api/review-sessions`, {
      data: { filePaths: [file], origin: 'agent' },
    });
    const { sessionId } = (await create.json()) as { sessionId: string };
    await request.post(`${baseURL}/api/review-sessions/${sessionId}/focus`, {
      data: {
        filePath: file,
        decisions: [
          {
            anchor: 'capped at 3 seats',
            question: 'Cap?',
            why: 'w',
            stakes: 'blocks',
            options: [{ label: 'a' }, { label: 'b' }],
          },
        ],
      },
    });
    await expect(page.locator('[data-focus-deck]')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('heading', { name: 'Cap?' })).toBeVisible();
    // Leaving it is for good: the deck waits in the banner, it does not reopen.
    await page.keyboard.press(withMod('.'));
    await expect(page.locator('[data-focus-deck]')).toBeHidden();
    await page.waitForTimeout(1_000);
    await expect(page.locator('[data-focus-deck]')).toBeHidden();
    await expect(page.locator('[data-comment-card-id]')).toHaveCount(1);
    await page
      .getByRole('button', { name: /Open .*'s critique/ })
      .first()
      .click();
    await expect(page.locator('[data-focus-deck]')).toBeVisible();
  });

  test('a deck that arrives while the reader is typing is offered, not forced', async ({
    page,
    request,
    baseURL,
  }) => {
    fixtureDir = makeFixtureDir('busy');
    const file = resolve(fixtureDir, 'spec.md');
    writeFileSync(file, DOC, 'utf8');
    await page.goto(`/?file=${encodeURIComponent(file)}`);
    await expect(page.getByRole('heading', { name: 'Spec' })).toBeVisible({ timeout: 10_000 });
    // The reader is writing a comment on a passage.
    await selectText(page, 'invite step is optional');
    await page.locator('[data-comment-form] button', { hasText: 'Comment' }).click();
    const composer = page.getByPlaceholder('Add your comment...');
    await composer.fill('half a thought');

    const create = await request.post(`${baseURL}/api/review-sessions`, {
      data: { filePaths: [file], origin: 'agent' },
    });
    const { sessionId } = (await create.json()) as { sessionId: string };
    await request.post(`${baseURL}/api/review-sessions/${sessionId}/focus`, {
      data: {
        filePath: file,
        decisions: [
          {
            anchor: 'capped at 3 seats',
            question: 'Cap?',
            why: 'w',
            stakes: 'blocks',
            options: [{ label: 'a' }, { label: 'b' }],
          },
        ],
      },
    });
    await expect(page.getByText("Agent's critique: 1 decision for you to make.")).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.locator('[data-focus-deck]')).toBeHidden();
    await expect(composer).toHaveValue('half a thought');
    await page
      .getByRole('button', { name: /Open .*'s critique/ })
      .first()
      .click();
    await expect(page.locator('[data-focus-deck]')).toBeVisible();
  });

  test('an own answer goes out as final, and Clear answer takes an answer back', async ({
    page,
    request,
    baseURL,
  }) => {
    fixtureDir = makeFixtureDir('own');
    const file = resolve(fixtureDir, 'spec.md');
    writeFileSync(file, DOC, 'utf8');
    const create = await request.post(`${baseURL}/api/review-sessions`, {
      data: { filePaths: [file], origin: 'agent' },
    });
    const { sessionId } = (await create.json()) as { sessionId: string };
    const focus = await request.post(`${baseURL}/api/review-sessions/${sessionId}/focus`, {
      data: {
        filePath: file,
        author: 'Claude',
        decisions: [
          {
            anchor: 'capped at 3 seats',
            question: 'Cap at 3?',
            why: 'Only lever.',
            stakes: 'blocks',
            options: [{ label: 'Raise to 5' }, { label: 'No cap' }],
          },
          {
            anchor: 'invite step is optional',
            question: 'Require invites?',
            why: 'Seeds teams.',
            stakes: 'shapes',
            options: [{ label: 'Optional' }, { label: 'Required' }],
          },
        ],
      },
    });
    const { askId } = (await focus.json()) as { askId: string };
    const waitPromise = request.get(
      `${baseURL}/api/review-sessions/${sessionId}/asks/${askId}/wait`,
    );
    await page.goto(`/?review=${encodeURIComponent(sessionId)}`);
    await expect(page.getByRole('heading', { name: 'Cap at 3?' })).toBeVisible({
      timeout: 15_000,
    });

    // Neither option: the reader writes the decision.
    await page.keyboard.press('w');
    await expect(page.getByRole('radio', { name: 'Write my own answer' })).toBeChecked();
    await page.locator('[data-decision-note]').fill('Keep the current behavior.');
    await page.getByRole('button', { name: 'Next' }).click();

    // An answer picked by mistake comes back off, and the card can wait.
    await expect(page.getByRole('heading', { name: 'Require invites?' })).toBeVisible();
    await page.keyboard.press('2');
    await expect(page.getByRole('radio', { name: /Required/ })).toBeChecked();
    await expect(page.getByRole('button', { name: 'Decide later' })).toBeDisabled();
    await page.getByRole('button', { name: 'Clear answer' }).click();
    await expect(page.getByRole('radio', { name: /Required/ })).not.toBeChecked();
    await expect(page.locator('[data-focus-progress]')).toContainText('1 / 2 answered');
    await page.getByRole('button', { name: 'Decide later' }).click();

    await expect(page.locator('[data-focus-summary]')).toBeVisible();
    await page.getByRole('button', { name: 'Send 1 decision' }).click();
    await page.getByRole('button', { name: 'Send anyway' }).click();
    const result = (await (await waitPromise).json()) as {
      decisions: Array<{ verdict: unknown; note?: string }>;
    };
    expect(result.decisions.map((d) => d.verdict)).toEqual([{ own: true }, { skipped: true }]);
    expect(result.decisions[0].note).toBe('Keep the current behavior.');
    const after = readFileSync(file, 'utf8');
    expect(after).toContain('"text":"Decided: Keep the current behavior."');
    expect(after).not.toContain('Require invites?');
  });

  test('leaving with Cmd+. keeps an own answer that was still being typed', async ({
    page,
    request,
    baseURL,
  }) => {
    fixtureDir = makeFixtureDir('own-leave');
    const file = resolve(fixtureDir, 'spec.md');
    writeFileSync(file, DOC, 'utf8');
    const create = await request.post(`${baseURL}/api/review-sessions`, {
      data: { filePaths: [file], origin: 'agent' },
    });
    const { sessionId } = (await create.json()) as { sessionId: string };
    await request.post(`${baseURL}/api/review-sessions/${sessionId}/focus`, {
      data: {
        filePath: file,
        decisions: [
          {
            anchor: 'capped at 3 seats',
            question: 'Cap at 3?',
            why: 'w',
            stakes: 'blocks',
            options: [{ label: 'Raise' }, { label: 'No cap' }],
          },
        ],
      },
    });
    await page.goto(`/?review=${encodeURIComponent(sessionId)}`);
    await expect(page.getByRole('heading', { name: 'Cap at 3?' })).toBeVisible({
      timeout: 15_000,
    });
    await page.keyboard.press('w');
    await page.locator('[data-decision-note]').fill('Keep the current behavior.');
    await page.keyboard.press(withMod('.'));
    await expect(page.locator('[data-focus-deck]')).toBeHidden();
    await expect
      .poll(() => readFileSync(file, 'utf8'))
      .toContain('"text":"Keep the current behavior."');
  });

  test('a review link opens its own deck when another agent already has one waiting', async ({
    page,
    request,
    baseURL,
  }) => {
    fixtureDir = makeFixtureDir('claim');
    const file = resolve(fixtureDir, 'spec.md');
    writeFileSync(file, DOC, 'utf8');
    const session = async (clientId: string) => {
      const res = await request.post(`${baseURL}/api/review-sessions`, {
        data: { filePaths: [file], origin: 'agent', clientId },
      });
      return ((await res.json()) as { sessionId: string }).sessionId;
    };
    const post = (sessionId: string, author: string, anchor: string, question: string) =>
      request.post(`${baseURL}/api/review-sessions/${sessionId}/focus`, {
        data: {
          filePath: file,
          author,
          decisions: [
            {
              anchor,
              question,
              why: 'w',
              stakes: 'shapes',
              options: [{ label: 'a' }, { label: 'b' }],
            },
          ],
        },
      });
    const a = await session('agent-a');
    await post(a, 'Codex', 'invite step is optional', 'Require invites?');
    // B's link opens before B posts its deck, the way the tool hands it over.
    const b = await session('agent-b');
    await page.goto(`/?review=${encodeURIComponent(b)}`);
    await expect(page.getByText("Codex's critique: 1 decision for you to make.")).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.locator('[data-focus-deck]')).toBeHidden();
    await post(b, 'Claude', 'capped at 3 seats', 'Cap at 3?');
    await expect(page.getByRole('heading', { name: 'Cap at 3?' })).toBeVisible({
      timeout: 15_000,
    });
  });

  test('a note typed then sent while its saves are still held arrives in the result', async ({
    page,
    request,
    baseURL,
  }) => {
    fixtureDir = makeFixtureDir('held-save');
    const file = resolve(fixtureDir, 'spec.md');
    writeFileSync(file, DOC, 'utf8');
    const create = await request.post(`${baseURL}/api/review-sessions`, {
      data: { filePaths: [file], origin: 'agent' },
    });
    const { sessionId } = (await create.json()) as { sessionId: string };
    const focus = await request.post(`${baseURL}/api/review-sessions/${sessionId}/focus`, {
      data: {
        filePath: file,
        author: 'Claude',
        decisions: [
          {
            anchor: 'capped at 3 seats',
            question: 'Cap at 3?',
            why: 'Only lever.',
            stakes: 'blocks',
            options: [{ label: 'Keep' }, { label: 'Raise' }],
          },
        ],
      },
    });
    const { askId } = (await focus.json()) as { askId: string };
    const waitPromise = request.get(
      `${baseURL}/api/review-sessions/${sessionId}/asks/${askId}/wait`,
    );

    // Every save of the file is held for a while, longer than a send takes.
    await page.route(
      (url) => url.pathname === '/api/file',
      async (route) => {
        if (route.request().method() === 'PUT') await new Promise((r) => setTimeout(r, 2_500));
        await route.continue();
      },
    );

    await page.goto(`/?review=${encodeURIComponent(sessionId)}`);
    await expect(page.locator('[data-focus-deck]')).toBeVisible({ timeout: 15_000 });
    await page.keyboard.press('2');
    await expect(page.getByRole('radio', { name: /Raise/ })).toBeChecked();
    await page.locator('[data-decision-note]').fill('but make it 5');
    // Leaving the field saves the note; that save queues behind the pick's.
    await page.locator('[data-focus-progress]').click();
    await page.getByRole('button', { name: 'Send 1 decision' }).click();

    const waitRes = await waitPromise;
    const result = (await waitRes.json()) as {
      status: string;
      decisions: Array<{ verdict: unknown; note?: string }>;
    };
    expect(result.status).toBe('decided');
    expect(result.decisions[0].verdict).toEqual({ option: 1, label: 'Raise' });
    expect(result.decisions[0].note).toBe('but make it 5');
    await expect(page.locator('[data-focus-deck]')).toBeHidden();
  });

  test('a note still in the focused field when Review and send fires goes out with its verdict', async ({
    page,
    request,
    baseURL,
  }) => {
    fixtureDir = makeFixtureDir('focused-note');
    const file = resolve(fixtureDir, 'spec.md');
    writeFileSync(file, DOC, 'utf8');
    const create = await request.post(`${baseURL}/api/review-sessions`, {
      data: { filePaths: [file], origin: 'agent' },
    });
    const { sessionId } = (await create.json()) as { sessionId: string };
    const focus = await request.post(`${baseURL}/api/review-sessions/${sessionId}/focus`, {
      data: {
        filePath: file,
        author: 'Claude',
        decisions: [
          {
            anchor: 'capped at 3 seats',
            question: 'Cap at 3?',
            why: 'Only lever.',
            stakes: 'blocks',
            options: [{ label: 'Keep' }, { label: 'Raise' }],
          },
        ],
      },
    });
    const { askId } = (await focus.json()) as { askId: string };
    const waitPromise = request.get(
      `${baseURL}/api/review-sessions/${sessionId}/asks/${askId}/wait`,
    );
    await page.route(
      (url) => url.pathname === '/api/file',
      async (route) => {
        if (route.request().method() === 'PUT') await new Promise((r) => setTimeout(r, 2_500));
        await route.continue();
      },
    );

    await page.goto(`/?review=${encodeURIComponent(sessionId)}`);
    await expect(page.locator('[data-focus-deck]')).toBeVisible({ timeout: 15_000 });
    await page.keyboard.press('2');
    await expect(page.getByRole('radio', { name: /Raise/ })).toBeChecked();
    const note = page.locator('[data-decision-note]');
    await note.fill('but make it 5');
    await expect(note).toBeFocused();
    // A click event with no pointer down, so the note field never loses focus
    // and nothing but the send itself can save the note.
    await page.getByRole('button', { name: 'Review and send' }).dispatchEvent('click');
    await expect(page.locator('[data-focus-summary]')).toBeVisible();
    await page.getByRole('button', { name: 'Send 1 decision' }).dispatchEvent('click');

    const result = (await (await waitPromise).json()) as {
      status: string;
      decisions: Array<{ verdict: unknown; note?: string }>;
    };
    expect(result.status).toBe('decided');
    expect(result.decisions[0].verdict).toEqual({ option: 1, label: 'Raise' });
    expect(result.decisions[0].note).toBe('but make it 5');
  });

  test('the palette reviews and sends the deck being opened, even before its ask has loaded', async ({
    page,
    request,
    baseURL,
  }) => {
    fixtureDir = makeFixtureDir('palette-loading');
    const file = resolve(fixtureDir, 'spec.md');
    writeFileSync(file, DOC, 'utf8');
    const post = async (clientId: string, author: string, decision: Record<string, unknown>) => {
      const create = await request.post(`${baseURL}/api/review-sessions`, {
        data: { filePaths: [file], origin: 'agent', clientId },
      });
      const { sessionId } = (await create.json()) as { sessionId: string };
      const res = await request.post(`${baseURL}/api/review-sessions/${sessionId}/focus`, {
        data: { filePath: file, author, decisions: [decision] },
      });
      expect(res.status()).toBe(201);
      return sessionId;
    };
    // B is older, so the file's active session is A.
    const b = await post('agent-b', 'Codex', {
      anchor: 'invite step is optional',
      question: 'Require invites?',
      why: 'w',
      stakes: 'shapes',
      options: [{ label: 'Optional' }, { label: 'Required' }],
    });
    await post('agent-a', 'Claude', {
      anchor: 'capped at 3 seats',
      question: 'Cap at 3?',
      why: 'w',
      stakes: 'blocks',
      options: [{ label: 'Keep' }, { label: 'Raise' }],
    });

    await page.goto(`/?file=${encodeURIComponent(file)}`);
    // A new deck opens on its own; leave it, to start from the document.
    await expect(page.locator('[data-focus-deck]')).toBeVisible({ timeout: 15_000 });
    await page.keyboard.press(withMod('.'));
    await expect(page.locator('[data-focus-deck]')).toBeHidden();
    await expect(page.getByText("Codex's critique: 1 decision for you to make.")).toBeVisible({
      timeout: 15_000,
    });
    // From here B's ask answers slowly, so its deck is still loading when the
    // palette sends.
    await page.route(
      (url) => url.pathname === `/api/review-sessions/${b}/asks`,
      async (route) => {
        await new Promise((r) => setTimeout(r, 5_000));
        await route.continue().catch(() => {});
      },
    );
    await page.getByRole('button', { name: "Open Codex's critique" }).click();
    await expect(page.getByRole('heading', { name: 'Require invites?' })).toBeHidden();

    const sent: string[] = [];
    page.on('request', (r) => {
      if (r.url().includes('/decisions/send')) sent.push(r.url());
    });
    await page.keyboard.press(withMod('k'));
    await page.getByPlaceholder('Type a command...').fill('Critique: review and send');
    await page.keyboard.press('Enter');
    // Nothing is sent from the palette: B's deck opens on its summary.
    await expect(page.locator('[data-focus-summary]')).toBeVisible({ timeout: 15_000 });
    // B's deck, not the active file's session: its own Send names it.
    await expect(page.getByText('Codex', { exact: false }).first()).toBeVisible();
    await expect(page.getByRole('button', { name: /^Send \d+ decision/ })).toBeDisabled();
    expect(sent).toEqual([]);
  });

  test('two decks on one file: each row and card opens its own deck, and Send carries that deck', async ({
    page,
    request,
    baseURL,
  }) => {
    fixtureDir = makeFixtureDir('two-decks');
    const file = resolve(fixtureDir, 'spec.md');
    writeFileSync(file, DOC, 'utf8');

    const post = async (clientId: string, author: string, decision: Record<string, unknown>) => {
      const create = await request.post(`${baseURL}/api/review-sessions`, {
        data: { filePaths: [file], origin: 'agent', clientId },
      });
      const { sessionId } = (await create.json()) as { sessionId: string };
      const res = await request.post(`${baseURL}/api/review-sessions/${sessionId}/focus`, {
        data: { filePath: file, author, decisions: [decision] },
      });
      expect(res.status()).toBe(201);
      const { askId } = (await res.json()) as { askId: string };
      return { sessionId, askId };
    };
    // B is the older session, so it is not the one the file's "active
    // session" picks: opening B has to follow the row or card, not the file.
    const b = await post('agent-b', 'Codex', {
      anchor: 'invite step is optional',
      question: 'Require invites?',
      why: 'Seeds teams.',
      stakes: 'shapes',
      options: [{ label: 'Optional' }, { label: 'Required' }],
    });
    const a = await post('agent-a', 'Claude', {
      anchor: 'capped at 3 seats',
      question: 'Cap at 3?',
      why: 'Only lever.',
      stakes: 'blocks',
      options: [{ label: 'Keep' }, { label: 'Raise' }],
    });
    const waitB = request.get(`${baseURL}/api/review-sessions/${b.sessionId}/asks/${b.askId}/wait`);

    await page.goto(`/?file=${encodeURIComponent(file)}`);
    // A new deck opens on its own; leave it, to start from the document.
    await expect(page.locator('[data-focus-deck]')).toBeVisible({ timeout: 15_000 });
    await page.keyboard.press(withMod('.'));
    await expect(page.locator('[data-focus-deck]')).toBeHidden();
    await expect(page.getByText("Codex's critique: 1 decision for you to make.")).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByText("Claude's critique: 1 decision for you to make.")).toBeVisible();

    // From B's banner row.
    await page.getByRole('button', { name: "Open Codex's critique" }).click();
    await expect(page.locator('[data-focus-deck]')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Require invites?' })).toBeVisible();
    await page.keyboard.press(withMod('.'));
    await expect(page.locator('[data-focus-deck]')).toBeHidden();

    // From B's card in the rail.
    await page
      .locator('[data-decision-rail-card]')
      .filter({ hasText: 'Require invites?' })
      .getByRole('button', { name: 'Open decision' })
      .click();
    await expect(page.getByRole('heading', { name: 'Require invites?' })).toBeVisible();
    await expect(page.locator('[data-focus-progress]')).toHaveText(/0 \/ 1 answered/);

    await page.keyboard.press('1');
    await expect(page.getByRole('radio', { name: /Optional/ })).toBeChecked();
    await page.locator('[data-focus-progress]').click();
    await page.getByRole('button', { name: 'Send 1 decision' }).click();

    const result = (await (await waitB).json()) as {
      status: string;
      decisions: Array<{ question: string; verdict: unknown }>;
    };
    expect(result.status).toBe('decided');
    expect(result.decisions).toEqual([
      expect.objectContaining({
        question: 'Require invites?',
        verdict: { option: 0, label: 'Optional' },
      }),
    ]);
    await expect(page.locator('[data-focus-deck]')).toBeHidden();

    // A is untouched and still pending.
    const asksA = (await (
      await request.get(`${baseURL}/api/review-sessions/${a.sessionId}/asks`)
    ).json()) as { asks: Array<{ askId: string }> };
    expect(asksA.asks.map((x) => x.askId)).toEqual([a.askId]);
    await expect(page.getByText("Claude's critique: 1 decision for you to make.")).toBeVisible();
    expect(readFileSync(file, 'utf8')).toMatch(/"text":"Cap at 3\?"[^>]*"expectsReply":true/);
  });

  test('keys belong to the surface showing: the palette and a narrow document take them', async ({
    page,
    request,
    baseURL,
  }) => {
    fixtureDir = makeFixtureDir('keys');
    const file = resolve(fixtureDir, 'spec.md');
    writeFileSync(file, DOC, 'utf8');
    const create = await request.post(`${baseURL}/api/review-sessions`, {
      data: { filePaths: [file], origin: 'agent' },
    });
    const { sessionId } = (await create.json()) as { sessionId: string };
    const focus = await request.post(`${baseURL}/api/review-sessions/${sessionId}/focus`, {
      data: {
        filePath: file,
        author: 'Claude',
        decisions: [
          {
            anchor: 'capped at 3 seats',
            question: 'Cap at 3?',
            why: 'Only lever.',
            stakes: 'blocks',
            options: [{ label: 'Keep' }, { label: 'Raise' }],
          },
          {
            anchor: 'invite step is optional',
            question: 'Require invites?',
            why: 'Seeds teams.',
            stakes: 'shapes',
            options: [{ label: 'Optional' }, { label: 'Required' }],
          },
        ],
      },
    });
    expect(focus.status()).toBe(201);

    await page.goto(`/?review=${encodeURIComponent(sessionId)}`);
    await expect(page.getByRole('heading', { name: 'Cap at 3?' })).toBeVisible({
      timeout: 15_000,
    });

    // With the palette open, a number goes to the palette, never to the card.
    await page.keyboard.press(withMod('k'));
    const input = page.getByPlaceholder('Type a command...');
    await expect(input).toBeVisible();
    await input.blur();
    await page.keyboard.press('2');
    await expect(page.getByRole('radio', { name: /Raise/ })).not.toBeChecked();
    await page.keyboard.press('Escape');
    await expect(input).toBeHidden();

    // Narrow, with the document showing: 2 does nothing, Escape returns.
    await page.setViewportSize({ width: 600, height: 800 });
    await page.keyboard.press('o');
    await page.keyboard.press('2');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('radio', { name: /Raise/ })).not.toBeChecked();
    await page.keyboard.press('2');
    await expect(page.getByRole('radio', { name: /Raise/ })).toBeChecked();
  });
});

test.describe('Focus beta gate', () => {
  let fixtureDir = '';
  test.afterAll(() => clearPersistedPreferences());
  test.afterEach(() => {
    if (fixtureDir) rmSync(fixtureDir, { recursive: true, force: true });
    fixtureDir = '';
  });

  async function openDoc(page: import('@playwright/test').Page) {
    mkdirSync(TEMP_FIXTURE_DIR, { recursive: true });
    fixtureDir = makeFixtureDir('gate');
    const file = resolve(fixtureDir, 'spec.md');
    writeFileSync(file, DOC, 'utf8');
    await page.goto(`/?file=${encodeURIComponent(file)}`);
    await expect(page.getByText('The free tier is capped at 3 seats.')).toBeVisible();
  }

  test('Critique this document is hidden in the toolbar and palette while the setting is off', async ({
    page,
  }) => {
    setPersistedSettings({ enableFocus: false });
    await openDoc(page);
    await expect(page.locator('[data-triage-button]')).toHaveCount(0);
    await page.keyboard.press(withMod('k'));
    // Both commands sit in the View section, so this query lists Critique this document when
    // the gate leaks. Waiting for a neighbour that is always present proves
    // the palette has rendered before the absence is asserted.
    await page.getByPlaceholder('Type a command...').fill('View');
    await expect(page.getByText('Toggle focus mode')).toBeVisible();
    await expect(page.getByText('Critique this document')).toHaveCount(0);
  });

  test('Critique this document shows in the toolbar and palette once the setting is on', async ({
    page,
  }) => {
    setPersistedSettings({ enableFocus: true });
    await openDoc(page);
    await expect(page.locator('[data-triage-button]')).toHaveCount(1);
    await page.keyboard.press(withMod('k'));
    await page.getByPlaceholder('Type a command...').fill('Critique');
    await expect(page.getByText('Critique this document')).toBeVisible();
  });
});
