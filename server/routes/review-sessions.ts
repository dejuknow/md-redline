import { randomUUID } from 'crypto';
import type { Hono } from 'hono';
import { extname } from 'path';
import { isMarkdownExtension } from '../../src/lib/markdown-path';
import type {
  AskQuestion,
  OwedHandBack,
  PendingAsk,
  ReviewSessionStore,
  SessionOrigin,
} from '../review-sessions';
import {
  appendReply,
  insertComment,
  parseComments,
  removeComment,
  removeReply,
  transformCommentMarkers,
} from '../../src/lib/comment-parser';
import { isAgentThreadReply } from '../../src/lib/agent-asks';
import { replyKey } from '../../src/lib/answered-comments';
import { getEffectiveStatus, type MdComment } from '../../src/types';

/**
 * Deliver inline replies to pending asks.
 *
 * When the user answers an agent question via the comment sidebar, addReply
 * stores the reply inside the marker on disk (and clears expectsReply), but
 * nothing resolves the in-memory ask waiter: the agent would keep blocking
 * and eventually be told "no reply" even though the answer is sitting in the
 * file. This helper closes that gap by reading the markers back and resolving
 * asks whose questions now carry replies.
 *
 * Two call sites with different strictness:
 * - file-save hook (`requireComplete: true`): resolve only asks where EVERY
 *   question has a reply. The user may still be answering the rest; a partial
 *   eager resolve would cut them off mid-batch.
 * - /agent-done (`requireComplete: false`): the user explicitly finished, so
 *   deliver whatever replies exist. Questions without replies surface to the
 *   agent as unanswered ("N of M").
 *
 * Best-effort by design: a file that fails to read or parse skips its ask
 * (the ask then falls through to the normal done/abort paths).
 *
 * Focus decks are never delivered here: their verdicts sit on disk while
 * the user is still working, and only /decisions/send resolves them.
 *
 * Returns one entry per resolved ask. `unanswered` lists the questions that
 * had no reply at delivery time (only possible with requireComplete: false):
 * their markers still carry expectsReply:true on disk and bypass the
 * onAsksClosedOnDone cleanup (resolveReplies already removed the ask), so
 * the caller is responsible for clearing those flags.
 *
 * A question asked on an existing thread (`afterReplyId` set) is answered
 * only by replies after its question reply that are not the agent's; if the
 * question reply is gone, nothing answers it.
 */
export interface DeliveredAsk {
  askId: string;
  sessionId: string;
  unanswered: PendingAsk['questions'];
  /** Every question of the ask, answered or not. */
  questions: PendingAsk['questions'];
}

/** The replies on a marker that can answer this question. */
function answerReplies(
  marker: MdComment | undefined,
  q: Pick<AskQuestion, 'afterReplyId'>,
): MdComment['replies'] {
  const replies = marker?.replies ?? [];
  if (q.afterReplyId === undefined) return replies;
  const at = replies.findIndex((r) => r.id === q.afterReplyId);
  if (at < 0) return [];
  return replies.slice(at + 1).filter((r) => !isAgentThreadReply(r));
}

/** Takes the pending flag off a marker. */
function stopAsking(cm: MdComment) {
  if (!cm.expectsReply) return { type: 'keep' } as const;
  const comment = { ...cm };
  delete comment.expectsReply;
  return { type: 'replace', comment } as const;
}

/** What becomes of the marker of a question that has ended: it goes, unless the
 *  reader has written on it. Their words stay, and it stops asking. */
export function endQuestionMarker(cm: MdComment) {
  const written = cm.replies?.some((r) => !isAgentThreadReply(r) && r.text.trim());
  return written ? stopAsking(cm) : ({ type: 'remove' } as const);
}

/** True for a question asked on an existing thread rather than a new marker. */
export function isFollowUp(q: AskQuestion): boolean {
  return q.afterReplyId !== undefined;
}

/** What releasing a question's marker reads from it. */
export type ReleasableQuestion = Pick<
  AskQuestion,
  'commentId' | 'filePath' | 'afterReplyId' | 'prevSessionId' | 'reopenedFrom'
>;

/** The questions of a delivered ask whose markers still need closing. */
export const endedQuestionsOf = (d: DeliveredAsk) => ({
  sessionId: d.sessionId,
  questions: [...d.unanswered, ...d.questions.filter((q) => isFollowUp(q))],
});

export interface AskMarkerDeps {
  reviewSessions: ReviewSessionStore;
  transformFile: ReviewSessionRoutesDeps['transformFile'];
  notifyFileChanged: (resolvedPath: string) => void;
}

/**
 * The marker of a thread a question was asked on, as it should be once that
 * question has ended: no pending flag, back with the session that owned it
 * before, and resolved again if the question reopened it and no reader reply
 * follows. Null when the marker is no longer that question's (another session
 * has it, or the question reply is gone).
 */
function handedBack(cm: MdComment, owed: OwedHandBack): MdComment | null {
  if (cm.sessionId !== owed.sessionId) return null;
  if (!(cm.replies ?? []).some((r) => r.id === owed.afterReplyId)) return null;
  const cleared = { ...cm };
  delete cleared.expectsReply;
  if (owed.prevSessionId !== undefined) cleared.sessionId = owed.prevSessionId;
  else delete cleared.sessionId;
  const answered = (answerReplies(cm, owed) ?? []).some((r) => r.text.trim().length > 0);
  if (owed.reopenedFrom && !answered) {
    const { status, resolved } = owed.reopenedFrom;
    if (status !== undefined) cleared.status = status;
    else delete cleared.status;
    if (resolved !== undefined) cleared.resolved = resolved;
    else delete cleared.resolved;
  }
  return cleared;
}

/**
 * Take the pending flags off the markers of asks that ended, keeping every
 * marker and every reply. A question's own marker loses `expectsReply`. A
 * question asked on an existing thread loses `expectsReply` and `sessionId`,
 * and only while the marker is still this ask's: its `sessionId` is the ask's
 * session, the question reply (the token) is still on it, and no live ask has
 * taken the thread since. If that question reopened a resolved thread and no
 * reader reply follows it, the thread is resolved again. Best-effort per
 * file; failures are logged.
 */
export async function releaseAskMarkers(
  deps: AskMarkerDeps,
  asks: ReadonlyArray<{ sessionId: string; questions: readonly ReleasableQuestion[] }>,
): Promise<void> {
  const byFile = new Map<string, Map<string, OwedHandBack>>();
  for (const ask of asks) {
    for (const q of ask.questions) {
      const targets = byFile.get(q.filePath) ?? new Map<string, OwedHandBack>();
      targets.set(q.commentId, {
        sessionId: ask.sessionId,
        afterReplyId: q.afterReplyId,
        prevSessionId: q.prevSessionId,
        reopenedFrom: q.reopenedFrom,
      });
      byFile.set(q.filePath, targets);
    }
  }
  for (const [filePath, targets] of byFile) {
    // Threads another question holds, or is being asked on.
    const held = new Set<string>();
    try {
      const { original, updated } = await deps.transformFile(filePath, (current) => {
        // Run again when the file changed under it.
        held.clear();
        return transformCommentMarkers(current, (cm) => {
          const target = cm?.id ? targets.get(cm.id) : undefined;
          if (!cm || !target) return { type: 'keep' };
          // Another live question holds this marker now; its flags are its own.
          if (deps.reviewSessions.isThreadAsked(filePath, cm.id)) {
            held.add(cm.id);
            return { type: 'keep' };
          }
          if (target.afterReplyId === undefined) return stopAsking(cm);
          const back = handedBack(cm, target);
          return back ? { type: 'replace', comment: back } : { type: 'keep' };
        });
      });
      // Still owed after a failed write, and on a held thread: the question
      // there may yet be refused (`abandonClaims`), and a later one still has
      // to find out whose the thread is.
      for (const [commentId, target] of targets) {
        if (held.has(commentId)) continue;
        deps.reviewSessions.settleHandBack(filePath, commentId, target.afterReplyId);
      }
      if (updated !== null && updated !== original) deps.notifyFileChanged(filePath);
    } catch (err) {
      console.warn(`[review-session] ask marker cleanup failed for ${filePath}:`, err);
    }
  }
}

export async function deliverInlineAskReplies(opts: {
  reviewSessions: ReviewSessionStore;
  readFileText: (resolvedPath: string) => Promise<string>;
  /** Limit to one session's asks (the /agent-done path). */
  sessionId?: string;
  /** Limit to asks with at least one question in these files (the save path). */
  filePaths?: ReadonlySet<string>;
  /** Limit to one ask (the sweep right after an ask is registered). */
  askId?: string;
  /** Pre-read contents, keyed by resolved path. Avoids re-reading a file the caller just wrote. */
  knownContent?: ReadonlyMap<string, string>;
  requireComplete: boolean;
}): Promise<DeliveredAsk[]> {
  const { reviewSessions, readFileText, sessionId, filePaths, knownContent, requireComplete } =
    opts;
  const asks: PendingAsk[] = sessionId
    ? reviewSessions.getPendingAsks(sessionId)
    : reviewSessions.listPendingAsks();
  const candidates = asks.filter(
    (a) =>
      a.kind !== 'focus' &&
      (!filePaths || a.questions.some((q) => filePaths.has(q.filePath))) &&
      (!opts.askId || a.askId === opts.askId),
  );
  if (candidates.length === 0) return [];

  // Parse each file at most once across all candidate asks. `null` marks a
  // file that failed to read/parse so we don't retry it per question.
  const parsedByFile = new Map<string, ReturnType<typeof parseComments>['comments'] | null>();
  const delivered: DeliveredAsk[] = [];
  for (const ask of candidates) {
    const replies: Array<{ commentId: string; text: string }> = [];
    const replyKeys: string[] = [];
    const unanswered: PendingAsk['questions'] = [];
    let readFailed = false;
    for (const q of ask.questions) {
      let comments = parsedByFile.get(q.filePath);
      if (comments === undefined) {
        try {
          const content = knownContent?.get(q.filePath) ?? (await readFileText(q.filePath));
          comments = parseComments(content).comments;
        } catch {
          comments = null;
        }
        parsedByFile.set(q.filePath, comments);
      }
      if (comments === null) {
        readFailed = true;
        break;
      }
      const marker = comments.find((c) => c.id === q.commentId);
      const answers = (answerReplies(marker, q) ?? []).filter((r) => r.text.trim().length > 0);
      if (answers.length > 0) {
        replies.push({ commentId: q.commentId, text: answers.map((r) => r.text).join('\n\n') });
        replyKeys.push(...answers.map(replyKey));
      } else {
        unanswered.push(q);
      }
    }
    if (readFailed || replies.length === 0) continue;
    if (requireComplete && unanswered.length > 0) continue;
    if (reviewSessions.resolveReplies(ask.sessionId, ask.askId, replies, replyKeys)) {
      console.log(
        `[review-session] delivered ${replies.length}/${ask.questions.length} inline reply(ies) for ask ${ask.askId} (session ${ask.sessionId})`,
      );
      delivered.push({
        askId: ask.askId,
        sessionId: ask.sessionId,
        unanswered,
        questions: ask.questions,
      });
    }
  }
  return delivered;
}

/**
 * Register the seven HTTP endpoints that expose a ReviewSessionStore over
 * the Hono app. Extracted from server/index.ts so the index file doesn't
 * have to own every route.
 *
 * All file-path validation goes through the caller-supplied
 * `resolveAndValidate` closure so allowed-roots enforcement stays
 * centralized in createApp.
 */
export interface ReviewSessionRoutesDeps {
  resolveAndValidate: (path: string) => Promise<string>;
  /**
   * True while a rename or Move to Trash holds this canonical path. A review
   * is not admitted onto a file mid-action. Absent means never.
   */
  isFileActionPending?: (resolvedPath: string) => boolean;
  /** What a deleted file goes to on this system: "Trash" unless given. */
  trashName?: string;
  /** How many file actions have started so far. Absent means none ever do. */
  fileActionClock?: () => number;
  /** `fileActionClock`'s value when an action last started on this path, 0 for never. */
  fileActionGeneration?: (resolvedPath: string) => number;
  /** Which of these sessions, unknown to this server, another running one has open (#540). */
  openElsewhere: (sessionIds: readonly unknown[]) => Promise<ReadonlySet<string>>;
  /**
   * Resolve mode for a session whose creator did not specify one. Reads the
   * reader's saved preference, so the mode the agent is instructed in matches
   * the mode the reader is looking at. They used to be independent: the UI
   * could show Open/Resolved while the agent had been told to delete every
   * marker it addressed, which destroyed any comment that was a question.
   */
  getDefaultEnableResolve: () => Promise<boolean>;
  readFileText: (resolvedPath: string) => Promise<string>;
  writeFileText: (resolvedPath: string, content: string) => Promise<void>;
  /**
   * Atomically read-modify-write a file under the same per-file lock the
   * user-edit endpoint uses. Used by the agent-comments route so a
   * concurrent user edit can't be silently overwritten between read and
   * write. `transform` may return `null` to skip the write (the caller
   * uses this when its anchor-resolution step fails and it wants to
   * abort without persisting partial markers).
   */
  transformFile: (
    resolvedPath: string,
    // May be async (a deck send saves its result under the lock); the file
    // stays locked until it settles.
    transform: (current: string) => string | null | Promise<string | null>,
  ) => Promise<{ original: string; updated: string | null }>;
  notifyFileChanged: (resolvedPath: string) => void;
}

/**
 * Hard caps on agent-controlled string fields, mirrored from
 * server/mcp-stdio/validate.ts. The MCP client enforces them first, but the
 * HTTP endpoint is reachable by any local process (the dev simulators prove
 * the path), so the caps must hold at this layer too — otherwise a buggy or
 * adversarial caller could persist megabyte-scale strings into the user's
 * markdown and freeze the renderer.
 */
const MAX_ANCHOR_LEN = 8 * 1024;
const MAX_TEXT_LEN = 64 * 1024;
const MAX_CONTEXT_LEN = 8 * 1024;

function fieldTooLong(field: string, value: string, max: number): string | null {
  return value.length > max
    ? `${field} exceeds maximum length of ${max} chars (got ${value.length})`
    : null;
}

/**
 * Parse the optional `commentCounts` body field shared by /batch and /finish.
 * Keys are validated against the session's file paths so an external caller
 * can't smuggle arbitrary strings into the rebuilt prompt the agent reads;
 * values must be finite, non-negative numbers.
 */
function parseCommentCounts(raw: unknown, filePaths: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  if (raw && typeof raw === 'object') {
    const allowedPaths = new Set(filePaths);
    for (const [path, count] of Object.entries(raw as Record<string, unknown>)) {
      if (!allowedPaths.has(path)) continue;
      if (typeof count === 'number' && Number.isFinite(count) && count >= 0) {
        counts.set(path, count);
      }
    }
  }
  return counts;
}

/**
 * Parse the optional `replyIds` body field shared by /batch and /finish: how
 * the comments the batch carries stand, as the keys the browser builds
 * (`standingKeys` in src/lib/answered-comments.ts). Absent means none; any
 * shape other than an array of strings is null, which the caller rejects.
 */
function parseReplyIds(raw: unknown): string[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.some((id) => typeof id !== 'string')) return null;
  return raw as string[];
}

/** The files of the review that a batch names, or undefined when it names none of them. */
function parseBatchFiles(raw: unknown, filePaths: readonly string[]): string[] | undefined {
  const named = Array.isArray(raw) ? filePaths.filter((path) => raw.includes(path)) : [];
  return named.length > 0 ? named : undefined;
}

export function registerReviewSessionRoutes(
  app: Hono,
  reviewSessions: ReviewSessionStore,
  deps: ReviewSessionRoutesDeps,
): void {
  const {
    resolveAndValidate,
    readFileText,
    transformFile,
    notifyFileChanged,
    getDefaultEnableResolve,
  } = deps;

  const markerDeps: AskMarkerDeps = { reviewSessions, transformFile, notifyFileChanged };

  /**
   * Clear the pending flags on the markers of questions that ended unanswered
   * (and of every question asked on an existing thread), preserving the
   * markers themselves (Done/Finish semantics: the question stays in the file
   * as a record of "asked, no answer", but must stop reading as pending).
   */
  async function closeEndedQuestions(
    asks: ReadonlyArray<{ sessionId: string; questions: readonly ReleasableQuestion[] }>,
  ): Promise<void> {
    await releaseAskMarkers(markerDeps, asks);
  }

  /**
   * The /reply and mdr_comment-matcher cleanup for an ended anchored ask:
   * remove the answered questions' markers (see endQuestionMarker), clear the
   * flag on the rest. Run after the ask left pendingAsks, so another session
   * may have asked on one of those markers since; a marker another live
   * question holds, or whose session is no longer the ended ask's, is left as
   * it is.
   */
  function closeAnsweredMarkers(
    current: string,
    filePath: string,
    askSessionId: string,
    toRemove: readonly string[],
    toCloseFlag: readonly string[],
  ): string {
    return transformCommentMarkers(current, (c) => {
      const stillOurs =
        c?.id && c.sessionId === askSessionId && !reviewSessions.isThreadAsked(filePath, c.id);
      if (!stillOurs) return { type: 'keep' };
      if (toRemove.includes(c.id)) return endQuestionMarker(c);
      return toCloseFlag.includes(c.id) ? stopAsking(c) : { type: 'keep' };
    });
  }

  /**
   * Canonicalize and access-check the markdown paths a session covers. Shared
   * by creating a session and adding files to one (#117), so the two cannot
   * drift on what a session may hold.
   */
  async function resolveReviewPaths(
    filePaths: unknown,
  ): Promise<
    | { ok: true; resolved: string[]; inputs: string[]; checkedAt: number[] }
    | { ok: false; error: string; status: 400 | 403 }
  > {
    if (!Array.isArray(filePaths) || filePaths.length === 0) {
      return { ok: false, error: 'filePaths must be a non-empty array', status: 400 };
    }
    if (filePaths.some((p) => typeof p !== 'string' || p.length === 0)) {
      return { ok: false, error: 'filePaths must contain non-empty strings', status: 400 };
    }
    const resolved: string[] = [];
    // The file-action clock before each path is resolved: an action that
    // starts on the path after this, even one that ends before the session
    // is written, refuses the review (pendingActionError).
    const checkedAt: number[] = [];
    for (const p of filePaths as string[]) {
      try {
        const before = deps.fileActionClock?.() ?? 0;
        const r = await resolveAndValidate(p);
        if (!isMarkdownExtension(extname(r))) {
          return { ok: false, error: `Not a markdown file (.md, .markdown): ${p}`, status: 400 };
        }
        if (deps.isFileActionPending?.(r)) return { ok: false, error: busyCopy(p), status: 400 };
        resolved.push(r);
        checkedAt.push(before);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'invalid path';
        return { ok: false, error: msg, status: msg.startsWith('Access denied') ? 403 : 400 };
      }
    }
    return { ok: true, resolved, inputs: filePaths as string[], checkedAt };
  }

  function busyCopy(input: string): string {
    return `${input} is being renamed or moved to the ${deps.trashName ?? 'Trash'}.`;
  }

  /**
   * The check above runs before later awaits (the next path's validation,
   * reading the resolve mode), and a rename or Move to Trash can start in
   * that gap: its own review check passes while no session holds the file
   * yet. It can even finish there, moving the file away. So the caller
   * repeats this check right before the session write, with no await
   * between the two: a path still busy, or one an action started on since
   * it was checked, is refused. Returns the busy copy, or null.
   */
  function pendingActionError(resolution: {
    resolved: string[];
    inputs: string[];
    checkedAt: number[];
  }): string | null {
    const { resolved, inputs, checkedAt } = resolution;
    const i = resolved.findIndex(
      (r, k) =>
        deps.isFileActionPending?.(r) === true ||
        (deps.fileActionGeneration?.(r) ?? 0) > checkedAt[k],
    );
    return i === -1 ? null : busyCopy(inputs[i]);
  }

  /**
   * The answer to an end: the session as it closed. It has left the list by
   * then, so this is how the page hears what the end itself delivered. An end
   * put off until a write in flight lands has not closed it yet, and has
   * nothing to say.
   */
  const endedResponse = (id: string) => {
    const session = reviewSessions.getSession(id);
    return session && session.status !== 'open' ? { ok: true, session } : { ok: true };
  };

  const MAX_ADD_FILES_PER_CALL = 64;
  const MAX_SESSION_FILES = 256;

  // Add files to an open session (#117): a reviewer mid-review asks for one
  // more file, and the agent widens the session it is in instead of opening a
  // new one and handing over a new URL.
  app.post('/api/review-sessions/:id/files', async (c) => {
    const id = c.req.param('id');
    const session = reviewSessions.getSession(id);
    if (!session) return c.json({ error: 'Session not found' }, 404);
    if (session.status !== 'open') return c.json({ error: 'Session is not open' }, 409);

    let body: { filePaths?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }
    const { filePaths } = body;
    const resolution = await resolveReviewPaths(filePaths);
    if (!resolution.ok) return c.json({ error: resolution.error }, resolution.status);

    // Bounded: the file list goes to every open tab on every 5s poll.
    if (resolution.resolved.length > MAX_ADD_FILES_PER_CALL) {
      return c.json(
        { error: `filePaths must have at most ${MAX_ADD_FILES_PER_CALL} entries` },
        400,
      );
    }
    // No await from here to the write: see pendingActionError.
    const busy = pendingActionError(resolution);
    if (busy) return c.json({ error: busy }, 400);
    const result = reviewSessions.addFiles(id, resolution.resolved, MAX_SESSION_FILES);
    if (result === 'too_many') {
      return c.json({ error: `a session can cover at most ${MAX_SESSION_FILES} files` }, 400);
    }
    if (!result) return c.json({ error: 'Session is not open' }, 409);
    return c.json({ sessionId: id, filePaths: result.session.filePaths, added: result.added });
  });

  app.post('/api/review-sessions', async (c) => {
    let body: {
      filePaths?: unknown;
      enableResolve?: unknown;
      origin?: unknown;
      clientId?: unknown;
    };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }

    const { filePaths, enableResolve } = body;
    // origin is optional (defaults to 'user'), but if present must be exactly
    // 'user' or 'agent' — silently coercing unknown values like 'Agent' or 1
    // to 'user' was a source of confusion: an mdr_wait against the resulting
    // session would 409 with no obvious cause.
    let origin: SessionOrigin = 'user';
    if (body.origin !== undefined) {
      if (body.origin === 'user' || body.origin === 'agent') {
        origin = body.origin;
      } else {
        return c.json({ error: "origin must be 'user' or 'agent'" }, 400);
      }
    }
    // clientId is an optional opaque caller identity (each MCP server
    // process sends its own) that scopes dedupe so two distinct agents on
    // the same files get distinct sessions.
    let clientId: string | undefined;
    if (body.clientId !== undefined) {
      if (
        typeof body.clientId !== 'string' ||
        body.clientId.length === 0 ||
        body.clientId.length > 256
      ) {
        return c.json({ error: 'clientId must be a non-empty string of at most 256 chars' }, 400);
      }
      clientId = body.clientId;
    }
    const resolution = await resolveReviewPaths(filePaths);
    if (!resolution.ok) return c.json({ error: resolution.error }, resolution.status);
    const resolved = resolution.resolved;

    // Deduplicate within the same origin: if a recent open session for the
    // same files already exists, return it instead of creating a new one.
    // This prevents double browser tabs when the tool is called twice for
    // the same files (e.g. an agent batching its review work into multiple
    // successive tool calls).
    //
    // Cross-origin dedupe is NOT allowed: agent-origin and user-origin
    // sessions have divergent terminal-state contracts (setSessionDone vs
    // finish/abort), and attaching an agent to a user-origin session would
    // deadlock the agent's mdr_wait when the user clicks Finish/Cancel.
    const existing = reviewSessions.findOpenSession(resolved, origin, clientId);
    if (existing) {
      console.log(
        `[review-session] reusing ${existing.id} for ${resolved.length} file(s): ${resolved.join(', ')}`,
      );
      return c.json({
        sessionId: existing.id,
        url: `/?review=${encodeURIComponent(existing.id)}`,
        created: false,
        origin: existing.origin,
      });
    }

    const resolveMode =
      typeof enableResolve === 'boolean' ? enableResolve : await getDefaultEnableResolve();
    // No await from here to the write: see pendingActionError.
    const busy = pendingActionError(resolution);
    if (busy) return c.json({ error: busy }, 400);
    const session = reviewSessions.createSession({
      filePaths: resolved,
      enableResolve: resolveMode,
      origin,
      clientId,
    });

    console.log(
      `[review-session] created ${session.id} for ${resolved.length} file(s): ${resolved.join(', ')}`,
    );

    return c.json(
      {
        sessionId: session.id,
        url: `/?review=${encodeURIComponent(session.id)}`,
        created: true,
        origin: session.origin,
      },
      201,
    );
  });

  app.get('/api/review-sessions', (c) => {
    return c.json({ sessions: reviewSessions.listOpenSessions() });
  });

  app.get('/api/review-sessions/:id', (c) => {
    const id = c.req.param('id');
    const session = reviewSessions.getSession(id);
    if (!session || reviewSessions.endedAWhileAgo(id)) {
      return c.json({ error: 'Session not found' }, 404);
    }
    return c.json(session);
  });

  app.post('/api/review-sessions/:id/batch', async (c) => {
    const id = c.req.param('id');
    let body: {
      prompt?: unknown;
      commentIds?: unknown;
      replyIds?: unknown;
      commentCounts?: unknown;
      filePaths?: unknown;
    };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }
    if (typeof body.prompt !== 'string' || body.prompt.length === 0) {
      return c.json({ error: 'prompt must be a non-empty string' }, 400);
    }
    if (!Array.isArray(body.commentIds) || body.commentIds.length === 0) {
      return c.json({ error: 'commentIds must be a non-empty array' }, 400);
    }
    if (body.commentIds.some((id) => typeof id !== 'string')) {
      return c.json({ error: 'commentIds must contain strings' }, 400);
    }
    const replyIds = parseReplyIds(body.replyIds);
    if (!replyIds) {
      return c.json({ error: 'replyIds must be an array of strings' }, 400);
    }
    if (!reviewSessions.getSession(id)) {
      return c.json({ error: 'Session not found' }, 404);
    }
    const sessionForCounts = reviewSessions.getSession(id);
    // commentCounts is optional; it gives a prompt the server rebuilds
    // accurate per-file counts in multi-file mode.
    const commentCountsByPath = parseCommentCounts(
      body.commentCounts,
      sessionForCounts?.filePaths ?? [],
    );
    // Optional too: the files these comments are in, for a prompt it rebuilds.
    const filePaths = parseBatchFiles(body.filePaths, sessionForCounts?.filePaths ?? []);
    const ok = reviewSessions.sendBatch(
      id,
      body.prompt,
      body.commentIds as string[],
      replyIds,
      commentCountsByPath,
      filePaths,
    );
    if (!ok) {
      // Direct delivery wasn't possible: the agent is busy with the previous
      // batch (waitingForAgent), or no /wait poll is parked right now — the
      // MCP client re-polls with ?timeout=90, so between polls there is
      // nobody to deliver to. Queue the batch; the next waitForSession call
      // delivers it. We store IDs + counts (not a prebuilt prompt) so
      // back-to-back queues merge cleanly and the prompt is rebuilt at
      // delivery time (avoids duplicated system-instruction preambles).
      const queued = reviewSessions.queueBatch(
        id,
        body.commentIds as string[],
        commentCountsByPath,
        replyIds,
        filePaths,
      );
      if (!queued) {
        return c.json({ error: 'Session is not open' }, 409);
      }
      console.log(
        `[review-session] batch queued for ${id} (${(body.commentIds as string[]).length} comments)`,
      );
      return c.json({ ok: true, queued: true });
    }
    console.log(
      `[review-session] batch sent for ${id} (${(body.commentIds as string[]).length} comments)`,
    );
    return c.json({ ok: true });
  });

  app.post('/api/review-sessions/:id/finish', async (c) => {
    const id = c.req.param('id');
    let body: {
      prompt?: unknown;
      commentIds?: unknown;
      replyIds?: unknown;
      commentCounts?: unknown;
      leftUnsent?: unknown;
      filePaths?: unknown;
    } = {};
    try {
      const raw = await c.req.text();
      if (raw.trim().length > 0) {
        body = JSON.parse(raw);
      }
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }
    const sessionForCounts = reviewSessions.getSession(id);
    if (!sessionForCounts) {
      return c.json({ error: 'Session not found' }, 404);
    }
    // Checked before the pending-ask handling below, which has side effects.
    const replyIds = parseReplyIds(body.replyIds);
    if (!replyIds) {
      return c.json({ error: 'replyIds must be an array of strings' }, 400);
    }
    // The whole close (inline-reply delivery, ask closing, finish) is one
    // unit, so a hold on the session defers all of it, not only the last call.
    const performFinish = async (): Promise<boolean> => {
      // Finish is the user-origin "I'm finished" signal, so pending asks get
      // the same treatment as /agent-done: deliver any inline replies first,
      // then close whatever is still unanswered as done_without_reply with the
      // markers preserved on disk (flags cleared). Without this, finish()'s
      // defensive abortAsks would mis-report the asks as session_cancelled and
      // onSessionAborted would strip the markers, erasing the question record.
      if (reviewSessions.getPendingAsks(id).length > 0) {
        try {
          const delivered = await deliverInlineAskReplies({
            reviewSessions,
            readFileText,
            sessionId: id,
            requireComplete: false,
          });
          await closeEndedQuestions(delivered.map(endedQuestionsOf));
          const closed = reviewSessions.abortAsks(id, 'done_without_reply');
          await closeEndedQuestions(closed);
        } catch (err) {
          console.warn(`[review-session] inline-reply delivery on finish failed for ${id}:`, err);
        }
      }
      const prompt =
        typeof body.prompt === 'string' && body.prompt.length > 0 ? body.prompt : undefined;
      const commentIds = Array.isArray(body.commentIds)
        ? (body.commentIds.filter((id): id is string => typeof id === 'string') as string[])
        : undefined;
      // Optional; only used when a queued batch is delivered with the finish
      // (the prompt is then rebuilt server-side, like /wait does). Read the
      // files after the awaits above, which mdr_add_files can land during.
      const files = reviewSessions.getSession(id)?.filePaths ?? sessionForCounts.filePaths;
      const commentCountsByPath = parseCommentCounts(body.commentCounts, files);
      const queuedCount = reviewSessions.getQueuedBatch(id)?.commentIds.length ?? 0;
      const ok = reviewSessions.finish(
        id,
        prompt,
        commentIds,
        commentCountsByPath,
        replyIds,
        body.leftUnsent === true,
        // The ones there are, when the page knows that some were deleted.
        parseBatchFiles(body.filePaths, files),
      );
      if (!ok) return false;
      const detail =
        queuedCount > 0
          ? ` (with ${queuedCount} queued comment${queuedCount === 1 ? '' : 's'})`
          : prompt
            ? ` (${prompt.length} chars)`
            : ' (no final comments)';
      console.log(`[review-session] finished ${id}${detail}`);
      return true;
    };
    if (
      reviewSessions.deferCloseWith(id, 'finished', async () => {
        await performFinish();
      })
    ) {
      console.log(`[review-session] finish for ${id} deferred while a write is in flight`);
      return c.json(endedResponse(id));
    }
    if (!(await performFinish())) {
      return c.json({ error: 'Session is not open' }, 409);
    }
    return c.json(endedResponse(id));
  });

  app.post('/api/review-sessions/:id/abort', (c) => {
    const id = c.req.param('id');
    if (!reviewSessions.getSession(id)) {
      return c.json({ error: 'Session not found' }, 404);
    }
    const ok = reviewSessions.abort(id, 'user_cancelled');
    if (!ok) {
      return c.json({ error: 'Session is not open' }, 409);
    }
    console.log(`[review-session] aborted ${id} (user_cancelled)`);
    return c.json(endedResponse(id));
  });

  app.post('/api/review-sessions/:id/agent-comments', async (c) => {
    const id = c.req.param('id');
    const session = reviewSessions.getSession(id);
    if (!session) {
      return c.json({ error: 'Session not found' }, 404);
    }
    if (session.status !== 'open') {
      return c.json({ error: 'session not found or already finished' }, 409);
    }

    let body: {
      mode?: unknown;
      comments?: unknown;
      questions?: unknown;
      replies?: unknown;
      expectsReply?: unknown;
    };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }

    // The mdr_ask and mdr_comment tools share this endpoint but have different
    // contracts: ask blocks for a user reply via addAsk, review is always
    // fire-and-forget. The mode is driven by an explicit `mode` field
    // ('ask' | 'review') sent by the MCP client (see server/mcp-stdio/client.ts).
    //
    // For callers that omit `mode`, fall back to a shape-based heuristic:
    // a `questions` field without an accompanying `comments` array implies
    // ask mode; a `comments` field without `questions` implies review.
    // The ambiguous case (both arrays present, no explicit mode) is
    // rejected — silently collapsing it to review would discard the
    // caller's questions intent.
    const explicitMode =
      typeof body.mode === 'string' && (body.mode === 'ask' || body.mode === 'review')
        ? (body.mode as 'ask' | 'review')
        : null;
    // length > 0 — an empty `questions: []` on an explicit review-mode call
    // would otherwise flip the inference path to ask mode silently.
    const hasQuestionsArray = Array.isArray(body.questions) && body.questions.length > 0;
    const hasCommentsArray = Array.isArray(body.comments) && body.comments.length > 0;
    if (explicitMode === null && hasQuestionsArray && hasCommentsArray) {
      return c.json(
        {
          error:
            'cannot infer mode: both `questions` and `comments` arrays present. ' +
            "Pass `mode: 'ask'` or `mode: 'review'` explicitly.",
        },
        400,
      );
    }
    // mode:'ask' explicitly with `comments:` arr silently dropped the
    // `questions:` payload pre-fix because rawComments preferred body.comments.
    // Force callers to use the canonical shape so a typo can't hide an
    // entire question list.
    if (explicitMode === 'ask' && hasCommentsArray) {
      return c.json(
        {
          error:
            "mode:'ask' must use the `questions:` array, not `comments:`. " +
            "For fire-and-forget review-mode posts use mode:'review'.",
        },
        400,
      );
    }
    // Symmetric guard: mode:'review' + questions:[] would silently coerce
    // questions into comments via `rawComments = body.comments ?? body.questions`.
    // Reject so a typoed mode doesn't hide the wrong intent.
    if (explicitMode === 'review' && hasQuestionsArray) {
      return c.json(
        {
          error:
            "mode:'review' must use the `comments:` array, not `questions:`. " +
            "Use mode:'ask' for question-bearing posts.",
        },
        400,
      );
    }
    const isAskRequest =
      explicitMode === 'ask' || (explicitMode === null && hasQuestionsArray && !hasCommentsArray);
    // If `mode` was omitted AND neither questions[] nor comments[] is
    // present, the caller's intent is ambiguous (replies-only? error?).
    // Treat as review-mode replies-only ONLY if the caller is explicit
    // (mode:'review'); otherwise require explicit mode so we don't silently
    // accept under-specified payloads.
    const hasRepliesArray = Array.isArray(body.replies);
    if (explicitMode === null && !hasQuestionsArray && !hasCommentsArray && hasRepliesArray) {
      return c.json(
        {
          error:
            'replies-only request without explicit mode is ambiguous. ' +
            "Pass mode:'review' to confirm fire-and-forget reply intent.",
        },
        400,
      );
    }

    // Ask-mode is allowed on BOTH origins. User-origin sessions are in fact
    // the flagship use case: an agent addressing the user's review comments
    // (mdr_request_review handoff) hits an ambiguity and asks a clarifying
    // question mid-task. The question surfaces as a normal comment card in
    // the sidebar; the user's inline reply resolves the ask via the
    // file-save sweep (deliverInlineAskReplies), and /finish delivers any
    // remaining inline replies before closing leftovers as
    // done_without_reply. No dedicated Reply/Release affordance is needed.

    // Reject the contradictory combination of "ask request" + expectsReply:false,
    // whether the ask mode is explicit OR inferred from shape. mdr_ask's contract
    // is "block until the user replies"; opting out of the reply turns it into a
    // fire-and-forget review, which is what mdr_comment is for. The combination
    // was previously silently downgraded; surface it as an explicit error so
    // callers don't get a confusing no-op.
    if (isAskRequest && body.expectsReply === false) {
      return c.json(
        {
          error:
            'ask-mode request with expectsReply:false is contradictory. ' +
            "Use mode:'review' for fire-and-forget posts.",
        },
        400,
      );
    }
    // Symmetric check: review-mode (either explicit or inferred from shape)
    // paired with expectsReply:true was previously silently downgraded to
    // fire-and-forget — the caller asked for a blocking reply on the wrong
    // tool. Surface as 400 so caller drift doesn't fail open.
    const isReviewRequest =
      explicitMode === 'review' || (explicitMode === null && hasCommentsArray);
    if (isReviewRequest && body.expectsReply === true) {
      return c.json(
        {
          error:
            'review-mode request with expectsReply:true is contradictory. ' +
            "Use mode:'ask' (with `questions:`) for blocking reply semantics.",
        },
        400,
      );
    }

    // Accept `comments` as canonical; `questions` is a backward-compat alias for mdr_ask.
    const rawComments = body.comments ?? body.questions;
    const rawReplies = body.replies;
    const expectsReply = isAskRequest && body.expectsReply !== false;

    const commentsArr = Array.isArray(rawComments) ? rawComments : [];
    const repliesArr = Array.isArray(rawReplies) ? rawReplies : [];

    if (commentsArr.length === 0 && repliesArr.length === 0) {
      return c.json(
        { error: 'at least one of comments or replies must be a non-empty array' },
        400,
      );
    }

    // Validate and resolve each comment (new top-level marker).
    type ResolvedComment = {
      originalIndex: number;
      commentId: string;
      filePath: string;
      anchor: string;
      text: string;
      /** The name the agent supplied, trimmed. Markers fall back to 'Agent'. */
      author?: string;
      contextBefore?: string;
      contextAfter?: string;
    };
    const resolvedComments: ResolvedComment[] = [];
    /**
     * A question asked on an existing thread (mdr_ask with `commentId`): it is
     * appended to that thread as an agent reply, whose id becomes the ask's
     * token (`afterReplyId`). `anchor` and `prev` are filled in under the lock.
     */
    type ResolvedFollowUp = {
      originalIndex: number;
      filePath: string;
      commentId: string;
      text: string;
      author?: string;
      replyId: string;
      anchor: string;
      /** The marker's own fields this write changes, for rollback. */
      prev: Pick<MdComment, 'expectsReply' | 'sessionId' | 'status' | 'resolved'> | null;
      /** True when this write reopened a resolved thread. */
      reopened: boolean;
    };
    const resolvedFollowUps: ResolvedFollowUp[] = [];
    for (let i = 0; i < commentsArr.length; i++) {
      const q = commentsArr[i] as {
        filePath?: unknown;
        anchor?: unknown;
        commentId?: unknown;
        text?: unknown;
        author?: unknown;
        contextBefore?: unknown;
        contextAfter?: unknown;
      };
      if (isAskRequest && q.commentId === undefined && q.anchor === undefined) {
        return c.json({ error: `questions[${i}] needs an anchor or a commentId` }, 400);
      }
      if (isAskRequest && q.commentId !== undefined) {
        if (q.anchor !== undefined) {
          return c.json(
            { error: `questions[${i}] needs either anchor or commentId, not both` },
            400,
          );
        }
        if (
          typeof q.filePath !== 'string' ||
          typeof q.commentId !== 'string' ||
          q.commentId.length === 0 ||
          typeof q.text !== 'string'
        ) {
          return c.json({ error: `comment ${i}: filePath, commentId, text must be strings` }, 400);
        }
        const oversizeFollowUp =
          fieldTooLong(`comment ${i}: commentId`, q.commentId, MAX_ANCHOR_LEN) ||
          fieldTooLong(`comment ${i}: text`, q.text, MAX_TEXT_LEN);
        if (oversizeFollowUp) return c.json({ error: oversizeFollowUp }, 400);
        let followUpPath: string;
        try {
          followUpPath = await resolveAndValidate(q.filePath);
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'invalid path';
          return c.json({ error: `comment ${i}: ${msg}` }, 400);
        }
        if (!session.filePaths.includes(followUpPath)) {
          return c.json({ error: `comment ${i}: filePath not part of this session` }, 400);
        }
        resolvedFollowUps.push({
          originalIndex: i,
          filePath: followUpPath,
          commentId: q.commentId,
          text: q.text,
          author:
            typeof q.author === 'string' && q.author.trim().length > 0
              ? q.author.trim()
              : undefined,
          replyId: `rep_${randomUUID()}`,
          anchor: '',
          prev: null,
          reopened: false,
        });
        continue;
      }
      if (
        typeof q.filePath !== 'string' ||
        typeof q.anchor !== 'string' ||
        typeof q.text !== 'string'
      ) {
        return c.json({ error: `comment ${i}: filePath, anchor, text must be strings` }, 400);
      }
      const oversize =
        fieldTooLong(`comment ${i}: anchor`, q.anchor, MAX_ANCHOR_LEN) ||
        fieldTooLong(`comment ${i}: text`, q.text, MAX_TEXT_LEN) ||
        (typeof q.contextBefore === 'string' &&
          fieldTooLong(`comment ${i}: contextBefore`, q.contextBefore, MAX_CONTEXT_LEN)) ||
        (typeof q.contextAfter === 'string' &&
          fieldTooLong(`comment ${i}: contextAfter`, q.contextAfter, MAX_CONTEXT_LEN));
      if (oversize) {
        return c.json({ error: oversize }, 400);
      }
      let canonicalPath: string;
      try {
        canonicalPath = await resolveAndValidate(q.filePath);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'invalid path';
        return c.json({ error: `comment ${i}: ${msg}` }, 400);
      }
      if (!session.filePaths.includes(canonicalPath)) {
        return c.json({ error: `comment ${i}: filePath not part of this session` }, 400);
      }
      resolvedComments.push({
        originalIndex: i,
        commentId: `cmt_${randomUUID()}`,
        filePath: canonicalPath,
        anchor: q.anchor,
        text: q.text,
        author:
          typeof q.author === 'string' && q.author.trim().length > 0 ? q.author.trim() : undefined,
        contextBefore: typeof q.contextBefore === 'string' ? q.contextBefore : undefined,
        contextAfter: typeof q.contextAfter === 'string' ? q.contextAfter : undefined,
      });
    }

    // Validate and resolve each reply (append to an existing marker).
    type ResolvedReply = {
      originalIndex: number;
      filePath: string;
      commentId: string;
      text: string;
      author?: string;
    };
    const resolvedReplies: ResolvedReply[] = [];
    for (let i = 0; i < repliesArr.length; i++) {
      const r = repliesArr[i] as {
        filePath?: unknown;
        commentId?: unknown;
        text?: unknown;
        author?: unknown;
      };
      if (
        typeof r.filePath !== 'string' ||
        typeof r.commentId !== 'string' ||
        typeof r.text !== 'string'
      ) {
        return c.json({ error: `reply ${i}: filePath, commentId, text must be strings` }, 400);
      }
      const oversizeReply = fieldTooLong(`reply ${i}: text`, r.text, MAX_TEXT_LEN);
      if (oversizeReply) {
        return c.json({ error: oversizeReply }, 400);
      }
      let canonicalPath: string;
      try {
        canonicalPath = await resolveAndValidate(r.filePath);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'invalid path';
        return c.json({ error: `reply ${i}: ${msg}` }, 400);
      }
      if (!session.filePaths.includes(canonicalPath)) {
        return c.json({ error: `reply ${i}: filePath not part of this session` }, 400);
      }
      resolvedReplies.push({
        originalIndex: i,
        filePath: canonicalPath,
        commentId: r.commentId,
        text: r.text,
        author:
          typeof r.author === 'string' && r.author.trim().length > 0 ? r.author.trim() : undefined,
      });
    }

    // For ask-mode, verify no prior ask is still pending BEFORE writing any
    // markers to disk. Otherwise a 409 from addAsk would leave orphaned
    // `agentInitiated: true` markers in the file that the agent may not
    // retry-clean up.
    if (expectsReply) {
      if (resolvedComments.length === 0 && resolvedFollowUps.length === 0) {
        // Ask mode with no new comments would create a pendingAsk on an
        // empty question set — the waiter would never resolve via the
        // normal reply path (since there's nothing to reply to). Reject so
        // the agent gets a clear 400 instead of a hung tool call.
        return c.json(
          { error: 'mdr_ask requires at least one comment (question) in the request' },
          400,
        );
      }
      await reviewSessions.persistBeforeAsking();
      // A deck being written holds the slot before it has an ask to show.
      const [pending] = reviewSessions.getPendingAsks(id);
      if (pending?.kind === 'focus')
        return c.json(
          {
            error:
              'a deck is still waiting for the user to send it in this review, which takes one ' +
              'question or deck at a time. Ask once that is sent or ended',
          },
          409,
        );
      if (pending || reviewSessions.hasAskReservation(id)) {
        return c.json(
          { error: 'a previous mdr_ask is still pending; receive its reply first' },
          409,
        );
      }
    }

    // Collect all unique file paths that need to be read and written.
    const allFilePaths = new Set<string>([
      ...resolvedComments.map((rc) => rc.filePath),
      ...resolvedFollowUps.map((f) => f.filePath),
      ...resolvedReplies.map((r) => r.filePath),
    ]);

    // Per-file: enter the writeLock, read current content, apply markers,
    // detect anchor failures, write atomically. Doing read-and-write under
    // the same lock prevents a concurrent user edit from being silently
    // overwritten between the agent's read and write.
    //
    // Failures (missing anchors, write errors) trigger a rollback of any
    // already-written files in this batch. The rollback uses transformFile
    // to re-acquire the lock and remove ONLY the comment IDs this batch
    // inserted (via removeComment). A blind write-back of the pre-batch
    // snapshot would race against concurrent user edits landed after the
    // batch released the lock.
    type CommittedWrite = {
      filePath: string;
      insertedCommentIds: string[];
      appendedReplies: Array<{ commentId: string; replyId: string }>;
      /**
       * Markers whose `expectsReply:true` flag was cleared by an appendReply
       * call in this batch. On rollback, after removing our reply we must
       * restore the flag — otherwise the pending question silently disappears
       * from the ask UI (selectAgentAsks filters on expectsReply===true).
       */
      restoredExpectsReply: string[];
      /** Questions appended to existing threads. */
      followUps: ResolvedFollowUp[];
    };
    const completedWrites: CommittedWrite[] = [];
    // Threads this request claimed for its questions. Held until the ask is
    // registered or the request gives up, so a second asker sees them.
    const threadClaims: Array<() => void> = [];
    const releaseClaims = () => {
      for (const release of threadClaims.splice(0)) release();
    };
    // The same when no ask came of them. A hand-back that ran while a thread
    // was claimed left it alone, so it is done here.
    const abandonClaims = async () => {
      releaseClaims();
      for (const { filePath, commentId } of resolvedFollowUps) {
        const owed = reviewSessions.owedHandBack(filePath, commentId);
        if (!owed) continue;
        const { sessionId, ...question } = owed;
        await closeEndedQuestions([
          { sessionId, questions: [{ ...question, filePath, commentId }] },
        ]);
      }
    };
    // Set inside a file transform; read once the transform returns.
    const followUpFailure: { current: { status: 400 | 409; error: string } | null } = {
      current: null,
    };
    const failedComments: number[] = [];
    const failedReplies: number[] = [];

    /**
     * Takes back what this batch wrote so far. Answers with words for the error
     * when that failed for some file, so the agent does not take it for undone.
     */
    const rollbackCompletedWrites = async (): Promise<string> => {
      const left: string[] = [];
      for (const w of completedWrites) {
        try {
          const { original, updated } = await transformFile(w.filePath, (current) => {
            // Identify markers with replies BEFORE removal — a user who replied
            // via the sidebar between our write and the rollback would lose
            // their text if we blindly removed the marker. Preserve any
            // marker that has at least one reply, removing only orphan inserts.
            const parsed = parseComments(current);
            const idHasReplies = new Map<string, boolean>();
            for (const c of parsed.comments) {
              idHasReplies.set(c.id, !!c.replies && c.replies.length > 0);
            }
            let next = current;
            for (const cid of w.insertedCommentIds) {
              if (idHasReplies.get(cid)) continue; // preserve — user replied
              next = removeComment(next, cid);
            }
            // For appended replies, removeReply by replyId is safe — it only
            // removes the specific reply we added, leaving any other replies
            // (including user ones) intact.
            for (const r of w.appendedReplies) next = removeReply(next, r.commentId, r.replyId);
            // A question on an existing thread: remove only its reply and put
            // back the marker's flags, while the marker is still this session's.
            for (const f of w.followUps) {
              next = removeReply(next, f.commentId, f.replyId);
              const prev = f.prev ?? {};
              next = transformCommentMarkers(next, (c) => {
                if (!c?.id || c.id !== f.commentId || c.sessionId !== id) return { type: 'keep' };
                const restored: MdComment = { ...c, ...prev };
                for (const key of ['expectsReply', 'sessionId', 'status', 'resolved'] as const) {
                  if (prev[key] === undefined) delete restored[key];
                }
                return { type: 'replace', comment: restored };
              });
            }
            // Restore expectsReply on any marker we cleared via appendReply.
            // appendReply (in comment-parser) clears the flag whenever it
            // lands; if the rollback removed our reply, the question is
            // pending again and the UI must surface it.
            if (w.restoredExpectsReply.length > 0) {
              const toRestore = new Set(w.restoredExpectsReply);
              next = transformCommentMarkers(next, (c) => {
                if (!c?.id || !toRestore.has(c.id)) return { type: 'keep' };
                if (c.expectsReply) return { type: 'keep' };
                return { type: 'replace', comment: { ...c, expectsReply: true } };
              });
            }
            return next;
          });
          if (updated !== null && updated !== original) {
            notifyFileChanged(w.filePath);
          }
        } catch (rollbackErr) {
          console.error(`[review-session] rollback failed for ${w.filePath}:`, rollbackErr);
          left.push(w.filePath);
        }
      }
      return left.length === 0
        ? ''
        : ` (what this already wrote to ${left.join(', ')} could not be undone)`;
    };

    try {
      for (const filePath of allFilePaths) {
        const fileComments = resolvedComments.filter((rc) => rc.filePath === filePath);
        const fileFollowUps = resolvedFollowUps.filter((f) => f.filePath === filePath);
        const fileReplies = resolvedReplies.filter((r) => r.filePath === filePath);
        const localFailedComments: number[] = [];
        const localFailedReplies: number[] = [];
        const appendedReplies: Array<{ commentId: string; replyId: string }> = [];
        // Track which markers had expectsReply:true pre-batch so rollback can
        // restore the flag if our reply lands and is later undone.
        const restoredExpectsReply: string[] = [];
        // Claims taken by a run of the transform below, released when it runs
        // again (the release is idempotent, so threadClaims may keep them).
        const runClaims: Array<() => void> = [];

        const { original, updated } = await transformFile(filePath, async (current) => {
          // transformFile runs this again when the file changed under it, so
          // each run starts from nothing an earlier run recorded.
          localFailedComments.length = 0;
          localFailedReplies.length = 0;
          appendedReplies.length = 0;
          restoredExpectsReply.length = 0;
          followUpFailure.current = null;
          for (const release of runClaims.splice(0)) release();
          for (const f of fileFollowUps) f.reopened = false;
          // Snapshot expectsReply:true status BEFORE we apply any changes.
          const preBatch = parseComments(current);
          const preExpectsReply = new Map<string, boolean>();
          const preSessionId = new Map<string, string | undefined>();
          for (const c of preBatch.comments) {
            preExpectsReply.set(c.id, !!c.expectsReply);
            preSessionId.set(c.id, c.sessionId);
          }
          // Under the lock, so what it says holds for the write.
          const elsewhere = await deps.openElsewhere(
            [...fileFollowUps, ...fileReplies].map((t) => preSessionId.get(t.commentId)),
          );
          const isElsewhere = (sid: string | undefined) => sid !== undefined && elsewhere.has(sid);
          let next = current;
          for (const q of fileComments) {
            const before = next;
            next = insertComment(
              next,
              q.anchor,
              q.text,
              q.author ?? 'Agent',
              q.contextBefore,
              q.contextAfter,
              undefined,
              q.commentId,
              // expectsReply distinguishes mdr_ask (true) from mdr_comment
              // (false). The UI uses this to gate the "agent has a question"
              // toast and the "Jump to next agent question" palette entry.
              { agentInitiated: true, expectsReply: expectsReply, sessionId: id },
            );
            if (next === before) {
              // insertComment returns input unchanged when anchor is not found.
              localFailedComments.push(q.originalIndex);
            }
          }
          for (const f of fileFollowUps) {
            const target = parseComments(next).comments.find((cm) => cm.id === f.commentId);
            if (!target) {
              followUpFailure.current = {
                status: 400,
                error: `comment ${f.originalIndex}: no comment with that commentId in this file`,
              };
              return null;
            }
            // v1 scope: the agent's own threads (a sent decision, an earlier
            // question or comment). A decision still in a deck is answered by
            // sending the deck, not by a question on its card.
            if (target.agentInitiated !== true || target.decision !== undefined) {
              followUpFailure.current = {
                status: 400,
                error: 'commentId must name an agent comment',
              };
              return null;
            }
            const askedElsewhere = target.expectsReply === true && isElsewhere(target.sessionId);
            const release = askedElsewhere
              ? null
              : reviewSessions.claimThread(filePath, f.commentId);
            if (!release) {
              followUpFailure.current = {
                status: 409,
                error: 'that thread already has a pending question',
              };
              return null;
            }
            threadClaims.push(release);
            runClaims.push(release);
            // The last question on this thread may have ended without its
            // hand-back written yet: read the thread as that write leaves it.
            // The write then finds this question and stays away.
            const owed = reviewSessions.owedHandBack(filePath, f.commentId);
            const asLeft = (cm: MdComment) => (owed && handedBack(cm, owed)) ?? cm;
            const thread = asLeft(target);
            // A thread another open session owns is not this session's to take
            // over. One whose session has ended, or is unknown, is askable.
            // Checked after the claim so a pending question there still
            // reads as a 409.
            if (
              thread.sessionId !== undefined &&
              thread.sessionId !== id &&
              (reviewSessions.getSession(thread.sessionId)?.status === 'open' ||
                isElsewhere(thread.sessionId))
            ) {
              followUpFailure.current = {
                status: 400,
                error: 'commentId must name a thread from this session',
              };
              return null;
            }
            f.anchor = thread.anchor;
            f.prev = {
              expectsReply: thread.expectsReply,
              sessionId: thread.sessionId,
              status: thread.status,
              resolved: thread.resolved,
            };
            next = transformCommentMarkers(next, (cm) => {
              if (!cm || cm.id !== f.commentId) return { type: 'keep' };
              const asked: MdComment = {
                ...asLeft(cm),
                replies: [
                  ...(cm.replies ?? []),
                  {
                    id: f.replyId,
                    text: f.text,
                    author: f.author ?? 'Agent',
                    timestamp: new Date().toISOString(),
                    agent: true,
                  },
                ],
                expectsReply: true,
                sessionId: id,
              };
              // A resolved thread has no reply field; reopen it.
              if (getEffectiveStatus(thread) === 'resolved') {
                asked.status = 'open';
                delete asked.resolved;
                f.reopened = true;
              }
              return { type: 'replace', comment: asked };
            });
          }
          for (const r of fileReplies) {
            const before = next;
            const replyId = `rep_${randomUUID()}`;
            next = appendReply(next, r.commentId, {
              id: replyId,
              text: r.text,
              author: r.author ?? 'Agent',
              timestamp: new Date().toISOString(),
              // Posted through the agent API, so an agent's (#102).
              agent: true,
            });
            if (next === before) {
              // appendReply returns input unchanged when commentId is not found.
              localFailedReplies.push(r.originalIndex);
            } else {
              appendedReplies.push({ commentId: r.commentId, replyId });
              // appendReply clears expectsReply on the target marker. If
              // that flag was true pre-batch, record it for rollback restoration.
              if (preExpectsReply.get(r.commentId)) {
                restoredExpectsReply.push(r.commentId);
                // Another session's question is still waiting on this thread:
                // this agent's reply does not answer it, so the marker stays
                // pending for that ask's waiting chip.
                // Nor does it answer this session's question on the thread.
                if (
                  (preSessionId.get(r.commentId) !== id &&
                    (reviewSessions.isThreadAsked(filePath, r.commentId) ||
                      isElsewhere(preSessionId.get(r.commentId)))) ||
                  reviewSessions
                    .getPendingAsks(id)
                    .some((a) =>
                      a.questions.some(
                        (q) =>
                          isFollowUp(q) && q.commentId === r.commentId && q.filePath === filePath,
                      ),
                    )
                ) {
                  next = transformCommentMarkers(next, (cm) =>
                    cm?.id === r.commentId
                      ? { type: 'replace', comment: { ...cm, expectsReply: true } }
                      : { type: 'keep' },
                  );
                }
              }
            }
          }
          // If any anchor failed for this file, skip the write — the caller
          // will roll back any prior files and return 400. This keeps file
          // contents intact across failed anchor resolution.
          if (localFailedComments.length > 0 || localFailedReplies.length > 0) {
            return null;
          }
          return next;
        });

        failedComments.push(...localFailedComments);
        failedReplies.push(...localFailedReplies);

        const failure = followUpFailure.current;
        if (failure) {
          const left = await rollbackCompletedWrites();
          await abandonClaims();
          return c.json({ error: `${failure.error}${left}` }, failure.status);
        }

        if (localFailedComments.length > 0 || localFailedReplies.length > 0) {
          // Anchor failure: rollback prior successes and abort the batch.
          // We DON'T continue iterating — surfacing all failures across
          // remaining files would either require another full pass (under
          // lock, no writes) or risk further writes that the final 400
          // would need to roll back too. The current contract is "report
          // the first file that fails"; the agent retries with anchors
          // re-derived against the current file contents.
          const left = await rollbackCompletedWrites();
          await abandonClaims();
          return c.json(
            {
              error: `one or more anchors or reply targets could not be located${left}`,
              failedComments,
              failedReplies,
            },
            400,
          );
        }

        if (updated !== null && updated !== original) {
          completedWrites.push({
            filePath,
            insertedCommentIds: fileComments.map((c) => c.commentId),
            appendedReplies,
            restoredExpectsReply,
            followUps: fileFollowUps,
          });
          notifyFileChanged(filePath);
        }
      }
    } catch (err) {
      const left = await rollbackCompletedWrites();
      await abandonClaims();
      const msg = err instanceof Error ? err.message : 'agent batch write failed';
      const failed = left
        ? 'agent batch write failed'
        : 'agent batch write failed and was rolled back';
      return c.json({ error: `${failed}: ${msg}${left}` }, 500);
    }

    // Bump the agent comment counter so gcSilentAgentSessions won't abort
    // this session for being silent — the agent has clearly started working.
    // Reply-only posts still count as agent activity for spinner UX, but
    // don't bump the comment count (so the gc threshold logic stays accurate).
    // A question on an existing thread is the agent posting, so it counts.
    const agentPosts = resolvedComments.length + resolvedFollowUps.length;
    if (agentPosts > 0) {
      reviewSessions.recordAgentComments(id, agentPosts);
    } else if (resolvedReplies.length > 0) {
      reviewSessions.recordAgentComments(id, 0);
    }

    // The session takes the agent's name, and what it posted, only once the
    // batch has succeeded, so a batch that rolls back below (addAsk failing)
    // cannot leave its name behind to lock out the real one. Called before each
    // success return.
    const recordPosted = () => {
      reviewSessions.recordAgentAuthor(
        id,
        [...resolvedComments, ...resolvedFollowUps, ...resolvedReplies].find((e) => e.author)
          ?.author,
      );
      reviewSessions.recordAgentPosted(id, {
        // Questions are asked, not left.
        comments: expectsReply ? 0 : resolvedComments.length,
        replies: resolvedReplies.length,
      });
    };

    // If any of these replies target a pending mdr_ask's commentId, resolve
    // that ask so the agent's waitForAsk unblocks AND apply the same on-disk
    // cleanup the /asks/:askId/reply route uses: end answered markers,
    // clear expectsReply on unanswered ones. Without this mirror, the in-
    // memory ask resolves but the markers stay with expectsReply=true,
    // surfacing in the agent-asks UI with no live resolution channel.
    if (resolvedReplies.length > 0) {
      const pendingAsks = reviewSessions.getPendingAsks(id);
      type AskCleanup = { filePath: string; toRemove: string[]; toCloseFlag: string[] };
      const cleanupByFile = new Map<string, AskCleanup>();
      // Questions asked on existing threads: never removed, flags only.
      const endedFollowUps: Array<{ sessionId: string; questions: AskQuestion[] }> = [];
      for (const ask of pendingAsks) {
        // An agent reply on a decision (a Discuss round-trip) threads under
        // the card; it is not an answer to the deck.
        if (ask.kind === 'focus') continue;
        const matchingReplies: Array<{ commentId: string; text: string }> = [];
        for (const q of ask.questions) {
          // Only the reader answers a question on an existing thread; this is
          // the agent's own reply.
          if (isFollowUp(q)) continue;
          const r = resolvedReplies.find((rr) => rr.commentId === q.commentId);
          if (r) matchingReplies.push({ commentId: q.commentId, text: r.text });
        }
        if (matchingReplies.length === 0) continue;
        const repliedSet = new Set(matchingReplies.map((m) => m.commentId));
        reviewSessions.resolveReplies(id, ask.askId, matchingReplies, [], 'agent');
        endedFollowUps.push({ sessionId: id, questions: ask.questions.filter(isFollowUp) });
        for (const q of ask.questions) {
          if (isFollowUp(q)) continue;
          const group = cleanupByFile.get(q.filePath) ?? {
            filePath: q.filePath,
            toRemove: [],
            toCloseFlag: [],
          };
          if (repliedSet.has(q.commentId)) group.toRemove.push(q.commentId);
          else group.toCloseFlag.push(q.commentId);
          cleanupByFile.set(q.filePath, group);
        }
      }
      // Apply marker cleanup per file. Best-effort: failures are logged but
      // don't fail the request (the agent already got its 201 path forward,
      // and the markers are file-state, not transactional with the response).
      for (const [filePath, group] of cleanupByFile) {
        try {
          const { original, updated } = await transformFile(filePath, (current) =>
            closeAnsweredMarkers(current, filePath, id, group.toRemove, group.toCloseFlag),
          );
          if (updated !== null && updated !== original) notifyFileChanged(filePath);
        } catch (err) {
          console.warn(`[review-session] mdr_comment ask-cleanup failed for ${filePath}:`, err);
        }
      }
      await closeEndedQuestions(endedFollowUps);
    }

    // When expectsReply=false (fire-and-forget mode), skip addAsk entirely.
    if (!expectsReply) {
      recordPosted();
      return c.json(
        {
          commentIds: resolvedComments.map((q) => q.commentId),
          commentsWritten: resolvedComments.length,
          repliesWritten: resolvedReplies.length,
          origin: session.origin,
        },
        201,
      );
    }

    // expectsReply=true (default): create a pendingAsk for the new comments.
    // Replies are not included in the ask payload — they're fire-and-forget by design
    // (asks track only new comments awaiting a human reply, not append-only replies).
    //
    // If addAsk fails (concurrent ask landed between our pre-check and now,
    // or addAsk's agentCommentCount>0 guard fires), roll back the just-written
    // markers so they don't sit orphaned in the file. The TOCTOU race here is
    // theoretical for single-user dev tools but cheap to defend. Also decrement
    // agentCommentCount: rollback removes the markers from disk, so the counter
    // must reflect that, or the next addAsk on this session would pass the
    // "agent has posted" guard against a session that no longer has markers.
    // Questions keep the order the agent gave them in, anchored or not.
    const askQuestions: AskQuestion[] = [
      ...resolvedComments.map((q) => ({
        index: q.originalIndex,
        question: {
          commentId: q.commentId,
          filePath: q.filePath,
          anchor: q.anchor,
          text: q.text,
          contextBefore: q.contextBefore,
          contextAfter: q.contextAfter,
        },
      })),
      ...resolvedFollowUps.map((f) => ({
        index: f.originalIndex,
        question: {
          commentId: f.commentId,
          filePath: f.filePath,
          anchor: f.anchor,
          text: f.text,
          afterReplyId: f.replyId,
          ...(f.prev?.sessionId !== undefined ? { prevSessionId: f.prev.sessionId } : {}),
          ...(f.reopened
            ? {
                reopenedFrom: {
                  ...(f.prev?.status !== undefined ? { status: f.prev.status } : {}),
                  ...(f.prev?.resolved !== undefined ? { resolved: f.prev.resolved } : {}),
                },
              }
            : {}),
        },
      })),
    ]
      .sort((a, b) => a.index - b.index)
      .map((e) => e.question);
    let askId: string;
    try {
      askId = reviewSessions.addAsk(id, askQuestions).askId;
    } catch (err) {
      const left = await rollbackCompletedWrites();
      await abandonClaims();
      if (agentPosts > 0) {
        reviewSessions.unrecordAgentComments(id, agentPosts);
      }
      const msg = err instanceof Error ? err.message : 'addAsk failed';
      return c.json({ error: `${msg}${left}` }, 409);
    }
    releaseClaims();
    recordPosted();
    // A reply the reader saved between the write and the registration found
    // no ask to resolve, so look once now.
    if (resolvedFollowUps.length > 0) {
      try {
        const delivered = await deliverInlineAskReplies({
          reviewSessions,
          readFileText,
          askId,
          requireComplete: true,
        });
        await closeEndedQuestions(delivered.map(endedQuestionsOf));
      } catch (err) {
        console.warn(`[review-session] inline-reply sweep after ask failed for ${id}:`, err);
      }
    }
    return c.json(
      {
        askId,
        commentsWritten: resolvedComments.length,
        repliesWritten: resolvedReplies.length,
        origin: session.origin,
      },
      201,
    );
  });

  app.get('/api/review-sessions/:id/asks/:askId/wait', async (c) => {
    const sessionId = c.req.param('id');
    const askId = c.req.param('askId');
    // Before the session check: a re-poll can arrive after the ask ended, and
    // after its session ended too, and must still get the result (#131).
    const settled = reviewSessions.getSettledAsk(sessionId, askId);
    if (settled) return c.json(settled);
    if (!reviewSessions.getSession(sessionId)) {
      return c.json({ error: 'Session not found' }, 404);
    }
    const owned = reviewSessions.getPendingAsks(sessionId).some((a) => a.askId === askId);
    if (!owned) {
      return c.json({ error: 'Ask not found' }, 404);
    }
    const waiter = reviewSessions.waitForAsk(askId);
    if (!waiter) {
      return c.json({ error: 'Ask not found' }, 404);
    }

    // Optional ?timeout=<seconds>, as on /agent-wait: return {status:'pending'}
    // when it elapses so the client re-polls. Without it the request parks
    // until the reply, and Node's fetch gives up on a response whose headers
    // take over 300s, so an answer slower than 5 minutes never arrived (#131).
    // Capped below Node fetch's 300s header timeout: a longer poll would fail
    // on the client before the server ever answered 'pending', which is the
    // bug this parameter exists to avoid.
    const MAX_ASK_POLL_SECONDS = 240;
    const timeoutParam = c.req.query('timeout');
    let timeoutMs = 0;
    if (timeoutParam !== undefined) {
      const parsedSec = parseInt(timeoutParam, 10);
      if (!Number.isFinite(parsedSec) || parsedSec <= 0 || parsedSec > MAX_ASK_POLL_SECONDS) {
        return c.json(
          {
            error: `timeout query parameter must be a positive integer of at most ${MAX_ASK_POLL_SECONDS} (seconds)`,
          },
          400,
        );
      }
      timeoutMs = parsedSec * 1000;
    }
    if (timeoutMs > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const pending = new Promise<'pending'>((resolve) => {
        timer = setTimeout(() => resolve('pending'), timeoutMs);
        if (typeof timer === 'object' && 'unref' in timer) {
          (timer as { unref: () => void }).unref();
        }
      });
      // A client that went away stops the poll early. Nothing is lost: an ask
      // that ends meanwhile is kept in getSettledAsk for the next poll.
      const signal: AbortSignal | undefined = c.req.raw.signal;
      const dropped = new Promise<'pending'>((resolve) => {
        if (!signal) return;
        if (signal.aborted) resolve('pending');
        else signal.addEventListener('abort', () => resolve('pending'), { once: true });
      });
      try {
        const winner = await Promise.race([waiter, pending, dropped]);
        return c.json(winner === 'pending' ? { status: 'pending' } : winner);
      } finally {
        clearTimeout(timer);
      }
    }

    const result = await waiter;
    return c.json(result);
  });

  app.post('/api/review-sessions/:id/asks/:askId/reply', async (c) => {
    const sessionId = c.req.param('id');
    const askId = c.req.param('askId');
    if (!reviewSessions.getSession(sessionId)) {
      return c.json({ error: 'Session not found' }, 404);
    }
    const pending = reviewSessions.getPendingAsks(sessionId).find((a) => a.askId === askId);
    if (!pending) {
      return c.json({ error: 'Ask not found' }, 404);
    }
    // A deck resolves as 'decided', with verdicts read off the markers, and
    // only POST /decisions/send does that. Letting this route resolve it
    // would hand the agent a reply result it has no branch for and take the
    // decision markers out from under the user mid-deck.
    if (pending.kind === 'focus') {
      return c.json({ error: 'use /decisions/send for a deck' }, 409);
    }

    let body: { replies?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }
    if (!Array.isArray(body.replies)) {
      return c.json({ error: 'replies must be an array' }, 400);
    }
    const replies: Array<{ commentId: string; text: string }> = [];
    for (const r of body.replies as Array<{ commentId?: unknown; text?: unknown }>) {
      if (typeof r.commentId !== 'string' || typeof r.text !== 'string') {
        return c.json({ error: 'each reply must have commentId and text strings' }, 400);
      }
      replies.push({ commentId: r.commentId, text: r.text });
    }

    // Validate that every supplied reply references a comment that belongs to this ask.
    const expected = new Set(pending.questions.map((q) => q.commentId));
    for (const r of replies) {
      if (!expected.has(r.commentId)) {
        return c.json({ error: `unknown commentId: ${r.commentId}` }, 400);
      }
    }
    // Partial replies are allowed — comments without a reply are implicit "no reply".

    // Resolve waiter FIRST so the agent unblocks even if cleanup throws.
    const ok = reviewSessions.resolveReplies(sessionId, askId, replies);
    if (!ok) {
      return c.json({ error: 'failed to resolve replies' }, 409);
    }

    // Best-effort marker mutation grouped by file. Use transformFile so the
    // read+modify+write happens under the same per-file lock as user edits
    // and the main agent-comments path — otherwise a concurrent user edit
    // could be silently overwritten by the cleanup.
    //
    // Partial-reply semantics:
    //   - Markers for questions that DID receive a reply → remove (the answer
    //     is now persisted via resolveReplies' in-memory payload, and the
    //     marker is no longer needed for the ask UI), unless the reader has
    //     written on it (endQuestionMarker).
    //   - Markers for questions that did NOT receive a reply → preserve, but
    //     clear `expectsReply` so the marker reflects "closed without reply"
    //     rather than "still pending." Same semantic as setSessionDone's
    //     done_without_reply path.
    const repliedIds = new Set(replies.map((r) => r.commentId));
    type FileGroup = { filePath: string; toRemove: string[]; toCloseFlag: string[] };
    const byFile = new Map<string, FileGroup>();
    for (const q of pending.questions) {
      // A question on an existing thread keeps the thread; see below.
      if (isFollowUp(q)) continue;
      const group = byFile.get(q.filePath) ?? {
        filePath: q.filePath,
        toRemove: [],
        toCloseFlag: [],
      };
      if (repliedIds.has(q.commentId)) group.toRemove.push(q.commentId);
      else group.toCloseFlag.push(q.commentId);
      byFile.set(q.filePath, group);
    }
    for (const [filePath, group] of byFile) {
      try {
        const { original, updated } = await transformFile(filePath, (current) =>
          closeAnsweredMarkers(current, filePath, sessionId, group.toRemove, group.toCloseFlag),
        );
        if (updated !== null && updated !== original) {
          notifyFileChanged(filePath);
        }
      } catch (err) {
        console.warn(`[review-session] reply marker cleanup failed for ${filePath}:`, err);
      }
    }
    // A thread answered here stays open; the answer is not in the file, so
    // the release would otherwise take it for unanswered and resolve it again.
    await closeEndedQuestions([
      {
        sessionId,
        questions: pending.questions
          .filter((q) => isFollowUp(q))
          .map((q) => (repliedIds.has(q.commentId) ? { ...q, reopenedFrom: undefined } : q)),
      },
    ]);

    return c.json({ ok: true });
  });

  app.post('/api/review-sessions/:id/asks/:askId/release', async (c) => {
    const sessionId = c.req.param('id');
    const askId = c.req.param('askId');
    if (!reviewSessions.getSession(sessionId)) {
      return c.json({ error: 'Session not found' }, 404);
    }
    // A deck being sent may still be delivered, so a release now changes
    // nothing, the markers included. The store remembers it, and a send that
    // fails ends the deck as released (the send route clears the flags).
    if (
      reviewSessions.isSending(askId) &&
      reviewSessions.getPendingAsks(sessionId).some((a) => a.askId === askId)
    ) {
      reviewSessions.releaseAsk(sessionId, askId);
      return c.json({ sending: true });
    }
    // Snapshot the ask's questions BEFORE release — releaseAsk deletes the
    // pendingAsks entry, so we lose the commentId/filePath mapping needed
    // to clean up the on-disk markers.
    const ask = reviewSessions.getPendingAsks(sessionId).find((a) => a.askId === askId);
    const ok = reviewSessions.releaseAsk(sessionId, askId);
    if (!ok) {
      return c.json({ error: 'Ask not found' }, 404);
    }
    console.log(`[review-session] ask ${askId} released by user (session ${sessionId})`);

    // Clear the pending flags on the now-released markers so they don't keep
    // surfacing in the agent-asks UI with no live resolution channel.
    // Markers are PRESERVED (a record that the question was asked) — only
    // the flags are cleared. Mirrors setOnAsksClosedOnDone's behaviour for
    // the user-Done path. Best-effort: failures are logged but don't fail
    // the request.
    if (ask && ask.questions.length > 0) {
      await closeEndedQuestions([ask]);
    }
    return c.json({ ok: true });
  });

  app.get('/api/review-sessions/:id/asks', (c) => {
    const id = c.req.param('id');
    if (!reviewSessions.getSession(id)) {
      return c.json({ error: 'Session not found' }, 404);
    }
    const asks = reviewSessions.getPendingAsks(id).map((a) => ({
      askId: a.askId,
      kind: a.kind,
      commentIds: a.questions.map((q) => q.commentId),
      // The file the client opens to answer it. A deck is one file; a plain
      // ask names its first question's file.
      filePath: a.questions[0]?.filePath,
      // When it was posted: a deck carries the reader's comments written since.
      createdAt: a.createdAt,
    }));
    return c.json({ asks });
  });

  app.post('/api/review-sessions/:id/heartbeat', (c) => {
    const id = c.req.param('id');
    if (!reviewSessions.getSession(id)) {
      return c.json({ error: 'Session not found' }, 404);
    }
    const ok = reviewSessions.heartbeat(id);
    if (!ok) {
      return c.json({ error: 'Session is not open' }, 409);
    }
    return c.json({ ok: true });
  });

  app.get('/api/review-sessions/:id/wait', async (c) => {
    const id = c.req.param('id');
    const session = reviewSessions.getSession(id);
    if (!session) {
      return c.json({ error: 'Session not found' }, 404);
    }
    // /wait is for the user-batch flow (request-review → sendBatch → finish).
    // Agent-origin sessions resolve via /agent-wait + doneResolver — calling
    // /wait against an agent session would park for the 30-minute heartbeat
    // timeout because setSessionDone never resolves the legacy ReviewResult
    // waiter. Mirror /agent-wait's 409.
    if (session.origin !== 'user') {
      return c.json({ error: '/wait only applies to user-origin sessions; use /agent-wait' }, 409);
    }

    // Optional ?timeout=<seconds> lets polling clients (e.g. Codex, which
    // enforces a 120s hard timeout per tool call) avoid being killed. The
    // endpoint returns {status:'pending'} after the timeout so the client can
    // re-poll without losing the session.
    const timeoutParam = c.req.query('timeout');
    // Validate the parsed timeout: NaN (e.g. 'abc') or non-positive values
    // would have fallen into the unbounded-wait branch, leaving the caller
    // hanging until the heartbeat sweep. Reject 400 instead. `0` is also
    // not meaningful as a long-poll timeout.
    let timeoutMs = 0;
    if (timeoutParam !== undefined) {
      const parsedSec = parseInt(timeoutParam, 10);
      if (!Number.isFinite(parsedSec) || parsedSec <= 0) {
        return c.json(
          { error: 'timeout query parameter must be a positive integer (seconds)' },
          400,
        );
      }
      timeoutMs = parsedSec * 1000;
    }

    // ?poll=<id> names the request until the client has its answer, so one
    // whose connection dropped can be told apart from one asking for more (#506).
    const poll = c.req.query('poll') || undefined;

    // Bracket the await with parked-waiter accounting so sendBatch can tell
    // whether a live poll is listening (deliver directly) or not (queue for
    // the next poll). release() is once-only so the finally can't
    // double-decrement a count owned by a concurrent poll.
    let released = false;
    const release = () => {
      if (!released) {
        released = true;
        reviewSessions.endWaitPark(id, poll);
      }
    };
    reviewSessions.beginWaitPark(id, poll);
    try {
      // waitForSession's resolution handles queued-batch delivery internally
      // (it inspects s.queuedBatch and resolves the waiter with that batch
      // before installing a fresh waiter).
      //
      // waitForSession returns the session's existing waiter promise. If the
      // session is already resolved, the promise is already settled and
      // resolves immediately. If still open, this awaits until
      // batch/finish/abort/sweep.
      const waiterPromise = reviewSessions.waitForSession(id, poll);

      // A poll whose client vanished must not count as parked — sendBatch
      // would deliver into the dead connection and the batch would be lost.
      // The request's abort signal un-parks it (best effort: if the runtime
      // never fires the signal, behavior degrades to the pre-fix status quo
      // for this narrow case).
      const ABORTED = Symbol('aborted');
      const PENDING = Symbol('pending');
      const signal: AbortSignal | undefined = c.req.raw.signal;
      const connectionAborted = new Promise<typeof ABORTED>((resolve) => {
        if (!signal) return; // never resolves; no abort support
        if (signal.aborted) resolve(ABORTED);
        else signal.addEventListener('abort', () => resolve(ABORTED), { once: true });
      });

      if (timeoutMs > 0) {
        const pending = new Promise<typeof PENDING>((resolve) => {
          const t = setTimeout(() => resolve(PENDING), timeoutMs);
          if (typeof t === 'object' && 'unref' in t) (t as { unref: () => void }).unref();
        });
        const result = await Promise.race([waiterPromise, pending, connectionAborted]);
        if (result !== PENDING && result !== ABORTED) {
          return c.json(result);
        }
        // Un-park BEFORE the settled recheck: from this point a concurrent
        // Send batch queues instead of delivering. Then catch the opposite
        // interleave — a batch delivered to our waiter in the same tick the
        // timeout fired — by rechecking settledness; reporting it as
        // 'pending' would lose it (sendBatch already installed a fresh
        // waiter). The two synchronous statements leave no window between
        // them for a batch to fall through.
        release();
        const late = await Promise.race([waiterPromise, Promise.resolve(PENDING)]);
        if (late !== PENDING) {
          return c.json(late);
        }
        return c.json({ status: 'pending' });
      }

      const result = await Promise.race([waiterPromise, connectionAborted]);
      if (result !== ABORTED) {
        return c.json(result);
      }
      // Connection died while parked; the finally un-parks so future batches
      // queue. The response body goes nowhere — 'pending' is as good as any.
      return c.json({ status: 'pending' });
    } finally {
      release();
    }
  });

  // POST /agent-done is the "user clicked Done in the agent-review banner"
  // signal. It is restricted to agent-origin sessions — user-origin sessions
  // close via /finish or /abort, which carry richer payloads (final prompt,
  // commentIds). Calling /agent-done on a user-origin session returns 409.
  app.post('/api/review-sessions/:id/agent-done', async (c) => {
    const id = c.req.param('id');
    const session = reviewSessions.getSession(id);
    if (!session) {
      return c.json({ error: 'Session not found' }, 404);
    }
    if (session.origin !== 'agent') {
      return c.json(
        { error: '/agent-done only applies to agent-origin sessions; use /finish or /abort' },
        409,
      );
    }
    // No body is a plain end.
    const body = (await c.req.json().catch(() => null)) as { leftUnsent?: unknown } | null;
    const leftUnsent = body?.leftUnsent === true;
    // Inline-reply delivery and the close are one unit, so a hold on the
    // session defers both.
    const performDone = async (): Promise<string | null> => {
      // Done is the user's "I'm finished" signal. Before closing pending asks
      // as done_without_reply, read the markers back from disk and deliver any
      // inline replies the user typed in the sidebar. Without this, answers
      // written into the markers would be reported to the agent as "the user
      // clicked Done without replying." Partial replies are delivered as-is
      // (the user explicitly finished; unanswered questions stay unanswered).
      try {
        const delivered = await deliverInlineAskReplies({
          reviewSessions,
          readFileText,
          sessionId: id,
          requireComplete: false,
        });
        // Unanswered questions in a partial delivery bypass the
        // onAsksClosedOnDone cleanup (resolveReplies already removed the ask
        // before setSessionDone runs), so clear their on-disk expectsReply
        // flags here. Answered markers were already cleared by addReply.
        await closeEndedQuestions(delivered.map(endedQuestionsOf));
      } catch (err) {
        console.warn(`[review-session] inline-reply delivery on agent-done failed for ${id}:`, err);
      }
      try {
        reviewSessions.setSessionDone(id, leftUnsent);
      } catch (err) {
        return err instanceof Error ? err.message : 'agent-done failed';
      }
      return null;
    };
    if (
      reviewSessions.deferCloseWith(id, 'done', async () => {
        await performDone();
      })
    ) {
      console.log(`[review-session] agent-done for ${id} deferred while a write is in flight`);
      return c.json(endedResponse(id));
    }
    const doneError = await performDone();
    if (doneError) return c.json({ error: doneError }, 409);
    console.log(`[review-session] agent-done for ${id}`);
    return c.json(endedResponse(id));
  });

  app.get('/api/review-sessions/:id/agent-wait', async (c) => {
    const id = c.req.param('id');
    // If the session has aged out of ENDED_REVIEW_RETENTION_MS but was previously
    // marked done, the agent's late mdr_wait poll should still see 'done'
    // rather than a noisy 404. We check this BEFORE the existence test so the
    // returned status reflects what actually happened, not the GC state.
    const session = reviewSessions.getSession(id);
    if (!session) {
      if (reviewSessions.wasSessionDone(id)) {
        // GC'd-but-known session. Use the remembered terminal reason so the
        // agent sees aborted/finished/etc accurately, not a blanket 'done'.
        const reason = reviewSessions.getTerminalReason(id);
        if (reason === null || reason === 'done') {
          return c.json({ status: 'done' });
        }
        return c.json({ status: 'aborted', reason });
      }
      return c.json({ error: 'Session not found' }, 404);
    }
    // /agent-wait is agent-only: user-origin sessions never resolve doneResolver
    // (they close via /finish or /abort, not /agent-done). Without this gate,
    // a misdirected mdr_wait would long-poll for the full 30-minute heartbeat
    // timeout before responding.
    if (session.origin !== 'agent') {
      return c.json({ error: '/agent-wait only applies to agent-origin sessions' }, 409);
    }

    const timeoutParam = c.req.query('timeout');
    // Validate the parsed timeout: NaN (e.g. 'abc') or non-positive values
    // would have fallen into the unbounded-wait branch, leaving the caller
    // hanging until the heartbeat sweep. Reject 400 instead. `0` is also
    // not meaningful as a long-poll timeout.
    let timeoutMs = 0;
    if (timeoutParam !== undefined) {
      const parsedSec = parseInt(timeoutParam, 10);
      if (!Number.isFinite(parsedSec) || parsedSec <= 0) {
        return c.json(
          { error: 'timeout query parameter must be a positive integer (seconds)' },
          400,
        );
      }
      timeoutMs = parsedSec * 1000;
    }

    // After the timeout check: starting the wait counts a finished round
    // (#244), and a rejected request never started one.
    let doneWaiter: Promise<void>;
    try {
      doneWaiter = reviewSessions.waitForSessionDone(id);
    } catch {
      return c.json({ error: 'Session not found' }, 404);
    }

    // Build the post-wait response. setSessionDone (user clicked Done) →
    // {status:'done'}. Any other terminal path (finish/abort/sweep) →
    // {status:'aborted', reason} so the agent doesn't claim "the user
    // clicked Done" when they actually cancelled or disconnected.
    const buildSettledResponse = () => {
      const reason = reviewSessions.getTerminalReason(id);
      const edited = reviewSessions.getEditedFiles(id);
      const editedFiles = edited.length > 0 ? { editedFiles: edited } : {};
      if (reason === null || reason === 'done') {
        const leftUnsent = reviewSessions.endedWithLeftUnsent(id);
        return {
          status: 'done' as const,
          ...(leftUnsent ? { leftUnsent } : {}),
          ...editedFiles,
        };
      }
      return { status: 'aborted' as const, reason, ...editedFiles };
    };

    if (timeoutMs > 0) {
      const pending = new Promise<'pending'>((resolve) => {
        const t = setTimeout(() => resolve('pending'), timeoutMs);
        if (typeof t === 'object' && 'unref' in t) (t as { unref: () => void }).unref();
      });
      const winner = await Promise.race([doneWaiter.then(() => 'settled' as const), pending]);
      if (winner === 'pending') return c.json({ status: 'pending' });
      return c.json(buildSettledResponse());
    }

    await doneWaiter;
    return c.json(buildSettledResponse());
  });
}
