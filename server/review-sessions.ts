import { randomUUID } from 'crypto';
import { statSync } from 'fs';
import { buildAddressCommentsPrompt } from '../src/lib/agent-prompts';
import {
  isNewKey,
  nameWording,
  sentInSession,
  subjectOf,
  toRevisit,
} from '../src/lib/answered-comments';
import { parseComments } from '../src/lib/comment-parser';
import { getEffectiveStatus, type CommentStatus } from '../src/types';
import { fileLockKey } from './file-lock-key';
import {
  mergeReaderEdit,
  textKeyOf,
  type ReaderEdit,
  type ToldEdit,
} from '../src/lib/reader-edits';

/**
 * The sent lists once `queue` is dropped undelivered. They list a batch from the
 * moment it is queued, so the browser stops offering it. A comment the agent was
 * given before, in another wording or from another file, stays listed.
 */
function sentWithoutQueue(
  sent: { sentCommentIds: string[]; sentReplyIds?: string[] },
  queue: { commentIds: string[]; replyIds?: string[] } | null,
): { sentCommentIds: string[]; sentReplyIds: string[] } {
  const comments = new Set(queue?.commentIds);
  const dropped = new Set(queue?.replyIds);
  const keys = (sent.sentReplyIds ?? []).filter((key) => !dropped.has(key));
  return {
    sentCommentIds: sent.sentCommentIds.filter((id) => !comments.has(id) || nameWording(keys, id)),
    sentReplyIds: keys,
  };
}

/** Whether two paths name one file on disk, just written under one of them. */
function isSameFile(a: string, b: string): boolean {
  try {
    const x = statSync(a, { bigint: true });
    const y = statSync(b, { bigint: true });
    return x.dev === y.dev && x.ino === y.ino;
  } catch {
    return false;
  }
}

/**
 * How long we keep a session alive without a heartbeat before assuming the
 * browser is gone. The browser UI heartbeats every 10s on the main thread.
 * Chrome throttles `setInterval` aggressively in backgrounded tabs, so a
 * tight (e.g. 30s) timeout silently kills sessions whenever the user tabs
 * away — the failure mode looks identical to "tab closed" from the server's
 * perspective even though the user is still there. The timeout is therefore
 * a crash-and-network-loss backstop, not a primary close detector. 30 min
 * is generous enough to ride out any realistic background-tab throttling.
 */
const HEARTBEAT_TIMEOUT_MS = 30 * 60_000;
/**
 * Longest agent name kept on a session, the cap `mdr baseline` uses. The name
 * goes to every open tab on every poll, so an overlong one is cut here.
 */
export const MAX_SESSION_AUTHOR_LEN = 64;

/**
 * Maximum age of `lastHeartbeatAt` before `findOpenSession` will refuse to
 * dedupe to it. Without this gate, a crash-leaked session can sit in the
 * "open" pool for up to HEARTBEAT_TIMEOUT_MS, and a fresh
 * `mdr_request_review` for the same files would attach to it instead of
 * creating a new one.
 *
 * 5 minutes is well above the client's 10s heartbeat cadence (so live
 * sessions always pass, even when Chrome throttles background tabs to ~1
 * heartbeat per minute) and well below HEARTBEAT_TIMEOUT_MS. Set high
 * enough to accommodate agents that batch their work across multiple
 * `mdr_comment` tool calls separated by minutes of LLM thinking time.
 */
const FIND_OPEN_FRESHNESS_MS = 5 * 60_000;

/**
 * How long a settled ask's result stays for a request that comes back for it,
 * and how long the page can still ask for a review that has ended. Those come
 * back within moments; the agent's own /wait has much longer, see below.
 */
const TERMINAL_RETENTION_MS = 5 * 60_000;

/**
 * How long an ended review waits for its agent. The end can carry the
 * reader's last comments, which the page shows as sent, and an agent at work
 * on an earlier batch only comes back for them when it is through (#527).
 */
const ENDED_REVIEW_RETENTION_MS = 24 * 60 * 60_000;

/**
 * How long to wait before auto-clearing waitingForAgent. If the agent
 * doesn't call mdr_continue_review within this window, the user gets
 * unblocked to send another batch or finish the review.
 */
const WAITING_FOR_AGENT_TIMEOUT_MS = 60_000;

/**
 * How long an agent session can exist without posting any comments before
 * it is considered silent and aborted. 5 minutes is generous enough to
 * accommodate slow LLM tool calls while still giving users timely feedback
 * if the agent hangs.
 */
const AGENT_SILENT_TIMEOUT_MS = 5 * 60 * 1000;

/** The comments resolved in `next` that were not in `previous`. */
export function newlyResolved(previous: string, next: string): Set<string> {
  const resolvedIn = (text: string) =>
    parseComments(text)
      .comments.filter((c) => getEffectiveStatus(c) === 'resolved')
      .map((c) => c.id);
  const before = new Set(resolvedIn(previous));
  return new Set(resolvedIn(next).filter((id) => !before.has(id)));
}

/** A saved counter, or 0 for one that is missing or not a non-negative integer. */
function countOrZero(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : 0;
}

/**
 * `editedFiles` names the files whose text the reader changed themselves since
 * the agent last heard from this review; absent when there are none.
 * `leftUnsent` is set when the reader may have written comments the agent did
 * not get: they ended without sending some, or with a file that did not save or
 * was not open on the page.
 */
export type ReviewResult = (
  | { status: 'batch'; prompt: string; commentIds: string[] }
  | { status: 'done'; prompt?: string; leftUnsent?: true }
  | { status: 'aborted'; reason: 'user_cancelled' | 'browser_disconnected' | 'agent_silent' }
) & { editedFiles?: string[] };

export interface AskQuestion {
  commentId: string;
  filePath: string;
  anchor: string;
  text: string;
  contextBefore?: string;
  contextAfter?: string;
  /**
   * Set when the question was asked on an existing thread (mdr_ask with a
   * commentId): the id of the agent reply the server appended as the
   * question. It is the ask's ownership token. Only replies after it that are
   * not the agent's answer the question, and the ask's end touches the
   * marker's flags only while this reply is still on it. Such a marker is
   * never deleted by an ask path.
   */
  afterReplyId?: string;
  /**
   * The marker's `sessionId` before the question took it, put back when the
   * ask ends without an answer. Absent when the marker had none.
   */
  prevSessionId?: string;
  /**
   * Set when the question reopened a resolved thread: the marker's `status`
   * and `resolved` before that, put back when the ask ends with no reader
   * reply after the question. A thread the reader answered stays open.
   */
  reopenedFrom?: ReopenedFrom;
}

/** A thread's resolution fields from before a question reopened it. */
export interface ReopenedFrom {
  status?: CommentStatus;
  resolved?: boolean;
}

/**
 * Reasons for a no_reply ask result.
 * - released: the agent cancelled its own mdr_ask tool call (cancelListener
 *   in handleAskToolCall fires releaseAsk on signal abort). No user-facing
 *   "Release agent" button exists today — this is exclusively an agent-side
 *   cancel signal.
 * - tab_closed: browser disconnected before user replied
 * - cancelled: user explicitly cancelled the review
 * - done_without_reply: user clicked Done on the agent banner while an ask
 *   was pending (they ended the session intentionally without replying)
 * - timeout: reserved for future session-timeout mechanism (not yet emitted)
 * - agent_silent: agent session created but no comments posted in time (see Task 16, not yet emitted)
 * - send_state_lost: after a restart, a deck's markers were already compacted
 *   (written as sent) but the saved state had no stored result for it, so
 *   whether the agent got it is unknown and nothing can be replayed
 * - file_untrusted: the server restarted trusting fewer folders, and a question
 *   sits in a file outside them, so the server may no longer read or clear it
 *   (#255). Set only by restoreState.
 */
export type AskNoReplyReason =
  | 'released'
  | 'tab_closed'
  | 'cancelled'
  | 'done_without_reply'
  | 'timeout'
  | 'agent_silent'
  | 'send_state_lost'
  | 'file_untrusted';

export type AskKind = 'ask' | 'focus';

export type DecidedVerdict =
  | { option: number; label: string }
  | { discuss: true }
  | { own: true }
  | { skipped: true; reason?: 'removed' };

export interface DecidedDecision {
  commentId: string;
  question: string;
  verdict: DecidedVerdict;
  note?: string;
  /**
   * Present when the decision carried a `suggested` option: whether the reader
   * picked it. Compared by index, since the reader saw that card's options.
   */
  matchesSuggestion?: boolean;
}

/**
 * A comment the reader left in the deck's file while deciding, carried to the
 * agent with the deck so it does not wait for an ordinary Send.
 */
export interface CarriedComment {
  commentId: string;
  anchor: string;
  text: string;
  /** The reader's own reply texts on it, oldest first. */
  replies: string[];
  /** No earlier answer of the agent's settles it (`toRevisit`). */
  revisit?: true;
}

export type DecidedResult = {
  status: 'decided';
  decisions: DecidedDecision[];
  /** Absent on a result saved before comments were carried. */
  comments?: CarriedComment[];
};

/** `editedFiles` as on ReviewResult. */
export type AskResult = (
  | {
      status: 'reply';
      replies: Array<{ questionIndex: number; text: string }>;
      totalQuestions: number;
    }
  | DecidedResult
  | { status: 'no_reply'; reason: AskNoReplyReason }
) & { editedFiles?: string[] };

/**
 * What a deck send commits to, stored on the ask (and saved) before the file
 * is written, so a restart between the write and the settle replays exactly
 * this result. `sentCommentIds` and `sentReplyIds` are what the send marks as
 * sent for the carried comments (see recordSent).
 */
export interface SendRecord {
  result: DecidedResult;
  sentAt: string;
  sentCommentIds: string[];
  sentReplyIds: string[];
}

/** The last deck this session sent, for the banner's post-send row. */
export interface LastDeck {
  sentAt: string;
  decided: number;
  skipped: number;
}

/**
 * What the reader last gave the agent in a review, and when: the comments of a
 * Send, the decisions of a critique, the answers to an mdr_ask.
 */
export interface LastGiven {
  what: 'comments' | 'decisions' | 'answers';
  count: number;
  at: string;
}

/**
 * What the agent has posted into a review since the reader last gave it
 * something, its questions and critiques aside.
 */
export interface AgentPosted {
  comments: number;
  replies: number;
  /** When the last of its comments came, or of its replies while there are only those. */
  at: string | null;
}

const nothingPosted = (): AgentPosted => ({ comments: 0, replies: 0, at: null });

export interface PendingAsk {
  askId: string;
  sessionId: string;
  /**
   * 'ask' resolves when the user replies inline (file-save sweep) or ends the
   * review. 'focus' is a deck of decisions: verdicts land on disk as the user
   * works, and only the explicit /decisions/send resolves it.
   */
  kind: AskKind;
  questions: AskQuestion[];
  /**
   * ISO time the ask took the session's ask slot: the reservation time for a
   * deck, the addAsk time otherwise. Saved with the ask. One saved before
   * this existed is given the restore time.
   */
  createdAt: string;
}

/**
 * The session's single ask slot, taken before anything is written so a deck
 * (or any ask) can be written and registered as one unit. See
 * ReviewSessionStore.reserveAsk.
 */
export interface AskReservation {
  readonly sessionId: string;
  /** ISO time the slot was taken; becomes the ask's createdAt. */
  readonly createdAt: string;
  /**
   * Call under the file lock, once the write is certain to go ahead. False
   * means a close already won (the session is no longer open, or the
   * reservation ended): write nothing. True means closes are deferred from
   * here until commit or release, so the deck cannot be torn down halfway.
   */
  beginWrite(): boolean;
  /** Turn the reservation into the pending ask, then run any deferred close. */
  commit(questions: AskQuestion[], kind: AskKind): { askId: string };
  /** Free the slot (idempotent), then run any deferred close. */
  release(): void;
}

interface ReservationState {
  sessionId: string;
  createdAt: string;
  ended: boolean;
  releaseHold: (() => void) | null;
}

interface InternalPendingAsk extends PendingAsk {
  resolver: (result: AskResult) => void;
  waiter: Promise<AskResult>;
  /**
   * True from beginSend until the send settles or is cancelled. The ask stays
   * pending (a re-poll still parks on it) and the session's closes are held.
   */
  sending: boolean;
  /** Releases the close hold beginSend took; null when not sending. */
  sendHold: (() => void) | null;
  /** Set under the file lock once the send is certain; see SendRecord. */
  sendRecord: SendRecord | null;
  /**
   * A release that arrived while sending. A release is a no-op then, since
   * the send may still deliver; if it fails instead, cancelSend honours this.
   */
  releaseRequested: boolean;
}

export type SessionOrigin = 'user' | 'agent';

/**
 * A question marker whose ask a restore closed as file_untrusted (#273). A
 * question asked on an existing thread also keeps what its release needs to
 * hand the thread back (see AskQuestion); records saved before these fields
 * existed have none and are released as plain questions.
 */
export type ClosedQuestion = Pick<
  AskQuestion,
  'commentId' | 'filePath' | 'afterReplyId' | 'prevSessionId' | 'reopenedFrom'
>;

/**
 * What handing a thread back takes once a question asked on it has ended: the
 * session that asked, its token, and what the question changed. See
 * AskQuestion.
 */
export type OwedHandBack = { sessionId: string } & Pick<
  AskQuestion,
  'afterReplyId' | 'prevSessionId' | 'reopenedFrom'
>;

export interface ReviewSession {
  id: string;
  filePaths: string[];
  enableResolve: boolean;
  origin: SessionOrigin;
  /**
   * Opaque caller identity used to scope dedupe. Two MCP server processes
   * (e.g. Claude and Codex reviewing the same file) send distinct clientIds
   * and get distinct sessions; without this they would merge into one
   * session and a single Done would resolve both agents' mdr_wait polls.
   */
  clientId?: string;
  createdAt: Date;
  lastHeartbeatAt: Date;
  /** ISO timestamp of the last time the agent posted comments. Null until the first batch. */
  lastAgentActivityAt: string | null;
  /**
   * The name the agent posts under, from the first batch that supplied one.
   * The banner reads it here rather than mining it back out of comment
   * markers, which missed reply-only sessions and files with no open tab
   * (#113).
   */
  author?: string;
  /**
   * When each file added after creation arrived (#117), ISO strings keyed by
   * path. A tab uses it to tell a file added after the tab loaded, which it
   * opens, from one that was already there, which it leaves alone.
   */
  fileAddedAt?: Record<string, string>;
  status: 'open' | 'done' | 'aborted';
  sentCommentIds: string[];
  /**
   * How the sent comments stood when they went out, newest last: the keys of
   * their wording and of the reviewer's last word on them (`standingKeys` in
   * src/lib/answered-comments.ts). A comment the agent already has stays sent
   * until one of its keys is not in here, so a change goes out once rather than
   * until the agent answers. Kept apart from sentCommentIds, which feeds the
   * agent's prompt verbatim.
   */
  sentReplyIds: string[];
  waitingForAgent: boolean;
  /**
   * How many rounds of work the agent has finished and handed back to the
   * reader: on a user-origin session, each time the agent comes back for the
   * next batch after working on one; on an agent-origin session, each time it
   * starts waiting (mdr_wait) after posting. The desktop app's notifications
   * watch it go up (#244). `waitingForAgent` cannot stand in: the sweep clears
   * it after 60s whether or not the agent is back.
   */
  agentRounds: number;
  /**
   * A batch the reviewer sent while the agent was busy is waiting to go out.
   * A finish folds it into the final prompt. The page no longer reads this (it
   * waits for saves on every finish); one loaded before an update still does.
   */
  hasQueuedBatch: boolean;
  /**
   * The comments of that batch the agent is to look at again although it finished
   * them; absent without any. The page opens no comment again that is here (#531).
   */
  queuedRevisitIds?: string[];
  /** The last deck this session sent; absent until one is. */
  lastDeck?: LastDeck;
  /**
   * The agent has stopped to wait for the reader: it has asked for them again
   * since they last gave it something. On a user-origin session, also:
   * nothing the reader sent is still out with it. On an agent-origin one: it
   * has started waiting (mdr_wait) since it last posted, so an agent that never
   * waits never sets it. A pending question or critique is not counted, since
   * the page reads those from the file.
   */
  agentWaiting: boolean;
  /**
   * The questions of a pending mdr_ask, for the files the page has no tab open
   * on: it reads the others from the file. Critiques have a list of their own.
   */
  openQuestions: Array<Pick<AskQuestion, 'commentId' | 'filePath'>>;
  /** Absent until the reader has given the agent something here. */
  lastGiven?: LastGiven;
  agentPosted: AgentPosted;
  /**
   * What the agent was last told of the reader's edits to each file, by path;
   * absent until it is. The page clears its own record of those edits by it
   * (src/lib/handed-off.ts).
   */
  toldEdits?: Record<string, ToldEdit>;
}

/**
 * Disambiguates why an agent-origin session ended, and why a terminal
 * user-origin session's ReviewResult waiter resolved the way it did (see
 * InternalSession.terminalReason for the per-value meaning). Named and
 * exported so PersistedSession can carry the same value across a restart.
 */
export type SessionTerminalReason =
  | 'done'
  | 'finished'
  | 'user_cancelled'
  | 'browser_disconnected'
  | 'agent_silent'
  | null;

// hasQueuedBatch, queuedRevisitIds, agentWaiting and openQuestions are derived in
// toPublic, never stored.
interface InternalSession extends Omit<
  ReviewSession,
  | 'lastAgentActivityAt'
  | 'hasQueuedBatch'
  | 'queuedRevisitIds'
  | 'agentWaiting'
  | 'openQuestions'
  | 'toldEdits'
> {
  /**
   * Question markers whose ask restoreState closed as file_untrusted (#273).
   * Their files could not be written then, so the expectsReply flag can still
   * be on disk, and the session is open, so the stranded-marker sweep would
   * keep it. The sweep clears them once it may read the file, and a later
   * restore clears them in the files it trusts.
   */
  closedQuestions: ClosedQuestion[];
  /**
   * User-origin: a batch went to the agent and it has not come back to /wait
   * since. Its return is what finishes a round (agentRounds).
   */
  awaitingAgentReturn: boolean;
  /**
   * The reader's answers or decisions went to the agent and it has not started
   * waiting since. They go back through the tool call that asked, which none of
   * the round bookkeeping sees, and are not a round of their own.
   */
  answersOut: boolean;
  /**
   * Agent posts so far (every recordAgentComments call), and how many there
   * had been when the last agent-origin round was counted. A round needs a
   * post after the last one, so mdr_wait's 90s re-polls do not count again.
   * Counts, not times: two posts in one millisecond are still two.
   */
  agentPostSeq: number;
  agentPostSeqAtRound: number;
  /** The files the session was created with, before any addFiles (#117). */
  originalFilePaths: string[];
  /**
   * The reader's own changes to the files' text, by path, that no batch or
   * answered ask has told the agent about yet. See recordReaderEdit.
   */
  readerEdits: Map<string, ReaderEdit>;
  /** See ReviewSession.toldEdits. Not saved: the page has read it long before a restart. */
  toldEdits: Map<string, ToldEdit>;
  resolver: (result: ReviewResult) => void;
  waiter: Promise<ReviewResult>;
  /**
   * Number of /wait requests currently parked on this session's waiter,
   * maintained by the route layer via beginWaitPark/endWaitPark. sendBatch
   * delivers directly only while this is > 0; otherwise the batch must be
   * queued. Resolving the waiter with nobody parked loses the batch:
   * sendBatch installs a fresh waiter immediately, so a poll arriving later
   * parks on the fresh one and the resolved result is unreachable. This is
   * not a theoretical race — the MCP client re-polls /wait?timeout=90, so
   * an unparked window opens every 90 seconds in normal operation.
   */
  parkedWaitCount: number;
  /** The ids of those requests that came with one (`beginWaitPark`). */
  parkedPolls: string[];
  /**
   * The last batch that went out, and the polls it answered. A poll that asks
   * again never got that answer: the connection dropped on the way (#506).
   */
  lastBatch: { polls: string[]; result: ReviewResult } | null;
  /** Set when the session transitions to a terminal state. Used for retention cleanup. */
  terminalAt: Date | null;
  /** When waitingForAgent was last set to true. Used for auto-clear timeout. */
  waitingForAgentSince: Date | null;
  /**
   * Batch queued while waitingForAgent was true. Delivered on the next agent
   * poll. We store the comment IDs + counts (not a prebuilt prompt) so that
   * if the user queues a SECOND batch on top of an already-queued one, we can
   * rebuild a single prompt from the union — concatenating prebuilt prompts
   * duplicates the system instructions and confuses the agent.
   */
  queuedBatch: {
    commentIds: string[];
    replyIds: string[];
    /** The ones among `commentIds` no earlier answer settles (`toRevisit`). */
    revisitIds: string[];
    commentCountsByPath: Map<string, number>;
    /** The files the comments are in, when the sender named them; else all of the review's. */
    filePaths?: string[];
  } | null;
  /**
   * Total number of comments posted by the agent to this session.
   * Used by gcSilentAgentSessions to distinguish sessions where the agent has
   * already started working (and should not be GC'd) from ones that are truly
   * silent.
   */
  agentCommentCount: number;
  /**
   * The last time the agent successfully posted comments. Distinct from
   * lastHeartbeatAt (which is bumped by browser heartbeats too). Used by the
   * UI to show a spinner while the agent is actively posting and a static dot
   * when idle.
   */
  lastAgentActivityAt: Date | null;
  /**
   * Set when the user clicks Done in the UI (POST /agent-done).
   * Used by waitForSessionDone to unblock mdr_wait.
   */
  sessionDoneAt: Date | null;
  /**
   * Disambiguates why an agent-origin session ended. Set whenever the session
   * resolves a parked mdr_wait poll:
   *   'done'                — user clicked Done (setSessionDone)
   *   'finished'            — /finish was called (user-batch flow on the same session)
   *   'user_cancelled'      — /abort by user
   *   'browser_disconnected' — heartbeat sweep aborted
   *   'agent_silent'        — gcSilentAgentSessions aborted
   * Null until a terminal handler runs.
   */
  terminalReason: SessionTerminalReason;
  /** Resolves the waitForSessionDone promise. */
  doneResolver: (() => void) | null;
  /** The promise mdr_wait polls on. */
  doneWaiter: Promise<void> | null;
  /**
   * The ReviewResult a terminal session's legacy waiter was resolved with,
   * captured at the same moment as the resolve call. Restoring a store after
   * a restart (#116) replays this into a freshly-resolved waiter, so an
   * agent whose /wait poll reconnects after the process comes back still
   * gets the final prompt or abort reason it would have gotten without the
   * restart. Null until a terminal path runs. Also set on agent-origin
   * sessions, which resolve the same legacy waiter for symmetry even though
   * no production route awaits it.
   */
  terminalResult: ReviewResult | null;
  /**
   * Milliseconds to add to this session's recorded activity time before
   * gcSilentAgentSessions compares it against AGENT_SILENT_TIMEOUT_MS. Set
   * once by restoreState, to the server's downtime (`now - savedAt`), for a
   * session that survived a restart; 0 for one created after boot, where the
   * shift would have no correct meaning. Shifting rather than resetting to
   * `now` means the outage itself never counts against the session, but
   * whatever idling had already happened before the crash still does: a
   * session already 3 minutes silent when the server went down only gets the
   * 2 minutes it had left after restore, not a fresh 5 (#116 follow-up).
   */
  livenessShiftMs: number;
}

export interface CreateSessionInput {
  filePaths: string[];
  enableResolve: boolean;
  origin?: SessionOrigin; // defaults to 'user'
  clientId?: string;
}

/**
 * The JSON-safe form of a session for the on-disk snapshot (#116): dates are
 * ISO strings and the queued-batch map is a [path, count][] array, since
 * neither Date nor Map survives JSON.stringify/parse. Every field a route or
 * tab can observe on a session is here (see the "Saved" table in the
 * session-persistence design doc), plus terminalResult, which a plain
 * ReviewSession never exposes.
 */
export interface PersistedSession {
  id: string;
  filePaths: string[];
  originalFilePaths: string[];
  fileAddedAt?: Record<string, string>;
  enableResolve: boolean;
  origin: SessionOrigin;
  clientId?: string;
  author?: string;
  createdAt: string;
  /**
   * ISO timestamp, saved so a restart can tell how stale a session already
   * was rather than treating every open session as freshly seen (#116
   * follow-up). See restoreState for how it is used on the way back in.
   */
  lastHeartbeatAt: string;
  lastAgentActivityAt: string | null;
  status: 'open' | 'done' | 'aborted';
  sentCommentIds: string[];
  /** Optional: files written before replies were tracked restore with none. */
  sentReplyIds?: string[];
  waitingForAgent: boolean;
  waitingForAgentSince: string | null;
  agentCommentCount: number;
  sessionDoneAt: string | null;
  terminalReason: SessionTerminalReason;
  terminalAt: string | null;
  terminalResult: ReviewResult | null;
  queuedBatch: {
    commentIds: string[];
    /** Optional: files written before it have none. */
    replyIds?: string[];
    /** Optional: files written before it have none. */
    revisitIds?: string[];
    commentCountsByPath: [string, number][];
    filePaths?: string[];
  } | null;
  /**
   * Downtime credit the silent-agent clock already carries from earlier
   * restarts. Saved so a second crash adds to it instead of dropping it,
   * which would count the first outage as silence. Optional: files written
   * before it existed restore with none.
   */
  livenessShiftMs?: number;
  /** Optional: absent until the session sends a deck. */
  lastDeck?: LastDeck;
  /** Optional: absent until the reader gives the agent something. */
  lastGiven?: LastGiven;
  /** Optional: files written before it restore with none. */
  agentPosted?: AgentPosted;
  /** Optional: files written before agent rounds were counted restore with 0 (#244). */
  agentRounds?: number;
  awaitingAgentReturn?: boolean;
  answersOut?: boolean;
  agentPostSeq?: number;
  agentPostSeqAtRound?: number;
  /** Optional: only written when a restore closed a question (#273). */
  closedQuestions?: ClosedQuestion[];
  /** Optional: only written while the agent has not heard of the reader's edits. */
  readerEdits?: [string, ReaderEdit][];
  /** Optional: only written once a batch answered a poll that has an id. */
  lastBatch?: { polls: string[]; result: ReviewResult };
}

/**
 * Everything session-persistence.ts writes to and reads from disk. Produced
 * by exportState() and consumed by restoreState(); the file on disk wraps
 * this with a version number and a savedAt timestamp that this module does
 * not need to know about.
 */
export interface PersistedStoreState {
  sessions: PersistedSession[];
  /**
   * `createdAt` is absent on a file saved before asks carried one. `sending`
   * and `sendResult` describe a deck send in flight when the state was saved;
   * restore keeps `sendResult` for reconcileRestoredSends and drops `sending`.
   */
  pendingAsks: Array<
    Omit<PendingAsk, 'createdAt'> & {
      createdAt?: string;
      sending?: boolean;
      sendResult?: SendRecord;
    }
  >;
  settledAsks: { askId: string; sessionId: string; result: AskResult; at: number }[];
}

export class ReviewSessionStore {
  private sessions = new Map<string, InternalSession>();
  private pendingAsks = new Map<string, InternalPendingAsk>();
  /** The ask slot taken before a write, one per session. See reserveAsk. */
  private reservations = new Map<string, ReservationState>();
  /**
   * Close deferral: while a session has a hold, every close path records the
   * close here instead of running it. The first close wins; a session only
   * closes once. See holdClose.
   */
  private closeHolds = new Map<
    string,
    {
      holds: number;
      queued: {
        reason: NonNullable<SessionTerminalReason>;
        run: () => unknown;
        /** Re-checked at replay and possibly dropped (silence, heartbeat expiry). */
        conditional: boolean;
      } | null;
    }
  >();
  private sweepHandle: ReturnType<typeof setInterval> | null = null;
  private onSessionAborted: ((sessionId: string, asks: PendingAsk[]) => void) | null = null;
  private onAsksClosedOnDone: ((sessionId: string, asks: PendingAsk[]) => void) | null = null;
  /** Notified after every method that changes state exportState() would save. */
  private onChange: (() => void) | null = null;
  /** Writes the saved state durably and rejects on failure. See setPersistNow. */
  private persistNowHook: (() => void | Promise<void>) | null = null;

  setOnSessionAborted(cb: (sessionId: string, asks: PendingAsk[]) => void): void {
    this.onSessionAborted = cb;
  }

  /**
   * Called after every method that changes state exportState() would save,
   * so the server can debounce a write to disk (#116). Deliberately NOT
   * called from heartbeat() (its clock is reset to the restart moment on
   * load anyway, so persisting it would be pointless) or from
   * beginWaitPark/endWaitPark (parkedWaitCount is never saved; it is always
   * 0 immediately after a restart, since nobody can be parked on a promise
   * that does not exist yet).
   */
  setOnChange(cb: () => void): void {
    this.onChange = cb;
  }

  /**
   * The durable save a deck send needs before it writes the file
   * (session-persistence's flushDurable). Null or never set (tests,
   * persistence off) makes persistNow a no-op.
   */
  setPersistNow(fn: (() => void | Promise<void>) | null): void {
    this.persistNowHook = fn;
  }

  /**
   * Save the current state now. The hook is called synchronously; the promise
   * settles when the save is on disk and rejects with whatever the save threw.
   */
  async persistNow(): Promise<void> {
    await this.persistNowHook?.();
  }

  /**
   * Save before a question goes into a file, so another server that opens the
   * file finds this session in the saved ones and leaves the question alone
   * (#333). A failed save is no reason not to ask.
   */
  async persistBeforeAsking(): Promise<void> {
    await this.persistNow().catch((err) =>
      console.warn('[review-session] could not save before asking:', err),
    );
  }

  /**
   * Fired by setSessionDone when there were pending asks at the moment the
   * user clicked Done. Unlike onSessionAborted, the consumer is expected to
   * PRESERVE the markers on disk and only clear the `expectsReply` flag so
   * the file accurately reflects "asked, closed without reply" rather than
   * "still pending."
   */
  setOnAsksClosedOnDone(cb: (sessionId: string, asks: PendingAsk[]) => void): void {
    this.onAsksClosedOnDone = cb;
  }

  createSession(input: CreateSessionInput): ReviewSession {
    const id = `rev_${randomUUID()}`;
    const now = new Date();

    let resolver!: (result: ReviewResult) => void;
    const waiter = new Promise<ReviewResult>((resolve) => {
      resolver = resolve;
    });

    const session: InternalSession = {
      id,
      filePaths: [...input.filePaths],
      originalFilePaths: [...input.filePaths],
      enableResolve: input.enableResolve,
      origin: input.origin ?? 'user',
      clientId: input.clientId,
      createdAt: now,
      lastHeartbeatAt: now,
      status: 'open',
      sentCommentIds: [],
      sentReplyIds: [],
      waitingForAgent: false,
      resolver,
      waiter,
      parkedWaitCount: 0,
      parkedPolls: [],
      lastBatch: null,
      terminalAt: null,
      waitingForAgentSince: null,
      queuedBatch: null,
      agentCommentCount: 0,
      lastAgentActivityAt: null,
      sessionDoneAt: null,
      terminalReason: null,
      doneResolver: null,
      doneWaiter: null,
      terminalResult: null,
      livenessShiftMs: 0,
      agentRounds: 0,
      awaitingAgentReturn: false,
      answersOut: false,
      agentPostSeq: 0,
      agentPostSeqAtRound: 0,
      agentPosted: nothingPosted(),
      closedQuestions: [],
      readerEdits: new Map(),
      toldEdits: new Map(),
    };

    this.sessions.set(id, session);
    this.onChange?.();
    return this.toPublic(session);
  }

  getSession(id: string): ReviewSession | undefined {
    const s = this.sessions.get(id);
    return s ? this.toPublic(s) : undefined;
  }

  /** Whether there is any review to keep, an ended one its agent may return to included. */
  hasSessions(): boolean {
    return this.sessions.size > 0;
  }

  listOpenSessions(): ReviewSession[] {
    return [...this.sessions.values()]
      .filter((s) => s.status === 'open')
      .map((s) => this.toPublic(s));
  }

  /**
   * Find an existing open session whose file paths match the given set
   * (order-independent), either as they are now or as the session was created
   * before any addFiles (#117). Used to deduplicate when the tool is called
   * twice for the same files. Requires a recent heartbeat so a crash-leaked
   * session doesn't get reused — see FIND_OPEN_FRESHNESS_MS.
   *
   * The `origin` filter is mandatory: agent-origin and user-origin sessions
   * have divergent terminal-state semantics (setSessionDone vs finish/abort),
   * so reusing a user-origin session for an agent request would deadlock the
   * agent's mdr_wait poll when the user clicks Finish or Cancel (those paths
   * never resolve `doneResolver`). Filter callers to match-on-origin.
   */
  findOpenSession(
    filePaths: string[],
    origin: SessionOrigin,
    clientId?: string,
  ): ReviewSession | undefined {
    const freshCutoff = Date.now() - FIND_OPEN_FRESHNESS_MS;
    const requested = [...new Set(filePaths)].sort();
    const sameSet = (paths: string[]) => {
      const sorted = [...new Set(paths)].sort();
      return sorted.length === requested.length && sorted.every((p, i) => p === requested[i]);
    };
    for (const s of this.sessions.values()) {
      if (s.status !== 'open') continue;
      if (s.origin !== origin) continue;
      // Dedupe only within the same caller identity. Distinct agents (each
      // MCP server process sends its own clientId) must not merge into one
      // session: the banner would name only one of them, the single ask
      // slot would serialize them, and one Done would resolve both waits.
      if ((s.clientId ?? null) !== (clientId ?? null)) continue;
      if (s.lastHeartbeatAt.getTime() < freshCutoff) continue;
      // Matching the original files too closes #117's trap: once a session
      // has grown, asking again for the files it started with would otherwise
      // silently open a second review on them. A larger session is never
      // reused for a smaller request that it did not start as.
      if (sameSet(s.filePaths) || sameSet(s.originalFilePaths)) return this.toPublic(s);
    }
    return undefined;
  }

  /**
   * Widen an open session with more files (#117). Paths must already be
   * canonical and access-checked, which the route does. Returns the paths
   * actually added, in request order, skipping any the session already
   * covers; undefined when the session is unknown or no longer open.
   */
  addFiles(
    sessionId: string,
    filePaths: string[],
    maxFiles = Infinity,
  ): { session: ReviewSession; added: string[] } | 'too_many' | undefined {
    const s = this.sessions.get(sessionId);
    if (!s || s.status !== 'open') return undefined;
    const added: string[] = [];
    for (const p of filePaths) {
      if (!s.filePaths.includes(p) && !added.includes(p)) added.push(p);
    }
    // Checked here, on the live list, so two concurrent adds can't both pass.
    if (s.filePaths.length + added.length > maxFiles) return 'too_many';
    s.filePaths.push(...added);
    if (added.length > 0) {
      const at = new Date().toISOString();
      s.fileAddedAt = { ...s.fileAddedAt };
      for (const p of added) s.fileAddedAt[p] = at;
    }
    this.onChange?.();
    return { session: this.toPublic(s), added };
  }

  /**
   * The reader saved `next` over `previous` (null: the file was gone) from
   * the page. A change to the text itself is remembered on every open review
   * of the file until its agent is told: the agent knows the text it wrote,
   * so it has no reason of its own to read the file again.
   */
  recordReaderEdit(filePath: string, previous: string | null, next: string): void {
    const key = fileLockKey(filePath, process.platform);
    const covering = [...this.sessions.values()].flatMap((s) => {
      if (s.status !== 'open') return [];
      // Another spelling of the name counts only when it is the same file: a
      // case-sensitive volume can hold two whose names differ only in case.
      const path = s.filePaths.includes(filePath)
        ? filePath
        : s.filePaths.find(
            (p) => fileLockKey(p, process.platform) === key && isSameFile(p, filePath),
          );
      return path === undefined ? [] : [{ s, path }];
    });
    if (covering.length === 0) return;
    if (previous !== null) {
      this.dropResolvedFromQueue(
        covering.map(({ s }) => s),
        previous,
        next,
      );
    }
    const previousRev = previous === null ? null : textKeyOf(previous);
    const nextRev = textKeyOf(next);
    if (previousRev === nextRev) return;
    for (const { s, path } of covering) {
      const merged = mergeReaderEdit(s.readerEdits.get(path), previousRev, nextRev);
      if (merged) s.readerEdits.set(path, merged);
      else s.readerEdits.delete(path);
    }
    this.onChange?.();
  }

  /**
   * A comment the reader resolved while its new wording waits for the agent is
   * done. Off the batch's `revisitIds`, the prompt leaves it alone like any
   * resolved comment: the agent could take the resolve for one of its own (#525).
   */
  private dropResolvedFromQueue(covering: InternalSession[], previous: string, next: string): void {
    const waiting = covering.flatMap(({ queuedBatch: q }) => (q?.revisitIds.length ? [q] : []));
    if (waiting.length === 0) return;
    const done = newlyResolved(previous, next);
    if (done.size === 0) return;
    for (const batch of waiting) {
      batch.revisitIds = batch.revisitIds.filter((id) => !done.has(id));
    }
    this.onChange?.();
  }

  /**
   * An ask's result with the files the reader edited. An answer sends the
   * agent back to work on them, so it counts as telling it, as a batch does:
   * what the reader changes next, even back again, is news. An ask that ended
   * without one leaves the record for the review's own end to name.
   */
  private withEditedFiles(sessionId: string, result: AskResult): AskResult {
    const s = this.sessions.get(sessionId);
    if (!s) return result;
    const named = { ...result, ...this.editedFilesField(s) };
    // A released ask is one the agent stopped waiting on: nobody hears it.
    if (result.status !== 'no_reply' || result.reason !== 'released') this.noteEditsTold(s);
    if (result.status !== 'no_reply') s.readerEdits.clear();
    return named;
  }

  /** When edits were last told of, in any session; see noteEditsTold. */
  private lastToldAt = 0;

  /**
   * Each time gets a later `at` than the one before it, so the page can tell a
   * second telling of the same text from the first, and one it has taken from
   * one it has not.
   */
  private noteEditsTold(s: InternalSession): void {
    if (s.readerEdits.size === 0) return;
    this.lastToldAt = Math.max(Date.now(), this.lastToldAt + 1);
    for (const [path, { after }] of s.readerEdits) {
      s.toldEdits.set(path, { text: after, at: this.lastToldAt });
    }
  }

  /**
   * The session is ending, and its result names the reader's edits. A review
   * the agent opened may have nobody to hear it: `mdr_comment` alone never
   * waits. Its edits then stay with the page, for Hand off to offer. An agent
   * that did wait may be gone by now, which nothing here can see: like comments
   * sent to it, its edits count as told, and Hand off can copy them again.
   */
  private noteEditsToldAtEnd(s: InternalSession): void {
    if (s.origin === 'user' || s.doneWaiter) this.noteEditsTold(s);
  }

  /** Files whose text the reader changed and the agent has not heard of, in the session's order. */
  getEditedFiles(id: string): string[] {
    const s = this.sessions.get(id);
    return s ? this.editedFilesOf(s) : [];
  }

  private editedFilesOf(s: InternalSession): string[] {
    return s.filePaths.filter((p) => s.readerEdits.has(p));
  }

  /** `editedFiles` for a result about to go out, or nothing when there are none. */
  private editedFilesField(s: InternalSession): { editedFiles?: string[] } {
    const editedFiles = this.editedFilesOf(s);
    return editedFiles.length > 0 ? { editedFiles } : {};
  }

  /**
   * Returns the session's resolution promise. Throws if the session does not
   * exist — callers should check existence first (the HTTP layer already does).
   *
   * If a batch was queued while waitingForAgent was true, it is delivered
   * immediately: the current waiter is resolved with the queued batch, a new
   * waiter is installed for the next cycle, and the resolved (old) waiter is
   * returned so the caller receives the batch right away.
   *
   * Restricted to user-origin sessions. Agent-origin sessions resolve via
   * `waitForSessionDone` + `doneResolver`; calling waitForSession on one
   * would return a promise that never settles via the agent's terminal
   * path (only via the legacy resolver, which finish/abort/setSessionDone
   * also settle for symmetry — but that's defensive). Throw to catch
   * mis-wiring at the source rather than silently hanging.
   *
   * `poll` names the request, the same way each time until it gets an answer.
   * One that a batch already answered gets that batch again, whatever has been
   * queued since or if the reader ended the review; a cancelled one stays so.
   */
  waitForSession(id: string, poll?: string): Promise<ReviewResult> {
    const s = this.sessions.get(id);
    if (!s) {
      throw new Error(`Session not found: ${id}`);
    }
    if (s.origin !== 'user') {
      throw new Error(
        `waitForSession is only valid for user-origin sessions (got origin=${s.origin}); use waitForSessionDone for agent-origin`,
      );
    }
    if (poll !== undefined && s.lastBatch?.polls.includes(poll) && s.status !== 'aborted') {
      if (s.status === 'open') this.batchIsOut(s);
      this.onChange?.();
      return Promise.resolve(s.lastBatch.result);
    }
    s.waitingForAgent = false;
    s.waitingForAgentSince = null;
    // The agent is back from a batch. That ends a round, unless a batch the
    // reviewer queued meanwhile goes straight out below: then it is busy
    // again and nothing waits on the reader.
    const returned = s.awaitingAgentReturn;
    s.awaitingAgentReturn = false;
    this.agentBackFromAnswers(s);

    // If a batch was queued while the agent was busy, deliver it now by
    // resolving the current waiter and returning it before replacing it.
    if (s.queuedBatch) {
      const queued = s.queuedBatch;
      s.queuedBatch = null;
      const prompt = this.batchPrompt(
        s,
        queued.commentIds,
        queued.revisitIds,
        queued.commentCountsByPath,
        true,
        queued.filePaths,
      );
      const resolvedWaiter = s.waiter;
      this.deliver(s, prompt, queued.commentIds);
      return resolvedWaiter;
    }

    if (returned) s.agentRounds++;
    this.onChange?.();
    return s.waiter;
  }

  /** Answer the waiting polls with a batch, and give the next ones a new waiter. */
  private deliver(s: InternalSession, prompt: string, commentIds: string[]): void {
    const result: ReviewResult = {
      status: 'batch',
      prompt,
      commentIds,
      ...this.editedFilesField(s),
    };
    s.resolver(result);
    s.lastBatch = s.parkedPolls.length > 0 ? { polls: [...s.parkedPolls], result } : null;
    // Told once: the next batch names only what the reader edits after this.
    this.noteEditsTold(s);
    s.readerEdits.clear();

    let resolver!: (result: ReviewResult) => void;
    s.waiter = new Promise<ReviewResult>((resolve) => {
      resolver = resolve;
    });
    s.resolver = resolver;
    this.batchIsOut(s);
    this.onChange?.();
  }

  private batchIsOut(s: InternalSession): void {
    s.waitingForAgent = true;
    s.waitingForAgentSince = new Date();
    s.awaitingAgentReturn = true;
  }

  /**
   * Bracket around awaiting the /wait waiter, maintained by the HTTP layer.
   * The store cannot observe whether anyone is awaiting a promise, so the
   * route reports it: beginWaitPark just before awaiting, endWaitPark when
   * the request stops listening (response sent, ?timeout elapsed, or the
   * connection aborted). sendBatch consults the count to decide between
   * direct delivery and queueing. `poll` is the request's id, if it has one.
   */
  beginWaitPark(id: string, poll?: string): void {
    const s = this.sessions.get(id);
    if (!s) return;
    s.parkedWaitCount++;
    if (poll !== undefined) s.parkedPolls.push(poll);
  }

  endWaitPark(id: string, poll?: string): void {
    const s = this.sessions.get(id);
    if (!s) return;
    if (s.parkedWaitCount > 0) s.parkedWaitCount--;
    // One of them only: a retry can park before the dead request has let go.
    const at = poll === undefined ? -1 : s.parkedPolls.indexOf(poll);
    if (at !== -1) s.parkedPolls.splice(at, 1);
  }

  hasParkedWaiter(id: string): boolean {
    return (this.sessions.get(id)?.parkedWaitCount ?? 0) > 0;
  }

  /**
   * Mark a session as done from the user's side (Done button clicked).
   * Resolves any pending waitForSessionDone call immediately.
   * Idempotent — safe to call multiple times.
   *
   * Restricted to agent-origin sessions: this is the "user clicked Done in
   * the agent-review banner" path, which has no meaning for user-origin
   * sessions (they use finish/abort). Guarding here ensures a future caller
   * that wires this method up incorrectly can't silently deadlock the
   * legacy ReviewResult waiter for a user-origin session.
   *
   * `leftUnsent` says that some of what the reader wrote never reached the
   * file, where this agent looks for it.
   */
  setSessionDone(id: string, leftUnsent = false): void {
    const s = this.sessions.get(id);
    if (!s) throw new Error(`Session not found: ${id}`);
    if (s.origin !== 'agent') {
      throw new Error(
        `setSessionDone is only valid for agent-origin sessions (got origin=${s.origin})`,
      );
    }
    if (s.sessionDoneAt) return; // already done, idempotent
    if (this.deferClose(id, 'done', () => this.setSessionDone(id, leftUnsent))) return;
    const now = new Date();
    s.sessionDoneAt = now;
    s.terminalReason = 'done';
    // If the agent has a pending mdr_ask when the user clicks Done, resolve
    // its waiter with done_without_reply so the agent's tool call unblocks
    // with accurate semantics (the user finished intentionally without
    // replying). finish() and abort() handle their own paths via
    // abortAsks; setSessionDone uses a Done-specific reason here.
    //
    // Note: we intentionally do NOT pass abortAsks's return value to
    // onSessionAborted on this path — the markers should be preserved in
    // the file. The user clicked Done knowing the agent had pending
    // questions; leaving the marker in place is a useful record of "this
    // got asked, no answer." The abort-paths (tab_closed / cancelled /
    // agent_silent) still remove markers because there the session ended
    // unexpectedly.
    //
    // But we DO clear the `expectsReply` flag on those preserved markers
    // via the onAsksClosedOnDone callback so the on-disk state accurately
    // reflects "no longer pending." selectAgentAsks already filters by
    // sessionId, but the persisted flag should match the semantic.
    const closedAsks = this.abortAsks(id, 'done_without_reply');
    if (closedAsks.length > 0 && this.onAsksClosedOnDone) {
      try {
        this.onAsksClosedOnDone(id, closedAsks);
      } catch {
        /* swallow — cleanup is best-effort */
      }
    }
    // Mark terminal so listOpenSessions stops returning it and the UI banner
    // clears. The session remains queryable by id so a late mdr_wait poll
    // still gets the "done" signal.
    if (s.status === 'open') {
      s.status = 'done';
      s.terminalAt = now;
    }
    if (s.doneResolver) {
      s.doneResolver();
      s.doneResolver = null;
    }
    // Also settle the legacy ReviewResult waiter (s.resolver) for symmetry
    // with finish()/abort(). The /wait HTTP route 409s on agent-origin so
    // no production consumer awaits this promise today, but an in-process
    // helper that calls waitForSession(agentSessionId) would otherwise hang
    // until ENDED_REVIEW_RETENTION_MS GCs the session.
    const result: ReviewResult = {
      status: 'done',
      ...(leftUnsent ? { leftUnsent: true as const } : {}),
    };
    s.terminalResult = result;
    s.resolver(result);
    this.noteEditsToldAtEnd(s);
    // Remember the id and the precise reason past terminal retention so a
    // late mdr_wait poll still gets the right status after the session is
    // GC'd.
    this.rememberDoneSession(id, 'done');
    // Intentionally NOT firing onSessionAborted — see comment above. The
    // user's choice to click Done while questions were pending is a
    // deliberate "I'm done" signal, not an abort. Preserve markers.
    this.onChange?.();
  }

  /**
   * Bounded log of recently-completed session IDs and their terminal reason.
   * Used by `wasSessionDone` / `getTerminalReason` so a late `mdr_wait` poll
   * after ENDED_REVIEW_RETENTION_MS still resolves correctly (with the right
   * reason — not a blanket 'done') even after the session is GC'd from the
   * live map. Cap and FIFO eviction keep memory bounded over a long-lived
   * server.
   */
  private recentlyDoneIds = new Map<string, NonNullable<InternalSession['terminalReason']>>();
  private static RECENTLY_DONE_CAP = 1000;
  private rememberDoneSession(
    id: string,
    reason: NonNullable<InternalSession['terminalReason']>,
  ): void {
    if (this.recentlyDoneIds.has(id)) return;
    if (this.recentlyDoneIds.size >= ReviewSessionStore.RECENTLY_DONE_CAP) {
      const oldest = this.recentlyDoneIds.keys().next().value;
      if (oldest !== undefined) this.recentlyDoneIds.delete(oldest);
    }
    this.recentlyDoneIds.set(id, reason);
  }

  /** Whether a review ended with something of the reader's the agent cannot find. */
  endedWithLeftUnsent(id: string): boolean {
    const result = this.sessions.get(id)?.terminalResult;
    return result?.status === 'done' && result.leftUnsent === true;
  }

  /**
   * True once a review ended long enough ago to be over for the page. It is
   * still kept for its agent, but a page that reloads on its link must not
   * open its files again.
   */
  endedAWhileAgo(id: string): boolean {
    const at = this.sessions.get(id)?.terminalAt;
    return !!at && at.getTime() < Date.now() - TERMINAL_RETENTION_MS;
  }

  /**
   * True if the given session id ever reached a terminal state (Done, finish,
   * abort, sweep), even if the session has since been GC'd past
   * ENDED_REVIEW_RETENTION_MS.
   *
   * Note: the `recentlyDoneIds` map lives in process memory only — it does
   * NOT survive a server restart. After a restart, a late mdr_wait poll for
   * a session that completed before the restart will see 404. Acceptable for
   * a single-user dev tool; if you ever need durable wait semantics,
   * persist this set or extend ENDED_REVIEW_RETENTION_MS.
   */
  wasSessionDone(id: string): boolean {
    if (this.recentlyDoneIds.has(id)) return true;
    const s = this.sessions.get(id);
    return !!s?.sessionDoneAt;
  }

  /**
   * Returns a promise that resolves when setSessionDone is called.
   * If setSessionDone was already called, resolves immediately.
   * Throws if session does not exist.
   */
  waitForSessionDone(id: string): Promise<void> {
    const s = this.sessions.get(id);
    if (!s) throw new Error(`Session not found: ${id}`);
    // Already done — resolve immediately
    if (s.sessionDoneAt) return Promise.resolve();
    this.agentBackFromAnswers(s);
    // The agent posted and now waits on the reader: a round is over. Its
    // 90s re-polls with nothing posted in between do not count again.
    if (s.agentPostSeq > s.agentPostSeqAtRound) {
      s.agentRounds++;
      s.agentPostSeqAtRound = s.agentPostSeq;
      this.onChange?.();
    }
    // Lazily create the waiter
    if (!s.doneWaiter) {
      s.doneWaiter = new Promise<void>((resolve) => {
        s.doneResolver = resolve;
      });
    }
    return s.doneWaiter;
  }

  /**
   * Deliver a batch to a parked /wait poll. Returns false when direct
   * delivery is impossible — session closed, agent still busy with the
   * previous batch (waitingForAgent), or no poll currently parked — and the
   * caller must queueBatch instead. Delivering with no parked waiter would
   * resolve a promise nobody holds; the batch would be silently lost (see
   * parkedWaitCount). `filePaths` are the files the comments are in, if not
   * just any of the review's: a copy of a file has comments of the same ids.
   */
  sendBatch(
    id: string,
    prompt: string,
    commentIds: string[],
    replyIds: string[] = [],
    commentCountsByPath: Map<string, number> = new Map(),
    filePaths?: string[],
  ): boolean {
    const s = this.sessions.get(id);
    if (!s || s.status !== 'open' || s.waitingForAgent || s.parkedWaitCount === 0) return false;

    // Only the server knows all that has gone out: another window may have sent
    // some of these since this page last heard, and the agent answered them.
    const revisitIds = this.revisitIn(s, commentIds, replyIds);
    const told =
      revisitIds.length > 0
        ? this.batchPrompt(s, commentIds, revisitIds, commentCountsByPath, true, filePaths)
        : prompt;

    // Accumulate sent IDs
    this.recordSent(s, commentIds, replyIds);
    this.noteGiven(s, 'comments', commentIds.length);

    this.deliver(s, told, commentIds);
    return true;
  }

  /**
   * Queue a batch for delivery on the next agent poll. Used when the user
   * clicks Send batch while waitingForAgent is true (e.g. during a pending
   * mdr_ask). If a batch is already queued, merge with it: union of
   * commentIds and of filePaths, max-of per-file commentCounts. The prompt itself is
   * rebuilt at delivery time (in waitForSession) so back-to-back queue
   * merges don't double-up the system-instructions preamble.
   */
  queueBatch(
    id: string,
    commentIds: string[],
    commentCountsByPath: Map<string, number>,
    replyIds: string[] = [],
    filePaths?: string[],
  ): boolean {
    const s = this.sessions.get(id);
    if (!s || s.status !== 'open') return false;
    const revisitIds = this.revisitIn(s, commentIds, replyIds);
    // One that went out already does not wait here, and a cancel leaves it on record.
    const recorded = new Set(s.sentReplyIds);
    const newKeys = replyIds.filter((key) => isNewKey(recorded, key));
    // Update the sent ids so the UI correctly disables the button after queuing.
    this.recordSent(s, commentIds, replyIds);
    this.noteGiven(s, 'comments', commentIds.length);
    if (s.queuedBatch) {
      const mergedIds = Array.from(new Set([...s.queuedBatch.commentIds, ...commentIds]));
      const mergedCounts = new Map(s.queuedBatch.commentCountsByPath);
      for (const [path, count] of commentCountsByPath) {
        const prev = mergedCounts.get(path) ?? 0;
        // Use the larger count — the file may have gained more comments
        // between the first and second queue call.
        if (count > prev) mergedCounts.set(path, count);
      }
      s.queuedBatch = {
        commentIds: mergedIds,
        replyIds: Array.from(new Set([...s.queuedBatch.replyIds, ...newKeys])),
        revisitIds: Array.from(new Set([...s.queuedBatch.revisitIds, ...revisitIds])),
        commentCountsByPath: mergedCounts,
        // One that named none may be about any of them.
        filePaths:
          s.queuedBatch.filePaths &&
          filePaths &&
          Array.from(new Set([...s.queuedBatch.filePaths, ...filePaths])),
      };
    } else {
      s.queuedBatch = {
        commentIds: [...commentIds],
        replyIds: newKeys,
        revisitIds,
        commentCountsByPath: new Map(commentCountsByPath),
        filePaths,
      };
    }
    this.onChange?.();
    return true;
  }

  /**
   * Remember what a batch carried so the browser stops offering it again:
   * the comments by id, and how they stood by key. Both lists only grow, and
   * neither holds anything twice. A key sent again moves to the end: a comment
   * reworded and then put back as it was has last gone out in that wording.
   */
  private recordSent(s: InternalSession, commentIds: string[], replyIds: string[]): void {
    for (const cid of commentIds) {
      if (!s.sentCommentIds.includes(cid)) s.sentCommentIds.push(cid);
    }
    const keys = new Set(replyIds);
    s.sentReplyIds = [...s.sentReplyIds.filter((k) => !keys.has(k)), ...keys];
  }

  /**
   * `toRevisit` for a batch about to go out. What only waits in the queue has
   * not reached the agent; a comment waiting from a copy of its file can have,
   * from the file itself.
   */
  private revisitIn(s: InternalSession, commentIds: string[], replyIds: string[]): string[] {
    const queue = s.queuedBatch;
    const waiting = new Set(queue?.commentIds.filter((id) => !queue.revisitIds.includes(id)));
    const waitingKeys = new Set(queue?.replyIds);
    const keys = s.sentReplyIds.filter((k) => !waitingKeys.has(k));
    const reached = s.sentCommentIds.filter((id) => !waiting.has(id) || nameWording(keys, id));
    return toRevisit(
      commentIds,
      replyIds,
      sentInSession({ sentCommentIds: reached, sentReplyIds: keys }),
    );
  }

  /** `revisitIn` for the comments a deck's Send takes along. */
  revisitWithDeck(sessionId: string, commentIds: string[], replyIds: string[]): string[] {
    const s = this.sessions.get(sessionId);
    return s ? this.revisitIn(s, commentIds, replyIds) : [];
  }

  /**
   * Take what a deck carried out of the queue. In a review the reader started,
   * a comment sent while the deck was up waits there; reworded since, it went
   * with the deck as it reads now (#503). The same one waiting from a copy of
   * the file, which the keys tell apart, still has to go.
   */
  private dropFromQueue(s: InternalSession, commentIds: string[], replyIds: string[]): void {
    const queue = s.queuedBatch;
    if (!queue) return;
    const given = new Set(replyIds.map(subjectOf));
    const keys = queue.replyIds.filter((key) => !given.has(subjectOf(key)));
    const isLeft = (id: string) => !commentIds.includes(id) || nameWording(keys, id);
    const left = queue.commentIds.filter(isLeft);
    s.queuedBatch =
      left.length === 0
        ? null
        : {
            ...queue,
            commentIds: left,
            replyIds: keys,
            revisitIds: queue.revisitIds.filter(isLeft),
          };
  }

  private noteGiven(
    s: InternalSession,
    what: LastGiven['what'],
    count: number,
    at = new Date().toISOString(),
  ): void {
    if (count === 0) return;
    s.lastGiven = { what, count, at };
    s.agentPosted = nothingPosted();
    if (what !== 'comments') s.answersOut = true;
  }

  private agentBackFromAnswers(s: InternalSession): void {
    if (!s.answersOut) return;
    s.answersOut = false;
    this.onChange?.();
  }

  /**
   * Prompt for a batch the server assembled itself (a queued batch, alone or
   * folded into a finish, or one with comments to look at again) rather than
   * one the browser built.
   */
  private batchPrompt(
    s: InternalSession,
    commentIds: string[],
    revisitIds: string[],
    commentCountsByPath: Map<string, number>,
    stayingOpen: boolean,
    filePaths = s.filePaths,
  ): string {
    return buildAddressCommentsPrompt({
      filePaths,
      commentCounts: commentCountsByPath,
      enableResolve: s.enableResolve,
      commentIds,
      revisitIds,
      // A finish closes the session, so mdr_ask would have nowhere to go.
      askSessionId: stayingOpen ? s.id : undefined,
    });
  }

  /**
   * Returns true if a queued batch is pending delivery for this session.
   * The actual delivery happens inside waitForSession when it is next called.
   * This method exists so the route layer can log/detect queued delivery;
   * calling it has no side effects.
   */
  deliverQueuedBatchIfAny(id: string): boolean {
    const s = this.sessions.get(id);
    return !!s?.queuedBatch;
  }

  getQueuedBatch(
    id: string,
  ): { commentIds: string[]; commentCountsByPath: Map<string, number> } | null {
    const queued = this.sessions.get(id)?.queuedBatch;
    if (!queued) return null;
    return {
      commentIds: [...queued.commentIds],
      commentCountsByPath: new Map(queued.commentCountsByPath),
    };
  }

  /**
   * Close the session with the user's final send. A batch still parked in
   * queueBatch (the agent was busy or between polls) rides along: its ids are
   * unioned with `commentIds` and the terminal prompt is rebuilt for the
   * union, replacing any client prompt, the same way waitForSession rebuilds
   * a queued batch. `commentCountsByPath` is the browser's current per-file
   * count and wins over the count recorded at queue time. Without a queued
   * batch the client prompt passes through unchanged. `leftUnsent` says the
   * reader may have written comments this does not carry (see ReviewResult).
   */
  finish(
    id: string,
    prompt?: string,
    commentIds?: string[],
    commentCountsByPath?: Map<string, number>,
    replyIds: string[] = [],
    leftUnsent = false,
    filePaths?: string[],
  ): boolean {
    const s = this.sessions.get(id);
    if (!s || s.status !== 'open') return false;
    if (
      this.deferClose(id, 'finished', () =>
        this.finish(id, prompt, commentIds, commentCountsByPath, replyIds, leftUnsent, filePaths),
      )
    )
      return true;

    // Defensive: if anyone called finish while asks were pending, abort them.
    // The POST /finish route resolves pending asks BEFORE calling this method
    // (inline-reply delivery, then done_without_reply closure with markers
    // preserved), so via HTTP this path finds nothing. It still runs for
    // programmatic in-process callers (tests, internal helpers) so stranded
    // `agentInitiated` markers don't sit in the file — same behavior as
    // abort() / setSessionDone.
    const aborted = this.abortAsks(id, 'session_cancelled');

    // A queued batch is delivered with this result instead of dropped: its
    // ids are already in sentCommentIds, so the browser's Send and end does
    // not include them in `commentIds`, and discarding the queue here would
    // lose them while they still read as sent.
    const queued = s.queuedBatch;
    const revisitIds = this.revisitIn(s, commentIds ?? [], replyIds);
    s.queuedBatch = null;
    let finalPrompt = prompt;
    let finalIds = commentIds;
    if (queued || revisitIds.length > 0) {
      finalIds = Array.from(new Set([...(queued?.commentIds ?? []), ...(commentIds ?? [])]));
      // The browser's counts are taken at finish, so they win over the ones
      // recorded when the batch was queued.
      const counts = new Map([
        ...(queued?.commentCountsByPath ?? []),
        ...(commentCountsByPath ?? []),
      ]);
      const revisit = Array.from(new Set([...(queued?.revisitIds ?? []), ...revisitIds]));
      // Without any, nothing but the queue goes: about the files that named.
      const files = filePaths ?? (commentIds?.length ? undefined : queued?.filePaths);
      finalPrompt = this.batchPrompt(s, finalIds, revisit, counts, false, files);
    }

    this.recordSent(s, finalIds ?? [], replyIds);

    s.status = 'done';
    s.terminalAt = new Date();
    const result: ReviewResult = {
      status: 'done',
      ...(finalPrompt ? { prompt: finalPrompt } : {}),
      ...(leftUnsent ? { leftUnsent: true as const } : {}),
      ...this.editedFilesField(s),
    };
    s.terminalResult = result;
    s.resolver(result);
    this.noteEditsToldAtEnd(s);
    // Unblock any pending mdr_wait. For an agent-origin session, /finish was
    // invoked via the user-batch flow rather than /agent-done, so surface that
    // to the agent: the user did not go through its comments.
    this.markDoneWaiterResolved(s, 'finished');
    if (aborted.length > 0 && this.onSessionAborted) {
      try {
        this.onSessionAborted(id, aborted);
      } catch {
        /* swallow — cleanup is best-effort */
      }
    }
    this.onChange?.();
    return true;
  }

  abort(id: string, reason: 'user_cancelled' | 'browser_disconnected' | 'agent_silent'): boolean {
    const s = this.sessions.get(id);
    if (!s || s.status !== 'open') return false;
    if (
      this.deferClose(id, reason, () => {
        // A silence close is only right while the agent has posted nothing. A
        // deck committed during the hold posted, so the close no longer holds.
        if (reason === 'agent_silent' && (this.sessions.get(id)?.agentCommentCount ?? 0) > 0) {
          return;
        }
        this.abort(id, reason);
      })
    )
      return true;
    // Invariant: agent_silent only fires when agentCommentCount === 0
    // (see gcSilentAgentSessions), and addAsk requires the agent to have
    // posted comments first. So there should be no pending asks here. If
    // this ever changes, the askReason mapping below would mis-tag the
    // ask result as 'tab_closed' instead of 'agent_silent'.
    if (reason === 'agent_silent' && this.getPendingAsks(id).length > 0) {
      console.warn(
        `[review-session] invariant violation: agent_silent abort with pending asks (session ${id})`,
      );
    }
    const askReason = reason === 'user_cancelled' ? 'session_cancelled' : 'browser_disconnected';
    const aborted = this.abortAsks(id, askReason);
    // A queued batch can't be delivered on an aborted session. It was listed as
    // sent when it was queued, and it never went out.
    Object.assign(s, sentWithoutQueue(s, s.queuedBatch));
    s.queuedBatch = null;
    s.status = 'aborted';
    s.terminalAt = new Date();
    const result: ReviewResult = { status: 'aborted', reason, ...this.editedFilesField(s) };
    s.terminalResult = result;
    s.resolver(result);
    this.noteEditsToldAtEnd(s);
    // Unblock any pending mdr_wait with the actual abort reason so the agent
    // doesn't mistake an abort for a user-Done. wasSessionDone tracks the
    // id so a late mdr_wait after GC still resolves (falls back to 'done').
    this.markDoneWaiterResolved(s, reason);
    if (aborted.length > 0 && this.onSessionAborted) {
      try {
        this.onSessionAborted(id, aborted);
      } catch {
        /* callback errors are swallowed; cleanup is best-effort */
      }
    }
    this.onChange?.();
    return true;
  }

  /**
   * Resolve a pending mdr_wait poll and remember the session ID. Used by the
   * non-setSessionDone terminal paths (finish, abort, heartbeat-sweep) for
   * agent-origin sessions so a parked mdr_wait wakes up cleanly regardless
   * of which terminal path the session took. The caller passes the precise
   * reason so /agent-wait can return {status:'aborted', reason:'…'} for the
   * non-Done paths instead of a misleading {status:'done'}.
   */
  private markDoneWaiterResolved(
    s: InternalSession,
    reason: NonNullable<InternalSession['terminalReason']>,
  ): void {
    if (s.origin !== 'agent') return;
    if (!s.sessionDoneAt) s.sessionDoneAt = new Date();
    if (s.terminalReason === null) s.terminalReason = reason;
    if (s.doneResolver) {
      s.doneResolver();
      s.doneResolver = null;
    }
    this.rememberDoneSession(s.id, reason);
  }

  /**
   * Returns the precise terminal reason for an agent-origin session, if
   * known. Used by /agent-wait to distinguish "user clicked Done" from the
   * various abort paths so mdr_wait can report the right thing to the
   * agent. Falls back to `recentlyDoneIds` for sessions that have been GC'd
   * past ENDED_REVIEW_RETENTION_MS. Returns null only if the session was never
   * seen by this store (process restart, typo, etc.).
   */
  getTerminalReason(id: string): InternalSession['terminalReason'] {
    const s = this.sessions.get(id);
    if (s?.terminalReason) return s.terminalReason;
    return this.recentlyDoneIds.get(id) ?? null;
  }

  addAsk(
    sessionId: string,
    questions: AskQuestion[],
    kind: AskKind = 'ask',
  ): { askId: string; waiter: Promise<AskResult> } {
    // A reservation holds the slot for a write that is still in flight.
    if (this.reservations.has(sessionId)) {
      throw new Error('a previous mdr_ask is still pending; receive its reply first');
    }
    return this.registerAsk(sessionId, questions, kind, new Date().toISOString());
  }

  private registerAsk(
    sessionId: string,
    questions: AskQuestion[],
    kind: AskKind,
    createdAt: string,
  ): { askId: string; waiter: Promise<AskResult> } {
    const s = this.sessions.get(sessionId);
    if (!s || s.status !== 'open') {
      throw new Error('session not found or already finished');
    }
    // Structural invariant: addAsk must run after recordAgentComments. The
    // route ensures this today, but encoding it here lets gcSilentAgentSessions
    // safely assume "no pending asks" when it fires (agentCommentCount===0).
    // Otherwise the agent_silent → tab_closed reason mapping in abortAsks
    // would silently mis-tag any racing ask result.
    if (s.origin === 'agent' && s.agentCommentCount === 0) {
      throw new Error('addAsk requires the agent to have posted at least one comment first');
    }
    for (const ask of this.pendingAsks.values()) {
      if (ask.sessionId === sessionId) {
        throw new Error('a previous mdr_ask is still pending; receive its reply first');
      }
    }
    const askId = `ask_${randomUUID()}`;
    let settle!: (result: AskResult) => void;
    const waiter = new Promise<AskResult>((resolve) => {
      settle = resolve;
    });
    // Every way an ask ends (reply, release, session abort) goes through this
    // resolver, so the result is kept here for a poll that arrives after it.
    const resolver = (result: AskResult) => {
      const named = this.withEditedFiles(sessionId, result);
      this.rememberSettledAsk(askId, sessionId, named);
      this.oweHandBacks(sessionId, questions, result);
      settle(named);
    };
    this.pendingAsks.set(askId, {
      askId,
      sessionId,
      kind,
      questions: [...questions],
      createdAt,
      resolver,
      waiter,
      sending: false,
      sendHold: null,
      sendRecord: null,
      releaseRequested: false,
    });
    this.onChange?.();
    return { askId, waiter };
  }

  /**
   * Take the session's single ask slot before anything is written. Null when
   * the session is not open or already has an ask or a reservation. While
   * reserved, addAsk and the ask routes refuse, so two writers can never both
   * put markers in a file and then fight over the slot.
   *
   * The reservation is the commit boundary for a deck: `beginWrite` (under the
   * file lock) says whether a close won first, and from then on closes are
   * deferred until `commit` registers the ask or `release` frees the slot.
   */
  reserveAsk(sessionId: string): AskReservation | null {
    const s = this.sessions.get(sessionId);
    if (!s || s.status !== 'open') return null;
    if (this.reservations.has(sessionId)) return null;
    for (const ask of this.pendingAsks.values()) {
      if (ask.sessionId === sessionId) return null;
    }
    const state: ReservationState = {
      sessionId,
      createdAt: new Date().toISOString(),
      ended: false,
      releaseHold: null,
    };
    this.reservations.set(sessionId, state);
    const live = () => !state.ended && this.reservations.get(sessionId) === state;
    // Drop the reservation, then let a deferred close run.
    const end = () => {
      if (state.ended) return;
      state.ended = true;
      if (this.reservations.get(sessionId) === state) this.reservations.delete(sessionId);
      const releaseHold = state.releaseHold;
      state.releaseHold = null;
      releaseHold?.();
    };
    return {
      sessionId,
      createdAt: state.createdAt,
      beginWrite: () => {
        if (!live()) return false;
        if (this.sessions.get(sessionId)?.status !== 'open') return false;
        if (!state.releaseHold) state.releaseHold = this.holdClose(sessionId);
        return state.releaseHold !== null;
      },
      commit: (questions, kind) => {
        if (!live()) throw new Error('ask reservation is no longer held');
        // The ask is registered before the deferred close runs, so the close
        // ends it through the ordinary abort path.
        const { askId } = this.registerAsk(sessionId, questions, kind, state.createdAt);
        end();
        return { askId };
      },
      release: end,
    };
  }

  /** Threads being asked on by a write whose ask is not registered yet. */
  private threadClaims = new Set<string>();

  /**
   * True when a pending ask (any session) has a question on this marker, or
   * a write in flight has claimed it. One live question per thread.
   */
  isThreadAsked(filePath: string, commentId: string): boolean {
    if (this.threadClaims.has(`${filePath}\0${commentId}`)) return true;
    for (const ask of this.pendingAsks.values()) {
      if (ask.questions.some((q) => q.commentId === commentId && q.filePath === filePath)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Claim a thread for a question about to be written, under the file lock,
   * so a second asker checking under the same lock sees it before the first
   * ask is registered. Null when the thread is already asked. The returned
   * release is idempotent; call it once the ask is registered or abandoned.
   */
  claimThread(filePath: string, commentId: string): (() => void) | null {
    if (this.isThreadAsked(filePath, commentId)) return null;
    const key = `${filePath}\0${commentId}`;
    this.threadClaims.add(key);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.threadClaims.delete(key);
    };
  }

  /**
   * Threads whose question has ended while their marker still names the asking
   * session: the agent hears its answer first, and the write that hands the
   * thread back comes after (`releaseAskMarkers`). A question asked again in
   * between has to see the owner the thread is going back to, not the asker.
   */
  private owedHandBacks = new Map<string, OwedHandBack>();

  private oweHandBacks(
    sessionId: string,
    questions: readonly AskQuestion[],
    result: AskResult,
  ): void {
    questions.forEach((q, i) => {
      if (q.afterReplyId === undefined) return;
      const answered =
        result.status === 'reply' && result.replies.some((r) => r.questionIndex === i);
      this.owedHandBacks.set(`${q.filePath}\0${q.commentId}`, {
        sessionId,
        afterReplyId: q.afterReplyId,
        prevSessionId: q.prevSessionId,
        // A thread the reader answered stays open.
        reopenedFrom: answered ? undefined : q.reopenedFrom,
      });
    });
  }

  /** The hand-back a thread is still waiting for, if any. */
  owedHandBack(filePath: string, commentId: string): OwedHandBack | undefined {
    return this.owedHandBacks.get(`${filePath}\0${commentId}`);
  }

  /** The hand-back of the question with this token was written, or no longer applies. */
  settleHandBack(filePath: string, commentId: string, afterReplyId: string | undefined): void {
    const key = `${filePath}\0${commentId}`;
    if (this.owedHandBacks.get(key)?.afterReplyId === afterReplyId) this.owedHandBacks.delete(key);
  }

  /** True while a reservation holds the session's ask slot. */
  hasAskReservation(sessionId: string): boolean {
    return this.reservations.has(sessionId);
  }

  /**
   * Hold session closes. While at least one hold is outstanding, every close
   * path (done, finish, cancel, abort, tab close, heartbeat or silence
   * expiry) records itself instead of running: the session stays open, no
   * waiter wakes and no marker is touched. Releasing the last hold runs the
   * first recorded close normally. Returns the release function, or null for
   * a session that is not open. Reusable by any multi-step write that must
   * not be torn down halfway.
   */
  holdClose(sessionId: string): (() => void) | null {
    const s = this.sessions.get(sessionId);
    if (!s || s.status !== 'open') return null;
    const entry = this.closeHolds.get(sessionId) ?? { holds: 0, queued: null };
    entry.holds++;
    this.closeHolds.set(sessionId, entry);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      entry.holds--;
      if (entry.holds > 0) return;
      if (this.closeHolds.get(sessionId) === entry) this.closeHolds.delete(sessionId);
      const queued = entry.queued;
      entry.queued = null;
      if (!queued) return;
      const failed = (err: unknown) =>
        console.warn(
          `[review-session] deferred ${queued.reason} close failed for ${sessionId}:`,
          err,
        );
      try {
        void Promise.resolve(queued.run()).catch(failed);
      } catch (err) {
        failed(err);
      }
    };
  }

  /** Test seam: the reason of the close waiting on a hold, if one was deferred. */
  getDeferredClose(sessionId: string): NonNullable<SessionTerminalReason> | null {
    return this.closeHolds.get(sessionId)?.queued?.reason ?? null;
  }

  /**
   * For a close path that does work of its own before calling a store close
   * (the routes deliver inline replies and close asks first). When the
   * session is held, records `run` as the close and returns true: the caller
   * answers "accepted" and does nothing else. `run` is invoked on release, so
   * the whole close, pre-close handling included, happens then.
   */
  deferCloseWith(
    sessionId: string,
    reason: NonNullable<SessionTerminalReason>,
    run: () => unknown,
  ): boolean {
    return this.deferClose(sessionId, reason, run);
  }

  /** True (and the close recorded) when the session is held; false means run it now. */
  private deferClose(
    sessionId: string,
    reason: NonNullable<SessionTerminalReason>,
    run: () => unknown,
    conditional = reason === 'agent_silent',
  ): boolean {
    const entry = this.closeHolds.get(sessionId);
    if (!entry || entry.holds === 0) return false;
    // The first close wins, except a conditional one (silence, heartbeat
    // expiry): it is checked again at replay and may be dropped, so a close
    // that follows it takes its place. An explicit close, End review or a
    // closed tab, is never replaced by a conditional one.
    if (!entry.queued || entry.queued.conditional) entry.queued = { reason, run, conditional };
    return true;
  }

  /**
   * Final results of recent asks, kept after they leave pendingAsks. The agent
   * long-polls with a timeout and re-polls (#131), so a reply can land while no
   * request is parked; without this, the next poll would get "Ask not found"
   * and the reply would be lost. A result holds the reply text, so it is kept
   * only TERMINAL_RETENTION_MS (the agent re-polls within 90s) and the map is
   * capped, and dispose() clears it.
   */
  private settledAsks = new Map<string, { sessionId: string; result: AskResult; at: number }>();
  private static SETTLED_ASKS_CAP = 200;
  private rememberSettledAsk(askId: string, sessionId: string, result: AskResult): void {
    if (this.settledAsks.size >= ReviewSessionStore.SETTLED_ASKS_CAP) {
      const oldest = this.settledAsks.keys().next().value;
      if (oldest !== undefined) this.settledAsks.delete(oldest);
    }
    this.settledAsks.set(askId, { sessionId, result, at: Date.now() });
  }

  /** The ask's final result if it ended within TERMINAL_RETENTION_MS, scoped to its session. */
  getSettledAsk(sessionId: string, askId: string): AskResult | undefined {
    const settled = this.settledAsks.get(askId);
    if (!settled) return undefined;
    if (Date.now() - settled.at > TERMINAL_RETENTION_MS) {
      this.settledAsks.delete(askId);
      return undefined;
    }
    return settled.sessionId === sessionId ? settled.result : undefined;
  }

  waitForAsk(askId: string): Promise<AskResult> | undefined {
    const ask = this.pendingAsks.get(askId);
    return ask?.waiter;
  }

  /**
   * Hands an ask's answers to its agent. `replyKeys` names the reader's replies
   * they came from, so the page knows they went out (`sentReplyIds`). `by` is
   * 'agent' when the agent settled its own question instead.
   */
  resolveReplies(
    sessionId: string,
    askId: string,
    replies: Array<{ commentId: string; text: string }>,
    replyKeys: string[] = [],
    by: 'reader' | 'agent' = 'reader',
  ): boolean {
    const ask = this.pendingAsks.get(askId);
    if (!ask || ask.sessionId !== sessionId) return false;
    const ordered: Array<{ questionIndex: number; text: string }> = [];
    ask.questions.forEach((q, idx) => {
      const reply = replies.find((r) => r.commentId === q.commentId);
      if (reply) ordered.push({ questionIndex: idx, text: reply.text });
    });
    // Partial replies are accepted — comments without a reply are implicit "no reply".
    ask.resolver({ status: 'reply', replies: ordered, totalQuestions: ask.questions.length });
    this.pendingAsks.delete(askId);
    const s = this.sessions.get(sessionId);
    if (s) {
      this.recordSent(s, [], replyKeys);
      if (by === 'reader') this.noteGiven(s, 'answers', ordered.length);
    }
    this.onChange?.();
    return true;
  }

  /**
   * Start sending a pending deck. The ask stays pending, so the agent's
   * re-poll keeps parking on it, and the session's closes are held (End
   * review, finish, cancel, tab close, expiry all queue) until settleSend or
   * cancelSend. False when the ask is not a pending deck of this session, is
   * already being sent, or the session is not open.
   */
  beginSend(sessionId: string, askId: string): boolean {
    const ask = this.pendingAsks.get(askId);
    if (!ask || ask.sessionId !== sessionId || ask.kind !== 'focus' || ask.sending) return false;
    const release = this.holdClose(sessionId);
    if (!release) return false;
    ask.sending = true;
    ask.sendHold = release;
    ask.sendRecord = null;
    ask.releaseRequested = false;
    return true;
  }

  /** True while a send of this ask is between beginSend and its settle or cancel. */
  isSending(askId: string): boolean {
    return this.pendingAsks.get(askId)?.sending === true;
  }

  /**
   * Store what the send commits to, under the file lock and before the file
   * write. It is saved with the ask, so a restart can replay it.
   */
  recordSendResult(askId: string, record: SendRecord): void {
    const ask = this.pendingAsks.get(askId);
    if (!ask || !ask.sending) throw new Error(`no send in progress for ${askId}`);
    ask.sendRecord = record;
    this.onChange?.();
  }

  /** The stored send result of a pending ask, or null. */
  getSendRecord(askId: string): SendRecord | null {
    return this.pendingAsks.get(askId)?.sendRecord ?? null;
  }

  /**
   * The send failed or was refused: the deck is pending again with nothing
   * stored. A release that arrived during the send is honoured now: the deck
   * ends no_reply/released and is returned, so the caller clears its
   * markers' flags as the release route would have. Then any close that
   * waited on the send runs, which ends a still-pending deck as no_reply with
   * that close's reason.
   */
  cancelSend(askId: string): PendingAsk | null {
    const ask = this.pendingAsks.get(askId);
    if (!ask) return null;
    const release = ask.sendHold;
    ask.sending = false;
    ask.sendHold = null;
    const hadRecord = ask.sendRecord !== null;
    ask.sendRecord = null;
    let released: PendingAsk | null = null;
    if (ask.releaseRequested) {
      ask.releaseRequested = false;
      this.pendingAsks.delete(askId);
      ask.resolver({ status: 'no_reply', reason: 'released' });
      released = {
        askId: ask.askId,
        sessionId: ask.sessionId,
        kind: ask.kind,
        questions: ask.questions,
        createdAt: ask.createdAt,
      };
    }
    if (hadRecord || released) this.onChange?.();
    release?.();
    return released;
  }

  /**
   * End a pending deck whose send cannot be replayed: its markers are already
   * written as sent, but no stored result survived. See send_state_lost.
   */
  endLostSend(askId: string): boolean {
    const ask = this.pendingAsks.get(askId);
    if (!ask) return false;
    this.pendingAsks.delete(askId);
    ask.resolver({ status: 'no_reply', reason: 'send_state_lost' });
    this.onChange?.();
    ask.sendHold?.();
    return true;
  }

  /**
   * The file is written: deliver the stored result to the agent (kept in
   * settledAsks for a later poll), record the deck on the session, mark the
   * carried comments sent, save at once, and only then run a close that
   * waited on the send. Also the restore path's settle, with no hold to
   * release. Returns the delivered result, or null when there is none.
   */
  settleSend(askId: string): DecidedResult | null {
    const ask = this.pendingAsks.get(askId);
    const record = ask?.sendRecord;
    if (!ask || !record) return null;
    const release = ask.sendHold;
    ask.sending = false;
    ask.sendHold = null;
    this.pendingAsks.delete(askId);
    ask.resolver(record.result);
    const s = this.sessions.get(ask.sessionId);
    if (s) {
      const skipped = record.result.decisions.filter((d) => 'skipped' in d.verdict).length;
      s.lastDeck = {
        sentAt: record.sentAt,
        decided: record.result.decisions.length - skipped,
        skipped,
      };
      this.noteGiven(s, 'decisions', s.lastDeck.decided, record.sentAt);
      this.recordSent(s, record.sentCommentIds, record.sentReplyIds);
      this.dropFromQueue(s, record.sentCommentIds, record.sentReplyIds);
    }
    this.onChange?.();
    // The deck is delivered and on disk; a failed save here is caught up by
    // the debounced one, and the stored result already covers a restart.
    void this.persistNow().catch((err) =>
      console.warn(`[review-session] could not save sessions after sending ${askId}:`, err),
    );
    release?.();
    return record.result;
  }

  /**
   * Test seam: record comments (and reader replies, by replyKey) as sent, so
   * a test can set up what an earlier Send carried.
   */
  markSent(sessionId: string, commentIds: string[], replyKeys: string[]): void {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    this.recordSent(s, commentIds, replyKeys);
    this.onChange?.();
  }

  abortAsks(
    sessionId: string,
    reason: 'session_cancelled' | 'browser_disconnected' | 'done_without_reply',
  ): PendingAsk[] {
    const noReplyReason: AskNoReplyReason =
      reason === 'browser_disconnected'
        ? 'tab_closed'
        : reason === 'done_without_reply'
          ? 'done_without_reply'
          : 'cancelled';
    const removed: PendingAsk[] = [];
    for (const [id, ask] of this.pendingAsks.entries()) {
      if (ask.sessionId !== sessionId) continue;
      // A deck being sent ends through settleSend or cancelSend. Every close
      // path is held while it sends, so this is only a guard.
      if (ask.sending) continue;
      ask.resolver({ status: 'no_reply', reason: noReplyReason });
      removed.push({
        askId: ask.askId,
        sessionId: ask.sessionId,
        kind: ask.kind,
        questions: ask.questions,
        createdAt: ask.createdAt,
      });
      this.pendingAsks.delete(id);
    }
    return removed;
  }

  releaseAsk(sessionId: string, askId: string): boolean {
    const ask = this.pendingAsks.get(askId);
    if (!ask || ask.sessionId !== sessionId) return false;
    // The deck is going out: the send delivers it, or, if it fails,
    // cancelSend honours this release.
    if (ask.sending) {
      ask.releaseRequested = true;
      return true;
    }
    this.pendingAsks.delete(askId);
    ask.resolver({ status: 'no_reply', reason: 'released' });
    this.onChange?.();
    return true;
  }

  /**
   * Increment the agent comment counter for a session. Call this after
   * comments are successfully written so gcSilentAgentSessions knows the
   * agent is active.
   */
  recordAgentComments(sessionId: string, count: number): void {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    s.agentCommentCount += count;
    s.agentPostSeq++;
    const now = new Date();
    s.lastAgentActivityAt = now;
    // Real activity starts the silence clock over, so any downtime credit
    // from a restart no longer applies.
    s.livenessShiftMs = 0;
    // Treat an agent POST as a heartbeat so subsequent batched calls keep
    // finding this session via findOpenSession even if the browser tab is
    // backgrounded and Chrome throttles its setInterval-based heartbeats.
    //
    // Agent-origin ONLY. That dedupe is an agent-origin concern, and
    // user-origin sessions have no second disconnect detector to fall back on:
    // gcSilentAgentSessions skips them outright, so sweepStale's heartbeat
    // timeout is the sole path to browser_disconnected. Refreshing it here
    // would let an agent replying in-thread hold a closed tab's session open
    // for as long as it keeps posting, and the user's mdr_request_review poll
    // would never learn the review is dead.
    if (s.origin === 'agent') s.lastHeartbeatAt = now;
    this.onChange?.();
  }

  /**
   * Name the session after the agent, from a batch that succeeded. The first
   * name wins, so one stray batch under another name cannot relabel a session
   * mid-review. 'Agent' is the markers' own fallback rather than a name, so it
   * never claims the session and a real name can still arrive later.
   */
  recordAgentAuthor(sessionId: string, author: string | undefined): void {
    const s = this.sessions.get(sessionId);
    if (!s || s.author || !author) return;
    const name = author.trim().slice(0, MAX_SESSION_AUTHOR_LEN);
    if (!name || name === 'Agent') return;
    s.author = name;
    this.onChange?.();
  }

  /**
   * Count what a batch left for the reader, once it has succeeded: the row says
   * "left 4 comments". Apart from `agentCommentCount`, which counts questions
   * and critique cards too.
   */
  recordAgentPosted(sessionId: string, posted: Pick<AgentPosted, 'comments' | 'replies'>): void {
    const s = this.sessions.get(sessionId);
    if (!s || posted.comments + posted.replies === 0) return;
    const { comments, replies, at } = s.agentPosted;
    s.agentPosted = {
      comments: comments + posted.comments,
      replies: replies + posted.replies,
      // The row names the comments when there are any, so a reply after them
      // does not make them new.
      at: at && comments > 0 && posted.comments === 0 ? at : new Date().toISOString(),
    };
    this.onChange?.();
  }

  /**
   * Inverse of recordAgentComments — used by the agent-comments route when
   * a write succeeds but a subsequent step (addAsk, downstream validation)
   * fails and rolls back the markers. Without this, agentCommentCount stays
   * inflated relative to actual on-disk markers, breaking the addAsk-
   * requires-comments invariant and the silent-GC eligibility for the
   * lifetime of the session.
   */
  unrecordAgentComments(sessionId: string, count: number): void {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    s.agentCommentCount = Math.max(0, s.agentCommentCount - count);
    // A rolled-back post is not one a finished round can stand on (#244).
    s.agentPostSeq = Math.max(s.agentPostSeqAtRound, s.agentPostSeq - 1);
    this.onChange?.();
  }

  /**
   * Abort any open agent-origin sessions that have shown no activity within
   * AGENT_SILENT_TIMEOUT_MS. Called periodically to clean up hanging
   * sessions from agents that failed before posting OR before continuing.
   *
   * Activity is measured against `lastAgentActivityAt` (which the route
   * bumps for reply-only posts too) rather than `agentCommentCount` alone.
   * A long-running reply-only flow (agent posts comments, then replies for
   * several minutes) won't be silent-GC'd just because no NEW comments were
   * added. We still require `agentCommentCount > 0` as the protective
   * shortcut for established sessions.
   */
  gcSilentAgentSessions(): void {
    const now = Date.now();
    for (const s of this.sessions.values()) {
      if (s.status !== 'open') continue;
      if (s.origin !== 'agent') continue;
      // Once the agent has posted at least one comment, the session is
      // considered established; future activity is tracked by replies and
      // the heartbeat watchdog, not the silent-session GC.
      if (s.agentCommentCount > 0) continue;
      // Use lastAgentActivityAt if present (reply-only path), otherwise
      // fall back to createdAt for sessions where nothing has happened yet.
      const lastActivity = s.lastAgentActivityAt
        ? s.lastAgentActivityAt.getTime()
        : s.createdAt.getTime();
      // Shifted forward by livenessShiftMs (0 outside of a restored
      // session), so the server's downtime is invisible to the silence
      // timer without erasing whatever idling had already happened before
      // the crash. See livenessShiftMs's own doc comment on InternalSession.
      const effectiveActivity = lastActivity + s.livenessShiftMs;
      if (now - effectiveActivity < AGENT_SILENT_TIMEOUT_MS) continue;
      this.abort(s.id, 'agent_silent');
    }
  }

  /** Whether restore closed this question marker's ask in this session (#273). */
  isQuestionClosed(sessionId: string, commentId: string): boolean {
    return (
      this.sessions.get(sessionId)?.closedQuestions.some((q) => q.commentId === commentId) ?? false
    );
  }

  getPendingAsks(sessionId: string): PendingAsk[] {
    const result: PendingAsk[] = [];
    for (const ask of this.pendingAsks.values()) {
      if (ask.sessionId === sessionId) {
        result.push({
          askId: ask.askId,
          sessionId: ask.sessionId,
          kind: ask.kind,
          questions: ask.questions,
          createdAt: ask.createdAt,
        });
      }
    }
    return result;
  }

  /**
   * All pending asks across every session. Used by the file-save hook to
   * find asks whose questions may have just been answered inline, without
   * the caller having to know which session owns the file.
   */
  listPendingAsks(): PendingAsk[] {
    const result: PendingAsk[] = [];
    for (const ask of this.pendingAsks.values()) {
      result.push({
        askId: ask.askId,
        sessionId: ask.sessionId,
        kind: ask.kind,
        questions: ask.questions,
        createdAt: ask.createdAt,
      });
    }
    return result;
  }

  heartbeat(id: string): boolean {
    const s = this.sessions.get(id);
    if (!s || s.status !== 'open') return false;
    s.lastHeartbeatAt = new Date();
    return true;
  }

  startSweep(intervalMs: number): void {
    if (this.sweepHandle) clearInterval(this.sweepHandle);
    this.sweepHandle = setInterval(() => this.sweepStale(), intervalMs);
    if (typeof this.sweepHandle === 'object' && 'unref' in this.sweepHandle) {
      (this.sweepHandle as { unref: () => void }).unref();
    }
  }

  private sweepStale(): void {
    this.gcSilentAgentSessions();
    const now = Date.now();
    for (const [askId, settled] of this.settledAsks) {
      if (now - settled.at > TERMINAL_RETENTION_MS) this.settledAsks.delete(askId);
    }
    const heartbeatCutoff = now - HEARTBEAT_TIMEOUT_MS;
    const agentTimeoutCutoff = now - WAITING_FOR_AGENT_TIMEOUT_MS;
    for (const [id, s] of this.sessions.entries()) {
      if (s.status === 'open') {
        if (s.lastHeartbeatAt.getTime() < heartbeatCutoff) {
          if (
            this.deferClose(
              id,
              'browser_disconnected',
              () => {
                // The tab may have come back while the close was held.
                const current = this.sessions.get(id);
                if (
                  current &&
                  current.lastHeartbeatAt.getTime() >= Date.now() - HEARTBEAT_TIMEOUT_MS
                )
                  return;
                this.abort(id, 'browser_disconnected');
              },
              true,
            )
          )
            continue;
          this.abort(id, 'browser_disconnected');
        } else if (
          s.waitingForAgent &&
          s.waitingForAgentSince &&
          s.waitingForAgentSince.getTime() < agentTimeoutCutoff
        ) {
          // Agent didn't call mdr_continue_review in time. Unblock the
          // user so they can send another batch or finish the review.
          s.waitingForAgent = false;
          s.waitingForAgentSince = null;
          this.onChange?.();
        }
        continue;
      }
      // Terminal session — age it out once retention window has elapsed.
      if (s.terminalAt && s.terminalAt.getTime() < now - ENDED_REVIEW_RETENTION_MS) {
        this.sessions.delete(id);
      }
    }
  }

  dispose(): void {
    if (this.sweepHandle) {
      clearInterval(this.sweepHandle);
      this.sweepHandle = null;
    }
    for (const s of this.sessions.values()) {
      s.queuedBatch = null;
    }
    // Resolve any in-flight ask waiters BEFORE clearing the map. Otherwise
    // a `GET /api/.../asks/:askId/wait` handler holding a reference to the
    // waiter would hang indefinitely on dispose (matters most for tests).
    for (const ask of this.pendingAsks.values()) {
      ask.resolver({ status: 'no_reply', reason: 'cancelled' });
    }
    this.sessions.clear();
    this.pendingAsks.clear();
    this.reservations.clear();
    this.closeHolds.clear();
    this.recentlyDoneIds.clear();
    this.settledAsks.clear();
  }

  /**
   * A JSON-safe snapshot of everything the spec's "Saved" table calls out
   * (#116): sessions, pending asks, and recent settled-ask results. Pure:
   * no I/O, no clock reads beyond what each session already recorded, so
   * session-persistence.ts can call it on whatever cadence it likes and the
   * store never has to know a file exists.
   *
   * Deliberately excluded, per the design doc's "not saved, rebuilt on
   * load" list: resolver/waiter/doneResolver/doneWaiter (promises don't
   * survive JSON anyway) and parkedWaitCount (always 0 on a fresh process).
   * lastHeartbeatAt IS saved (below): restoreState needs it to tell how
   * stale a session already was, rather than treating every open session as
   * freshly seen (#116 follow-up). recentlyDoneIds is also left out: it
   * exists only to answer a late mdr_wait after in-memory GC, which
   * restoreState already handles by keeping terminal sessions for
   * ENDED_REVIEW_RETENTION_MS.
   */
  exportState(): PersistedStoreState {
    const sessions: PersistedSession[] = [];
    for (const s of this.sessions.values()) {
      sessions.push({
        id: s.id,
        filePaths: [...s.filePaths],
        originalFilePaths: [...s.originalFilePaths],
        fileAddedAt: s.fileAddedAt ? { ...s.fileAddedAt } : undefined,
        enableResolve: s.enableResolve,
        origin: s.origin,
        clientId: s.clientId,
        author: s.author,
        createdAt: s.createdAt.toISOString(),
        lastHeartbeatAt: s.lastHeartbeatAt.toISOString(),
        lastAgentActivityAt: s.lastAgentActivityAt ? s.lastAgentActivityAt.toISOString() : null,
        status: s.status,
        sentCommentIds: [...s.sentCommentIds],
        sentReplyIds: [...s.sentReplyIds],
        waitingForAgent: s.waitingForAgent,
        waitingForAgentSince: s.waitingForAgentSince ? s.waitingForAgentSince.toISOString() : null,
        agentCommentCount: s.agentCommentCount,
        livenessShiftMs: s.livenessShiftMs,
        ...(s.lastDeck ? { lastDeck: { ...s.lastDeck } } : {}),
        ...(s.lastGiven ? { lastGiven: { ...s.lastGiven } } : {}),
        agentPosted: { ...s.agentPosted },
        agentRounds: s.agentRounds,
        awaitingAgentReturn: s.awaitingAgentReturn,
        answersOut: s.answersOut,
        agentPostSeq: s.agentPostSeq,
        agentPostSeqAtRound: s.agentPostSeqAtRound,
        ...(s.closedQuestions.length > 0
          ? { closedQuestions: s.closedQuestions.map((q) => ({ ...q })) }
          : {}),
        ...(s.readerEdits.size > 0
          ? {
              readerEdits: [...s.readerEdits].map(([path, edit]): [string, ReaderEdit] => [
                path,
                { ...edit },
              ]),
            }
          : {}),
        ...(s.lastBatch ? { lastBatch: { ...s.lastBatch, polls: [...s.lastBatch.polls] } } : {}),
        sessionDoneAt: s.sessionDoneAt ? s.sessionDoneAt.toISOString() : null,
        terminalReason: s.terminalReason,
        terminalAt: s.terminalAt ? s.terminalAt.toISOString() : null,
        terminalResult: s.terminalResult,
        queuedBatch: s.queuedBatch
          ? {
              commentIds: [...s.queuedBatch.commentIds],
              replyIds: [...s.queuedBatch.replyIds],
              revisitIds: [...s.queuedBatch.revisitIds],
              commentCountsByPath: [...s.queuedBatch.commentCountsByPath.entries()],
              ...(s.queuedBatch.filePaths ? { filePaths: [...s.queuedBatch.filePaths] } : {}),
            }
          : null,
      });
    }

    const pendingAsks: PersistedStoreState['pendingAsks'] = [];
    for (const ask of this.pendingAsks.values()) {
      pendingAsks.push({
        askId: ask.askId,
        sessionId: ask.sessionId,
        kind: ask.kind,
        questions: [...ask.questions],
        createdAt: ask.createdAt,
        ...(ask.sending ? { sending: true } : {}),
        ...(ask.sendRecord ? { sendResult: ask.sendRecord } : {}),
      });
    }

    const settledAsks: PersistedStoreState['settledAsks'] = [];
    for (const [askId, settled] of this.settledAsks) {
      settledAsks.push({
        askId,
        sessionId: settled.sessionId,
        result: settled.result,
        at: settled.at,
      });
    }

    return { sessions, pendingAsks, settledAsks };
  }

  /**
   * Rebuild this store's state from a snapshot exportState() produced
   * elsewhere, after a round trip through JSON (#116). Only meaningful on a
   * store that has never held a session: the server calls this once, after
   * it starts listening but before any request about a review is allowed to
   * run (they are held until the restore finishes, via holdRequestsUntilOpen
   * in session-persistence.ts and holdReviewsUntil in index.ts), so nothing
   * else can observe a half-restored store.
   *
   * `now` stands in for the restart moment and `savedAt` for the file's own
   * saved-at timestamp (both parameters, not Date.now() and the file's value
   * read directly, so tests can pick them). Every session's heartbeat clock,
   * and the silence clock gcSilentAgentSessions checks it against, are
   * shifted forward by `now - savedAt` (the server's downtime) rather than
   * reset to `now`: the outage itself must never count against a live tab or
   * agent, but whatever idling had already happened before the crash must
   * still count against the budget it already used. Any session whose
   * terminal state is older than ENDED_REVIEW_RETENTION_MS is dropped rather
   * than restored, so a long-dead session doesn't reappear as if it just
   * ended. Never touches a markdown file and never fires onSessionAborted /
   * onAsksClosedOnDone: those callbacks exist to keep a file's markers in
   * sync with a session ending just now, and nothing ended just now here.
   *
   * `isPathAllowed` is the server's trusted-folder check as of this boot
   * (#255). The folders can shrink across a restart, so a file the server no
   * longer trusts is taken out of every session that names it. An open
   * session left with no file is not restored, the same as one past the
   * restore window; an ended one is kept, emptied, so a late poll still gets
   * its result (an ended session never touches its files again). A pending
   * ask with a question in such a file is settled as no_reply/file_untrusted
   * rather than dropped, so the agent waiting on it gets an answer instead of
   * a 404; those asks are returned so the caller can clear their flags in the
   * files it still trusts. originalFilePaths is left whole: it is never read
   * or written, only matched by findOpenSession, and trimming it would let a
   * smaller request join a session that started larger. Omitted, every path
   * is kept.
   */
  restoreState(
    state: PersistedStoreState,
    opts: { now: Date; savedAt: number; isPathAllowed?: (path: string) => boolean },
  ): { untrustedAsks: PendingAsk[] } {
    if (this.sessions.size > 0 || this.pendingAsks.size > 0) {
      throw new Error('restoreState must be called on a store that has not created a session yet');
    }
    const { now, savedAt } = opts;
    const isPathAllowed = opts.isPathAllowed ?? (() => true);
    // Floored at 0: loadPersistedState already rejects a savedAt in the
    // future before this ever runs, so a negative value here would only mean
    // a caller passed inconsistent now/savedAt values directly (as a test
    // might), not a real clock skew case this needs to handle gracefully.
    const downtimeMs = Math.max(0, now.getTime() - savedAt);

    const retentionCutoff = now.getTime() - ENDED_REVIEW_RETENTION_MS;
    for (const persisted of state.sessions) {
      if (
        persisted.status !== 'open' &&
        persisted.terminalAt &&
        Date.parse(persisted.terminalAt) < retentionCutoff
      ) {
        continue; // too old to still matter; nobody can still be polling for it
      }

      const filePaths = persisted.filePaths.filter(isPathAllowed);
      if (persisted.status === 'open' && filePaths.length === 0) continue;
      // A queued batch keeps only the counts of files still allowed. One whose
      // counted files were all dropped carries only work in files the server
      // may no longer show, so it is not delivered. The ids themselves carry
      // no file, so a batch with some files left keeps all of them.
      let queuedBatch: InternalSession['queuedBatch'] = null;
      if (persisted.queuedBatch) {
        const savedCounts = persisted.queuedBatch.commentCountsByPath;
        const counts = savedCounts.filter(([path]) => isPathAllowed(path));
        const named = persisted.queuedBatch.filePaths?.filter(isPathAllowed);
        if ((savedCounts.length === 0 || counts.length > 0) && named?.length !== 0) {
          queuedBatch = {
            commentIds: [...persisted.queuedBatch.commentIds],
            replyIds: [...(persisted.queuedBatch.replyIds ?? [])],
            revisitIds: [...(persisted.queuedBatch.revisitIds ?? [])],
            commentCountsByPath: new Map(counts),
            filePaths: named,
          };
        }
      }
      const fileAddedAt = persisted.fileAddedAt
        ? Object.fromEntries(
            Object.entries(persisted.fileAddedAt).filter(([path]) => isPathAllowed(path)),
          )
        : undefined;

      let resolver!: (result: ReviewResult) => void;
      const waiter = new Promise<ReviewResult>((resolve) => {
        resolver = resolve;
      });
      if (persisted.status !== 'open' && persisted.terminalResult) {
        // Resolve immediately: an agent whose /wait poll reconnects after
        // the restart must see the same terminal result it would have
        // gotten without one (this is the whole point of #116).
        resolver(persisted.terminalResult);
      }

      // sessionDoneAt is only ever set on agent-origin sessions (via
      // setSessionDone, or the finish/abort/sweep paths through
      // markDoneWaiterResolved), so this one check covers both "terminal
      // agent-origin session" and "session with sessionDoneAt" from the
      // design doc's restore rules.
      const doneWaiter: Promise<void> | null = persisted.sessionDoneAt ? Promise.resolve() : null;

      const session: InternalSession = {
        id: persisted.id,
        filePaths,
        originalFilePaths: [...persisted.originalFilePaths],
        fileAddedAt,
        enableResolve: persisted.enableResolve,
        origin: persisted.origin,
        clientId: persisted.clientId,
        author: persisted.author,
        createdAt: new Date(persisted.createdAt),
        // Shifted forward by the downtime rather than reset to `now`: a
        // heartbeat that was already 20 minutes old when the server saved
        // its state must still read as 20 minutes old after restore, not as
        // freshly seen. Resetting to `now` (the old behavior) revived
        // sessions whose tab was already gone before the restart, reopening
        // findOpenSession's dedupe pool and the 30-minute heartbeat sweep
        // window as if the tab had just been seen (#116 follow-up).
        lastHeartbeatAt: new Date(Date.parse(persisted.lastHeartbeatAt) + downtimeMs),
        lastAgentActivityAt: persisted.lastAgentActivityAt
          ? new Date(persisted.lastAgentActivityAt)
          : null,
        status: persisted.status,
        ...sentWithoutQueue(persisted, queuedBatch ? null : persisted.queuedBatch),
        waitingForAgent: persisted.waitingForAgent,
        // Shifted like lastHeartbeatAt: the agent's 60 seconds to pick up a
        // sent batch cannot run while the server is down, or the banner
        // stops showing the agent at work before it could re-poll.
        waitingForAgentSince: persisted.waitingForAgentSince
          ? new Date(Date.parse(persisted.waitingForAgentSince) + downtimeMs)
          : null,
        resolver,
        waiter,
        // Nobody can be parked on a promise that was just recreated.
        parkedWaitCount: 0,
        parkedPolls: [],
        // Whole, like a terminal result: it was given out before the restart,
        // and its comments count as sent.
        lastBatch: persisted.lastBatch
          ? { ...persisted.lastBatch, polls: [...persisted.lastBatch.polls] }
          : null,
        terminalAt: persisted.terminalAt ? new Date(persisted.terminalAt) : null,
        queuedBatch,
        agentCommentCount: persisted.agentCommentCount,
        sessionDoneAt: persisted.sessionDoneAt ? new Date(persisted.sessionDoneAt) : null,
        terminalReason: persisted.terminalReason,
        doneResolver: null,
        doneWaiter,
        terminalResult: persisted.terminalResult,
        livenessShiftMs:
          (Number.isFinite(persisted.livenessShiftMs) ? (persisted.livenessShiftMs as number) : 0) +
          downtimeMs,
        ...(persisted.lastDeck ? { lastDeck: { ...persisted.lastDeck } } : {}),
        ...(persisted.lastGiven ? { lastGiven: { ...persisted.lastGiven } } : {}),
        agentPosted: {
          comments: countOrZero(persisted.agentPosted?.comments),
          replies: countOrZero(persisted.agentPosted?.replies),
          at: persisted.agentPosted?.at ?? null,
        },
        agentRounds: countOrZero(persisted.agentRounds),
        awaitingAgentReturn: persisted.awaitingAgentReturn === true,
        answersOut: persisted.answersOut === true,
        agentPostSeq: countOrZero(persisted.agentPostSeq),
        agentPostSeqAtRound: countOrZero(persisted.agentPostSeqAtRound),
        closedQuestions: (persisted.closedQuestions ?? []).map((q) => ({ ...q })),
        readerEdits: new Map(
          (persisted.readerEdits ?? [])
            .filter(([path]) => isPathAllowed(path))
            .map(([path, edit]) => [path, { ...edit }]),
        ),
        toldEdits: new Map(),
      };

      this.sessions.set(session.id, session);
    }

    const untrustedAsks: PendingAsk[] = [];
    for (const ask of state.pendingAsks) {
      // Checked before the session: an ask whose session was dropped for the
      // same reason still owes its agent an answer (getSettledAsk is read
      // before the session lookup on /asks/:askId/wait).
      if (ask.questions.some((q) => !isPathAllowed(q.filePath))) {
        untrustedAsks.push({
          askId: ask.askId,
          sessionId: ask.sessionId,
          kind: ask.kind === 'focus' ? 'focus' : 'ask',
          questions: [...ask.questions],
          createdAt:
            typeof ask.createdAt === 'string' && ask.createdAt.length > 0
              ? ask.createdAt
              : now.toISOString(),
        });
        continue;
      }
      const session = this.sessions.get(ask.sessionId);
      // A session that didn't survive restore (dropped above, or never
      // existed) or that already ended can't still be waiting on a reply.
      if (!session || session.status !== 'open') continue;
      let settle!: (result: AskResult) => void;
      const waiter = new Promise<AskResult>((resolve) => {
        settle = resolve;
      });
      // Mirrors addAsk's resolver: every way an ask ends still needs to land
      // in settledAsks so a poll that arrives after it is answered.
      const resolver = (result: AskResult) => {
        const named = this.withEditedFiles(ask.sessionId, result);
        this.rememberSettledAsk(ask.askId, ask.sessionId, named);
        this.oweHandBacks(ask.sessionId, ask.questions, result);
        settle(named);
      };
      const sendRecord = (ask.kind === 'focus' && ask.sendResult) || null;
      this.pendingAsks.set(ask.askId, {
        askId: ask.askId,
        sessionId: ask.sessionId,
        // A file saved before decks existed has no kind; those were all asks.
        // Losing 'focus' here would let the inline-reply sweep deliver a deck
        // the moment the reader saves, before they chose to send it.
        kind: ask.kind === 'focus' ? 'focus' : 'ask',
        questions: [...ask.questions],
        // A file saved before asks carried a time has none; the restore time
        // is the best a restart can say.
        createdAt:
          typeof ask.createdAt === 'string' && ask.createdAt.length > 0
            ? ask.createdAt
            : now.toISOString(),
        resolver,
        waiter,
        // A stored result means the restart cut its send short. It goes on being
        // sent, and holds the session's closes, until reconcileRestoredSends
        // settles or clears it against the file.
        sending: sendRecord !== null,
        sendHold: sendRecord && this.holdClose(ask.sessionId),
        sendRecord,
        releaseRequested: false,
      });
    }

    for (const settled of state.settledAsks) {
      if (now.getTime() - settled.at > TERMINAL_RETENTION_MS) continue;
      this.settledAsks.set(settled.askId, {
        sessionId: settled.sessionId,
        result: settled.result,
        at: settled.at,
      });
    }
    // After the saved results: they are the newest, and the map evicts in
    // insertion order once it reaches its cap.
    for (const ask of untrustedAsks) {
      const session = this.sessions.get(ask.sessionId);
      for (const q of ask.questions) {
        if (session && !session.closedQuestions.some((c) => c.commentId === q.commentId)) {
          session.closedQuestions.push({
            commentId: q.commentId,
            filePath: q.filePath,
            ...(q.afterReplyId !== undefined ? { afterReplyId: q.afterReplyId } : {}),
            ...(q.prevSessionId !== undefined ? { prevSessionId: q.prevSessionId } : {}),
            ...(q.reopenedFrom !== undefined ? { reopenedFrom: { ...q.reopenedFrom } } : {}),
          });
        }
      }
      this.rememberSettledAsk(ask.askId, ask.sessionId, {
        status: 'no_reply',
        reason: 'file_untrusted',
      });
    }
    return { untrustedAsks };
  }

  /** See ReviewSession.agentWaiting. */
  private isAgentWaiting(s: InternalSession): boolean {
    if (s.answersOut) return false;
    if (s.origin === 'user') return !s.awaitingAgentReturn && s.queuedBatch === null;
    // Starting to wait brings the round up to the last post (waitForSessionDone).
    return s.agentPostSeq > 0 && s.agentPostSeqAtRound === s.agentPostSeq;
  }

  private toPublic(s: InternalSession): ReviewSession {
    return {
      id: s.id,
      filePaths: [...s.filePaths],
      fileAddedAt: s.fileAddedAt ? { ...s.fileAddedAt } : undefined,
      enableResolve: s.enableResolve,
      origin: s.origin,
      clientId: s.clientId,
      createdAt: s.createdAt,
      lastHeartbeatAt: s.lastHeartbeatAt,
      lastAgentActivityAt: s.lastAgentActivityAt ? s.lastAgentActivityAt.toISOString() : null,
      author: s.author,
      status: s.status,
      sentCommentIds: [...s.sentCommentIds],
      sentReplyIds: [...s.sentReplyIds],
      waitingForAgent: s.waitingForAgent,
      agentRounds: s.agentRounds,
      hasQueuedBatch: s.queuedBatch !== null,
      ...(s.queuedBatch?.revisitIds.length
        ? { queuedRevisitIds: [...s.queuedBatch.revisitIds] }
        : {}),
      ...(s.lastDeck ? { lastDeck: { ...s.lastDeck } } : {}),
      agentWaiting: this.isAgentWaiting(s),
      openQuestions: this.getPendingAsks(s.id)
        .filter((ask) => ask.kind === 'ask')
        .flatMap((ask) => ask.questions)
        .map(({ commentId, filePath }) => ({ commentId, filePath })),
      ...(s.lastGiven ? { lastGiven: { ...s.lastGiven } } : {}),
      agentPosted: { ...s.agentPosted },
      ...(s.toldEdits.size > 0 ? { toldEdits: Object.fromEntries(s.toldEdits) } : {}),
    };
  }
}
