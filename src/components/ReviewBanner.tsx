import { useCallback, useState, useEffect, useLayoutEffect, useRef } from 'react';
import { getPathBasename } from '../lib/path-utils';
import { buildAddressCommentsPrompt } from '../lib/agent-prompts';
import { computeUserRepliedLast, isCommentSent } from '../lib/answered-comments';
import { pickHeaderSessions } from '../lib/header-session';
import { didntSaveMessage, type PreparedSend } from '../hooks/useHandoff';
import type { ReviewSession } from '../hooks/useReviewSession';
import type { ShowToast } from '../hooks/useToast';
import {
  agentName,
  reviewLeftover,
  reviewTurn,
  type DecisionCounts,
  type Leftover,
} from '../lib/review-turn';
import { ConfirmDialog } from './ConfirmDialog';
import { EndReviewDialog } from './EndReviewDialog';
import { OtherReviews } from './ReviewHeaderMenus';
import { ReviewRow } from './ReviewRow';

/**
 * What this tab has just sent in one review, before a session refresh reports
 * it: comment ids, and reply keys (`replyKey` in answered-comments.ts). Owned
 * by the parent, which records what `onBatchSent` tells it.
 */
export interface OptimisticSent {
  commentIds: ReadonlySet<string>;
  replyKeys: ReadonlySet<string>;
}

interface ReviewBannerProps {
  sessions: ReviewSession[];
  commentCounts: Map<string, number>;
  /** Called after a send that handed comments to the agent. */
  onHandoffSuccess?: (session: ReviewSession) => void;
  /**
   * Run at the click of anything that hands the files back to the agent (a
   * send, End review), before it is posted: waits for any write still out on
   * them, for at most `atMostMs` when given, and names a file that could not be
   * saved. The agent reads the files on disk, so it would miss the latest
   * changes to that one. Its commit is run once comments went out.
   */
  prepareSend?: (filePaths: string[], atMostMs?: number) => Promise<PreparedSend>;
  /** The review ended; `ended` is it as it closed, with what the end delivered. */
  onResolved: (ended?: ReviewSession) => void;
  /**
   * Called after a successful send (with or without the end) with the comment
   * IDs and reply keys that went out. The parent records them and hands them
   * back as `optimisticSent`, so what just went out reads as sent before the
   * next session refresh reports it.
   */
  onBatchSent?: (sessionId: string, sentIds: string[], sentReplyKeys: string[]) => void;
  /**
   * What the parent has recorded ahead of the sessions, by session id: another
   * review of the same file has not sent it.
   */
  optimisticSent?: ReadonlyMap<string, OptimisticSent>;
  /** Optional toast callback for brief confirmation and error messages. */
  showToast?: ShowToast;
  /** Comment IDs grouped by file path. */
  commentIdsByFile: Map<string, string[]>;
  /**
   * Open comments whose last reply is the reviewer's, mapped to that reply's
   * key. A sent comment is pending again for a reply not yet recorded as sent.
   */
  userRepliedLast?: ReadonlyMap<string, string>;
  /** Count of agent questions awaiting a reply, per session id. */
  pendingAskCountsBySession?: Map<string, number>;
  /** Scroll/focus the session's first pending agent question. */
  onJumpToAsk?: (sessionId: string) => void;
  /** Total and answered decision-marker counts per session, for a pending focus deck. */
  decisionCountsBySession?: Map<string, DecisionCounts>;
  /** Enter Focus on the session's deck. */
  onOpenFocus?: (sessionId: string) => void;
  /** Open Focus on the session's deck, on its summary: the one place a deck is sent from. */
  onGoToSummary?: (sessionId: string) => void;
  /** The file the reader has open: its review takes the header's row. */
  activeFilePath?: string | null;
  /** The session whose deck is open in Focus right now, if any. */
  openDeckSessionId?: string | null;
  /** The session whose deck shows its summary, with a Send of its own on it. */
  summarySessionId?: string | null;
  /**
   * `'banner'` (the default) is a bar of its own with one row per review.
   * `'header'` sits inside the app header: no bar styling, one row for the
   * open file's review or the one that needs the reviewer most
   * (`pickHeaderSessions`), and a "+N"
   * button that lists the others in a popover with their full actions.
   */
  layout?: 'banner' | 'header';
  /**
   * Moves the actions beside each row's primary one into a "More review
   * actions" menu.
   */
  compact?: boolean;
  /**
   * Header layout only: told which review the row shows, and whether it is the
   * reader's turn on it (see `reviewTurn`). Null once no review is shown.
   */
  onShownChange?: (shown: ShownReview | null) => void;
}

/** The review the header row shows (see `onShownChange`). */
export interface ShownReview {
  filePaths: string[];
  needsReader: boolean;
}

const NO_REPLIES: ReadonlyMap<string, string> = new Map();
const NO_OPTIMISTIC: ReadonlyMap<string, OptimisticSent> = new Map();

// A session is ready to send only when we have an authoritative comment count
// for every file it references. Tabs load asynchronously after `?review=<id>`
// opens them, and `commentCounts` is keyed by open tab paths. Without this
// guard, a click during the loading window would generate a "no changes,
// proceed" prompt using a zero count that is actually "not yet known."
function sessionIsReady(s: ReviewSession, commentCounts: Map<string, number>): boolean {
  return unopenedFiles(s, commentCounts).length === 0;
}

/** The session's files with no tab here, or none yet: this page cannot see their comments. */
function unopenedFiles(s: ReviewSession, commentCounts: Map<string, number>): string[] {
  return s.filePaths.filter((p) => !commentCounts.has(p));
}

// The session's comments that still need to go out. A comment is unsent until
// it is sent; a sent one counts as unsent again only when the reviewer's last
// reply on it is one that has not gone out yet. Sent means the session reports
// it or this tab has just sent it: the session lags the click by a refresh,
// and in that gap the same batch would otherwise be offered again.
// Judging by the reply rather than by "the agent has not answered yet" keeps a
// reply from being offered again while the agent is still working on it.
function unsentCommentIds(
  s: ReviewSession,
  commentIdsByFile: Map<string, string[]>,
  userRepliedLast: ReadonlyMap<string, string>,
  optimisticSent: ReadonlyMap<string, OptimisticSent>,
): string[] {
  const justSent = optimisticSent.get(s.id);
  const sentIds = new Set([...s.sentCommentIds, ...(justSent?.commentIds ?? [])]);
  const sentKeys = new Set([...(s.sentReplyIds ?? []), ...(justSent?.replyKeys ?? [])]);
  return s.filePaths
    .flatMap((p) => commentIdsByFile.get(p) ?? [])
    .filter((id) => !isCommentSent(id, sentIds, sentKeys, userRepliedLast));
}

const countComments = (n: number) => `${n} comment${n === 1 ? '' : 's'}`;

const NOTHING_TO_PREPARE: PreparedSend = { unsaved: [], onDisk: [], commit: () => {} };

/** An end the reader has to confirm, since files of the review didn't save. */
interface UnsavedEnd {
  sessionId: string;
  /** All of them: End anyway goes ahead without these and no others. */
  files: readonly string[];
  send: boolean;
}

/** One click's hold on a session's sends (see `claimsRef`). */
interface Claim {
  waitingForSaves: boolean;
  ends: boolean;
}

/** Where a claimed session is: a send waiting for saves, one past them, or an end. */
type SendPhase = 'saving' | 'posting' | 'ending';
const NO_SENDS: ReadonlyMap<string, SendPhase> = new Map();

/**
 * How long an end waits for saves before it says they didn't land and offers to
 * go ahead. Without a limit, a save that hangs would keep the review open.
 */
const END_SAVE_WAIT_MS = 3_000;
/** End anyway comes after that wait, so it does not wait again. */
const endSaveWait = (endWithout: readonly string[]) =>
  endWithout.length > 0 ? 0 : END_SAVE_WAIT_MS;

// The reply keys a batch carries: the last reply of each thread being sent
// that has one. The server records them (as `replyIds`) so the thread is not
// offered again for the same reply text.
function replyKeysFor(ids: string[], userRepliedLast: ReadonlyMap<string, string>): string[] {
  return ids.flatMap((id) => userRepliedLast.get(id) ?? []);
}

// Per-file comment counts for a session's files, in the shape /batch and
// /finish accept. The server uses them to rebuild an accurate prompt when a
// queued batch is delivered (merged with other queued batches, or with the
// finishing send). A file still loading is left out, so the count it was queued
// with stands.
function commentCountsRecord(
  s: ReviewSession,
  commentCounts: Map<string, number>,
): Record<string, number> {
  const record: Record<string, number> = {};
  for (const p of s.filePaths) {
    const count = commentCounts.get(p);
    if (count !== undefined) record[p] = count;
  }
  return record;
}

/** The session an end's answer carries; absent when the server put the end off for a moment. */
async function readEnded(res: Response): Promise<ReviewSession | undefined> {
  try {
    return ((await res.json()) as { session?: ReviewSession }).session;
  } catch {
    return undefined;
  }
}

async function readErrorMessage(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: unknown };
    if (typeof body.error === 'string' && body.error.length > 0) {
      return body.error;
    }
  } catch {
    /* non-JSON body, fall through */
  }
  return `HTTP ${res.status}`;
}

export function ReviewBanner({
  sessions,
  commentCounts,
  onHandoffSuccess,
  prepareSend,
  onResolved,
  onBatchSent,
  optimisticSent = NO_OPTIMISTIC,
  showToast,
  commentIdsByFile,
  userRepliedLast = NO_REPLIES,
  pendingAskCountsBySession,
  onJumpToAsk,
  decisionCountsBySession,
  onOpenFocus,
  onGoToSummary,
  activeFilePath = null,
  openDeckSessionId,
  summarySessionId,
  layout = 'banner',
  compact = false,
  onShownChange,
}: ReviewBannerProps) {
  // Each review's send in flight. Two can be out at once, so one review's
  // buttons never read another's.
  const [sends, setSends] = useState(NO_SENDS);
  // The review the header shows in its row. While the row is held (see
  // `pickHeaderSessions`) it stays there, so a click never lands on another
  // review's button that took its place.
  const [shownId, setShownId] = useState<string | null>(null);
  // While the pointer is over the header's row, the row holds still.
  const [rowHovered, setRowHovered] = useState(false);
  // The held review ended under the pointer, so the row now shows another
  // review whose actions take no clicks until the pointer leaves.
  const [rowInert, setRowInert] = useState(false);
  // The row also holds while the Other reviews popover or the More review
  // actions menu is open, or keyboard focus is inside it: a re-rank would
  // unmount the open menu or the focused button.
  const [othersOpen, setOthersOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [rowFocused, setRowFocused] = useState(false);
  const headerRowRef = useRef<HTMLDivElement>(null);
  // Set between a press in the row and its release: focus that arrives then
  // came from the mouse, which the pointer hold already covers. Holding for
  // it too would keep a clicked button's row from ever re-ranking.
  const pressingRef = useRef(false);
  // A focused button removed from the page takes focus with it without a
  // blur, so check after each render that focus is still in the row.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- runs every render by design; the guarded set ends the chain
  useEffect(() => {
    if (rowFocused && !headerRowRef.current?.contains(document.activeElement)) {
      setRowFocused(false);
    }
  });
  // What the header row shows, set while rendering it and reported once it
  // changes, before paint so the dock and the tab marks never lag a frame.
  const shownReviewRef = useRef<ShownReview | null>(null);
  const reportedShownRef = useRef<string | undefined>(undefined);
  // Clear the report on unmount, and forget it, so a remount (StrictMode
  // replays mounts in development) reports afresh. Declared before the report
  // so a mount runs this no-op first.
  useLayoutEffect(
    () => () => {
      reportedShownRef.current = undefined;
      onShownChange?.(null);
    },
    [onShownChange],
  );
  useLayoutEffect(() => {
    if (!onShownChange) return;
    const shown = shownReviewRef.current;
    const key = shown ? `${shown.needsReader}|${shown.filePaths.join('\n')}` : '';
    if (key === reportedShownRef.current) return;
    reportedShownRef.current = key;
    onShownChange(shown);
  });
  // Sessions with a send in flight, claimed synchronously at the click,
  // before any await: a second click landing while the first waits on a save
  // must not post the same batch. Keyed by session, so another review's
  // buttons keep working meanwhile. An end can take the claim over from a send
  // still waiting for saves (`waitForSaves`), so each only acts on, and
  // releases, a claim that is still its own.
  const claimsRef = useRef(new Map<string, Claim>());
  const showSend = useCallback((id: string, phase: SendPhase | null) => {
    setSends((prev) => {
      const next = new Map(prev);
      if (phase) next.set(id, phase);
      else next.delete(id);
      return next;
    });
  }, []);
  /** Null when another click has the session, unless this one ends it and can take over. */
  const claim = useCallback(
    (id: string, ends: boolean): Claim | null => {
      const held = claimsRef.current.get(id);
      if (held && !(ends && held.waitingForSaves && !held.ends)) return null;
      const own: Claim = { waitingForSaves: false, ends };
      claimsRef.current.set(id, own);
      showSend(id, ends ? 'ending' : 'posting');
      return own;
    },
    [showSend],
  );
  const release = useCallback(
    (id: string, own: Claim) => {
      if (claimsRef.current.get(id) !== own) return;
      claimsRef.current.delete(id);
      showSend(id, null);
    },
    [showSend],
  );
  /** `prepareSend` for a claimed session: null when an end took over meanwhile. */
  const waitForSaves = useCallback(
    async (s: ReviewSession, own: Claim, atMostMs?: number): Promise<PreparedSend | null> => {
      if (!prepareSend) return NOTHING_TO_PREPARE;
      own.waitingForSaves = true;
      if (!own.ends) showSend(s.id, 'saving');
      const prepared = await (atMostMs === undefined
        ? prepareSend(s.filePaths)
        : prepareSend(s.filePaths, atMostMs));
      own.waitingForSaves = false;
      if (claimsRef.current.get(s.id) !== own) return null;
      if (!own.ends) showSend(s.id, 'posting');
      return prepared;
    },
    [prepareSend, showSend],
  );
  // Ending a review whose file won't save is the reader's call: the review
  // would otherwise be stuck open behind a save that may never land.
  // One entry per review: ending a second must not drop the first's question.
  const [unsavedEnds, setUnsavedEnds] = useState<readonly UnsavedEnd[]>([]);
  const askAboutUnsaved = useCallback(
    (end: UnsavedEnd) =>
      setUnsavedEnds((ends) => [...ends.filter((e) => e.sessionId !== end.sessionId), end]),
    [],
  );
  // The review End review was pressed on, and what it had left over then.
  const [askingEnd, setAskingEnd] = useState<{ id: string; leftover: Leftover } | null>(null);
  /** Closes what is being asked about ending this review, and only this one. */
  const closeEndQuestions = useCallback((id: string) => {
    setUnsavedEnds((ends) => ends.filter((e) => e.sessionId !== id));
    setAskingEnd((asking) => (asking?.id === id ? null : asking));
  }, []);
  // `stayingOpen` is false for a send that ends the review: the session closes
  // with it, so the prompt must not offer mdr_ask on it.
  const buildPromptForSession = useCallback(
    (s: ReviewSession, ids: string[] | undefined, stayingOpen: boolean): string => {
      const totalComments = s.filePaths.reduce((sum, p) => sum + (commentCounts.get(p) ?? 0), 0);
      if (totalComments === 0 && (!ids || ids.length === 0)) {
        const list = s.filePaths.map((p) => `\`${p}\``).join(', ');
        return `I reviewed the following files and had no changes. Please proceed: ${list}.`;
      }
      return buildAddressCommentsPrompt({
        filePaths: s.filePaths,
        commentCounts,
        enableResolve: s.enableResolve,
        commentIds: ids,
        askSessionId: stayingOpen ? s.id : undefined,
      });
    },
    [commentCounts],
  );

  const handleSendBatch = useCallback(
    async (s: ReviewSession) => {
      const unsentIds = unsentCommentIds(s, commentIdsByFile, userRepliedLast, optimisticSent);
      if (unsentIds.length === 0) return;
      const own = claim(s.id, false);
      if (!own) return;
      const replyKeys = replyKeysFor(unsentIds, userRepliedLast);
      try {
        const prepared = await waitForSaves(s, own);
        if (!prepared) return;
        if (prepared.unsaved.length > 0) {
          showToast?.(didntSaveMessage(prepared.unsaved[0]), 'error');
          return;
        }
        const prompt = buildPromptForSession(s, unsentIds, true);
        // Pass per-file commentCounts so the server can rebuild an accurate
        // prompt if this batch ends up merged into an existing queued one
        // (waitingForAgent path).
        const commentCountsForSession = commentCountsRecord(s, commentCounts);
        let res: Response;
        try {
          res = await fetch(`/api/review-sessions/${s.id}/batch`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              prompt,
              commentIds: unsentIds,
              replyIds: replyKeys,
              commentCounts: commentCountsForSession,
            }),
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : 'network error';
          showToast?.(`Batch send failed: ${message}`, 'error');
          return;
        }
        if (!res.ok) {
          const detail = await readErrorMessage(res);
          showToast?.(`Batch send failed: ${detail}`, 'error');
          return;
        }
        const data = (await res.json()) as { ok: boolean; queued?: boolean };
        prepared.commit(unsentIds, data.queued === true);
        onHandoffSuccess?.(s);
        onBatchSent?.(s.id, unsentIds, replyKeys);
        const sent = countComments(unsentIds.length);
        showToast?.(
          data.queued
            ? `Sent ${sent}. ${s.author ?? 'The agent'} gets ${unsentIds.length === 1 ? 'it' : 'them'} on coming back.`
            : `Sent ${sent} to ${agentName(s)}`,
          'success',
        );
      } finally {
        release(s.id, own);
      }
    },
    [
      buildPromptForSession,
      claim,
      release,
      waitForSaves,
      commentIdsByFile,
      userRepliedLast,
      optimisticSent,
      commentCounts,
      onHandoffSuccess,
      onBatchSent,
      showToast,
    ],
  );

  // `send`: with the comments not sent yet, or leaving them in the file.
  // `endWithout`: the reader was told these files didn't save, and ends it all the same.
  const endOwnReview = useCallback(
    async (s: ReviewSession, send: boolean, endWithout: readonly string[]) => {
      const own = claim(s.id, true);
      if (!own) return;
      let unsentIds = unsentCommentIds(s, commentIdsByFile, userRepliedLast, optimisticSent);
      let repliedLast = userRepliedLast;
      try {
        // With nothing to send too: the reader may have edited the text, and
        // the agent goes back to work on these files either way.
        const prepared = await waitForSaves(s, own, endSaveWait(endWithout));
        if (!prepared) return;
        if (prepared.unsaved.some((file) => !endWithout.includes(file))) {
          askAboutUnsaved({ sessionId: s.id, files: prepared.unsaved, send });
          return;
        }
        if (prepared.unsaved.length > 0) {
          // The agent finds only what is on disk: a comment that never got
          // there stays unsent, and so does a reply on one it already has.
          repliedLast = computeUserRepliedLast(prepared.onDisk);
          const onDisk = new Set(prepared.onDisk.map((c) => c.id));
          const found = new Map(
            [...commentIdsByFile].map(([path, ids]) => [path, ids.filter((id) => onDisk.has(id))]),
          );
          unsentIds = unsentCommentIds(s, found, repliedLast, optimisticSent);
        }
        // A file that didn't save may be missing some, and one not open here
        // may hold some this page cannot see.
        const leftUnsent =
          (!send && unsentIds.length > 0) ||
          prepared.unsaved.length > 0 ||
          unopenedFiles(s, commentCounts).length > 0;
        if (!send) unsentIds = [];
        const replyKeys = replyKeysFor(unsentIds, repliedLast);
        // A batch queued behind a busy agent is delivered with the finish, so
        // the server needs the counts to rebuild the prompt even when there
        // are no unsent ids of our own.
        const body = {
          commentCounts: commentCountsRecord(s, commentCounts),
          ...(leftUnsent ? { leftUnsent } : {}),
          ...(unsentIds.length > 0
            ? {
                prompt: buildPromptForSession(s, unsentIds, false),
                commentIds: unsentIds,
                replyIds: replyKeys,
              }
            : {}),
        };
        let res: Response;
        try {
          res = await fetch(`/api/review-sessions/${s.id}/finish`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : 'network error';
          showToast?.(`Couldn't end review: ${message}`, 'error');
          return;
        }
        if (!res.ok) {
          const detail = await readErrorMessage(res);
          showToast?.(`Couldn't end review: ${detail}`, 'error');
          return;
        }
        // An end with nothing new hands nothing off, so the diff keeps
        // showing the agent's last round instead of resetting to now.
        // A queued batch's files were recorded when it was sent.
        const ended = await readEnded(res);
        if (unsentIds.length > 0) {
          // An end the server puts off can still lose to the agent cancelling,
          // so until it is done the comments stay on offer.
          prepared.commit(unsentIds, ended?.status !== 'done');
          onHandoffSuccess?.(s);
          onBatchSent?.(s.id, unsentIds, replyKeys);
        }
        showToast?.(
          unsentIds.length > 0
            ? `Sent ${countComments(unsentIds.length)} and ended the review`
            : 'Review ended',
          'success',
        );
        onResolved(ended);
      } finally {
        release(s.id, own);
      }
    },
    [
      buildPromptForSession,
      claim,
      release,
      waitForSaves,
      askAboutUnsaved,
      commentIdsByFile,
      commentCounts,
      userRepliedLast,
      optimisticSent,
      onHandoffSuccess,
      onBatchSent,
      onResolved,
      showToast,
    ],
  );

  /** Ends a review the agent opened: it reads the files for what the reader did. */
  const endAgentReview = useCallback(
    async (s: ReviewSession, endWithout: readonly string[]) => {
      const own = claim(s.id, true);
      if (!own) return;
      try {
        // Replies, verdicts and edits reach the agent through the file.
        const prepared = await waitForSaves(s, own, endSaveWait(endWithout));
        if (!prepared) return;
        if (prepared.unsaved.some((file) => !endWithout.includes(file))) {
          askAboutUnsaved({ sessionId: s.id, files: prepared.unsaved, send: false });
          return;
        }
        let res: Response;
        try {
          res = await fetch(`/api/review-sessions/${s.id}/agent-done`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : 'network error';
          showToast?.(`Couldn't end review: ${message}`, 'error');
          return;
        }
        if (!res.ok) {
          const detail = await readErrorMessage(res);
          showToast?.(`Couldn't end review: ${detail}`, 'error');
          return;
        }
        showToast?.('Review ended', 'success');
        onResolved(await readEnded(res));
      } finally {
        release(s.id, own);
      }
    },
    [claim, release, waitForSaves, askAboutUnsaved, onResolved, showToast],
  );
  const endReview = (s: ReviewSession, send: boolean, endWithout: readonly string[] = []) => {
    closeEndQuestions(s.id);
    void (s.origin === 'agent' ? endAgentReview(s, endWithout) : endOwnReview(s, send, endWithout));
  };

  if (sessions.length === 0) {
    // The row unmounts without a pointerleave, so the next review's row must
    // not start out held.
    if (rowHovered) setRowHovered(false);
    if (rowInert) setRowInert(false);
    if (othersOpen) setOthersOpen(false);
    if (askingEnd) setAskingEnd(null);
    if (unsavedEnds.length > 0) setUnsavedEnds([]);
    return null;
  }

  const turnOf = (s: ReviewSession) =>
    reviewTurn(s, pendingAskCountsBySession?.get(s.id) ?? 0, decisionCountsBySession?.get(s.id));
  /**
   * The reader's comments a review has not sent. On a review the agent opened
   * there is no Send: it reads the file for them when the review ends.
   */
  const unsentIn = (s: ReviewSession): number =>
    s.origin === 'agent'
      ? 0
      : unsentCommentIds(s, commentIdsByFile, userRepliedLast, optimisticSent).length;
  const leftoverOf = (s: ReviewSession) =>
    reviewLeftover(
      unsentIn(s),
      turnOf(s),
      s.origin === 'agent' ? [] : unopenedFiles(s, commentCounts),
    );
  const pressEnd = (s: ReviewSession) => {
    const leftover = leftoverOf(s);
    if (leftover) setAskingEnd({ id: s.id, leftover });
    else endReview(s, false);
  };

  // Outside the rows: one can sit in a popover that closes on a click outside it.
  const asking = askingEnd && sessions.find((s) => s.id === askingEnd.id);
  if (askingEnd && !asking) setAskingEnd(null);
  // Gone with its review, or the row would hold for a question nobody can see.
  if (unsavedEnds.some((e) => !sessions.some((s) => s.id === e.sessionId))) {
    setUnsavedEnds(unsavedEnds.filter((e) => sessions.some((s) => s.id === e.sessionId)));
  }
  const unsavedEnd = unsavedEnds[0];
  const ending = unsavedEnd && sessions.find((s) => s.id === unsavedEnd.sessionId);
  const dialogs =
    askingEnd && asking ? (
      <EndReviewDialog
        // What it asked about can be settled while it is up (a send that landed,
        // an answer from another window). It stays then: the reader still means
        // to end the review, and either way of ending does.
        leftover={leftoverOf(asking) ?? askingEnd.leftover}
        agent={agentName(asking)}
        busy={sends.get(asking.id) === 'posting'}
        onSendAndEnd={() => endReview(asking, true)}
        onEnd={() => endReview(asking, false)}
        onGoToSummary={() => {
          closeEndQuestions(asking.id);
          onGoToSummary?.(asking.id);
        }}
        onCancel={() => closeEndQuestions(asking.id)}
      />
    ) : (
      ending && (
        <ConfirmDialog
          key={ending.id}
          open
          title={
            unsavedEnd.files.length === 1
              ? `${getPathBasename(unsavedEnd.files[0])} didn't save`
              : `${unsavedEnd.files.length} files didn't save`
          }
          message={`If you end the review now, the agent won't see your latest changes to ${
            unsavedEnd.files.length === 1
              ? 'this file'
              : new Intl.ListFormat('en').format(unsavedEnd.files.map(getPathBasename))
          }.`}
          confirmLabel="End anyway"
          cancelLabel="Keep reviewing"
          focusCancel
          onConfirm={() => endReview(ending, unsavedEnd.send, unsavedEnd.files)}
          onCancel={() => closeEndQuestions(ending.id)}
        />
      )
    );

  // One review's row. `inline` is the header's single line, whose status
  // truncates; elsewhere (the standalone banner, the Other reviews popover)
  // a row may wrap.
  const renderRow = (
    s: ReviewSession,
    opts: {
      compact: boolean;
      inline: boolean;
      leading?: React.ReactNode;
      actionsInert?: boolean;
      onMenuOpenChange?: (open: boolean) => void;
      /** Runs before a row action that takes the reader elsewhere (opening a
       *  deck, its summary, or a question): the Other reviews popover closes. */
      onLeave?: () => void;
    },
  ) => {
    const leaving = (go: ((sessionId: string) => void) | undefined) =>
      go &&
      (() => {
        opts.onLeave?.();
        go(s.id);
      });
    const phase = sends.get(s.id);
    return (
      <ReviewRow
        key={s.id}
        session={s}
        turn={turnOf(s)}
        unsent={s.origin === 'agent' || sessionIsReady(s, commentCounts) ? unsentIn(s) : null}
        busy={phase !== undefined}
        endBusy={phase === 'posting' || phase === 'ending'}
        onSend={() => void handleSendBatch(s)}
        onEnd={() => pressEnd(s)}
        onGoToQuestion={leaving(onJumpToAsk)}
        onOpenCritique={leaving(onOpenFocus)}
        onGoToSummary={leaving(onGoToSummary)}
        critiqueOpen={openDeckSessionId === s.id}
        summaryOpen={summarySessionId === s.id}
        compact={opts.compact}
        inline={opts.inline}
        leading={opts.leading}
        actionsInert={opts.actionsInert}
        onMenuOpenChange={opts.onMenuOpenChange}
      />
    );
  };

  if (layout === 'header') {
    // A live critique waits on the reader like a question does, and fully
    // answered it still waits: it needs its Send.
    const asked = (s: ReviewSession) => {
      const { why } = turnOf(s);
      return why === 'question' || why === 'critique';
    };
    const readersTurn = (s: ReviewSession) => turnOf(s).whose === 'reader';
    const { primary, others, heldEnded } = pickHeaderSessions(
      sessions,
      {
        asked,
        readersTurn,
        readyToSend: (s) => sessionIsReady(s, commentCounts) && readersTurn(s) && unsentIn(s) > 0,
      },
      {
        id: shownId,
        hold:
          rowHovered ||
          othersOpen ||
          menuOpen ||
          rowFocused ||
          askingEnd !== null ||
          unsavedEnds.length > 0 ||
          (shownId !== null && sends.has(shownId)),
      },
      activeFilePath,
    );
    const primaryId = primary?.id ?? null;
    shownReviewRef.current = primary
      ? {
          filePaths: primary.filePaths,
          needsReader: readersTurn(primary),
        }
      : null;
    // Remember what the row shows, so the next render can hold it.
    if (primaryId !== shownId) setShownId(primaryId);
    // The held review ended with the pointer on its row: whatever took its
    // place must not take the click meant for it.
    if (heldEnded && rowHovered && !rowInert) setRowInert(true);
    const othersWithQuestions = others.filter(asked).length;
    // The popover went with the last other review.
    if (others.length === 0 && othersOpen) setOthersOpen(false);
    const othersButton = others.length > 0 && (
      <OtherReviews
        count={others.length}
        withQuestions={othersWithQuestions}
        open={othersOpen}
        onOpenChange={setOthersOpen}
      >
        {others.map((s) =>
          renderRow(s, { compact: false, inline: false, onLeave: () => setOthersOpen(false) }),
        )}
      </OtherReviews>
    );
    const row = (
      <div
        ref={headerRowRef}
        data-testid="review-banner"
        className="relative min-w-0 flex-1 flex items-center text-content"
        onPointerEnter={() => setRowHovered(true)}
        onPointerLeave={() => {
          setRowHovered(false);
          setRowInert(false);
          pressingRef.current = false;
        }}
        onPointerDownCapture={() => (pressingRef.current = true)}
        onPointerUpCapture={() => (pressingRef.current = false)}
        onFocus={() => setRowFocused(!pressingRef.current)}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setRowFocused(false);
        }}
      >
        {primary &&
          renderRow(primary, {
            compact,
            inline: true,
            leading: othersButton,
            actionsInert: rowInert || (heldEnded && rowHovered),
            onMenuOpenChange: setMenuOpen,
          })}
      </div>
    );
    // Beside the row, not in it: a pointer over a dialog is not over the row,
    // which would go on holding, and then take no clicks, once it closes.
    return (
      <>
        {row}
        {dialogs}
      </>
    );
  }

  return (
    <div
      className="sticky top-0 z-40 border-b border-border bg-surface-secondary px-4 py-2 text-content"
      data-testid="review-banner"
    >
      {sessions.map((s) => renderRow(s, { compact, inline: false }))}
      {dialogs}
    </div>
  );
}
