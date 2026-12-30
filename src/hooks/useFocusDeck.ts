import { useCallback, useEffect, useMemo, useState } from 'react';
import type { MdComment, Verdict } from '../types';
import { decisionVerdict, isDecision, verdictLabel } from '../types';
import { deckMembership } from '../lib/decisions';

/** A pending deck as the server lists it: the membership and order of its cards. */
export interface PendingDeck {
  sessionId: string;
  askId: string;
  filePath: string;
  /** Every question id of the ask, in deck order (stakes tier, then the agent's order). */
  ids: string[];
  /** When the deck was posted, ISO. Absent from a server that predates it. */
  createdAt?: string;
}

/**
 * The pending deck waiting on this file: the active session's when it has
 * one here, else any other open session's deck on the file. A newer ordinary
 * review on the file must not hide an older session's deck.
 */
export function pendingDeckForFile(
  decks: ReadonlyMap<string, PendingDeck>,
  filePath: string | null,
  activeSessionId: string | null | undefined,
): PendingDeck | null {
  if (!filePath) return null;
  const own = activeSessionId ? decks.get(activeSessionId) : undefined;
  if (own?.filePath === filePath) return own;
  for (const deck of decks.values()) if (deck.filePath === filePath) return deck;
  return null;
}

export interface FocusDeck extends PendingDeck {
  kind?: 'live';
  agentName: string;
  /** The deck's markers present in the file, in deck order. */
  decisions: MdComment[];
  /** Listed ids with no decision marker in the file. They are sent as skipped. */
  removedIds: string[];
  answeredCount: number;
}

/**
 * The decisions an ended review left behind, with no live agent. Its summary
 * copies the answers instead of sending them.
 */
export interface ResumedDeck {
  kind: 'resumed';
  filePath: string;
  /** The current members, in deck order. */
  ids: string[];
  decisions: MdComment[];
  removedIds: [];
  answeredCount: number;
  /** `resumed:<filePath>:<n>`: a React key and the shown-deck id, never sent. */
  askId: string;
}

export type AnyDeck = FocusDeck | ResumedDeck;

export interface ExpectedAnswer {
  commentId: string;
  verdict: Verdict | null;
  note: string;
}

export type FlushResult = { ok: true } | { ok: false; error: string };
export type SendResult =
  | { ok: true; decided: number; skipped: number }
  | { ok: false; error: string };

/** What a send says when the file still differs after its one resend. */
export const STILL_SAVING = 'your answers are still saving. Try again.';

const ASK_POLL_MS = 5_000;

/**
 * The complete answer map POST /decisions/send checks against the file: one
 * entry per question of the server's ask, with the verdict and note the
 * reader sees on that card, or `null` for a card with no answer (or no
 * marker).
 */
export function deckExpected(order: readonly string[], markers: MdComment[]): ExpectedAnswer[] {
  return order.map((commentId) => {
    const marker = markers.find((c) => c.id === commentId);
    const found = marker && isDecision(marker) ? decisionVerdict(marker) : null;
    if (!marker || !isDecision(marker) || !found) return { commentId, verdict: null, note: '' };
    const v = found.verdict;
    const verdict: Verdict =
      'discuss' in v
        ? { discuss: true }
        : 'own' in v
          ? { own: true }
          : { option: v.option, label: verdictLabel(v, marker.decision) ?? '' };
    return { commentId, verdict, note: found.note };
  });
}

/**
 * The session's pending deck: `null` when the server lists none (or the
 * session is gone), `undefined` when the request failed and nothing is known.
 */
export async function fetchPendingDeck(sessionId: string): Promise<PendingDeck | null | undefined> {
  try {
    const res = await fetch(`/api/review-sessions/${sessionId}/asks`, { cache: 'no-store' });
    if (res.status === 404) return null;
    if (!res.ok) return undefined;
    const data = (await res.json()) as {
      asks?: Array<{
        askId: string;
        kind?: string;
        commentIds: string[];
        filePath?: string;
        createdAt?: string;
      }>;
    };
    const focus = data.asks?.find((a) => a.kind === 'focus');
    if (!focus || typeof focus.filePath !== 'string') return null;
    return {
      sessionId,
      askId: focus.askId,
      filePath: focus.filePath,
      ids: focus.commentIds,
      ...(typeof focus.createdAt === 'string' ? { createdAt: focus.createdAt } : {}),
    };
  } catch {
    return undefined;
  }
}

function sameDeck(a: PendingDeck | null, b: PendingDeck | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return (
    a.sessionId === b.sessionId &&
    a.askId === b.askId &&
    a.filePath === b.filePath &&
    a.createdAt === b.createdAt &&
    a.ids.length === b.ids.length &&
    a.ids.every((id, i) => id === b.ids[i])
  );
}

/**
 * Send a deck: flush this window's saves, post the reader's answer map, and on
 * a 409 `retry` (the file did not match yet) flush again and resend the same
 * map once, flagged so the server knows a second mismatch is final.
 * `onRequest` runs just before each request: the server writes the file, and
 * the watcher reports it, before the response arrives.
 */
export async function postDeck(args: {
  sessionId: string;
  askId: string;
  expected: ExpectedAnswer[];
  /** The `againKey`s of the deck's file, for the comments that go with the deck. */
  again?: readonly string[];
  flush: () => Promise<FlushResult>;
  onRequest?: () => void;
}): Promise<SendResult> {
  const { sessionId, askId, expected, again = [], flush, onRequest } = args;
  const answers = { askId, expected, ...(again.length > 0 ? { again } : {}) };
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const flushed = await flush();
      if (!flushed.ok) return { ok: false, error: flushed.error };
      onRequest?.();
      const res = await fetch(`/api/review-sessions/${sessionId}/decisions/send`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(attempt === 0 ? answers : { ...answers, retry: true }),
      });
      if (res.ok) {
        const body = (await res.json()) as { decided: number; skipped: number };
        return { ok: true, decided: body.decided, skipped: body.skipped };
      }
      const body = (await res.json().catch(() => ({}))) as { error?: string; retry?: boolean };
      if (!(res.status === 409 && body.retry === true))
        return { ok: false, error: body.error ?? `HTTP ${res.status}` };
    }
    return { ok: false, error: STILL_SAVING };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'network error' };
  }
}

/**
 * The deck of one review session. Membership and order come from the
 * server's pending ask; the markers supply content and verdicts. `loaded`
 * says the server has answered for this session, so a null deck then means
 * there is no pending deck, not that the answer has not come yet.
 */
export function useFocusDeck(args: {
  sessionId: string | null;
  comments: MdComment[];
  agentName: string;
}) {
  const { sessionId, comments, agentName } = args;
  // The last answer, tagged with the session it answers for, so an answer
  // for a previous session is never read as this one's.
  const [state, setState] = useState<{ sessionId: string; deck: PendingDeck | null } | null>(null);
  const [tick, setTick] = useState(0);

  // Ask again at once when one of the session's markers stops asking (sent
  // from another window, or the agent let the deck go), instead of showing a
  // deck of removed cards until the next poll.
  const liveKey = useMemo(
    () =>
      comments
        .filter((c) => c.sessionId === sessionId && c.expectsReply === true && isDecision(c))
        .map((c) => c.id)
        .join(','),
    [comments, sessionId],
  );

  useEffect(() => {
    if (!sessionId) {
      // Forget the last answer: the same session entered again later must
      // wait for a fresh one, not read an old "no deck" and close at once.
      setState(null);
      return;
    }
    let cancelled = false;
    const load = async () => {
      const next = await fetchPendingDeck(sessionId);
      if (cancelled || next === undefined) return;
      setState((prev) =>
        prev && prev.sessionId === sessionId && sameDeck(prev.deck, next)
          ? prev
          : { sessionId, deck: next },
      );
    };
    void load();
    const id = setInterval(() => void load(), ASK_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [sessionId, liveKey, tick]);

  const current = state && sessionId && state.sessionId === sessionId ? state : null;
  const pending = current?.deck ?? null;

  const deck = useMemo<FocusDeck | null>(() => {
    if (!pending) return null;
    const { decisions, removedIds } = deckMembership(pending.ids, comments);
    return {
      ...pending,
      agentName,
      decisions,
      removedIds,
      answeredCount: decisions.filter((c) => decisionVerdict(c) !== null).length,
    };
  }, [pending, comments, agentName]);

  /** Send this deck's answer map under its own askId. */
  const send = useCallback(
    async (
      expected: ExpectedAnswer[],
      again: readonly string[],
      flush: () => Promise<FlushResult>,
      onRequest?: () => void,
    ): Promise<SendResult> => {
      if (!pending) return { ok: false, error: 'that deck is no longer pending' };
      return postDeck({
        sessionId: pending.sessionId,
        askId: pending.askId,
        expected,
        again,
        flush,
        onRequest,
      });
    },
    [pending],
  );

  /** Ask the server again now, e.g. after a send it refused. */
  const refresh = useCallback(() => setTick((t) => t + 1), []);

  return { deck, loaded: current !== null, send, refresh };
}

function sameDecks(a: Map<string, PendingDeck>, b: Map<string, PendingDeck>): boolean {
  if (a.size !== b.size) return false;
  for (const [id, deck] of a) if (!sameDeck(deck, b.get(id) ?? null)) return false;
  return true;
}

/**
 * The pending deck of each of these sessions, as the server lists it. The
 * banner counts and opens decks from this, so a deck whose markers were all
 * removed from the file still shows and can be sent or ended. `refreshKey`
 * re-asks at once when it changes (the caller derives it from the markers
 * still asking), and `refresh` does the same on demand.
 */
export function usePendingDecks(sessionIds: readonly string[], refreshKey = '') {
  const key = sessionIds.join('\0');
  const [decks, setDecks] = useState<Map<string, PendingDeck>>(() => new Map());
  const [tick, setTick] = useState(0);

  useEffect(() => {
    const ids = key ? key.split('\0') : [];
    if (ids.length === 0) {
      setDecks((prev) => (prev.size === 0 ? prev : new Map()));
      return;
    }
    let cancelled = false;
    const load = async () => {
      const results = await Promise.all(
        ids.map(async (id) => [id, await fetchPendingDeck(id)] as const),
      );
      if (cancelled) return;
      setDecks((prev) => {
        const next = new Map<string, PendingDeck>();
        for (const [id, deck] of results) {
          // A failed request keeps what was known.
          const known = deck === undefined ? prev.get(id) : deck;
          if (known) next.set(id, known);
        }
        return sameDecks(prev, next) ? prev : next;
      });
    };
    void load();
    const interval = setInterval(() => void load(), ASK_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [key, refreshKey, tick]);

  const refresh = useCallback(() => setTick((t) => t + 1), []);
  return { decks, refresh };
}
