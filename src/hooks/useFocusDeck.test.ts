// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';
import { useFocusDeck } from './useFocusDeck';
import type { ReviewSession } from './useReviewSession';
import type { MdComment } from '../types';

const session: ReviewSession = {
  id: 's1',
  filePaths: ['/a.md'],
  enableResolve: false,
  status: 'open',
  sentCommentIds: [],
  waitingForAgent: false,
  origin: 'agent',
  createdAt: '2026-09-19T00:00:00Z',
};

function decision(id: string, offset: number, answered = false): MdComment {
  return {
    id,
    anchor: 'a',
    text: 'q ' + id,
    author: 'Claude',
    timestamp: 't',
    agentInitiated: true,
    expectsReply: true,
    sessionId: 's1',
    cleanOffset: offset,
    decision: { why: 'w', stakes: 'blocks', options: [{ label: 'x' }, { label: 'y' }] },
    replies: answered
      ? [{ id: 'r', text: '', author: 'U', timestamp: 't', verdict: { option: 0, label: 'x' } }]
      : [],
  };
}

describe('useFocusDeck', () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('orders the deck by the pending focus ask and counts verdicts', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ asks: [{ askId: 'ask_1', kind: 'focus', commentIds: ['d2', 'd1'] }] }),
    });
    const comments = [decision('d1', 10, true), decision('d2', 20)];
    const { result } = renderHook(() => useFocusDeck({ session, comments, agentName: 'Claude' }));
    await waitFor(() => expect(result.current.deck?.askId).toBe('ask_1'));
    expect(result.current.deck?.decisions.map((c) => c.id)).toEqual(['d2', 'd1']);
    expect(result.current.deck?.answeredCount).toBe(1);
    expect(fetchMock).toHaveBeenCalledWith('/api/review-sessions/s1/asks', expect.anything());
  });

  it('is null without a session or without decision markers', () => {
    const { result: a } = renderHook(() =>
      useFocusDeck({ session: null, comments: [decision('d1', 1)], agentName: 'A' }),
    );
    expect(a.current.deck).toBeNull();
    const { result: b } = renderHook(() => useFocusDeck({ session, comments: [], agentName: 'A' }));
    expect(b.current.deck).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('falls back to document order when the server lists no focus ask', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ asks: [] }) });
    const comments = [decision('d1', 30), decision('d2', 10)];
    const { result } = renderHook(() => useFocusDeck({ session, comments, agentName: 'Claude' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(result.current.deck?.askId).toBeNull();
    expect(result.current.deck?.decisions.map((c) => c.id)).toEqual(['d2', 'd1']);
  });

  it('send posts the askId and the complete answer map, and reports the counts or the error', async () => {
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          asks: [{ askId: 'ask_1', kind: 'focus', commentIds: ['d1', 'd2', 'gone'] }],
        }),
      })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true, decided: 1, skipped: 2 }) })
      .mockResolvedValueOnce({
        ok: false,
        status: 409,
        json: async () => ({ error: 'that deck is no longer pending' }),
      });
    const { result } = renderHook(() =>
      useFocusDeck({
        session,
        comments: [decision('d1', 1, true), decision('d2', 2)],
        agentName: 'Claude',
      }),
    );
    await waitFor(() => expect(result.current.deck?.askId).toBe('ask_1'));
    let r1: unknown, r2: unknown;
    await act(async () => {
      r1 = await result.current.send();
      r2 = await result.current.send();
    });
    expect(r1).toEqual({ ok: true, decided: 1, skipped: 2 });
    expect(r2).toEqual({ ok: false, error: 'that deck is no longer pending' });
    const [url, init] = fetchMock.mock.calls[1] as [string, { method: string; body: string }];
    expect(url).toBe('/api/review-sessions/s1/decisions/send');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({
      askId: 'ask_1',
      expected: [
        { commentId: 'd1', verdict: { option: 0, label: 'x' }, note: '' },
        { commentId: 'd2', verdict: null, note: '' },
        { commentId: 'gone', verdict: null, note: '' },
      ],
    });
  });

  it('retries a 409 retry until the save lands', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ asks: [{ askId: 'ask_1', kind: 'focus', commentIds: ['d1'] }] }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 409,
        json: async () => ({ error: 'answers still saving', retry: true }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ ok: true, decided: 1, skipped: 0 }),
      });
    const { result } = renderHook(() =>
      useFocusDeck({ session, comments: [decision('d1', 1, true)], agentName: 'Claude' }),
    );
    await waitFor(() => expect(result.current.deck?.askId).toBe('ask_1'));
    let r: unknown;
    await act(async () => {
      const p = result.current.send();
      await vi.advanceTimersByTimeAsync(600);
      r = await p;
    });
    expect(r).toEqual({ ok: true, decided: 1, skipped: 0 });
  });

  it('send with a session id override looks up the deck of that session and uses the given markers', async () => {
    fetchMock
      .mockResolvedValueOnce({ ok: true, json: async () => ({ asks: [] }) })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ asks: [{ askId: 'ask_9', kind: 'focus', commentIds: ['e1'] }] }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ ok: true, decided: 1, skipped: 0 }),
      });
    const other = { ...decision('e1', 1), sessionId: 's9' };
    other.replies = [
      { id: 'r', text: 'why', author: 'U', timestamp: 't', verdict: { discuss: true } },
    ];
    const { result } = renderHook(() =>
      useFocusDeck({ session, comments: [decision('d1', 1)], agentName: 'Claude' }),
    );
    await act(async () => {
      await result.current.send('s9', [other]);
    });
    expect(fetchMock).toHaveBeenCalledWith('/api/review-sessions/s9/asks', expect.anything());
    const [url, init] = fetchMock.mock.calls[2] as [string, { body: string }];
    expect(url).toBe('/api/review-sessions/s9/decisions/send');
    expect(JSON.parse(init.body)).toEqual({
      askId: 'ask_9',
      expected: [{ commentId: 'e1', verdict: { discuss: true }, note: 'why' }],
    });
  });

  it('keeps the same deck reference across an unchanged 5s poll', async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ asks: [{ askId: 'ask_1', kind: 'focus', commentIds: ['d1'] }] }),
    });
    const comments = [decision('d1', 1)];
    const { result, unmount } = renderHook(() =>
      useFocusDeck({ session, comments, agentName: 'Claude' }),
    );

    await act(async () => {
      for (let i = 0; i < 5; i++) await Promise.resolve();
    });
    expect(result.current.deck?.askId).toBe('ask_1');
    const firstDeck = result.current.deck;
    const callsAfterMount = fetchMock.mock.calls.length;

    await act(async () => {
      vi.advanceTimersByTime(5_000);
      for (let i = 0; i < 5; i++) await Promise.resolve();
    });

    // The interval ticked exactly once. The mocked response's `asks` array is
    // a fresh object on every call, but the deck reference must be unchanged
    // because the ask's value (askId + order) did not change.
    expect(fetchMock.mock.calls.length).toBe(callsAfterMount + 1);
    expect(result.current.deck).toBe(firstDeck);

    unmount();
  });

  it("drops the previous session's ask when the session changes, without reusing its order", async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/review-sessions/s1/asks') {
        return {
          ok: true,
          json: async () => ({ asks: [{ askId: 'ask_1', kind: 'focus', commentIds: ['d1'] }] }),
        };
      }
      if (url === '/api/review-sessions/s2/asks') {
        return {
          ok: true,
          json: async () => ({ asks: [{ askId: 'ask_2', kind: 'focus', commentIds: ['d2'] }] }),
        };
      }
      throw new Error(`unexpected url: ${url}`);
    });

    const session2: ReviewSession = { ...session, id: 's2' };
    const commentsS1 = [decision('d1', 1)];
    const commentsS2 = [{ ...decision('d2', 1), sessionId: 's2' }];

    const { result, rerender, unmount } = renderHook(
      (props: { session: ReviewSession; comments: MdComment[] }) =>
        useFocusDeck({ ...props, agentName: 'Claude' }),
      { initialProps: { session, comments: commentsS1 } },
    );

    await act(async () => {
      for (let i = 0; i < 5; i++) await Promise.resolve();
    });
    expect(result.current.deck?.askId).toBe('ask_1');

    rerender({ session: session2, comments: commentsS2 });

    // Before s2's asks response lands, the deck must already be scoped to
    // s2 and must not carry over s1's askId or use its order.
    expect(result.current.deck?.sessionId).toBe('s2');
    expect(result.current.deck?.askId).toBeNull();
    expect(result.current.deck?.decisions.map((c) => c.id)).toEqual(['d2']);

    await act(async () => {
      for (let i = 0; i < 5; i++) await Promise.resolve();
    });
    expect(result.current.deck?.askId).toBe('ask_2');

    unmount();
  });

  it('flips the deck to null when the decisions disappear from the file', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ asks: [{ askId: 'ask_1', kind: 'focus', commentIds: ['d1'] }] }),
    });
    const { result, rerender, unmount } = renderHook(
      (props: { comments: MdComment[] }) =>
        useFocusDeck({ session, comments: props.comments, agentName: 'Claude' }),
      { initialProps: { comments: [decision('d1', 1)] } },
    );

    await act(async () => {
      for (let i = 0; i < 5; i++) await Promise.resolve();
    });
    expect(result.current.deck).not.toBeNull();

    rerender({ comments: [] });
    expect(result.current.deck).toBeNull();

    unmount();
  });
});
