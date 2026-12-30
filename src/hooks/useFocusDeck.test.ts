// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';
import {
  deckExpected,
  pendingDeckForFile,
  postDeck,
  STILL_SAVING,
  useFocusDeck,
  usePendingDecks,
  type ExpectedAnswer,
} from './useFocusDeck';
import type { MdComment } from '../types';

function decision(id: string, offset: number, answered = false, sessionId = 's1'): MdComment {
  return {
    id,
    anchor: 'a',
    text: 'q ' + id,
    author: 'Claude',
    timestamp: 't',
    agentInitiated: true,
    expectsReply: true,
    sessionId,
    cleanOffset: offset,
    decision: { why: 'w', stakes: 'blocks', options: [{ label: 'x' }, { label: 'y' }] },
    replies: answered
      ? [{ id: 'r', text: '', author: 'U', timestamp: 't', verdict: { option: 0, label: 'x' } }]
      : [],
  };
}

function asksResponse(asks: Array<{ askId: string; commentIds: string[]; filePath?: string }>) {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      asks: asks.map((a) => ({ kind: 'focus', filePath: '/a.md', ...a })),
    }),
  };
}

function sendResponse(status: number, body: unknown) {
  return { ok: status === 200, status, json: async () => body };
}

async function settle() {
  for (let i = 0; i < 8; i++) await Promise.resolve();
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

  it("takes membership and order from the server's ask, and exposes its id and file", async () => {
    fetchMock.mockResolvedValue(
      asksResponse([{ askId: 'ask_1', commentIds: ['d2', 'gone', 'd1'], filePath: '/spec.md' }]),
    );
    // d3 is a pending decision marker of the same session the ask does not list.
    const comments = [decision('d1', 10, true), decision('d2', 20), decision('d3', 5)];
    const { result } = renderHook(() =>
      useFocusDeck({ sessionId: 's1', comments, agentName: 'Claude' }),
    );
    await waitFor(() => expect(result.current.deck?.askId).toBe('ask_1'));
    const deck = result.current.deck!;
    expect(deck.sessionId).toBe('s1');
    expect(deck.filePath).toBe('/spec.md');
    expect(deck.ids).toEqual(['d2', 'gone', 'd1']);
    expect(deck.decisions.map((c) => c.id)).toEqual(['d2', 'd1']);
    expect(deck.removedIds).toEqual(['gone']);
    expect(deck.answeredCount).toBe(1);
    expect(fetchMock).toHaveBeenCalledWith('/api/review-sessions/s1/asks', expect.anything());
  });

  it('shows a deck whose markers were all removed', async () => {
    fetchMock.mockResolvedValue(asksResponse([{ askId: 'ask_1', commentIds: ['d1', 'd2'] }]));
    const { result } = renderHook(() =>
      useFocusDeck({ sessionId: 's1', comments: [], agentName: 'Claude' }),
    );
    await waitFor(() => expect(result.current.deck?.askId).toBe('ask_1'));
    expect(result.current.deck?.decisions).toEqual([]);
    expect(result.current.deck?.removedIds).toEqual(['d1', 'd2']);
  });

  it('is null without a session, and null but loaded when the server lists no deck', async () => {
    const { result: a } = renderHook(() =>
      useFocusDeck({ sessionId: null, comments: [decision('d1', 1)], agentName: 'A' }),
    );
    expect(a.current.deck).toBeNull();
    expect(a.current.loaded).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    fetchMock.mockResolvedValue(asksResponse([]));
    const { result: b } = renderHook(() =>
      useFocusDeck({ sessionId: 's1', comments: [decision('d1', 1)], agentName: 'A' }),
    );
    expect(b.current.loaded).toBe(false);
    await waitFor(() => expect(b.current.loaded).toBe(true));
    expect(b.current.deck).toBeNull();
  });

  it('keeps the same deck reference across an unchanged 5s poll', async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValue(asksResponse([{ askId: 'ask_1', commentIds: ['d1'] }]));
    const comments = [decision('d1', 1)];
    const { result, unmount } = renderHook(() =>
      useFocusDeck({ sessionId: 's1', comments, agentName: 'Claude' }),
    );
    await act(settle);
    expect(result.current.deck?.askId).toBe('ask_1');
    const firstDeck = result.current.deck;
    const callsAfterMount = fetchMock.mock.calls.length;

    await act(async () => {
      vi.advanceTimersByTime(5_000);
      await settle();
    });
    expect(fetchMock.mock.calls.length).toBe(callsAfterMount + 1);
    expect(result.current.deck).toBe(firstDeck);
    unmount();
  });

  it("drops the previous session's deck at once when the session changes, and ignores its late poll", async () => {
    let releaseS1!: () => void;
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/review-sessions/s1/asks') {
        await new Promise<void>((r) => (releaseS1 = r));
        return asksResponse([{ askId: 'ask_1', commentIds: ['d1'] }]);
      }
      if (url === '/api/review-sessions/s2/asks') {
        return asksResponse([{ askId: 'ask_2', commentIds: ['e1'] }]);
      }
      throw new Error(`unexpected url: ${url}`);
    });
    const comments = [decision('d1', 1), decision('e1', 2, false, 's2')];
    const { result, rerender, unmount } = renderHook(
      (props: { sessionId: string }) =>
        useFocusDeck({ sessionId: props.sessionId, comments, agentName: 'Claude' }),
      { initialProps: { sessionId: 's1' } },
    );
    await act(settle);
    rerender({ sessionId: 's2' });
    expect(result.current.deck).toBeNull();
    await act(settle);
    expect(result.current.deck?.askId).toBe('ask_2');
    // s1's poll answers late: it must not replace the deck that is shown.
    await act(async () => {
      releaseS1();
      await settle();
    });
    expect(result.current.deck?.askId).toBe('ask_2');
    expect(result.current.deck?.decisions.map((c) => c.id)).toEqual(['e1']);
    unmount();
  });

  it('re-asks the server at once when a marker of the deck stops asking', async () => {
    fetchMock.mockResolvedValue(asksResponse([{ askId: 'ask_1', commentIds: ['d1'] }]));
    const { result, rerender } = renderHook(
      (props: { comments: MdComment[] }) =>
        useFocusDeck({ sessionId: 's1', comments: props.comments, agentName: 'Claude' }),
      { initialProps: { comments: [decision('d1', 1)] } },
    );
    await waitFor(() => expect(result.current.deck?.askId).toBe('ask_1'));
    fetchMock.mockResolvedValue(asksResponse([]));
    rerender({ comments: [{ ...decision('d1', 1), expectsReply: undefined }] });
    await waitFor(() => expect(result.current.deck).toBeNull());
    expect(result.current.loaded).toBe(true);
  });

  it('forgets its answer when the session is cleared, so a re-entry waits for a fresh one', async () => {
    fetchMock.mockResolvedValue(asksResponse([]));
    const { result, rerender } = renderHook(
      (props: { sessionId: string | null }) =>
        useFocusDeck({ sessionId: props.sessionId, comments: [], agentName: 'Claude' }),
      { initialProps: { sessionId: 's1' as string | null } },
    );
    await waitFor(() => expect(result.current.loaded).toBe(true));
    rerender({ sessionId: null });
    // The agent posts a new deck; the reader opens the same session again.
    fetchMock.mockResolvedValue(asksResponse([{ askId: 'ask_2', commentIds: ['d1'] }]));
    rerender({ sessionId: 's1' });
    // Not "loaded with no deck" from the old answer: that would close the deck.
    expect(result.current.loaded).toBe(false);
    await waitFor(() => expect(result.current.deck?.askId).toBe('ask_2'));
  });

  it('refresh re-asks the server at once', async () => {
    fetchMock.mockResolvedValue(asksResponse([{ askId: 'ask_1', commentIds: ['d1'] }]));
    const { result } = renderHook(() =>
      useFocusDeck({ sessionId: 's1', comments: [decision('d1', 1)], agentName: 'Claude' }),
    );
    await waitFor(() => expect(result.current.deck?.askId).toBe('ask_1'));
    fetchMock.mockResolvedValue(asksResponse([]));
    act(() => result.current.refresh());
    await waitFor(() => expect(result.current.deck).toBeNull());
  });

  it("send posts the deck's askId and the given map", async () => {
    fetchMock
      .mockResolvedValueOnce(asksResponse([{ askId: 'ask_1', commentIds: ['d1'] }]))
      .mockResolvedValueOnce(sendResponse(200, { ok: true, decided: 1, skipped: 0 }));
    const { result } = renderHook(() =>
      useFocusDeck({ sessionId: 's1', comments: [decision('d1', 1, true)], agentName: 'Claude' }),
    );
    await waitFor(() => expect(result.current.deck?.askId).toBe('ask_1'));
    const expected: ExpectedAnswer[] = [
      { commentId: 'd1', verdict: { option: 0, label: 'x' }, note: '' },
    ];
    const flush = vi.fn().mockResolvedValue({ ok: true });
    let r: unknown;
    await act(async () => {
      r = await result.current.send(expected, ['again~1~c1'], flush);
    });
    expect(r).toEqual({ ok: true, decided: 1, skipped: 0 });
    expect(flush).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[1] as [string, { method: string; body: string }];
    expect(url).toBe('/api/review-sessions/s1/decisions/send');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ askId: 'ask_1', expected, again: ['again~1~c1'] });
  });
});

describe('postDeck', () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
  });
  afterEach(() => vi.unstubAllGlobals());

  const expected: ExpectedAnswer[] = [{ commentId: 'd1', verdict: { discuss: true }, note: 'n' }];
  const target = { sessionId: 's1', askId: 'ask_1', expected };
  const bodies = () =>
    fetchMock.mock.calls.map(([, init]) => JSON.parse((init as { body: string }).body));

  it('flushes before posting, and does not post when the flush fails', async () => {
    const order: string[] = [];
    const flush = vi.fn(async () => {
      order.push('flush');
      return { ok: true as const };
    });
    fetchMock.mockImplementation(async () => {
      order.push('post');
      return sendResponse(200, { ok: true, decided: 1, skipped: 0 });
    });
    expect(await postDeck({ ...target, flush })).toEqual({ ok: true, decided: 1, skipped: 0 });
    expect(order).toEqual(['flush', 'post']);

    fetchMock.mockClear();
    const failed = await postDeck({
      ...target,
      flush: async () => ({ ok: false, error: 'File was modified externally.' }),
    });
    expect(failed).toEqual({ ok: false, error: 'File was modified externally.' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // The server writes the file (and the watcher reports it) before it
  // answers, so the send is marked as this window's own before each request.
  it('calls onRequest before each request, after the flush', async () => {
    const order: string[] = [];
    const flush = vi.fn(async () => {
      order.push('flush');
      return { ok: true as const };
    });
    fetchMock
      .mockImplementationOnce(async () => {
        order.push('post');
        return sendResponse(409, { error: 'answers still saving', retry: true });
      })
      .mockImplementationOnce(async () => {
        order.push('post');
        return sendResponse(200, { ok: true, decided: 1, skipped: 0 });
      });
    const onRequest = vi.fn(() => order.push('request'));
    await postDeck({ ...target, flush, onRequest });
    expect(order).toEqual(['flush', 'request', 'post', 'flush', 'request', 'post']);
  });

  it('on 409 retry, flushes again and resends the same payload once, flagged', async () => {
    const flush = vi.fn().mockResolvedValue({ ok: true });
    fetchMock
      .mockResolvedValueOnce(sendResponse(409, { error: 'answers still saving', retry: true }))
      .mockResolvedValueOnce(sendResponse(200, { ok: true, decided: 1, skipped: 0 }));
    expect(await postDeck({ ...target, flush })).toEqual({ ok: true, decided: 1, skipped: 0 });
    expect(flush).toHaveBeenCalledTimes(2);
    expect(bodies()).toEqual([
      { askId: 'ask_1', expected },
      { askId: 'ask_1', expected, retry: true },
    ]);
  });

  it('gives up after the one resend with the still-saving error', async () => {
    fetchMock.mockResolvedValue(
      sendResponse(409, { error: 'that deck is already being sent', retry: true }),
    );
    const r = await postDeck({ ...target, flush: async () => ({ ok: true as const }) });
    expect(r).toEqual({ ok: false, error: STILL_SAVING });
    expect(STILL_SAVING).toBe('your answers are still saving. Try again.');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('passes a final error through without resending', async () => {
    fetchMock
      .mockResolvedValueOnce(sendResponse(409, { error: 'answers still saving', retry: true }))
      .mockResolvedValueOnce(
        sendResponse(409, {
          error: 'your answers changed in another window. Reopen the deck and send again.',
        }),
      );
    const r = await postDeck({ ...target, flush: async () => ({ ok: true as const }) });
    expect(r).toEqual({
      ok: false,
      error: 'your answers changed in another window. Reopen the deck and send again.',
    });

    fetchMock.mockReset();
    fetchMock.mockResolvedValue(sendResponse(409, { error: 'that deck is no longer pending' }));
    expect(await postDeck({ ...target, flush: async () => ({ ok: true as const }) })).toEqual({
      ok: false,
      error: 'that deck is no longer pending',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reports a network failure', async () => {
    fetchMock.mockRejectedValue(new Error('Failed to fetch'));
    expect(await postDeck({ ...target, flush: async () => ({ ok: true as const }) })).toEqual({
      ok: false,
      error: 'Failed to fetch',
    });
  });
});

describe('deckExpected', () => {
  it('lists every deck id, with the verdict and note on the card or null', () => {
    const discuss: MdComment = {
      ...decision('d2', 2),
      replies: [{ id: 'r', text: 'why', author: 'U', timestamp: 't', verdict: { discuss: true } }],
    };
    expect(
      deckExpected(
        ['d1', 'd2', 'd3', 'gone'],
        [decision('d1', 1, true), discuss, decision('d3', 3)],
      ),
    ).toEqual([
      { commentId: 'd1', verdict: { option: 0, label: 'x' }, note: '' },
      { commentId: 'd2', verdict: { discuss: true }, note: 'why' },
      { commentId: 'd3', verdict: null, note: '' },
      { commentId: 'gone', verdict: null, note: '' },
    ]);
  });
});

describe('usePendingDecks', () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
  });
  afterEach(() => vi.unstubAllGlobals());

  it('maps each session to its pending deck, with two decks on one file kept apart', async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/review-sessions/sA/asks')
        return asksResponse([{ askId: 'ask_A', commentIds: ['a1'], filePath: '/spec.md' }]);
      if (url === '/api/review-sessions/sB/asks')
        return asksResponse([{ askId: 'ask_B', commentIds: ['b1', 'b2'], filePath: '/spec.md' }]);
      return { ok: true, status: 200, json: async () => ({ asks: [] }) };
    });
    const { result } = renderHook(() => usePendingDecks(['sA', 'sB', 'sC']));
    await waitFor(() => expect(result.current.decks.size).toBe(2));
    expect(result.current.decks.get('sA')).toEqual({
      sessionId: 'sA',
      askId: 'ask_A',
      filePath: '/spec.md',
      ids: ['a1'],
    });
    expect(result.current.decks.get('sB')?.ids).toEqual(['b1', 'b2']);
    expect(result.current.decks.has('sC')).toBe(false);
  });

  it('refresh drops a deck the server no longer lists', async () => {
    fetchMock.mockResolvedValue(asksResponse([{ askId: 'ask_A', commentIds: ['a1'] }]));
    const { result } = renderHook(() => usePendingDecks(['sA']));
    await waitFor(() => expect(result.current.decks.size).toBe(1));
    fetchMock.mockResolvedValue(asksResponse([]));
    act(() => result.current.refresh());
    await waitFor(() => expect(result.current.decks.size).toBe(0));
  });
});

describe('pendingDeckForFile', () => {
  const deck = (sessionId: string, filePath: string) => ({
    sessionId,
    askId: 'a-' + sessionId,
    filePath,
    ids: ['d1'],
  });

  it("prefers the active session's deck on the file", () => {
    const decks = new Map([
      ['old', deck('old', '/f.md')],
      ['new', deck('new', '/f.md')],
    ]);
    expect(pendingDeckForFile(decks, '/f.md', 'new')?.sessionId).toBe('new');
  });

  it("finds an older session's deck when a newer review on the file has none", () => {
    const decks = new Map([['old', deck('old', '/f.md')]]);
    expect(pendingDeckForFile(decks, '/f.md', 'new')?.sessionId).toBe('old');
    expect(pendingDeckForFile(decks, '/f.md', null)?.sessionId).toBe('old');
  });

  it("skips the active session's deck on another file, and finds nothing without a file", () => {
    const decks = new Map([['s', deck('s', '/other.md')]]);
    expect(pendingDeckForFile(decks, '/f.md', 's')).toBeNull();
    expect(pendingDeckForFile(decks, null, 's')).toBeNull();
  });
});
