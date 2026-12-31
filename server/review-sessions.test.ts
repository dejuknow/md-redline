import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  MAX_SESSION_AUTHOR_LEN,
  ReviewSessionStore,
  type PersistedStoreState,
} from './review-sessions';
import { againKey, standingKeys } from '../src/lib/answered-comments';
import { textKeyOf } from '../src/lib/reader-edits';

describe('ReviewSessionStore', () => {
  let store: ReviewSessionStore;

  beforeEach(() => {
    vi.useFakeTimers();
    store = new ReviewSessionStore();
  });

  afterEach(() => {
    store.dispose();
    vi.useRealTimers();
  });

  it('creates a session with a unique id and returns it from getSession', () => {
    const session = store.createSession({
      filePaths: ['/tmp/a.md', '/tmp/b.md'],
      enableResolve: false,
    });

    expect(session.id).toMatch(/^rev_[a-f0-9-]+$/);
    expect(session.filePaths).toEqual(['/tmp/a.md', '/tmp/b.md']);
    expect(session.enableResolve).toBe(false);
    expect(session.status).toBe('open');

    expect(store.getSession(session.id)).toEqual(session);
  });

  it('lists only open sessions from listOpenSessions', () => {
    const a = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
    const b = store.createSession({ filePaths: ['/tmp/b.md'], enableResolve: false });

    expect(
      store
        .listOpenSessions()
        .map((s) => s.id)
        .sort(),
    ).toEqual([a.id, b.id].sort());
  });

  it('sendBatch resolves the waiter with batch status and keeps the session open', async () => {
    const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
    store.beginWaitPark(session.id);
    const waiter = store.waitForSession(session.id);

    const ok = store.sendBatch(session.id, 'BATCH PROMPT', ['c1', 'c2']);
    expect(ok).toBe(true);

    const result = await waiter;
    expect(result).toEqual({ status: 'batch', prompt: 'BATCH PROMPT', commentIds: ['c1', 'c2'] });
    expect(store.getSession(session.id)?.status).toBe('open');
  });

  it('sendBatch accumulates sentCommentIds across batches', async () => {
    const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
    store.beginWaitPark(session.id);
    store.waitForSession(session.id);
    store.sendBatch(session.id, 'batch1', ['c1', 'c2']);

    // Agent re-attaches, clearing waitingForAgent
    store.beginWaitPark(session.id);
    store.waitForSession(session.id);
    store.sendBatch(session.id, 'batch2', ['c3']);

    const s = store.getSession(session.id)!;
    expect(s.sentCommentIds).toEqual(['c1', 'c2', 'c3']);
  });

  it('sendBatch records replyIds once each, apart from the delivered commentIds', async () => {
    const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
    expect(store.getSession(session.id)?.sentReplyIds).toEqual([]);

    store.beginWaitPark(session.id);
    const waiter1 = store.waitForSession(session.id);
    store.sendBatch(session.id, 'batch1', ['c1', 'c2'], ['r1', 'r1', 'r2']);
    // The agent's prompt is built from commentIds verbatim, so reply ids must not leak in.
    expect(await waiter1).toEqual({ status: 'batch', prompt: 'batch1', commentIds: ['c1', 'c2'] });

    store.beginWaitPark(session.id);
    store.waitForSession(session.id);
    store.sendBatch(session.id, 'batch2', ['c1'], ['r2', 'r3']);

    const s = store.getSession(session.id)!;
    expect(s.sentReplyIds).toEqual(['r1', 'r2', 'r3']);
    expect(s.sentCommentIds).toEqual(['c1', 'c2']);
  });

  it('sendBatch without replyIds leaves sentReplyIds alone', () => {
    const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
    store.beginWaitPark(session.id);
    store.waitForSession(session.id);
    store.sendBatch(session.id, 'batch1', ['c1']);
    expect(store.getSession(session.id)?.sentReplyIds).toEqual([]);
  });

  it('after sendBatch, waitForSession returns a NEW promise that blocks', async () => {
    const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
    store.beginWaitPark(session.id);
    const waiter1 = store.waitForSession(session.id);
    store.sendBatch(session.id, 'batch1', ['c1']);
    await waiter1;

    // The agent calls waitForSession again — should get a new promise
    store.beginWaitPark(session.id);
    const waiter2 = store.waitForSession(session.id);
    let resolved = false;
    void waiter2.then(() => {
      resolved = true;
    });

    // Flush microtasks — waiter2 should NOT have resolved yet
    await Promise.resolve();
    expect(resolved).toBe(false);

    // Next batch resolves waiter2
    store.sendBatch(session.id, 'batch2', ['c2']);
    const result = await waiter2;
    expect(result).toEqual({ status: 'batch', prompt: 'batch2', commentIds: ['c2'] });
  });

  it('sendBatch while waitingForAgent returns false', () => {
    const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
    store.beginWaitPark(session.id);
    store.waitForSession(session.id);
    store.sendBatch(session.id, 'batch1', ['c1']);

    // Agent has NOT called waitForSession yet — waitingForAgent is true
    expect(store.sendBatch(session.id, 'batch2', ['c2'])).toBe(false);
  });

  it('finish with prompt resolves waiter with done status', async () => {
    const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
    store.beginWaitPark(session.id);
    const waiter = store.waitForSession(session.id);

    const ok = store.finish(session.id, 'FINAL PROMPT', ['c1']);
    expect(ok).toBe(true);

    const result = await waiter;
    expect(result).toEqual({ status: 'done', prompt: 'FINAL PROMPT' });
    expect(store.getSession(session.id)?.status).toBe('done');
    expect(store.getSession(session.id)?.sentCommentIds).toEqual(['c1']);
  });

  it('finish without prompt resolves waiter with done status and no prompt', async () => {
    const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
    store.beginWaitPark(session.id);
    const waiter = store.waitForSession(session.id);

    const ok = store.finish(session.id);
    expect(ok).toBe(true);

    const result = await waiter;
    expect(result).toEqual({ status: 'done' });
    expect(store.getSession(session.id)?.status).toBe('done');
  });

  it('finish on already-resolved session returns false', () => {
    const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
    store.beginWaitPark(session.id);
    store.waitForSession(session.id);
    store.finish(session.id);
    expect(store.finish(session.id)).toBe(false);
  });

  it('abort resolves the waiter with the supplied reason and marks status', async () => {
    const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
    store.beginWaitPark(session.id);
    const waiter = store.waitForSession(session.id);

    const ok = store.abort(session.id, 'user_cancelled');
    expect(ok).toBe(true);

    const result = await waiter;
    expect(result).toEqual({ status: 'aborted', reason: 'user_cancelled' });
    expect(store.getSession(session.id)?.status).toBe('aborted');
  });

  it('sendBatch/finish on unknown session returns false', () => {
    expect(store.sendBatch('rev_nope', 'x', ['c1'])).toBe(false);
    expect(store.finish('rev_nope')).toBe(false);
    expect(store.abort('rev_nope', 'user_cancelled')).toBe(false);
  });

  it('waitForSession throws on unknown session', () => {
    expect(() => store.waitForSession('rev_nope')).toThrow(/Session not found/);
  });

  it('heartbeat updates lastHeartbeatAt', () => {
    const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
    const before = store.getSession(session.id)!.lastHeartbeatAt.getTime();

    vi.advanceTimersByTime(15_000);
    expect(store.heartbeat(session.id)).toBe(true);

    const after = store.getSession(session.id)!.lastHeartbeatAt.getTime();
    expect(after - before).toBeGreaterThanOrEqual(15_000);
  });

  it('sweep aborts sessions whose heartbeat is older than the timeout (30 min)', async () => {
    store.startSweep(10_000); // sweep every 10s

    const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
    store.beginWaitPark(session.id);
    const waiter = store.waitForSession(session.id);

    // 5 min in — well within the 30-min backstop. Backgrounded tabs whose
    // heartbeats are throttled by Chrome must not be killed here.
    vi.advanceTimersByTime(5 * 60_000);
    expect(store.getSession(session.id)?.status).toBe('open');

    // 31 min total — past the 30-min crash backstop. Next sweep aborts.
    vi.advanceTimersByTime(26 * 60_000);

    const result = await waiter;
    expect(result).toEqual({ status: 'aborted', reason: 'browser_disconnected' });
    expect(store.getSession(session.id)?.status).toBe('aborted');
  });

  it('agent posts do not keep a user-origin session alive past the heartbeat timeout', async () => {
    store.startSweep(10_000);

    const session = store.createSession({
      filePaths: ['/tmp/a.md'],
      enableResolve: false,
      origin: 'user',
    });
    store.beginWaitPark(session.id);
    const waiter = store.waitForSession(session.id);

    // The tab is closed, so no browser heartbeats arrive. The agent keeps
    // replying in-thread, which mdr_comment's sessionId form makes possible in
    // a loop for the first time. An agent post must not stand in for the
    // browser here: gcSilentAgentSessions skips user-origin sessions, so this
    // sweep is the only thing that can ever notice the reader is gone.
    for (let i = 0; i < 3; i++) {
      vi.advanceTimersByTime(10 * 60_000);
      store.recordAgentComments(session.id, 1);
    }
    vi.advanceTimersByTime(60_000);

    const result = await waiter;
    expect(result).toEqual({ status: 'aborted', reason: 'browser_disconnected' });
  });

  it('sweep does not touch done or already-aborted sessions', () => {
    store.startSweep(10_000);
    const a = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
    store.beginWaitPark(a.id);
    store.waitForSession(a.id);
    store.finish(a.id, 'done');

    // Note: stay inside TERMINAL_RETENTION_MS (5 min) so the session is
    // still resolvable; the assertion is that sweep didn't mutate status.
    vi.advanceTimersByTime(60_000);
    expect(store.getSession(a.id)?.status).toBe('done');
  });

  it('heartbeat on unknown session returns false', () => {
    expect(store.heartbeat('rev_nope')).toBe(false);
  });

  it('finish wins over sweep once the session is marked done', async () => {
    store.startSweep(10_000);
    const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
    store.beginWaitPark(session.id);
    const waiter = store.waitForSession(session.id);

    // Just before the 30-min backstop, mark the session done. Sweeps after
    // the timeout must not flip the resolved session back to 'aborted'.
    vi.advanceTimersByTime(29 * 60_000);
    expect(store.finish(session.id, 'WINNER', ['c1'])).toBe(true);
    vi.advanceTimersByTime(2 * 60_000);

    const result = await waiter;
    expect(result).toEqual({ status: 'done', prompt: 'WINNER' });
    expect(store.getSession(session.id)?.status).toBe('done');
  });

  it('sweep aborts only stale sessions when several coexist with staggered heartbeats', async () => {
    store.startSweep(10_000);
    const a = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
    store.beginWaitPark(a.id);
    const aWaiter = store.waitForSession(a.id);

    // 10 min in, create b. a is 10 min stale (still within 30-min
    // threshold), b is fresh.
    vi.advanceTimersByTime(10 * 60_000);
    const b = store.createSession({ filePaths: ['/tmp/b.md'], enableResolve: false });

    // Advance to t=31 min total. a is 31 min stale → swept. b is 21 min
    // stale → still open.
    vi.advanceTimersByTime(21 * 60_000);

    const aResult = await aWaiter;
    expect(aResult).toEqual({ status: 'aborted', reason: 'browser_disconnected' });
    expect(store.getSession(a.id)?.status).toBe('aborted');
    expect(store.getSession(b.id)?.status).toBe('open');
  });

  it('sweep auto-clears waitingForAgent after 60s if agent does not pick up', () => {
    store.startSweep(10_000);
    const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
    store.beginWaitPark(session.id);
    store.waitForSession(session.id);
    store.sendBatch(session.id, 'batch1', ['c1']);

    // waitingForAgent is true, agent hasn't called waitForSession
    expect(store.getSession(session.id)?.waitingForAgent).toBe(true);

    // Keep the session alive with heartbeats (browser tab is still open)
    vi.advanceTimersByTime(25_000);
    store.heartbeat(session.id);

    // 50s total — still within 60s timeout
    vi.advanceTimersByTime(25_000);
    store.heartbeat(session.id);
    expect(store.getSession(session.id)?.waitingForAgent).toBe(true);

    // 70s total — past the 60s timeout, next sweep clears it
    vi.advanceTimersByTime(20_000);
    store.heartbeat(session.id);
    expect(store.getSession(session.id)?.waitingForAgent).toBe(false);

    // User can send another batch now
    expect(store.sendBatch(session.id, 'batch2', ['c2'])).toBe(true);
  });

  it('sweep does not clear waitingForAgent if agent picks up in time', () => {
    store.startSweep(10_000);
    const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
    store.beginWaitPark(session.id);
    store.waitForSession(session.id);
    store.sendBatch(session.id, 'batch1', ['c1']);

    // Keep alive
    vi.advanceTimersByTime(25_000);
    store.heartbeat(session.id);

    // Agent picks up after 30s (within the 60s timeout)
    vi.advanceTimersByTime(5_000);
    store.beginWaitPark(session.id);
    store.waitForSession(session.id); // clears waitingForAgent

    expect(store.getSession(session.id)?.waitingForAgent).toBe(false);
  });

  it('an ended review waits a day for its agent, and minutes for the page', async () => {
    store.startSweep(10_000);
    const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
    store.beginWaitPark(session.id);
    store.waitForSession(session.id);
    store.finish(session.id, 'done');

    // Still retrievable immediately after resolution (callers may still be
    // awaiting /wait or /:id after the Send click).
    expect(store.getSession(session.id)?.status).toBe('done');

    vi.advanceTimersByTime(4 * 60_000);
    expect(store.endedAWhileAgo(session.id)).toBe(false);
    vi.advanceTimersByTime(2 * 60_000);
    expect(store.endedAWhileAgo(session.id)).toBe(true);

    vi.advanceTimersByTime(23 * 60 * 60_000);
    expect(store.getSession(session.id)?.status).toBe('done');
    // Until then the saved file has to stay fresh, or a crash would lose it.
    expect(store.hasSessions()).toBe(true);
    vi.advanceTimersByTime(60 * 60_000);
    expect(store.getSession(session.id)).toBeUndefined();
    expect(store.hasSessions()).toBe(false);
  });

  it("the reader's last comments wait for an agent that takes its time (#527)", async () => {
    store.startSweep(10_000);
    const { id } = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
    store.beginWaitPark(id);
    store.waitForSession(id);
    store.sendBatch(id, 'first batch', ['c1']);
    store.endWaitPark(id);
    store.finish(id, 'last comments', ['c2'], new Map([['/tmp/a.md', 2]]));

    vi.advanceTimersByTime(2 * 60 * 60_000);
    const saved = JSON.parse(JSON.stringify(store.exportState())) as PersistedStoreState;
    const end = { status: 'done', prompt: 'last comments' };
    expect(await store.waitForSession(id)).toEqual(end);
    const restarted = new ReviewSessionStore();
    restarted.restoreState(saved, { now: new Date(), savedAt: Date.now() });
    expect(await restarted.waitForSession(id)).toEqual(end);
    restarted.dispose();
  });

  describe('ReviewSessionStore — pendingAsks', () => {
    it('addAsk creates a pending ask with its own waiter', async () => {
      const store = new ReviewSessionStore();
      const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
      const { askId, waiter } = store.addAsk(session.id, [
        { commentId: 'c1', filePath: '/tmp/a.md', anchor: 'a', text: 'q1' },
      ]);
      expect(askId).toMatch(/^ask_/);
      expect(store.getPendingAsks(session.id)).toHaveLength(1);
      expect(store.getPendingAsks(session.id)[0].askId).toBe(askId);
      store.resolveReplies(session.id, askId, [{ commentId: 'c1', text: 'reply' }]);
      const result = await waiter;
      expect(result).toEqual({
        status: 'reply',
        replies: [{ questionIndex: 0, text: 'reply' }],
        totalQuestions: 1,
      });
    });

    // #524
    it('a session lists the open questions, not a deck, until they are answered', () => {
      const store = new ReviewSessionStore();
      const session = store.createSession({
        filePaths: ['/tmp/a.md', '/tmp/b.md'],
        enableResolve: false,
        origin: 'agent',
      });
      const shown = () => store.listOpenSessions().find((s) => s.id === session.id)?.openQuestions;
      expect(shown()).toEqual([]);
      store.recordAgentComments(session.id, 1);

      const { askId } = store.addAsk(session.id, [
        { commentId: 'c1', filePath: '/tmp/a.md', anchor: 'a', text: 'q1' },
        { commentId: 'c2', filePath: '/tmp/b.md', anchor: 'b', text: 'q2' },
      ]);
      expect(shown()).toEqual([
        { commentId: 'c1', filePath: '/tmp/a.md' },
        { commentId: 'c2', filePath: '/tmp/b.md' },
      ]);
      store.resolveReplies(session.id, askId, [
        { commentId: 'c1', text: 'x' },
        { commentId: 'c2', text: 'y' },
      ]);
      expect(shown()).toEqual([]);

      store.addAsk(
        session.id,
        [{ commentId: 'd1', filePath: '/tmp/a.md', anchor: 'a', text: 'q' }],
        'focus',
      );
      expect(shown()).toEqual([]);
    });

    it('addAsk rejects a second ask while another is pending for the same session', () => {
      const store = new ReviewSessionStore();
      const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
      store.addAsk(session.id, [
        { commentId: 'c1', filePath: '/tmp/a.md', anchor: 'a', text: 'q1' },
      ]);
      expect(() =>
        store.addAsk(session.id, [
          { commentId: 'c2', filePath: '/tmp/a.md', anchor: 'b', text: 'q2' },
        ]),
      ).toThrow(/previous mdr_ask is still pending/);
    });

    it('addAsk throws when the session is not open', () => {
      const store = new ReviewSessionStore();
      const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
      store.finish(session.id);
      expect(() =>
        store.addAsk(session.id, [
          { commentId: 'c1', filePath: '/tmp/a.md', anchor: 'a', text: 'q1' },
        ]),
      ).toThrow(/session not found or already finished/);
    });

    it('resolveReplies bundles replies in question order', async () => {
      const store = new ReviewSessionStore();
      const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
      const { askId, waiter } = store.addAsk(session.id, [
        { commentId: 'c1', filePath: '/tmp/a.md', anchor: 'a', text: 'q1' },
        { commentId: 'c2', filePath: '/tmp/a.md', anchor: 'b', text: 'q2' },
      ]);
      store.resolveReplies(session.id, askId, [
        { commentId: 'c2', text: 'reply2' },
        { commentId: 'c1', text: 'reply1' },
      ]);
      const result = await waiter;
      expect(result).toEqual({
        status: 'reply',
        replies: [
          { questionIndex: 0, text: 'reply1' },
          { questionIndex: 1, text: 'reply2' },
        ],
        totalQuestions: 2,
      });
      expect(store.getPendingAsks(session.id)).toHaveLength(0);
    });

    it('resolveReplies accepts partial replies and includes totalQuestions in result', async () => {
      const store = new ReviewSessionStore();
      const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
      const { askId, waiter } = store.addAsk(session.id, [
        { commentId: 'c1', filePath: '/tmp/a.md', anchor: 'a', text: 'q1' },
        { commentId: 'c2', filePath: '/tmp/a.md', anchor: 'b', text: 'q2' },
        { commentId: 'c3', filePath: '/tmp/a.md', anchor: 'c', text: 'q3' },
      ]);
      // Only reply to c1 — partial is now accepted
      store.resolveReplies(session.id, askId, [{ commentId: 'c1', text: 'reply1' }]);
      const result = await waiter;
      expect(result).toEqual({
        status: 'reply',
        replies: [{ questionIndex: 0, text: 'reply1' }],
        totalQuestions: 3,
      });
      expect(store.getPendingAsks(session.id)).toHaveLength(0);
    });

    it('abortAsks resolves pending ask waiters with no_reply/cancelled', async () => {
      const store = new ReviewSessionStore();
      const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
      const { askId, waiter } = store.addAsk(session.id, [
        { commentId: 'c1', filePath: '/tmp/a.md', anchor: 'a', text: 'q1' },
      ]);
      store.abortAsks(session.id, 'session_cancelled');
      const result = await waiter;
      expect(result).toEqual({ status: 'no_reply', reason: 'cancelled' });
      expect(store.getPendingAsks(session.id)).toHaveLength(0);
      void askId;
    });

    it('abort() also fires abortAsks for any pending asks on that session', async () => {
      const store = new ReviewSessionStore();
      const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
      const { waiter } = store.addAsk(session.id, [
        { commentId: 'c1', filePath: '/tmp/a.md', anchor: 'a', text: 'q1' },
      ]);
      store.abort(session.id, 'user_cancelled');
      const result = await waiter;
      expect(result.status).toBe('no_reply');
    });
  });

  describe('ReviewSessionStore — onSessionAborted callback', () => {
    it('fires callback with the aborted session id and pending asks when sweep aborts a session', async () => {
      const store = new ReviewSessionStore();
      const calls: Array<{ sessionId: string; askIds: string[] }> = [];
      store.setOnSessionAborted((sessionId, asks) => {
        calls.push({ sessionId, askIds: asks.map((a) => a.askId) });
      });
      const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
      const { askId, waiter } = store.addAsk(session.id, [
        { commentId: 'c1', filePath: '/tmp/a.md', anchor: 'a', text: 'q1' },
      ]);

      // Force a stale heartbeat so the sweep aborts the session.
      const internal = (
        store as unknown as { sessions: Map<string, { lastHeartbeatAt: Date }> }
      ).sessions.get(session.id)!;
      internal.lastHeartbeatAt = new Date(Date.now() - 31 * 60_000);
      (store as unknown as { sweepStale: () => void }).sweepStale();

      expect(calls).toEqual([{ sessionId: session.id, askIds: [askId] }]);
      expect(await waiter).toEqual({ status: 'no_reply', reason: 'tab_closed' });
    });

    it('fires callback when abort() is called explicitly with pending asks', async () => {
      const store = new ReviewSessionStore();
      const calls: Array<{ sessionId: string; askIds: string[] }> = [];
      store.setOnSessionAborted((sessionId, asks) => {
        calls.push({ sessionId, askIds: asks.map((a) => a.askId) });
      });
      const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
      const { askId, waiter } = store.addAsk(session.id, [
        { commentId: 'c1', filePath: '/tmp/a.md', anchor: 'a', text: 'q1' },
      ]);
      store.abort(session.id, 'user_cancelled');
      expect(calls).toEqual([{ sessionId: session.id, askIds: [askId] }]);
      expect(await waiter).toEqual({ status: 'no_reply', reason: 'cancelled' });
    });
  });

  describe('queueBatch / deliverQueuedBatchIfAny', () => {
    it('queueBatch adds a batch and updates sentCommentIds', () => {
      const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
      store.beginWaitPark(session.id);
      store.waitForSession(session.id);
      store.sendBatch(session.id, 'batch1', ['c1']); // sets waitingForAgent

      const ok = store.queueBatch(session.id, ['c2', 'c3'], new Map([['/tmp/a.md', 3]]));
      expect(ok).toBe(true);

      const queued = store.getQueuedBatch(session.id);
      expect(queued?.commentIds).toEqual(['c2', 'c3']);
      expect(queued?.commentCountsByPath.get('/tmp/a.md')).toBe(3);

      const s = store.getSession(session.id)!;
      expect(s.sentCommentIds).toContain('c2');
      expect(s.sentCommentIds).toContain('c3');
    });

    it('queueBatch records replyIds once each, apart from the queued commentIds', () => {
      const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
      store.beginWaitPark(session.id);
      store.waitForSession(session.id);
      store.sendBatch(session.id, 'batch1', ['c1'], ['r1']); // sets waitingForAgent

      store.queueBatch(session.id, ['c2'], new Map([['/tmp/a.md', 2]]), ['r2', 'r2']);
      store.queueBatch(session.id, ['c3'], new Map([['/tmp/a.md', 3]]), ['r2', 'r3']);

      expect(store.getQueuedBatch(session.id)?.commentIds).toEqual(['c2', 'c3']);
      expect(store.getSession(session.id)?.sentReplyIds).toEqual(['r1', 'r2', 'r3']);
    });

    it('a key sent again becomes the newest, so the last wording sent is known', () => {
      const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
      for (const keys of [['text~a~c1', 'r1~x'], ['text~b~c1'], ['text~a~c1']]) {
        store.queueBatch(session.id, ['c1'], new Map(), keys);
      }
      expect(store.getSession(session.id)!.sentReplyIds).toEqual([
        'r1~x',
        'text~b~c1',
        'text~a~c1',
      ]);
    });

    it('its prompt names the comments to look at again, alone and with a finish', async () => {
      const again = (id: string) => againKey(id, 'r1~x');
      const files = { filePaths: ['/tmp/a.md'], enableResolve: false };
      const first = store.createSession(files);
      store.queueBatch(first.id, ['c1', 'c2'], new Map([['/tmp/a.md', 2]]), [again('c2')]);
      const batch = await store.waitForSession(first.id);
      expect(batch).toMatchObject({ status: 'batch' });
      expect((batch as { prompt: string }).prompt).toContain('does not settle `c2`, though');

      const second = store.createSession(files);
      const ended = store.waitForSession(second.id);
      store.queueBatch(second.id, ['c1'], new Map([['/tmp/a.md', 2]]), [again('c1')]);
      store.finish(second.id, 'replaced', ['c3'], new Map([['/tmp/a.md', 2]]), [again('c3')]);
      const done = await ended;
      expect((done as { prompt: string }).prompt).toContain('does not settle `c1`, `c3`, though');
    });

    // The agent can answer the old wording after the new one was queued, which
    // leaves its own reply last in a thread it still has to look at.
    it('its prompt asks for a fresh look at whatever the agent was sent before', async () => {
      const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
      store.beginWaitPark(session.id);
      store.waitForSession(session.id);
      store.sendBatch(session.id, 'batch1', ['c1'], ['text~a~c1']);
      store.queueBatch(session.id, ['c1', 'c2'], new Map(), ['text~b~c1', 'text~a~c2']);
      // Reworded while it waited: the agent has yet to see it at all.
      store.queueBatch(session.id, ['c2'], new Map(), ['text~b~c2']);
      const batch = (await store.waitForSession(session.id)) as { prompt: string };
      expect(batch.prompt).toContain('does not settle `c1`, though');

      const done = store.waitForSession(session.id);
      store.queueBatch(session.id, ['c3'], new Map(), []);
      store.finish(session.id, 'replaced', ['c2', 'c3'], new Map(), ['text~c~c2']);
      expect(((await done) as { prompt: string }).prompt).toContain('does not settle `c2`, though');
    });

    // The agent could take the reader's resolve for one it set itself (#525).
    it('no longer names one the reader resolved while it waited', async () => {
      const mark = (id: string, status: string) =>
        `<!-- @comment{"id":"${id}","anchor":"Q2","text":"t","author":"a","status":"${status}"} -->`;
      const file = (c1: string, c2: string) => `${mark('c1', c1)}${mark('c2', c2)}Q2\n`;
      const queued = async (previous: string, next: string) => {
        const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: true });
        store.beginWaitPark(session.id);
        store.waitForSession(session.id);
        store.sendBatch(session.id, 'batch1', ['c1', 'c2'], ['text~a~c1', 'text~a~c2']);
        store.queueBatch(session.id, ['c1', 'c2'], new Map(), ['text~b~c1', 'text~b~c2']);
        store.recordReaderEdit('/tmp/a.md', previous, next);
        return ((await store.waitForSession(session.id)) as { prompt: string }).prompt;
      };
      const saved = await queued(file('open', 'open'), file('resolved', 'open'));
      expect(saved).toContain('IDs: `c1`, `c2`');
      expect(saved).toContain('does not settle `c2`, though');
      // A resolve that was on disk already is the agent's.
      const agents = await queued(file('resolved', 'open'), file('resolved', 'open') + 'More\n');
      expect(agents).toContain('does not settle `c1`, `c2`, though');
    });

    // Another window sent c1 since this page last heard, and the agent answered.
    it('a batch or an end that goes straight out says so too', async () => {
      const filePaths = ['/tmp/a.md', '/tmp/b.md'];
      const session = store.createSession({ filePaths, enableResolve: false });
      const counts = new Map([['/tmp/a.md', 2]]);
      const send = async (ids: string[], keys: string[]) => {
        const batch = store.waitForSession(session.id);
        store.sendBatch(session.id, 'built by the page', ids, keys, counts);
        return ((await batch) as { prompt: string }).prompt;
      };
      store.beginWaitPark(session.id);
      expect(await send(['c1'], ['text~a~c1'])).toBe('built by the page');
      const again = await send(['c1', 'c2'], ['text~b~c1', 'text~a~c2']);
      expect(again).toContain('does not settle `c1`, though');
      expect(again).toContain('/tmp/a.md (2 comments)');
      expect(again).toContain('mdr_ask');

      const done = store.waitForSession(session.id);
      store.finish(session.id, 'built by the page', ['c2', 'c3'], counts, ['text~b~c2']);
      const last = ((await done) as { prompt: string }).prompt;
      expect(last).toContain('IDs: `c2`, `c3`');
      expect(last).toContain('does not settle `c2`, though');
      expect(last).not.toContain('mdr_ask');
    });

    const at = (file: string, text: string) => {
      const comment = { id: 'c1', anchor: 'x', text, author: 'Dana', timestamp: 't' };
      return standingKeys([comment], file).get('c1')!;
    };

    it('leaves the prompt alone for comments another window sent just so', async () => {
      const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
      const send = async () => {
        store.beginWaitPark(session.id);
        const batch = store.waitForSession(session.id);
        store.sendBatch(session.id, 'built by the page', ['c1'], at('/tmp/a.md', 'Cut this'));
        return ((await batch) as { prompt: string }).prompt;
      };
      await send();
      expect(await send()).toBe('built by the page');
    });

    it('does not take a delivered comment for one on its way when it is sent again', async () => {
      const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
      store.beginWaitPark(session.id);
      store.waitForSession(session.id);
      store.sendBatch(session.id, 'batch1', ['c1'], at('/tmp/a.md', 'Cut this'));
      // Another window sends it just so, and then it is reworded.
      store.queueBatch(session.id, ['c1'], new Map(), at('/tmp/a.md', 'Cut this'));
      store.queueBatch(session.id, ['c1'], new Map(), at('/tmp/a.md', 'Shorten this'));
      const batch = (await store.waitForSession(session.id)) as { prompt: string };
      expect(batch.prompt).toContain('does not settle `c1`, though');
    });

    it('a cancel forgets what waited, not what the agent was given before', () => {
      const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
      const first = at('/tmp/a.md', 'Cut this');
      store.beginWaitPark(session.id);
      store.waitForSession(session.id);
      store.sendBatch(session.id, 'batch1', ['c1'], first);
      const keys = [...at('/tmp/a.md', 'Shorten this'), 'text~x~c2'];
      store.queueBatch(session.id, ['c1', 'c2'], new Map(), keys);
      store.abort(session.id, 'user_cancelled');
      const { sentCommentIds, sentReplyIds } = store.getSession(session.id)!;
      expect({ sentCommentIds, sentReplyIds }).toEqual({
        sentCommentIds: ['c1'],
        sentReplyIds: first,
      });
    });

    it('knows which file of the review a waiting comment is from', async () => {
      const filePaths = ['/tmp/a.md', '/tmp/copy.md'];
      const session = store.createSession({ filePaths, enableResolve: false });
      store.beginWaitPark(session.id);
      store.waitForSession(session.id);
      store.sendBatch(session.id, 'batch1', ['c1'], at('/tmp/a.md', 'Cut this'));
      store.queueBatch(session.id, ['c1'], new Map(), at('/tmp/copy.md', 'Cut this'));
      // Reworded where the agent has it, while the copy's still waits.
      store.queueBatch(session.id, ['c1'], new Map(), at('/tmp/a.md', 'Shorten this'));
      const batch = (await store.waitForSession(session.id)) as { prompt: string };
      expect(batch.prompt).toContain('does not settle `c1`, though');
    });

    it('what it asks a fresh look at survives a restart', async () => {
      const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
      store.beginWaitPark(session.id);
      store.waitForSession(session.id);
      store.sendBatch(session.id, 'batch1', ['c1']);
      store.queueBatch(session.id, ['c1'], new Map());
      const saved = JSON.parse(JSON.stringify(store.exportState())) as PersistedStoreState;
      const restarted = new ReviewSessionStore();
      const now = new Date();
      restarted.restoreState(saved, { now, savedAt: now.getTime() });
      const batch = (await restarted.waitForSession(session.id)) as { prompt: string };
      expect(batch.prompt).toContain('does not settle `c1`, though');
      restarted.dispose();
    });

    it('queueBatch merges into an existing queued batch by unioning IDs and taking max-per-file counts', () => {
      const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
      store.beginWaitPark(session.id);
      store.waitForSession(session.id);
      store.sendBatch(session.id, 'batch1', ['c1']);

      store.queueBatch(session.id, ['c2'], new Map([['/tmp/a.md', 2]]));
      store.queueBatch(session.id, ['c3', 'c2'], new Map([['/tmp/a.md', 3]])); // c2 duplicate, count grew

      const queued = store.getQueuedBatch(session.id);
      expect(queued?.commentIds.sort()).toEqual(['c2', 'c3']);
      expect(queued?.commentCountsByPath.get('/tmp/a.md')).toBe(3);
    });

    it('a rebuilt prompt names only the files the comments are in, when the sender said', async () => {
      const FILES = ['/tmp/a.md', '/tmp/copy.md', '/tmp/b.md'];
      const open = () => {
        const session = store.createSession({ filePaths: FILES, enableResolve: false });
        store.beginWaitPark(session.id);
        store.waitForSession(session.id);
        return session.id;
      };
      const queue = (id: string, comment: string, files?: string[]) =>
        store.queueBatch(id, [comment], new Map(), [`text~x~${comment}`], files);
      const named = async (id: string) => {
        const result = (await store.waitForSession(id)) as { prompt: string };
        return FILES.filter((path) => result.prompt.includes(path));
      };
      const busy = () => {
        const id = open();
        store.sendBatch(id, 'batch1', ['c0']);
        return id;
      };

      const one = busy();
      queue(one, 'c1', ['/tmp/a.md']);
      expect(await named(one)).toEqual(['/tmp/a.md']);

      const two = busy();
      queue(two, 'c1', ['/tmp/a.md']);
      queue(two, 'c2', ['/tmp/b.md']);
      // Saved and read back on the way.
      const saved = JSON.parse(JSON.stringify(store.exportState())) as PersistedStoreState;
      const restarted = new ReviewSessionStore();
      const now = new Date();
      restarted.restoreState(saved, { now, savedAt: now.getTime() });
      expect(restarted.getQueuedBatch(two)?.commentIds).toEqual(['c1', 'c2']);
      const again = (await restarted.waitForSession(two)) as { prompt: string };
      restarted.dispose();
      expect(FILES.filter((path) => again.prompt.includes(path))).toEqual([
        '/tmp/a.md',
        '/tmp/b.md',
      ]);

      // One that said nothing may be about any of them.
      const some = busy();
      queue(some, 'c1', ['/tmp/a.md']);
      queue(some, 'c2');
      expect(await named(some)).toEqual(FILES);

      // One that goes at once is rebuilt too, when it has a comment to look at again.
      const revisit = open();
      const waiting = store.waitForSession(revisit);
      const key = ['text~a~c1'];
      store.markSent(revisit, ['c1'], key);
      store.sendBatch(revisit, 'mine', ['c1'], ['text~b~c1'], new Map(), ['/tmp/a.md']);
      const direct = (await waiting) as { prompt: string };
      expect(direct.prompt).not.toBe('mine');
      expect(FILES.filter((path) => direct.prompt.includes(path))).toEqual(['/tmp/a.md']);

      // The end of the review hands over what waited, with or without more of its own.
      for (const [ids, files, there] of [
        [undefined, ['/tmp/a.md']],
        [['c9'], FILES],
        // The page knows that one was deleted.
        [['c9'], ['/tmp/a.md', '/tmp/b.md'], ['/tmp/a.md', '/tmp/b.md']],
      ]) {
        const ended = busy();
        queue(ended, 'c1', ['/tmp/a.md']);
        store.finish(ended, undefined, ids, undefined, [], false, there);
        expect(await named(ended)).toEqual(files);
      }
    });

    it('queueBatch rejects if session is not open', () => {
      const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
      store.beginWaitPark(session.id);
      store.waitForSession(session.id);
      store.finish(session.id);

      expect(store.queueBatch(session.id, ['c1'], new Map())).toBe(false);
    });

    it('deliverQueuedBatchIfAny returns true when a batch is queued (delivery happens via waitForSession)', async () => {
      const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
      store.beginWaitPark(session.id);
      store.waitForSession(session.id);
      store.sendBatch(session.id, 'batch1', ['c1']);

      store.queueBatch(session.id, ['c2'], new Map([['/tmp/a.md', 2]]));

      // deliverQueuedBatchIfAny is a read-only check; actual delivery is in waitForSession.
      expect(store.deliverQueuedBatchIfAny(session.id)).toBe(true);

      // waitForSession delivers the queued batch immediately, rebuilding the prompt.
      store.beginWaitPark(session.id);
      const result = await store.waitForSession(session.id);
      expect(result.status).toBe('batch');
      if (result.status === 'batch') {
        expect(result.commentIds).toEqual(['c2']);
        // The rebuilt prompt must reference the queued comment ID.
        expect(result.prompt).toMatch(/`c2`/);
        // The session stays open after a batch, so the agent can ask in it.
        expect(result.prompt).toContain(`mdr_ask`);
        expect(result.prompt).toContain(`"${session.id}"`);
      }
      expect(store.getQueuedBatch(session.id)).toBeNull();
    });

    it('delivered prompt after merge includes the union of comment IDs, not just the latest', async () => {
      const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
      store.beginWaitPark(session.id);
      store.waitForSession(session.id);
      store.sendBatch(session.id, 'batch1', ['c1']);

      store.queueBatch(session.id, ['c2'], new Map([['/tmp/a.md', 2]]));
      store.queueBatch(session.id, ['c3'], new Map([['/tmp/a.md', 3]]));

      store.beginWaitPark(session.id);
      const result = await store.waitForSession(session.id);
      expect(result.status).toBe('batch');
      if (result.status === 'batch') {
        expect(result.commentIds.sort()).toEqual(['c2', 'c3']);
        // Rebuilt prompt should mention BOTH queued IDs in the scope line —
        // the bug was that prebuilt-prompt concatenation duplicated system
        // instructions instead of unioning the scope.
        expect(result.prompt).toMatch(/`c2`/);
        expect(result.prompt).toMatch(/`c3`/);
        // System instructions must appear exactly once, not twice.
        const handoffPreambleCount = (result.prompt.match(/## Comment format/g) ?? []).length;
        expect(handoffPreambleCount).toBe(1);
      }
    });

    it('reports a queued batch on the public session until it is delivered', async () => {
      const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
      expect(store.getSession(session.id)?.hasQueuedBatch).toBe(false);

      store.queueBatch(session.id, ['c2'], new Map([['/tmp/a.md', 1]]));
      // Queued between polls: the agent is not marked busy, yet the batch waits.
      expect(store.getSession(session.id)?.waitingForAgent).toBe(false);
      expect(store.getSession(session.id)?.hasQueuedBatch).toBe(true);

      store.beginWaitPark(session.id);
      await store.waitForSession(session.id);
      expect(store.getSession(session.id)?.hasQueuedBatch).toBe(false);
    });

    it('names the queued comments its agent is told to look at again', async () => {
      const path = '/tmp/a.md';
      const session = store.createSession({ filePaths: [path], enableResolve: true });
      const queue = (text: string, id = 'c1') => {
        const comment = { id, text, anchor: 'x', author: 'Sam', timestamp: '2026-01-01T00:00:00Z' };
        const keys = standingKeys([comment], path).get(id);
        store.queueBatch(session.id, [id], new Map([[path, 1]]), keys);
        return store.getSession(session.id)?.queuedRevisitIds;
      };
      // Its first send in this review: the prompt leaves it alone once it is resolved.
      expect(queue('First wording')).toBeUndefined();
      store.beginWaitPark(session.id);
      await store.waitForSession(session.id);
      expect(queue('Another', 'c2')).toBeUndefined();
      expect(queue('Second wording')).toEqual(['c1']);
    });

    it('deliverQueuedBatchIfAny returns false when no batch is queued', () => {
      const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
      expect(store.deliverQueuedBatchIfAny(session.id)).toBe(false);
    });
  });

  describe('queued batch when the session ends', () => {
    // Puts the session in the state the bug needs: c1 delivered to the agent,
    // which is now busy (waitingForAgent), then c2 queued behind it.
    function sessionWithQueuedC2(filePaths: string[] = ['/tmp/a.md']) {
      const session = store.createSession({ filePaths, enableResolve: false });
      store.beginWaitPark(session.id);
      store.waitForSession(session.id);
      store.sendBatch(session.id, 'batch1', ['c1']);
      store.queueBatch(session.id, ['c2'], new Map([[filePaths[0], 2]]));
      return session;
    }

    it('finish() delivers a queued batch in the terminal result when no prompt is given', async () => {
      const session = sessionWithQueuedC2();

      expect(store.finish(session.id)).toBe(true);

      store.beginWaitPark(session.id);
      const result = await store.waitForSession(session.id);
      expect(result.status).toBe('done');
      if (result.status === 'done') {
        expect(result.prompt).toMatch(/`c2`/);
        // Finish closes the session, so there is nowhere to ask.
        expect(result.prompt).not.toContain('mdr_ask');
      }
      expect(store.getQueuedBatch(session.id)).toBeNull();
      expect(store.getSession(session.id)?.sentCommentIds).toEqual(['c1', 'c2']);
    });

    it('finish() scopes the terminal prompt to the queued ids plus the finish ids, with the browser counts', async () => {
      const session = sessionWithQueuedC2(['/tmp/a.md', '/tmp/b.md']);
      // Queued counts: a=2, b=5. The browser's counts at finish replace both.
      store.queueBatch(session.id, ['c2'], new Map([['/tmp/b.md', 5]]));

      store.finish(
        session.id,
        'CLIENT PROMPT',
        ['c3', 'c2'],
        new Map([
          ['/tmp/a.md', 4],
          ['/tmp/b.md', 1],
        ]),
      );

      store.beginWaitPark(session.id);
      const result = await store.waitForSession(session.id);
      expect(result.status).toBe('done');
      if (result.status === 'done') {
        // The server-rebuilt prompt replaces the client's.
        expect(result.prompt).not.toBe('CLIENT PROMPT');
        expect(result.prompt).toMatch(/`c2`, `c3`/);
        expect(result.prompt).not.toMatch(/`c1`/);
        expect(result.prompt).toContain('/tmp/a.md (4 comments)');
        expect(result.prompt).toContain('/tmp/b.md (1 comment)');
        // System instructions appear exactly once.
        expect((result.prompt!.match(/## Comment format/g) ?? []).length).toBe(1);
      }
      expect(store.getSession(session.id)?.sentCommentIds).toEqual(['c1', 'c2', 'c3']);
    });

    it('finish() records replyIds once each, next to those a queued batch already recorded', async () => {
      const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
      store.beginWaitPark(session.id);
      store.waitForSession(session.id);
      store.sendBatch(session.id, 'batch1', ['c1'], ['r1']);
      store.queueBatch(session.id, ['c2'], new Map([['/tmp/a.md', 2]]), ['r2']);

      store.finish(session.id, 'CLIENT PROMPT', ['c3'], new Map([['/tmp/a.md', 3]]), ['r2', 'r3']);

      expect(store.getSession(session.id)?.sentReplyIds).toEqual(['r1', 'r2', 'r3']);
      store.beginWaitPark(session.id);
      const result = await store.waitForSession(session.id);
      // The rebuilt terminal prompt lists comment ids only.
      expect(result.status).toBe('done');
      if (result.status === 'done') {
        expect(result.prompt).toMatch(/`c2`, `c3`/);
        expect(result.prompt).not.toMatch(/`r\d`/);
      }
    });

    it('abort() takes back what a queued batch listed as sent', () => {
      const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
      store.beginWaitPark(session.id);
      store.waitForSession(session.id);
      store.sendBatch(session.id, 'batch1', ['c1'], ['r1']);
      store.queueBatch(session.id, ['c2'], new Map([['/tmp/a.md', 2]]), ['r2']);
      store.queueBatch(session.id, ['c3'], new Map([['/tmp/a.md', 3]]), ['r3']);

      store.abort(session.id, 'user_cancelled');

      expect(store.getSession(session.id)).toMatchObject({
        sentCommentIds: ['c1'],
        sentReplyIds: ['r1'],
        hasQueuedBatch: false,
      });
    });

    it('finish() without a queued batch passes the client prompt through unchanged', async () => {
      const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
      store.beginWaitPark(session.id);
      const waiter = store.waitForSession(session.id);

      store.finish(session.id, 'CLIENT PROMPT', ['c1'], new Map([['/tmp/a.md', 1]]));

      expect(await waiter).toEqual({ status: 'done', prompt: 'CLIENT PROMPT' });
      expect(store.getSession(session.id)?.sentCommentIds).toEqual(['c1']);
    });
  });

  describe('releaseAsk', () => {
    it('resolves the ask waiter with released status', async () => {
      const store = new ReviewSessionStore();
      const session = store.createSession({
        filePaths: ['/tmp/test.md'],
        enableResolve: false,
        origin: 'agent',
      });
      store.recordAgentComments(session.id, 1);
      const { askId } = store.addAsk(session.id, [
        { commentId: 'cmt_1', filePath: '/tmp/test.md', anchor: 'hi', text: 'q1' },
      ]);
      const waiter = store.waitForAsk(askId)!;
      const ok = store.releaseAsk(session.id, askId);
      expect(ok).toBe(true);
      const result = await waiter;
      expect(result).toEqual({ status: 'no_reply', reason: 'released' });
    });

    it('returns false for unknown ask', () => {
      const store = new ReviewSessionStore();
      const session = store.createSession({
        filePaths: ['/tmp/test.md'],
        enableResolve: false,
      });
      expect(store.releaseAsk(session.id, 'ask_unknown')).toBe(false);
    });

    it('is idempotent on second call', () => {
      const store = new ReviewSessionStore();
      const session = store.createSession({
        filePaths: ['/tmp/test.md'],
        enableResolve: false,
      });
      const { askId } = store.addAsk(session.id, [
        { commentId: 'cmt_1', filePath: '/tmp/test.md', anchor: 'hi', text: 'q1' },
      ]);
      expect(store.releaseAsk(session.id, askId)).toBe(true);
      expect(store.releaseAsk(session.id, askId)).toBe(false);
    });
  });

  describe('session origin', () => {
    it('defaults origin to "user" when not specified', () => {
      const store = new ReviewSessionStore();
      const session = store.createSession({
        filePaths: ['/tmp/a.md'],
        enableResolve: false,
      });
      expect(session.origin).toBe('user');
    });

    it('records origin "agent" when specified', () => {
      const store = new ReviewSessionStore();
      const session = store.createSession({
        filePaths: ['/tmp/a.md'],
        enableResolve: false,
        origin: 'agent',
      });
      expect(session.origin).toBe('agent');
    });
  });

  describe('silent agent session GC', () => {
    it('aborts agent-origin sessions with no comments after timeout', () => {
      const store = new ReviewSessionStore();
      const session = store.createSession({
        filePaths: ['/tmp/a.md'],
        enableResolve: false,
        origin: 'agent',
      });
      vi.advanceTimersByTime(5 * 60 * 1000 + 1000);
      store.gcSilentAgentSessions();
      expect(store.getSession(session.id)?.status).toBe('aborted');
      store.dispose();
    });

    it('does not abort user-origin sessions for being silent', () => {
      const store = new ReviewSessionStore();
      const session = store.createSession({
        filePaths: ['/tmp/a.md'],
        enableResolve: false,
        origin: 'user',
      });
      vi.advanceTimersByTime(5 * 60 * 1000 + 1000);
      store.gcSilentAgentSessions();
      expect(store.getSession(session.id)?.status).toBe('open');
      store.dispose();
    });

    it('does not abort agent sessions once comments have been posted', () => {
      const store = new ReviewSessionStore();
      const session = store.createSession({
        filePaths: ['/tmp/a.md'],
        enableResolve: false,
        origin: 'agent',
      });
      store.recordAgentComments(session.id, 1); // simulate that agent has posted
      vi.advanceTimersByTime(5 * 60 * 1000 + 1000);
      store.gcSilentAgentSessions();
      expect(store.getSession(session.id)?.status).toBe('open');
      store.dispose();
    });

    it('dedupe-reused agent session stays protected on later silent usage', () => {
      // Reproduces the dedupe edge: agent A creates a session and posts a
      // batch (agentCommentCount > 0). A second mdr_comment call from the
      // same agent dedupes onto this session via findOpenSession. The agent
      // crashes or hangs on the second usage without posting. The session
      // must remain open — the previously-posted batch already represents
      // legitimate agent activity and protects against silent-session GC.
      const store = new ReviewSessionStore();
      const session = store.createSession({
        filePaths: ['/tmp/a.md'],
        enableResolve: false,
        origin: 'agent',
      });
      store.recordAgentComments(session.id, 2); // first usage posted

      // Simulate dedupe: the same session is returned to a second tool call.
      const reused = store.findOpenSession(['/tmp/a.md'], 'agent');
      expect(reused?.id).toBe(session.id);

      // Time passes, the second usage never posts.
      vi.advanceTimersByTime(5 * 60 * 1000 + 5_000);
      store.gcSilentAgentSessions();
      expect(store.getSession(session.id)?.status).toBe('open');
      store.dispose();
    });
  });

  describe('findOpenSession', () => {
    it('returns an open session with matching file paths', () => {
      const session = store.createSession({
        filePaths: ['/tmp/a.md', '/tmp/b.md'],
        enableResolve: false,
      });
      const found = store.findOpenSession(['/tmp/a.md', '/tmp/b.md'], 'user');
      expect(found?.id).toBe(session.id);
    });

    it('matches regardless of file path order', () => {
      const session = store.createSession({
        filePaths: ['/tmp/a.md', '/tmp/b.md'],
        enableResolve: false,
      });
      const found = store.findOpenSession(['/tmp/b.md', '/tmp/a.md'], 'user');
      expect(found?.id).toBe(session.id);
    });

    it('returns undefined when no open session matches', () => {
      store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
      expect(store.findOpenSession(['/tmp/other.md'], 'user')).toBeUndefined();
    });

    it('does not match across origins (user → agent)', () => {
      // An agent calling mdr_comment for files the user is already reviewing
      // must get a fresh session, not the user's. The two flows have
      // incompatible terminal-state semantics (setSessionDone vs finish/abort);
      // sharing one deadlocks the agent's mdr_wait.
      const userSession = store.createSession({
        filePaths: ['/tmp/a.md'],
        enableResolve: false,
        origin: 'user',
      });
      expect(store.findOpenSession(['/tmp/a.md'], 'user')?.id).toBe(userSession.id);
      expect(store.findOpenSession(['/tmp/a.md'], 'agent')).toBeUndefined();
    });

    it('does not match across origins (agent → user)', () => {
      const agentSession = store.createSession({
        filePaths: ['/tmp/a.md'],
        enableResolve: false,
        origin: 'agent',
      });
      expect(store.findOpenSession(['/tmp/a.md'], 'agent')?.id).toBe(agentSession.id);
      expect(store.findOpenSession(['/tmp/a.md'], 'user')).toBeUndefined();
    });

    it('does not match across distinct clientIds (two different agents)', () => {
      // Claude and Codex (two MCP server processes) reviewing the same file
      // must each get their own session — sharing one would merge their
      // banners, serialize their asks, and resolve both mdr_waits on one
      // Done click.
      const claude = store.createSession({
        filePaths: ['/tmp/a.md'],
        enableResolve: false,
        origin: 'agent',
        clientId: 'mcp_claude',
      });
      expect(store.findOpenSession(['/tmp/a.md'], 'agent', 'mcp_claude')?.id).toBe(claude.id);
      expect(store.findOpenSession(['/tmp/a.md'], 'agent', 'mcp_codex')).toBeUndefined();
      expect(store.findOpenSession(['/tmp/a.md'], 'agent')).toBeUndefined();
    });

    it('matches same clientId (same agent batching successive calls)', () => {
      const session = store.createSession({
        filePaths: ['/tmp/a.md'],
        enableResolve: false,
        origin: 'agent',
        clientId: 'mcp_claude',
      });
      expect(store.findOpenSession(['/tmp/a.md'], 'agent', 'mcp_claude')?.id).toBe(session.id);
    });

    it('ignores aborted sessions', () => {
      const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
      store.abort(session.id, 'user_cancelled');
      expect(store.findOpenSession(['/tmp/a.md'], 'user')).toBeUndefined();
    });

    it('ignores done sessions', () => {
      const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
      store.beginWaitPark(session.id);
      store.waitForSession(session.id);
      store.finish(session.id);
      expect(store.findOpenSession(['/tmp/a.md'], 'user')).toBeUndefined();
    });

    // The freshness gate offsets the long HEARTBEAT_TIMEOUT_MS backstop:
    // crash-leaked sessions sit in the open pool for up to 30 min before
    // being swept, so without this check, a fresh mdr_request_review for the
    // same files would attach to the dead one. The threshold is 5 minutes
    // — well above the client's 10s heartbeat cadence and above the
    // typical gap between batched agent tool calls.
    it('ignores open sessions whose last heartbeat is too stale to dedupe to', () => {
      const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });

      // 4 minutes in — still fresh, should match.
      vi.advanceTimersByTime(4 * 60_000);
      expect(store.findOpenSession(['/tmp/a.md'], 'user')?.id).toBe(session.id);

      // 6 minutes in — past the 5min freshness window, should not match.
      vi.advanceTimersByTime(2 * 60_000);
      expect(store.findOpenSession(['/tmp/a.md'], 'user')).toBeUndefined();
    });

    it('matches stale-then-refreshed session once heartbeat lands', () => {
      const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });

      vi.advanceTimersByTime(6 * 60_000);
      expect(store.findOpenSession(['/tmp/a.md'], 'user')).toBeUndefined();

      // Browser came back from bfcache and fired a heartbeat — dedupe again.
      store.heartbeat(session.id);
      expect(store.findOpenSession(['/tmp/a.md'], 'user')?.id).toBe(session.id);
    });
  });

  describe('recordAgentComments — lastAgentActivityAt', () => {
    it('sets lastAgentActivityAt to the current time when comments are recorded', () => {
      const session = store.createSession({
        filePaths: ['/tmp/a.md'],
        enableResolve: false,
        origin: 'agent',
      });
      // Before any comments, lastAgentActivityAt is null
      expect(store.getSession(session.id)?.lastAgentActivityAt).toBeNull();

      const before = new Date();
      store.recordAgentComments(session.id, 2);
      const after = new Date();

      const ts = store.getSession(session.id)?.lastAgentActivityAt;
      expect(ts).not.toBeNull();
      const recorded = new Date(ts!);
      expect(recorded.getTime()).toBeGreaterThanOrEqual(before.getTime());
      expect(recorded.getTime()).toBeLessThanOrEqual(after.getTime());
    });

    it('toPublic returns lastAgentActivityAt as an ISO string after recording', () => {
      const session = store.createSession({
        filePaths: ['/tmp/a.md'],
        enableResolve: false,
        origin: 'agent',
      });
      store.recordAgentComments(session.id, 1);
      const pub = store.getSession(session.id)!;
      expect(typeof pub.lastAgentActivityAt).toBe('string');
      // Should be parseable as an ISO date
      expect(isNaN(new Date(pub.lastAgentActivityAt!).getTime())).toBe(false);
    });

    it('toPublic returns null for lastAgentActivityAt before any comments are recorded', () => {
      const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
      const pub = store.getSession(session.id)!;
      expect(pub.lastAgentActivityAt).toBeNull();
    });
  });

  describe('setSessionDone / waitForSessionDone', () => {
    it('waitForSessionDone resolves when setSessionDone is called', async () => {
      const session = store.createSession({
        filePaths: ['/tmp/a.md'],
        enableResolve: false,
        origin: 'agent',
      });
      const waiter = store.waitForSessionDone(session.id);
      let resolved = false;
      void waiter.then(() => {
        resolved = true;
      });

      await Promise.resolve();
      expect(resolved).toBe(false);

      store.setSessionDone(session.id);
      await waiter;
      expect(resolved).toBe(true);
    });

    it('waitForSessionDone returns immediately when already done', async () => {
      const session = store.createSession({
        filePaths: ['/tmp/a.md'],
        enableResolve: false,
        origin: 'agent',
      });
      store.setSessionDone(session.id);

      const waiter = store.waitForSessionDone(session.id);
      let resolved = false;
      void waiter.then(() => {
        resolved = true;
      });

      await Promise.resolve();
      expect(resolved).toBe(true);
    });

    it('setSessionDone is idempotent', () => {
      const session = store.createSession({
        filePaths: ['/tmp/a.md'],
        enableResolve: false,
        origin: 'agent',
      });
      expect(() => {
        store.setSessionDone(session.id);
        store.setSessionDone(session.id);
      }).not.toThrow();
    });

    it('setSessionDone rejects user-origin sessions', () => {
      const session = store.createSession({
        filePaths: ['/tmp/a.md'],
        enableResolve: false,
        origin: 'user',
      });
      expect(() => store.setSessionDone(session.id)).toThrow(/only valid for agent-origin/);
    });

    it('waitForSessionDone rejects with error for unknown session', () => {
      expect(() => store.waitForSessionDone('rev_nonexistent')).toThrow('Session not found');
    });

    it("wasSessionDone is true after setSessionDone, even after the session is gc'd", () => {
      const session = store.createSession({
        filePaths: ['/tmp/a.md'],
        enableResolve: false,
        origin: 'agent',
      });
      store.setSessionDone(session.id);
      expect(store.wasSessionDone(session.id)).toBe(true);
      // Simulate the terminal-retention sweep removing the session from the live Map.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (store as any).sessions.delete(session.id);
      expect(store.getSession(session.id)).toBeUndefined();
      expect(store.wasSessionDone(session.id)).toBe(true);
    });

    it('wasSessionDone is false for unknown ids', () => {
      expect(store.wasSessionDone('rev_unknown')).toBe(false);
    });

    it('setSessionDone does NOT fire onSessionAborted (markers preserved on Done)', async () => {
      // When the user clicks Done while questions are pending, the marker is
      // a deliberate record of "this got asked, no answer" and should stay
      // in the file. Cleanup should only run for genuine abort paths
      // (tab_closed / cancelled / agent_silent), not for the Done path.
      const calls: Array<{ sessionId: string; askIds: string[] }> = [];
      store.setOnSessionAborted((sessionId, asks) => {
        calls.push({ sessionId, askIds: asks.map((a) => a.askId) });
      });
      const session = store.createSession({
        filePaths: ['/tmp/a.md'],
        enableResolve: false,
        origin: 'agent',
      });
      store.recordAgentComments(session.id, 1);
      const { waiter } = store.addAsk(session.id, [
        { commentId: 'cmt_1', filePath: '/tmp/a.md', anchor: 'x', text: 'q1' },
      ]);

      store.setSessionDone(session.id);
      await waiter;

      expect(calls).toEqual([]);
    });

    it('setSessionDone aborts any pending mdr_ask so the agent waiter unblocks', async () => {
      // Reproduces the deadlock: agent posts a question via mdr_ask, user
      // clicks Done on the unified agent banner without replying. The ask
      // waiter must resolve to no_reply (reason=done_without_reply) — otherwise
      // the agent's tool call hangs and pendingAsks leaks.
      const session = store.createSession({
        filePaths: ['/tmp/a.md'],
        enableResolve: false,
        origin: 'agent',
      });
      // Simulate the route's own "first record comments, then addAsk" ordering
      // — the addAsk invariant guard requires agentCommentCount > 0 for
      // agent-origin sessions.
      store.recordAgentComments(session.id, 1);
      const { askId, waiter } = store.addAsk(session.id, [
        { commentId: 'cmt_1', filePath: '/tmp/a.md', anchor: 'x', text: 'q1' },
      ]);
      expect(store.getPendingAsks(session.id)).toHaveLength(1);

      store.setSessionDone(session.id);

      const result = await waiter;
      expect(result).toEqual({ status: 'no_reply', reason: 'done_without_reply' });
      expect(store.getPendingAsks(session.id)).toHaveLength(0);
      // The ask map entry must be gone too — otherwise this is a memory leak.
      expect(store.waitForAsk(askId)).toBeUndefined();
    });
  });

  describe('parked-waiter accounting (batches sent between polls)', () => {
    it('sendBatch returns false when no /wait poll is parked', () => {
      const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
      // waitForSession alone does not mark a poll as parked — only the HTTP
      // layer's beginWaitPark does. A direct send here would resolve a
      // waiter nobody holds and the batch would be lost.
      store.waitForSession(session.id);
      expect(store.sendBatch(session.id, 'batch1', ['c1'])).toBe(false);
    });

    it('a batch sent between polls is queued and delivered on the next poll', async () => {
      // Mirrors the MCP client's /wait?timeout=90 re-poll cycle: poll 1
      // times out and un-parks; the user clicks Send batch in the gap;
      // poll 2 must receive that batch instead of parking forever.
      const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });

      // Poll 1 arrives, then times out (route releases the park).
      store.beginWaitPark(session.id);
      store.waitForSession(session.id);
      store.endWaitPark(session.id);

      // User sends a batch in the unparked gap: direct delivery must be
      // refused, and the route-layer fallback queues it.
      expect(store.sendBatch(session.id, 'batch1', ['c1'])).toBe(false);
      expect(store.queueBatch(session.id, ['c1'], new Map([['/tmp/a.md', 1]]))).toBe(true);

      // Poll 2 arrives and receives the queued batch immediately.
      store.beginWaitPark(session.id);
      const result = await store.waitForSession(session.id);
      store.endWaitPark(session.id);
      expect(result.status).toBe('batch');
      if (result.status === 'batch') {
        expect(result.commentIds).toEqual(['c1']);
      }
    });

    it('endWaitPark floors at zero and hasParkedWaiter tracks the bracket', () => {
      const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
      expect(store.hasParkedWaiter(session.id)).toBe(false);
      store.endWaitPark(session.id); // over-release must not corrupt the count
      store.beginWaitPark(session.id);
      expect(store.hasParkedWaiter(session.id)).toBe(true);
      store.endWaitPark(session.id);
      expect(store.hasParkedWaiter(session.id)).toBe(false);
    });
  });

  describe('a batch whose answer never reached the agent (#506)', () => {
    const FILE = '/tmp/a.md';
    const open = () => store.createSession({ filePaths: [FILE], enableResolve: false }).id;
    /** One request, start to finish, as the route brackets it. */
    async function poll(id: string, name?: string, whileParked?: () => void) {
      store.beginWaitPark(id, name);
      const waiter = store.waitForSession(id, name);
      whileParked?.();
      const result = await Promise.race([waiter, Promise.resolve({ status: 'pending' as const })]);
      store.endWaitPark(id, name);
      return result;
    }
    const send = (id: string, commentId: string) => () => {
      expect(store.sendBatch(id, `batch ${commentId}`, [commentId])).toBe(true);
    };

    it('goes out again to the poll it answered, and to no other', async () => {
      const id = open();
      const first = await poll(id, 'p1', send(id, 'c1'));
      expect(first).toMatchObject({ status: 'batch', prompt: 'batch c1', commentIds: ['c1'] });
      expect(await poll(id, 'p1')).toEqual(first);
      expect(store.getSession(id)?.waitingForAgent).toBe(true);
      expect(await poll(id, 'p2')).toEqual({ status: 'pending' });
    });

    it('does not count the repeat as a round the agent finished', async () => {
      const id = open();
      await poll(id, 'p1', send(id, 'c1'));
      await poll(id, 'p1');
      expect(store.getSession(id)?.agentRounds).toBe(0);
      await poll(id, 'p2');
      expect(store.getSession(id)?.agentRounds).toBe(1);
    });

    it('keeps what was queued meanwhile for the poll after', async () => {
      const id = open();
      const first = await poll(id, 'p1', send(id, 'c1'));
      store.queueBatch(id, ['c2'], new Map([[FILE, 2]]));
      expect(await poll(id, 'p1')).toEqual(first);
      expect(await poll(id, 'p2')).toMatchObject({ status: 'batch', commentIds: ['c2'] });
    });

    it('covers a queued batch too', async () => {
      const id = open();
      store.queueBatch(id, ['c1'], new Map([[FILE, 1]]));
      const first = await poll(id, 'p1');
      expect(first).toMatchObject({ status: 'batch', commentIds: ['c1'] });
      expect(await poll(id, 'p1')).toEqual(first);
    });

    it('names the edits again that the lost answer told of', async () => {
      const id = open();
      store.recordReaderEdit(FILE, 'old', 'new');
      const first = await poll(id, 'p1', send(id, 'c1'));
      expect(first).toMatchObject({ editedFiles: [FILE] });
      expect(await poll(id, 'p1')).toEqual(first);
    });

    it('comes before the end of the review, which the next poll hears of', async () => {
      const id = open();
      const first = await poll(id, 'p1', send(id, 'c1'));
      store.finish(id, 'final words', ['c2']);
      expect(await poll(id, 'p1')).toEqual(first);
      expect(await poll(id, 'p2')).toMatchObject({ status: 'done', prompt: 'final words' });
    });

    it('stays unsent once the review was cancelled', async () => {
      const id = open();
      await poll(id, 'p1', send(id, 'c1'));
      store.abort(id, 'user_cancelled');
      expect(await poll(id, 'p1')).toMatchObject({ status: 'aborted' });
    });

    it('a request that timed out before the batch has no claim on it', async () => {
      const id = open();
      expect(await poll(id, 'p1')).toEqual({ status: 'pending' });
      await poll(id, 'p2', send(id, 'c1'));
      expect(await poll(id, 'p1')).toEqual({ status: 'pending' });
    });

    it('a retry that parks before the dead request let go keeps its name', async () => {
      const id = open();
      store.beginWaitPark(id, 'p1');
      store.waitForSession(id, 'p1');
      store.beginWaitPark(id, 'p1');
      const retry = store.waitForSession(id, 'p1');
      store.endWaitPark(id, 'p1');
      send(id, 'c1')();
      const first = await retry;
      store.endWaitPark(id, 'p1');
      expect(await poll(id, 'p1')).toEqual(first);
    });

    it('a client that names no poll gets each batch once, as before', async () => {
      const id = open();
      await poll(id, 'p1', send(id, 'c1'));
      expect(await poll(id, undefined, send(id, 'c2'))).toMatchObject({ commentIds: ['c2'] });
      expect(await poll(id)).toEqual({ status: 'pending' });
      // The batch before that one is settled: the agent came back since.
      expect(await poll(id, 'p1')).toEqual({ status: 'pending' });
    });

    it('goes out again after a restart, also when a file is no longer allowed', async () => {
      const other = '/elsewhere/b.md';
      const id = store.createSession({ filePaths: [FILE, other], enableResolve: false }).id;
      const first = await poll(id, 'p1', send(id, 'c1'));
      const state = JSON.parse(JSON.stringify(store.exportState())) as PersistedStoreState;
      const restored = (isPathAllowed?: (p: string) => boolean) => {
        const after = new ReviewSessionStore();
        after.restoreState(state, { now: new Date(), savedAt: Date.now(), isPathAllowed });
        after.beginWaitPark(id, 'p1');
        const answer = Promise.race([after.waitForSession(id, 'p1'), Promise.resolve('pending')]);
        return answer.finally(() => after.dispose());
      };
      expect(await restored()).toEqual(first);
      expect(await restored((p) => p === FILE)).toEqual(first);
    });
  });

  describe('focus asks', () => {
    function agentSession() {
      const s = store.createSession({
        filePaths: ['/tmp/a.md'],
        enableResolve: false,
        origin: 'agent',
      });
      store.recordAgentComments(s.id, 1);
      return s;
    }
    const q = { commentId: 'd1', filePath: '/tmp/a.md', anchor: 'x', text: 'q?' };

    it('defaults kind to ask and exposes kind on pending asks', () => {
      const s = agentSession();
      store.addAsk(s.id, [q]);
      expect(store.getPendingAsks(s.id)[0].kind).toBe('ask');
      expect(store.listPendingAsks()[0].kind).toBe('ask');
    });

    it('resolves a focus ask with the decided result', async () => {
      const s = agentSession();
      const { askId, waiter } = store.addAsk(s.id, [q], 'focus');
      expect(store.getPendingAsks(s.id)[0].kind).toBe('focus');
      const result = {
        status: 'decided' as const,
        decisions: [
          { commentId: 'd1', question: 'q?', verdict: { option: 1, label: 'Raise' }, note: 'to 5' },
        ],
        comments: [],
      };
      expect(store.beginSend(s.id, askId)).toBe(true);
      store.recordSendResult(askId, {
        result,
        sentAt: '2026-11-20T10:00:00.000Z',
        sentCommentIds: [],
        sentReplyIds: [],
      });
      expect(store.settleSend(askId)).toEqual(result);
      await expect(waiter).resolves.toEqual(result);
      expect(store.getPendingAsks(s.id)).toEqual([]);
    });

    it('refuses a deck while a plain ask is pending, and the reverse', () => {
      const s = agentSession();
      store.addAsk(s.id, [q]);
      expect(() => store.addAsk(s.id, [q], 'focus')).toThrow(/still pending/);
    });

    it('beginSend is false for a wrong session, an unknown ask or a plain ask', () => {
      const s = agentSession();
      const { askId } = store.addAsk(s.id, [q], 'focus');
      expect(store.beginSend('rev_other', askId)).toBe(false);
      expect(store.beginSend(s.id, 'ask_nope')).toBe(false);
      const p = agentSession();
      const plain = store.addAsk(p.id, [q]);
      expect(store.beginSend(p.id, plain.askId)).toBe(false);
    });

    it('aborts a focus ask with the same no_reply reasons as an ask', async () => {
      const s = agentSession();
      const { waiter } = store.addAsk(s.id, [q], 'focus');
      store.abortAsks(s.id, 'browser_disconnected');
      await expect(waiter).resolves.toEqual({ status: 'no_reply', reason: 'tab_closed' });
    });
  });
});

describe('recordAgentAuthor (#113)', () => {
  const open = () => {
    const store = new ReviewSessionStore();
    const { id } = store.createSession({
      filePaths: ['/tmp/a.md'],
      enableResolve: false,
      origin: 'agent',
    });
    return { store, id, author: () => store.getSession(id)?.author };
  };

  it('names the session from the first batch that supplies a name', () => {
    const { store, id, author } = open();
    store.recordAgentAuthor(id, undefined);
    expect(author()).toBeUndefined();
    store.recordAgentAuthor(id, '  Claude  ');
    store.recordAgentAuthor(id, 'Codex');
    expect(author()).toBe('Claude');
  });

  it("never lets 'Agent' or a blank claim the session, so a real name can still arrive", () => {
    const { store, id, author } = open();
    store.recordAgentAuthor(id, 'Agent');
    store.recordAgentAuthor(id, '   ');
    expect(author()).toBeUndefined();
    store.recordAgentAuthor(id, 'Claude');
    expect(author()).toBe('Claude');
  });

  it('cuts an overlong name, since every tab polls it', () => {
    const { store, id, author } = open();
    store.recordAgentAuthor(id, 'x'.repeat(MAX_SESSION_AUTHOR_LEN + 500));
    expect(author()).toBe('x'.repeat(MAX_SESSION_AUTHOR_LEN));
  });
});

describe('settled ask results (#131)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps a result for a later poll, then lets it expire after five minutes', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-24T12:00:00Z'));
    const store = new ReviewSessionStore();
    const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
    const { askId } = store.addAsk(session.id, [
      { commentId: 'c1', filePath: '/tmp/a.md', anchor: 'a', text: 'q1' },
    ]);
    store.resolveReplies(session.id, askId, [{ commentId: 'c1', text: 'reply' }]);

    expect(store.getSettledAsk(session.id, askId)?.status).toBe('reply');
    expect(store.getSettledAsk('rev_other', askId)).toBeUndefined();

    vi.setSystemTime(new Date('2026-09-24T12:05:01Z'));
    expect(store.getSettledAsk(session.id, askId)).toBeUndefined();
  });

  it('records every way an ask ends, not only a reply', () => {
    const store = new ReviewSessionStore();
    const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
    const first = store.addAsk(session.id, [
      { commentId: 'c1', filePath: '/tmp/a.md', anchor: 'a', text: 'q1' },
    ]);
    store.releaseAsk(session.id, first.askId);
    const second = store.addAsk(session.id, [
      { commentId: 'c2', filePath: '/tmp/a.md', anchor: 'b', text: 'q2' },
    ]);
    store.abortAsks(session.id, 'session_cancelled');

    expect(store.getSettledAsk(session.id, first.askId)).toEqual({
      status: 'no_reply',
      reason: 'released',
    });
    expect(store.getSettledAsk(session.id, second.askId)).toEqual({
      status: 'no_reply',
      reason: 'cancelled',
    });
  });

  it('forgets everything on dispose', () => {
    const store = new ReviewSessionStore();
    const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
    const { askId } = store.addAsk(session.id, [
      { commentId: 'c1', filePath: '/tmp/a.md', anchor: 'a', text: 'q1' },
    ]);
    store.resolveReplies(session.id, askId, [{ commentId: 'c1', text: 'reply' }]);
    store.dispose();
    expect(store.getSettledAsk(session.id, askId)).toBeUndefined();
  });
});

describe('adding files to an open session (#117)', () => {
  it('adds new files, skipping ones it already covers and repeats', () => {
    const store = new ReviewSessionStore();
    const s = store.createSession({ filePaths: ['/d/a.md'], enableResolve: false });
    const result = store.addFiles(s.id, ['/d/a.md', '/d/b.md', '/d/b.md', '/d/c.md']);
    expect(result !== 'too_many' && result?.added).toEqual(['/d/b.md', '/d/c.md']);
    expect(store.getSession(s.id)?.filePaths).toEqual(['/d/a.md', '/d/b.md', '/d/c.md']);
  });

  it('refuses a session that is no longer open', () => {
    const store = new ReviewSessionStore();
    const s = store.createSession({ filePaths: ['/d/a.md'], enableResolve: false });
    store.abort(s.id, 'user_cancelled');
    expect(store.addFiles(s.id, ['/d/b.md'])).toBeUndefined();
    expect(store.addFiles('rev_missing', ['/d/b.md'])).toBeUndefined();
  });

  it('reuses a widened session for its original files as well as its current ones', () => {
    const store = new ReviewSessionStore();
    const s = store.createSession({ filePaths: ['/d/a.md'], enableResolve: false });
    store.addFiles(s.id, ['/d/b.md']);
    expect(store.findOpenSession(['/d/a.md'], 'user')?.id).toBe(s.id);
    expect(store.findOpenSession(['/d/b.md', '/d/a.md'], 'user')?.id).toBe(s.id);
    // A file it does not cover still means a new session.
    expect(store.findOpenSession(['/d/a.md', '/d/z.md'], 'user')).toBeUndefined();
  });

  it('never reuses a larger session for a smaller request it did not start as', () => {
    // Narrowed on purpose: joining any covering session would merge a request
    // for a.md into an unrelated review of a.md + b.md, where one Done ends both.
    const store = new ReviewSessionStore();
    store.createSession({ filePaths: ['/d/a.md', '/d/b.md'], enableResolve: false });
    expect(store.findOpenSession(['/d/a.md'], 'user')).toBeUndefined();
  });

  it('refuses an add that would pass the cap, on the live list, and adds nothing', () => {
    const store = new ReviewSessionStore();
    const s = store.createSession({ filePaths: ['/d/a.md', '/d/b.md'], enableResolve: false });
    expect(store.addFiles(s.id, ['/d/c.md'], 3)).not.toBe('too_many');
    expect(store.addFiles(s.id, ['/d/a.md', '/d/d.md'], 3)).toBe('too_many');
    expect(store.getSession(s.id)?.filePaths).toEqual(['/d/a.md', '/d/b.md', '/d/c.md']);
  });

  it('records when each added file arrived, and only for added files', () => {
    const store = new ReviewSessionStore();
    const s = store.createSession({ filePaths: ['/d/a.md'], enableResolve: false });
    expect(store.getSession(s.id)?.fileAddedAt).toBeUndefined();
    store.addFiles(s.id, ['/d/b.md']);
    const addedAt = store.getSession(s.id)?.fileAddedAt ?? {};
    expect(Object.keys(addedAt)).toEqual(['/d/b.md']);
    expect(Number.isNaN(Date.parse(addedAt['/d/b.md']))).toBe(false);
  });
});

describe('persistence (#116)', () => {
  // Every test round-trips exportState() through JSON, the way the file on
  // disk actually stores it, so a test passing here means the real save/load
  // path would behave the same way, not just the in-memory objects.
  function roundTrip(state: PersistedStoreState): PersistedStoreState {
    return JSON.parse(JSON.stringify(state)) as PersistedStoreState;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-24T12:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('an open user session receives a batch sent after restore', async () => {
    const before = new ReviewSessionStore();
    const session = before.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
    const savedAt = Date.now();
    const state = roundTrip(before.exportState());
    before.dispose();

    const after = new ReviewSessionStore();
    after.restoreState(state, { now: new Date(), savedAt });
    after.beginWaitPark(session.id);
    const waiter = after.waitForSession(session.id);
    after.sendBatch(session.id, 'BATCH', ['c1']);

    const result = await waiter;
    expect(result).toEqual({ status: 'batch', prompt: 'BATCH', commentIds: ['c1'] });
    after.dispose();
  });

  it('sentReplyIds survive a restore', () => {
    const before = new ReviewSessionStore();
    const session = before.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
    before.beginWaitPark(session.id);
    before.waitForSession(session.id);
    before.sendBatch(session.id, 'batch1', ['c1'], ['r1']);
    before.queueBatch(session.id, ['c2'], new Map([['/tmp/a.md', 2]]), ['r2']);
    const savedAt = Date.now();
    const state = roundTrip(before.exportState());
    before.dispose();

    const after = new ReviewSessionStore();
    after.restoreState(state, { now: new Date(), savedAt });
    expect(after.getSession(session.id)?.sentReplyIds).toEqual(['r1', 'r2']);
    // The queued one is still known as such: a cancel takes it back.
    after.abort(session.id, 'user_cancelled');
    expect(after.getSession(session.id)?.sentReplyIds).toEqual(['r1']);
    after.dispose();
  });

  it('a save written before sentReplyIds existed restores with none', () => {
    const before = new ReviewSessionStore();
    const session = before.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
    const savedAt = Date.now();
    const state = roundTrip(before.exportState());
    before.dispose();
    for (const persisted of state.sessions) delete persisted.sentReplyIds;

    const after = new ReviewSessionStore();
    after.restoreState(state, { now: new Date(), savedAt });
    expect(after.getSession(session.id)?.sentReplyIds).toEqual([]);
    // Still usable: recording a reply on the restored session works.
    after.beginWaitPark(session.id);
    after.waitForSession(session.id);
    expect(after.sendBatch(session.id, 'batch', ['c1'], ['r1'])).toBe(true);
    expect(after.getSession(session.id)?.sentReplyIds).toEqual(['r1']);
    after.dispose();
  });

  it('a pending focus deck comes back as a deck and resolves with its verdicts', async () => {
    const before = new ReviewSessionStore();
    const session = before.createSession({
      filePaths: ['/tmp/a.md'],
      enableResolve: false,
      origin: 'agent',
    });
    before.recordAgentComments(session.id, 1);
    const q = { commentId: 'd1', filePath: '/tmp/a.md', anchor: 'x', text: 'q?' };
    const { askId } = before.addAsk(session.id, [q], 'focus');
    const savedAt = Date.now();
    const state = roundTrip(before.exportState());
    before.dispose();

    const after = new ReviewSessionStore();
    after.restoreState(state, { now: new Date(), savedAt });
    // Still a deck, so the inline-reply sweep (which skips focus asks) leaves it alone.
    expect(after.getPendingAsks(session.id).map((a) => a.kind)).toEqual(['focus']);
    const waiter = after.waitForAsk(askId)!;
    const result = {
      status: 'decided' as const,
      decisions: [
        { commentId: 'd1', question: 'q?', verdict: { option: 0, label: 'Keep' }, note: 'ok' },
      ],
      comments: [],
    };
    expect(after.beginSend(session.id, askId)).toBe(true);
    after.recordSendResult(askId, {
      result,
      sentAt: new Date().toISOString(),
      sentCommentIds: [],
      sentReplyIds: [],
    });
    after.settleSend(askId);
    await expect(waiter).resolves.toEqual(result);
    after.dispose();
  });

  it("a sent deck's result survives a restart for the agent's next poll", () => {
    const before = new ReviewSessionStore();
    const session = before.createSession({
      filePaths: ['/tmp/a.md'],
      enableResolve: false,
      origin: 'agent',
    });
    before.recordAgentComments(session.id, 1);
    const q = { commentId: 'd1', filePath: '/tmp/a.md', anchor: 'x', text: 'q?' };
    const { askId } = before.addAsk(session.id, [q], 'focus');
    before.beginSend(session.id, askId);
    before.recordSendResult(askId, {
      result: {
        status: 'decided',
        decisions: [{ commentId: 'd1', question: 'q?', verdict: { skipped: true } }],
        comments: [],
      },
      sentAt: new Date().toISOString(),
      sentCommentIds: [],
      sentReplyIds: [],
    });
    before.settleSend(askId);
    const savedAt = Date.now();
    const state = roundTrip(before.exportState());
    before.dispose();

    const after = new ReviewSessionStore();
    after.restoreState(state, { now: new Date(), savedAt });
    expect(after.getSettledAsk(session.id, askId)).toEqual({
      status: 'decided',
      decisions: [{ commentId: 'd1', question: 'q?', verdict: { skipped: true } }],
      comments: [],
    });
    after.dispose();
  });

  it('an ask saved before decks existed (no kind) restores as a plain ask', () => {
    const before = new ReviewSessionStore();
    const session = before.createSession({
      filePaths: ['/tmp/a.md'],
      enableResolve: false,
      origin: 'agent',
    });
    before.recordAgentComments(session.id, 1);
    before.addAsk(session.id, [
      { commentId: 'c1', filePath: '/tmp/a.md', anchor: 'x', text: 'q?' },
    ]);
    const savedAt = Date.now();
    const state = roundTrip(before.exportState());
    before.dispose();
    for (const ask of state.pendingAsks) delete (ask as { kind?: string }).kind;

    const after = new ReviewSessionStore();
    after.restoreState(state, { now: new Date(), savedAt });
    expect(after.getPendingAsks(session.id).map((a) => a.kind)).toEqual(['ask']);
    after.dispose();
  });

  it('a queued batch is delivered on the first wait after restore', async () => {
    const before = new ReviewSessionStore();
    const session = before.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
    before.beginWaitPark(session.id);
    before.waitForSession(session.id);
    before.sendBatch(session.id, 'batch1', ['c1']); // sets waitingForAgent, so the next batch queues
    before.queueBatch(session.id, ['c2'], new Map([['/tmp/a.md', 2]]));
    const savedAt = Date.now();
    const state = roundTrip(before.exportState());
    before.dispose();

    const after = new ReviewSessionStore();
    after.restoreState(state, { now: new Date(), savedAt });
    after.beginWaitPark(session.id);
    const result = await after.waitForSession(session.id);
    expect(result.status).toBe('batch');
    if (result.status === 'batch') {
      expect(result.commentIds).toEqual(['c2']);
    }
    expect(after.getQueuedBatch(session.id)).toBeNull();
    after.dispose();
  });

  it('a finished session resolves waitForSession immediately with the same terminal result', async () => {
    const before = new ReviewSessionStore();
    const session = before.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
    before.beginWaitPark(session.id);
    before.waitForSession(session.id);
    before.finish(session.id, 'FINAL PROMPT', ['c1']);
    const savedAt = Date.now();
    const state = roundTrip(before.exportState());
    before.dispose();

    const after = new ReviewSessionStore();
    after.restoreState(state, { now: new Date(), savedAt });
    const result = await after.waitForSession(session.id);
    expect(result).toEqual({ status: 'done', prompt: 'FINAL PROMPT' });
    after.dispose();
  });

  it('an agent session resolves waitForSessionDone after Done, across a restore', async () => {
    const before = new ReviewSessionStore();
    const session = before.createSession({
      filePaths: ['/tmp/a.md'],
      enableResolve: false,
      origin: 'agent',
    });
    before.setSessionDone(session.id);
    const savedAt = Date.now();
    const state = roundTrip(before.exportState());
    before.dispose();

    const after = new ReviewSessionStore();
    after.restoreState(state, { now: new Date(), savedAt });
    await expect(after.waitForSessionDone(session.id)).resolves.toBeUndefined();
    after.dispose();
  });

  it('a pending ask can still be settled after restore, unblocking waitForAsk', async () => {
    const before = new ReviewSessionStore();
    const session = before.createSession({
      filePaths: ['/tmp/a.md'],
      enableResolve: false,
      origin: 'agent',
    });
    before.recordAgentComments(session.id, 1);
    const { askId } = before.addAsk(session.id, [
      { commentId: 'c1', filePath: '/tmp/a.md', anchor: 'a', text: 'q1' },
    ]);
    const savedAt = Date.now();
    const state = roundTrip(before.exportState());
    before.dispose();

    const after = new ReviewSessionStore();
    after.restoreState(state, { now: new Date(), savedAt });
    const waiter = after.waitForAsk(askId);
    expect(waiter).toBeDefined();

    after.resolveReplies(session.id, askId, [{ commentId: 'c1', text: 'answer' }]);
    const result = await waiter!;
    expect(result).toEqual({
      status: 'reply',
      replies: [{ questionIndex: 0, text: 'answer' }],
      totalQuestions: 1,
    });
    after.dispose();
  });

  it('a settled ask from before the restart is still returned by getSettledAsk after restore', () => {
    const before = new ReviewSessionStore();
    const session = before.createSession({
      filePaths: ['/tmp/a.md'],
      enableResolve: false,
      origin: 'agent',
    });
    before.recordAgentComments(session.id, 1);
    const { askId } = before.addAsk(session.id, [
      { commentId: 'c1', filePath: '/tmp/a.md', anchor: 'a', text: 'q1' },
    ]);
    before.resolveReplies(session.id, askId, [{ commentId: 'c1', text: 'answer' }]);
    const savedAt = Date.now();
    const state = roundTrip(before.exportState());
    before.dispose();

    const after = new ReviewSessionStore();
    after.restoreState(state, { now: new Date(), savedAt });
    expect(after.getSettledAsk(session.id, askId)).toEqual({
      status: 'reply',
      replies: [{ questionIndex: 0, text: 'answer' }],
      totalQuestions: 1,
    });
    after.dispose();
  });

  it('shifts lastHeartbeatAt forward by the downtime, rather than resetting it to the restore moment', () => {
    const before = new ReviewSessionStore();
    const session = before.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
    // The heartbeat is already 5 minutes old at the moment the server saves.
    vi.advanceTimersByTime(5 * 60_000);
    const savedAt = Date.now();
    const state = roundTrip(before.exportState());
    before.dispose();

    // 2 more minutes pass before the relaunched server actually restores.
    vi.advanceTimersByTime(2 * 60_000);
    const restoreTime = new Date();
    const after = new ReviewSessionStore();
    after.restoreState(state, { now: restoreTime, savedAt });
    // The heartbeat was 5 minutes stale when the file was saved; after a
    // 2-minute downtime it must still read as 5 minutes stale relative to
    // the restore moment, not as freshly seen just because the server came
    // back (#116 follow-up).
    expect(after.getSession(session.id)?.lastHeartbeatAt.getTime()).toBe(
      restoreTime.getTime() - 5 * 60_000,
    );
    after.dispose();
  });

  it('does not count the downtime against an agent still owed a pickup of a sent batch', () => {
    const before = new ReviewSessionStore();
    const session = before.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
    before.beginWaitPark(session.id);
    before.waitForSession(session.id);
    before.sendBatch(session.id, 'batch1', ['c1']);
    // The batch went out 30 seconds before the save.
    vi.advanceTimersByTime(30_000);
    const savedAt = Date.now();
    const state = roundTrip(before.exportState());
    before.dispose();

    // 2 minutes of downtime, then the relaunched server restores.
    vi.advanceTimersByTime(2 * 60_000);
    const after = new ReviewSessionStore();
    after.restoreState(state, { now: new Date(), savedAt });
    after.heartbeat(session.id);
    (after as unknown as { sweepStale: () => void }).sweepStale();
    // 30 seconds of the agent's 60 were used before the crash, so the
    // reviewer still sees the agent as working...
    expect(after.getSession(session.id)?.waitingForAgent).toBe(true);

    // ...until the remaining 30 run out.
    vi.advanceTimersByTime(31_000);
    after.heartbeat(session.id);
    (after as unknown as { sweepStale: () => void }).sweepStale();
    expect(after.getSession(session.id)?.waitingForAgent).toBe(false);
    after.dispose();
  });

  it('a heartbeat already 20 minutes stale at save time is not reused by findOpenSession and is swept 10 minutes after restore', () => {
    const before = new ReviewSessionStore();
    const session = before.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
    vi.advanceTimersByTime(20 * 60_000);
    const savedAt = Date.now();
    const state = roundTrip(before.exportState());
    before.dispose();

    const after = new ReviewSessionStore();
    after.restoreState(state, { now: new Date(), savedAt });
    // FIND_OPEN_FRESHNESS_MS is 5 minutes; a heartbeat already 20 minutes
    // stale at save time must not be treated as freshly seen after restore.
    expect(after.findOpenSession(['/tmp/a.md'], 'user')).toBeUndefined();

    // HEARTBEAT_TIMEOUT_MS is 30 minutes: 10 more minutes brings the total
    // staleness to just past 30, which must trip the sweep.
    vi.advanceTimersByTime(10 * 60_000 + 1000);
    (after as unknown as { sweepStale: () => void }).sweepStale();
    expect(after.getSession(session.id)?.status).toBe('aborted');
    after.dispose();
  });

  it('a fresh heartbeat at save time survives a 2-minute downtime and stays reusable', () => {
    const before = new ReviewSessionStore();
    const session = before.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
    const savedAt = Date.now(); // heartbeat is brand new at save time
    const state = roundTrip(before.exportState());
    before.dispose();

    vi.advanceTimersByTime(2 * 60_000);
    const after = new ReviewSessionStore();
    after.restoreState(state, { now: new Date(), savedAt });
    expect(after.findOpenSession(['/tmp/a.md'], 'user')?.id).toBe(session.id);
    after.dispose();
  });

  it('a session already silent past AGENT_SILENT_TIMEOUT_MS before the restart is swept immediately after restore', () => {
    const before = new ReviewSessionStore();
    const session = before.createSession({
      filePaths: ['/tmp/a.md'],
      enableResolve: false,
      origin: 'agent',
    });
    // 10 minutes silent before the save, well past the 5-minute timeout.
    vi.advanceTimersByTime(10 * 60_000);
    const savedAt = Date.now();
    const state = roundTrip(before.exportState());
    before.dispose();

    const after = new ReviewSessionStore();
    after.restoreState(state, { now: new Date(), savedAt });
    after.gcSilentAgentSessions();
    expect(after.getSession(session.id)?.status).toBe('aborted');
    after.dispose();
  });

  it('a session silent for 3 of its 5 minutes before the restart only keeps the 2 minutes it had left, not a fresh 5', () => {
    const before = new ReviewSessionStore();
    const session = before.createSession({
      filePaths: ['/tmp/a.md'],
      enableResolve: false,
      origin: 'agent',
    });
    vi.advanceTimersByTime(3 * 60_000);
    const savedAt = Date.now();
    const state = roundTrip(before.exportState());
    before.dispose();

    // Restart completes instantly (zero downtime), so any extra grace this
    // test finds can only come from mishandling the silence the session
    // already had before the save, not from the restart's own gap.
    const after = new ReviewSessionStore();
    after.restoreState(state, { now: new Date(), savedAt });
    after.gcSilentAgentSessions();
    expect(after.getSession(session.id)?.status).toBe('open');

    // Only 2 of the 5-minute budget remained; a fresh budget would still be
    // open here, but this must already be swept.
    vi.advanceTimersByTime(2 * 60_000 + 1000);
    after.gcSilentAgentSessions();
    expect(after.getSession(session.id)?.status).toBe('aborted');
    after.dispose();
  });

  it('keeps the first outage credited across a second crash', () => {
    // Created at 0, crash at 1 min, back at 5 (4 min credit, 1 min silent).
    // Saved again at 6, crash, back at 6.2: real silence is about 2 min, so
    // the session must stay open. Dropping the first credit read ~6 min.
    const first = new ReviewSessionStore();
    const session = first.createSession({
      filePaths: ['/tmp/a.md'],
      enableResolve: false,
      origin: 'agent',
    });
    vi.advanceTimersByTime(60_000);
    const savedAt1 = Date.now();
    const state1 = roundTrip(first.exportState());
    first.dispose();
    vi.advanceTimersByTime(4 * 60_000);

    const second = new ReviewSessionStore();
    second.restoreState(state1, { now: new Date(), savedAt: savedAt1 });
    vi.advanceTimersByTime(60_000);
    const savedAt2 = Date.now();
    const state2 = roundTrip(second.exportState());
    second.dispose();
    vi.advanceTimersByTime(12_000);

    const third = new ReviewSessionStore();
    third.restoreState(state2, { now: new Date(), savedAt: savedAt2 });
    third.gcSilentAgentSessions();
    expect(third.getSession(session.id)?.status).toBe('open');
    third.dispose();
  });

  it('drops the downtime credit once the agent is active again', () => {
    const before = new ReviewSessionStore();
    const session = before.createSession({
      filePaths: ['/tmp/a.md'],
      enableResolve: false,
      origin: 'agent',
    });
    const savedAt = Date.now();
    const state = roundTrip(before.exportState());
    before.dispose();
    vi.advanceTimersByTime(4 * 60_000);

    const after = new ReviewSessionStore();
    after.restoreState(state, { now: new Date(), savedAt });
    // A reply-only batch: activity, but no comments counted.
    after.recordAgentComments(session.id, 0);
    // Five real minutes of silence after that activity is the whole budget;
    // a leftover 4-minute credit would keep it open until nine.
    vi.advanceTimersByTime(5 * 60_000 + 1000);
    after.gcSilentAgentSessions();
    expect(after.getSession(session.id)?.status).toBe('aborted');
    after.dispose();
  });

  it('findOpenSession still finds a restored session by its current and original file sets', () => {
    const before = new ReviewSessionStore();
    const session = before.createSession({ filePaths: ['/d/a.md'], enableResolve: false });
    before.addFiles(session.id, ['/d/b.md']);
    const savedAt = Date.now();
    const state = roundTrip(before.exportState());
    before.dispose();

    const after = new ReviewSessionStore();
    after.restoreState(state, { now: new Date(), savedAt });
    expect(after.findOpenSession(['/d/a.md'], 'user')?.id).toBe(session.id);
    expect(after.findOpenSession(['/d/b.md', '/d/a.md'], 'user')?.id).toBe(session.id);
    after.dispose();
  });

  it('onChange fires after a mutation and not after heartbeat() or wait-park bookkeeping', () => {
    const store = new ReviewSessionStore();
    let calls = 0;
    store.setOnChange(() => {
      calls++;
    });

    const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
    expect(calls).toBeGreaterThan(0);

    calls = 0;
    store.heartbeat(session.id);
    store.beginWaitPark(session.id);
    store.endWaitPark(session.id);
    expect(calls).toBe(0);

    store.abort(session.id, 'user_cancelled');
    expect(calls).toBeGreaterThan(0);
    store.dispose();
  });
});

describe('ask reservations and close deferral', () => {
  const q = { commentId: 'd1', filePath: '/tmp/a.md', anchor: 'x', text: 'q?' };
  let store: ReviewSessionStore;
  beforeEach(() => {
    store = new ReviewSessionStore();
  });
  afterEach(() => store.dispose());

  function agentSession() {
    const s = store.createSession({
      filePaths: ['/tmp/a.md'],
      enableResolve: false,
      origin: 'agent',
    });
    store.recordAgentComments(s.id, 1);
    return s;
  }

  it('reserves the single ask slot and blocks addAsk and a second reservation', () => {
    const s = agentSession();
    const r = store.reserveAsk(s.id)!;
    expect(r).not.toBeNull();
    expect(store.reserveAsk(s.id)).toBeNull();
    expect(() => store.addAsk(s.id, [q])).toThrow(/still pending/);
    r.release();
    expect(() => store.addAsk(s.id, [q])).not.toThrow();
    expect(store.reserveAsk(s.id)).toBeNull();
  });

  it('refuses a reservation on a closed session', () => {
    const s = agentSession();
    store.abort(s.id, 'user_cancelled');
    expect(store.reserveAsk(s.id)).toBeNull();
  });

  it('commit turns the reservation into a pending ask with the reservation time', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-20T10:00:00Z'));
    const s = agentSession();
    const r = store.reserveAsk(s.id)!;
    vi.setSystemTime(new Date('2026-11-20T10:00:30Z'));
    const { askId } = r.commit([q], 'focus');
    const ask = store.getPendingAsks(s.id)[0];
    expect(ask.askId).toBe(askId);
    expect(ask.kind).toBe('focus');
    expect(ask.createdAt).toBe('2026-11-20T10:00:00.000Z');
    expect(store.reserveAsk(s.id)).toBeNull();
    vi.useRealTimers();
  });

  it('a close before the write wins: beginWrite is false and commit throws', () => {
    const s = agentSession();
    const r = store.reserveAsk(s.id)!;
    store.abort(s.id, 'user_cancelled');
    expect(r.beginWrite()).toBe(false);
    expect(() => r.commit([q], 'focus')).toThrow();
    r.release();
  });

  it.each([
    ['abort', 'cancelled', (id: string) => store.abort(id, 'user_cancelled')],
    ['browser disconnect', 'tab_closed', (id: string) => store.abort(id, 'browser_disconnected')],
    ['done', 'done_without_reply', (id: string) => store.setSessionDone(id)],
    ['finish', 'cancelled', (id: string) => store.finish(id)],
  ] as const)(
    'a %s during the write phase is queued and runs after commit',
    (_n, reason, close) => {
      const s = agentSession();
      const r = store.reserveAsk(s.id)!;
      expect(r.beginWrite()).toBe(true);
      close(s.id);
      expect(store.getSession(s.id)?.status).toBe('open');
      expect(store.getTerminalReason(s.id)).toBeNull();
      const { askId } = r.commit([q], 'focus');
      expect(store.getSession(s.id)?.status).not.toBe('open');
      expect(store.getSettledAsk(s.id, askId)).toEqual({
        status: 'no_reply',
        reason,
      });
    },
  );

  it('a heartbeat expiry during the write phase is queued', () => {
    vi.useFakeTimers();
    const s = agentSession();
    const r = store.reserveAsk(s.id)!;
    r.beginWrite();
    vi.advanceTimersByTime(31 * 60_000);
    store.startSweep(1000);
    vi.advanceTimersByTime(1000);
    expect(store.getSession(s.id)?.status).toBe('open');
    r.release();
    expect(store.getSession(s.id)?.status).toBe('aborted');
    expect(store.getTerminalReason(s.id)).toBe('browser_disconnected');
    vi.useRealTimers();
  });

  it('release frees the slot and runs a queued close', () => {
    const s = agentSession();
    const r = store.reserveAsk(s.id)!;
    r.beginWrite();
    store.abort(s.id, 'user_cancelled');
    expect(store.getSession(s.id)?.status).toBe('open');
    r.release();
    r.release();
    expect(store.getSession(s.id)?.status).toBe('aborted');
  });

  it('createdAt survives a persistence round trip, and an old ask gets the restore time', () => {
    const s = agentSession();
    store.addAsk(s.id, [q], 'focus');
    const created = store.getPendingAsks(s.id)[0].createdAt;
    const state = JSON.parse(JSON.stringify(store.exportState())) as PersistedStoreState;
    const after = new ReviewSessionStore();
    after.restoreState(state, { now: new Date(), savedAt: Date.now() });
    expect(after.getPendingAsks(s.id)[0].createdAt).toBe(created);

    delete (state.pendingAsks[0] as { createdAt?: string }).createdAt;
    const restoredAt = new Date('2030-01-02T03:04:05Z');
    const old = new ReviewSessionStore();
    old.restoreState(state, { now: restoredAt, savedAt: Date.now() });
    expect(old.getPendingAsks(s.id)[0].createdAt).toBe(restoredAt.toISOString());
    after.dispose();
    old.dispose();
  });
});

describe('sending a deck', () => {
  const q = { commentId: 'd1', filePath: '/tmp/a.md', anchor: 'x', text: 'q?' };
  let store: ReviewSessionStore;
  beforeEach(() => {
    store = new ReviewSessionStore();
  });
  afterEach(() => {
    store.dispose();
    vi.useRealTimers();
  });

  function deck() {
    const s = store.createSession({
      filePaths: ['/tmp/a.md'],
      enableResolve: false,
      origin: 'agent',
    });
    store.recordAgentComments(s.id, 1);
    const { askId, waiter } = store.addAsk(s.id, [q], 'focus');
    return { s, askId, waiter };
  }
  const record = (over: Partial<{ sentCommentIds: string[]; sentReplyIds: string[] }> = {}) => ({
    result: {
      status: 'decided' as const,
      decisions: [{ commentId: 'd1', question: 'q?', verdict: { option: 0, label: 'Keep' } }],
      comments: [],
    },
    sentAt: '2026-11-20T10:00:00.000Z',
    sentCommentIds: [],
    sentReplyIds: [],
    ...over,
  });
  const settledYet = async (waiter: Promise<unknown>) => {
    let done = false;
    void waiter.then(() => (done = true));
    await Promise.resolve();
    await Promise.resolve();
    return done;
  };

  it('a sending ask stays pending and a second beginSend is refused', async () => {
    const { s, askId, waiter } = deck();
    expect(store.beginSend(s.id, askId)).toBe(true);
    expect(store.isSending(askId)).toBe(true);
    expect(store.getPendingAsks(s.id).map((a) => a.askId)).toEqual([askId]);
    expect(store.waitForAsk(askId)).toBe(waiter);
    expect(store.beginSend(s.id, askId)).toBe(false);
    expect(await settledYet(waiter)).toBe(false);
  });

  it('release during sending is a no-op and the deck is still delivered', async () => {
    const { s, askId, waiter } = deck();
    store.beginSend(s.id, askId);
    expect(store.releaseAsk(s.id, askId)).toBe(true);
    expect(await settledYet(waiter)).toBe(false);
    store.recordSendResult(askId, record());
    store.settleSend(askId);
    await expect(waiter).resolves.toMatchObject({ status: 'decided' });
  });

  it('abortAsks leaves a sending ask alone', async () => {
    const { s, askId, waiter } = deck();
    store.beginSend(s.id, askId);
    expect(store.abortAsks(s.id, 'browser_disconnected')).toEqual([]);
    expect(await settledYet(waiter)).toBe(false);
  });

  it.each([
    ['End review', (id: string) => store.setSessionDone(id), 'done'],
    ['cancel', (id: string) => store.abort(id, 'user_cancelled'), 'user_cancelled'],
    ['tab close', (id: string) => store.abort(id, 'browser_disconnected'), 'browser_disconnected'],
    ['finish', (id: string) => store.finish(id), 'finished'],
  ] as const)(
    '%s during sending: delivered first, then the session closes',
    async (_n, close, reason) => {
      const { s, askId, waiter } = deck();
      store.beginSend(s.id, askId);
      close(s.id);
      expect(store.getSession(s.id)?.status).toBe('open');
      expect(store.getDeferredClose(s.id)).toBe(reason);
      store.recordSendResult(askId, record());
      store.settleSend(askId);
      await expect(waiter).resolves.toMatchObject({ status: 'decided' });
      expect(store.getSettledAsk(s.id, askId)).toMatchObject({ status: 'decided' });
      expect(store.getSession(s.id)?.status).not.toBe('open');
    },
  );

  it('heartbeat expiry during sending is deferred the same way', async () => {
    vi.useFakeTimers();
    const { s, askId, waiter } = deck();
    store.beginSend(s.id, askId);
    vi.advanceTimersByTime(31 * 60_000);
    store.startSweep(1000);
    vi.advanceTimersByTime(1000);
    expect(store.getSession(s.id)?.status).toBe('open');
    store.recordSendResult(askId, record());
    store.settleSend(askId);
    await expect(waiter).resolves.toMatchObject({ status: 'decided' });
    expect(store.getSession(s.id)?.status).toBe('aborted');
    expect(store.getTerminalReason(s.id)).toBe('browser_disconnected');
  });

  it('a deferred heartbeat-expiry close is dropped when heartbeats resumed during the hold', async () => {
    vi.useFakeTimers();
    const { s, askId, waiter } = deck();
    store.beginSend(s.id, askId);
    vi.advanceTimersByTime(31 * 60_000);
    store.startSweep(1000);
    vi.advanceTimersByTime(1000);
    expect(store.getDeferredClose(s.id)).toBe('browser_disconnected');
    // The tab came back while the send held the close.
    store.heartbeat(s.id);
    store.recordSendResult(askId, record());
    store.settleSend(askId);
    await expect(waiter).resolves.toMatchObject({ status: 'decided' });
    expect(store.getSession(s.id)?.status).toBe('open');
  });

  it('an End review after a held heartbeat expiry still ends the session once the hold lifts', async () => {
    vi.useFakeTimers();
    const { s, askId, waiter } = deck();
    store.beginSend(s.id, askId);
    vi.advanceTimersByTime(31 * 60_000);
    store.startSweep(1000);
    vi.advanceTimersByTime(1000);
    expect(store.getDeferredClose(s.id)).toBe('browser_disconnected');
    // The tab came back, and the reader ended the review during the hold.
    store.heartbeat(s.id);
    store.abort(s.id, 'user_cancelled');
    expect(store.getDeferredClose(s.id)).toBe('user_cancelled');
    store.recordSendResult(askId, record());
    store.settleSend(askId);
    await expect(waiter).resolves.toMatchObject({ status: 'decided' });
    expect(store.getSession(s.id)?.status).toBe('aborted');
    expect(store.getTerminalReason(s.id)).toBe('user_cancelled');
  });

  it('a heartbeat expiry never replaces an explicit close already waiting on the hold', () => {
    vi.useFakeTimers();
    const { s, askId } = deck();
    store.beginSend(s.id, askId);
    store.abort(s.id, 'browser_disconnected');
    vi.advanceTimersByTime(31 * 60_000);
    store.startSweep(1000);
    vi.advanceTimersByTime(1000);
    store.heartbeat(s.id);
    store.recordSendResult(askId, record());
    store.settleSend(askId);
    expect(store.getSession(s.id)?.status).toBe('aborted');
  });

  it('cancelSend returns the ask to pending, then runs a deferred close as no_reply', async () => {
    const { s, askId, waiter } = deck();
    store.beginSend(s.id, askId);
    store.recordSendResult(askId, record());
    store.abort(s.id, 'user_cancelled');
    store.cancelSend(askId);
    expect(store.isSending(askId)).toBe(false);
    expect(store.getSendRecord(askId)).toBeNull();
    await expect(waiter).resolves.toEqual({ status: 'no_reply', reason: 'cancelled' });
    expect(store.getSession(s.id)?.status).toBe('aborted');
  });

  it('a release during sending is honoured when the send fails', async () => {
    const { s, askId, waiter } = deck();
    store.beginSend(s.id, askId);
    store.releaseAsk(s.id, askId);
    store.abort(s.id, 'user_cancelled');
    const released = store.cancelSend(askId);
    expect(released?.askId).toBe(askId);
    await expect(waiter).resolves.toEqual({ status: 'no_reply', reason: 'released' });
    expect(store.getPendingAsks(s.id)).toEqual([]);
    // The close that waited on the send still runs.
    expect(store.getSession(s.id)?.status).toBe('aborted');
  });

  it('a release during sending is dropped when the send delivers', async () => {
    const { s, askId, waiter } = deck();
    store.beginSend(s.id, askId);
    store.releaseAsk(s.id, askId);
    store.recordSendResult(askId, record());
    store.settleSend(askId);
    await expect(waiter).resolves.toMatchObject({ status: 'decided' });
  });

  it('endLostSend ends a pending deck as send_state_lost and frees the slot', async () => {
    const { s, askId, waiter } = deck();
    expect(store.endLostSend(askId)).toBe(true);
    await expect(waiter).resolves.toEqual({ status: 'no_reply', reason: 'send_state_lost' });
    expect(store.reserveAsk(s.id)).not.toBeNull();
  });

  it('cancelSend with no close leaves the ask pending and sendable again', async () => {
    const { s, askId, waiter } = deck();
    store.beginSend(s.id, askId);
    store.cancelSend(askId);
    expect(store.getPendingAsks(s.id)).toHaveLength(1);
    expect(await settledYet(waiter)).toBe(false);
    expect(store.beginSend(s.id, askId)).toBe(true);
  });

  it('settleSend records lastDeck, marks the carried comments sent and persists at once', () => {
    const { s, askId } = deck();
    const persisted: unknown[] = [];
    store.setPersistNow(() => {
      persisted.push(store.exportState());
    });
    store.beginSend(s.id, askId);
    store.recordSendResult(askId, record({ sentCommentIds: ['c1'], sentReplyIds: ['r1~abc'] }));
    store.settleSend(askId);
    const session = store.getSession(s.id)!;
    expect(session.lastDeck).toEqual({
      sentAt: '2026-11-20T10:00:00.000Z',
      decided: 1,
      skipped: 0,
    });
    expect(session.lastGiven).toEqual({
      what: 'decisions',
      count: 1,
      at: '2026-11-20T10:00:00.000Z',
    });
    expect(session.sentCommentIds).toEqual(['c1']);
    expect(session.sentReplyIds).toEqual(['r1~abc']);
    expect(persisted).toHaveLength(1);
    expect(store.settleSend(askId)).toBeNull();
  });

  it('persistNow rejects with what the saver throws, and is a no-op without one', async () => {
    await expect(store.persistNow()).resolves.toBeUndefined();
    store.setPersistNow(() => {
      throw new Error('disk full');
    });
    await expect(store.persistNow()).rejects.toThrow(/disk full/);
    store.setPersistNow(async () => {
      throw new Error('later');
    });
    await expect(store.persistNow()).rejects.toThrow(/later/);
  });

  it('markSent records ids and reply keys once', () => {
    const { s } = deck();
    store.markSent(s.id, ['c1', 'c1'], ['k1']);
    store.markSent(s.id, ['c1'], ['k1']);
    expect(store.getSession(s.id)?.sentCommentIds).toEqual(['c1']);
    expect(store.getSession(s.id)?.sentReplyIds).toEqual(['k1']);
  });

  it('a recorded send result and lastDeck survive a persistence round trip', () => {
    const { s, askId } = deck();
    store.beginSend(s.id, askId);
    store.recordSendResult(askId, record());
    const state = JSON.parse(JSON.stringify(store.exportState())) as PersistedStoreState;
    const after = new ReviewSessionStore();
    after.restoreState(state, { now: new Date(), savedAt: Date.now() });
    // Until it is settled it goes on being sent, and nothing ends the review.
    expect(after.isSending(askId)).toBe(true);
    expect(after.getSendRecord(askId)).toEqual(record());
    after.abort(s.id, 'user_cancelled');
    expect(after.getSession(s.id)?.status).toBe('open');
    // The restored ask settles with exactly the stored result.
    expect(after.settleSend(askId)).toEqual(record().result);
    expect(after.getSession(s.id)?.status).not.toBe('open');
    const again = JSON.parse(JSON.stringify(after.exportState())) as PersistedStoreState;
    const third = new ReviewSessionStore();
    third.restoreState(again, { now: new Date(), savedAt: Date.now() });
    expect(third.getSession(s.id)?.lastDeck).toEqual({
      sentAt: '2026-11-20T10:00:00.000Z',
      decided: 1,
      skipped: 0,
    });
    after.dispose();
    third.dispose();
  });
});

describe('a deferred silence close whose precondition no longer holds', () => {
  const q = { commentId: 'd1', filePath: '/tmp/a.md', anchor: 'x', text: 'q?' };
  let store: ReviewSessionStore;
  beforeEach(() => {
    store = new ReviewSessionStore();
  });
  afterEach(() => store.dispose());

  it('is dropped at replay once the agent has posted', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const s = store.createSession({
      filePaths: ['/tmp/a.md'],
      enableResolve: false,
      origin: 'agent',
    });
    const r = store.reserveAsk(s.id)!;
    expect(r.beginWrite()).toBe(true);
    store.abort(s.id, 'agent_silent');
    store.recordAgentComments(s.id, 1);
    const { askId } = r.commit([q], 'focus');
    expect(store.getSession(s.id)?.status).toBe('open');
    expect(store.getPendingAsks(s.id).map((a) => a.askId)).toEqual([askId]);
    expect(warn).not.toHaveBeenCalledWith(expect.stringMatching(/invariant violation/));
    warn.mockRestore();
  });

  it('a real close arriving after it still runs', () => {
    const s = store.createSession({
      filePaths: ['/tmp/a.md'],
      enableResolve: false,
      origin: 'agent',
    });
    const r = store.reserveAsk(s.id)!;
    r.beginWrite();
    store.abort(s.id, 'agent_silent');
    store.abort(s.id, 'user_cancelled');
    store.recordAgentComments(s.id, 1);
    const { askId } = r.commit([q], 'focus');
    expect(store.getSession(s.id)?.status).toBe('aborted');
    expect(store.getSettledAsk(s.id, askId)).toEqual({ status: 'no_reply', reason: 'cancelled' });
  });
});

describe('whose turn a review is on', () => {
  let store: ReviewSessionStore;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-25T12:00:00Z'));
    store = new ReviewSessionStore();
  });

  afterEach(() => {
    store.dispose();
    vi.useRealTimers();
  });

  const NOW = '2026-11-25T12:00:00.000Z';
  const open = (origin: 'user' | 'agent') =>
    store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false, origin }).id;
  const turn = (id: string) => {
    const { agentWaiting, lastGiven, agentPosted } = store.getSession(id)!;
    return { agentWaiting, lastGiven, agentPosted };
  };

  it('a review the agent asked for: the agent has what was sent until it comes back', () => {
    const id = open('user');
    expect(turn(id)).toMatchObject({ agentWaiting: true, lastGiven: undefined });
    store.beginWaitPark(id);
    void store.waitForSession(id);
    store.sendBatch(id, 'prompt', ['c1', 'c2']);
    store.endWaitPark(id);
    const given = { what: 'comments', count: 2, at: NOW };
    expect(turn(id)).toMatchObject({ agentWaiting: false, lastGiven: given });

    // Silence is not a return.
    store.startSweep(1_000);
    store.heartbeat(id);
    vi.advanceTimersByTime(65_000);
    expect(store.getSession(id)?.waitingForAgent).toBe(false);
    expect(turn(id).agentWaiting).toBe(false);

    void store.waitForSession(id);
    expect(turn(id)).toMatchObject({ agentWaiting: true, lastGiven: given });
  });

  it('what is queued for a busy agent counts as given, and keeps the turn with it', async () => {
    const id = open('user');
    store.beginWaitPark(id);
    void store.waitForSession(id);
    store.sendBatch(id, 'prompt', ['c1']);
    store.endWaitPark(id);
    vi.advanceTimersByTime(60_000);
    store.queueBatch(id, ['c2', 'c3'], new Map([['/tmp/a.md', 3]]));
    const later = { what: 'comments', count: 2, at: '2026-11-25T12:01:00.000Z' };
    expect(turn(id)).toMatchObject({ agentWaiting: false, lastGiven: later });
    // Coming back only hands it over.
    expect((await store.waitForSession(id)).status).toBe('batch');
    expect(turn(id)).toMatchObject({ agentWaiting: false, lastGiven: later });
  });

  it('a review the agent opened: it waits once it has posted and stopped', () => {
    const id = open('agent');
    void store.waitForSessionDone(id);
    expect(turn(id).agentWaiting).toBe(false);
    store.recordAgentComments(id, 3);
    store.recordAgentPosted(id, { comments: 2, replies: 1 });
    expect(turn(id)).toMatchObject({
      agentWaiting: false,
      agentPosted: { comments: 2, replies: 1, at: NOW },
    });
    void store.waitForSessionDone(id);
    expect(turn(id).agentWaiting).toBe(true);
    store.recordAgentComments(id, 1);
    store.recordAgentPosted(id, { comments: 1, replies: 0 });
    expect(turn(id)).toMatchObject({
      agentWaiting: false,
      agentPosted: { comments: 3, replies: 1 },
    });
  });

  it('what the agent posted is counted from the last answer, and dated by its comments', () => {
    const id = open('agent');
    const post = (comments: number, replies: number) => {
      vi.advanceTimersByTime(60_000);
      store.recordAgentPosted(id, { comments, replies });
      return turn(id).agentPosted;
    };
    const minute = (n: number) => `2026-11-25T12:0${n}:00.000Z`;
    expect(post(0, 0)).toEqual({ comments: 0, replies: 0, at: null });
    expect(post(0, 1)).toEqual({ comments: 0, replies: 1, at: minute(2) });
    expect(post(0, 1)).toEqual({ comments: 0, replies: 2, at: minute(3) });
    expect(post(4, 0)).toEqual({ comments: 4, replies: 2, at: minute(4) });
    // A reply after them does not make the comments new.
    expect(post(0, 1)).toEqual({ comments: 4, replies: 3, at: minute(4) });
    expect(post(1, 0)).toEqual({ comments: 5, replies: 3, at: minute(6) });

    store.recordAgentComments(id, 1);
    const { askId } = store.addAsk(id, [
      { commentId: 'q', filePath: '/tmp/a.md', anchor: 'x', text: 'q?' },
    ]);
    store.resolveReplies(id, askId, [{ commentId: 'q', text: 'yes' }]);
    expect(turn(id).agentPosted).toEqual({ comments: 0, replies: 0, at: null });
    expect(post(2, 0)).toMatchObject({ comments: 2, at: minute(7) });
  });

  it('answers count as given by the reader, and not when the agent settled its own question', () => {
    const id = open('agent');
    // A question is a comment too, and is counted before it is asked.
    store.recordAgentComments(id, 2);
    const ask = (commentId: string) => {
      const { askId, waiter } = store.addAsk(id, [
        { commentId, filePath: '/tmp/a.md', anchor: 'x', text: 'q?' },
      ]);
      void waiter;
      return askId;
    };
    const own = ask('own');
    store.resolveReplies(id, own, [{ commentId: 'own', text: 'found it' }], [], 'agent');
    expect(turn(id).lastGiven).toBeUndefined();
    store.resolveReplies(id, ask('theirs'), [{ commentId: 'theirs', text: 'yes' }]);
    expect(turn(id).lastGiven).toEqual({ what: 'answers', count: 1, at: NOW });
  });

  it('an agent off with an answer is not waiting, though its last wait came before', () => {
    // A review it asked for: the first poll ran out with nothing sent, so
    // nothing counts as out with it when it asks.
    const asked = open('user');
    void store.waitForSession(asked);
    store.recordAgentComments(asked, 1);
    const question = store.addAsk(asked, [
      { commentId: 'q', filePath: '/tmp/a.md', anchor: 'x', text: 'q?' },
    ]);
    store.resolveReplies(asked, question.askId, [{ commentId: 'q', text: 'yes' }]);
    expect(turn(asked)).toMatchObject({ agentWaiting: false, lastGiven: { what: 'answers' } });
    void store.waitForSession(asked);
    expect(turn(asked).agentWaiting).toBe(true);
    // The answer was not a round of work handed back.
    expect(store.getSession(asked)?.agentRounds).toBe(0);

    // One it opened, waiting while its question is still open.
    const own = open('agent');
    store.recordAgentComments(own, 1);
    const other = store.addAsk(own, [
      { commentId: 'q2', filePath: '/tmp/a.md', anchor: 'x', text: 'q?' },
    ]);
    void store.waitForSessionDone(own);
    store.resolveReplies(own, other.askId, [{ commentId: 'q2', text: 'yes' }]);
    expect(turn(own).agentWaiting).toBe(false);
    void store.waitForSessionDone(own);
    expect(turn(own).agentWaiting).toBe(true);
  });

  it('survives a restart', () => {
    const asked = open('user');
    store.beginWaitPark(asked);
    void store.waitForSession(asked);
    store.sendBatch(asked, 'prompt', ['c1']);
    const own = open('agent');
    store.recordAgentPosted(own, { comments: 4, replies: 0 });
    const answered = open('user');
    store.recordAgentComments(answered, 1);
    const { askId } = store.addAsk(answered, [
      { commentId: 'q', filePath: '/tmp/a.md', anchor: 'x', text: 'q?' },
    ]);
    store.resolveReplies(answered, askId, [{ commentId: 'q', text: 'yes' }]);
    const before = [turn(asked), turn(own), turn(answered)];
    expect(before[2].agentWaiting).toBe(false);

    const state = JSON.parse(JSON.stringify(store.exportState())) as PersistedStoreState;
    const after = new ReviewSessionStore();
    after.restoreState(state, { now: new Date(), savedAt: Date.now() });
    store.dispose();
    store = after;
    expect([turn(asked), turn(own), turn(answered)]).toEqual(before);
  });
});

describe('agent rounds (#244)', () => {
  let store: ReviewSessionStore;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-25T12:00:00Z'));
    store = new ReviewSessionStore();
  });

  afterEach(() => {
    store.dispose();
    vi.useRealTimers();
  });

  const rounds = (id: string) => store.getSession(id)?.agentRounds;

  it('a user review counts a round when the agent comes back after a batch', () => {
    const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
    expect(rounds(session.id)).toBe(0);
    // The agent's first poll starts the review: nothing has been handed to it.
    store.beginWaitPark(session.id);
    store.waitForSession(session.id);
    expect(rounds(session.id)).toBe(0);
    expect(store.sendBatch(session.id, 'batch1', ['c1'])).toBe(true);
    store.endWaitPark(session.id);
    expect(rounds(session.id)).toBe(0);
    // Back for the next batch: one round done.
    store.waitForSession(session.id);
    expect(rounds(session.id)).toBe(1);
    // A re-poll with nothing handed out in between is not another round.
    store.waitForSession(session.id);
    expect(rounds(session.id)).toBe(1);
  });

  it('does not count a round when the sweep clears waitingForAgent', () => {
    const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
    store.startSweep(1_000);
    store.beginWaitPark(session.id);
    store.waitForSession(session.id);
    store.sendBatch(session.id, 'batch1', ['c1']);
    store.endWaitPark(session.id);
    store.heartbeat(session.id);
    vi.advanceTimersByTime(65_000);
    store.heartbeat(session.id);
    expect(store.getSession(session.id)?.waitingForAgent).toBe(false);
    expect(rounds(session.id)).toBe(0);
    // The agent's real return still counts once.
    store.waitForSession(session.id);
    expect(rounds(session.id)).toBe(1);
  });

  it('a batch queued while the agent worked goes straight out without a round', async () => {
    const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
    store.beginWaitPark(session.id);
    store.waitForSession(session.id);
    store.sendBatch(session.id, 'batch1', ['c1']);
    store.endWaitPark(session.id);
    store.queueBatch(session.id, ['c2'], new Map([['/tmp/a.md', 2]]));
    const result = await store.waitForSession(session.id);
    expect(result.status).toBe('batch');
    expect(rounds(session.id)).toBe(0);
    // Back from the queued batch: now a round is done.
    store.waitForSession(session.id);
    expect(rounds(session.id)).toBe(1);
  });

  it('an agent review counts a round when the agent waits after posting', () => {
    const session = store.createSession({
      filePaths: ['/tmp/a.md'],
      enableResolve: false,
      origin: 'agent',
    });
    // Waiting before posting anything is not a finished review.
    void store.waitForSessionDone(session.id);
    expect(rounds(session.id)).toBe(0);
    store.recordAgentComments(session.id, 3);
    vi.advanceTimersByTime(1_000);
    void store.waitForSessionDone(session.id);
    expect(rounds(session.id)).toBe(1);
    // mdr_wait re-polls every 90s: no new posts, no new round.
    vi.advanceTimersByTime(90_000);
    void store.waitForSessionDone(session.id);
    expect(rounds(session.id)).toBe(1);
    // More comments, even in the same millisecond, then waiting again: a
    // second round.
    store.recordAgentComments(session.id, 1);
    void store.waitForSessionDone(session.id);
    expect(rounds(session.id)).toBe(2);
  });

  it('a rolled-back post does not finish a round', () => {
    const session = store.createSession({
      filePaths: ['/tmp/a.md'],
      enableResolve: false,
      origin: 'agent',
    });
    store.recordAgentComments(session.id, 2);
    store.unrecordAgentComments(session.id, 2);
    void store.waitForSessionDone(session.id);
    expect(rounds(session.id)).toBe(0);
  });

  it('rounds and a pending return survive a restore', () => {
    const user = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
    store.beginWaitPark(user.id);
    store.waitForSession(user.id);
    store.sendBatch(user.id, 'batch1', ['c1']);
    store.endWaitPark(user.id);
    store.waitForSession(user.id);
    store.beginWaitPark(user.id);
    store.sendBatch(user.id, 'batch2', ['c2']);
    store.endWaitPark(user.id);
    const agent = store.createSession({
      filePaths: ['/tmp/b.md'],
      enableResolve: false,
      origin: 'agent',
    });
    store.recordAgentComments(agent.id, 1);
    void store.waitForSessionDone(agent.id);

    const savedAt = Date.now();
    const state = JSON.parse(JSON.stringify(store.exportState())) as PersistedStoreState;
    const after = new ReviewSessionStore();
    after.restoreState(state, { now: new Date(), savedAt });
    expect(after.getSession(user.id)?.agentRounds).toBe(1);
    expect(after.getSession(agent.id)?.agentRounds).toBe(1);
    // The agent was working on batch2 across the restart; its return counts.
    after.waitForSession(user.id);
    expect(after.getSession(user.id)?.agentRounds).toBe(2);
    // The agent review's round was already counted before the restart.
    void after.waitForSessionDone(agent.id);
    expect(after.getSession(agent.id)?.agentRounds).toBe(1);
    after.dispose();
  });

  it('a save written before rounds existed restores with none', () => {
    const session = store.createSession({ filePaths: ['/tmp/a.md'], enableResolve: false });
    const savedAt = Date.now();
    const state = JSON.parse(JSON.stringify(store.exportState())) as PersistedStoreState;
    for (const persisted of state.sessions) {
      delete persisted.agentRounds;
      delete persisted.awaitingAgentReturn;
      delete persisted.agentPostSeq;
      delete persisted.agentPostSeqAtRound;
    }
    const after = new ReviewSessionStore();
    after.restoreState(state, { now: new Date(), savedAt });
    expect(after.getSession(session.id)?.agentRounds).toBe(0);
    after.waitForSession(session.id);
    expect(after.getSession(session.id)?.agentRounds).toBe(0);
    after.dispose();
  });
});

describe('restoring against the current trusted folders (#255)', () => {
  // Trusted folders can shrink across a restart (a server started from
  // another folder, or a restricted desktop-app server). A restored session
  // must not keep a file the server no longer trusts.
  const TRUSTED = '/trusted/a.md';
  const UNTRUSTED = '/elsewhere/b.md';
  const isPathAllowed = (p: string) => p.startsWith('/trusted/');

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-26T12:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function saved(build: (store: ReviewSessionStore) => void): PersistedStoreState {
    const before = new ReviewSessionStore();
    build(before);
    const state = JSON.parse(JSON.stringify(before.exportState())) as PersistedStoreState;
    before.dispose();
    return state;
  }

  it('drops untrusted files from a session that still has a trusted one', () => {
    let id = '';
    const state = saved((store) => {
      id = store.createSession({ filePaths: [TRUSTED, UNTRUSTED], enableResolve: false }).id;
      store.addFiles(id, ['/elsewhere/c.md']);
      store.queueBatch(
        id,
        ['c1'],
        new Map([
          [TRUSTED, 1],
          [UNTRUSTED, 2],
        ]),
      );
    });

    const after = new ReviewSessionStore();
    after.restoreState(state, { now: new Date(), savedAt: Date.now(), isPathAllowed });
    const session = after.getSession(id);
    expect(session?.status).toBe('open');
    expect(session?.filePaths).toEqual([TRUSTED]);
    expect(session?.fileAddedAt ?? {}).toEqual({});
    expect(after.getQueuedBatch(id)?.commentCountsByPath).toEqual(new Map([[TRUSTED, 1]]));
    after.dispose();
  });

  it('a session that grew is not joined for a smaller request after a file is dropped', () => {
    let id = '';
    const state = saved((store) => {
      id = store.createSession({ filePaths: [UNTRUSTED, TRUSTED], enableResolve: false }).id;
      store.addFiles(id, ['/trusted/c.md']);
    });

    const after = new ReviewSessionStore();
    after.restoreState(state, { now: new Date(), savedAt: Date.now(), isPathAllowed });
    expect(after.getSession(id)?.filePaths).toEqual([TRUSTED, '/trusted/c.md']);
    // It started on two files and grew to three; asking for one of them
    // alone must open a new session, as it would have before the restart.
    expect(after.findOpenSession([TRUSTED], 'user')).toBeUndefined();
    expect(after.findOpenSession([TRUSTED, '/trusted/c.md'], 'user')?.id).toBe(id);
    after.dispose();
  });

  it('does not deliver a queued batch whose counted files were all dropped', () => {
    let only = '';
    let mixed = '';
    const state = saved((store) => {
      only = store.createSession({ filePaths: [TRUSTED, UNTRUSTED], enableResolve: false }).id;
      store.queueBatch(only, ['c1'], new Map([[UNTRUSTED, 1]]));
      mixed = store.createSession({
        filePaths: [TRUSTED, UNTRUSTED],
        enableResolve: false,
        clientId: 'other',
      }).id;
      store.queueBatch(
        mixed,
        ['c2', 'c3'],
        new Map([
          [TRUSTED, 1],
          [UNTRUSTED, 1],
        ]),
      );
    });

    const after = new ReviewSessionStore();
    after.restoreState(state, { now: new Date(), savedAt: Date.now(), isPathAllowed });
    expect(after.getQueuedBatch(only)).toBeNull();
    // Never delivered, so not listed as sent either.
    expect(after.getSession(only)).toMatchObject({ hasQueuedBatch: false, sentCommentIds: [] });
    expect(after.getSession(mixed)?.sentCommentIds).toEqual(['c2', 'c3']);
    // The ids name no file, so a batch with a trusted file left keeps them all.
    expect(after.getQueuedBatch(mixed)).toEqual({
      commentIds: ['c2', 'c3'],
      commentCountsByPath: new Map([[TRUSTED, 1]]),
    });
    after.dispose();
  });

  it('does not restore an open session left with no trusted file', () => {
    let id = '';
    const state = saved((store) => {
      id = store.createSession({ filePaths: [UNTRUSTED], enableResolve: false }).id;
    });

    const after = new ReviewSessionStore();
    after.restoreState(state, { now: new Date(), savedAt: Date.now(), isPathAllowed });
    expect(after.getSession(id)).toBeUndefined();
    expect(after.listOpenSessions()).toEqual([]);
    after.dispose();
  });

  it('keeps an ended session for its late poll, without the untrusted paths', async () => {
    let id = '';
    const state = saved((store) => {
      id = store.createSession({ filePaths: [UNTRUSTED], enableResolve: false }).id;
      store.finish(id, 'final words');
    });

    const after = new ReviewSessionStore();
    after.restoreState(state, { now: new Date(), savedAt: Date.now(), isPathAllowed });
    expect(after.getSession(id)?.filePaths).toEqual([]);
    expect(await after.waitForSession(id)).toEqual({ status: 'done', prompt: 'final words' });
    after.dispose();
  });

  it('settles an ask with a question in an untrusted file, so the agent gets an answer', () => {
    let id = '';
    let askId = '';
    const state = saved((store) => {
      id = store.createSession({
        filePaths: [TRUSTED, UNTRUSTED],
        enableResolve: false,
        origin: 'agent',
      }).id;
      store.recordAgentComments(id, 2);
      askId = store.addAsk(id, [
        { commentId: 'q1', filePath: TRUSTED, anchor: 'a', text: 'one?' },
        { commentId: 'q2', filePath: UNTRUSTED, anchor: 'b', text: 'two?' },
      ]).askId;
    });

    const after = new ReviewSessionStore();
    const { untrustedAsks } = after.restoreState(state, {
      now: new Date(),
      savedAt: Date.now(),
      isPathAllowed,
    });
    // Returned so the server can clear the flag on q1, in the trusted file.
    expect(untrustedAsks.map((a) => a.askId)).toEqual([askId]);
    expect(untrustedAsks[0].questions.map((q) => q.commentId)).toEqual(['q1', 'q2']);
    expect(after.getPendingAsks(id)).toEqual([]);
    expect(after.getSettledAsk(id, askId)).toEqual({
      status: 'no_reply',
      reason: 'file_untrusted',
    });
    // The session itself lives on with its trusted file, and can ask again.
    expect(after.getSession(id)?.filePaths).toEqual([TRUSTED]);
    expect(() =>
      after.addAsk(id, [{ commentId: 'q3', filePath: TRUSTED, anchor: 'a', text: 'three?' }]),
    ).not.toThrow();
    after.dispose();
  });

  it('remembers the questions it closed, across another restart (#273)', () => {
    let id = '';
    const state = saved((store) => {
      id = store.createSession({
        filePaths: [TRUSTED, UNTRUSTED],
        enableResolve: false,
        origin: 'agent',
      }).id;
      store.recordAgentComments(id, 2);
      store.addAsk(id, [
        { commentId: 'q1', filePath: TRUSTED, anchor: 'a', text: 'one?' },
        { commentId: 'q2', filePath: UNTRUSTED, anchor: 'b', text: 'two?' },
      ]);
    });

    const after = new ReviewSessionStore();
    after.restoreState(state, { now: new Date(), savedAt: Date.now(), isPathAllowed });
    expect(after.isQuestionClosed(id, 'q1')).toBe(true);
    expect(after.isQuestionClosed(id, 'q2')).toBe(true);
    expect(after.isQuestionClosed(id, 'q3')).toBe(false);
    expect(after.isQuestionClosed('rev_other', 'q1')).toBe(false);

    // A later restart that trusts everything again still knows.
    const again = JSON.parse(JSON.stringify(after.exportState())) as PersistedStoreState;
    after.dispose();
    const third = new ReviewSessionStore();
    third.restoreState(again, { now: new Date(), savedAt: Date.now() });
    expect(third.isQuestionClosed(id, 'q2')).toBe(true);
    third.dispose();
  });

  it('settles the ask even when its session is dropped with it', () => {
    let id = '';
    let askId = '';
    const state = saved((store) => {
      id = store.createSession({
        filePaths: [UNTRUSTED],
        enableResolve: false,
        origin: 'agent',
      }).id;
      store.recordAgentComments(id, 1);
      askId = store.addAsk(id, [
        { commentId: 'q1', filePath: UNTRUSTED, anchor: 'b', text: 'two?' },
      ]).askId;
    });

    const after = new ReviewSessionStore();
    after.restoreState(state, { now: new Date(), savedAt: Date.now(), isPathAllowed });
    expect(after.getSession(id)).toBeUndefined();
    expect(after.getSettledAsk(id, askId)).toEqual({
      status: 'no_reply',
      reason: 'file_untrusted',
    });
    after.dispose();
  });

  it('keeps an ask whose questions are all in trusted files', () => {
    let id = '';
    let askId = '';
    const state = saved((store) => {
      id = store.createSession({
        filePaths: [TRUSTED, UNTRUSTED],
        enableResolve: false,
        origin: 'agent',
      }).id;
      store.recordAgentComments(id, 1);
      askId = store.addAsk(id, [
        { commentId: 'q1', filePath: TRUSTED, anchor: 'a', text: 'one?' },
      ]).askId;
    });

    const after = new ReviewSessionStore();
    after.restoreState(state, { now: new Date(), savedAt: Date.now(), isPathAllowed });
    expect(after.getPendingAsks(id).map((a) => a.askId)).toEqual([askId]);
    after.dispose();
  });
});

describe("the reader's own edits", () => {
  let store: ReviewSessionStore;

  beforeEach(() => {
    store = new ReviewSessionStore();
  });
  afterEach(() => store.dispose());

  const open = (origin: 'user' | 'agent' = 'user', filePaths = ['/tmp/a.md', '/tmp/b.md']) =>
    store.createSession({ filePaths, enableResolve: false, origin }).id;

  it('a finish names the edited files, with and without comments', async () => {
    const quiet = open();
    const commented = open();
    store.recordReaderEdit('/tmp/b.md', 'Q2\n', 'Q3\n');
    const results = [store.waitForSession(quiet), store.waitForSession(commented)];
    store.finish(quiet);
    store.finish(commented, 'PROMPT', ['c1']);
    expect(await Promise.all(results)).toEqual([
      { status: 'done', editedFiles: ['/tmp/b.md'] },
      { status: 'done', prompt: 'PROMPT', editedFiles: ['/tmp/b.md'] },
    ]);
  });

  it('says nothing when only comments changed, or the file is not in the review', async () => {
    const id = open();
    const marker = '<!-- @comment{"id":"c1","anchor":"Q2","text":"t","author":"a"} -->';
    store.recordReaderEdit('/tmp/a.md', 'Q2\n', `${marker}Q2\n`);
    store.recordReaderEdit('/tmp/other.md', 'Q2\n', 'Q3\n');
    const result = store.waitForSession(id);
    store.finish(id);
    expect(await result).toEqual({ status: 'done' });
  });

  it('a batch tells the agent once; the next names only later edits', async () => {
    const id = open();
    store.recordReaderEdit('/tmp/a.md', 'one\n', 'two\n');
    store.beginWaitPark(id);
    const first = store.waitForSession(id);
    expect(store.sendBatch(id, 'P1', ['c1'])).toBe(true);
    expect(await first).toMatchObject({ status: 'batch', editedFiles: ['/tmp/a.md'] });

    const second = store.waitForSession(id);
    store.recordReaderEdit('/tmp/b.md', 'one\n', 'two\n');
    expect(store.sendBatch(id, 'P2', ['c2'])).toBe(true);
    expect(await second).toMatchObject({ status: 'batch', editedFiles: ['/tmp/b.md'] });
  });

  it('a queued batch names what was edited up to its delivery', async () => {
    const id = open();
    store.queueBatch(id, ['c1'], new Map([['/tmp/a.md', 1]]));
    store.recordReaderEdit('/tmp/a.md', 'one\n', 'two\n');
    expect(await store.waitForSession(id)).toMatchObject({
      status: 'batch',
      editedFiles: ['/tmp/a.md'],
    });
    expect(store.getEditedFiles(id)).toEqual([]);
  });

  it('an answered question tells the agent; undoing the edit after that is news', async () => {
    const id = open('agent');
    store.recordAgentComments(id, 1);
    const ask = () =>
      store.addAsk(id, [{ commentId: 'q1', filePath: '/tmp/a.md', anchor: 'x', text: 'q?' }]);
    const first = ask();
    store.recordReaderEdit('/tmp/a.md', 'Q2\n', 'Q3\n');
    store.resolveReplies(id, first.askId, [{ commentId: 'q1', text: 'yes' }]);
    expect(await first.waiter).toMatchObject({ status: 'reply', editedFiles: ['/tmp/a.md'] });
    // A re-poll of the same answer says the same.
    expect(store.getSettledAsk(id, first.askId)).toMatchObject({ editedFiles: ['/tmp/a.md'] });

    const second = ask();
    store.resolveReplies(id, second.askId, [{ commentId: 'q1', text: 'yes' }]);
    expect(await second.waiter).not.toHaveProperty('editedFiles');

    store.recordReaderEdit('/tmp/a.md', 'Q3\n', 'Q2\n');
    store.setSessionDone(id);
    expect(store.getEditedFiles(id)).toEqual(['/tmp/a.md']);
  });

  it("an unanswered question names them and leaves them for the review's end", async () => {
    const id = open('agent');
    store.recordAgentComments(id, 1);
    const { waiter } = store.addAsk(id, [
      { commentId: 'q1', filePath: '/tmp/a.md', anchor: 'x', text: 'q?' },
    ]);
    store.recordReaderEdit('/tmp/a.md', 'Q2\n', 'Q3\n');
    store.setSessionDone(id);
    expect(await waiter).toEqual({
      status: 'no_reply',
      reason: 'done_without_reply',
      editedFiles: ['/tmp/a.md'],
    });
    expect(store.getEditedFiles(id)).toEqual(['/tmp/a.md']);
  });

  it('a cancelled review still names them', async () => {
    const id = open();
    store.recordReaderEdit('/tmp/a.md', 'one\n', 'two\n');
    const result = store.waitForSession(id);
    store.abort(id, 'user_cancelled');
    expect(await result).toEqual({
      status: 'aborted',
      reason: 'user_cancelled',
      editedFiles: ['/tmp/a.md'],
    });
  });

  it('a review that ends because the page went away names them', async () => {
    vi.useFakeTimers();
    try {
      store.startSweep(10_000);
      const id = open();
      const result = store.waitForSession(id);
      store.recordReaderEdit('/tmp/a.md', 'one\n', 'two\n');
      vi.advanceTimersByTime(31 * 60_000);
      expect(await result).toEqual({
        status: 'aborted',
        reason: 'browser_disconnected',
        editedFiles: ['/tmp/a.md'],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('names the file saved, not one whose name differs only in case', () => {
    const both = open('user', ['/tmp/Plan.md', '/tmp/plan.md']);
    const upper = open('user', ['/tmp/Plan.md']);
    store.recordReaderEdit('/tmp/Plan.md', 'one\n', 'two\n');
    // Two files here: this one's way back to 'one' undoes nothing in the other.
    store.recordReaderEdit('/tmp/plan.md', 'two\n', 'one\n');
    expect(store.getEditedFiles(both)).toEqual(['/tmp/Plan.md', '/tmp/plan.md']);
    expect(store.getEditedFiles(upper)).toEqual(['/tmp/Plan.md']);
  });

  it('still names a file saved under another spelling of its name', (ctx) => {
    const dir = mkdtempSync(join(tmpdir(), 'reader-edits-'));
    try {
      const stored = join(dir, 'Plan.md');
      writeFileSync(stored, 'two\n');
      // Only a volume that ignores case has two spellings of one file.
      if (!existsSync(join(dir, 'plan.md')) || process.platform === 'linux') ctx.skip();
      const id = open('user', [stored]);
      store.recordReaderEdit(join(dir, 'plan.md'), 'one\n', 'two\n');
      expect(store.getEditedFiles(id)).toEqual([stored]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('says which edits its agent was told of', () => {
    const FILE = '/tmp/a.md';
    const told = (id: string) => store.getSession(id)?.toldEdits;
    const upTo = (text: string) => ({
      [FILE]: { text: textKeyOf(text), at: expect.any(Number) },
    });

    it('by a batch, up to the text it went out with', () => {
      const id = open();
      store.recordReaderEdit(FILE, 'one\n', 'two\n');
      expect(told(id)).toBeUndefined();
      store.beginWaitPark(id);
      void store.waitForSession(id);
      store.sendBatch(id, 'P1', ['c1']);
      expect(told(id)).toEqual(upTo('two\n'));
      // Later edits are not in it until the next one goes out.
      store.recordReaderEdit(FILE, 'two\n', 'three\n');
      expect(told(id)).toEqual(upTo('two\n'));
      store.queueBatch(id, ['c2'], new Map());
      expect(told(id)).toEqual(upTo('two\n'));
      void store.waitForSession(id);
      expect(told(id)).toEqual(upTo('three\n'));
    });

    it('anew when the reader puts the same text back', () => {
      vi.useFakeTimers();
      try {
        const id = open();
        const send = () => {
          store.recordReaderEdit(FILE, 'theirs\n', 'two\n');
          store.beginWaitPark(id);
          void store.waitForSession(id);
          store.sendBatch(id, 'P', ['c1']);
          return told(id)![FILE];
        };
        const [first, second] = [send(), send()];
        expect(second.text).toBe(first.text);
        // Later even within one millisecond, and when the clock is set back.
        expect(second.at).toBeGreaterThan(first.at);
        vi.setSystemTime(Date.now() - 60_000);
        expect(send().at).toBeGreaterThan(second.at);
      } finally {
        vi.useRealTimers();
      }
    });

    it('by an answer, but not by a question the agent stopped waiting on', () => {
      const id = open('agent');
      store.recordAgentComments(id, 1);
      const ask = (): string =>
        store.addAsk(id, [{ commentId: 'q1', filePath: FILE, anchor: 'x', text: 'q?' }]).askId;
      store.recordReaderEdit(FILE, 'one\n', 'two\n');
      store.releaseAsk(id, ask());
      expect(told(id)).toBeUndefined();
      store.resolveReplies(id, ask(), [{ commentId: 'q1', text: 'yes' }]);
      expect(told(id)).toEqual(upTo('two\n'));
    });

    it.each([
      ['finish', 'user', (id: string): unknown => store.finish(id)],
      ['cancel', 'user', (id: string): unknown => store.abort(id, 'user_cancelled')],
      ['End review', 'agent', (id: string): unknown => store.setSessionDone(id)],
    ] as const)('by the end of a review its agent waits on: %s', (_name, origin, end) => {
      const id = open(origin);
      if (origin === 'agent') void store.waitForSessionDone(id);
      store.recordReaderEdit(FILE, 'one\n', 'two\n');
      end(id);
      expect(told(id)).toEqual(upTo('two\n'));
    });

    it('not by the end of a review nobody waited on', () => {
      const id = open('agent');
      store.recordReaderEdit(FILE, 'one\n', 'two\n');
      store.setSessionDone(id);
      expect(told(id)).toBeUndefined();
      // Still there for a wait that comes after all.
      expect(store.getEditedFiles(id)).toEqual([FILE]);
    });
  });

  it("an agent's review keeps them after End review, for a poll that comes late", () => {
    const id = open('agent');
    store.recordReaderEdit('/tmp/a.md', 'one\n', 'two\n');
    store.setSessionDone(id);
    expect(store.getEditedFiles(id)).toEqual(['/tmp/a.md']);
    // Ended: what the reader does next is not part of this review.
    store.recordReaderEdit('/tmp/b.md', 'one\n', 'two\n');
    expect(store.getEditedFiles(id)).toEqual(['/tmp/a.md']);
  });

  it('survives a restart, except in a file no longer trusted', () => {
    const id = open();
    store.recordReaderEdit('/tmp/a.md', 'one\n', 'two\n');
    store.recordReaderEdit('/tmp/b.md', 'one\n', 'two\n');
    const state = JSON.parse(JSON.stringify(store.exportState())) as PersistedStoreState;
    const restored = new ReviewSessionStore();
    const now = new Date();
    restored.restoreState(state, {
      now,
      savedAt: now.getTime(),
      isPathAllowed: (p) => p !== '/tmp/b.md',
    });
    expect(restored.getEditedFiles(id)).toEqual(['/tmp/a.md']);
    // The restored record still knows where the reader started.
    restored.recordReaderEdit('/tmp/a.md', 'two\n', 'one\n');
    expect(restored.getEditedFiles(id)).toEqual([]);
    restored.dispose();
  });
});
