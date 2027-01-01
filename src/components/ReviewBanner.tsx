import { useCallback, useState, useEffect, useLayoutEffect, useRef } from 'react';
import { getPathBasename } from '../lib/path-utils';
import { buildAddressCommentsPrompt } from '../lib/agent-prompts';
import { isCommentSent, sentInSession, standingKeys } from '../lib/answered-comments';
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
import type { ReviewFile } from '../lib/elsewhere-in-review';

interface ReviewBannerProps {
  sessions: ReviewSession[];
  /** The reader's open comments in each file whose text this page has. */
  commentCounts: Map<string, number>;
  /** Files opening here that this page does not have the text of yet. */
  loadingFiles?: ReadonlySet<string>;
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
  /**
   * The review ended; `ended` is it as it closed, with what the end delivered.
   * Its buttons stay off until this resolves, as with `onBatchSent`.
   */
  onResolved: (ended?: ReviewSession) => void | Promise<void>;
  /**
   * Called after a send that leaves the review open. Resolves once `sessions`
   * says what it has sent: until then its buttons stay off, so what just went
   * out is never on offer again.
   */
  onBatchSent?: () => void | Promise<void>;
  /** Comments the reader wants sent without waiting for the others, the oldest first. */
  sendNow?: readonly SendNow[];
  /** Changes that list: one being seen to is off it, and back on it if its review does not end. */
  changeSendNow?: (change: (list: readonly SendNow[]) => readonly SendNow[]) => void;
  /** Optional toast callback for brief confirmation and error messages. */
  showToast?: ShowToast;
  /** Comment IDs grouped by file path. */
  commentIdsByFile: Map<string, string[]>;
  /**
   * How each open comment stands (`standingKeys`), by file. A sent comment is
   * pending again for a key not yet recorded as sent: a new wording, a reply, a
   * reopening.
   */
  commentStanding?: StandingByFile;
  /** Count of agent questions awaiting a reply, per session id. */
  pendingAskCountsBySession?: Map<string, number>;
  /** The files those questions are in, for a session with none of them in the file on screen. */
  askFilesBySession?: Map<string, readonly string[]>;
  /** Scroll/focus the session's first pending agent question. */
  onJumpToAsk?: (sessionId: string) => void;
  /** Total and answered decision-marker counts per session, for a pending focus deck. */
  decisionCountsBySession?: Map<string, DecisionCounts>;
  /** Enter Focus on the session's deck. */
  onOpenFocus?: (sessionId: string) => void;
  /** Open Focus on the session's deck, on its summary: the one place a deck is sent from. */
  onGoToSummary?: (sessionId: string) => void;
  /** A review's files with their open comments, which the header's row lists. */
  filesOf?: (session: ReviewSession) => readonly ReviewFile[];
  /** Go to a file of the review, opening it if no tab has it. */
  onOpenFile?: (path: string) => void;
  /** The file the reader has open: its review takes the header's row. */
  activeFilePath?: string | null;
  /** The session whose deck is open in Focus right now, if any. */
  openDeckSessionId?: string | null;
  /** The session whose deck shows its summary, with a Send of its own on it. */
  summarySessionId?: string | null;
  /**
   * Moves the actions beside each row's primary one into a "More review
   * actions" menu.
   */
  compact?: boolean;
  /**
   * Told which review the row shows, and whether it is the
   * reader's turn on it (see `reviewTurn`). Null once no review is shown.
   */
  onShownChange?: (shown: ShownReview | null) => void;
}

/** One comment to send right away, and the review whose agent it was written for. */
export interface SendNow {
  sessionId: string;
  path: string;
  id: string;
}
const NO_SEND_NOW: readonly SendNow[] = [];

/** The review the header row shows (see `onShownChange`). */
export interface ShownReview {
  id: string;
  filePaths: string[];
  needsReader: boolean;
}

type Standing = ReadonlyMap<string, readonly string[]>;
type StandingByFile = ReadonlyMap<string, Standing>;
/**
 * A comment to send, with how it stands in its file. The server records the
 * keys (as `replyIds`), so it is not offered again as long as it stands so.
 */
interface Unsent {
  id: string;
  path: string;
  keys: readonly string[];
}
const NO_KEYS: Standing = new Map();
const NO_STANDING: StandingByFile = new Map();
const NO_FILES: ReadonlySet<string> = new Set();

// While a file of the session is opening, the count is not the last word, so
// the row holds its Send. A file with no tab here is not waited for: the reader
// may have closed it, and what they wrote in the others can go (#511).
function sessionIsReady(s: ReviewSession, loadingFiles: ReadonlySet<string>): boolean {
  return !s.filePaths.some((p) => loadingFiles.has(p));
}

/** The session's files this page has no text of (closed, opening, failed): it cannot see their comments. */
function unopenedFiles(s: ReviewSession, commentCounts: Map<string, number>): string[] {
  return s.filePaths.filter((p) => !commentCounts.has(p));
}

// The session's comments that still need to go out. A comment is unsent until
// it is sent; a sent one counts as unsent again only when it has changed since:
// reworded, reopened, or with a reply from the reviewer that has not gone out.
// Judging by what changed rather than by "the agent has not answered yet" keeps
// a comment from being offered again while the agent is still working on it.
function unsentComments(
  s: ReviewSession,
  commentIdsByFile: ReadonlyMap<string, readonly string[]>,
  standing: StandingByFile,
): Unsent[] {
  const sent = [sentInSession(s)];
  return s.filePaths.flatMap((file) => {
    const inFile = standing.get(file) ?? NO_KEYS;
    return (commentIdsByFile.get(file) ?? [])
      .filter((id) => !isCommentSent(id, sent, inFile))
      .map((id) => ({ id, path: file, keys: inFile.get(id) ?? [] }));
  });
}

/** The deleted files that hold some of these. */
const deletedWith = (unsent: readonly Unsent[], { deleted }: PreparedSend) =>
  deleted.filter((path) => unsent.some((c) => c.path === path));

/** The server puts an end off while the agent is writing to a file. */
const endedMessage = (done: boolean) => (done ? 'Review ended' : 'Ending the review');

const countComments = (n: number) => `${n} comment${n === 1 ? '' : 's'}`;

const NOTHING_TO_PREPARE: PreparedSend = {
  unsaved: [],
  deleted: [],
  onDisk: new Map(),
  commit: () => {},
};

const nameFiles = (files: readonly string[]) =>
  new Intl.ListFormat('en').format(files.map(getPathBasename));
const wereDeleted = (files: readonly string[]) =>
  files.length === 1 ? 'was deleted' : 'were deleted';
const nothingSentMessage = (deleted: readonly string[]) =>
  `${nameFiles(deleted)} ${wereDeleted(deleted)}, so nothing was sent.`;

/** An end the reader has to confirm, since files of the review didn't save. */
interface UnsavedEnd {
  sessionId: string;
  /** All of them: End anyway goes ahead without these and no others. */
  files: readonly string[];
  /** Whether that is because they were all deleted. */
  deleted: boolean;
  send: boolean;
}

/** One click's hold on a session's sends (see `claimsRef`). */
interface Claim {
  waitingForSaves: boolean;
  ends: boolean;
  /** The one comment this is for. */
  now?: SendNow;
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
  loadingFiles = NO_FILES,
  onHandoffSuccess,
  prepareSend,
  onResolved,
  onBatchSent,
  sendNow = NO_SEND_NOW,
  changeSendNow,
  showToast,
  commentIdsByFile,
  commentStanding = NO_STANDING,
  pendingAskCountsBySession,
  askFilesBySession,
  onJumpToAsk,
  decisionCountsBySession,
  onOpenFocus,
  onGoToSummary,
  filesOf,
  onOpenFile,
  activeFilePath = null,
  openDeckSessionId,
  summarySessionId,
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
  // The row also holds while the Other reviews popover, or its More review
  // actions or files menu, is open, or keyboard focus is inside it: a re-rank would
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
    const key = shown ? [shown.needsReader, shown.id, ...shown.filePaths].join('\n') : '';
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
    async (
      s: ReviewSession,
      own: Claim,
      { atMostMs, filePaths = s.filePaths }: { atMostMs?: number; filePaths?: string[] } = {},
    ): Promise<PreparedSend | null> => {
      if (!prepareSend) return NOTHING_TO_PREPARE;
      own.waitingForSaves = true;
      if (!own.ends) showSend(s.id, 'saving');
      const prepared = await (atMostMs === undefined
        ? prepareSend(filePaths)
        : prepareSend(filePaths, atMostMs));
      own.waitingForSaves = false;
      if (claimsRef.current.get(s.id) !== own) return null;
      if (!own.ends) showSend(s.id, 'posting');
      return prepared;
    },
    [prepareSend, showSend],
  );
  /** Whether nothing should go after all, saying why if that is not known yet. */
  const isStopped = useCallback(
    ({ stopped }: PreparedSend): boolean => {
      if (stopped) showToast?.(stopped, 'error');
      return stopped !== undefined;
    },
    [showToast],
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
    (
      s: ReviewSession,
      ids: string[],
      stayingOpen: boolean,
      filePaths: string[] = s.filePaths,
    ): string => {
      return buildAddressCommentsPrompt({
        filePaths,
        commentCounts,
        enableResolve: s.enableResolve,
        commentIds: ids,
        askSessionId: stayingOpen ? s.id : undefined,
      });
    },
    [commentCounts],
  );

  /** Hands `unsent` to the agent of a claimed review, and says how that went. */
  const postBatch = useCallback(
    async (
      s: ReviewSession,
      unsent: readonly Unsent[],
      commit: (sentIds: readonly string[], queued: boolean) => void,
      filePaths?: string[],
      /** Deleted files whose comments stay behind. */
      without: readonly string[] = [],
    ) => {
      const unsentIds = unsent.map((c) => c.id);
      const prompt = buildPromptForSession(s, unsentIds, true, filePaths);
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
            replyIds: unsent.flatMap((c) => c.keys),
            commentCounts: commentCountsForSession,
            filePaths,
          }),
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'network error';
        showToast?.(`Batch send failed: ${message}`, 'error');
        // Only the answer may have been lost: what did go out is not on offer again.
        await onBatchSent?.();
        return;
      }
      if (!res.ok) {
        const detail = await readErrorMessage(res);
        showToast?.(`Batch send failed: ${detail}`, 'error');
        return;
      }
      const data = (await res.json()) as { queued?: boolean };
      commit(unsentIds, data.queued === true);
      onHandoffSuccess?.(s);
      const sent = countComments(unsentIds.length);
      const stayed =
        without.length > 0 && `Not those in ${nameFiles(without)}, which ${wereDeleted(without)}.`;
      const went = data.queued
        ? `Sent ${sent}. ${s.author ?? 'The agent'} gets ${unsentIds.length === 1 ? 'it' : 'them'} on coming back.`
        : `Sent ${sent} to ${agentName(s)}`;
      showToast?.(
        stayed ? `${went}${data.queued ? '' : '.'} ${stayed}` : went,
        stayed ? 'info' : 'success',
      );
      await onBatchSent?.();
    },
    [buildPromptForSession, commentCounts, onHandoffSuccess, onBatchSent, showToast],
  );

  const handleSendBatch = useCallback(
    async (s: ReviewSession) => {
      const unsent = unsentComments(s, commentIdsByFile, commentStanding);
      if (unsent.length === 0) return;
      const own = claim(s.id, false);
      if (!own) return;
      try {
        const prepared = await waitForSaves(s, own);
        if (!prepared || isStopped(prepared)) return;
        const { deleted } = prepared;
        const unsaved = prepared.unsaved.find((path) => !deleted.includes(path));
        if (unsaved !== undefined) {
          showToast?.(didntSaveMessage(unsaved), 'error');
          return;
        }
        const without = deletedWith(unsent, prepared);
        const going = unsent.filter((c) => !without.includes(c.path));
        if (going.length === 0) {
          showToast?.(nothingSentMessage(without), 'error');
          return;
        }
        const there = s.filePaths.filter((path) => !deleted.includes(path));
        await postBatch(s, going, prepared.commit, deleted.length > 0 ? there : undefined, without);
      } finally {
        release(s.id, own);
      }
    },
    [
      claim,
      release,
      waitForSaves,
      isStopped,
      commentIdsByFile,
      commentStanding,
      postBatch,
      showToast,
    ],
  );

  const sendOneNow = useCallback(
    async (s: ReviewSession, one: SendNow) => {
      const own = claim(s.id, false);
      // Another send has the review: this is asked again once that is done.
      if (!own) return;
      own.now = one;
      changeSendNow?.((list) => list.filter((x) => x !== one));
      try {
        const prepared = await waitForSaves(s, own, { filePaths: [one.path] });
        if (!prepared || isStopped(prepared)) return;
        if (prepared.deleted.length > 0) {
          showToast?.(nothingSentMessage(prepared.deleted), 'error');
          return;
        }
        if (prepared.unsaved.length > 0) {
          showToast?.(didntSaveMessage(one.path), 'error');
          return;
        }
        // As the agent will find it. Gone, or out with the others meanwhile, is seen to.
        const inFile = prepared.onDisk.get(one.path) ?? [];
        const standing = standingKeys(inFile, one.path);
        const unsent = unsentComments(
          s,
          new Map([[one.path, inFile.filter((c) => c.id === one.id).map((c) => c.id)]]),
          new Map([[one.path, standing]]),
        );
        if (unsent.length === 0) return;
        await postBatch(
          s,
          unsent,
          (ids, queued) => prepared.commit(ids, queued, { keepReferences: true }),
          // Named by itself: a copy of the file in the review has a comment of the same id.
          [one.path],
        );
      } finally {
        release(s.id, own);
      }
    },
    [claim, release, waitForSaves, isStopped, postBatch, changeSendNow, showToast],
  );
  // Again after every send that ends (`sends`), for what had to wait for it.
  useEffect(() => {
    for (const one of sendNow) {
      const s = sessions.find((x) => x.id === one.sessionId);
      if (s && !sends.has(s.id)) void sendOneNow(s, one);
    }
  }, [sendNow, sessions, sends, sendOneNow]);

  // `send`: with the comments not sent yet, or leaving them in the file.
  // `endWithout`: the reader was told these files didn't save, and ends it all the same.
  const endOwnReview = useCallback(
    async (s: ReviewSession, send: boolean, endWithout: readonly string[]) => {
      const overtaken = claimsRef.current.get(s.id)?.now;
      const own = claim(s.id, true);
      if (!own) return;
      // What waited to go by itself goes with the end, or stays in the file with the rest.
      const waiting = sendNow.filter((x) => x.sessionId === s.id);
      changeSendNow?.((list) => list.filter((x) => !waiting.includes(x)));
      if (overtaken) waiting.unshift(overtaken);
      let isOver = false;
      let unsent = unsentComments(s, commentIdsByFile, commentStanding);
      try {
        // With nothing to send too: the reader may have edited the text, and
        // the agent goes back to work on these files either way.
        const prepared = await waitForSaves(s, own, { atMostMs: endSaveWait(endWithout) });
        if (!prepared) return;
        // Not what the reader asked to send: the review stays open for them to look.
        if (send && unsent.length > 0 && isStopped(prepared)) return;
        const { deleted } = prepared;
        const behind = send ? deletedWith(unsent, prepared) : [];
        const files = [...new Set([...prepared.unsaved, ...behind])];
        if (files.some((file) => !endWithout.includes(file))) {
          const areDeleted = files.every((file) => deleted.includes(file));
          askAboutUnsaved({ sessionId: s.id, files, deleted: areDeleted, send });
          return;
        }
        if (prepared.unsaved.length > 0) {
          // The agent finds only what is on disk: a comment that never got
          // there stays unsent, and so does a reply on one it already has.
          // So is one reworded or reopened, unless the file with it did save.
          const found = new Map<string, string[]>();
          const onDisk = new Map<string, Standing>();
          for (const [path, comments] of prepared.onDisk) {
            const saved = !prepared.unsaved.includes(path);
            const there = new Set(comments.map((c) => c.id));
            found.set(
              path,
              (commentIdsByFile.get(path) ?? []).filter((id) => there.has(id)),
            );
            const shown = commentStanding.get(path);
            onDisk.set(path, saved && shown ? shown : standingKeys(comments, path));
          }
          unsent = unsentComments(s, found, onDisk);
        }
        // A file that didn't save may be missing some, and one not open here
        // may hold some this page cannot see.
        const leftUnsent =
          (!send && unsent.length > 0) ||
          files.length > 0 ||
          unopenedFiles(s, commentCounts).length > 0;
        unsent = send ? unsent.filter((c) => !behind.includes(c.path)) : [];
        const unsentIds = unsent.map((c) => c.id);
        // A batch queued behind a busy agent is delivered with the finish, so
        // the server needs the counts to rebuild the prompt even when there
        // are no unsent ids of our own.
        const there =
          deleted.length > 0 ? s.filePaths.filter((path) => !deleted.includes(path)) : undefined;
        const body = {
          commentCounts: commentCountsRecord(s, commentCounts),
          filePaths: there,
          ...(leftUnsent ? { leftUnsent } : {}),
          ...(unsentIds.length > 0
            ? {
                prompt: buildPromptForSession(s, unsentIds, false, there),
                commentIds: unsentIds,
                replyIds: unsent.flatMap((c) => c.keys),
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
        isOver = true;
        // An end with nothing new hands nothing off, so the diff keeps
        // showing the agent's last round instead of resetting to now.
        // A queued batch's files were recorded when it was sent.
        const ended = await readEnded(res);
        // An end the server puts off can still lose to the agent cancelling,
        // so until it is done the comments stay on offer.
        const done = ended?.status === 'done';
        if (unsentIds.length > 0) {
          prepared.commit(unsentIds, !done);
          onHandoffSuccess?.(s);
        }
        const sent = countComments(unsentIds.length);
        showToast?.(
          unsentIds.length === 0
            ? endedMessage(done)
            : done
              ? `Sent ${sent} and ended the review`
              : `Sending ${sent} and ending the review`,
          'success',
        );
        await onResolved(ended);
      } finally {
        // It goes on, and so does what the reader wanted sent.
        if (!isOver && waiting.length > 0) changeSendNow?.((list) => [...waiting, ...list]);
        release(s.id, own);
      }
    },
    [
      buildPromptForSession,
      claim,
      release,
      waitForSaves,
      askAboutUnsaved,
      isStopped,
      commentIdsByFile,
      commentCounts,
      commentStanding,
      onHandoffSuccess,
      onResolved,
      changeSendNow,
      sendNow,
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
        const prepared = await waitForSaves(s, own, { atMostMs: endSaveWait(endWithout) });
        if (!prepared) return;
        const { deleted } = prepared;
        // It cannot read a deleted one, whatever the reader answered there.
        const files = [...new Set([...prepared.unsaved, ...deleted])];
        if (files.some((file) => !endWithout.includes(file))) {
          const areDeleted = files.every((file) => deleted.includes(file));
          askAboutUnsaved({ sessionId: s.id, files, deleted: areDeleted, send: false });
          return;
        }
        let res: Response;
        try {
          res = await fetch(`/api/review-sessions/${s.id}/agent-done`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            // The agent finds only what is on disk, and would take a reply
            // that never got there for no reply.
            ...(files.length > 0 ? { body: JSON.stringify({ leftUnsent: true }) } : {}),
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
        const ended = await readEnded(res);
        showToast?.(endedMessage(ended?.status === 'done'), 'success');
        await onResolved(ended);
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
    s.origin === 'agent' ? 0 : unsentComments(s, commentIdsByFile, commentStanding).length;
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
            (unsavedEnd.files.length === 1
              ? getPathBasename(unsavedEnd.files[0])
              : `${unsavedEnd.files.length} files`) +
            ` ${unsavedEnd.deleted ? wereDeleted(unsavedEnd.files) : "didn't save"}`
          }
          message={`If you end the review now, the agent won't see your latest changes to ${
            unsavedEnd.files.length === 1 ? 'this file' : nameFiles(unsavedEnd.files)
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
  // truncates; in the Other reviews popover a row may wrap.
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
        files={opts.inline ? filesOf?.(s) : undefined}
        activeFilePath={activeFilePath}
        onOpenFile={onOpenFile}
        askFiles={askFilesBySession?.get(s.id)}
        unsent={s.origin === 'agent' || sessionIsReady(s, loadingFiles) ? unsentIn(s) : null}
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
      readyToSend: (s) => sessionIsReady(s, loadingFiles) && readersTurn(s) && unsentIn(s) > 0,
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
        id: primary.id,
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
