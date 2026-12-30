import { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import type { ToldEdit } from '../lib/reader-edits';

/** What the reader last gave the agent in a review, and when (ISO). */
export interface LastGiven {
  what: 'comments' | 'decisions' | 'answers';
  count: number;
  at: string;
}

export interface ReviewSession {
  id: string;
  filePaths: string[];
  enableResolve: boolean;
  status: 'open' | 'done' | 'aborted';
  sentCommentIds: string[];
  /**
   * How the sent comments stood when they last went out, newest last: the keys
   * of their wording and of the reviewer's last word on them (`standingKeys`).
   * Absent from a server that predates reply tracking, which reads as none sent.
   */
  sentReplyIds?: string[];
  /**
   * A batch went out in the last minute or so and the agent has not come back.
   * The server lets go of it on a timer, so the page does not read whose turn
   * it is from this: see `agentWaiting`.
   */
  waitingForAgent: boolean;
  /**
   * The agent has stopped to wait for the reader: nothing sent is still out
   * with it, or, on its own review, it has started waiting since it last posted.
   */
  agentWaiting?: boolean;
  /**
   * The agent's unanswered questions, for the files with no open tab. Absent
   * from a server that predates it.
   */
  openQuestions?: Array<{ commentId: string; filePath: string }>;
  /** Absent until the reader has given the agent something here. */
  lastGiven?: LastGiven;
  /**
   * What the agent has posted here since the reader last gave it something, its
   * questions and critiques aside. `at` is null while that is nothing.
   */
  agentPosted?: { comments: number; replies: number; at: string | null };
  /**
   * Rounds of work the agent has finished and handed back to the reader; the
   * desktop app's notifications watch it go up (#244). Absent from a server
   * that predates it, which never notifies a finished round.
   */
  agentRounds?: number;
  origin: 'user' | 'agent';
  /** ISO timestamp when the session was created. Always populated by the server's toPublic; used to tiebreak overlapping sessions for the same file. */
  createdAt: string;
  /** ISO timestamp of the last time the agent posted comments. Null until the first batch. */
  lastAgentActivityAt?: string | null;
  /** The name the agent posts under, once a batch has supplied one. */
  author?: string;
  /** When each file added after creation arrived (#117), ISO, keyed by path. */
  fileAddedAt?: Record<string, string>;
  /** The last Focus deck sent from this session: answered and skipped counts. */
  lastDeck?: { sentAt: string; decided: number; skipped: number };
  /** Comments are listed as sent that wait for the agent to come back for them. */
  hasQueuedBatch?: boolean;
  /** Those of them it is to look at again although it finished them. */
  queuedRevisitIds?: string[];
  /** What the agent was last told of the reader's edits, by file. */
  toldEdits?: Record<string, ToldEdit>;
}

const POLL_INTERVAL_MS = 5_000;
const HEARTBEAT_INTERVAL_MS = 10_000;

// `origin` is intentionally excluded from equality: it is set at session
// creation and never mutates, so it cannot be the reason two fetches differ.
function sessionsEqual(a: ReviewSession[], b: ReviewSession[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (
      x.id !== y.id ||
      x.status !== y.status ||
      x.enableResolve !== y.enableResolve ||
      x.waitingForAgent !== y.waitingForAgent ||
      x.agentWaiting !== y.agentWaiting ||
      x.lastGiven?.at !== y.lastGiven?.at ||
      x.agentPosted?.comments !== y.agentPosted?.comments ||
      x.agentPosted?.replies !== y.agentPosted?.replies ||
      x.agentPosted?.at !== y.agentPosted?.at ||
      x.hasQueuedBatch !== y.hasQueuedBatch ||
      JSON.stringify(x.queuedRevisitIds) !== JSON.stringify(y.queuedRevisitIds) ||
      x.agentRounds !== y.agentRounds ||
      x.lastAgentActivityAt !== y.lastAgentActivityAt ||
      x.author !== y.author ||
      x.lastDeck?.sentAt !== y.lastDeck?.sentAt ||
      JSON.stringify(x.toldEdits) !== JSON.stringify(y.toldEdits) ||
      JSON.stringify(x.openQuestions) !== JSON.stringify(y.openQuestions) ||
      x.filePaths.length !== y.filePaths.length ||
      x.sentCommentIds.length !== y.sentCommentIds.length ||
      (x.sentReplyIds ?? []).length !== (y.sentReplyIds ?? []).length
    ) {
      return false;
    }
    for (let j = 0; j < x.filePaths.length; j++) {
      if (x.filePaths[j] !== y.filePaths[j]) return false;
    }
    for (let j = 0; j < x.sentCommentIds.length; j++) {
      if (x.sentCommentIds[j] !== y.sentCommentIds[j]) return false;
    }
    const xReplies = x.sentReplyIds ?? [];
    const yReplies = y.sentReplyIds ?? [];
    for (let j = 0; j < xReplies.length; j++) {
      if (xReplies[j] !== yReplies[j]) return false;
    }
  }
  return true;
}

/**
 * @param openFilePaths every file open in this browser tab. Heartbeats go only
 *   to sessions covering one of them, so a tab no longer renews sessions it
 *   has never shown (#114). The list is rebuilt on every edit (tabs carry
 *   their text), so it is compared by contents, not identity.
 */
export function useReviewSession(openFilePaths: readonly string[]) {
  const [sessions, setSessions] = useState<ReviewSession[]>([]);
  // The first poll has answered, successfully or not. Until then an empty
  // `sessions` means "not asked yet", not "no review is open".
  const [fetched, setFetched] = useState(false);
  // A poll has answered with a list. Unlike `fetched`, a failed poll does not
  // count: agent notifications take their baseline from the first real list
  // (#244), and an empty placeholder would make every open review look new.
  const [loaded, setLoaded] = useState(false);

  // Answers can arrive out of order: one asked for before the newest one taken
  // in says how things were before it.
  const askedRef = useRef(0);
  const takenRef = useRef(0);
  // Refreshes that wait for an answer: any asked for at or after `asked` will do.
  const waitingRef = useRef<{ asked: number; heard: () => void }[]>([]);

  const fetchSessions = useCallback(async () => {
    const asked = ++askedRef.current;
    try {
      const res = await fetch('/api/review-sessions', { cache: 'no-store' });
      if (!res.ok) return;
      const data = (await res.json()) as { sessions: ReviewSession[] };
      if (asked < takenRef.current) return;
      takenRef.current = asked;
      const open = data.sessions.filter((s) => s.status === 'open');
      // Preserve reference identity when nothing changed so downstream
      // consumers (MarkdownViewer's useLayoutEffect, sentCommentIds useMemo)
      // don't re-run and blow away in-progress text selections mid-drag.
      setSessions((prev) => (sessionsEqual(prev, open) ? prev : open));
      setLoaded(true);
      const waiting = waitingRef.current;
      waitingRef.current = waiting.filter((w) => w.asked > asked);
      for (const w of waiting) if (w.asked <= asked) w.heard();
    } catch {
      /* ignore — next poll will retry */
    } finally {
      setFetched(true);
    }
  }, []);

  /**
   * Resolves once the list is as of now or later. When the server can't be
   * reached that is a later poll: until then the page has not heard what a send
   * did, and must not offer it again.
   */
  const refresh = useCallback(
    () =>
      new Promise<void>((heard) => {
        waitingRef.current.push({ asked: askedRef.current + 1, heard });
        void fetchSessions();
      }),
    [fetchSessions],
  );

  // Poll for sessions
  useEffect(() => {
    void fetchSessions();
    const id = setInterval(() => void fetchSessions(), POLL_INTERVAL_MS);
    return () => clearInterval(id);
  }, [fetchSessions]);

  // Stable across renders that leave the set of open files unchanged, so the
  // heartbeat effect below does not restart (and fire) on every keystroke.
  // NUL separates the paths because it is the one character a path cannot
  // contain; a newline can appear in a macOS or Linux filename.
  const openFilesKey = [...new Set(openFilePaths)].sort().join('\0');
  // Once a file's tab closes, its questions are known from the list alone, and
  // the last one may be from before the reader answered.
  const knownFilesRef = useRef(openFilesKey);
  useEffect(() => {
    if (knownFilesRef.current === openFilesKey) return;
    knownFilesRef.current = openFilesKey;
    void fetchSessions();
  }, [openFilesKey, fetchSessions]);
  // The sessions this tab shows and keeps alive: those covering a file open
  // here. The banner renders this list, so a tab never shows a review it is
  // letting expire.
  const shownSessions = useMemo(() => {
    const open = new Set(openFilesKey ? openFilesKey.split('\0') : []);
    return sessions.filter((s) => s.filePaths.some((p) => open.has(p)));
  }, [sessions, openFilesKey]);
  // Keyed on ids, so a change to some other session (an agent posting to a
  // review not open here) does not restart the heartbeat interval.
  const shownIdsKey = shownSessions.map((s) => s.id).join('\0');

  // Heartbeat for each session this tab is showing: one covering a file open
  // here. Heartbeating every session the server lists let any one tab keep
  // unrelated reviews alive for as long as it stayed open, then for another
  // HEARTBEAT_TIMEOUT_MS (#114). A session with no open tab anywhere now ages
  // out on its own. Content-Type header is required by the
  // CSRF middleware, which otherwise rejects body-less POSTs with 415.
  //
  // An immediate heartbeat fires on mount so the session stays alive even if
  // the tab opened late, or if Chrome throttles the setInterval while the
  // tab is in the background. Without this, the first heartbeat wouldn't
  // fire until HEARTBEAT_INTERVAL_MS after the hook discovers the session,
  // which can easily race with the server's abandonment sweep.
  //
  // We also fire an immediate heartbeat on `pageshow` when the page is
  // restored from the back/forward cache (event.persisted === true). Tabs
  // that come back from bfcache are typically off-heartbeat for whatever
  // duration they were cached, and we want to refresh the lease the moment
  // they're alive again rather than wait up to HEARTBEAT_INTERVAL_MS.
  //
  // A 404/409 response means the session is gone server-side (swept or
  // resolved in another tab). Refresh the session list once the round is done
  // so the banner drops instead of waiting for the next 5s poll, but keep
  // renewing the rest: a gone session must not cost the others their lease.
  useEffect(() => {
    if (!shownIdsKey) return;
    const ids = shownIdsKey.split('\0');
    let cancelled = false;
    const sendHeartbeats = async () => {
      let anyGone = false;
      for (const id of ids) {
        try {
          const res = await fetch(`/api/review-sessions/${id}/heartbeat`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
          });
          if (res.status === 404 || res.status === 409) anyGone = true;
        } catch {
          /* next tick will retry */
        }
      }
      if (anyGone && !cancelled) void fetchSessions();
    };
    void sendHeartbeats();
    const id = setInterval(() => void sendHeartbeats(), HEARTBEAT_INTERVAL_MS);
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) void sendHeartbeats();
    };
    window.addEventListener('pageshow', onPageShow);
    return () => {
      cancelled = true;
      clearInterval(id);
      window.removeEventListener('pageshow', onPageShow);
    };
  }, [shownIdsKey, fetchSessions]);

  return { sessions, shownSessions, refresh, fetched, loaded };
}

/**
 * Find the session that should drive UX for `filePath`. When multiple
 * sessions overlap on the same file (e.g. a user-origin session created
 * earlier and an agent-origin session opened by an `mdr_comment` call),
 * prefer agent-origin first — the agent banner and ask UI take priority
 * over the user's own review flow. Within a tier, prefer the most-recently
 * created session so a freshly opened review wins over a stale one.
 */
export function findActiveSessionForFile(
  sessions: ReviewSession[],
  filePath: string | null,
): ReviewSession | null {
  if (!filePath) return null;
  // Explicit status filter: even though the API only returns open sessions
  // today, this keeps the invariant local — a terminal session sitting in
  // the local cache (e.g. between the abort and the next poll) must not be
  // returned as "active."
  const matches = sessions.filter((s) => s.status === 'open' && s.filePaths.includes(filePath));
  if (matches.length === 0) return null;
  if (matches.length === 1) return matches[0];
  const parsedCreatedAt = (s: ReviewSession): number => {
    const t = Date.parse(s.createdAt);
    return Number.isFinite(t) ? t : 0;
  };
  // Tuple comparator: agent-origin first, then most-recent createdAt.
  // Avoids fudge-math (originRank * 1e15) that would break if epoch ms ever
  // exceed that magnitude.
  return matches.reduce((best, candidate) => {
    const candAgent = candidate.origin === 'agent';
    const bestAgent = best.origin === 'agent';
    if (candAgent !== bestAgent) return candAgent ? candidate : best;
    return parsedCreatedAt(candidate) > parsedCreatedAt(best) ? candidate : best;
  });
}
