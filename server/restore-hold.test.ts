// While the reviews saved before a restart are still coming back (one of their
// files is on a drive that does not answer), everything else works and only
// what is about reviews waits (#559).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'fs/promises';
import { readFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { createAppFull } from './index';
import { addReply, parseComments, setVerdict, resolveComment } from '../src/lib/comment-parser';
import { revOf } from './file-version';
import { writePreferences } from './preferences';
import { patienceOf } from './slow-drives';
import { ReviewSessionStore, type PersistedStoreState } from './review-sessions';

/** What is asked of a path with "asleep" in it waits for `awake`. */
const drive = vi.hoisted(() => ({
  awake: Promise.resolve(),
  /** How many such calls wait now. */
  asked: 0,
  /** How often the files were looked at for answers. */
  sweeps: 0,
  /** Every file opened so far. */
  opened: [] as string[],
  /** What opening a file has to wait for, if anything. */
  opens: (() => {}) as (path: string) => Promise<void> | void,
  /** `readFile`, in here too. */
  holding: <A extends unknown[], R>(read: (...args: A) => Promise<R>) => {
    return async (...args: A): Promise<R> => {
      drive.opened.push(String(args[0]));
      await drive.opens(String(args[0]));
      return read(...args);
    };
  },
}));
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return {
    ...actual,
    open: drive.holding(actual.open),
    readFile: drive.holding(actual.readFile as (path: string, encoding: 'utf8') => Promise<string>),
    realpath: async (path: string) => {
      if (String(path).includes('asleep')) {
        drive.asked++;
        await drive.awake;
        drive.asked--;
      }
      return actual.realpath(path);
    },
  };
});
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  const readFile = drive.holding(actual.promises.readFile as (path: string) => Promise<string>);
  return { ...actual, promises: { ...actual.promises, readFile } };
});
// As on two drives, on Windows too, where all of the temp folder is on C:.
vi.mock('./slow-drives', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./slow-drives')>();
  const createTurns = (atOnce: number) => {
    const inTurn = actual.createTurns(atOnce);
    return <T>(path: string, work: () => Promise<T>) =>
      inTurn(path.replace(/^[A-Za-z]:/, '').replaceAll('\\', '/'), work);
  };
  return { ...actual, createTurns };
});
vi.mock('./routes/review-sessions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./routes/review-sessions')>();
  const deliverInlineAskReplies: typeof actual.deliverInlineAskReplies = (opts) => {
    drive.sweeps++;
    return actual.deliverInlineAskReplies(opts);
  };
  return { ...actual, deliverInlineAskReplies };
});
/** Puts it to sleep, until what this returns is called. */
function sleep(): () => void {
  let wake!: () => void;
  drive.awake = new Promise((r) => (wake = r));
  cleanups.push(() => wake());
  return wake;
}

/** Has opening any of `paths` wait, each until its function here is called. */
function holdOpening(...paths: string[]): (() => void)[] {
  const held = new Map<string, Promise<void>>();
  const release = paths.map((path) => {
    let open!: () => void;
    held.set(path, new Promise((r) => (open = r)));
    return open;
  });
  drive.opens = (path) => held.get(path);
  cleanups.push(() => {
    drive.opens = () => {};
    for (const open of release) open();
  });
  return release;
}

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

type Before = Full & { awake: string; asleep: string; sessionId: string };

/** A review of awake.md and asleep.md, saved once `prepare` has asked its
 *  agent's question in the first; and the server after the restart, whose
 *  second file can be read once `wake` is called, or is given up on after `patienceMs`. */
async function restartWithSleepingDrive(
  prepare: (before: Before) => Promise<{ askId: string; state?: PersistedStoreState }> = ask,
  patienceMs?: number,
) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'mdr-hold-')));
  const homeDir = await realpath(await mkdtemp(join(tmpdir(), 'mdr-hold-home-')));
  const awake = join(dir, 'awake.md');
  const asleep = join(dir, 'asleep.md');
  await writeFile(awake, '# Awake\n\nThe launch is Monday.\n');
  await writeFile(asleep, '# Asleep\n\nHello Monday.\n');
  await writePreferences(homeDir, { settings: { enableEditMode: true, enableFocus: true } });
  const options = { cwd: dir, homeDir, platformName: 'linux' as const };

  const before = createAppFull(options);
  const made = await send(before.app, 'POST', '/api/review-sessions', {
    filePaths: [awake, asleep],
    origin: 'agent',
  });
  const { sessionId } = (await made.json()) as { sessionId: string };
  const { askId, state = snapshot(before) } = await prepare({
    ...before,
    awake,
    asleep,
    sessionId,
  });
  before.reviewSessions.dispose();

  const after = createAppFull(options);
  const wake = sleep();
  const until = Date.now() + (patienceMs ?? 60_000);
  const waitFor = patienceOf(() => until - Date.now());
  const back = after.holdReviewsUntil(
    after
      .restoreReviewSessions(state, { now: new Date(), savedAt: Date.now(), waitFor })
      .then(() => after.settleRestoredSends(waitFor))
      .then(() => after.sweepRestoredReplies(waitFor)),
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
  return { ...after, awake, asleep, sessionId, askId, state, wake, back, read, save };
}

const snapshot = ({ reviewSessions }: Pick<Full, 'reviewSessions'>) =>
  JSON.parse(JSON.stringify(reviewSessions.exportState())) as PersistedStoreState;

async function ask({ app, awake, sessionId }: Before, more: object[] = []) {
  const asked = await send(app, 'POST', `/api/review-sessions/${sessionId}/agent-comments`, {
    questions: [{ filePath: awake, anchor: 'Monday', text: 'Which one?' }, ...more],
  });
  return (await asked.json()) as { askId: string };
}

/** The same with a question in asleep.md too. */
const askInBoth = (before: Before) =>
  ask(before, [{ filePath: before.asleep, anchor: 'Hello', text: 'Who?' }]);

/** The same, with the second one answered in its file. */
async function answeredInAsleep(before: Before) {
  const asked = await askInBoth(before);
  await writeFile(before.asleep, answer(await readFile(before.asleep, 'utf8'), 'Everyone.'));
  return asked;
}

/** `text` with an answer to its first question. */
const answer = (text: string, reply: string) =>
  addReply(text, parseComments(text).comments[0].id, reply, 'Reader');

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
  const unsent = await readFile(awake, 'utf8');
  const verdict = { option: 1, label: 'Next' };
  await writeFile(awake, setVerdict(unsent, commentIds[0], verdict, '', 'Reader'));
  let state: PersistedStoreState | undefined;
  reviewSessions.setPersistNow(() => {
    state ??= snapshot({ reviewSessions });
  });
  const sent = await send(app, 'POST', `/api/review-sessions/${sessionId}/decisions/send`, {
    askId,
    expected: [{ commentId: commentIds[0], verdict, note: '' }],
  });
  expect(sent.status).toBe(200);
  return { askId, state, unsent };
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
    const { awake, read, wake, back } = await restartWithSleepingDrive();
    const question = (await readFile(awake, 'utf8'))
      .match(/<!-- @comment\{.*?\} -->/)![0]
      .replace(/"sessionId":"[^"]*"/, '"sessionId":"rev_gone"')
      .replace(/"id":"[^"]*"/, '"id":"cmt_gone"');
    const other = join(dirname(awake), 'other.md');
    await writeFile(other, `# Other\n\n${question}Monday there.\n`);
    expect(await read(other)).toContain('"expectsReply":true');
    wake();
    await back;
    await vi.waitFor(async () =>
      expect(await readFile(other, 'utf8')).not.toContain('expectsReply'),
    );
    expect(await readFile(awake, 'utf8')).toContain('"expectsReply":true');
  });

  it('unless its path leads out of the trusted folders by then', async () => {
    const { awake, read, wake, back } = await restartWithSleepingDrive();
    const outside = await realpath(await mkdtemp(join(tmpdir(), 'mdr-hold-')));
    cleanups.push(() => rm(outside, { recursive: true, force: true }));
    const flag =
      '<!-- @comment{"id":"q","anchor":"Doc","text":"?","author":"A","sessionId":"rev_gone","expectsReply":true} -->';
    const folder = join(dirname(awake), 'folder');
    await mkdir(folder);
    for (const dir of [folder, outside]) await writeFile(join(dir, 'a.md'), `# ${flag}Doc\n`);
    await read(join(folder, 'a.md'));
    await rename(folder, `${folder}-moved`);
    await symlink(outside, folder);
    wake();
    await back;
    await settle();
    expect(await readFile(join(outside, 'a.md'), 'utf8')).toContain('"expectsReply":true');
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

  it('a held Release does not end a question that was answered meanwhile', async () => {
    const { app, awake, save, sessionId, askId, wake, back } = await restartWithSleepingDrive();
    const text = await readFile(awake, 'utf8');
    const answered = addReply(text, parseComments(text).comments[0].id, 'The first.', 'Reader');
    expect((await save(awake, text, answered)).status).toBe(200);
    const ask = `/api/review-sessions/${sessionId}/asks/${askId}`;
    const released = send(app, 'POST', `${ask}/release`);
    expect(await isWaiting(released)).toBe(true);
    wake();
    await back;
    await released;
    const got = await app.request(`${ask}/wait?timeout=1`);
    expect(await got.json()).toMatchObject({
      status: 'reply',
      replies: [{ text: 'The first.' }],
    });
  });

  it('stopped meanwhile: the next start has the edits and the answers', async () => {
    const { awake, asleep, save, sessionId, askId, state, wake, ...stopped } =
      await restartWithSleepingDrive();
    expect(stopped.bringBackForNextStart(state, Date.now())).toBe(false);
    const text = await readFile(awake, 'utf8');
    const edited = text.replace('The launch', 'The big launch');
    const id = parseComments(text).comments[0].id;
    const answered = addReply(edited, id, 'The first.', 'Reader');
    expect((await save(awake, text, answered)).status).toBe(200);
    expect(stopped.bringBackForNextStart(state, Date.now())).toBe(true);
    const saved = snapshot(stopped);
    wake();

    const next = createAppFull({ cwd: dirname(awake), homeDir: dirname(awake) });
    cleanups.push(() => next.reviewSessions.dispose());
    await next.restoreReviewSessions(saved, { now: new Date(), savedAt: Date.now() });
    expect(next.reviewSessions.getSession(sessionId)?.filePaths).toEqual([awake, asleep]);
    await next.sweepRestoredReplies();
    expect(next.reviewSessions.getSettledAsk(sessionId, askId)).toMatchObject({
      status: 'reply',
      replies: [{ text: 'The first.' }],
      editedFiles: [awake],
    });
  });

  it('the file of a deck whose send was cut short is not changed before it is settled', async () => {
    const { reviewSessions, awake, save, sessionId, askId, wake, back } =
      await restartWithSleepingDrive(sendDeck);
    const text = await readFile(awake, 'utf8');
    const without = text.replace(/<!-- @comment\{.*?\} -->/, '');
    expect(without).not.toBe(text);
    const saving = save(awake, text, without);
    expect(await isWaiting(saving)).toBe(true);
    expect(await readFile(awake, 'utf8')).toBe(text);
    wake();
    await back;
    expect((await saving).status).toBe(200);
    expect(reviewSessions.getPendingAsks(sessionId)).toEqual([]);
    expect(reviewSessions.getSettledAsk(sessionId, askId)).toMatchObject({ status: 'decided' });
  });

  it('nor when its drive answers later than the reviews are waited for', async () => {
    const { app, reviewSessions, asleep, sessionId, askId, wake, back, save } =
      await restartWithSleepingDrive((before) => sendDeck({ ...before, awake: before.asleep }), 40);
    await back;
    expect(reviewSessions.getPendingAsks(sessionId)).toHaveLength(1);
    const text = await readFile(asleep, 'utf8');
    const saving = save(asleep, text, text.replace(/<!-- @comment\{.*?\} -->/, ''));
    expect(await isWaiting(saving)).toBe(true);
    // Its answer is on its way: it is not sent again, nor let go, not even by an
    // end of the review.
    const ask = `/api/review-sessions/${sessionId}`;
    const commentId = parseComments(text).comments[0].id;
    const expected = [{ commentId, verdict: { option: 1, label: 'Next' }, note: '' }];
    const again = send(app, 'POST', `${ask}/decisions/send`, { askId, expected });
    expect((await again).status).toBe(409);
    expect((await send(app, 'POST', `${ask}/asks/${askId}/release`)).status).toBe(200);
    expect((await send(app, 'POST', `${ask}/abort`)).status).toBe(200);
    expect(reviewSessions.getSession(sessionId)?.status).toBe('open');
    wake();
    expect((await saving).status).toBe(200);
    expect(reviewSessions.getSettledAsk(sessionId, askId)).toMatchObject({ status: 'decided' });
    expect(reviewSessions.getSession(sessionId)?.status).not.toBe('open');
  });

  it('a deck let go of before its file is read no longer asks there', async () => {
    const { app, reviewSessions, asleep, sessionId, askId, wake, back } =
      await restartWithSleepingDrive(async (before) => {
        const { unsent, ...sent } = await sendDeck({ ...before, awake: before.asleep });
        // The server stopped before it wrote the deck as sent.
        await writeFile(before.asleep, unsent);
        return sent;
      }, 40);
    await back;
    const release = `/api/review-sessions/${sessionId}/asks/${askId}/release`;
    expect((await send(app, 'POST', release)).status).toBe(200);
    expect(await readFile(asleep, 'utf8')).toContain('"expectsReply":true');
    wake();
    await vi.waitFor(async () =>
      expect(await readFile(asleep, 'utf8')).not.toContain('expectsReply'),
    );
    expect(reviewSessions.getPendingAsks(sessionId)).toEqual([]);
  });

  it('answers in several files reach the agent once the last of them can be read', async () => {
    const { awake, asleep, reviewSessions, sessionId, askId, wake, back, save } =
      await restartWithSleepingDrive(answeredInAsleep, 80);
    const text = await readFile(awake, 'utf8');
    expect((await save(awake, text, answer(text, 'The first.'))).status).toBe(200);
    await back;
    await settle();
    expect(reviewSessions.getSettledAsk(sessionId, askId)).toBeFalsy();
    expect(await readFile(asleep, 'utf8')).toContain('Everyone.');
    wake();
    await vi.waitFor(() =>
      expect(reviewSessions.getSettledAsk(sessionId, askId)).toMatchObject({
        status: 'reply',
        replies: [{ text: 'The first.' }, { text: 'Everyone.' }],
      }),
    );
  });

  it('a save later on does not wait for that file, nor ask its drive again', async () => {
    const { awake, reviewSessions, sessionId, askId, wake, back, save } =
      await restartWithSleepingDrive(answeredInAsleep, 40);
    await back;
    const text = await readFile(awake, 'utf8');
    const answered = answer(text, 'The first.');
    expect((await save(awake, text, answered)).status).toBe(200);
    const reworded = answered.replace('The first.', 'The second.');
    expect((await save(awake, answered, reworded)).status).toBe(200);
    expect(drive.asked).toBe(1);
    wake();
    await vi.waitFor(() =>
      expect(reviewSessions.getSettledAsk(sessionId, askId)).toMatchObject({
        replies: [{ text: 'The second.' }, { text: 'Everyone.' }],
      }),
    );
  });

  it('nor when the file is found and only its reading hangs', async () => {
    let open!: () => void;
    const { awake, asleep, reviewSessions, sessionId, askId, wake, back, save } =
      await restartWithSleepingDrive(async (before) => {
        const asked = await answeredInAsleep(before);
        [open] = holdOpening(before.asleep);
        return asked;
      }, 40);
    const opened = () => drive.opened.filter((path) => path === asleep).length;
    const before = opened();
    wake();
    await back;
    let text = await readFile(awake, 'utf8');
    for (const word of ['big', 'grand', 'final']) {
      const next = text.replace(/The \w* ?launch/, `The ${word} launch`);
      expect((await save(awake, text, next)).status).toBe(200);
      text = next;
    }
    expect((await save(awake, text, answer(text, 'The first.'))).status).toBe(200);
    expect(opened() - before).toBe(1);
    const sweeps = drive.sweeps;
    open();
    await vi.waitFor(() =>
      expect(reviewSessions.getSettledAsk(sessionId, askId)).toMatchObject({
        replies: [{ text: 'The first.' }, { text: 'Everyone.' }],
      }),
    );
    await settle();
    // Once for all the saves.
    expect(drive.sweeps - sweeps).toBe(1);
  });

  it('two files that are always slow to read do not keep the answers waiting', async () => {
    const { reviewSessions, sessionId, askId, wake } = await restartWithSleepingDrive(
      async (before) => {
        const asked = await answeredInAsleep(before);
        await writeFile(before.awake, answer(await readFile(before.awake, 'utf8'), 'The first.'));
        holdOpening();
        drive.opens = (path) =>
          new Promise((r) => setTimeout(r, path === before.awake ? 400 : 800));
        return asked;
      },
      40,
    );
    wake();
    await vi.waitFor(
      () =>
        expect(reviewSessions.getSettledAsk(sessionId, askId)).toMatchObject({
          replies: [{ text: 'The first.' }, { text: 'Everyone.' }],
        }),
      3000,
    );
  });

  it('an answer corrected before the last file is read goes out as corrected', async () => {
    let opens: (() => void)[] = [];
    const { awake, reviewSessions, sessionId, askId, wake, back, save } =
      await restartWithSleepingDrive(async (before) => {
        const asked = await answeredInAsleep(before);
        await writeFile(before.awake, answer(await readFile(before.awake, 'utf8'), 'The first.'));
        opens = holdOpening(before.awake, before.asleep);
        return asked;
      }, 40);
    wake();
    await back;
    opens[0]();
    await settle();
    expect(reviewSessions.getSettledAsk(sessionId, askId)).toBeFalsy();
    const text = await readFile(awake, 'utf8');
    const corrected = text.replace('The first.', 'The second.');
    expect((await save(awake, text, corrected)).status).toBe(200);
    opens[1]();
    await vi.waitFor(() =>
      expect(reviewSessions.getSettledAsk(sessionId, askId)).toMatchObject({
        replies: [{ text: 'The second.' }, { text: 'Everyone.' }],
      }),
    );
  });

  it('a save does not wait for a thread in another file to be handed back', async () => {
    const thread = (id: string) =>
      `<!-- @comment{"id":"${id}","anchor":"Monday","text":"Sure?","author":"Claude","agentInitiated":true} -->Monday`;
    const { awake, asleep, reviewSessions, sessionId, askId, wake, back, save } =
      await restartWithSleepingDrive(async (before) => {
        const files = [before.awake, before.asleep];
        const questions = [];
        for (const [i, filePath] of files.entries()) {
          await writeFile(filePath, `# Doc\n\nHello ${thread(`c${i}`)}.\n`);
          questions.push({ filePath, commentId: `c${i}`, text: 'Which one?' });
        }
        const path = `/api/review-sessions/${before.sessionId}/agent-comments`;
        const asked = await send(before.app, 'POST', path, { questions });
        expect(asked.status).toBe(201);
        await writeFile(files[1], answer(await readFile(files[1], 'utf8'), 'Everyone.'));
        return (await asked.json()) as { askId: string };
      });
    wake();
    await back;
    // It can be read once more, and then no longer.
    const [open] = holdOpening(asleep);
    const hangs = drive.opens;
    let reads = 0;
    drive.opens = (path) => (path === asleep && reads++ > 0 ? hangs(path) : undefined);
    const text = await readFile(awake, 'utf8');
    expect((await save(awake, text, answer(text, 'The first.'))).status).toBe(200);
    expect(reviewSessions.getSettledAsk(sessionId, askId)).toMatchObject({ status: 'reply' });
    expect(reads).toBeGreaterThan(1);
    expect(readFileSync(asleep, 'utf8')).toContain(sessionId);
    open();
    await vi.waitFor(async () => expect(await readFile(asleep, 'utf8')).not.toContain(sessionId));
  });

  it('a comment resolved and opened again is not asked about any more', async () => {
    const { awake, reviewSessions, sessionId, wake, back, save } = await restartWithSleepingDrive(
      async (before) => {
        const asked = await ask(before);
        const { id } = parseComments(await readFile(before.awake, 'utf8')).comments[0];
        before.reviewSessions.markSent(before.sessionId, [id], [`text~a~${id}`]);
        before.reviewSessions.queueBatch(before.sessionId, [id], new Map(), [`text~b~${id}`]);
        expect(before.reviewSessions.getSession(before.sessionId)?.queuedRevisitIds).toEqual([id]);
        return asked;
      },
    );
    const open = await readFile(awake, 'utf8');
    const { id } = parseComments(open).comments[0];
    const resolved = resolveComment(open, id);
    const typed = open.replace('The launch', 'The big launch');
    const typedResolved = resolved.replace('The launch', 'The big launch');
    for (const [from, to] of [
      [open, typed],
      [typed, typedResolved],
      [typedResolved, typed],
    ]) {
      expect((await save(awake, from, to)).status).toBe(200);
    }
    wake();
    await back;
    expect(reviewSessions.getSession(sessionId)?.queuedRevisitIds).toBeUndefined();
  });

  it("a review's file cannot be renamed or trashed", async () => {
    const { app, awake, wake, back } = await restartWithSleepingDrive();
    const rename = () =>
      send(app, 'POST', '/api/files/rename', { path: awake, name: 'renamed.md' });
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
      waitFor: patienceOf(() => 0),
    });
    expect(reviewSessions.getSession(id)?.filePaths).toEqual([inside]);
  });

  describe('and a folder is taken off the trusted ones', () => {
    /** A review of files in two trusted folders, the first on the drive that sleeps. */
    async function restart() {
      const parent = await realpath(await mkdtemp(join(tmpdir(), 'mdr-hold-')));
      const [kept, dropped, homeDir] = ['asleep', 'dropped', 'home'].map((d) => join(parent, d));
      for (const dir of [kept, dropped, homeDir]) await mkdir(dir);
      const files = [join(kept, 'a.md'), join(dropped, 'b.md')];
      const flag =
        '<!-- @comment{"id":"q","anchor":"Doc","text":"?","author":"A","sessionId":"rev_gone","expectsReply":true} -->';
      for (const file of files) await writeFile(file, `# ${flag}Doc\n`);
      const gone = join(dropped, 'gone', 'c.md');
      await writePreferences(homeDir, { trustedRoots: [kept, dropped] });
      const full = createAppFull({
        cwd: kept,
        homeDir,
        platformName: 'linux',
        followTrustedFolders: true,
      });
      cleanups.push(async () => {
        full.reviewSessions.dispose();
        await rm(parent, { recursive: true, force: true });
      });
      const store = new ReviewSessionStore();
      const { id } = store.createSession({
        filePaths: [...files, gone],
        origin: 'agent',
        enableResolve: false,
      });
      const state = store.exportState();
      store.dispose();
      const wake = sleep();
      const back = full.holdReviewsUntil(
        full.restoreReviewSessions(state, { now: new Date(), savedAt: Date.now() }).then(() => {}),
      );
      const read = () => full.app.request(`/api/file?path=${encodeURIComponent(files[1])}`);
      const drop = () => send(full.app, 'POST', '/api/trusted-folders/remove', { path: dropped });
      return { ...full, id, files, state, wake, back, read, drop };
    }

    it('its files leave the review', async () => {
      const { reviewSessions, id, files, wake, back, read, drop } = await restart();
      expect((await read()).status).toBe(200);
      await settle();
      expect((await drop()).status).toBe(200);
      expect((await read()).status).toBe(403);
      const opened = drive.opened.length;
      wake();
      await back;
      await settle();
      // Its question is not looked at any more either.
      expect(drive.opened.slice(opened)).not.toContain(files[1]);
      expect(reviewSessions.getSession(id)?.filePaths).toEqual([files[0]]);
    });

    it('nor is an answer read there before that sent once the last file is read', async () => {
      const { app, reviewSessions, files, wake, back, drop } = await restart();
      wake();
      await back;
      const { sessionId } = (await (
        await send(app, 'POST', '/api/review-sessions', { filePaths: files, origin: 'agent' })
      ).json()) as { sessionId: string };
      const questions = files.map((filePath) => ({ filePath, anchor: 'Doc', text: 'Which?' }));
      const path = `/api/review-sessions/${sessionId}/agent-comments`;
      const asked = await send(app, 'POST', path, { questions });
      const { askId } = (await asked.json()) as { askId: string };
      const id = (text: string) =>
        parseComments(text).comments.find((c) => c.sessionId === sessionId)!.id;
      const texts = files.map((file) => readFileSync(file, 'utf8'));
      await writeFile(files[1], addReply(texts[1], id(texts[1]), 'Private.', 'Reader'));
      // The first file's answer comes in by a save, the others' drives are slow.
      const [openKept, openDropped] = holdOpening(...files);
      const hangs = drive.opens;
      let saved = false;
      drive.opens = (p) => (saved || p === files[1] ? hangs(p) : undefined);
      const edit = {
        path: files[0],
        content: addReply(texts[0], id(texts[0]), 'This.', 'Reader'),
        expectedRev: revOf(texts[0]),
      };
      expect((await send(app, 'PUT', '/api/file', edit)).status).toBe(200);
      saved = true;
      openDropped();
      await new Promise((r) => setTimeout(r, 400));
      expect((await drop()).status).toBe(200);
      openKept();
      await settle();
      expect(reviewSessions.getSettledAsk(sessionId, askId)).toBeFalsy();
    });

    it('also when the server is stopped before the reviews are back', async () => {
      const { app, id, files, state, drop, bringBackForNextStart, ...stopped } = await restart();
      const from = await readFile(files[1], 'utf8');
      const edit = { path: files[1], content: `${from}More.\n`, expectedRev: revOf(from) };
      expect((await send(app, 'PUT', '/api/file', edit)).status).toBe(200);
      expect((await drop()).status).toBe(200);
      expect(bringBackForNextStart(state, Date.now())).toBe(true);
      expect(stopped.reviewSessions.getSession(id)?.filePaths).toEqual([files[0]]);
    });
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
