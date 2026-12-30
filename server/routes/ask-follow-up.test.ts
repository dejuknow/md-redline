import { describe, expect, it, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from 'fs/promises';
import { readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { createAppFull } from '../index';
import { deliverInlineAskReplies } from './review-sessions';
import {
  addReply,
  appendReply,
  insertComment,
  parseComments,
  removeReply,
  setVerdict,
  transformCommentMarkers,
} from '../../src/lib/comment-parser';
import { ReviewSessionStore, type AskResult, type PersistedStoreState } from '../review-sessions';
import type { MdComment } from '../../src/types';
import { selectAgentAsks } from '../../src/lib/agent-asks';
import { replyKey } from '../../src/lib/answered-comments';

// Seams around the server's file write: `before` can hold a write (and with
// it the file lock), `after` acts between an ask's write and its registration.
const writeHook = vi.hoisted(() => ({
  before: null as null | ((path: string) => Promise<void>),
  after: null as null | ((path: string) => void),
}));

vi.mock('../fs-retry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../fs-retry')>();
  return {
    ...actual,
    atomicWriteFile: async (...args: Parameters<typeof actual.atomicWriteFile>) => {
      await writeHook.before?.(String(args[0]));
      await actual.atomicWriteFile(...args);
      writeHook.after?.(String(args[0]));
    },
  };
});

// Per-test teardown, registered by each setup: drains marker writes still
// queued on the file lock, stops the store's sweep, removes the temp dir.
const teardowns: Array<() => Promise<void>> = [];
afterEach(async () => {
  writeHook.before = null;
  writeHook.after = null;
  for (const teardown of teardowns.splice(0)) await teardown();
});

let fakeHome: string;
beforeAll(async () => {
  fakeHome = await realpath(await mkdtemp(join(tmpdir(), 'mdr-followup-home-')));
  await writeFile(
    join(fakeHome, '.md-redline.json'),
    JSON.stringify({ settings: { enableFocus: true } }),
    'utf8',
  );
});
afterAll(async () => {
  await rm(fakeHome, { recursive: true, force: true });
});

const json = (body: unknown) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

/**
 * A sent deck: Q1 decided on an option (a resolved compact thread) and Q2
 * sent as Discuss (an open compact thread the agent must answer).
 */
async function sentDeck() {
  const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-followup-')));
  const filePath = join(tmp, 'spec.md');
  await writeFile(
    filePath,
    '# Spec\n\nThe cap is 3 seats.\n\nInvites are optional.\n\nA reader note here.\n',
    'utf8',
  );
  const { app, reviewSessions } = createAppFull({
    cwd: tmp,
    homeDir: fakeHome,
    platformName: 'linux',
  });
  /**
   * Wait out every write queued on the file lock so far (a session end's
   * cleanup is fire-and-forget). A save with a stale mtime takes the lock,
   * answers 409 and writes nothing.
   */
  const drainFileLock = async () => {
    const res = await app.request('/api/file', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: filePath, content: '', expectedMtime: 1 }),
    });
    expect(res.status).toBe(409);
  };
  teardowns.push(async () => {
    await drainFileLock();
    reviewSessions.dispose();
    await rm(tmp, { recursive: true, force: true });
  });
  const createSession = async (clientId?: string) => {
    const res = await app.request(
      '/api/review-sessions',
      json({ filePaths: [filePath], origin: 'agent', ...(clientId ? { clientId } : {}) }),
    );
    return ((await res.json()) as { sessionId: string }).sessionId;
  };
  const sessionId = await createSession();
  const option = (label: string) => ({ label });
  const deck = await app.request(
    `/api/review-sessions/${sessionId}/focus`,
    json({
      filePath,
      author: 'Claude',
      decisions: [
        {
          anchor: 'cap is 3 seats',
          question: 'Cap at 3?',
          why: 'Only lever.',
          stakes: 'blocks',
          options: [option('Keep'), option('Raise')],
        },
        {
          anchor: 'Invites are optional',
          question: 'Optional invites?',
          why: 'Day one.',
          stakes: 'shapes',
          options: [option('Yes'), option('No')],
        },
      ],
    }),
  );
  expect(deck.status).toBe(201);
  const { askId, commentIds } = (await deck.json()) as { askId: string; commentIds: string[] };
  const [decidedId, discussId] = commentIds;
  let raw = await readFile(filePath, 'utf8');
  raw = setVerdict(raw, decidedId, { option: 1, label: 'Raise' }, '', 'Dennis');
  raw = setVerdict(raw, discussId, { discuss: true }, 'why optional?', 'Dennis');
  await writeFile(filePath, raw, 'utf8');
  const sent = await app.request(
    `/api/review-sessions/${sessionId}/decisions/send`,
    json({
      askId,
      expected: [
        { commentId: decidedId, verdict: { option: 1, label: 'Raise' }, note: '' },
        { commentId: discussId, verdict: { discuss: true }, note: 'why optional?' },
      ],
    }),
  );
  expect(sent.status).toBe(200);

  const marker = async (id: string): Promise<MdComment | undefined> =>
    parseComments(await readFile(filePath, 'utf8')).comments.find((c) => c.id === id);
  const ask = (questions: unknown[], sid = sessionId) =>
    app.request(`/api/review-sessions/${sid}/agent-comments`, json({ mode: 'ask', questions }));
  const askOn = (commentId: string, sid = sessionId, text = 'Because invites drive growth. OK?') =>
    ask([{ filePath, commentId, text, author: 'Claude' }], sid);
  /** Save through PUT /api/file, as the app does, so the inline-reply sweep runs. */
  const save = async (content: string) => {
    const res = await app.request('/api/file', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: filePath, content }),
    });
    expect(res.status).toBe(200);
  };
  const pendingAsk = (sid = sessionId) => reviewSessions.getPendingAsks(sid)[0];
  return {
    app,
    reviewSessions,
    filePath,
    sessionId,
    decidedId,
    discussId,
    marker,
    ask,
    askOn,
    save,
    pendingAsk,
    createSession,
    drainFileLock,
  };
}

type Deck = Awaited<ReturnType<typeof sentDeck>>;

/** Rewrite a marker's sessionId on disk, as if another session had asked on it. */
async function ownedBy(s: Deck, commentId: string, sid: string): Promise<void> {
  const raw = await readFile(s.filePath, 'utf8');
  await writeFile(
    s.filePath,
    transformCommentMarkers(raw, (c) =>
      c?.id === commentId
        ? { type: 'replace', comment: { ...c, sessionId: sid } }
        : { type: 'keep' },
    ),
    'utf8',
  );
}

/** Wait for a best-effort, unawaited file cleanup to land. */
async function eventually(check: () => Promise<boolean>, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('condition never held');
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('mdr_ask on an existing thread (commentId)', () => {
  it('appends the question as an agent reply on a compacted Discuss thread', async () => {
    const s = await sentDeck();
    const before = (await s.marker(s.discussId))!;
    expect(before.agentInitiated).toBe(true);
    expect(before.decided?.verdict).toBe('discuss');

    const res = await s.askOn(s.discussId);
    expect(res.status).toBe(201);
    const { askId } = (await res.json()) as { askId: string };

    const after = (await s.marker(s.discussId))!;
    expect(after.replies).toHaveLength(before.replies!.length + 1);
    const question = after.replies!.at(-1)!;
    expect(question).toMatchObject({
      text: 'Because invites drive growth. OK?',
      author: 'Claude',
      agent: true,
    });
    expect(after.expectsReply).toBe(true);
    expect(after.sessionId).toBe(s.sessionId);
    expect(after.decided).toEqual(before.decided);
    expect(after.replies!.slice(0, -1)).toEqual(before.replies);

    const pending = s.pendingAsk();
    expect(pending.askId).toBe(askId);
    expect(pending.questions).toEqual([
      expect.objectContaining({
        commentId: s.discussId,
        filePath: s.filePath,
        anchor: before.anchor,
        text: 'Because invites drive growth. OK?',
        afterReplyId: question.id,
      }),
    ]);
  });

  it('still asks when an agent writes the file while the question is being written', async () => {
    const s = await sentDeck();
    const before = (await s.marker(s.discussId))!;
    // The file changes once, after the question was worked out and before its
    // write lands: the write is worked out again on the new text, and the
    // first run's claim on the thread must not refuse the second.
    let wrote = false;
    writeHook.before = async (path) => {
      if (wrote || path !== s.filePath) return;
      wrote = true;
      const raw = await readFile(s.filePath, 'utf8');
      await writeFile(s.filePath, `${raw}\nAn agent added this.\n`, 'utf8');
    };
    const res = await s.askOn(s.discussId);
    expect(res.status).toBe(201);
    expect(wrote).toBe(true);
    expect(await readFile(s.filePath, 'utf8')).toContain('An agent added this.');
    const after = (await s.marker(s.discussId))!;
    expect(after.replies).toHaveLength(before.replies!.length + 1);
    expect(s.pendingAsk().questions).toHaveLength(1);
  });

  it('reopens a resolved target so it has a reply field', async () => {
    const s = await sentDeck();
    expect((await s.marker(s.decidedId))!.status).toBe('resolved');
    expect((await s.askOn(s.decidedId)).status).toBe(201);
    const after = (await s.marker(s.decidedId))!;
    expect(after.status).toBe('open');
    expect(after.resolved).toBeUndefined();
  });

  it('is not answered by the reader verdict reply that came before the question', async () => {
    const s = await sentDeck();
    expect((await s.askOn(s.discussId)).status).toBe(201);
    await s.save(await readFile(s.filePath, 'utf8'));
    expect(s.pendingAsk()).toBeDefined();
  });

  it('is answered by a reader reply after the question, and only with that reply', async () => {
    const s = await sentDeck();
    expect((await s.askOn(s.discussId)).status).toBe(201);
    const waiter = s.reviewSessions.waitForAsk(s.pendingAsk().askId)!;
    await s.save(
      addReply(await readFile(s.filePath, 'utf8'), s.discussId, 'Fine, ship it', 'Dennis'),
    );
    expect(await waiter).toEqual({
      status: 'reply',
      replies: [{ questionIndex: 0, text: 'Fine, ship it' }],
      totalQuestions: 1,
    });
    expect(s.reviewSessions.getPendingAsks(s.sessionId)).toEqual([]);
    // The thread stays: verdict, question and answer.
    const after = (await s.marker(s.discussId))!;
    expect(after.replies!.map((r) => r.text)).toEqual([
      'Before deciding: why optional?',
      'Because invites drive growth. OK?',
      'Fine, ship it',
    ]);
    expect(after.expectsReply).toBeUndefined();
  });

  it('an answer counts as sent, so Hand off does not offer it again', async () => {
    const s = await sentDeck();
    expect((await s.askOn(s.discussId)).status).toBe(201);
    const keyOf = async () => replyKey((await s.marker(s.discussId))!.replies!.at(-1)!);
    await s.save(
      addReply(await readFile(s.filePath, 'utf8'), s.discussId, 'Fine, ship it', 'Dennis'),
    );
    expect(s.reviewSessions.getSession(s.sessionId)!.sentReplyIds).toContain(await keyOf());
    // Only what was delivered: a later thought on the thread is still to send.
    await s.save(
      addReply(await readFile(s.filePath, 'utf8'), s.discussId, 'On reflection, no', 'Dennis'),
    );
    expect(s.reviewSessions.getSession(s.sessionId)!.sentReplyIds).not.toContain(await keyOf());
  });

  it('an answer through a save hands the thread back to its prior owner', async () => {
    const s = await sentDeck();
    const other = await s.createSession('second-agent');
    await s.app.request(`/api/review-sessions/${s.sessionId}/agent-done`, json({}));
    expect((await s.askOn(s.discussId, other)).status).toBe(201);
    expect((await s.marker(s.discussId))!.sessionId).toBe(other);
    const waiter = s.reviewSessions.waitForAsk(s.pendingAsk(other).askId)!;
    await s.save(addReply(await readFile(s.filePath, 'utf8'), s.discussId, 'Ship it', 'Dennis'));
    expect((await waiter).status).toBe('reply');
    await s.drainFileLock();
    const after = (await s.marker(s.discussId))!;
    expect(after.sessionId).toBe(s.sessionId);
    expect(after.expectsReply).toBeUndefined();
  });

  it("is not answered by the agent's own later reply", async () => {
    const s = await sentDeck();
    expect((await s.askOn(s.discussId)).status).toBe(201);
    const raw = appendReply(await readFile(s.filePath, 'utf8'), s.discussId, {
      id: 'rep_agent_more',
      text: 'One more thought.',
      author: 'Claude',
      timestamp: new Date().toISOString(),
      agent: true,
    });
    await s.save(raw);
    expect(s.pendingAsk()).toBeDefined();
  });

  it('is not answered when the question reply was deleted (the token is gone)', async () => {
    const s = await sentDeck();
    expect((await s.askOn(s.discussId)).status).toBe(201);
    const token = s.pendingAsk().questions[0].afterReplyId!;
    let raw = removeReply(await readFile(s.filePath, 'utf8'), s.discussId, token);
    raw = addReply(raw, s.discussId, 'an answer to nothing', 'Dennis');
    await s.save(raw);
    expect(s.pendingAsk()).toBeDefined();
  });

  it('rejects a question with both anchor and commentId', async () => {
    const s = await sentDeck();
    const before = await readFile(s.filePath, 'utf8');
    const res = await s.ask([
      { filePath: s.filePath, anchor: 'cap is 3 seats', commentId: s.discussId, text: 'q' },
    ]);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe(
      'questions[0] needs either anchor or commentId, not both',
    );
    expect(await readFile(s.filePath, 'utf8')).toBe(before);
  });

  it('rejects a question with neither anchor nor commentId', async () => {
    const s = await sentDeck();
    const res = await s.ask([{ filePath: s.filePath, text: 'q' }]);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe(
      'questions[0] needs an anchor or a commentId',
    );
  });

  it('400 for a reader-authored thread, with nothing written', async () => {
    const s = await sentDeck();
    let raw = await readFile(s.filePath, 'utf8');
    raw = insertComment(raw, 'A reader note', 'my own note', 'Dennis');
    await writeFile(s.filePath, raw, 'utf8');
    const readerId = parseComments(raw).comments.find((c) => c.text === 'my own note')!.id;
    const res = await s.askOn(readerId);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe(
      'commentId must name an agent comment',
    );
    expect(await readFile(s.filePath, 'utf8')).toBe(raw);
    expect(s.reviewSessions.getPendingAsks(s.sessionId)).toEqual([]);
  });

  it('400 for an unknown commentId, with nothing written', async () => {
    const s = await sentDeck();
    const before = await readFile(s.filePath, 'utf8');
    const res = await s.askOn('cmt_nope');
    expect(res.status).toBe(400);
    expect(await readFile(s.filePath, 'utf8')).toBe(before);
    expect(s.reviewSessions.getPendingAsks(s.sessionId)).toEqual([]);
  });

  it('409 when another session already has a question pending on the thread', async () => {
    const s = await sentDeck();
    expect((await s.askOn(s.discussId)).status).toBe(201);
    const other = await s.createSession('second-agent');
    expect(other).not.toBe(s.sessionId);
    const before = await readFile(s.filePath, 'utf8');
    const res = await s.askOn(s.discussId, other, 'me too?');
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe(
      'that thread already has a pending question',
    );
    expect(await readFile(s.filePath, 'utf8')).toBe(before);
    expect(s.reviewSessions.getPendingAsks(other)).toEqual([]);
  });

  it('abort keeps the thread and its replies, and clears only the flags', async () => {
    const s = await sentDeck();
    expect((await s.askOn(s.discussId)).status).toBe(201);
    const asked = (await s.marker(s.discussId))!;
    const waiter = s.reviewSessions.waitForAsk(s.pendingAsk().askId)!;
    const res = await s.app.request(`/api/review-sessions/${s.sessionId}/abort`, json({}));
    expect(res.status).toBe(200);
    expect(await waiter).toEqual({ status: 'no_reply', reason: 'cancelled' });
    await eventually(async () => (await s.marker(s.discussId))?.expectsReply === undefined);
    const after = (await s.marker(s.discussId))!;
    expect(after.replies).toEqual(asked.replies);
    // The thread goes back to the session that owned it before the question.
    expect(after.sessionId).toBe(s.sessionId);
    expect(after.decided).toEqual(asked.decided);
  });

  it('End review keeps the thread and its replies, and clears only the flags', async () => {
    const s = await sentDeck();
    expect((await s.askOn(s.discussId)).status).toBe(201);
    const asked = (await s.marker(s.discussId))!;
    const waiter = s.reviewSessions.waitForAsk(s.pendingAsk().askId)!;
    const res = await s.app.request(`/api/review-sessions/${s.sessionId}/agent-done`, json({}));
    expect(res.status).toBe(200);
    expect(await waiter).toEqual({ status: 'no_reply', reason: 'done_without_reply' });
    await eventually(async () => (await s.marker(s.discussId))?.expectsReply === undefined);
    const after = (await s.marker(s.discussId))!;
    expect(after.replies).toEqual(asked.replies);
    // The thread goes back to the session that owned it before the question.
    expect(after.sessionId).toBe(s.sessionId);
  });

  it('End review delivers a reply sitting after the question and keeps the thread', async () => {
    const s = await sentDeck();
    expect((await s.askOn(s.discussId)).status).toBe(201);
    const waiter = s.reviewSessions.waitForAsk(s.pendingAsk().askId)!;
    // Written outside the app, so no save sweep ran.
    await writeFile(
      s.filePath,
      addReply(await readFile(s.filePath, 'utf8'), s.discussId, 'late answer', 'Dennis'),
      'utf8',
    );
    await s.app.request(`/api/review-sessions/${s.sessionId}/agent-done`, json({}));
    expect(await waiter).toEqual({
      status: 'reply',
      replies: [{ questionIndex: 0, text: 'late answer' }],
      totalQuestions: 1,
    });
    expect((await s.marker(s.discussId))!.replies!.map((r) => r.text)).toEqual([
      'Before deciding: why optional?',
      'Because invites drive growth. OK?',
      'late answer',
    ]);
  });

  it('400 for a thread another session owns, with nothing written', async () => {
    const s = await sentDeck();
    const other = await s.createSession('second-agent');
    const before = await readFile(s.filePath, 'utf8');
    const res = await s.askOn(s.discussId, other);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe(
      'commentId must name a thread from this session',
    );
    expect(await readFile(s.filePath, 'utf8')).toBe(before);
    expect(s.reviewSessions.getPendingAsks(other)).toEqual([]);
  });

  it('lets a new session ask on a thread whose session has ended', async () => {
    const s = await sentDeck();
    const other = await s.createSession('second-agent');
    await s.app.request(`/api/review-sessions/${s.sessionId}/agent-done`, json({}));
    expect(s.reviewSessions.getSession(s.sessionId)?.status).not.toBe('open');
    expect((await s.askOn(s.discussId, other)).status).toBe(201);
    expect((await s.marker(s.discussId))!.sessionId).toBe(other);
    const { askId } = s.pendingAsk(other);
    await s.app.request(`/api/review-sessions/${other}/asks/${askId}/release`, json({}));
    expect((await s.marker(s.discussId))!.sessionId).toBe(s.sessionId);
  });

  it('release puts back the prior sessionId, and drops it when there was none', async () => {
    const s = await sentDeck();
    // A marker with no sessionId (from before sessions were recorded).
    const raw = await readFile(s.filePath, 'utf8');
    await writeFile(
      s.filePath,
      transformCommentMarkers(raw, (c) => {
        if (c?.id !== s.discussId) return { type: 'keep' };
        const rest = { ...c };
        delete rest.sessionId;
        return { type: 'replace', comment: rest };
      }),
      'utf8',
    );
    expect((await s.askOn(s.discussId)).status).toBe(201);
    expect((await s.marker(s.discussId))!.sessionId).toBe(s.sessionId);
    const { askId } = s.pendingAsk();
    await s.app.request(`/api/review-sessions/${s.sessionId}/asks/${askId}/release`, json({}));
    expect((await s.marker(s.discussId))!.sessionId).toBeUndefined();
  });

  it('release keeps the thread and clears only the flags', async () => {
    const s = await sentDeck();
    expect((await s.askOn(s.discussId)).status).toBe(201);
    const asked = (await s.marker(s.discussId))!;
    const { askId } = s.pendingAsk();
    const res = await s.app.request(
      `/api/review-sessions/${s.sessionId}/asks/${askId}/release`,
      json({}),
    );
    expect(res.status).toBe(200);
    const after = (await s.marker(s.discussId))!;
    expect(after.replies).toEqual(asked.replies);
    expect(after.expectsReply).toBeUndefined();
    // The thread goes back to the session that owned it before the question.
    expect(after.sessionId).toBe(s.sessionId);
  });

  it('/reply resolves the ask but never removes the thread', async () => {
    const s = await sentDeck();
    expect((await s.askOn(s.discussId)).status).toBe(201);
    const asked = (await s.marker(s.discussId))!;
    const { askId } = s.pendingAsk();
    const res = await s.app.request(
      `/api/review-sessions/${s.sessionId}/asks/${askId}/reply`,
      json({ replies: [{ commentId: s.discussId, text: 'ok' }] }),
    );
    expect(res.status).toBe(200);
    const after = (await s.marker(s.discussId))!;
    expect(after.replies).toEqual(asked.replies);
    expect(after.expectsReply).toBeUndefined();
    // The thread goes back to the session that owned it before the question.
    expect(after.sessionId).toBe(s.sessionId);
  });

  it("the asking agent's own mdr_comment reply on the thread does not answer its question", async () => {
    const s = await sentDeck();
    expect((await s.askOn(s.discussId)).status).toBe(201);
    const asked = (await s.marker(s.discussId))!;
    const { askId } = s.pendingAsk();
    const res = await s.app.request(
      `/api/review-sessions/${s.sessionId}/agent-comments`,
      json({
        mode: 'review',
        replies: [{ filePath: s.filePath, commentId: s.discussId, text: 'one more thing' }],
      }),
    );
    expect(res.status).toBe(201);
    // Only the reader answers a question on an existing thread.
    expect(s.pendingAsk()?.askId).toBe(askId);
    expect(s.reviewSessions.getSettledAsk(s.sessionId, askId)).toBeUndefined();
    await s.drainFileLock();
    const after = (await s.marker(s.discussId))!;
    expect(after.replies!.slice(0, asked.replies!.length)).toEqual(asked.replies);
    expect(after.replies!.at(-1)!.text).toBe('one more thing');
    // Still pending on disk, so the reader still sees the question waiting.
    expect(after.expectsReply).toBe(true);
    expect(after.sessionId).toBe(s.sessionId);
    // The reader's answer after it still resolves the ask.
    const waiter = s.reviewSessions.waitForAsk(askId)!;
    await s.save(addReply(await readFile(s.filePath, 'utf8'), s.discussId, 'Sure', 'Dennis'));
    expect(await waiter).toEqual({
      status: 'reply',
      replies: [{ questionIndex: 0, text: 'Sure' }],
      totalQuestions: 1,
    });
  });

  it('a terminal path leaves the flags alone once another session owns the thread', async () => {
    const s = await sentDeck();
    expect((await s.askOn(s.discussId)).status).toBe(201);
    const { askId } = s.pendingAsk();
    // Someone re-pointed the marker at another session (a later follow-up).
    const raw = transformCommentMarkers(await readFile(s.filePath, 'utf8'), (c) =>
      c?.id === s.discussId
        ? { type: 'replace', comment: { ...c, sessionId: 'rev_someone_else' } }
        : { type: 'keep' },
    );
    await writeFile(s.filePath, raw, 'utf8');
    await s.app.request(`/api/review-sessions/${s.sessionId}/asks/${askId}/release`, json({}));
    const after = (await s.marker(s.discussId))!;
    expect(after.expectsReply).toBe(true);
    expect(after.sessionId).toBe('rev_someone_else');
  });

  it('rollback restores the previous flags and removes only the appended reply', async () => {
    const s = await sentDeck();
    // A second agent asks on the resolved thread; its registration then fails.
    const other = await s.createSession('second-agent');
    await ownedBy(s, s.decidedId, other);
    const before = (await s.marker(s.decidedId))!;
    expect(before.sessionId).toBe(other);
    expect(before.expectsReply).toBeUndefined();
    let reservation: ReturnType<typeof s.reviewSessions.reserveAsk> = null;
    writeHook.after = (p) => {
      if (p !== s.filePath || reservation) return;
      reservation = s.reviewSessions.reserveAsk(other);
    };
    const res = await s.askOn(s.decidedId, other);
    writeHook.after = null;
    (reservation as ReturnType<typeof s.reviewSessions.reserveAsk>)?.release();
    expect(res.status).toBe(409);
    const after = (await s.marker(s.decidedId))!;
    expect(after.replies).toEqual(before.replies);
    expect(after.sessionId).toBe(other);
    expect(after.expectsReply).toBeUndefined();
    expect(after.status).toBe('resolved');
    // The thread is free again.
    expect((await s.askOn(s.decidedId, other)).status).toBe(201);
  });

  it('delivers a reply written between the write and the registration', async () => {
    const s = await sentDeck();
    writeHook.after = (p) => {
      if (p !== s.filePath) return;
      writeHook.after = null;
      // The reader answers before the ask exists, so no save sweep can see it.
      const current = readFileSync(p, 'utf8');
      writeFileSync(p, addReply(current, s.discussId, 'already answered', 'Dennis'), 'utf8');
    };
    const res = await s.askOn(s.discussId);
    expect(res.status).toBe(201);
    const { askId } = (await res.json()) as { askId: string };
    expect(s.reviewSessions.getPendingAsks(s.sessionId)).toEqual([]);
    expect(s.reviewSessions.getSettledAsk(s.sessionId, askId)).toEqual({
      status: 'reply',
      replies: [{ questionIndex: 0, text: 'already answered' }],
      totalQuestions: 1,
    });
  });

  it("another session's reply on the thread keeps the question waiting", async () => {
    const s = await sentDeck();
    expect((await s.askOn(s.discussId)).status).toBe(201);
    const other = await s.createSession('second-agent');
    const res = await s.app.request(
      `/api/review-sessions/${other}/agent-comments`,
      json({
        mode: 'review',
        replies: [{ filePath: s.filePath, commentId: s.discussId, text: 'a side note' }],
      }),
    );
    expect(res.status).toBe(201);
    const after = (await s.marker(s.discussId))!;
    expect(after.replies!.at(-1)!.text).toBe('a side note');
    expect(after.expectsReply).toBe(true);
    expect(after.sessionId).toBe(s.sessionId);
    expect(selectAgentAsks([after], s.sessionId).map((c) => c.id)).toEqual([s.discussId]);
    expect(s.pendingAsk()).toBeDefined();
  });

  /**
   * An anchored question of session A whose ask has ended, while its marker
   * cleanup is still queued behind the file lock: session B asks on that
   * marker first. Returns B's question reply id once A's cleanup has run.
   */
  async function lateCleanupRace(endAsk: (s: Deck, askId: string) => Promise<Response | void>) {
    const s = await sentDeck();
    const asked = await s.ask([
      { filePath: s.filePath, anchor: 'A reader note', text: 'Which note?', author: 'Claude' },
    ]);
    expect(asked.status).toBe(201);
    const { askId } = (await asked.json()) as { askId: string };
    const questionId = s.pendingAsk().questions[0].commentId;
    const other = await s.createSession('second-agent');

    // Hold a save, and with it the file lock.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let holding!: () => void;
    const hit = new Promise<void>((r) => (holding = r));
    writeHook.before = async (p) => {
      if (p !== s.filePath) return;
      writeHook.before = null;
      holding();
      await gate;
    };
    const held = s.app.request('/api/file', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: s.filePath, content: await readFile(s.filePath, 'utf8') }),
    });
    await hit;
    // A's ask ends; its cleanup queues behind the held save.
    const ending = endAsk(s, askId);
    await eventually(async () => s.reviewSessions.getPendingAsks(s.sessionId).length === 0);
    // B asks on A's marker in the window (the held save's write lands first).
    let followUpReplyId = '';
    writeHook.after = (p) => {
      if (p !== s.filePath) return;
      writeHook.after = null;
      followUpReplyId = 'rep_b_question';
      const raw = appendReply(readFileSync(p, 'utf8'), questionId, {
        id: followUpReplyId,
        text: 'B asks too',
        author: 'Codex',
        timestamp: new Date().toISOString(),
        agent: true,
      });
      writeFileSync(
        p,
        transformCommentMarkers(raw, (c) =>
          c?.id === questionId
            ? { type: 'replace', comment: { ...c, expectsReply: true, sessionId: other } }
            : { type: 'keep' },
        ),
        'utf8',
      );
      s.reviewSessions.recordAgentComments(other, 1);
      s.reviewSessions.addAsk(other, [
        {
          commentId: questionId,
          filePath: p,
          anchor: 'A reader note',
          text: 'B asks too',
          afterReplyId: followUpReplyId,
        },
      ]);
    };
    release();
    await held;
    await ending;
    await s.drainFileLock();
    const marker = await s.marker(questionId);
    return { s, other, marker, followUpReplyId };
  }

  it("an ended anchored ask's /reply cleanup does not delete a newer follow-up's thread", async () => {
    const { marker, other } = await lateCleanupRace(async (s, askId) =>
      s.app.request(
        `/api/review-sessions/${s.sessionId}/asks/${askId}/reply`,
        json({ replies: [{ commentId: s.pendingAsk().questions[0].commentId, text: 'this' }] }),
      ),
    );
    expect(marker).toBeDefined();
    expect(marker!.replies!.at(-1)!.text).toBe('B asks too');
    expect(marker!.expectsReply).toBe(true);
    expect(marker!.sessionId).toBe(other);
  });

  it("an aborted anchored ask's cleanup does not delete a newer follow-up's thread", async () => {
    const { marker, other } = await lateCleanupRace(async (s) => {
      await s.app.request(`/api/review-sessions/${s.sessionId}/abort`, json({}));
    });
    expect(marker).toBeDefined();
    expect(marker!.replies!.at(-1)!.text).toBe('B asks too');
    expect(marker!.expectsReply).toBe(true);
    expect(marker!.sessionId).toBe(other);
  });

  it('counts as agent activity for the silence guard on a fresh session', async () => {
    const s = await sentDeck();
    const other = await s.createSession('second-agent');
    await ownedBy(s, s.discussId, other);
    expect((await s.askOn(s.discussId, other)).status).toBe(201);
    expect(s.reviewSessions.getPendingAsks(other)).toHaveLength(1);
    expect(s.reviewSessions.getSession(other)!.lastAgentActivityAt).not.toBeNull();
  });
});

describe('restoring a follow-up ask', () => {
  it('delivers a reply that landed while the server was down', async () => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-followup-restore-')));
    teardowns.push(() => rm(tmp, { recursive: true, force: true }));
    const filePath = join(tmp, 'spec.md');
    let raw = insertComment('# T\n\nSome text.\n', 'Some text', 'Discuss this?', 'Claude');
    const id = parseComments(raw).comments[0].id;
    raw = appendReply(raw, id, {
      id: 'rep_q',
      text: 'My answer, OK?',
      author: 'Claude',
      timestamp: '2026-11-20T00:00:00.000Z',
      agent: true,
    });
    raw = addReply(raw, id, 'yes', 'Dennis');
    await writeFile(filePath, raw, 'utf8');
    const now = new Date();
    const state: PersistedStoreState = {
      sessions: [
        {
          id: 'rev_r',
          filePaths: [filePath],
          originalFilePaths: [filePath],
          enableResolve: true,
          origin: 'agent',
          createdAt: now.toISOString(),
          lastHeartbeatAt: now.toISOString(),
          lastAgentActivityAt: now.toISOString(),
          status: 'open',
          sentCommentIds: [],
          sentReplyIds: [],
          waitingForAgent: false,
          waitingForAgentSince: null,
          agentCommentCount: 1,
          livenessShiftMs: 0,
          sessionDoneAt: null,
          terminalReason: null,
          terminalAt: null,
          terminalResult: null,
          queuedBatch: null,
        } as PersistedStoreState['sessions'][number],
      ],
      pendingAsks: [
        {
          askId: 'ask_r',
          sessionId: 'rev_r',
          kind: 'ask',
          createdAt: now.toISOString(),
          questions: [
            { commentId: id, filePath, anchor: 'Some text', text: 'x', afterReplyId: 'rep_q' },
          ],
        },
      ],
      settledAsks: [],
    } as PersistedStoreState;
    const store = new ReviewSessionStore();
    store.restoreState(state, { now, savedAt: now.getTime() });
    expect(store.getPendingAsks('rev_r')).toHaveLength(1);
    const delivered = await deliverInlineAskReplies({
      reviewSessions: store,
      readFileText: (p) => readFile(p, 'utf8'),
      followUpsOnly: true,
      requireComplete: true,
    });
    expect(delivered).toHaveLength(1);
    expect(store.getSettledAsk('rev_r', 'ask_r')).toEqual({
      status: 'reply',
      replies: [{ questionIndex: 0, text: 'yes' }],
      totalQuestions: 1,
    } satisfies AskResult);
    store.dispose();
  });

  it('the restore sweep hands the thread back to its prior owner', async () => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-followup-restore-')));
    teardowns.push(() => rm(tmp, { recursive: true, force: true }));
    const filePath = join(tmp, 'spec.md');
    let raw = insertComment('# T\n\nSome text.\n', 'Some text', 'Discuss this?', 'Claude');
    const id = parseComments(raw).comments[0].id;
    raw = transformCommentMarkers(raw, (c) =>
      c?.id === id
        ? { type: 'replace', comment: { ...c, sessionId: 'rev_r', expectsReply: true } }
        : { type: 'keep' },
    );
    raw = appendReply(raw, id, {
      id: 'rep_q',
      text: 'My answer, OK?',
      author: 'Claude',
      timestamp: '2026-11-20T00:00:00.000Z',
      agent: true,
    });
    raw = addReply(raw, id, 'yes', 'Dennis');
    await writeFile(filePath, raw, 'utf8');
    const now = new Date();
    const state = {
      sessions: [
        {
          id: 'rev_r',
          filePaths: [filePath],
          originalFilePaths: [filePath],
          enableResolve: true,
          origin: 'agent',
          createdAt: now.toISOString(),
          lastHeartbeatAt: now.toISOString(),
          lastAgentActivityAt: now.toISOString(),
          status: 'open',
          sentCommentIds: [],
          sentReplyIds: [],
          waitingForAgent: false,
          waitingForAgentSince: null,
          agentCommentCount: 1,
          livenessShiftMs: 0,
          sessionDoneAt: null,
          terminalReason: null,
          terminalAt: null,
          terminalResult: null,
          queuedBatch: null,
        },
      ],
      pendingAsks: [
        {
          askId: 'ask_r',
          sessionId: 'rev_r',
          kind: 'ask',
          createdAt: now.toISOString(),
          questions: [
            {
              commentId: id,
              filePath,
              anchor: 'Some text',
              text: 'x',
              afterReplyId: 'rep_q',
              prevSessionId: 'rev_prior',
            },
          ],
        },
      ],
      settledAsks: [],
    } as unknown as PersistedStoreState;
    const { reviewSessions, sweepRestoredFollowUps } = createAppFull({
      cwd: tmp,
      homeDir: fakeHome,
      platformName: 'linux',
    });
    teardowns.push(async () => reviewSessions.dispose());
    reviewSessions.restoreState(state, { now, savedAt: now.getTime() });
    await sweepRestoredFollowUps();
    const marker = parseComments(await readFile(filePath, 'utf8')).comments[0];
    expect(marker.sessionId).toBe('rev_prior');
    expect(marker.expectsReply).toBeUndefined();
  });
});

describe('a question that reopened a resolved thread', () => {
  const endWithoutReply: Array<[string, (s: Deck) => unknown]> = [
    [
      'release',
      (s) =>
        s.app.request(
          `/api/review-sessions/${s.sessionId}/asks/${s.pendingAsk().askId}/release`,
          json({}),
        ),
    ],
    ['abort', (s) => s.app.request(`/api/review-sessions/${s.sessionId}/abort`, json({}))],
    [
      'End review',
      (s) => s.app.request(`/api/review-sessions/${s.sessionId}/agent-done`, json({})),
    ],
  ];

  it.each(endWithoutReply)(
    '%s with no reader reply puts the thread back to resolved',
    async (_n, end) => {
      const s = await sentDeck();
      const before = (await s.marker(s.decidedId))!;
      expect(before.status).toBe('resolved');
      expect((await s.askOn(s.decidedId)).status).toBe(201);
      expect((await s.marker(s.decidedId))!.status).toBe('open');
      await end(s);
      await eventually(async () => (await s.marker(s.decidedId))?.expectsReply === undefined);
      const after = (await s.marker(s.decidedId))!;
      expect(after.status).toBe(before.status);
      expect(after.resolved).toBe(before.resolved);
      expect(after.sessionId).toBe(s.sessionId);
      // The question stays on the thread as a record.
      expect(after.replies!.at(-1)!.text).toBe('Because invites drive growth. OK?');
    },
  );

  it('stays open when the reader replied after the question', async () => {
    const s = await sentDeck();
    expect((await s.askOn(s.decidedId)).status).toBe(201);
    await s.save(addReply(await readFile(s.filePath, 'utf8'), s.decidedId, 'Raise it', 'Dennis'));
    await s.drainFileLock();
    const after = (await s.marker(s.decidedId))!;
    expect(after.status).toBe('open');
    expect(after.expectsReply).toBeUndefined();
  });

  it('End review with a reader reply keeps it open', async () => {
    const s = await sentDeck();
    expect((await s.askOn(s.decidedId)).status).toBe(201);
    // Written behind the server's back, so only End review delivers it.
    await writeFile(
      s.filePath,
      addReply(await readFile(s.filePath, 'utf8'), s.decidedId, 'Raise it', 'Dennis'),
      'utf8',
    );
    await s.app.request(`/api/review-sessions/${s.sessionId}/agent-done`, json({}));
    await eventually(async () => (await s.marker(s.decidedId))?.expectsReply === undefined);
    expect((await s.marker(s.decidedId))!.status).toBe('open');
  });

  it('/reply with an answer keeps it open', async () => {
    const s = await sentDeck();
    expect((await s.askOn(s.decidedId)).status).toBe(201);
    const { askId } = s.pendingAsk();
    const res = await s.app.request(
      `/api/review-sessions/${s.sessionId}/asks/${askId}/reply`,
      json({ replies: [{ commentId: s.decidedId, text: 'ok' }] }),
    );
    expect(res.status).toBe(200);
    const after = (await s.marker(s.decidedId))!;
    expect(after.expectsReply).toBeUndefined();
    expect(after.status).toBe('open');
  });

  it('a thread that was open stays open when the ask is released', async () => {
    const s = await sentDeck();
    expect((await s.marker(s.discussId))!.status).not.toBe('resolved');
    expect((await s.askOn(s.discussId)).status).toBe(201);
    const { askId } = s.pendingAsk();
    await s.app.request(`/api/review-sessions/${s.sessionId}/asks/${askId}/release`, json({}));
    const after = (await s.marker(s.discussId))!;
    expect(after.status).not.toBe('resolved');
    expect(after.resolved).toBeUndefined();
  });
});

// #330: the agent hears its answer before the write that hands the thread
// back. That write waits its turn behind the ask's other files, so the agent
// can ask on the same thread again first.
describe('asking on a thread again before its last question handed it back', () => {
  /** An ask by a second agent over two files, with the hand-back stuck on the first. */
  async function stuckHandBack(threadId: (s: Deck) => string, end: 'reply' | 'release') {
    const s = await sentDeck();
    const other = await s.createSession('second-agent');
    await s.app.request(`/api/review-sessions/${s.sessionId}/agent-done`, json({}));
    await s.drainFileLock();
    const id = threadId(s);
    const before = (await s.marker(id))!;
    const first = join(dirname(s.filePath), 'first.md');
    await writeFile(first, '# First\n\nSome words here.\n', 'utf8');
    const added = await s.app.request(
      `/api/review-sessions/${other}/files`,
      json({ filePaths: [first] }),
    );
    expect(added.status).toBe(200);
    const asked = await s.ask(
      [
        { filePath: first, anchor: 'Some words', text: 'Which words?', author: 'Claude' },
        { filePath: s.filePath, commentId: id, text: 'First question?', author: 'Claude' },
      ],
      other,
    );
    expect(asked.status).toBe(201);

    // The first file's clean-up holds up the second file's.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let hit!: () => void;
    const reached = new Promise<void>((resolve) => (hit = resolve));
    writeHook.before = async (path) => {
      if (path !== first) return;
      writeHook.before = null;
      hit();
      await held;
    };
    const { askId } = s.pendingAsk(other);
    const waiter = s.reviewSessions.waitForAsk(askId)!;
    const ended = Promise.resolve(
      end === 'release'
        ? s.app.request(`/api/review-sessions/${other}/asks/${askId}/release`, json({}))
        : s.app.request(
            `/api/review-sessions/${other}/asks/${askId}/reply`,
            json({
              replies: s.pendingAsk(other).questions.map((q) => ({
                commentId: q.commentId,
                text: 'Yes',
              })),
            }),
          ),
    );
    await reached;
    await waiter;
    expect((await s.marker(id))!.sessionId).toBe(other);
    const finish = async () => {
      release();
      expect((await ended).status).toBe(200);
    };
    const endSecond = () =>
      s.app.request(
        `/api/review-sessions/${other}/asks/${s.pendingAsk(other).askId}/release`,
        json({}),
      );
    return { s, other, id, before, finish, endSecond };
  }

  it('gives the thread back to its first owner when the second question ends', async () => {
    const { s, other, id, finish, endSecond } = await stuckHandBack((d) => d.discussId, 'reply');
    expect((await s.askOn(id, other, 'Second question?')).status).toBe(201);
    await finish();
    // The first question's hand-back leaves the second one's thread alone.
    expect(await s.marker(id)).toMatchObject({ sessionId: other, expectsReply: true });
    await endSecond();
    const after = (await s.marker(id))!;
    expect(after.sessionId).toBe(s.sessionId);
    expect(after.expectsReply).toBeUndefined();
  });

  it('resolves again a thread both questions left unanswered', async () => {
    const { s, other, id, before, finish, endSecond } = await stuckHandBack(
      (d) => d.decidedId,
      'release',
    );
    expect(before.status).toBe('resolved');
    expect((await s.askOn(id, other, 'Second question?')).status).toBe(201);
    expect((await s.marker(id))!.status).toBe('open');
    await finish();
    await endSecond();
    expect(await s.marker(id)).toMatchObject({ status: 'resolved', sessionId: s.sessionId });
  });

  it('leaves open a thread whose first question was answered', async () => {
    const { s, other, id, finish, endSecond } = await stuckHandBack((d) => d.decidedId, 'reply');
    expect((await s.askOn(id, other, 'Second question?')).status).toBe(201);
    await finish();
    await endSecond();
    expect(await s.marker(id)).toMatchObject({ status: 'open', sessionId: s.sessionId });
  });

  it('hands the thread back when the second question is refused and undone', async () => {
    const { s, other, id, finish } = await stuckHandBack((d) => d.discussId, 'reply');
    // Something takes the ask slot between the write and the registration.
    let reservation: ReturnType<typeof s.reviewSessions.reserveAsk> = null;
    writeHook.after = (p) => {
      if (p !== s.filePath || reservation) return;
      reservation = s.reviewSessions.reserveAsk(other);
    };
    const refused = await s.askOn(id, other, 'Second question?');
    writeHook.after = null;
    (reservation as ReturnType<typeof s.reviewSessions.reserveAsk>)?.release();
    expect(refused.status).toBe(409);
    await finish();
    const after = (await s.marker(id))!;
    expect(after.replies!.at(-1)!.text).toBe('First question?');
    expect(after.sessionId).toBe(s.sessionId);
    expect(after.expectsReply).toBeUndefined();
  });

  it('hands the thread back when the clean-up ran while a refused question held it', async () => {
    const { s, other, id, finish } = await stuckHandBack((d) => d.discussId, 'reply');
    const last = join(dirname(s.filePath), 'last.md');
    await writeFile(last, '# Last\n\nMore words here.\n', 'utf8');
    await s.app.request(`/api/review-sessions/${other}/files`, json({ filePaths: [last] }));
    // Undoing the write to the other file is held up. By then the thread is
    // claimed, and nothing was written to it.
    let reached!: () => void;
    const undoing = new Promise<void>((resolve) => (reached = resolve));
    let go!: () => void;
    const gate = new Promise<void>((resolve) => (go = resolve));
    let writes = 0;
    const holdUndo = async (path: string) => {
      if (path !== last || ++writes !== 2) return;
      reached();
      await gate;
    };
    writeHook.before = holdUndo;
    const asking = s.ask(
      [
        { filePath: last, anchor: 'More words', text: 'Which ones?', author: 'Claude' },
        { filePath: s.filePath, commentId: id, text: 'Second question?', author: 'Claude' },
        { filePath: s.filePath, commentId: 'gone', text: 'And this?', author: 'Claude' },
      ],
      other,
    );
    await undoing;
    // The first question's clean-up gets its turn, and leaves the thread alone.
    await finish();
    await s.drainFileLock();
    expect((await s.marker(id))!.sessionId).toBe(other);
    go();
    expect((await asking).status).toBe(400);
    const after = (await s.marker(id))!;
    expect(after.replies!.some((r) => r.text === 'Second question?')).toBe(false);
    expect(after.sessionId).toBe(s.sessionId);
    expect(after.expectsReply).toBeUndefined();
    expect(s.reviewSessions.owedHandBack(s.filePath, id)).toBeUndefined();
  });

  it('remembers nothing once the thread is handed back', async () => {
    const { s, other, id, finish } = await stuckHandBack((d) => d.discussId, 'reply');
    expect(s.reviewSessions.owedHandBack(s.filePath, id)).toMatchObject({
      sessionId: other,
      prevSessionId: s.sessionId,
    });
    await finish();
    expect(s.reviewSessions.owedHandBack(s.filePath, id)).toBeUndefined();
    expect((await s.marker(id))!.sessionId).toBe(s.sessionId);
  });
});

describe('a save that answers a follow-up', () => {
  it('hands the thread back, and a save queued on the old text gets a conflict instead of undoing that', async () => {
    const s = await sentDeck();
    const other = await s.createSession('second-agent');
    await s.app.request(`/api/review-sessions/${s.sessionId}/agent-done`, json({}));
    await s.drainFileLock();
    expect((await s.askOn(s.discussId, other)).status).toBe(201);
    // Space the hand-back write out from the save, so their mtimes differ.
    let writes = 0;
    writeHook.before = async (p) => {
      if (p !== s.filePath) return;
      writes += 1;
      if (writes === 2) await new Promise((r) => setTimeout(r, 30));
    };
    const content = addReply(await readFile(s.filePath, 'utf8'), s.discussId, 'Ship it', 'Dennis');
    const res = await s.app.request('/api/file', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: s.filePath, content }),
    });
    expect(res.status).toBe(200);
    const { mtime } = (await res.json()) as { mtime: number };
    // The thread went back to its prior owner in a second write.
    expect(writes).toBe(2);
    expect((await s.marker(s.discussId))!.sessionId).toBe(s.sessionId);
    expect(mtime).not.toBe((await stat(s.filePath)).mtimeMs);
    const next = await s.app.request('/api/file', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: s.filePath, content, expectedMtime: mtime }),
    });
    expect(next.status).toBe(409);
    expect((await s.marker(s.discussId))!.sessionId).toBe(s.sessionId);
  });
});

describe('a save that answers a follow-up, with the hand-back right behind it', () => {
  it('still gives the hand-back a distinct version, so the queued save conflicts', async () => {
    const s = await sentDeck();
    const other = await s.createSession('second-agent');
    await s.app.request(`/api/review-sessions/${s.sessionId}/agent-done`, json({}));
    await s.drainFileLock();
    expect((await s.askOn(s.discussId, other)).status).toBe(201);
    // No spacing: the two writes can land within the same millisecond.
    const content = addReply(await readFile(s.filePath, 'utf8'), s.discussId, 'Ship it', 'Dennis');
    const res = await s.app.request('/api/file', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: s.filePath, content }),
    });
    expect(res.status).toBe(200);
    const { mtime } = (await res.json()) as { mtime: number };
    expect(Math.abs((await stat(s.filePath)).mtimeMs - mtime)).toBeGreaterThan(1);
    const next = await s.app.request('/api/file', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: s.filePath, content, expectedMtime: mtime }),
    });
    expect(next.status).toBe(409);
    expect((await s.marker(s.discussId))!.sessionId).toBe(s.sessionId);
  });
});

describe('a follow-up question an earlier restore closed (#273)', () => {
  it('the next restore hands the thread back and puts back a reopened status', async () => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-followup-closed-')));
    teardowns.push(() => rm(tmp, { recursive: true, force: true }));
    const filePath = join(tmp, 'spec.md');
    let raw = insertComment('# T\n\nSome text.\n', 'Some text', 'Decided.', 'Claude');
    const id = parseComments(raw).comments[0].id;
    raw = transformCommentMarkers(raw, (c) =>
      c?.id === id
        ? {
            type: 'replace',
            comment: { ...c, sessionId: 'rev_r', expectsReply: true, status: 'open' },
          }
        : { type: 'keep' },
    );
    raw = appendReply(raw, id, {
      id: 'rep_q',
      text: 'Still sure?',
      author: 'Claude',
      timestamp: '2026-11-20T00:00:00.000Z',
      agent: true,
    });
    await writeFile(filePath, raw, 'utf8');
    const now = new Date();
    const state = {
      sessions: [
        {
          id: 'rev_r',
          filePaths: [filePath],
          originalFilePaths: [filePath],
          enableResolve: true,
          origin: 'agent',
          createdAt: now.toISOString(),
          lastHeartbeatAt: now.toISOString(),
          lastAgentActivityAt: now.toISOString(),
          status: 'open',
          sentCommentIds: [],
          sentReplyIds: [],
          waitingForAgent: false,
          waitingForAgentSince: null,
          agentCommentCount: 1,
          livenessShiftMs: 0,
          sessionDoneAt: null,
          terminalReason: null,
          terminalAt: null,
          terminalResult: null,
          queuedBatch: null,
          closedQuestions: [
            {
              commentId: id,
              filePath,
              afterReplyId: 'rep_q',
              prevSessionId: 'rev_prior',
              reopenedFrom: { status: 'resolved', resolved: true },
            },
          ],
        },
      ],
      pendingAsks: [],
      settledAsks: [],
    } as unknown as PersistedStoreState;
    const { reviewSessions, restoreReviewSessions } = createAppFull({
      cwd: tmp,
      homeDir: fakeHome,
      platformName: 'linux',
    });
    teardowns.push(async () => reviewSessions.dispose());
    await (
      await restoreReviewSessions(state, { now, savedAt: now.getTime() })
    ).markersCleared;
    const marker = parseComments(await readFile(filePath, 'utf8')).comments[0];
    expect(marker.expectsReply).toBeUndefined();
    expect(marker.sessionId).toBe('rev_prior');
    expect(marker.status).toBe('resolved');
    expect(marker.resolved).toBe(true);
    expect(marker.replies!.map((r) => r.id)).toEqual(['rep_q']);
  });

  it('a restore that closes a follow-up remembers what it needs to hand the thread back', () => {
    const store = new ReviewSessionStore();
    const now = new Date();
    const question = {
      commentId: 'c1',
      filePath: '/gone/spec.md',
      anchor: 'x',
      text: 'q',
      afterReplyId: 'rep_q',
      prevSessionId: 'rev_prior',
      reopenedFrom: { status: 'resolved' as const, resolved: true },
    };
    store.restoreState(
      {
        sessions: [
          {
            id: 'rev_r',
            filePaths: ['/ok/a.md'],
            originalFilePaths: ['/ok/a.md'],
            enableResolve: true,
            origin: 'agent',
            createdAt: now.toISOString(),
            lastHeartbeatAt: now.toISOString(),
            lastAgentActivityAt: now.toISOString(),
            status: 'open',
            sentCommentIds: [],
            sentReplyIds: [],
            waitingForAgent: false,
            waitingForAgentSince: null,
            agentCommentCount: 1,
            livenessShiftMs: 0,
            sessionDoneAt: null,
            terminalReason: null,
            terminalAt: null,
            terminalResult: null,
            queuedBatch: null,
          },
        ],
        pendingAsks: [
          {
            askId: 'ask_r',
            sessionId: 'rev_r',
            kind: 'ask',
            createdAt: now.toISOString(),
            questions: [question],
          },
        ],
        settledAsks: [],
      } as unknown as PersistedStoreState,
      { now, savedAt: now.getTime(), isPathAllowed: (p) => p !== question.filePath },
    );
    const saved = store.exportState().sessions[0];
    expect(saved.closedQuestions).toEqual([
      {
        commentId: 'c1',
        filePath: '/gone/spec.md',
        afterReplyId: 'rep_q',
        prevSessionId: 'rev_prior',
        reopenedFrom: { status: 'resolved', resolved: true },
      },
    ]);
    store.dispose();
  });
});
