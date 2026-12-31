import { describe, expect, it, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'fs/promises';
import { readFileSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createAppFull } from '../index';
import { buildDecidedResult, reconcileRestoredSends } from './focus';
import {
  addReply,
  insertComment,
  parseComments,
  setVerdict,
  transformCommentMarkers,
} from '../../src/lib/comment-parser';
import {
  againKey,
  isCommentSent,
  replyKey,
  sentInSession,
  standingKeys,
} from '../../src/lib/answered-comments';
import { ReviewSessionStore, type AskResult, type PersistedStoreState } from '../review-sessions';
import type { MdComment, Verdict } from '../../src/types';

// Seams around the server's file write and stat, so a test can hold a write
// open, fail it, or order a stat against a later write. Hoisted because
// vi.mock factories run before module-level declarations.
const writeHook = vi.hoisted(() => ({
  current: null as null | ((path: string, content: string) => Promise<void>),
  after: null as null | (() => void),
}));
const statHook = vi.hoisted(() => ({
  current: null as null | ((path: string) => Promise<void> | undefined),
}));

vi.mock('../fs-retry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../fs-retry')>();
  return {
    ...actual,
    atomicWriteFile: async (...args: Parameters<typeof actual.atomicWriteFile>) => {
      await writeHook.current?.(String(args[0]), String(args[1]));
      await actual.atomicWriteFile(...args);
      writeHook.after?.();
    },
  };
});

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return {
    ...actual,
    stat: async (...args: Parameters<typeof actual.stat>) => {
      await statHook.current?.(String(args[0]));
      return actual.stat(...args);
    },
  };
});

// Every hook is reset after each test, so one that fails mid-test cannot leak
// a held write or stat into the next.
afterEach(() => {
  writeHook.current = null;
  writeHook.after = null;
  statHook.current = null;
});

let fakeHome: string;
beforeAll(async () => {
  fakeHome = await realpath(await mkdtemp(join(tmpdir(), 'mdr-focus-home-')));
  await writeFile(
    join(fakeHome, '.md-redline.json'),
    JSON.stringify({ settings: { enableFocus: true } }),
    'utf8',
  );
});
afterAll(async () => {
  await rm(fakeHome, { recursive: true, force: true });
});

async function setup(
  content = '# Spec\n\nThe cap is 3 seats.\n\nInvites are optional.\n',
  homeDir = fakeHome,
  maxFileBytes?: number,
  origin: 'user' | 'agent' = 'agent',
) {
  const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-focus-')));
  const filePath = join(tmp, 'spec.md');
  await writeFile(filePath, content, 'utf8');
  // A second real file in the same allowed directory, never added to the
  // session's filePaths: exercises "resolves fine but is not in this
  // session" as distinct from "does not resolve at all".
  const otherFilePath = join(tmp, 'other.md');
  await writeFile(otherFilePath, '# Other\n', 'utf8');
  const { app, reviewSessions } = createAppFull({
    cwd: tmp,
    homeDir,
    platformName: 'linux',
    maxFileBytes,
  });
  const create = await app.request('/api/review-sessions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ filePaths: [filePath], origin }),
  });
  const { sessionId } = (await create.json()) as { sessionId: string };
  const post = (body: unknown) =>
    app.request(`/api/review-sessions/${sessionId}/focus`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  return { app, reviewSessions, filePath, otherFilePath, sessionId, post };
}

const d = (over: Record<string, unknown> = {}) => ({
  anchor: 'cap is 3 seats',
  question: 'Cap at 3?',
  why: 'Only conversion lever.',
  stakes: 'shapes',
  options: [{ label: 'Keep' }, { label: 'Raise', detail: 'to 5' }],
  suggested: 0,
  unless: 'Seats stop being the conversion lever.',
  ...over,
});

describe('POST /api/review-sessions/:id/focus', () => {
  it('writes decision markers in stakes order and registers a focus ask', async () => {
    const { reviewSessions, filePath, sessionId, post } = await setup();
    const res = await post({
      filePath,
      author: 'Claude',
      decisions: [
        d({ anchor: 'Invites are optional', question: 'Invite?', stakes: 'minor' }),
        d({ stakes: 'blocks', cites: [{ anchor: 'Invites are optional', note: 'day-1' }] }),
      ],
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { askId: string; commentIds: string[]; warnings: string[] };
    expect(body.askId).toMatch(/^ask_/);
    expect(body.commentIds).toHaveLength(2);
    expect(body.warnings).toEqual([]);
    // The banner names the agent from the session, so the deck names it.
    expect(reviewSessions.getSession(sessionId)?.author).toBe('Claude');

    const comments = parseComments(await readFile(filePath, 'utf8')).comments;
    const cap = comments.find((c) => c.text === 'Cap at 3?')!;
    expect(cap.agentInitiated).toBe(true);
    expect(cap.expectsReply).toBe(true);
    expect(cap.sessionId).toBe(sessionId);
    expect(cap.author).toBe('Claude');
    expect(cap.decision).toEqual({
      why: 'Only conversion lever.',
      stakes: 'blocks',
      options: [{ label: 'Keep' }, { label: 'Raise', detail: 'to 5' }],
      suggested: 0,
      unless: 'Seats stop being the conversion lever.',
      cites: [{ anchor: 'Invites are optional', note: 'day-1' }],
    });

    const [ask] = reviewSessions.getPendingAsks(sessionId);
    expect(ask.kind).toBe('focus');
    // blocks first, then minor: the deck order is the ask's question order.
    expect(ask.questions.map((q) => q.text)).toEqual(['Cap at 3?', 'Invite?']);
    expect(body.commentIds).toEqual(ask.questions.map((q) => q.commentId));
  });

  it('refuses the whole deck when one anchor is missing and writes nothing', async () => {
    const { filePath, post, reviewSessions, sessionId } = await setup();
    const before = await readFile(filePath, 'utf8');
    const res = await post({ filePath, decisions: [d(), d({ anchor: 'no such text' })] });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; failedDecisions: number[] };
    expect(body.failedDecisions).toEqual([1]);
    expect(body.error).toMatch(/decisions\[1\]/);
    expect(body.error).toContain('no such text');
    expect(await readFile(filePath, 'utf8')).toBe(before);
    expect(reviewSessions.getPendingAsks(sessionId)).toEqual([]);
  });

  it('refuses a deck that would push the file past the open limit and writes nothing', async () => {
    const content = '# Spec\n\nThe cap is 3 seats.\n\nInvites are optional.\n';
    // Room for the file but not for the deck's markers.
    const limit = Buffer.byteLength(content, 'utf8') + 50;
    const { filePath, post, reviewSessions, sessionId } = await setup(content, fakeHome, limit);
    const before = await readFile(filePath, 'utf8');
    const res = await post({ filePath, decisions: [d()] });
    expect(res.status).toBe(413);
    expect(((await res.json()) as { error: string }).error).toMatch(/too large to open/);
    expect(await readFile(filePath, 'utf8')).toBe(before);
    expect(reviewSessions.getPendingAsks(sessionId)).toEqual([]);
  });

  it('drops a citation whose anchor is missing and reports it as a warning', async () => {
    const { filePath, post } = await setup();
    const res = await post({
      filePath,
      decisions: [d({ cites: [{ anchor: 'gone' }, { anchor: 'Invites are optional' }] })],
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { warnings: string[] };
    expect(body.warnings).toEqual(['decisions[0].cites[0]: anchor not found: "gone"']);
    const c = parseComments(await readFile(filePath, 'utf8')).comments[0];
    expect(c.decision?.cites).toEqual([{ anchor: 'Invites are optional' }]);
  });

  it('rejects bad shapes with the field path', async () => {
    const { filePath, otherFilePath, post } = await setup();
    const cases: Array<[unknown, RegExp]> = [
      [{ filePath, decisions: [] }, /decisions must have 1 to 30/],
      [{ filePath, decisions: Array.from({ length: 31 }, () => d()) }, /1 to 30/],
      [
        { filePath, decisions: [d({ options: [{ label: 'only' }] })] },
        /decisions\[0\].options must have 2 to 4/,
      ],
      [{ filePath, decisions: [d({ suggested: 2 })] }, /decisions\[0\].suggested/],
      [{ filePath, decisions: [d({ stakes: 'huge' })] }, /decisions\[0\].stakes/],
      [{ filePath, decisions: [d({ question: '' })] }, /decisions\[0\].question/],
      // DoS guard: agent-controlled strings persisted into the user's file
      // must be capped, not just type-checked.
      [
        {
          filePath,
          decisions: [
            d({ options: [{ label: 'Keep' }, { label: 'Raise', detail: 'x'.repeat(9000) }] }),
          ],
        },
        /decisions\[0\]\.options\[1\]\.detail/,
      ],
      [
        { filePath, decisions: [d({ contextBefore: 'x'.repeat(9000) })] },
        /decisions\[0\]\.contextBefore/,
      ],
      // Resolves fine (a real file in the allowed directory) but was never
      // added to this session's filePaths.
      [{ filePath: otherFilePath, decisions: [d()] }, /not part of this session/],
      // Does not resolve at all: a distinct 400 that reports the real
      // resolution failure rather than masquerading as the case above.
      [{ filePath: '/elsewhere/x.md', decisions: [d()] }, /Access denied|cannot resolve/],
    ];
    for (const [body, re] of cases) {
      const res = await post(body);
      expect(res.status, JSON.stringify(body).slice(0, 80)).toBe(400);
      expect(((await res.json()) as { error: string }).error).toMatch(re);
    }
  });

  it('trims the author and caps it at 64 chars', async () => {
    // Anything the agent sends lands in the user's file, so the byline is
    // cut to fit rather than written out in full.
    const { filePath, post } = await setup();
    expect(
      (await post({ filePath, author: `  ${'a'.repeat(200)}  `, decisions: [d()] })).status,
    ).toBe(201);
    const c = parseComments(await readFile(filePath, 'utf8')).comments[0];
    expect(c.author).toBe('a'.repeat(64));
  });

  it('refuses a second deck while one is pending', async () => {
    const { filePath, post } = await setup();
    expect((await post({ filePath, decisions: [d()] })).status).toBe(201);
    const res = await post({ filePath, decisions: [d()] });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toMatch(
      /an earlier deck is still waiting for the user to send it/,
    );
  });
});

describe('a deck in a review the reader started (#503)', () => {
  const CONTENT = '# Spec\n\nThe cap is 3 seats.\n\nInvites are optional.\n';

  /** The reader's review of the file, on their agent's turn after a first batch. */
  async function readersReview() {
    const s = await setup(CONTENT, fakeHome, undefined, 'user');
    const url = `/api/review-sessions/${s.sessionId}`;
    const send = async (path: string, body: unknown = {}) => {
      const res = await s.app.request(`${url}/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
    const wait = async () =>
      (await (await s.app.request(`${url}/wait?timeout=5`)).json()) as Record<string, unknown>;
    const first = wait();
    await vi.waitFor(async () => {
      expect((await send('batch', { prompt: 'First.', commentIds: ['k1'] })).body).toEqual({
        ok: true,
      });
    });
    expect(await first).toMatchObject({ status: 'batch', commentIds: ['k1'] });
    return { ...s, send, wait };
  }

  it('says whose review it went into', async () => {
    const mine = await readersReview();
    const posted = await mine.post({ filePath: mine.filePath, decisions: [d()] });
    expect(posted.status).toBe(201);
    expect(await posted.json()).toMatchObject({ origin: 'user' });
    const agents = await setup();
    const own = await agents.post({ filePath: agents.filePath, decisions: [d()] });
    expect(await own.json()).toMatchObject({ origin: 'agent' });
  });

  it('gives its answers to the deck, and the review goes on', async () => {
    const { filePath, sessionId, post, send, wait, reviewSessions } = await readersReview();
    const deck = (await (await post({ filePath, decisions: [d()] })).json()) as {
      askId: string;
      commentIds: string[];
    };
    const answers = reviewSessions.waitForAsk(deck.askId)!;
    const [commentId] = deck.commentIds;
    const verdict = { option: 1, label: 'Raise' };
    const raw = setVerdict(await readFile(filePath, 'utf8'), commentId, verdict, '', 'Dennis');
    await writeFile(filePath, raw, 'utf8');
    const expected = [{ commentId, verdict, note: '' }];
    expect((await send('decisions/send', { askId: deck.askId, expected })).status).toBe(200);
    expect(await answers).toMatchObject({
      status: 'decided',
      decisions: [{ commentId, verdict }],
    });

    expect(reviewSessions.getSession(sessionId)!.status).toBe('open');
    // The agent is still at the first batch, so the next one waits for it to ask for more.
    const next = await send('batch', { prompt: 'Second.', commentIds: ['k2'] });
    expect(next.body).toEqual({ ok: true, queued: true });
    expect(await wait()).toMatchObject({ status: 'batch', commentIds: ['k2'] });
  });

  it('ends the deck when the reader ends the review, and keeps their last comments', async () => {
    const { filePath, post, send, wait, reviewSessions } = await readersReview();
    const { askId } = (await (await post({ filePath, decisions: [d()] })).json()) as {
      askId: string;
    };
    const answers = reviewSessions.waitForAsk(askId)!;
    await send('finish', { prompt: 'Last.', commentIds: ['k2'] });
    expect(await answers).toEqual({ status: 'no_reply', reason: 'done_without_reply' });
    expect(await wait()).toEqual({ status: 'done', prompt: 'Last.' });
  });

  it('is refused while a question is waiting there, or for a file it does not have', async () => {
    const { filePath, otherFilePath, post, send } = await readersReview();
    const elsewhere = await post({ filePath: otherFilePath, decisions: [d({ anchor: 'Other' })] });
    expect(elsewhere.status).toBe(400);
    expect(((await elsewhere.json()) as { error: string }).error).toMatch(
      /not part of this session/,
    );

    const questions = [{ filePath, anchor: 'Invites', text: 'For whom?' }];
    expect((await send('agent-comments', { mode: 'ask', questions })).status).toBe(201);
    const before = await readFile(filePath, 'utf8');
    const refused = await post({ filePath, decisions: [d()] });
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: string }).error).toMatch(
      /a question asked with mdr_ask is still waiting for the user's answer/,
    );
    expect(await readFile(filePath, 'utf8')).toBe(before);
  });

  it('takes along a comment reworded since it was sent, and gives it once', async () => {
    const { filePath, post, send, wait, reviewSessions } = await readersReview();
    const deck = (await (await post({ filePath, decisions: [d()] })).json()) as {
      askId: string;
      commentIds: string[];
    };
    const answers = reviewSessions.waitForAsk(deck.askId)!;
    /** Sent during the deck, as it reads now: its agent is busy with that, so it waits. */
    const sendNow = async (id: string) => {
      const { comments } = parseComments(await readFile(filePath, 'utf8'));
      const replyIds = standingKeys(comments, filePath).get(id)!;
      const sent = await send('batch', { prompt: 'p', commentIds: [id], replyIds });
      expect(sent.body).toEqual({ ok: true, queued: true });
    };
    const comment = async (anchor: string, text: string, id: string) =>
      writeFile(
        filePath,
        insertComment(
          await readFile(filePath, 'utf8'),
          anchor,
          text,
          'Dennis',
          undefined,
          undefined,
          undefined,
          id,
        ),
      );
    await comment('Invites', 'For whom?', 'reworded');
    await sendNow('reworded');
    await comment('Spec', 'Which one?', 'as-sent');
    await sendNow('as-sent');
    await writeFile(
      filePath,
      (await readFile(filePath, 'utf8')).replace('For whom?', 'For everyone?'),
    );

    const [commentId] = deck.commentIds;
    const verdict = { option: 0, label: 'Keep' };
    await writeFile(
      filePath,
      setVerdict(await readFile(filePath, 'utf8'), commentId, verdict, '', 'Dennis'),
    );
    const expected = [{ commentId, verdict, note: '' }];
    expect((await send('decisions/send', { askId: deck.askId, expected })).status).toBe(200);
    // Not marked as changed since the agent got it: it never did.
    expect(await answers).toMatchObject({
      comments: [{ commentId: 'reworded', anchor: 'Invites', text: 'For everyone?', replies: [] }],
    });
    const carried = ((await answers) as { comments: object[] }).comments;
    expect(carried).toHaveLength(1);
    expect(carried[0]).not.toHaveProperty('revisit');
    expect(await wait()).toMatchObject({ status: 'batch', commentIds: ['as-sent'] });
  });

  it('leaves the same comment of a copy of the file in the queue', async () => {
    const { filePath, otherFilePath, post, send, wait, reviewSessions } = await readersReview();
    await send('files', { filePaths: [otherFilePath] });
    const { askId, commentIds } = (await (await post({ filePath, decisions: [d()] })).json()) as {
      askId: string;
      commentIds: string[];
    };
    const answers = reviewSessions.waitForAsk(askId)!;
    const noted = (raw: string, text: string) =>
      insertComment(raw, 'Invites', text, 'Dennis', undefined, undefined, undefined, 'both');
    const deckFile = await readFile(filePath, 'utf8');
    await writeFile(otherFilePath, noted(CONTENT, 'For whom?'));
    const keysIn = async (path: string) =>
      standingKeys(parseComments(await readFile(path, 'utf8')).comments, path).get('both')!;
    await writeFile(filePath, noted(deckFile, 'For whom?'));
    const replyIds = [...(await keysIn(filePath)), ...(await keysIn(otherFilePath))];
    await send('batch', { prompt: 'p', commentIds: ['both'], replyIds });

    const verdict = { option: 0, label: 'Keep' };
    const answered = setVerdict(noted(deckFile, 'Everyone?'), commentIds[0], verdict, '', 'Dennis');
    await writeFile(filePath, answered);
    const expected = [{ commentId: commentIds[0], verdict, note: '' }];
    expect((await send('decisions/send', { askId, expected })).status).toBe(200);
    expect(await answers).toMatchObject({ comments: [{ text: 'Everyone?' }] });
    expect(await wait()).toMatchObject({ status: 'batch', commentIds: ['both'] });
  });

  it('tells an agent that asks a question meanwhile what it is waiting for', async () => {
    const { filePath, post, send } = await readersReview();
    await post({ filePath, decisions: [d()] });
    const questions = [{ filePath, anchor: 'Invites', text: 'For whom?' }];
    const refused = await send('agent-comments', { mode: 'ask', questions });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatch(/a deck is still waiting for the user to send it/);
  });

  it('says the review is over when it ends while the deck is on its way', async () => {
    const { filePath, sessionId, post, reviewSessions } = await readersReview();
    const real = reviewSessions.persistBeforeAsking.bind(reviewSessions);
    vi.spyOn(reviewSessions, 'persistBeforeAsking').mockImplementation(async () => {
      await real();
      reviewSessions.abort(sessionId, 'user_cancelled');
    });
    const refused = await post({ filePath, decisions: [d()] });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: 'session not found or already finished' });
  });

  it('is told to try again while something else is being written there', async () => {
    const { filePath, sessionId, post, reviewSessions } = await readersReview();
    const held = reviewSessions.reserveAsk(sessionId)!;
    const refused = await post({ filePath, decisions: [d()] });
    held.release();
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: string }).error).toMatch(/try again in a moment/);
    expect((await post({ filePath, decisions: [d()] })).status).toBe(201);
  });
});

describe('POST /focus validation', () => {
  it('refuses more than 5 cites on a decision', async () => {
    const { filePath, post } = await setup();
    const cites = Array.from({ length: 6 }, () => ({ anchor: 'Invites are optional' }));
    const res = await post({ filePath, decisions: [d({ cites })] });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe(
      'decisions[0].cites must have at most 5 entries',
    );
  });

  it.each([
    ['missing', undefined],
    ['blank', '   \n'],
  ])('requires an unless when suggested is set (%s)', async (_n, unless) => {
    const { filePath, post } = await setup();
    const res = await post({ filePath, decisions: [d({ unless })] });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe(
      'decisions[0].unless is required when suggested is set',
    );
  });

  it('caps unless at 8 KB and stores it trimmed in the marker', async () => {
    const { filePath, post } = await setup();
    const tooLong = await post({ filePath, decisions: [d({ unless: 'x'.repeat(8 * 1024 + 1) })] });
    expect(tooLong.status).toBe(400);
    expect(((await tooLong.json()) as { error: string }).error).toMatch(/unless exceeds maximum/);

    const ok = await post({ filePath, decisions: [d({ unless: '  The cap stops mattering.  ' })] });
    expect(ok.status).toBe(201);
    const c = parseComments(await readFile(filePath, 'utf8')).comments[0];
    expect(c.decision?.unless).toBe('The cap stops mattering.');
  });

  it('accepts a decision with no suggestion and no unless', async () => {
    const { filePath, post } = await setup();
    const res = await post({
      filePath,
      decisions: [d({ suggested: undefined, unless: undefined })],
    });
    expect(res.status).toBe(201);
  });
});

describe('POST /focus cites', () => {
  it('finds a cite in the formatted text the reader sees', async () => {
    const { filePath, post } = await setup(
      '# Spec\n\nThe **cap** is 3 seats.\n\nInvites are `optional` today.\n',
    );
    const res = await post({
      filePath,
      decisions: [
        d({
          anchor: 'is 3 seats',
          cites: [{ anchor: 'Invites are optional today' }, { anchor: 'nowhere' }],
        }),
      ],
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { warnings: string[] };
    expect(body.warnings).toEqual(['decisions[0].cites[1]: anchor not found: "nowhere"']);
    const c = parseComments(await readFile(filePath, 'utf8')).comments[0];
    expect(c.decision?.cites).toEqual([{ anchor: 'Invites are optional today' }]);
  });
});

describe('POST /focus keeps earlier decks', () => {
  const spec = (over: Record<string, unknown> = {}) => ({
    why: 'w',
    stakes: 'minor' as const,
    options: [{ label: 'A' }, { label: 'B' }],
    ...over,
  });

  async function twoSessions() {
    const s = await setup(
      '# Spec\n\nThe cap is 3 seats.\n\nInvites are optional.\n\nBilling is monthly.\n',
    );
    const create = await s.app.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [s.filePath], origin: 'agent', clientId: 'other' }),
    });
    const { sessionId: otherId } = (await create.json()) as { sessionId: string };
    return { ...s, otherId };
  }

  function put(
    content: string,
    id: string,
    text: string,
    extras: Record<string, unknown>,
    anchor = 'Billing is monthly',
  ) {
    return insertComment(content, anchor, text, 'Agent', undefined, undefined, undefined, id, {
      agentInitiated: true,
      ...extras,
    } as never);
  }

  it('leaves every earlier marker byte for byte and reports nothing superseded', async () => {
    const { filePath, post } = await twoSessions();
    let md = await readFile(filePath, 'utf8');
    // Ended unanswered, ended answered, ended with replies, unknown session
    // with the flag cleared.
    md = put(md, 'ended', 'Ended?', { decision: spec() }, 'cap is 3 seats');
    md = put(md, 'answered', 'Answered?', { decision: spec() }, 'Spec');
    md = setVerdict(md, 'answered', { option: 0, label: 'A' }, '');
    md = put(md, 'replied', 'Replied?', { decision: spec() }, 'Invites are optional');
    md = transformCommentMarkers(md, (cm) =>
      cm?.id === 'replied'
        ? {
            type: 'replace',
            comment: {
              ...cm,
              replies: [
                {
                  id: 'r1',
                  text: 'agent chimed in',
                  author: 'Claude',
                  timestamp: 't',
                  agent: true,
                },
              ],
            },
          }
        : { type: 'keep' },
    );
    md = put(md, 'gone', 'Gone?', { decision: spec(), sessionId: 'rev_gone' }, 'Billing is');
    await writeFile(filePath, md, 'utf8');
    const before = parseComments(md).comments;

    const res = await post({ filePath, decisions: [d({ anchor: 'Billing is monthly' })] });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { superseded: number; warnings: string[] };
    expect(body.superseded).toBe(0);
    expect(body.warnings.some((w) => w.includes('earlier deck'))).toBe(false);
    const after = parseComments(await readFile(filePath, 'utf8')).comments;
    for (const old of before) {
      expect(after.find((c) => c.id === old.id)).toEqual(old);
    }
    expect(after).toHaveLength(before.length + 1);
  });

  it('keeps an unanswered decision from an unknown session that still expects a reply', async () => {
    const { filePath, post } = await setup();
    let md = await readFile(filePath, 'utf8');
    md = put(
      md,
      'foreign',
      'Foreign?',
      { decision: spec(), expectsReply: true, sessionId: 'rev_other_server' },
      'cap is 3 seats',
    );
    await writeFile(filePath, md, 'utf8');
    const res = await post({ filePath, decisions: [d({ anchor: 'Invites are optional' })] });
    expect(res.status).toBe(201);
    expect(((await res.json()) as { superseded: number }).superseded).toBe(0);
    expect(parseComments(await readFile(filePath, 'utf8')).comments.map((c) => c.id)).toContain(
      'foreign',
    );
  });

  it('keeps a legacy sent decision and reports nothing superseded', async () => {
    const { filePath, post } = await setup();
    let md = await readFile(filePath, 'utf8');
    md = put(
      md,
      'sent',
      'Sent?',
      { decision: spec({ sentAt: '2026-01-01T00:00:00Z' }) },
      'cap is 3 seats',
    );
    await writeFile(filePath, md, 'utf8');
    const res = await post({ filePath, decisions: [d({ anchor: 'Invites are optional' })] });
    const body = (await res.json()) as { superseded: number; warnings: string[] };
    expect(body.superseded).toBe(0);
    expect(body.warnings).toEqual([]);
    expect(parseComments(await readFile(filePath, 'utf8')).comments.map((c) => c.id)).toContain(
      'sent',
    );
  });

  it('a failed anchor supersedes nothing', async () => {
    const { filePath, post } = await setup();
    let md = await readFile(filePath, 'utf8');
    md = put(md, 'ended', 'Ended?', { decision: spec() }, 'cap is 3 seats');
    await writeFile(filePath, md, 'utf8');
    const res = await post({ filePath, decisions: [d({ anchor: 'not in the file' })] });
    expect(res.status).toBe(400);
    expect(await readFile(filePath, 'utf8')).toBe(md);
  });
});

describe('POST /focus reservation', () => {
  it('a racing mdr_ask while a deck is reserved gets 409', async () => {
    const { app, reviewSessions, filePath, sessionId } = await setup();
    const reservation = reviewSessions.reserveAsk(sessionId)!;
    expect(reservation).not.toBeNull();
    const res = await app.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'ask',
        questions: [{ filePath, anchor: 'cap is 3 seats', text: 'Why?' }],
      }),
    });
    expect(res.status).toBe(409);
    expect(parseComments(await readFile(filePath, 'utf8')).comments).toHaveLength(0);
    reservation.release();
  });

  it('a close that lands before the write wins: 409 and nothing written', async () => {
    const { reviewSessions, filePath, sessionId, post } = await setup();
    const original = await readFile(filePath, 'utf8');
    const real = reviewSessions.reserveAsk.bind(reviewSessions);
    vi.spyOn(reviewSessions, 'reserveAsk').mockImplementation((id) => {
      const r = real(id);
      reviewSessions.abort(id, 'user_cancelled');
      return r;
    });
    const res = await post({ filePath, decisions: [d()] });
    expect(res.status).toBe(409);
    expect(await readFile(filePath, 'utf8')).toBe(original);
    expect(reviewSessions.getPendingAsks(sessionId)).toEqual([]);
    vi.restoreAllMocks();
  });

  it('a close that lands after the write is queued, then ends the committed deck', async () => {
    const { reviewSessions, filePath, sessionId, post } = await setup();
    const real = reviewSessions.recordAgentComments.bind(reviewSessions);
    vi.spyOn(reviewSessions, 'recordAgentComments').mockImplementation((id, n) => {
      real(id, n);
      // The deck is on disk and not yet registered: the close must wait.
      reviewSessions.abort(id, 'user_cancelled');
      expect(reviewSessions.getSession(id)?.status).toBe('open');
    });
    const res = await post({ filePath, decisions: [d()] });
    vi.restoreAllMocks();
    expect(res.status).toBe(201);
    const { askId } = (await res.json()) as { askId: string };
    expect(reviewSessions.getSession(sessionId)?.status).toBe('aborted');
    expect(reviewSessions.getSettledAsk(sessionId, askId)).toEqual({
      status: 'no_reply',
      reason: 'cancelled',
    });
    // The deck's markers survive with the flag cleared (the existing abort path).
    await vi.waitFor(async () => {
      const c = parseComments(await readFile(filePath, 'utf8')).comments[0];
      expect(c.decision).toBeDefined();
      expect(c.expectsReply).toBeUndefined();
    });
  });
});

describe('finish and agent-done while a close is held', () => {
  async function held(path: 'finish' | 'agent-done') {
    const s = await setup();
    let md = await readFile(s.filePath, 'utf8');
    md = insertComment(
      md,
      'cap is 3 seats',
      'Why 3?',
      'Claude',
      undefined,
      undefined,
      undefined,
      'q1',
      {
        agentInitiated: true,
        expectsReply: true,
        sessionId: s.sessionId,
      },
    );
    await writeFile(s.filePath, md, 'utf8');
    s.reviewSessions.recordAgentComments(s.sessionId, 1);
    const { askId } = s.reviewSessions.addAsk(s.sessionId, [
      { commentId: 'q1', filePath: s.filePath, anchor: 'cap is 3 seats', text: 'Why 3?' },
    ]);
    const release = s.reviewSessions.holdClose(s.sessionId)!;
    const res = await s.app.request(`/api/review-sessions/${s.sessionId}/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    return { ...s, askId, md, release, res };
  }

  it.each(['finish', 'agent-done'] as const)(
    '/%s leaves the ask and markers alone until the hold releases',
    async (path) => {
      const { reviewSessions, sessionId, askId, filePath, md, release, res } = await held(path);
      expect(res.status).toBe(200);
      expect(reviewSessions.getSession(sessionId)?.status).toBe('open');
      expect(reviewSessions.getPendingAsks(sessionId)).toHaveLength(1);
      expect(reviewSessions.getSettledAsk(sessionId, askId)).toBeUndefined();
      expect(await readFile(filePath, 'utf8')).toBe(md);

      release();
      await vi.waitFor(() => expect(reviewSessions.getSession(sessionId)?.status).not.toBe('open'));
      expect(reviewSessions.getSettledAsk(sessionId, askId)).toEqual({
        status: 'no_reply',
        reason: 'done_without_reply',
      });
      await vi.waitFor(async () => {
        const c = parseComments(await readFile(filePath, 'utf8')).comments[0];
        expect(c.expectsReply).toBeUndefined();
      });
    },
  );
});

describe('the focus beta gate', () => {
  const OFF = 'Critique is off. Turn on "Critique (beta)" in md-redline settings.';

  it('answers 403 and writes nothing when the setting is off', async () => {
    const offHome = await realpath(await mkdtemp(join(tmpdir(), 'mdr-focus-off-')));
    try {
      const s = await setup(undefined, offHome);
      const before = await readFile(s.filePath, 'utf8');
      const res = await s.post({ filePath: s.filePath, decisions: [d()] });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: OFF });
      expect(await readFile(s.filePath, 'utf8')).toBe(before);
    } finally {
      await rm(offHome, { recursive: true, force: true });
    }
  });

  it('answers 403 when the setting is explicitly false', async () => {
    const offHome = await realpath(await mkdtemp(join(tmpdir(), 'mdr-focus-off-')));
    try {
      await writeFile(
        join(offHome, '.md-redline.json'),
        JSON.stringify({ settings: { enableFocus: false } }),
        'utf8',
      );
      const s = await setup(undefined, offHome);
      const res = await s.post({ filePath: s.filePath, decisions: [d()] });
      expect(res.status).toBe(403);
    } finally {
      await rm(offHome, { recursive: true, force: true });
    }
  });

  it('still delivers Send on an existing deck after the setting is turned off', async () => {
    const liveHome = await realpath(await mkdtemp(join(tmpdir(), 'mdr-focus-live-')));
    try {
      await writeFile(
        join(liveHome, '.md-redline.json'),
        JSON.stringify({ settings: { enableFocus: true } }),
        'utf8',
      );
      const s = await setup(undefined, liveHome);
      const res = await s.post({ filePath: s.filePath, decisions: [d()] });
      expect(res.status).toBe(201);
      const { askId, commentIds } = (await res.json()) as { askId: string; commentIds: string[] };
      const waiter = s.reviewSessions.waitForAsk(askId)!;
      await writeFile(
        join(liveHome, '.md-redline.json'),
        JSON.stringify({ settings: { enableFocus: false } }),
        'utf8',
      );
      const raw = setVerdict(
        await readFile(s.filePath, 'utf8'),
        commentIds[0],
        { option: 1, label: 'Raise' },
        '',
        'Dennis',
      );
      await writeFile(s.filePath, raw, 'utf8');
      const send = await s.app.request(`/api/review-sessions/${s.sessionId}/decisions/send`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          askId,
          expected: [
            { commentId: commentIds[0], verdict: { option: 1, label: 'Raise' }, note: '' },
          ],
        }),
      });
      expect(send.status).toBe(200);
      expect(((await waiter) as { status: string }).status).toBe('decided');
    } finally {
      await rm(liveHome, { recursive: true, force: true });
    }
  });
});

describe('POST /api/review-sessions/:id/decisions/send', () => {
  type Expected = Array<{ commentId: string; verdict: Verdict | null; note: string }>;

  async function deck() {
    const s = await setup();
    const res = await s.post({
      filePath: s.filePath,
      decisions: [
        d({ question: 'Q1', stakes: 'blocks' }),
        d({ question: 'Q2', anchor: 'Invites are optional', stakes: 'shapes' }),
        d({ question: 'Q3', anchor: 'Spec', stakes: 'minor' }),
      ],
    });
    const { askId, commentIds } = (await res.json()) as { askId: string; commentIds: string[] };
    const waiter = s.reviewSessions.waitForAsk(askId)!;
    const send = (body: unknown) =>
      s.app.request(`/api/review-sessions/${s.sessionId}/decisions/send`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    // Q1 picks option 1 with a note, Q2 is Discuss, Q3 stays unanswered.
    const answer = async () => {
      let raw = await readFile(s.filePath, 'utf8');
      raw = setVerdict(raw, commentIds[0], { option: 1, label: 'Raise' }, 'go to 5', 'Dennis');
      raw = setVerdict(raw, commentIds[1], { discuss: true }, 'why optional?', 'Dennis');
      await writeFile(s.filePath, raw, 'utf8');
      return raw;
    };
    const expected: Expected = [
      { commentId: commentIds[0], verdict: { option: 1, label: 'Raise' }, note: 'go to 5' },
      { commentId: commentIds[1], verdict: { discuss: true }, note: 'why optional?' },
      { commentId: commentIds[2], verdict: null, note: '' },
    ];
    const wait = () =>
      s.app.request(`/api/review-sessions/${s.sessionId}/asks/${askId}/wait?timeout=30`);
    return { ...s, askId, commentIds, waiter, send, answer, expected, wait };
  }

  /** Holds the next write of `path` until the returned `release` is called. */
  function holdWrite(path: string) {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let reached!: () => void;
    const hit = new Promise<void>((r) => (reached = r));
    writeHook.current = async (p) => {
      if (p !== path) return;
      writeHook.current = null;
      reached();
      await gate;
    };
    return { hit, release };
  }

  function failWrite(path: string) {
    writeHook.current = async (p) => {
      if (p !== path) return;
      writeHook.current = null;
      throw new Error('disk on fire');
    };
  }

  it('delivers the verdicts, compacts the markers and records the deck', async () => {
    const { filePath, commentIds, waiter, send, answer, expected, reviewSessions, sessionId } =
      await deck();
    await answer();

    const res = await send({
      askId: (await reviewSessions.getPendingAsks(sessionId))[0].askId,
      expected,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, decided: 2, skipped: 1 });
    const result = (await waiter) as Extract<AskResult, { status: 'decided' }>;
    expect(result).toEqual({
      status: 'decided',
      decisions: [
        {
          commentId: commentIds[0],
          question: 'Q1',
          verdict: { option: 1, label: 'Raise' },
          note: 'go to 5',
          matchesSuggestion: false,
        },
        {
          commentId: commentIds[1],
          question: 'Q2',
          verdict: { discuss: true },
          note: 'why optional?',
        },
        { commentId: commentIds[2], question: 'Q3', verdict: { skipped: true } },
      ],
      comments: [],
    });
    const all = parseComments(await readFile(filePath, 'utf8')).comments;
    // The skipped decision stays for later, a decision no deck owns; the
    // others are compact threads.
    const later = all.find((c) => c.id === commentIds[2])!;
    expect(later.decision).toBeDefined();
    expect(later.expectsReply).toBeUndefined();
    expect(later.decided).toBeUndefined();
    const after = all.filter((c) => c !== later);
    expect(after.map((c) => c.id).sort()).toEqual([commentIds[0], commentIds[1]].sort());
    for (const c of after) {
      expect(c.decision).toBeUndefined();
      expect(c.expectsReply).toBeUndefined();
      expect(c.decided?.sentAt).toBeDefined();
    }
    const q1 = after.find((c) => c.id === commentIds[0])!;
    expect(q1.status).toBe('resolved');
    expect(q1.replies?.[0].text).toBe('Decided: Raise. go to 5');
    expect(reviewSessions.getPendingAsks(sessionId)).toEqual([]);
    const session = reviewSessions.getSession(sessionId)!;
    expect(session.status).toBe('open');
    expect(session.lastDeck).toEqual({ sentAt: q1.decided!.sentAt, decided: 2, skipped: 1 });
  });

  it('reports a marker deleted by hand as skipped with reason removed', async () => {
    const { filePath, commentIds, waiter, send, answer, expected, askId } = await deck();
    const raw = await answer();
    await writeFile(
      filePath,
      transformCommentMarkers(raw, (c) =>
        c?.id === commentIds[2] ? { type: 'remove' } : { type: 'keep' },
      ),
      'utf8',
    );
    expect((await send({ askId, expected })).status).toBe(200);
    const result = (await waiter) as Extract<AskResult, { status: 'decided' }>;
    expect(result.decisions[2]).toEqual({
      commentId: commentIds[2],
      question: 'Q3',
      verdict: { skipped: true, reason: 'removed' },
    });
  });

  it('400 when askId is missing', async () => {
    const { send, answer, expected } = await deck();
    await answer();
    const res = await send({ expected });
    expect(res.status).toBe(400);
  });

  it('400 for unknown, duplicate or missing ids', async () => {
    const { send, answer, expected, askId, filePath } = await deck();
    const raw = await answer();
    const unknown = [...expected, { commentId: 'cmt_nope', verdict: null, note: '' }];
    const dup = [...expected, expected[0]];
    const missing = expected.slice(1);
    for (const e of [unknown, dup, missing]) {
      const res = await send({ askId, expected: e });
      expect(res.status).toBe(400);
    }
    expect(await readFile(filePath, 'utf8')).toBe(raw);
  });

  it('expected with no answers is 400', async () => {
    const { send, askId, commentIds, filePath, reviewSessions, sessionId } = await deck();
    const before = await readFile(filePath, 'utf8');
    const res = await send({
      askId,
      expected: commentIds.map((id) => ({ commentId: id, verdict: null, note: '' })),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe('nothing to send');
    expect(await readFile(filePath, 'utf8')).toBe(before);
    expect(reviewSessions.getPendingAsks(sessionId)).toHaveLength(1);
  });

  it('delivers an own answer as final: resolved, with the words as the decision', async () => {
    const { filePath, commentIds, waiter, send, askId } = await deck();
    let raw = await readFile(filePath, 'utf8');
    raw = setVerdict(raw, commentIds[0], { own: true }, 'Keep the current behavior.', 'Dennis');
    await writeFile(filePath, raw, 'utf8');
    const res = await send({
      askId,
      expected: [
        { commentId: commentIds[0], verdict: { own: true }, note: 'Keep the current behavior.' },
        { commentId: commentIds[1], verdict: null, note: '' },
        { commentId: commentIds[2], verdict: null, note: '' },
      ],
    });
    expect(res.status).toBe(200);
    const result = (await waiter) as Extract<AskResult, { status: 'decided' }>;
    expect(result.decisions[0]).toEqual({
      commentId: commentIds[0],
      question: 'Q1',
      verdict: { own: true },
      note: 'Keep the current behavior.',
      matchesSuggestion: false,
    });
    const q1 = parseComments(await readFile(filePath, 'utf8')).comments.find(
      (c) => c.id === commentIds[0],
    )!;
    expect(q1.status).toBe('resolved');
    expect(q1.decided?.verdict).toBe('own');
    expect(q1.replies?.[0].text).toBe('Decided: Keep the current behavior.');
  });

  it('400 when a Discuss or own answer has no words, and nothing is written', async () => {
    const { send, askId, commentIds, filePath, reviewSessions, sessionId } = await deck();
    const before = await readFile(filePath, 'utf8');
    for (const verdict of [{ discuss: true }, { own: true }] as Verdict[]) {
      const res = await send({
        askId,
        expected: [
          { commentId: commentIds[0], verdict, note: '  ' },
          { commentId: commentIds[1], verdict: null, note: '' },
          { commentId: commentIds[2], verdict: null, note: '' },
        ],
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe(
        'every Discuss and own answer needs a note',
      );
    }
    expect(await readFile(filePath, 'utf8')).toBe(before);
    expect(reviewSessions.getPendingAsks(sessionId)).toHaveLength(1);
  });

  it('an own answer on disk does not match a Discuss expected for it: 409 retry', async () => {
    const { filePath, send, askId, commentIds } = await deck();
    let raw = await readFile(filePath, 'utf8');
    raw = setVerdict(raw, commentIds[0], { own: true }, 'same words', 'Dennis');
    await writeFile(filePath, raw, 'utf8');
    const res = await send({
      askId,
      expected: [
        { commentId: commentIds[0], verdict: { discuss: true }, note: 'same words' },
        { commentId: commentIds[1], verdict: null, note: '' },
        { commentId: commentIds[2], verdict: null, note: '' },
      ],
    });
    expect(res.status).toBe(409);
    expect(await readFile(filePath, 'utf8')).toBe(raw);
  });

  it('409 when the askId names no pending deck', async () => {
    const { send, answer, expected } = await deck();
    await answer();
    const res = await send({ askId: 'ask_nope', expected });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe('that deck is no longer pending');
  });

  it('expected mismatch (a card answered in another tab that this tab saw unanswered): 409 retry, nothing written, ask still pending', async () => {
    const { filePath, send, answer, expected, askId, commentIds, reviewSessions, sessionId } =
      await deck();
    let raw = await answer();
    // Another tab answered Q3 after this tab built its payload.
    raw = setVerdict(raw, commentIds[2], { option: 0, label: 'Keep' }, '', 'Dennis');
    await writeFile(filePath, raw, 'utf8');
    const res = await send({ askId, expected });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'answers still saving', retry: true });
    expect(await readFile(filePath, 'utf8')).toBe(raw);
    expect(reviewSessions.getPendingAsks(sessionId)).toHaveLength(1);
    expect(reviewSessions.isSending(askId)).toBe(false);
  });

  it("a mismatch on the client's one resend is final: 409 without retry, nothing written", async () => {
    const { filePath, send, answer, expected, askId, commentIds, reviewSessions, sessionId } =
      await deck();
    let raw = await answer();
    raw = setVerdict(raw, commentIds[2], { option: 0, label: 'Keep' }, '', 'Dennis');
    await writeFile(filePath, raw, 'utf8');
    const res = await send({ askId, expected, retry: true });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'your answers changed in another window. Reopen the deck and send again.',
    });
    expect(await readFile(filePath, 'utf8')).toBe(raw);
    expect(reviewSessions.getPendingAsks(sessionId)).toHaveLength(1);
    expect(reviewSessions.isSending(askId)).toBe(false);
  });

  it('a resend that matches disk is delivered', async () => {
    const { send, answer, expected, askId } = await deck();
    await answer();
    const res = await send({ askId, expected, retry: true });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, decided: 2, skipped: 1 });
  });

  it('GET /asks lists the deck with its question ids in order, its file and when it was posted', async () => {
    const { app, sessionId, askId, commentIds, filePath } = await deck();
    const res = await app.request(`/api/review-sessions/${sessionId}/asks`);
    expect(await res.json()).toEqual({
      asks: [{ askId, kind: 'focus', commentIds, filePath, createdAt: expect.any(String) }],
    });
  });

  it.each([
    ['note', (e: Expected) => [{ ...e[0], note: 'go to 6' }, e[1], e[2]]],
    ['label', (e: Expected) => [{ ...e[0], verdict: { option: 1, label: 'Lower' } }, e[1], e[2]]],
    ['option', (e: Expected) => [{ ...e[0], verdict: { option: 0, label: 'Raise' } }, e[1], e[2]]],
    ['kind', (e: Expected) => [e[0], { ...e[1], verdict: { option: 0, label: 'Keep' } }, e[2]]],
    [
      'a verdict the disk lacks',
      (e: Expected) => [e[0], e[1], { ...e[2], verdict: { option: 0, label: 'Keep' } }],
    ],
  ] as const)('a %s that differs from disk is 409 retry', async (_n, mutate) => {
    const { send, answer, expected, askId } = await deck();
    await answer();
    const res = await send({ askId, expected: mutate(expected) });
    expect(res.status).toBe(409);
  });

  it('a note that differs only in surrounding whitespace matches', async () => {
    const { send, answer, expected, askId } = await deck();
    await answer();
    const res = await send({
      askId,
      expected: [{ ...expected[0], note: '  go to 5 ' }, expected[1], expected[2]],
    });
    expect(res.status).toBe(200);
  });

  it('repeat send after success returns the same counts', async () => {
    const { send, answer, expected, askId } = await deck();
    await answer();
    const first = await send({ askId, expected });
    expect(await first.json()).toEqual({ ok: true, decided: 2, skipped: 1 });
    const again = await send({ askId, expected });
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ ok: true, decided: 2, skipped: 1 });
  });

  it('a re-poll during a slow write parks and gets decided', async () => {
    const { filePath, send, answer, expected, askId, wait } = await deck();
    await answer();
    const held = holdWrite(filePath);
    const sending = send({ askId, expected });
    await held.hit;
    const poll = Promise.resolve(wait());
    // The poll must park, not answer pending or 404, while the write is held.
    let polled = false;
    void poll.then(() => (polled = true));
    await new Promise((r) => setTimeout(r, 50));
    expect(polled).toBe(false);
    held.release();
    expect((await sending).status).toBe(200);
    expect(await (await poll).json()).toMatchObject({ status: 'decided' });
  });

  it('release during the write is a no-op and the deck is delivered', async () => {
    const { app, filePath, send, answer, expected, askId, sessionId, waiter } = await deck();
    await answer();
    const held = holdWrite(filePath);
    const sending = send({ askId, expected });
    await held.hit;
    const rel = await app.request(`/api/review-sessions/${sessionId}/asks/${askId}/release`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(rel.status).toBe(200);
    expect(await rel.json()).toEqual({ sending: true });
    held.release();
    expect((await sending).status).toBe(200);
    await expect(waiter).resolves.toMatchObject({ status: 'decided' });
    const after = parseComments(await readFile(filePath, 'utf8')).comments;
    // Two answered and compacted; the skipped one stays for later.
    expect(after.filter((c) => c.decided !== undefined)).toHaveLength(2);
  });

  it('End review during the write: delivered first, then the session closes', async () => {
    const { app, filePath, send, answer, expected, askId, sessionId, reviewSessions, waiter } =
      await deck();
    await answer();
    const held = holdWrite(filePath);
    const sending = send({ askId, expected });
    await held.hit;
    const done = await app.request(`/api/review-sessions/${sessionId}/agent-done`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(done.status).toBe(200);
    // Not closed yet, so there is no review as it closed to answer with.
    expect(await done.json()).toEqual({ ok: true });
    expect(reviewSessions.getSession(sessionId)?.status).toBe('open');
    held.release();
    expect((await sending).status).toBe(200);
    await expect(waiter).resolves.toMatchObject({ status: 'decided' });
    await vi.waitFor(() => expect(reviewSessions.getSession(sessionId)?.status).toBe('done'));
    expect(reviewSessions.getSettledAsk(sessionId, askId)).toMatchObject({ status: 'decided' });
    const after = parseComments(await readFile(filePath, 'utf8')).comments;
    // Two answered and compacted; the skipped one stays for later.
    expect(after.filter((c) => c.decided !== undefined)).toHaveLength(2);
  });

  it('cancel during the write: delivered first, then the session aborts', async () => {
    const { app, filePath, send, answer, expected, askId, sessionId, reviewSessions, waiter } =
      await deck();
    await answer();
    const held = holdWrite(filePath);
    const sending = send({ askId, expected });
    await held.hit;
    const cancelled = await app.request(`/api/review-sessions/${sessionId}/abort`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(await cancelled.json()).toEqual({ ok: true });
    expect(reviewSessions.getSession(sessionId)?.status).toBe('open');
    held.release();
    expect((await sending).status).toBe(200);
    await expect(waiter).resolves.toMatchObject({ status: 'decided' });
    expect(reviewSessions.getSession(sessionId)?.status).toBe('aborted');
  });

  it('write failure: ask pending again, file unchanged', async () => {
    const { filePath, send, answer, expected, askId, reviewSessions, sessionId } = await deck();
    const raw = await answer();
    failWrite(filePath);
    const res = await send({ askId, expected });
    expect(res.status).toBe(500);
    expect(await readFile(filePath, 'utf8')).toBe(raw);
    expect(reviewSessions.getPendingAsks(sessionId).map((a) => a.askId)).toEqual([askId]);
    expect(reviewSessions.isSending(askId)).toBe(false);
    expect(reviewSessions.getSendRecord(askId)).toBeNull();
    // And it can be sent again.
    expect((await send({ askId, expected })).status).toBe(200);
  });

  it('write failure with a deferred close: no_reply with that reason', async () => {
    const { app, filePath, send, answer, expected, askId, sessionId, reviewSessions, waiter } =
      await deck();
    const raw = await answer();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let reached!: () => void;
    const hit = new Promise<void>((r) => (reached = r));
    writeHook.current = async (p) => {
      if (p !== filePath) return;
      writeHook.current = null;
      reached();
      await gate;
      throw new Error('disk on fire');
    };
    const sending = send({ askId, expected });
    await hit;
    await app.request(`/api/review-sessions/${sessionId}/abort`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    release();
    expect((await sending).status).toBe(500);
    await expect(waiter).resolves.toEqual({ status: 'no_reply', reason: 'cancelled' });
    expect(reviewSessions.getSession(sessionId)?.status).toBe('aborted');
    // The verdicts on disk were never compacted.
    expect(parseComments(await readFile(filePath, 'utf8')).comments.map((c) => c.decided)).toEqual(
      parseComments(raw).comments.map(() => undefined),
    );
  });

  it('a release during the write, then a failed write: the deck ends released and a new ask can be posted', async () => {
    const {
      app,
      filePath,
      send,
      answer,
      expected,
      askId,
      sessionId,
      reviewSessions,
      waiter,
      post,
    } = await deck();
    await answer();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let reached!: () => void;
    const hit = new Promise<void>((r) => (reached = r));
    writeHook.current = async (p) => {
      if (p !== filePath) return;
      writeHook.current = null;
      reached();
      await gate;
      throw new Error('disk on fire');
    };
    const sending = send({ askId, expected });
    await hit;
    const rel = await app.request(`/api/review-sessions/${sessionId}/asks/${askId}/release`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(await rel.json()).toEqual({ sending: true });
    release();
    expect((await sending).status).toBe(500);
    await expect(waiter).resolves.toEqual({ status: 'no_reply', reason: 'released' });
    expect(reviewSessions.getPendingAsks(sessionId)).toEqual([]);
    expect(reviewSessions.getSession(sessionId)?.status).toBe('open');
    // The markers stay as a record but no longer ask.
    const after = parseComments(await readFile(filePath, 'utf8')).comments;
    expect(after.some((c) => c.expectsReply)).toBe(false);
    // The agent is not blocked: a new deck posts.
    const next = await post({ filePath, decisions: [d({ question: 'Again?' })] });
    expect(next.status).toBe(201);
  });

  it('a failed persist writes nothing', async () => {
    const { filePath, send, answer, expected, askId, reviewSessions, sessionId } = await deck();
    const raw = await answer();
    reviewSessions.setPersistNow(() => {
      throw new Error('no space');
    });
    const res = await send({ askId, expected });
    expect(res.status).toBe(500);
    expect(await readFile(filePath, 'utf8')).toBe(raw);
    expect(reviewSessions.getPendingAsks(sessionId).map((a) => a.askId)).toEqual([askId]);
    expect(reviewSessions.getSendRecord(askId)).toBeNull();
    reviewSessions.setPersistNow(null);
  });

  it('restart after the persist but before the file write: the ask is pending again', async () => {
    const { filePath, send, answer, expected, askId, reviewSessions, sessionId } = await deck();
    const raw = await answer();
    let snapshot: PersistedStoreState | null = null;
    reviewSessions.setPersistNow(() => {
      snapshot = JSON.parse(JSON.stringify(reviewSessions.exportState()));
    });
    // The process "dies" in the write: the file never changes.
    failWrite(filePath);
    await send({ askId, expected });
    expect(await readFile(filePath, 'utf8')).toBe(raw);
    expect(snapshot).not.toBeNull();

    const restarted = new ReviewSessionStore();
    restarted.restoreState(snapshot!, { now: new Date(), savedAt: Date.now() });
    expect(restarted.getSendRecord(askId)).not.toBeNull();
    await reconcileRestoredSends(restarted, (p) => readFile(p, 'utf8'));
    expect(restarted.getPendingAsks(sessionId).map((a) => a.askId)).toEqual([askId]);
    expect(restarted.getSendRecord(askId)).toBeNull();
    expect(restarted.getSettledAsk(sessionId, askId)).toBeUndefined();
    restarted.dispose();
  });

  it('restart after the file write: settled with the stored result, byte-identical', async () => {
    const { send, answer, expected, askId, reviewSessions, sessionId, waiter } = await deck();
    await answer();
    let snapshot: PersistedStoreState | null = null;
    reviewSessions.setPersistNow(() => {
      // Only the first persist (before the write); settleSend persists again.
      snapshot ??= JSON.parse(JSON.stringify(reviewSessions.exportState()));
    });
    expect((await send({ askId, expected })).status).toBe(200);
    const original = await waiter;

    const restarted = new ReviewSessionStore();
    restarted.restoreState(snapshot!, { now: new Date(), savedAt: Date.now() });
    await reconcileRestoredSends(restarted, (p) => readFile(p, 'utf8'));
    expect(restarted.getPendingAsks(sessionId)).toEqual([]);
    expect(JSON.stringify(restarted.getSettledAsk(sessionId, askId))).toBe(
      JSON.stringify(original),
    );
    expect(restarted.getSession(sessionId)?.lastDeck).toEqual(
      reviewSessions.getSession(sessionId)?.lastDeck,
    );
    restarted.dispose();
  });

  it('restart with a stored result and an unreadable file ends send_state_lost, not reopened', async () => {
    const { send, answer, expected, askId, reviewSessions, sessionId } = await deck();
    await answer();
    let snapshot: PersistedStoreState | null = null;
    reviewSessions.setPersistNow(() => {
      snapshot ??= JSON.parse(JSON.stringify(reviewSessions.exportState()));
    });
    expect((await send({ askId, expected })).status).toBe(200);

    const restarted = new ReviewSessionStore();
    restarted.restoreState(snapshot!, { now: new Date(), savedAt: Date.now() });
    expect(restarted.getSendRecord(askId)).not.toBeNull();
    await reconcileRestoredSends(restarted, async () => {
      throw new Error('EIO');
    });
    expect(restarted.getPendingAsks(sessionId)).toEqual([]);
    expect(restarted.getSettledAsk(sessionId, askId)).toEqual({
      status: 'no_reply',
      reason: 'send_state_lost',
    });
    expect(restarted.getSendRecord(askId)).toBeNull();
    restarted.dispose();
  });

  it('restart with the deck written but no stored result: ends send_state_lost, not unsendable', async () => {
    const { send, answer, expected, askId, reviewSessions, sessionId, filePath } = await deck();
    await answer();
    // A snapshot from before the send: the deck pending, nothing stored.
    const early = JSON.parse(JSON.stringify(reviewSessions.exportState())) as PersistedStoreState;
    expect((await send({ askId, expected })).status).toBe(200);
    expect(
      parseComments(await readFile(filePath, 'utf8')).comments.some((c) => c.decided !== undefined),
    ).toBe(true);

    const restarted = new ReviewSessionStore();
    restarted.restoreState(early, { now: new Date(), savedAt: Date.now() });
    expect(restarted.getPendingAsks(sessionId)).toHaveLength(1);
    await reconcileRestoredSends(restarted, (p) => readFile(p, 'utf8'));
    expect(restarted.getPendingAsks(sessionId)).toEqual([]);
    expect(restarted.getSettledAsk(sessionId, askId)).toEqual({
      status: 'no_reply',
      reason: 'send_state_lost',
    });
    expect(restarted.reserveAsk(sessionId)).not.toBeNull();
    restarted.dispose();
  });

  it('restart with a pending deck that was never sent leaves it pending', async () => {
    const { answer, askId, reviewSessions, sessionId } = await deck();
    await answer();
    const state = JSON.parse(JSON.stringify(reviewSessions.exportState())) as PersistedStoreState;
    const restarted = new ReviewSessionStore();
    restarted.restoreState(state, { now: new Date(), savedAt: Date.now() });
    await reconcileRestoredSends(restarted, (p) => readFile(p, 'utf8'));
    expect(restarted.getPendingAsks(sessionId).map((a) => a.askId)).toEqual([askId]);
    restarted.dispose();
  });

  describe('comments the reader left while deciding', () => {
    async function withComments() {
      const s = await deck();
      const raw = await s.answer();
      const createdAt = s.reviewSessions.getPendingAsks(s.sessionId)[0].createdAt;
      const before = new Date(Date.parse(createdAt) - 1000).toISOString();
      const stamp = (id: string, ts: string) => (cm: MdComment | null) =>
        cm?.id === id
          ? { type: 'replace' as const, comment: { ...cm, timestamp: ts } }
          : { type: 'keep' as const };
      let md = raw;
      md = insertComment(
        md,
        'cap is 3 seats',
        'Is 3 per org?',
        'Dennis',
        undefined,
        undefined,
        undefined,
        'c_at',
      );
      md = transformCommentMarkers(md, stamp('c_at', createdAt));
      md = addReply(md, 'c_at', 'per workspace, I mean', 'Dennis');
      md = insertComment(
        md,
        'Invites are optional',
        'Old note',
        'Dennis',
        undefined,
        undefined,
        undefined,
        'c_old',
      );
      md = transformCommentMarkers(md, stamp('c_old', before));
      md = insertComment(
        md,
        'Invites are optional',
        'Agent note',
        'Claude',
        undefined,
        undefined,
        undefined,
        'c_agent',
        { agentInitiated: true },
      );
      md = insertComment(
        md,
        'Spec',
        'Done already',
        'Dennis',
        undefined,
        undefined,
        undefined,
        'c_resolved',
      );
      md = transformCommentMarkers(md, (cm) =>
        cm?.id === 'c_resolved'
          ? { type: 'replace', comment: { ...cm, status: 'resolved', resolved: true } }
          : { type: 'keep' },
      );
      md = insertComment(
        md,
        'Spec',
        'Already sent',
        'Dennis',
        undefined,
        undefined,
        undefined,
        'c_sent',
      );
      await writeFile(s.filePath, md, 'utf8');
      s.reviewSessions.markSent(s.sessionId, ['c_sent'], []);
      return s;
    }

    it('carries open reader comments made since the deck, with their reply texts', async () => {
      const { send, askId, expected, waiter } = await withComments();
      expect((await send({ askId, expected })).status).toBe(200);
      const result = (await waiter) as Extract<AskResult, { status: 'decided' }>;
      expect(result.comments).toEqual([
        {
          commentId: 'c_at',
          anchor: 'cap is 3 seats',
          text: 'Is 3 per org?',
          replies: ['per workspace, I mean'],
        },
      ]);
    });

    it('leaves comments for another open session on the same file', async () => {
      const { send, askId, expected, waiter, app, filePath, reviewSessions, sessionId } =
        await withComments();
      const create = await app.request('/api/review-sessions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ filePaths: [filePath], origin: 'agent', clientId: 'other' }),
      });
      expect(create.status).toBe(201);
      expect((await send({ askId, expected })).status).toBe(200);
      const result = (await waiter) as Extract<AskResult, { status: 'decided' }>;
      expect(result.comments).toEqual([]);
      const session = reviewSessions.getSession(sessionId)!;
      expect(session.sentCommentIds).not.toContain('c_at');
    });

    it('records the answers it sent, and not the decision left for later', async () => {
      const { send, askId, expected, reviewSessions, sessionId, filePath, commentIds } =
        await withComments();
      expect((await send({ askId, expected })).status).toBe(200);
      const sent = reviewSessions.getSession(sessionId)!.sentReplyIds;
      const lastReplyKey = (id: string) => {
        const c = parseComments(readFileSync(filePath, 'utf8')).comments.find((c) => c.id === id)!;
        return c.replies?.length ? replyKey(c.replies.at(-1)!) : null;
      };
      // Q1 was decided, Q2 is a Discuss, Q3 had no answer to send.
      expect(sent).toContain(lastReplyKey(commentIds[0]));
      expect(sent).toContain(lastReplyKey(commentIds[1]));
      expect(lastReplyKey(commentIds[2])).toBeNull();
      expect(sent.some((k) => k.endsWith(`~${lastReplyKey('c_at')}`))).toBe(true);
      // And how the carried comment reads.
      expect(sent).toHaveLength(4);
    });

    it('ordinary Send no longer offers a carried comment', async () => {
      const { send, askId, expected, reviewSessions, sessionId, filePath } = await withComments();
      expect((await send({ askId, expected })).status).toBe(200);
      const session = reviewSessions.getSession(sessionId)!;
      const comments = parseComments(await readFile(filePath, 'utf8')).comments;
      const sent = [sentInSession(session)];
      expect(isCommentSent('c_at', sent, standingKeys(comments, filePath))).toBe(true);
      // Reworded since, it is offered.
      const reworded = comments.map((c) => ({ ...c, text: `${c.text}, please` }));
      expect(isCommentSent('c_at', sent, standingKeys(reworded, filePath))).toBe(false);
    });

    // The agent answered it and the reader reopened it: only the page knows that.
    it('carries one the reader wants looked at again, and records that', async () => {
      const { send, askId, expected, waiter, reviewSessions, sessionId, filePath } =
        await withComments();
      const answer = { id: 'r9', text: 'Per org', author: 'Claude', timestamp: 't', agent: true };
      const answered = transformCommentMarkers(await readFile(filePath, 'utf8'), (cm) =>
        cm?.id === 'c_at'
          ? { type: 'replace', comment: { ...cm, replies: [answer] } }
          : { type: 'keep' },
      );
      await writeFile(filePath, answered, 'utf8');
      const comments = parseComments(answered).comments;
      reviewSessions.markSent(sessionId, ['c_at'], standingKeys(comments, filePath).get('c_at')!);
      expect((await send({ askId, expected, again: 'c_at' })).status).toBe(400);
      const again = againKey('c_at', 'a wish');
      expect((await send({ askId, expected, again: [again] })).status).toBe(200);
      const result = (await waiter) as Extract<AskResult, { status: 'decided' }>;
      expect(result.comments).toMatchObject([{ commentId: 'c_at', revisit: true }]);
      const sent = [sentInSession(reviewSessions.getSession(sessionId)!)];
      const asked = standingKeys(comments, filePath, (c) => againKey(c.id, 'a wish'));
      expect(isCommentSent('c_at', sent, asked)).toBe(true);
    });
  });
});

describe('PUT /api/file', () => {
  it('returns the mtime of its own write when another write follows it', async () => {
    const { app, filePath } = await setup();
    const put = (content: string) =>
      app.request('/api/file', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: filePath, content }),
      });
    let mtimeA = 0;
    let bWritten!: () => void;
    const bDone = new Promise<void>((r) => (bWritten = r));
    let pb: Promise<Response> | null = null;
    writeHook.current = async (p, content) => {
      if (p !== filePath) return;
      if (content === 'A\n') {
        // While A holds the lock, B queues behind it.
        pb = Promise.resolve(put('B\n'));
        writeHook.after = () => {
          mtimeA = statSync(filePath).mtimeMs;
          writeHook.after = null;
          // The next stat of the file waits for B's write (or 300ms, when B
          // is still queued behind this request's lock).
          statHook.current = (target) => {
            if (target !== filePath) return undefined;
            statHook.current = null;
            return Promise.race([bDone, new Promise<void>((r) => setTimeout(r, 300))]);
          };
        };
      } else if (content === 'B\n') {
        await new Promise((r) => setTimeout(r, 20));
        writeHook.after = () => {
          writeHook.after = null;
          writeHook.current = null;
          bWritten();
        };
      }
    };
    const resA = await put('A\n');
    const bodyA = (await resA.json()) as { mtime: number };
    await pb;
    statHook.current = null;
    expect(bodyA.mtime).toBe(mtimeA);
    expect(statSync(filePath).mtimeMs).not.toBe(mtimeA);
  });
});

describe('buildDecidedResult', () => {
  function marker(extra: Partial<MdComment['decision']> = {}, replyVerdict?: object): MdComment {
    return {
      id: 'd1',
      anchor: 'a',
      text: 'Cap?',
      author: 'Claude',
      timestamp: 't',
      agentInitiated: true,
      expectsReply: true,
      sessionId: 's1',
      decision: {
        why: 'w',
        stakes: 'blocks',
        options: [{ label: 'Keep 3' }, { label: 'Raise 5' }, { label: 'No cap' }],
        ...extra,
      },
      replies: replyVerdict
        ? [
            {
              id: 'r1',
              text: '',
              author: 'U',
              timestamp: 't',
              verdict: replyVerdict as never,
            },
          ]
        : [],
    };
  }
  const q = [{ commentId: 'd1', filePath: 'f', anchor: 'a', text: 'Cap?' }];

  it('reports the stored label when the current option text differs', () => {
    const m = marker({}, { option: 1, label: 'Raise to five' });
    const [d] = buildDecidedResult(q, [m]);
    expect(d.verdict).toEqual({ option: 1, label: 'Raise to five' });
  });

  it('sets matchesSuggestion by index, and omits it without a suggestion', () => {
    const hit = buildDecidedResult(q, [
      marker({ suggested: 1, unless: 'u' }, { option: 1, label: 'Raise 5' }),
    ]);
    expect(hit[0].matchesSuggestion).toBe(true);
    const miss = buildDecidedResult(q, [
      marker({ suggested: 1, unless: 'u' }, { option: 0, label: 'Keep 3' }),
    ]);
    expect(miss[0].matchesSuggestion).toBe(false);
    const none = buildDecidedResult(q, [marker({}, { option: 0, label: 'Keep 3' })]);
    expect('matchesSuggestion' in none[0]).toBe(false);
    const discuss = buildDecidedResult(q, [
      marker({ suggested: 1, unless: 'u' }, { discuss: true }),
    ]);
    expect('matchesSuggestion' in discuss[0]).toBe(false);
  });

  it('reports an own answer as not taking the suggestion', () => {
    const own = buildDecidedResult(q, [marker({ suggested: 1, unless: 'u' }, { own: true })]);
    expect(own[0].verdict).toEqual({ own: true });
    expect(own[0].matchesSuggestion).toBe(false);
    const plain = buildDecidedResult(q, [marker({}, { own: true })]);
    expect('matchesSuggestion' in plain[0]).toBe(false);
  });
});
