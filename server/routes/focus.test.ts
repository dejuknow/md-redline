import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { createAppFull } from '../index';
import { parseComments } from '../../src/lib/comment-parser';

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
