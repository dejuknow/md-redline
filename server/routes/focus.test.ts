import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { createAppFull } from '../index';
import { parseComments, setVerdict, transformCommentMarkers } from '../../src/lib/comment-parser';
import type { AskResult } from '../review-sessions';

let fakeHome: string;
beforeAll(async () => {
  fakeHome = await realpath(await mkdtemp(join(tmpdir(), 'mdr-focus-home-')));
});
afterAll(async () => {
  await rm(fakeHome, { recursive: true, force: true });
});

async function setup(content = '# Spec\n\nThe cap is 3 seats.\n\nInvites are optional.\n') {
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
    homeDir: fakeHome,
    platformName: 'linux',
  });
  const create = await app.request('/api/review-sessions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ filePaths: [filePath], origin: 'agent' }),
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
      /send or end the current deck first/,
    );
  });
});

describe('POST /api/review-sessions/:id/decisions/send', () => {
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
    const send = () =>
      s.app.request(`/api/review-sessions/${s.sessionId}/decisions/send`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
      });
    return { ...s, askId, commentIds, waiter, send };
  }

  it('reports option, discuss, and skipped verdicts in deck order and clears expectsReply', async () => {
    const { filePath, commentIds, waiter, send, reviewSessions, sessionId } = await deck();
    let raw = await readFile(filePath, 'utf8');
    raw = setVerdict(raw, commentIds[0], { option: 1, label: 'Raise' }, 'go to 5', 'Dennis');
    raw = setVerdict(raw, commentIds[1], { discuss: true }, 'why optional?', 'Dennis');
    await writeFile(filePath, raw, 'utf8');

    const res = await send();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, decided: 2, skipped: 1 });
    const result = (await waiter) as Extract<AskResult, { status: 'decided' }>;
    expect(result.status).toBe('decided');
    expect(result.decisions).toEqual([
      {
        commentId: commentIds[0],
        question: 'Q1',
        verdict: { option: 1, label: 'Raise' },
        note: 'go to 5',
      },
      {
        commentId: commentIds[1],
        question: 'Q2',
        verdict: { discuss: true },
        note: 'why optional?',
      },
      { commentId: commentIds[2], question: 'Q3', verdict: { skipped: true } },
    ]);
    const after = parseComments(await readFile(filePath, 'utf8')).comments;
    expect(after.every((c) => c.expectsReply === undefined)).toBe(true);
    expect(after.every((c) => c.decision !== undefined)).toBe(true);
    // Every deck marker is stamped as sent, with one shared time.
    const stamps = new Set(after.map((c) => c.decision?.sentAt));
    expect(stamps.size).toBe(1);
    expect(Number.isNaN(Date.parse([...stamps][0] ?? ''))).toBe(false);
    // Marker order in the file follows anchor position in the document, not
    // deck order, so look Q1's marker up by id rather than by array index.
    const q1Marker = after.find((c) => c.id === commentIds[0]);
    expect(q1Marker?.replies?.[0].verdict).toEqual({ option: 1, label: 'Raise' });
    expect(reviewSessions.getPendingAsks(sessionId)).toEqual([]);
    expect(reviewSessions.getSession(sessionId)?.status).toBe('open');
  });

  it('reports a marker deleted by hand as skipped with reason removed', async () => {
    const { filePath, commentIds, waiter, send } = await deck();
    const raw = await readFile(filePath, 'utf8');
    await writeFile(
      filePath,
      transformCommentMarkers(raw, (c) =>
        c?.id === commentIds[2] ? { type: 'remove' } : { type: 'keep' },
      ),
      'utf8',
    );
    await send();
    const result = (await waiter) as Extract<AskResult, { status: 'decided' }>;
    expect(result.decisions[2]).toEqual({
      commentId: commentIds[2],
      question: 'Q3',
      verdict: { skipped: true, reason: 'removed' },
    });
  });

  it('refuses the ask reply route and leaves the deck untouched', async () => {
    // The inline-reply route resolves an ask with status 'reply' and strips
    // its markers. A deck has to go out through /decisions/send, or the
    // agent gets a shape it cannot read and the user loses the cards.
    const { app, sessionId, askId, commentIds, filePath, reviewSessions } = await deck();
    const before = await readFile(filePath, 'utf8');
    const res = await app.request(`/api/review-sessions/${sessionId}/asks/${askId}/reply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ replies: [{ commentId: commentIds[0], text: 'inline answer' }] }),
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toMatch(/decisions\/send/);
    expect(await readFile(filePath, 'utf8')).toBe(before);
    expect(reviewSessions.getPendingAsks(sessionId).map((a) => a.askId)).toEqual([askId]);
  });

  it('returns 404 when the session has no pending deck', async () => {
    const s = await setup();
    const res = await s.app.request(`/api/review-sessions/${s.sessionId}/decisions/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    });
    expect(res.status).toBe(404);
  });
});
