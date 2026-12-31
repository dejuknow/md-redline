/**
 * Shared types for the MCP stdio server module. Kept in their own file so
 * the handler, client, and SDK wiring can import them without forming a
 * dependency cycle.
 */

export type RequestReviewInput =
  // Optional on purpose: `undefined` means "the caller did not say", which the
  // server resolves from the reader's saved preference. Coercing it to a
  // boolean here made that inheritance unreachable.
  | { mode: 'new'; filePaths: string[]; enableResolve?: boolean }
  | { mode: 'continue'; sessionId: string };

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string };

export interface CreateSessionResult {
  sessionId: string;
  url: string;
  /** False when the server returned an existing open session for the same files. */
  created?: boolean;
  /**
   * The session's origin. The server filters dedupe by origin, so a fresh
   * create-or-attach should always return the requested origin. The handler
   * asserts on this defensively so a future server bug doesn't silently
   * attach an agent flow to a user-origin session (the two have incompatible
   * terminal-state semantics).
   */
  origin?: 'user' | 'agent';
}

/**
 * `editedFiles` names the files whose text the user changed themselves, on
 * every result below that sends the agent back to work. Absent when there are
 * none, and from a server that predates it.
 */
interface WithEditedFiles {
  editedFiles?: string[];
}

export type WaitResult =
  | ({ status: 'batch'; prompt: string; commentIds: string[] } & WithEditedFiles)
  | ({ status: 'done'; prompt?: string; leftUnsent?: true } & WithEditedFiles)
  | ({ status: 'aborted'; reason: string } & WithEditedFiles)
  | { status: 'pending' };

export interface CreateSessionInput {
  filePaths: string[];
  /**
   * Omit to let the server resolve it from the reader's saved preference.
   * JSON.stringify drops an undefined key, so the field simply does not reach
   * the wire, which is what the route reads as "not specified".
   */
  enableResolve?: boolean;
  /** Origin of the session. Defaults to 'user' on the server when omitted. */
  origin?: 'user' | 'agent';
  /**
   * Opaque caller identity scoping server-side dedupe. The client fills
   * this with a process-scoped UUID so two different agents (two MCP
   * server processes) reviewing the same files get distinct sessions.
   */
  clientId?: string;
}

export interface AskQuestion {
  filePath: string;
  /** Exact text the question refers to. Give this or `commentId`, not both. */
  anchor?: string;
  /**
   * Ask on an existing comment thread instead of a new anchored marker, e.g.
   * to answer a Discuss verdict from mdr_critique.
   */
  commentId?: string;
  text: string;
  /** Agent name shown in the mdr UI for this question (e.g. "Claude", "Codex").
   *  Falls back to "Agent" when absent. */
  author?: string;
  contextBefore?: string;
  contextAfter?: string;
}

export interface AskInput {
  sessionId: string;
  questions: AskQuestion[];
}

import type { AskNoReplyReason, CarriedComment, DecidedDecision } from '../review-sessions';
export type { AskNoReplyReason, CarriedComment, DecidedDecision };

export type AskWaitResult =
  | ({
      status: 'reply';
      replies: Array<{ questionIndex: number; text: string }>;
      totalQuestions: number;
    } & WithEditedFiles)
  | ({ status: 'no_reply'; reason: AskNoReplyReason } & WithEditedFiles)
  /** The long-poll timeout elapsed with the ask still open; poll again. */
  | { status: 'pending' }
  | ({
      status: 'decided';
      decisions: DecidedDecision[];
      comments?: CarriedComment[];
    } & WithEditedFiles);

export interface FocusDecisionInput {
  anchor: string;
  contextBefore?: string;
  contextAfter?: string;
  question: string;
  why: string;
  stakes: 'blocks' | 'shapes' | 'minor';
  options: Array<{ label: string; detail?: string }>;
  suggested?: number;
  /** What would make the suggested option the wrong call. Required with `suggested`. */
  unless?: string;
  cites?: Array<{ anchor: string; note?: string }>;
}

export interface FocusInput {
  filePath: string;
  /** Post the deck into this open review rather than one of its own (#503). */
  sessionId?: string;
  decisions: FocusDecisionInput[];
  author?: string;
}

export interface PostFocusResult {
  askId: string;
  commentIds: string[];
  warnings: string[];
  /** Who opened the review the deck went into. Absent from a server before #503. */
  origin?: 'user' | 'agent';
}

export interface PostAgentCommentsResult {
  askId: string;
}

export interface ReviewComment {
  filePath: string;
  anchor: string;
  text: string;
  author?: string;
  contextBefore?: string;
  contextAfter?: string;
}

export interface ReviewReply {
  filePath: string;
  commentId: string;
  text: string;
  author?: string;
}

export interface PostReviewArgs {
  comments?: ReviewComment[];
  replies?: ReviewReply[];
  // expectsReply removed — always fire-and-forget
}

interface ReviewPayload {
  comments?: Array<{
    filePath: string;
    anchor: string;
    text: string;
    author?: string;
    contextBefore?: string;
    contextAfter?: string;
  }>;
  replies?: Array<{ filePath: string; commentId: string; text: string; author?: string }>;
}

/**
 * Two ways to name the session a batch lands in, mutually exclusive:
 *
 *   { filePaths }  create-or-attach an agent-origin session for those files.
 *   { sessionId }  post into a session that already exists — including the
 *                  user-origin session an `mdr_request_review` handoff opened,
 *                  which the filePaths form can never reach because dedupe
 *                  filters on origin. Without this, replying to a review the
 *                  user is reading costs them a second session, tab, and banner.
 *
 * `enableResolve` belongs only to the creating form; an existing session's
 * resolve mode was fixed when it was created.
 */
export type ReviewInput = ReviewPayload &
  (
    | { filePaths: string[]; enableResolve?: boolean; sessionId?: never }
    | { sessionId: string; filePaths?: never; enableResolve?: never }
  );

export interface WaitInput {
  sessionId: string;
}

/** mdr_add_files: widen an open session with more files (#117). */
export interface AddFilesInput {
  sessionId: string;
  filePaths: string[];
}

export interface AddFilesResult {
  sessionId: string;
  /** Every file the session covers now, in order. */
  filePaths: string[];
  /** The files this call added; empty when the session already covered them all. */
  added: string[];
}

export interface BaselineInput {
  filePaths: string[];
  agentName?: string;
}

export interface BaselineMeta {
  path: string;
  capturedAt: number;
  agentName?: string;
  bytes: number;
}

export interface CaptureBaselineResult {
  baselines: BaselineMeta[];
}

export interface ListBaselinesResult {
  baselines: BaselineMeta[];
}

export type WaitForReviewResult =
  | ({ status: 'done'; leftUnsent?: true } & WithEditedFiles)
  | { status: 'pending' }
  /**
   * The session ended without the user explicitly clicking End review — they
   * cancelled, the browser disconnected, the agent timed out (agent_silent),
   * or the agent invoked /finish from the legacy user-batch flow. The agent
   * should treat this as "no engagement" rather than "user finished".
   */
  | ({
      status: 'aborted';
      reason: 'user_cancelled' | 'browser_disconnected' | 'agent_silent' | 'finished';
    } & WithEditedFiles);

export interface PostReviewResult {
  askId?: string;
  commentIds?: string[];
  commentsWritten: number;
  repliesWritten: number;
  failedComments?: number[];
  failedReplies?: number[];
  /** Whose session it was posted into. Absent from a server older than #78. */
  origin?: 'user' | 'agent';
}

export interface MdrClient {
  grantAccess(paths: string[]): Promise<void>;
  createSession(input: CreateSessionInput): Promise<CreateSessionResult>;
  /**
   * Long-poll. `signal`, when given, only governs the reconnect retry a
   * dropped connection gets (see `withReconnect` in client.ts): an already
   * aborted signal skips retrying and an abort mid-retry wakes the wait
   * early, but the signal is never handed to the underlying fetch, so a
   * request already in flight still runs to the server's own timeout.
   */
  waitForSession(
    sessionId: string,
    timeoutSeconds?: number,
    signal?: AbortSignal,
  ): Promise<WaitResult>;
  abortSession(sessionId: string): Promise<void>;
  postAgentComments(sessionId: string, questions: AskQuestion[]): Promise<PostAgentCommentsResult>;
  /** Long-poll: cancel via releaseAsk, not `signal`, which (like the other
   * two long polls) only governs the reconnect retry; see waitForSession. */
  waitForAsk(
    sessionId: string,
    askId: string,
    timeoutSeconds?: number,
    signal?: AbortSignal,
  ): Promise<AskWaitResult>;
  postReview(sessionId: string, args: PostReviewArgs): Promise<PostReviewResult>;
  releaseAsk(sessionId: string, askId: string): Promise<void>;
  /** Long-poll: server's 90s timeout bounds the wait; `signal` only governs
   * the reconnect retry, not the fetch itself. See waitForSession. */
  waitForReview(
    sessionId: string,
    timeoutSeconds?: number,
    signal?: AbortSignal,
  ): Promise<WaitForReviewResult>;
  /** POST /api/baselines. Returns immediately; the server reads the files itself. */
  captureBaseline(input: BaselineInput): Promise<CaptureBaselineResult>;
  /** POST /api/review-sessions/:id/files. Paths must already be granted. */
  addSessionFiles(sessionId: string, filePaths: string[]): Promise<AddFilesResult>;
  /** GET /api/baselines. Resolves { baselines: [] } on a non-ok response rather than throwing. */
  listBaselines(): Promise<ListBaselinesResult>;
  /**
   * GET /api/review-sessions/:id, returning its canonical filePaths. Resolves
   * [] on a non-ok response rather than throwing.
   */
  getSessionFilePaths(sessionId: string): Promise<string[]>;
  /** POST /api/review-sessions/:id/focus. Throws with `failedDecisions` on a missing anchor. */
  postFocus(
    sessionId: string,
    payload: { filePath: string; decisions: FocusDecisionInput[]; author?: string },
  ): Promise<PostFocusResult>;
}

export interface ToolCallContext {
  client: MdrClient;
  openInBrowser: (url: string) => Promise<void>;
  baseUrl: string;
  /**
   * Called with a short human-readable status message while the tool call
   * is waiting for the user. The caller is responsible for translating the
   * message into the appropriate MCP protocol shape (e.g. progress
   * notifications). Optional — if absent, no progress updates are sent.
   */
  sendProgress?: (message: string) => void;
  /**
   * Cancellation signal. When the MCP client cancels the tool call, this
   * signal fires and we promptly POST /abort to release the server session
   * so we don't leave a 30-second orphan waiting for the heartbeat sweep.
   */
  signal?: AbortSignal;
}

export interface ToolCallResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

export interface RunMcpServerOptions {
  /**
   * Getter for the web server base URL. Called on every tool call so the
   * bin script can refresh the port after `ensureServerRunning` without any
   * module-level mutable state or ordering concerns.
   */
  getBaseUrl: () => string;
  openInBrowser: (url: string) => Promise<void>;
  ensureServerRunning: () => Promise<void>;
  /** Where the reader's preferences live. Defaults to the resolved home directory. */
  homeDir?: string;
}
