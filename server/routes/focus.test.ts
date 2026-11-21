import { describe, expect, it, beforeAll, afterAll, vi } from 'vitest';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { createAppFull } from '../index';
import { buildDecidedResult } from './focus';
import {
  insertComment,
  parseComments,
  setVerdict,
  transformCommentMarkers,
} from '../../src/lib/comment-parser';
import type { AskResult } from '../review-sessions';
import type { MdComment } from '../../src/types';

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

describe('POST /focus supersede', () => {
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

  it('removes only ended unanswered decisions (all four marker kinds)', async () => {
    const { reviewSessions, filePath, otherId, post } = await twoSessions();
    let md = await readFile(filePath, 'utf8');
    // 1. ended deck, never answered: no verdict, no replies, flag cleared.
    md = put(md, 'ended', 'Ended?', { decision: spec() }, 'cap is 3 seats');
    // 2. live deck from another session: its ask is pending and the flag is set.
    md = put(md, 'live', 'Live?', { decision: spec(), expectsReply: true, sessionId: otherId });
    // 3. legacy marker whose flag was cleared while its ask stays live.
    md = put(md, 'legacy', 'Legacy?', { decision: spec() }, 'Invites are optional');
    // 4. answered decision on an ended deck.
    md = put(md, 'answered', 'Answered?', { decision: spec() }, 'Spec');
    md = setVerdict(md, 'answered', { option: 0, label: 'A' }, '');
    await writeFile(filePath, md, 'utf8');
    reviewSessions.recordAgentComments(otherId, 2);
    reviewSessions.addAsk(
      otherId,
      ['live', 'legacy'].map((commentId) => ({ commentId, filePath, anchor: 'x', text: 'q' })),
      'focus',
    );

    const res = await post({ filePath, decisions: [d({ anchor: 'Billing is monthly' })] });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { superseded: number; warnings: string[] };
    expect(body.superseded).toBe(1);
    expect(body.warnings).toContain('removed 1 unanswered decisions from an earlier deck');
    const ids = parseComments(await readFile(filePath, 'utf8')).comments.map((c) => c.id);
    expect(ids).not.toContain('ended');
    expect(ids).toEqual(expect.arrayContaining(['live', 'legacy', 'answered']));
  });

  it('keeps a replied decision as an ordinary comment', async () => {
    const { filePath, post } = await setup();
    let md = await readFile(filePath, 'utf8');
    md = put(md, 'replied', 'Ended?', { decision: spec(), expectsReply: true }, 'cap is 3 seats');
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
    await writeFile(filePath, md, 'utf8');
    const res = await post({ filePath, decisions: [d({ anchor: 'Invites are optional' })] });
    expect(res.status).toBe(201);
    expect(((await res.json()) as { superseded: number }).superseded).toBe(1);
    const kept = parseComments(await readFile(filePath, 'utf8')).comments.find(
      (c) => c.id === 'replied',
    )!;
    expect(kept.decision).toBeUndefined();
    expect(kept.expectsReply).toBeUndefined();
    expect(kept.replies).toHaveLength(1);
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
        matchesSuggestion: false,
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
});
