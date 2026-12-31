// While the reviews saved before a restart are still coming back (one of their
// files is on a drive that does not answer), everything else works and only
// what is about reviews waits (#559).
import { afterEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { createAppFull } from './index';
import { addReply, parseComments, setVerdict } from '../src/lib/comment-parser';
import { reconcileRestoredSends } from './routes/focus';
import { revOf } from './file-version';
import { writePreferences } from './preferences';
import { NoAnswerError, type Lookup } from './bounded-lookups';
import { ReviewSessionStore, type PersistedStoreState } from './review-sessions';

const cleanups: (() => Promise<unknown> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

type Full = ReturnType<typeof createAppFull>;
const JSON_HEADERS = { 'content-type': 'application/json' };
const send = (app: Full['app'], method: string, path: string, body: unknown = {}) =>
  Promise.resolve(app.request(path, { method, headers: JSON_HEADERS, body: JSON.stringify(body) }));
const settle = () => new Promise((r) => setTimeout(r, 60));

/** Whether a request has been answered by now. */
async function isWaiting(request: Promise<unknown>): Promise<boolean> {
  return Promise.race([request.then(() => false), settle().then(() => true)]);
}

type Before = Full & { awake: string; sessionId: string };

/** A review of awake.md and asleep.md, saved once `prepare` has asked its
 *  agent's question in the first; and the server after the restart, whose
 *  lookups answer once `wake` is called. */
async function restartWithSleepingDrive(
  prepare: (before: Before) => Promise<{ askId: string; state?: PersistedStoreState }> = ask,
) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'mdr-hold-')));
  const homeDir = await realpath(await mkdtemp(join(tmpdir(), 'mdr-hold-home-')));
  const awake = join(dir, 'awake.md');
  const asleep = join(dir, 'asleep.md');
  await writeFile(awake, '# Awake\n\nThe launch is Monday.\n');
  await writeFile(asleep, '# Asleep\n\nHello there.\n');
  await writePreferences(homeDir, { settings: { enableEditMode: true, enableFocus: true } });
  const options = { cwd: dir, homeDir, platformName: 'linux' as const };

  const before = createAppFull(options);
  const made = await send(before.app, 'POST', '/api/review-sessions', {
    filePaths: [awake, asleep],
    origin: 'agent',
  });
  const { sessionId } = (await made.json()) as { sessionId: string };
  const { askId, state = snapshot(before) } = await prepare({ ...before, awake, sessionId });
  before.reviewSessions.dispose();

  const after = createAppFull(options);
  let wake!: () => void;
  const awakened = new Promise<void>((r) => (wake = r));
  const lookup: Lookup = async (_path, work) => {
    // It has looked, but the answer is not there yet.
    const answer = work();
    await Promise.all([answer.catch(() => {}), awakened]);
    return answer;
  };
  const back = after.holdReviewsUntil(
    after
      .restoreReviewSessions(state, { now: new Date(), savedAt: Date.now(), lookup })
      .then(({ readDeck }) => reconcileRestoredSends(after.reviewSessions, readDeck)),
  );
  cleanups.push(async () => {
    wake();
    await back;
    after.reviewSessions.dispose();
    await rm(dir, { recursive: true, force: true });
    await rm(homeDir, { recursive: true, force: true });
  });
  const read = async (path: string) => {
    const res = await after.app.request(`/api/file?path=${encodeURIComponent(path)}`);
    expect(res.status).toBe(200);
    return ((await res.json()) as { content: string }).content;
  };
  const save = (path: string, from: string, content: string) =>
    send(after.app, 'PUT', '/api/file', { path, content, expectedRev: revOf(from) });
  return { ...after, awake, asleep, sessionId, askId, wake, back, read, save };
}

const snapshot = ({ reviewSessions }: Pick<Full, 'reviewSessions'>) =>
  JSON.parse(JSON.stringify(reviewSessions.exportState())) as PersistedStoreState;

async function ask({ app, awake, sessionId }: Before) {
  const asked = await send(app, 'POST', `/api/review-sessions/${sessionId}/agent-comments`, {
    questions: [{ filePath: awake, anchor: 'Monday', text: 'Which one?' }],
  });
  return (await asked.json()) as { askId: string };
}

/** A deck whose decision was sent and written, and the server stopped before it
 *  could note that. */
async function sendDeck({ app, awake, sessionId, reviewSessions }: Before) {
  const made = await send(app, 'POST', `/api/review-sessions/${sessionId}/focus`, {
    filePath: awake,
    decisions: [
      {
        question: 'Which one?',
        why: 'The launch waits for it.',
        anchor: 'Monday',
        stakes: 'blocks',
        options: [{ label: 'This' }, { label: 'Next' }],
        suggested: 0,
        unless: 'It has passed.',
      },
    ],
  });
  const { askId, commentIds } = (await made.json()) as { askId: string; commentIds: string[] };
  const verdict = { option: 1, label: 'Next' };
  await writeFile(
    awake,
    setVerdict(await readFile(awake, 'utf8'), commentIds[0], verdict, '', 'Reader'),
  );
  let state: PersistedStoreState | undefined;
  reviewSessions.setPersistNow(() => {
    state ??= snapshot({ reviewSessions });
  });
  const sent = await send(app, 'POST', `/api/review-sessions/${sessionId}/decisions/send`, {
    askId,
    expected: [{ commentId: commentIds[0], verdict, note: '' }],
  });
  expect(sent.status).toBe(200);
  return { askId, state };
}

describe('while the saved reviews are still coming back', () => {
  it('what the page asks again and again is told to come back, anything else waits', async () => {
    const { app, sessionId, wake } = await restartWithSleepingDrive();
    const base = '/api/review-sessions';
    const repeated = [
      await app.request(base),
      await send(app, 'POST', `${base}/${sessionId}/heartbeat`),
      await app.request(`${base}/${sessionId}/asks`),
    ];
    expect(repeated.map((r) => r.status)).toEqual([503, 503, 503]);

    const one = Promise.resolve(app.request(`${base}/${sessionId}`));
    const joining = send(app, 'POST', base, { filePaths: [], origin: 'agent' });
    expect(await isWaiting(one)).toBe(true);
    expect(await isWaiting(joining)).toBe(true);

    wake();
    expect((await one).status).toBe(200);
    expect((await joining).status).toBe(400);
    expect((await app.request(base)).status).toBe(200);
    expect((await send(app, 'POST', `${base}/${sessionId}/heartbeat`)).status).toBe(200);
  });

  it('a request whose caller gave up meanwhile is not carried out', async () => {
    const { app, sessionId, reviewSessions, wake, back } = await restartWithSleepingDrive();
    const caller = new AbortController();
    const ending = Promise.resolve(
      app.request(
        new Request(`http://localhost/api/review-sessions/${sessionId}/abort`, {
          method: 'POST',
          headers: JSON_HEADERS,
          body: '{}',
          signal: caller.signal,
        }),
      ),
    );
    expect(await isWaiting(ending)).toBe(true);
    caller.abort();
    wake();
    await back;
    expect((await ending).status).toBe(503);
    expect(reviewSessions.getSession(sessionId)?.status).toBe('open');
  });

  it('a file with a live question opens, and keeps it', async () => {
    const { awake, read, wake, back } = await restartWithSleepingDrive();
    expect(await read(awake)).toContain('"expectsReply":true');
    wake();
    await back;
    await settle();
    expect(await readFile(awake, 'utf8')).toContain('"expectsReply":true');
  });

  it('a question nobody waits for any more is cleared once they are back', async () => {
    const { asleep, awake, read, wake, back } = await restartWithSleepingDrive();
    const question = (await readFile(awake, 'utf8'))
      .match(/<!-- @comment\{.*?\} -->/)![0]
      .replace(/"sessionId":"[^"]*"/, '"sessionId":"rev_gone"')
      .replace(/"id":"[^"]*"/, '"id":"cmt_gone"');
    await writeFile(asleep, `# Asleep\n\n${question}Monday there.\n`);
    expect(await read(asleep)).toContain('"expectsReply":true');
    wake();
    await back;
    await settle();
    expect(await readFile(asleep, 'utf8')).not.toContain('expectsReply');
    expect(await readFile(awake, 'utf8')).toContain('"expectsReply":true');
  });

  it('saves go through at once, and the agent hears of them after', async () => {
    const { app, awake, save, sessionId, askId, wake, back } = await restartWithSleepingDrive();
    const first = await readFile(awake, 'utf8');
    const second = first.replace('The launch', 'The big launch');
    const third = second.replace('big', 'grand');
    expect((await save(awake, first, second)).status).toBe(200);
    expect((await save(awake, second, third)).status).toBe(200);
    // The answer to its question, which its call has been waiting for.
    const waiting = Promise.resolve(
      app.request(`/api/review-sessions/${sessionId}/asks/${askId}/wait?timeout=5`),
    );
    const id = parseComments(third).comments[0].id;
    const answered = addReply(third, id, 'The first one.', 'Reader');
    expect((await save(awake, third, answered)).status).toBe(200);
    expect(await isWaiting(waiting)).toBe(true);

    wake();
    await back;
    expect(await (await waiting).json()).toMatchObject({
      status: 'reply',
      replies: [{ text: 'The first one.' }],
      editedFiles: [awake],
    });
  });

  it('a deck that was sent stays sent when its comment is deleted meanwhile', async () => {
    const { reviewSessions, awake, save, sessionId, askId, wake, back } =
      await restartWithSleepingDrive(sendDeck);
    await settle();
    const text = await readFile(awake, 'utf8');
    const without = text.replace(/<!-- @comment\{.*?\} -->/, '');
    expect(without).not.toBe(text);
    expect((await save(awake, text, without)).status).toBe(200);
    wake();
    await back;
    expect(reviewSessions.getPendingAsks(sessionId)).toEqual([]);
    expect(reviewSessions.getSettledAsk(sessionId, askId)).toMatchObject({ status: 'decided' });
  });

  it("a review's file cannot be renamed or trashed", async () => {
    const { app, asleep, wake, back } = await restartWithSleepingDrive();
    const rename = () =>
      send(app, 'POST', '/api/files/rename', { path: asleep, name: 'renamed.md' });
    expect((await rename()).status).toBe(409);
    wake();
    await back;
    expect((await rename()).status).toBe(409);
  });

  it('time spent looking files up does not count against a review', async () => {
    const { reviewSessions, sessionId, wake, back } = await restartWithSleepingDrive();
    await new Promise((r) => setTimeout(r, 300));
    wake();
    await back;
    const session = reviewSessions.exportState().sessions.find((s) => s.id === sessionId)!;
    expect(session.livenessShiftMs).toBeGreaterThanOrEqual(290);
  });

  it('a drive that never answers counts as not there: its file stays in the review', async () => {
    const parent = await realpath(await mkdtemp(join(tmpdir(), 'mdr-hold-')));
    const trusted = join(parent, 'trusted');
    await mkdir(trusted);
    const { reviewSessions, restoreReviewSessions } = createAppFull({
      cwd: trusted,
      homeDir: trusted,
      platformName: 'linux',
    });
    cleanups.push(async () => {
      reviewSessions.dispose();
      await rm(parent, { recursive: true, force: true });
    });
    const store = new ReviewSessionStore();
    const inside = join(trusted, 'a.md');
    const { id } = store.createSession({
      filePaths: [inside, join(parent, 'elsewhere.md')],
      origin: 'agent',
      enableResolve: false,
    });
    const state = store.exportState();
    store.dispose();
    await restoreReviewSessions(state, {
      now: new Date(),
      savedAt: Date.now(),
      lookup: () => Promise.reject(new NoAnswerError()),
    });
    expect(reviewSessions.getSession(id)?.filePaths).toEqual([inside]);
  });

  it('a restore that fails lets everything through', async () => {
    const homeDir = await realpath(await mkdtemp(join(tmpdir(), 'mdr-hold-home-')));
    const { app, reviewSessions, holdReviewsUntil } = createAppFull({ cwd: homeDir, homeDir });
    cleanups.push(async () => {
      reviewSessions.dispose();
      await rm(homeDir, { recursive: true, force: true });
    });
    await holdReviewsUntil(Promise.reject(new Error('unreadable')));
    expect((await app.request('/api/review-sessions')).status).toBe(200);
  });
});
