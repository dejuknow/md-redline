import { test, expect } from '@playwright/test';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { withMod } from './helpers/shortcuts';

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
  test.afterAll(() => rmSync(TEMP_FIXTURE_DIR, { recursive: true, force: true }));
  test.beforeEach(async ({ request, baseURL }) => abortAllSessions(baseURL!, request));
  test.afterEach(() => {
    if (fixtureDir) rmSync(fixtureDir, { recursive: true, force: true });
    fixtureDir = '';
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
    await page.keyboard.press('d');
    await page.locator('[data-decision-note]').fill('why optional at all?');
    await page.getByRole('radio', { name: 'Discuss' }).click();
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

  test('a deck that arrives on an open file is offered, not forced', async ({
    page,
    request,
    baseURL,
  }) => {
    fixtureDir = makeFixtureDir('offer');
    const file = resolve(fixtureDir, 'spec.md');
    writeFileSync(file, DOC, 'utf8');
    await page.goto(`/?file=${encodeURIComponent(file)}`);
    await expect(page.getByRole('heading', { name: 'Spec' })).toBeVisible({ timeout: 10_000 });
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
    await expect(page.getByText('Agent is asking for your focus on 1 decision.')).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.locator('[data-focus-deck]')).toBeHidden();
    await page
      .getByRole('button', { name: /Open .* in focus/ })
      .first()
      .click();
    await expect(page.locator('[data-focus-deck]')).toBeVisible();
    await page.keyboard.press(withMod('.'));
    await expect(page.locator('[data-focus-deck]')).toBeHidden();
    await expect(page.locator('[data-comment-card-id]')).toHaveCount(1);
    await expect(page.getByRole('button', { name: 'Open in focus' })).toBeVisible();
  });

  test('a deck from another session does not take over a tab already open', async ({
    page,
    request,
    baseURL,
  }) => {
    fixtureDir = makeFixtureDir('stale-review');
    const file = resolve(fixtureDir, 'spec.md');
    writeFileSync(file, DOC, 'utf8');
    // The tab is opened by one review, the way mdr_comment hands over a URL.
    // That review then ends, leaving ?review=<id> in the address bar.
    const first = await request.post(`${baseURL}/api/review-sessions`, {
      data: { filePaths: [file], origin: 'agent', clientId: 'agent-one' },
    });
    const { sessionId: firstId } = (await first.json()) as { sessionId: string };
    // ?review alone, the way mdr_comment hands it over: a ?file param would
    // make the app clear the whole query string on load.
    await page.goto(`/?review=${encodeURIComponent(firstId)}`);
    await expect(page.getByRole('heading', { name: 'Spec' })).toBeVisible({ timeout: 10_000 });
    await request.post(`${baseURL}/api/review-sessions/${firstId}/abort`, {
      headers: { 'content-type': 'application/json' },
    });

    // A second agent opens a deck on the same file. The URL still names the
    // first review, so this deck is offered rather than forced on screen.
    const second = await request.post(`${baseURL}/api/review-sessions`, {
      data: { filePaths: [file], origin: 'agent', clientId: 'agent-two' },
    });
    const { sessionId: secondId } = (await second.json()) as { sessionId: string };
    const focus = await request.post(`${baseURL}/api/review-sessions/${secondId}/focus`, {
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
    expect(focus.status()).toBe(201);
    await expect(page.getByText('Agent is asking for your focus on 1 decision.')).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.locator('[data-focus-deck]')).toBeHidden();
    await page
      .getByRole('button', { name: /Open .* in focus/ })
      .first()
      .click();
    await expect(page.locator('[data-focus-deck]')).toBeVisible();
  });
});
