import { test, expect } from '@playwright/test';
import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { removeDir } from './helpers/remove-dir';
import { withMod } from './helpers/shortcuts';
import { addComment, commentsDrawer, openCommentsDrawer, selectText } from './helpers/comments';
import { clearPersistedPreferences, setPersistedSettings } from './helpers/test-state';
import { setSavedTabs } from './helpers/session';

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
  test.afterAll(async () => {
    await removeDir(TEMP_FIXTURE_DIR);
    // The prefs file is shared across specs; leave it as the default.
    clearPersistedPreferences();
  });
  test.beforeEach(async ({ request, baseURL }) => {
    // The beta gate: decks need "Critique (beta)" on.
    setPersistedSettings({ enableFocus: true });
    await abortAllSessions(baseURL!, request);
  });
  test.afterEach(async () => {
    if (fixtureDir) await removeDir(fixtureDir);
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
    await expect(page.getByRole('radio', { name: 'Ask before deciding' })).toBeChecked();
    await page.getByRole('button', { name: 'Next' }).click();

    await expect(page.getByRole('heading', { name: 'Rename the doc?' })).toBeVisible();
    await page.keyboard.press('s');
    await expect(page.locator('[data-focus-summary]')).toBeVisible();
    await expect(page.getByText('Skipped earlier')).toBeVisible();
    // The summary has its own Send, so the review row does not offer a second.
    const goToSummary = page.getByRole('button', { name: 'Go to summary' });
    await expect(goToSummary).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'End review with Claude' })).toBeVisible();
    await page.getByRole('button', { name: 'Prev' }).click();
    await expect(goToSummary).toBeVisible();
    await page.getByTestId('focus-progress').click();
    await expect(goToSummary).toHaveCount(0);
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
    await expect(page.getByText('Sent 2 decisions, 1 left for later')).toBeVisible();
    // The row passes the turn on and says what went out, with End review quiet.
    await expect(page.getByTestId('review-banner')).toContainText(
      "Claude's turn. You sent 2 decisions",
    );
    await expect(goToSummary).toBeHidden();
    await expect(page.getByRole('button', { name: 'End review with Claude' })).not.toHaveClass(
      /bg-primary/,
    );
    const after = readFileSync(file, 'utf8');
    expect(after).not.toContain('"expectsReply":true');
    // Sent decisions are compacted: the verdict stays and the decision becomes
    // a record. The unanswered card stays a decision, left for later.
    expect(after).toContain('"verdict":{"option":1,"label":"Raise"}');
    expect(after).toContain('"text":"Decided: Raise"');
    expect(after).toContain('"text":"Before deciding: why optional at all?"');
    expect(after.match(/"decision":\{/g)).toHaveLength(1);
    expect(after).toContain('Rename the doc?');
    // Its card says it went out, though a sent decision is resolved at once.
    await page.locator('[data-doc-page] mark', { hasText: 'capped at 3 seats' }).click();
    await expect(
      page.locator('[data-comment-card-id]', { hasText: 'Cap at 3?' }).locator('[data-given]'),
    ).toHaveText('Sent');
    expect(
      await (await request.get(`${baseURL}/api/review-sessions/${sessionId}/asks`)).json(),
    ).toEqual({ asks: [] });
  });

  test('End review asks about answers that were never sent, and offers the summary', async ({
    page,
    request,
    baseURL,
  }) => {
    fixtureDir = makeFixtureDir('end-unsent');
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
        decisions: ['capped at 3 seats', 'invite step is optional'].map((anchor, i) => ({
          anchor,
          question: `Question ${i + 1}?`,
          why: 'w',
          stakes: 'blocks',
          options: [{ label: 'Yes' }, { label: 'No' }],
        })),
      },
    });
    const { askId } = (await focus.json()) as { askId: string };
    const waiting = request.get(`${baseURL}/api/review-sessions/${sessionId}/asks/${askId}/wait`);

    await page.goto(`/?review=${encodeURIComponent(sessionId)}`);
    await expect(page.getByRole('heading', { name: 'Question 1?' })).toBeVisible({
      timeout: 15_000,
    });
    const banner = page.getByTestId('review-banner');
    const end = banner.getByRole('button', { name: 'End review with Claude' });
    const dialog = page.getByRole('alertdialog');

    // Nothing answered yet: it asks about the questions, and Enter stays.
    await end.click();
    await expect(dialog).toContainText("End without answering Claude's 2 decisions?");
    await expect(dialog.getByRole('button', { name: 'Keep reviewing' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(dialog).toHaveCount(0);

    await page.keyboard.press('1');
    await expect(banner).toContainText('Your turn. 1 of 2 decisions answered');
    // The rail's cards say the same, once the deck is out of the way.
    await page.keyboard.press(withMod('.'));
    await expect(page.locator('[data-focus-deck]')).toBeHidden();
    const delivery = page.locator('[data-decision-delivery]');
    await expect(delivery).toHaveText(['Ready to send', 'Needs your answer']);

    // One answered: the dialog leads to the summary, which is where it is sent.
    await end.click();
    await expect(dialog).toContainText('Send your decision before ending?');
    await dialog.getByRole('button', { name: 'Go to summary' }).click();
    await expect(page.locator('[data-focus-summary]')).toBeVisible();

    await end.click();
    await dialog.getByRole('button', { name: 'End without sending' }).click();
    await expect(banner).toBeHidden();
    // Ending is not sending: the agent gets no decisions, and the answer stays in the file.
    expect(((await (await waiting).json()) as { status: string }).status).not.toBe('decided');
    expect(readFileSync(file, 'utf8')).toContain('"verdict":{"option":0,"label":"Yes"}');
  });

  test('a sent Discuss is a thread the agent can ask on and the reader decides in the card', async ({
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

    // The sent decision is now an ordinary thread, waiting on the agent.
    const card = page.locator(`[data-comment-card-id="${commentIds[0]}"]`);
    await expect(card).toBeVisible({ timeout: 10_000 });
    await expect(card.locator('[data-discuss-turn="agent"]')).toHaveText('Asked');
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

    // The answer makes it the reader's call, and the card's options come back.
    await expect(card).toContainText('1 new reply from Claude', { timeout: 10_000 });
    await expect(card.locator('[data-discuss-turn="reader"]')).toHaveText('Your call');
    await card.click();
    await expect(card).toContainText('Because invites seed teams.');
    await expect(card.getByRole('group', { name: 'Decide now' })).toBeVisible();
    await card.getByRole('button', { name: 'Required', exact: true }).click();

    const followUp = await followUpWait;
    expect(followUp.status()).toBe(200);
    expect(JSON.stringify(await followUp.json())).toContain('Decided: Required');
    // The pick is a reply that settles it: the agent applies it next.
    await expect(card.locator('[data-discuss-turn="decided"]')).toHaveText('Decided');
    await expect(card.getByRole('group', { name: 'Decide now' })).toHaveCount(0);
  });

  // Reworded after the Send, but before the page heard from the server which
  // comments went out, one is new again: the agent has it as it read then.
  for (const reworded of [false, true])
    test(`Hand off leaves out the comments a live deck carries, before and after its Send${reworded ? ', unless reworded since' : ''}`, async ({
      page,
      request,
      baseURL,
    }) => {
      fixtureDir = makeFixtureDir('handoff-hold');
      const file = resolve(fixtureDir, 'spec.md');
      const marker = (id: string, anchor: string, text: string, timestamp: string) =>
        `<!-- @comment${JSON.stringify({ id, anchor, text, author: 'User', timestamp })} -->`;
      // A comment from before the deck: Hand off still offers it.
      writeFileSync(
        file,
        DOC.replace(
          'The free tier',
          `${marker('old', 'The free tier', 'older note', '2020-01-01T00:00:00.000Z')}The free tier`,
        ),
        'utf8',
      );
      await page.goto(`/?file=${encodeURIComponent(file)}`);
      await expect(page.getByRole('heading', { name: 'Spec' })).toBeVisible({ timeout: 10_000 });
      const handOff = page.getByTestId('handoff-button');
      await expect(handOff).toContainText('1');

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

      // A comment written while the deck is live goes out with its Send, so
      // Hand off keeps counting only the older one.
      const withDeck = readFileSync(file, 'utf8');
      writeFileSync(
        file,
        withDeck.replace(
          'The invite step',
          `${marker('new', 'The invite step', 'during the deck', new Date().toISOString())}The invite step`,
        ),
        'utf8',
      );
      // The tab's badge counts it once the edit has loaded: older note, the new
      // one and the decision.
      await expect(page.getByRole('button', { name: /^spec\.md 3\b/ })).toBeVisible({
        timeout: 10_000,
      });
      await expect(handOff).toContainText('1');
      await expect(handOff).not.toContainText('2');

      await page.keyboard.press('1');
      await page.getByRole('button', { name: 'Go to summary' }).click();
      const send = page.getByRole('button', { name: 'Send 1 decision' });
      if (reworded) {
        let letPollsGo!: () => void;
        const held = new Promise<void>((done) => (letPollsGo = done));
        await page.route('**/api/review-sessions', async (route) => {
          await held;
          await route.fallback();
        });
        const sent = page.waitForResponse((r) => r.url().endsWith('/decisions/send') && r.ok());
        await send.click();
        await sent;
        const text = readFileSync(file, 'utf8');
        writeFileSync(file, text.replace('during the deck', 'reworded since'), 'utf8');
        await expect(page.getByText('reworded since')).toBeVisible();
        letPollsGo();
      } else {
        await send.click();
      }
      await expect(page.getByTestId('review-banner')).toContainText('You sent 1 decision', {
        timeout: 10_000,
      });
      // Sent with the deck, it stays out of Hand off while that review is open,
      // and once it ends: the agent has it, and the answer, already. Not the new
      // wording, which Hand off offers at once.
      const mark = page.locator('[data-given="sent"]');
      const offered = async () => {
        if (reworded) await expect(mark).toHaveCount(0);
        else await expect(mark).toHaveText('Sent');
        await expect(handOff).toContainText(reworded ? '2' : '1');
        await expect(handOff).not.toContainText(reworded ? '1' : '2');
      };
      await offered();
      await page.getByRole('button', { name: /^End review/ }).click();
      await expect(page.getByTestId('review-banner')).toBeHidden();
      await offered();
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
      .getByRole('button', { name: /^Open critique/ })
      .first()
      .click();
    await expect(page.locator('[data-focus-deck]')).toBeVisible();
  });

  test("a deck in the reader's own review is answered there, and the review goes on (#503)", async ({
    page,
    request,
    baseURL,
  }) => {
    fixtureDir = makeFixtureDir('own-review');
    const file = resolve(fixtureDir, 'spec.md');
    writeFileSync(file, DOC, 'utf8');
    const create = await request.post(`${baseURL}/api/review-sessions`, {
      data: { filePaths: [file], origin: 'user' },
    });
    const { sessionId } = (await create.json()) as { sessionId: string };
    const url = `${baseURL}/api/review-sessions/${sessionId}`;
    const batch = async (wait: ReturnType<typeof request.get>) =>
      (await (await wait).json()) as { status: string; commentIds?: string[] };

    await page.goto(`/?review=${encodeURIComponent(sessionId)}`);
    const banner = page.getByTestId('review-banner');
    await expect(banner).toContainText('Your turn. Review spec.md', { timeout: 15_000 });
    await expect(page.getByRole('heading', { name: 'Onboarding' })).toBeVisible();
    await addComment(page, 'invite step is optional', 'Optional for whom?');
    const first = request.get(`${url}/wait`);
    await banner.getByRole('button', { name: 'Send 1 comment' }).click();
    expect((await batch(first)).status).toBe('batch');
    await expect(banner).toContainText("The agent's turn. You sent 1 comment");

    // Its agent has a decision for the reader, and puts it in this review.
    const focus = await request.post(`${url}/focus`, {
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
    const answers = request.get(`${url}/asks/${askId}/wait`);
    await expect(page.getByRole('heading', { name: 'Cap at 3?' })).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByTestId('review-banner')).toHaveCount(1);
    await expect(banner).toContainText('Your turn. 0 of 1 decision answered');
    await page.keyboard.press('2');
    await banner.getByRole('button', { name: 'Go to summary' }).click();
    await page.getByRole('button', { name: 'Send 1 decision' }).click();
    expect(await (await answers).json()).toMatchObject({
      status: 'decided',
      decisions: [{ verdict: { option: 1, label: 'Raise' } }],
    });

    // Out of the deck and back in the review, which is still open.
    await expect(page.locator('[data-focus-deck]')).toBeHidden();
    await expect(banner).toContainText("Claude's turn. You sent 1 decision");
    const second = request.get(`${url}/wait`);
    await expect(banner).toContainText('Your turn. Claude is ready for more feedback', {
      timeout: 12_000,
    });
    await addComment(page, 'Onboarding', 'Rename this part.');
    // The first comment went out before the deck: only the new one is left to send.
    await banner.getByRole('button', { name: 'Send 1 comment' }).click();
    const more = await batch(second);
    expect(more.status).toBe('batch');
    expect(more.commentIds).toHaveLength(1);

    const third = request.get(`${url}/wait`);
    await expect(banner).toContainText('Your turn. Claude is ready for more feedback', {
      timeout: 12_000,
    });
    await banner.getByRole('button', { name: 'End review' }).click();
    expect((await batch(third)).status).toBe('done');
    await expect(banner).toBeHidden();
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
    await expect(page.getByTestId('review-banner')).toContainText(
      'Your turn. 0 of 1 decision answered',
      { timeout: 15_000 },
    );
    await expect(page.locator('[data-focus-deck]')).toBeHidden();
    await expect(composer).toHaveValue('half a thought');
    await page
      .getByRole('button', { name: /^Open critique/ })
      .first()
      .click();
    await expect(page.locator('[data-focus-deck]')).toBeVisible();
  });

  test('an own answer goes out as final, and picking an answer again takes it back', async ({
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

    // Neither option: the reader writes the decision. A click, not W: the
    // key can land before the deck's key handler is attached.
    await page.getByRole('radio', { name: 'Write my own answer' }).click();
    await expect(page.getByRole('radio', { name: 'Write my own answer' })).toBeChecked();
    await page.locator('[data-decision-note]').fill('Keep the current behavior.');
    await page.getByRole('button', { name: 'Next' }).click();

    // An answer picked by mistake comes back off, and the card can wait.
    await expect(page.getByRole('heading', { name: 'Require invites?' })).toBeVisible();
    await page.keyboard.press('2');
    await expect(page.getByRole('radio', { name: /Required/ })).toBeChecked();
    // An answered card's way forward is Next; Decide later comes back with the answer off.
    await expect(page.getByRole('button', { name: 'Decide later' })).toHaveCount(0);
    await page.keyboard.press('2');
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
    // The card put off stays in the file for later.
    expect(after).toContain('Require invites?');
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

  test('leaving a critique the page was reloaded in brings the side panes back', async ({
    page,
    request,
    baseURL,
  }) => {
    fixtureDir = makeFixtureDir('panes');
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
    const card = page.getByRole('heading', { name: 'Cap at 3?' });
    const explorer = page.locator('[data-sidebar-panel]');
    await page.goto(`/?review=${encodeURIComponent(sessionId)}`);
    await expect(card).toBeVisible({ timeout: 15_000 });
    await expect(explorer).toHaveCount(0);

    // The review's link opens its critique again.
    await page.reload();
    await expect(card).toBeVisible({ timeout: 15_000 });
    await page.keyboard.press(withMod('.'));
    await expect(card).toBeHidden();
    await expect(explorer).toBeVisible();
    await expect(page.getByRole('button', { name: /Toggle comments rail/ })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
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
    await expect(page.getByRole('button', { name: 'Open critique from Codex' })).toBeVisible({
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

  test('a note still in the focused field when Go to summary fires goes out with its verdict', async ({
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
    await page.getByRole('button', { name: 'Go to summary' }).dispatchEvent('click');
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

  test('the palette goes to the summary of the deck being opened, even before its ask has loaded', async ({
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
    await expect(page.getByRole('button', { name: 'Open critique from Codex' })).toBeVisible({
      timeout: 15_000,
    });
    // From here B's ask answers slowly, so its deck is still loading when the
    // palette asks for its summary.
    await page.route(
      (url) => url.pathname === `/api/review-sessions/${b}/asks`,
      async (route) => {
        await new Promise((r) => setTimeout(r, 5_000));
        await route.continue().catch(() => {});
      },
    );
    await page.getByRole('button', { name: 'Open critique from Codex' }).click();
    await expect(page.getByRole('heading', { name: 'Require invites?' })).toBeHidden();

    const sent: string[] = [];
    page.on('request', (r) => {
      if (r.url().includes('/decisions/send')) sent.push(r.url());
    });
    await page.keyboard.press(withMod('k'));
    await page.getByPlaceholder('Type a command...').fill('Critique: go to summary');
    await page.keyboard.press('Enter');
    // Nothing is sent from the palette: B's deck opens on its summary.
    await expect(page.locator('[data-focus-summary]')).toBeVisible({ timeout: 15_000 });
    // B's deck, not the active file's session.
    await expect(page.locator('[data-focus-summary]')).toContainText('Require invites?');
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
    // The docked row shows one review and lists the other under Other reviews.
    const otherReviews = page.getByRole('button', { name: 'Other reviews' });
    await expect(otherReviews).toHaveText('+1', { timeout: 15_000 });
    await otherReviews.click();
    // In the list, the agent's name tells two critiques of one file apart.
    await expect(page.locator('[data-review-popover] [data-row-status]')).toHaveText(
      /^Your turn\. 0 of 1 decision answered \u00b7 (Codex|Claude) \u00b7 spec\.md$/,
    );
    await expect(page.getByRole('button', { name: 'Open critique from Codex' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Open critique from Claude' })).toBeVisible();

    // From B's row, wherever it sits.
    const openB = page.getByRole('button', { name: 'Open critique from Codex' });
    if (!(await openB.isVisible())) await otherReviews.click();
    await openB.click();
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
    const claudeRow = page.getByRole('button', { name: 'Open critique from Claude' });
    if (!(await claudeRow.isVisible())) await otherReviews.click();
    await expect(claudeRow).toBeVisible();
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
  test.describe('Resume critique', () => {
    test.beforeEach(async ({ context }) => {
      await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    });

    const railCard = (page: import('@playwright/test').Page, question: string) =>
      page.locator('[data-decision-rail-card]').filter({ hasText: question });
    const readClipboard = (page: import('@playwright/test').Page) =>
      page.evaluate(() => navigator.clipboard.readText());
    const tab = (page: import('@playwright/test').Page, name: string) =>
      page.locator('[data-doc-strip] button.group', { hasText: name }).first();

    /** Rewrite one marker in the file on disk, as an agent editing it would. */
    function editMarker(file: string, id: string, edit: (m: Record<string, unknown>) => void) {
      const text = readFileSync(file, 'utf8');
      const out = text.replace(/<!-- @comment(\{.*?\}) -->/g, (whole, json: string) => {
        const marker = JSON.parse(json) as Record<string, unknown>;
        if (marker.id !== id) return whole;
        edit(marker);
        return `<!-- @comment${JSON.stringify(marker)} -->`;
      });
      expect(out).not.toBe(text);
      writeFileSync(file, out, 'utf8');
    }

    /**
     * A 3-card deck (blocks, shapes, minor) on spec.md with the first card
     * answered, ended unsent (End review), then the page reloaded on spec.md
     * with other.md open in a second tab.
     */
    async function endedDeck(
      page: import('@playwright/test').Page,
      request: import('@playwright/test').APIRequestContext,
      baseURL: string,
    ) {
      fixtureDir = makeFixtureDir('resume');
      const file = resolve(fixtureDir, 'spec.md');
      const other = resolve(fixtureDir, 'other.md');
      writeFileSync(file, DOC, 'utf8');
      writeFileSync(other, '# Other\n\nNothing to decide here.\n', 'utf8');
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
      const { commentIds } = (await focus.json()) as { commentIds: string[] };

      await page.goto(`/?review=${encodeURIComponent(sessionId)}`);
      await expect(page.getByRole('heading', { name: 'Cap at 3?' })).toBeVisible({
        timeout: 15_000,
      });
      // A click, not the 2 key: a key pressed the moment the card shows can
      // land before the deck's key handler is listening.
      await page.locator('[data-decision-option="1"]').click();
      await expect
        .poll(() => readFileSync(file, 'utf8'))
        .toContain('"verdict":{"option":1,"label":"Raise"}');

      // Leave the deck so the panes it hid come back, then End review: the
      // deck's markers stay as records, no longer asking.
      await page.keyboard.press(withMod('.'));
      await expect(page.locator('[data-focus-deck]')).toBeHidden();
      await request.post(`${baseURL}/api/review-sessions/${sessionId}/abort`, {
        headers: { 'content-type': 'application/json' },
      });
      await expect.poll(() => readFileSync(file, 'utf8')).not.toContain('"expectsReply":true');

      // Reload on spec.md, with other.md restored in a second tab.
      await setSavedTabs(page, [file, other], file);
      await page.goto(`/?file=${encodeURIComponent(file)}`);
      await expect(railCard(page, 'Rename the doc?')).toBeVisible({ timeout: 15_000 });
      await expect(tab(page, 'other.md')).toBeVisible();
      const [cap, invites, rename] = commentIds;
      return { file, other, cap, invites, rename };
    }

    /** Resume on the last card, ask before deciding, and reach the summary by its key. */
    async function discussLastCard(page: import('@playwright/test').Page, note: string) {
      await railCard(page, 'Rename the doc?')
        .getByRole('button', { name: 'Resume critique' })
        .click();
      await expect(page.locator('[data-focus-deck]')).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Rename the doc?' })).toBeVisible();
      await page.keyboard.press('a');
      const field = page.locator('[data-decision-note]');
      await field.fill(note);
      await expect(field).toBeFocused();
      // Next on the last card, by its key, so no blur saves the note: the note is
      // committed when the summary opens.
      await page.keyboard.press(withMod('Enter'));
      await expect(page.locator('[data-focus-summary]')).toBeVisible();
    }

    test('an ended deck resumes, answers and copies', async ({ page, request, baseURL }) => {
      const { file, cap, rename } = await endedDeck(page, request, baseURL!);
      const card = railCard(page, 'Rename the doc?');
      await expect(card).toContainText('Not sent');
      await discussLastCard(page, 'what would we call it?');

      await page.getByRole('button', { name: 'Copy 2 decisions for an agent' }).click();
      await expect(page.getByText('Copied 2 decisions. Paste them into your agent.')).toBeVisible();
      await expect(page.locator('[data-focus-copied]')).toContainText('Copied 2');
      const clip = await readClipboard(page);
      expect(clip).toContain(cap);
      expect(clip).toContain(rename);
      expect(clip).toMatch(/act only on the listed decision IDs/i);
      expect(clip).toContain('what would we call it?');
      // The copy is not a delivery: the deck stays open on its summary.
      await expect(page.locator('[data-focus-summary]')).toBeVisible();
      const disk = readFileSync(file, 'utf8');
      expect(disk).toContain('what would we call it?');
      expect(disk).not.toContain('sentAt');
    });

    test('leaving the deck by a pane key keeps a note being typed', async ({
      page,
      request,
      baseURL,
    }) => {
      const { file } = await endedDeck(page, request, baseURL!);
      await railCard(page, 'Rename the doc?')
        .getByRole('button', { name: 'Resume critique' })
        .click();
      await expect(page.getByRole('heading', { name: 'Rename the doc?' })).toBeVisible();
      await page.keyboard.press('a');
      const field = page.locator('[data-decision-note]');
      await field.fill('typed then left');
      await expect(field).toBeFocused();
      await page.keyboard.press(withMod('b'));
      await expect(page.locator('[data-focus-deck]')).toBeHidden();
      await expect.poll(() => readFileSync(file, 'utf8')).toContain('typed then left');
    });

    test('a note typed before the answer is still there after leaving and after a reload', async ({
      page,
      request,
      baseURL,
    }) => {
      const { file } = await endedDeck(page, request, baseURL!);
      const field = page.locator('[data-decision-note]');
      const resume = async () => {
        await railCard(page, 'Rename the doc?')
          .getByRole('button', { name: 'Resume critique' })
          .click();
        await expect(page.getByRole('heading', { name: 'Rename the doc?' })).toBeVisible();
      };
      const leave = async () => {
        await page.keyboard.press(withMod('.'));
        await expect(page.locator('[data-focus-deck]')).toBeHidden();
      };
      await resume();
      await field.fill('call it the seat plan');
      await leave();
      await resume();
      await expect(field).toHaveValue('call it the seat plan');

      await leave();
      await page.reload();
      await resume();
      await expect(field).toHaveValue('call it the seat plan');
      expect(readFileSync(file, 'utf8')).not.toContain('call it the seat plan');
      await page.locator('[data-decision-option="1"]').click();
      await expect.poll(() => readFileSync(file, 'utf8')).toContain('call it the seat plan');
    });

    test('copy waits for the save', async ({ page, request, baseURL }) => {
      const { file } = await endedDeck(page, request, baseURL!);
      let holding = false;
      const held: Array<() => void> = [];
      await page.route(
        (url) => url.pathname === '/api/file',
        async (route) => {
          if (route.request().method() === 'PUT' && holding)
            await new Promise<void>((r) => held.push(r));
          await route.continue().catch(() => {});
        },
      );
      const release = () => {
        holding = false;
        for (const r of held.splice(0)) r();
      };

      await page.evaluate(() => navigator.clipboard.writeText('before'));
      holding = true;
      await discussLastCard(page, 'held note');
      await page.getByRole('button', { name: 'Copy 2 decisions for an agent' }).click();
      await page.waitForTimeout(500);
      expect(held.length).toBeGreaterThan(0);
      expect(await readClipboard(page)).toBe('before');
      release();
      await expect.poll(() => readClipboard(page)).toContain('held note');
      expect(readFileSync(file, 'utf8')).toContain('held note');

      // Again, but the reader switches tabs while the save is held.
      await page.evaluate(() => navigator.clipboard.writeText('before'));
      await page.keyboard.press('p');
      await expect(page.getByRole('heading', { name: 'Rename the doc?' })).toBeVisible();
      holding = true;
      const field = page.locator('[data-decision-note]');
      await field.click();
      await field.fill('second note');
      await page.keyboard.press(withMod('Enter'));
      await expect(page.locator('[data-focus-summary]')).toBeVisible();
      await page.getByRole('button', { name: 'Copy 2 decisions for an agent' }).click();
      await page.waitForTimeout(300);
      await tab(page, 'other.md').click();
      await expect(page.getByText('Nothing to decide here.')).toBeVisible();
      release();
      await expect.poll(() => readFileSync(file, 'utf8')).toContain('second note');
      await page.waitForTimeout(500);
      expect(await readClipboard(page)).toBe('before');
      // Dropped without a word: no error toast either (counted once, not
      // waited on, since a toast would go away by itself).
      expect(await page.getByText(/Couldn't copy/).count()).toBe(0);
      await expect(page.locator('[data-focus-deck]')).toBeHidden();
    });

    test('cards an agent closed drop out', async ({ page, request, baseURL }) => {
      const { file, cap, rename } = await endedDeck(page, request, baseURL!);
      await discussLastCard(page, 'what would we call it?');
      await expect(
        page.getByRole('button', { name: 'Copy 2 decisions for an agent' }),
      ).toBeEnabled();
      await expect.poll(() => readFileSync(file, 'utf8')).toContain('what would we call it?');

      editMarker(file, cap, (m) => {
        m.status = 'resolved';
      });
      editMarker(file, rename, (m) => {
        (m.replies as unknown[]).push({
          id: 'r_agent1',
          author: 'Claude',
          text: 'Answer',
          timestamp: '2026-11-24T00:00:00Z',
        });
      });

      const copy = page.locator('[data-focus-copy]');
      await expect(copy).toHaveText('Copy 0 decisions for an agent', { timeout: 15_000 });
      await expect(copy).toBeDisabled();
      // The resolved card left the deck; the rest stay.
      await expect(page.locator('[data-focus-progress]')).toHaveText(/1 \/ 2 answered/);
      await page.keyboard.press('p');
      await expect(page.getByRole('heading', { name: 'Rename the doc?' })).toBeVisible();
      await expect(page.locator('[data-decision-replies]')).toContainText('Answer');
    });

    test('switching files closes the resumed deck', async ({ page, request, baseURL }) => {
      await endedDeck(page, request, baseURL!);
      await railCard(page, 'Require invites?')
        .getByRole('button', { name: 'Resume critique' })
        .click();
      await expect(page.getByRole('heading', { name: 'Require invites?' })).toBeVisible();
      await tab(page, 'other.md').click();
      await expect(page.locator('[data-focus-deck]')).toBeHidden();
      await expect(page.getByText('Nothing to decide here.')).toBeVisible();
      await tab(page, 'spec.md').click();
      await expect(railCard(page, 'Require invites?')).toBeVisible();
      await page.waitForTimeout(500);
      await expect(page.locator('[data-focus-deck]')).toBeHidden();
      await railCard(page, 'Require invites?')
        .getByRole('button', { name: 'Resume critique' })
        .click();
      await expect(page.getByRole('heading', { name: 'Require invites?' })).toBeVisible();
    });

    test('resume from the drawer and resume twice', async ({ page, request, baseURL }) => {
      await endedDeck(page, request, baseURL!);
      // Too narrow for the rail: the drawer is the comment surface.
      await page.setViewportSize({ width: 800, height: 900 });
      await openCommentsDrawer(page);
      await commentsDrawer(page)
        .locator('[data-decision-rail-card]')
        .filter({ hasText: 'Require invites?' })
        .getByRole('button', { name: 'Resume critique' })
        .click();
      await expect(commentsDrawer(page)).toBeHidden();
      await expect(page.getByRole('heading', { name: 'Require invites?' })).toBeVisible();
      await page.keyboard.press('1');
      await expect(page.getByRole('radio', { name: /Optional/ })).toBeChecked();

      // On the summary, with the document beside it, resume from another record.
      await page.setViewportSize({ width: 1400, height: 900 });
      await page.locator('[data-focus-progress]').click();
      await expect(page.locator('[data-focus-summary]')).toBeVisible();
      await page
        .locator('[data-focus-doc-pane] mark.comment-highlight', { hasText: 'capped at 3 seats' })
        .first()
        .click();
      await page
        .locator('[data-decision-rail-card]')
        .filter({ hasText: 'Cap at 3?' })
        .getByRole('button', { name: 'Resume critique' })
        .click();
      await expect(page.getByRole('heading', { name: 'Cap at 3?' })).toBeVisible();
      await expect(page.locator('[data-focus-summary]')).toBeHidden();
    });

    test('the toolbar Critique button resumes instead of copying a prompt', async ({
      page,
      request,
      baseURL,
    }) => {
      await endedDeck(page, request, baseURL!);
      const critique = page.locator('[data-triage-button]');
      await expect(critique).toHaveAttribute('title', 'Resume 3 decisions left for later');
      await expect(critique.locator('[data-triage-count]')).toHaveText('3');
      await critique.click();
      await expect(page.getByRole('heading', { name: 'Require invites?' })).toBeVisible();
      // The deck has the keys now; the button steps aside for Leave critique.
      await expect(critique).toHaveCount(0);
    });

    test('the palette resumes on the first unanswered card', async ({ page, request, baseURL }) => {
      await endedDeck(page, request, baseURL!);
      await page.keyboard.press(withMod('k'));
      await page.getByPlaceholder('Type a command...').fill('Critique: resume unsent decisions');
      await page.keyboard.press('Enter');
      // Cap at 3? was answered before the review ended.
      await expect(page.getByRole('heading', { name: 'Require invites?' })).toBeVisible();
      await expect(page.locator('[data-focus-chip]')).toContainText('Leave critique');
      await expect(page.locator('[data-focus-progress]')).toContainText('1 / 3 answered');
      // A resumed deck is never sent, so the palette offers no send for it.
      await page.keyboard.press(withMod('k'));
      await page.getByPlaceholder('Type a command...').fill('Critique');
      await expect(page.getByText('Critique: leave')).toBeVisible();
      await expect(page.getByText('Critique: go to summary')).toHaveCount(0);
      await expect(page.getByText('Critique: resume unsent decisions')).toHaveCount(0);
    });

    test('a new critique keeps the ended cards', async ({ page, request, baseURL }) => {
      const { file, cap, invites, rename } = await endedDeck(page, request, baseURL!);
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
              anchor: 'free tier',
              question: 'Drop the invite step?',
              why: 'Fewer steps.',
              stakes: 'shapes',
              options: [{ label: 'Keep' }, { label: 'Drop' }],
            },
          ],
        },
      });
      expect(focus.status()).toBe(201);
      const disk = readFileSync(file, 'utf8');
      for (const id of [cap, invites, rename]) expect(disk).toContain(id);

      // The new deck opens on its own; leave it to see the records.
      await expect(page.getByRole('heading', { name: 'Drop the invite step?' })).toBeVisible({
        timeout: 15_000,
      });
      await page.keyboard.press(withMod('.'));
      await expect(page.locator('[data-focus-deck]')).toBeHidden();
      await expect(page.locator('[data-decision-resume]')).toHaveCount(3);
      await expect(
        railCard(page, 'Drop the invite step?').getByRole('button', { name: 'Open decision' }),
      ).toBeVisible();
    });
  });
});

test.describe('Focus beta gate', () => {
  let fixtureDir = '';
  test.afterAll(() => clearPersistedPreferences());
  test.afterEach(async () => {
    if (fixtureDir) await removeDir(fixtureDir);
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
