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
      ? [{ id: 'r', text: '', author: 'U', timestamp: 't', verdict: { option: 0 } }]
      : [],
  };
}

describe('useFocusDeck', () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
  });
  afterEach(() => vi.unstubAllGlobals());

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

  it('send posts to the session and reports the counts or the error', async () => {
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ asks: [{ askId: 'ask_1', kind: 'focus', commentIds: ['d1'] }] }),
      })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true, decided: 1, skipped: 0 }) })
      .mockResolvedValueOnce({
        ok: false,
        status: 404,
        json: async () => ({ error: 'No pending deck' }),
      });
    const { result } = renderHook(() =>
      useFocusDeck({ session, comments: [decision('d1', 1, true)], agentName: 'Claude' }),
    );
    await waitFor(() => expect(result.current.deck?.askId).toBe('ask_1'));
    let r1: unknown, r2: unknown;
    await act(async () => {
      r1 = await result.current.send();
      r2 = await result.current.send();
    });
    expect(r1).toEqual({ ok: true, decided: 1, skipped: 0 });
    expect(r2).toEqual({ ok: false, error: 'No pending deck' });
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/review-sessions/s1/decisions/send',
      expect.objectContaining({ method: 'POST' }),
    );
  });
});
