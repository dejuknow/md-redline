import { useCallback, useState, useEffect, useLayoutEffect, useRef } from 'react';
import { getPathBasename } from '../lib/path-utils';
import { buildAddressCommentsPrompt } from '../lib/agent-prompts';
import { computeUserRepliedLast, isCommentSent } from '../lib/answered-comments';
import { pickHeaderSessions } from '../lib/header-session';
import { didntSaveMessage, type PreparedSend } from '../hooks/useHandoff';
import type { ReviewSession } from '../hooks/useReviewSession';
import type { ShowToast } from '../hooks/useToast';
import { ConfirmDialog } from './ConfirmDialog';
import { OtherReviews } from './ReviewHeaderMenus';
import { AgentSessionRow, PendingAskChip, SessionRow } from './ReviewRow';

/**
 * What this tab has just sent, before a session refresh reports it: comment
 * ids, and reply keys (`replyKey` in answered-comments.ts). Owned by the
 * parent, which also passes both to `onBatchSent`.
 */
export interface OptimisticSent {
  commentIds: ReadonlySet<string>;
  replyKeys: ReadonlySet<string>;
}

interface ReviewBannerProps {
  sessions: ReviewSession[];
  commentCounts: Map<string, number>;
  agentCommentCounts?: Map<string, number>;
  /** Called after a send that handed comments to the agent. */
  onHandoffSuccess?: (session: ReviewSession) => void;
  /**
   * Run at the click of anything that hands the files back to the agent (a
   * send, a finish, End review, a cancel), before it is posted: waits for any
   * write still out on them, and names a file that could not be saved. The
   * agent reads the files on disk, so it would miss the latest changes to that
   * one. Its commit is run once comments went out.
   */
  prepareSend?: (filePaths: string[]) => Promise<PreparedSend>;
  /** The review ended; `ended` is it as it closed, with what the end delivered. */
  onResolved: (ended?: ReviewSession) => void;
  /**
   * Called after a successful send (batch or send & finish) with the comment
   * IDs and reply keys that went out. The parent records them and hands them
   * back as `optimisticSent`, so what just went out reads as sent before the
   * next session refresh reports it.
   */
  onBatchSent?: (sentIds: string[], sentReplyKeys: string[]) => void;
  /** Sent ids and reply keys the parent has recorded ahead of the session. */
  optimisticSent?: OptimisticSent;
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
  decisionCountsBySession?: Map<string, { total: number; answered: number }>;
  /** Enter Focus on the session's deck. */
  onOpenFocus?: (sessionId: string) => void;
  /** Open Focus on the session's deck, on its summary: the one place a deck is sent from. */
  onReviewAndSend?: (sessionId: string) => void;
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
   * Moves each row's quiet and secondary actions into a "More review
   * actions" menu. The primary action and the pending-question jump stay out.
   */
  compact?: boolean;
  /**
   * Header layout only: told which review the row shows, and whether it needs
   * the reader now (an agent question, or a review waiting on their comments)
   * rather than waiting on the agent. Null once no review is shown.
   */
  onShownChange?: (shown: ShownReview | null) => void;
}

/** The review the header row shows (see `onShownChange`). */
export interface ShownReview {
  filePaths: string[];
  needsReader: boolean;
}

const NO_REPLIES: ReadonlyMap<string, string> = new Map();
const NO_OPTIMISTIC: OptimisticSent = { commentIds: new Set(), replyKeys: new Set() };
const NO_ASKS: Map<string, number> = new Map();

// A session is ready to send only when we have an authoritative comment count
// for every file it references. Tabs load asynchronously after `?review=<id>`
// opens them, and `commentCounts` is keyed by open tab paths. Without this
// guard, a click during the loading window would generate a "no changes,
// proceed" prompt using a zero count that is actually "not yet known."
function sessionIsReady(s: ReviewSession, commentCounts: Map<string, number>): boolean {
  return s.filePaths.every((p) => commentCounts.has(p));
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
  optimistic: OptimisticSent,
): string[] {
  const sentIds = new Set([...s.sentCommentIds, ...optimistic.commentIds]);
  const sentKeys = new Set([...(s.sentReplyIds ?? []), ...optimistic.replyKeys]);
  return s.filePaths
    .flatMap((p) => commentIdsByFile.get(p) ?? [])
    .filter((id) => !isCommentSent(id, sentIds, sentKeys, userRepliedLast));
}

const NOTHING_TO_PREPARE: PreparedSend = { unsaved: [], onDisk: [], commit: () => {} };

/** An end the reader has to confirm, since files of the review didn't save. */
interface UnsavedEnd {
  sessionId: string;
  /** All of them: End anyway goes ahead without these and no others. */
  files: readonly string[];
  kind: 'finish' | 'done';
}

/** One click's hold on a session's sends (see `claimsRef`). */
interface Claim {
  waitingForSaves: boolean;
}

/** Where a claimed send is: still waiting for saves, or past them. */
type SendPhase = 'saving' | 'posting';
const NO_SENDS: ReadonlyMap<string, SendPhase> = new Map();

/** How long Cancel review waits for saves before it goes ahead without them. */
const CANCEL_SAVE_WAIT_MS = 2_000;

// The reply keys a batch carries: the last reply of each thread being sent
// that has one. The server records them (as `replyIds`) so the thread is not
// offered again for the same reply text.
function replyKeysFor(ids: string[], userRepliedLast: ReadonlyMap<string, string>): string[] {
  return ids.flatMap((id) => userRepliedLast.get(id) ?? []);
}

// Per-file comment counts for a session's files, in the shape /batch and
// /finish accept. The server uses them to rebuild an accurate prompt when a
// queued batch is delivered (merged with other queued batches, or with the
// finishing send).
function commentCountsRecord(
  s: ReviewSession,
  commentCounts: Map<string, number>,
): Record<string, number> {
  const record: Record<string, number> = {};
  for (const p of s.filePaths) {
    record[p] = commentCounts.get(p) ?? 0;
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
  agentCommentCounts,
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
  onReviewAndSend,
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
  // buttons keep working meanwhile. Cancel can take the claim over from a send
  // still waiting for saves (`waitForSaves`), so each send only acts on, and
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
  const claim = useCallback(
    (id: string): Claim => {
      const own: Claim = { waitingForSaves: false };
      claimsRef.current.set(id, own);
      showSend(id, 'posting');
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
  /** `prepareSend` for a claimed send: null when Cancel took over meanwhile. */
  const waitForSaves = useCallback(
    async (s: ReviewSession, own: Claim): Promise<PreparedSend | null> => {
      if (!prepareSend) return NOTHING_TO_PREPARE;
      own.waitingForSaves = true;
      showSend(s.id, 'saving');
      const prepared = await prepareSend(s.filePaths);
      own.waitingForSaves = false;
      if (claimsRef.current.get(s.id) !== own) return null;
      showSend(s.id, 'posting');
      return prepared;
    },
    [prepareSend, showSend],
  );
  // Ending a review whose file won't save is the reader's call: the review
  // would otherwise be stuck open behind a save that may never land.
  const [unsavedEnd, setUnsavedEnd] = useState<UnsavedEnd | null>(null);
  const keepReviewing = useCallback(() => setUnsavedEnd(null), []);
  // `stayingOpen` is false for Send & finish: the session closes with that
  // send, so the prompt must not offer mdr_ask on it.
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
      if (unsentIds.length === 0 || claimsRef.current.has(s.id)) return;
      const own = claim(s.id);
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
        onBatchSent?.(unsentIds, replyKeys);
        if (data.queued) {
          showToast?.(
            `Queued ${unsentIds.length} comment${unsentIds.length === 1 ? '' : 's'}: will send after your reply`,
            'success',
          );
        } else {
          showToast?.(
            `Sent ${unsentIds.length} comment${unsentIds.length === 1 ? '' : 's'} to agent`,
            'success',
          );
        }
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

  // `endAnyway`: the reader was told a file didn't save, and ends it all the same.
  const handleSendAndFinish = useCallback(
    async (s: ReviewSession, endWithout: readonly string[] = []) => {
      if (claimsRef.current.has(s.id)) return;
      const own = claim(s.id);
      let unsentIds = unsentCommentIds(s, commentIdsByFile, userRepliedLast, optimisticSent);
      let repliedLast = userRepliedLast;
      try {
        // With nothing to send too: the reader may have edited the text, and
        // the agent goes back to work on these files either way.
        const prepared = await waitForSaves(s, own);
        if (!prepared) return;
        if (prepared.unsaved.some((file) => !endWithout.includes(file))) {
          setUnsavedEnd({ sessionId: s.id, files: prepared.unsaved, kind: 'finish' });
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
        const replyKeys = replyKeysFor(unsentIds, repliedLast);
        // A batch queued behind a busy agent is delivered with the finish, so
        // the server needs the counts to rebuild the prompt even when there
        // are no unsent ids of our own.
        const commentCountsForSession = commentCountsRecord(s, commentCounts);
        const body =
          unsentIds.length > 0
            ? {
                prompt: buildPromptForSession(s, unsentIds, false),
                commentIds: unsentIds,
                replyIds: replyKeys,
                commentCounts: commentCountsForSession,
              }
            : { commentCounts: commentCountsForSession };
        let res: Response;
        try {
          res = await fetch(`/api/review-sessions/${s.id}/finish`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : 'network error';
          showToast?.(`Finish failed: ${message}`, 'error');
          return;
        }
        if (!res.ok) {
          const detail = await readErrorMessage(res);
          showToast?.(`Finish failed: ${detail}`, 'error');
          return;
        }
        // A finish with nothing new hands nothing off, so the diff keeps
        // showing the agent's last round instead of resetting to now.
        // A queued batch's files were recorded when it was sent.
        const ended = await readEnded(res);
        if (unsentIds.length > 0) {
          // An end the server puts off can still lose to a cancel from another
          // window, so until it is done the comments stay on offer.
          prepared.commit(unsentIds, ended?.status !== 'done');
          onHandoffSuccess?.(s);
          onBatchSent?.(unsentIds, replyKeys);
        }
        showToast?.('Review finished and sent to agent', 'success');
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

  const handleDone = useCallback(
    async (s: ReviewSession, endWithout: readonly string[] = []) => {
      if (claimsRef.current.has(s.id)) return;
      const own = claim(s.id);
      try {
        // Replies, verdicts and edits reach the agent through the file.
        const prepared = await waitForSaves(s, own);
        if (!prepared) return;
        if (prepared.unsaved.some((file) => !endWithout.includes(file))) {
          setUnsavedEnd({ sessionId: s.id, files: prepared.unsaved, kind: 'done' });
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
        onResolved(await readEnded(res));
      } finally {
        release(s.id, own);
      }
    },
    [claim, release, waitForSaves, onResolved, showToast],
  );

  const handleCancel = useCallback(
    async (s: ReviewSession) => {
      const held = claimsRef.current.get(s.id);
      if (held && !held.waitingForSaves) return;
      // A send still waiting for saves gives way, and posts nothing.
      const own = claim(s.id);
      try {
        // Edits just typed still count, but this never refuses: it is the way
        // out of a review whose files can't be saved. So it says nothing about
        // a failed save either, which the file's own notice reports.
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          prepareSend?.(s.filePaths),
          new Promise((resolve) => (timer = setTimeout(resolve, CANCEL_SAVE_WAIT_MS))),
        ]);
        clearTimeout(timer);
        let res: Response;
        try {
          res = await fetch(`/api/review-sessions/${s.id}/abort`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : 'network error';
          showToast?.(`Cancel failed: ${message}`, 'error');
          return;
        }

        if (!res.ok) {
          const detail = await readErrorMessage(res);
          showToast?.(`Cancel failed: ${detail}`, 'error');
          return;
        }

        showToast?.('Review cancelled', 'info');
        onResolved(await readEnded(res));
      } finally {
        release(s.id, own);
      }
    },
    [claim, release, prepareSend, onResolved, showToast],
  );

  if (sessions.length === 0) {
    // The row unmounts without a pointerleave, so the next review's row must
    // not start out held.
    if (rowHovered) setRowHovered(false);
    if (rowInert) setRowInert(false);
    if (othersOpen) setOthersOpen(false);
    return null;
  }

  const ending = unsavedEnd && sessions.find((s) => s.id === unsavedEnd.sessionId);
  // Outside the rows: one can sit in a popover that closes on a click outside it.
  const unsavedDialog = ending && (
    <ConfirmDialog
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
      onConfirm={() => {
        setUnsavedEnd(null);
        void (unsavedEnd.kind === 'finish' ? handleSendAndFinish : handleDone)(
          ending,
          unsavedEnd.files,
        );
      }}
      onCancel={keepReviewing}
    />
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
    const leaving =
      <A extends unknown[]>(fn: ((...args: A) => void) | undefined) =>
      (...args: A) => {
        opts.onLeave?.();
        fn?.(...args);
      };
    // Unified agent-reviewing row: covers both wait-mode (pending ask) and
    // fire-and-forget. Shape is always the same; only the status differs.
    if (s.origin === 'agent') {
      // Stored on the session by the server (#113), so it does not depend
      // on which files are open or whether the agent only replied.
      const agentName = s.author ?? 'Agent';
      const agentCommentCount = s.filePaths.reduce(
        (sum, p) => sum + (agentCommentCounts?.get(p) ?? 0),
        0,
      );
      return (
        <AgentSessionRow
          key={s.id}
          session={s}
          agentName={agentName}
          agentCommentCount={agentCommentCount}
          pendingAskCount={pendingAskCountsBySession?.get(s.id) ?? 0}
          decisions={decisionCountsBySession?.get(s.id)}
          busy={sends.has(s.id)}
          onDone={handleDone}
          onJumpToAsk={onJumpToAsk && leaving(onJumpToAsk)}
          onOpenFocus={onOpenFocus && leaving(onOpenFocus)}
          onReviewAndSend={onReviewAndSend && leaving(onReviewAndSend)}
          deckOpen={openDeckSessionId === s.id}
          summaryOpen={summarySessionId === s.id}
          compact={opts.compact}
          inline={opts.inline}
          leading={opts.leading}
          actionsInert={opts.actionsInert}
          onMenuOpenChange={opts.onMenuOpenChange}
        />
      );
    }

    const ready = sessionIsReady(s, commentCounts);
    const unsentIds = unsentCommentIds(s, commentIdsByFile, userRepliedLast, optimisticSent);
    const disabled = sends.has(s.id) || !ready;
    const userSessionAskCount = pendingAskCountsBySession?.get(s.id) ?? 0;
    return (
      <SessionRow
        key={s.id}
        compact={opts.compact}
        inline={opts.inline}
        leading={opts.leading}
        actionsInert={opts.actionsInert}
        onMenuOpenChange={opts.onMenuOpenChange}
        indicator={<span className="inline-block h-2 w-2 rounded-full bg-warning" aria-hidden />}
        status={
          <>
            <strong>Agent is waiting on your review</strong> of{' '}
            {s.filePaths.map((p, i) => (
              <span key={p}>
                {i > 0 && ', '}
                <code className="rounded bg-current/10 px-1">{getPathBasename(p)}</code>
              </span>
            ))}
            .
          </>
        }
        chip={
          userSessionAskCount > 0 && (
            <PendingAskChip
              count={userSessionAskCount}
              onJump={onJumpToAsk ? () => onJumpToAsk(s.id) : undefined}
            />
          )
        }
        quiet={{
          label: 'Cancel review',
          onClick: () => void handleCancel(s),
          disabled: sends.get(s.id) === 'posting',
        }}
        secondary={{
          label: !ready
            ? 'Loading\u2026'
            : unsentIds.length > 0
              ? `Send ${unsentIds.length} & finish`
              : 'Finish review',
          onClick: () => void handleSendAndFinish(s),
          disabled,
        }}
        primary={{
          label: s.waitingForAgent
            ? 'Waiting for agent\u2026'
            : !ready
              ? 'Loading\u2026'
              : `Send ${unsentIds.length} comment${unsentIds.length === 1 ? '' : 's'}`,
          onClick: () => void handleSendBatch(s),
          disabled: disabled || s.waitingForAgent || unsentIds.length === 0,
          title: s.waitingForAgent
            ? 'Agent is processing previous batch'
            : !ready
              ? 'Loading file contents\u2026'
              : unsentIds.length === 0
                ? 'No new comments to send'
                : undefined,
        }}
      />
    );
  };

  if (layout === 'header') {
    const asks = pendingAskCountsBySession ?? NO_ASKS;
    // A live critique deck waits on the reader like a question does, so its
    // review takes the row ahead of one that has only finished or sent.
    const waiting = new Map(asks);
    for (const [id, deck] of decisionCountsBySession ?? []) {
      // Fully answered still waits: it needs its Send.
      if (deck.total > 0) waiting.set(id, Math.max(waiting.get(id) ?? 0, 1));
    }
    const { primary, others, heldEnded } = pickHeaderSessions(
      sessions,
      waiting,
      (s) =>
        sessionIsReady(s, commentCounts) &&
        !s.waitingForAgent &&
        unsentCommentIds(s, commentIdsByFile, userRepliedLast, optimisticSent).length > 0,
      {
        id: shownId,
        hold:
          rowHovered ||
          othersOpen ||
          menuOpen ||
          rowFocused ||
          (shownId !== null && sends.has(shownId)),
      },
      activeFilePath,
    );
    const primaryId = primary?.id ?? null;
    shownReviewRef.current = primary
      ? {
          filePaths: primary.filePaths,
          needsReader:
            (asks.get(primary.id) ?? 0) > 0 ||
            (decisionCountsBySession?.get(primary.id)?.total ?? 0) > 0 ||
            (primary.origin !== 'agent' && !primary.waitingForAgent),
        }
      : null;
    // Remember what the row shows, so the next render can hold it.
    if (primaryId !== shownId) setShownId(primaryId);
    // The held review ended with the pointer on its row: whatever took its
    // place must not take the click meant for it.
    if (heldEnded && rowHovered && !rowInert) setRowInert(true);
    const othersWithQuestions = others.filter((s) => (waiting.get(s.id) ?? 0) > 0).length;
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
    return (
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
        {unsavedDialog}
      </div>
    );
  }

  return (
    <div
      className="sticky top-0 z-40 border-b border-border bg-surface-secondary px-4 py-2 text-content"
      data-testid="review-banner"
    >
      {sessions.map((s) => renderRow(s, { compact, inline: false }))}
      {unsavedDialog}
    </div>
  );
}
