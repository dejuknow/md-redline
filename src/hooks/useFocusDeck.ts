import { useCallback, useEffect, useMemo, useState } from 'react';
import type { MdComment } from '../types';
import { decisionVerdict } from '../types';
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

  const [ask, setAsk] = useState<{ sessionId: string; askId: string; order: string[] } | null>(
    null,
  );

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
        setAsk(focus ? { sessionId, askId: focus.askId, order: focus.commentIds } : null);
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

  const send = useCallback(async () => {
    if (!sessionId) return { ok: false as const, error: 'No session' };
    try {
      const res = await fetch(`/api/review-sessions/${sessionId}/decisions/send`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        return { ok: false as const, error: body.error ?? `HTTP ${res.status}` };
      }
      const body = (await res.json()) as { decided: number; skipped: number };
      return { ok: true as const, decided: body.decided, skipped: body.skipped };
    } catch (err) {
      return { ok: false as const, error: err instanceof Error ? err.message : 'network error' };
    }
  }, [sessionId]);

  return { deck, send };
}
