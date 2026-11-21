import { useCallback, useEffect, useMemo, useState } from 'react';
import type { MdComment, Verdict } from '../types';
import { decisionVerdict, isDecision, verdictLabel } from '../types';
import { orderDeck, selectDecisions } from '../lib/decisions';
import type { ReviewSession } from './useReviewSession';

export interface FocusDeck {
  sessionId: string;
  /** Null when the server lists no pending focus ask (it restarted, or the poll has not landed). */
  askId: string | null;
  agentName: string;
  decisions: MdComment[];
  answeredCount: number;
}

const ASK_POLL_MS = 5_000;
/** A 409 `retry` means a save had not landed yet; try again a few times. */
const SEND_RETRIES = 4;
const SEND_RETRY_MS = 500;

export interface ExpectedAnswer {
  commentId: string;
  verdict: Verdict | null;
  note: string;
}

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
    const verdict: Verdict =
      'discuss' in found.verdict
        ? { discuss: true }
        : {
            option: found.verdict.option,
            label: verdictLabel(found.verdict, marker.decision) ?? '',
          };
    return { commentId, verdict, note: found.note };
  });
}

type Ask = { sessionId: string; askId: string; order: string[] } | null;

/**
 * Value equality for the polled ask, so an unchanged poll response does not
 * force a new object into state. `deck` is memoized off this state, and the
 * deck feeds card components downstream, so a fresh reference every 5s would
 * defeat that memoization for no reason.
 */
function sameAsk(a: Ask, b: Ask): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  if (a.sessionId !== b.sessionId || a.askId !== b.askId) return false;
  if (a.order.length !== b.order.length) return false;
  return a.order.every((id, i) => id === b.order[i]);
}

/**
 * The deck for the active session: decision markers from the file, ordered
 * by the server's pending ask. The markers are the source of truth for
 * content and verdicts; the ask only supplies order and the id to send.
 */
export function useFocusDeck(args: {
  session: ReviewSession | null;
  comments: MdComment[];
  agentName: string;
}) {
  const { session, comments, agentName } = args;
  const sessionId = session?.id ?? null;
  const pending = useMemo(() => selectDecisions(comments, sessionId), [comments, sessionId]);
  const hasDecisions = pending.length > 0;

  const [ask, setAsk] = useState<Ask>(null);

  useEffect(() => {
    if (!sessionId || !hasDecisions) return;
    let cancelled = false;
    const load = async () => {
      try {
        const res = await fetch(`/api/review-sessions/${sessionId}/asks`, { cache: 'no-store' });
        if (!res.ok) return;
        const data = (await res.json()) as {
          asks: Array<{ askId: string; kind?: string; commentIds: string[] }>;
        };
        const focus = data.asks.find((a) => a.kind === 'focus');
        if (cancelled) return;
        const next: Ask = focus ? { sessionId, askId: focus.askId, order: focus.commentIds } : null;
        setAsk((prev) => (sameAsk(prev, next) ? prev : next));
      } catch {
        /* next poll retries */
      }
    };
    void load();
    const id = setInterval(() => void load(), ASK_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [sessionId, hasDecisions]);

  const deck = useMemo<FocusDeck | null>(() => {
    if (!sessionId || !hasDecisions) return null;
    const current = ask && ask.sessionId === sessionId ? ask : null;
    const decisions = orderDeck(pending, current?.order ?? []);
    return {
      sessionId,
      askId: current?.askId ?? null,
      agentName,
      decisions,
      answeredCount: decisions.filter((c) => decisionVerdict(c) !== null).length,
    };
  }, [sessionId, hasDecisions, pending, ask, agentName]);

  // Takes an optional session id override so a caller can send a deck that
  // is not the hook's own (active) session; that caller passes the markers it
  // shows for that session, since this hook only holds its own.
  const send = useCallback(
    async (targetSessionId?: string, markers?: MdComment[]) => {
      const id = targetSessionId ?? sessionId;
      if (!id) return { ok: false as const, error: 'No session' };
      try {
        // The deck's id and its questions come from the server's ask.
        let target = id === sessionId && ask?.sessionId === id ? ask : null;
        if (!target) {
          const res = await fetch(`/api/review-sessions/${id}/asks`, { cache: 'no-store' });
          if (!res.ok) return { ok: false as const, error: `HTTP ${res.status}` };
          const data = (await res.json()) as {
            asks?: Array<{ askId: string; kind?: string; commentIds: string[] }>;
          };
          const focus = data.asks?.find((a) => a.kind === 'focus');
          if (!focus) return { ok: false as const, error: 'No pending deck' };
          target = { sessionId: id, askId: focus.askId, order: focus.commentIds };
        }
        const expected = deckExpected(target.order, markers ?? (id === sessionId ? pending : []));
        for (let attempt = 0; ; attempt++) {
          const res = await fetch(`/api/review-sessions/${id}/decisions/send`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ askId: target.askId, expected }),
          });
          if (res.ok) {
            const body = (await res.json()) as { decided: number; skipped: number };
            return { ok: true as const, decided: body.decided, skipped: body.skipped };
          }
          const body = (await res.json().catch(() => ({}))) as { error?: string; retry?: boolean };
          if (res.status === 409 && body.retry && attempt < SEND_RETRIES) {
            await new Promise((r) => setTimeout(r, SEND_RETRY_MS));
            continue;
          }
          return { ok: false as const, error: body.error ?? `HTTP ${res.status}` };
        }
      } catch (err) {
        return { ok: false as const, error: err instanceof Error ? err.message : 'network error' };
      }
    },
    [sessionId, ask, pending],
  );

  return { deck, send };
}
