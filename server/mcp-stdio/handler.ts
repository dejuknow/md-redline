import type {
  AddFilesInput,
  AddFilesResult,
  AskInput,
  AskWaitResult,
  BaselineInput,
  DecidedDecision,
  FocusInput,
  PostFocusResult,
  PostReviewResult,
  RequestReviewInput,
  ReviewInput,
  ToolCallContext,
  ToolCallResult,
  WaitForReviewResult,
  WaitInput,
  WaitResult,
} from './types';
import { ServerUnreachableError } from './client';

const BATCH_PREAMBLE = (sessionId: string) =>
  `Review batch received (session ${sessionId}). Address ONLY the comments ` +
  `listed below. Do not reply to, resolve, or remove any other comment ` +
  `marker in the file, except to keep its anchor and context fields valid ` +
  `when your edit rewrites the text it points at, as the instructions ` +
  `below describe.\n\n` +
  `IMPORTANT: After you finish addressing these comments, you MUST call ` +
  `mdr_request_review again with sessionId "${sessionId}" (no filePaths). ` +
  `The review is NOT complete. The user may have more feedback. ` +
  `Do not summarize or report to the user until the tool ` +
  `returns a "done" signal.`;

const DONE_PREAMBLE =
  'Review handed off (final batch). The user has finished reviewing. ' +
  'Address ONLY the comments listed below. Do not reply to, resolve, or remove ' +
  'any other comment marker in the file, except to keep its anchor and context ' +
  'fields valid when your edit rewrites the text it points at, as the ' +
  'instructions below describe. Do not poll for more feedback.';

const DONE_NO_COMMENTS =
  'Review complete. The user has no more feedback. Continue with your original plan.';

const LEFT_UNSENT =
  'The user may have written comments in the file(s) that they did not send, so do not take ' +
  'the end of the review as their approval. Any other @comment markers there are not yours ' +
  'to act on: leave them exactly as they are.';

const DONE_LEFT_UNSENT = (note: string) =>
  `Review ended. ${LEFT_UNSENT} ${note ? `${note} ` : ''}Continue with your original plan.`;

/**
 * Says which files the user edited themselves, or '' when there are none. The
 * agent wrote the text it knows, so nothing else tells it that the file moved
 * on, and its next edit would be made from the old copy.
 */
function editedNote(editedFiles: string[] | undefined): string {
  if (!editedFiles || editedFiles.length === 0) return '';
  const one = editedFiles.length === 1;
  return (
    `The user also edited the text of ${editedFiles.map((p) => `\`${p}\``).join(', ')} directly ` +
    `during this review. Read ${one ? 'that file' : 'those files'} again before you change or ` +
    `rely on ${one ? 'it' : 'them'}, and keep the user's edits unless they ask you to change them.`
  );
}

const DONE_EDITS_ONLY = (note: string) =>
  `Review complete. The user has no more comments. ${note} ` +
  'Then continue with your original plan.';

/** `text` with the edited-files note as its own paragraph, when there is one. */
function withEditedNote(text: string, editedFiles: string[] | undefined): string {
  const note = editedNote(editedFiles);
  return note ? `${text}\n\n${note}` : text;
}

const NO_BASELINE_NOTE = (paths: string[]) =>
  `\n\nNote: mdr held no before copy for ${paths.join(', ')} when this review opened, ` +
  `so the user may not have seen a diff of your changes to ${paths.length === 1 ? 'it' : 'them'}. ` +
  `Call mdr_baseline before you edit, or install the mdr baseline hook.`;

const STILL_WAITING = (sessionId: string) =>
  `Review in progress. The user is still adding comments — the file(s) under ` +
  `review may contain unsubmitted @comment markers that are not yet part of ` +
  `any batch. You do not have permission to read, open, edit, or otherwise ` +
  `access the files under review while this session is active. You do not ` +
  `have permission to address @comment markers you discover by reading the ` +
  `file directly — they are not yours to act on until the user submits them. ` +
  `Call mdr_request_review again with sessionId "${sessionId}" (no filePaths) ` +
  `and wait. Only act on comments delivered to you in a "batch" or "done" ` +
  `tool result.`;

const LOST_WHILE_WAITING = (sessionId: string) =>
  `mdr_request_review: lost the connection while waiting for the user and could not ` +
  `reconnect. The review is still there once the server is back: call ` +
  `mdr_request_review again with sessionId "${sessionId}" (no filePaths) to keep ` +
  `waiting. Anything the user sent meanwhile comes with that call.`;

const PROGRESS_INTERVAL_MS = 10_000;

/**
 * Process-scoped guard against double-opening a browser tab for the same
 * review URL. Defense-in-depth on top of the server's `created: false`
 * dedupe — even if the server lies, even if there's a race, even if macOS
 * `open URL` misbehaves, this set ensures `openInBrowser` fires at most
 * once per URL per MCP server lifetime (i.e. one Claude session).
 *
 * Lives in module scope intentionally: the MCP server is one long-lived
 * process per Claude session, and "have I already opened this URL?" is
 * exactly the question we need to answer.
 *
 * Bounded with FIFO eviction so a long-lived MCP process (days/weeks) that
 * accumulates many distinct review URLs can't grow this set without limit.
 * Evicting the oldest URL means it could re-open if revisited later, which
 * is an acceptable trade vs. unbounded memory growth.
 */
const OPENED_URLS_CAP = 1000;
const openedUrls = new Set<string>();

async function openBrowserOnce(
  fullUrl: string,
  openInBrowser: (url: string) => Promise<void>,
): Promise<void> {
  if (openedUrls.has(fullUrl)) return;
  if (openedUrls.size >= OPENED_URLS_CAP) {
    // Set iteration order is insertion order — drop the oldest entry.
    const oldest = openedUrls.values().next().value;
    if (oldest !== undefined) openedUrls.delete(oldest);
  }
  openedUrls.add(fullUrl);
  // Promise.resolve(...) guards against a caller (or a test double) that
  // does not actually return a promise; without it, a non-promise result
  // has no .catch and this throws instead of degrading gracefully.
  await Promise.resolve(openInBrowser(fullUrl)).catch(() => {
    // Non-fatal — user can navigate manually.
  });
}

/** Test-only: clear the openedUrls set. Use in beforeEach. */
export function __resetOpenedBrowserUrlsForTests(): void {
  openedUrls.clear();
}

/**
 * How long (seconds) to wait before returning a 'pending' result so the
 * MCP client doesn't time out. Codex enforces a 120s hard limit per tool
 * call; 90s gives a comfortable buffer.
 */
const POLL_TIMEOUT_SECONDS = 90;

/**
 * The core tool-call handler. Pure function over an injected MdrClient and
 * callbacks — no SDK coupling, no module state. Tests can construct a mock
 * client and call it directly.
 *
 * Flow:
 *   1. grantAccess for every file path (throws if anything is outside allowed roots).
 *   2. createSession on the server, get back { sessionId, url }.
 *   3. openInBrowser the full URL (non-fatal if the OS call fails).
 *   4. Send an immediate sendProgress ping so the client sees activity.
 *   5. Set up a periodic progress timer every 10s.
 *   6. Long-poll waitForSession; if the AbortSignal fires, call abortSession
 *      so the /wait promise resolves promptly with an aborted result.
 *   7. Return a ToolCallResult with the prompt (handoff) or a descriptive
 *      "review not completed" message (abort/disconnect).
 */
/**
 * The route rejects a comment on a file outside the session with "filePath
 * not part of this session". mdr_add_files is the fix, so say so there.
 */
function withAddFilesHint(message: string): string {
  return message.includes('not part of this session')
    ? `${message}. Add the file to the session first with mdr_add_files, then post again.`
    : message;
}

export async function handleRequestReviewToolCall(
  input: RequestReviewInput,
  ctx: ToolCallContext,
): Promise<ToolCallResult> {
  // Continue mode: skip session creation, just re-poll for next batch
  if (input.mode === 'continue') {
    return handleContinueReviewToolCall(input.sessionId, {
      client: ctx.client,
      sendProgress: ctx.sendProgress,
      signal: ctx.signal,
    });
  }

  await ctx.client.grantAccess(input.filePaths);

  const session = await ctx.client.createSession({
    filePaths: input.filePaths,
    enableResolve: input.enableResolve,
  });

  // The reviewer's diff needs a copy from before the agent's edits. Comparing
  // the session's canonical paths against the store says whether this handoff
  // can show one, and the note below is the only way the agent finds out.
  let missingBaseline: string[] = [];
  try {
    const [sessionPaths, held] = await Promise.all([
      ctx.client.getSessionFilePaths(session.sessionId),
      ctx.client.listBaselines(),
    ]);
    const heldPaths = new Set(held.baselines.map((b) => b.path));
    missingBaseline = sessionPaths.filter((p) => !heldPaths.has(p));
  } catch {
    missingBaseline = [];
  }

  const fullUrl = `${ctx.baseUrl.replace(/\/$/, '')}${session.url}`;
  // Server-side dedupe says "this is a fresh session" → open the browser.
  // The process-scoped `openBrowserOnce` ensures we never open the same URL
  // twice even if the server is wrong or there's a race.
  if (session.created !== false) {
    await openBrowserOnce(fullUrl, ctx.openInBrowser);
  }

  // Immediate "waiting" status so the client sees something right away.
  ctx.sendProgress?.(`mdr: waiting for your review at ${fullUrl}`);

  // Periodic progress updates while the long-poll is in flight. These keep
  // the tool call visibly alive in Claude Code's UI even though we have no
  // quantifiable progress to report.
  let elapsed = 0;
  const progressTimer = ctx.sendProgress
    ? setInterval(() => {
        elapsed += PROGRESS_INTERVAL_MS / 1000;
        ctx.sendProgress?.(`mdr: still waiting for your review (${elapsed}s elapsed)`);
      }, PROGRESS_INTERVAL_MS)
    : null;
  if (progressTimer && 'unref' in progressTimer) {
    (progressTimer as { unref: () => void }).unref();
  }

  // If the MCP client cancels the tool call, release the server-side session
  // immediately so we don't leave a 30-second orphan waiting for the
  // heartbeat sweep. The /abort POST resolves the waiter promise, which lets
  // the long-poll return with {status: 'aborted'}.
  const cancelListener = () => {
    void ctx.client.abortSession(session.sessionId).catch(() => {
      // Already released, network error, or the long-poll resolved first —
      // in any case the waiter will come back and we'll read the status below.
    });
  };
  if (ctx.signal?.aborted) {
    cancelListener();
  } else {
    ctx.signal?.addEventListener('abort', cancelListener, { once: true });
  }

  let result: WaitResult;
  try {
    // ctx.signal only steers the reconnect retry inside waitForSession
    // (withReconnect in client.ts): if this call is cancelled while the
    // client is retrying through a dropped connection, it stops retrying
    // and returns right away instead of continuing for up to
    // RECONNECT_WINDOW_MS. It is not handed to the underlying fetch, so a
    // request already in flight still runs to the server's own timeout;
    // cancellation here is handled by abortSession above instead.
    result = await ctx.client.waitForSession(session.sessionId, POLL_TIMEOUT_SECONDS, ctx.signal);
  } catch (err) {
    if (!(err instanceof ServerUnreachableError)) throw err;
    // The agent has not been told the id yet. Called with filePaths again, it
    // would get a new review once the reader has ended this one, and miss what
    // they sent.
    return {
      isError: true,
      content: [{ type: 'text', text: LOST_WHILE_WAITING(session.sessionId) }],
    };
  } finally {
    if (progressTimer) clearInterval(progressTimer);
    ctx.signal?.removeEventListener('abort', cancelListener);
  }

  // Every exit from this call carries the note, pending included: a review
  // that outlasts the first poll comes back through
  // handleContinueReviewToolCall, which has no session paths to check, so
  // this is the only result that can say it.
  const baselineNote = missingBaseline.length > 0 ? NO_BASELINE_NOTE(missingBaseline) : '';

  return reviewToolResult(session.sessionId, result, baselineNote);
}

export async function handleContinueReviewToolCall(
  sessionId: string,
  ctx: Pick<ToolCallContext, 'client' | 'sendProgress' | 'signal'>,
): Promise<ToolCallResult> {
  ctx.sendProgress?.(`mdr: waiting for next review batch (session ${sessionId})`);

  let elapsed = 0;
  const progressTimer = ctx.sendProgress
    ? setInterval(() => {
        elapsed += PROGRESS_INTERVAL_MS / 1000;
        ctx.sendProgress?.(`mdr: still waiting for next batch (${elapsed}s elapsed)`);
      }, PROGRESS_INTERVAL_MS)
    : null;
  if (progressTimer && 'unref' in progressTimer) {
    (progressTimer as { unref: () => void }).unref();
  }

  const cancelListener = () => {
    void ctx.client.abortSession(sessionId).catch(() => {});
  };
  if (ctx.signal?.aborted) {
    cancelListener();
  } else {
    ctx.signal?.addEventListener('abort', cancelListener, { once: true });
  }

  let result: WaitResult;
  try {
    // See the same call in handleRequestReviewToolCall: ctx.signal only
    // stops the reconnect retry, never the underlying fetch.
    result = await ctx.client.waitForSession(sessionId, POLL_TIMEOUT_SECONDS, ctx.signal);
  } finally {
    if (progressTimer) clearInterval(progressTimer);
    ctx.signal?.removeEventListener('abort', cancelListener);
  }

  return reviewToolResult(sessionId, result);
}

/** What mdr_request_review returns for a poll's result, first call or not. */
function reviewToolResult(
  sessionId: string,
  result: WaitResult,
  baselineNote = '',
): ToolCallResult {
  const text = (): string => {
    if (result.status === 'pending') return STILL_WAITING(sessionId) + baselineNote;
    const note = editedNote(result.editedFiles);
    // The note goes ahead of the comments, whose prompt can run long.
    const withComments = (preamble: string, prompt: string) =>
      [preamble, note, '===', prompt].filter(Boolean).join('\n\n') + baselineNote;
    if (result.status === 'batch') return withComments(BATCH_PREAMBLE(sessionId), result.prompt);
    if (result.status === 'done') {
      if (result.prompt)
        return withComments(
          result.leftUnsent ? `${DONE_PREAMBLE}\n\n${LEFT_UNSENT}` : DONE_PREAMBLE,
          result.prompt,
        );
      if (result.leftUnsent) return DONE_LEFT_UNSENT(note) + baselineNote;
      return (note ? DONE_EDITS_ONLY(note) : DONE_NO_COMMENTS) + baselineNote;
    }
    const reasonText =
      result.reason === 'browser_disconnected'
        ? 'the mdr browser tab was closed before review was completed'
        : 'the user cancelled the review';
    return (
      `Review was not completed (${reasonText}). No comments to address. ` +
      `${note ? `${note} ` : ''}Continue with your original plan.`
    );
  };
  return { content: [{ type: 'text', text: text() }] };
}

const ASK_PROGRESS_INTERVAL_MS = 10_000;

export async function handleAskToolCall(
  input: AskInput,
  ctx: Pick<ToolCallContext, 'client' | 'sendProgress' | 'signal'>,
): Promise<ToolCallResult> {
  let askId: string;
  try {
    const postResult = await ctx.client.postAgentComments(input.sessionId, input.questions);
    askId = postResult.askId;
  } catch (err) {
    const e = err as Error & { failedComments?: number[] };
    const detail =
      e.failedComments && e.failedComments.length > 0
        ? ` failedComments: ${JSON.stringify(e.failedComments)}`
        : '';
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: `mdr_ask: ${withAddFilesHint(e.message)}${detail}`,
        },
      ],
    };
  }

  // Cancellation-race window: if the MCP signal fired between
  // postAgentComments resolving (server has written markers and registered
  // the pendingAsk) and the addEventListener('abort', ...) registration
  // below, the listener never fires and the server-side ask hangs until
  // the heartbeat sweep. Eager-check the signal now and fire releaseAsk
  // before we install the listener.
  if (ctx.signal?.aborted) {
    void ctx.client.releaseAsk(input.sessionId, askId).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      // The server being unreachable doesn't mean the ask is gone: sessions
      // and pending asks now survive a restart (#116), so it may still be
      // there once the server is back. Either way there is nothing more
      // this handler can do about it right now, so it is not worth logging.
      if (!msg.includes('HTTP 404') && !(err instanceof ServerUnreachableError)) {
        console.warn(
          `[mcp] releaseAsk on early-cancel failed for ${input.sessionId}/${askId}:`,
          err,
        );
      }
    });
    return {
      content: [
        {
          type: 'text',
          text: `mdr_ask: tool call was cancelled before the user could reply. The questions were posted but the ask has been released.`,
        },
      ],
    };
  }

  ctx.sendProgress?.(`mdr: posted ${input.questions.length} question(s); waiting for your reply`);

  let elapsed = 0;
  const progressTimer = ctx.sendProgress
    ? setInterval(() => {
        elapsed += ASK_PROGRESS_INTERVAL_MS / 1000;
        ctx.sendProgress?.(`mdr: still waiting for your reply (${elapsed}s elapsed)`);
      }, ASK_PROGRESS_INTERVAL_MS)
    : null;
  if (progressTimer && 'unref' in progressTimer) {
    (progressTimer as { unref: () => void }).unref();
  }

  // The MCP cancel signal means "the agent gave up waiting" — not "destroy
  // the session." mdr_ask and mdr_comment share a long-lived session, so
  // tearing it down on cancel would also discard the user's pending comments
  // in the browser. Release JUST this ask (resolves the waiter with
  // no_reply/released); the session lives on for any pending mdr_wait /
  // continued review.
  const cancelListener = () => {
    void ctx.client.releaseAsk(input.sessionId, askId).catch((err) => {
      // 404 = the ask was already resolved or released (expected — the
      // user may have answered just before cancel fired). Any other error
      // is a real failure worth surfacing on the server log.
      const msg = err instanceof Error ? err.message : String(err);
      // The server being unreachable doesn't mean the ask is gone: sessions
      // and pending asks now survive a restart (#116), so it may still be
      // there once the server is back. Either way there is nothing more
      // this handler can do about it right now, so it is not worth logging.
      if (!msg.includes('HTTP 404') && !(err instanceof ServerUnreachableError)) {
        console.warn(`[mcp] releaseAsk on cancel failed for ${input.sessionId}/${askId}:`, err);
      }
    });
  };
  if (ctx.signal?.aborted) {
    cancelListener();
  } else {
    ctx.signal?.addEventListener('abort', cancelListener, { once: true });
  }

  let askResult: Exclude<AskWaitResult, { status: 'pending' }>;
  try {
    // ctx.signal IS passed to waitForAsk now, but only so its reconnect
    // retry (withReconnect in client.ts) stops promptly on cancel instead of
    // running out RECONNECT_WINDOW_MS unattended; it is never handed to the
    // underlying fetch. The cancelListener above already fires releaseAsk on
    // cancel, which resolves the server-side waiter and makes
    // /asks/:askId/wait return {status:'released'}: aborting the fetch of a
    // request already in flight would race with that resolution and cause
    // an AbortError before the handler can return the graceful "released"
    // payload.
    // Bounded polls, re-issued until the ask ends: one unbounded request
    // could not outlast Node's 300s header timeout (#131).
    for (;;) {
      // A cancelled call stops here even if its releaseAsk failed, instead of
      // polling every 90s with nobody listening.
      if (ctx.signal?.aborted) {
        askResult = { status: 'no_reply', reason: 'released' };
        break;
      }
      let polled: AskWaitResult;
      try {
        polled = await ctx.client.waitForAsk(
          input.sessionId,
          askId,
          POLL_TIMEOUT_SECONDS,
          ctx.signal,
        );
      } catch (err) {
        // Release before giving up: an ask left pending on the server blocks
        // every later mdr_ask on this session with a 409.
        void ctx.client.releaseAsk(input.sessionId, askId).catch(() => {});
        if (err instanceof ServerUnreachableError) {
          // Unlike the generic ServerUnreachableError message, this call is
          // known to be a post, not a wait for the reader: postAgentComments
          // above already succeeded, so the question is on record even
          // though the reply never came back. Calling mdr_ask again for it
          // would post a duplicate; the reader's eventual answer can only be
          // picked up by re-reading the file.
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text:
                  `mdr_ask: lost the connection while waiting for a reply and could not ` +
                  `reconnect. The question is still in the file and may still be pending ` +
                  `on the server: do not call mdr_ask again for the same question. ` +
                  `Until the reader answers it or the review ends, this session can't ` +
                  `take a new mdr_ask either. Re-read the file later to pick up the ` +
                  `reader's answer.`,
              },
            ],
          };
        }
        throw err;
      }
      if (polled.status !== 'pending') {
        askResult = polled;
        break;
      }
    }
  } finally {
    if (progressTimer) clearInterval(progressTimer);
    ctx.signal?.removeEventListener('abort', cancelListener);
  }

  if (askResult.status === 'reply') {
    const replyCount = askResult.replies.length;
    const totalCount = askResult.totalQuestions;
    const countPhrase =
      replyCount === totalCount ? `all ${replyCount}` : `${replyCount} of ${totalCount}`;
    return {
      content: [
        {
          type: 'text',
          text: withEditedNote(
            `mdr_ask: user replied to ${countPhrase} question(s).\n\n` +
              '```json\n' +
              JSON.stringify(askResult.replies, null, 2) +
              '\n```' +
              (replyCount < totalCount
                ? `\n\nAny comments without replies were not addressed this round.`
                : ''),
            askResult.editedFiles,
          ),
        },
      ],
    };
  }

  if (askResult.status === 'decided') {
    // mdr_ask never posts a deck of decisions, so the server should never
    // resolve one of its asks this way. Surfaced as an error rather than
    // silently treated as no_reply so a server bug does not read as "the
    // user did not answer."
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: 'mdr_ask: server returned a decided result for a question. This is a server bug.',
        },
      ],
    };
  }

  // status === 'no_reply'. Even on these paths the user may have engaged
  // another way (edited the document directly, or left a reply the server
  // could not match to the ask), so every reason except agent_silent tells
  // the agent to re-read the file before concluding the questions went
  // unanswered. agent_silent means no comments were ever posted, so there
  // is nothing in the file to read back.
  const READ_FILE_HINT =
    'Re-read the file(s) to pick up any inline replies or edits the user made, then continue with your plan.';
  const reasonDetails: Record<string, { text: string; hintReadFile: boolean }> = {
    released: {
      text: 'your tool call was cancelled before the user could reply',
      hintReadFile: true,
    },
    tab_closed: {
      text: 'the mdr browser tab was closed before the user replied',
      hintReadFile: true,
    },
    cancelled: {
      text: 'the user cancelled the review session before replying',
      hintReadFile: true,
    },
    done_without_reply: {
      text: 'the user finished the review without replying to your questions',
      hintReadFile: true,
    },
    timeout: { text: 'the review session timed out before the user replied', hintReadFile: true },
    agent_silent: {
      text: 'the session was closed because no comments were posted in time',
      hintReadFile: false,
    },
    file_untrusted: {
      text:
        'the mdr server restarted and no longer trusts the folder a question is in, ' +
        'so it can no longer read the reply from that file',
      hintReadFile: true,
    },
  };
  const detail = reasonDetails[askResult.reason] ?? { text: askResult.reason, hintReadFile: true };
  const tail = detail.hintReadFile
    ? ` ${READ_FILE_HINT}`
    : ' Continue with your original plan, treating the questions as unanswered.';
  return {
    content: [
      {
        type: 'text',
        text: withEditedNote(
          `mdr_ask: no reply received. Reason: ${detail.text}.${tail}`,
          askResult.editedFiles,
        ),
      },
    ],
  };
}

const WAIT_DONE =
  'User has finished engaging. Read the file to see their replies, deletions, and resolutions.';

const WAIT_LEFT_UNSENT =
  'Some of what they wrote last had not been saved when they ended the review, so the file ' +
  'may be missing replies, comments or edits. Do not take a missing reply as their ' +
  'agreement: ask them about it.';

const WAIT_STILL_REVIEWING = (sessionId: string) =>
  `The user is still reviewing. Call mdr_wait again with sessionId "${sessionId}" to keep waiting.`;

const WAIT_ABORTED_TEXT: Record<
  'user_cancelled' | 'browser_disconnected' | 'agent_silent' | 'finished',
  string
> = {
  user_cancelled:
    'Review session was cancelled by the user. Re-read the file(s) to pick up any replies or edits they made before cancelling, then continue with your plan.',
  browser_disconnected:
    'The mdr browser tab was closed. Closing the tab is a common way to finish a review: re-read the file(s) to pick up any replies or edits the user made before closing, then continue with your plan.',
  agent_silent:
    'The session timed out because no further activity was detected. No user feedback to apply.',
  finished:
    'The user closed the review without engaging directly with your comments. Read the file for any user-side changes, then continue with your original plan.',
};

export async function handleWaitToolCall(
  input: WaitInput,
  ctx: Pick<ToolCallContext, 'client' | 'sendProgress' | 'signal'>,
): Promise<ToolCallResult> {
  ctx.sendProgress?.(`mdr: waiting for user to finish reviewing (session ${input.sessionId})`);

  let elapsed = 0;
  const progressTimer = ctx.sendProgress
    ? setInterval(() => {
        elapsed += PROGRESS_INTERVAL_MS / 1000;
        ctx.sendProgress?.(`mdr: still waiting for user review (${elapsed}s elapsed)`);
      }, PROGRESS_INTERVAL_MS)
    : null;
  if (progressTimer && 'unref' in progressTimer) {
    (progressTimer as { unref: () => void }).unref();
  }

  // MCP cancel signal during mdr_wait means "agent gave up." Do NOT abort
  // the session — the user is still engaging via the open browser tab, and
  // killing the session here would discard their pending comments and
  // surprise them. The long-poll itself terminates promptly when the fetch
  // is cancelled (the server's setTimeout race resolves to 'pending') so
  // there's nothing to clean up on the server side.
  const cancelListener = () => {
    /* no-op — see comment above */
  };
  if (ctx.signal?.aborted) {
    cancelListener();
  } else {
    ctx.signal?.addEventListener('abort', cancelListener, { once: true });
  }

  let result: WaitForReviewResult;
  try {
    // ctx.signal only stops waitForReview's reconnect retry on cancel (see
    // withReconnect in client.ts); it is not handed to the underlying
    // fetch. The server-side long-poll has its own 90s timeout, so a
    // cancelled mdr_wait still returns to the handler within at most 90s
    // without server-side cleanup either way: aborting the fetch of a
    // request already in flight would throw AbortError before any state
    // can be reported back, so the existing 90s ceiling stays the upper
    // bound for that in-flight request.
    result = await ctx.client.waitForReview(input.sessionId, POLL_TIMEOUT_SECONDS, ctx.signal);
  } catch (err) {
    if (progressTimer) clearInterval(progressTimer);
    ctx.signal?.removeEventListener('abort', cancelListener);
    const msg = err instanceof Error ? err.message : String(err);
    // The route returns 409 for user-origin sessions (mdr_wait is agent-only).
    // Surface a clearer hint so the agent doesn't loop on a misdirected
    // sessionId.
    if (msg.includes('HTTP 409')) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text:
              `mdr_wait: session ${input.sessionId} is user-origin and cannot be ` +
              'awaited via mdr_wait. Use mdr_request_review for the user-batch flow.',
          },
        ],
      };
    }
    // 404 = the server does not know this session. Sessions survive a quick
    // restart (#116), so this means it ended long enough ago to be cleaned
    // up, or the server was down past the restore window. The comments are
    // still in the file; there is just no live session to wait on.
    if (msg.includes('HTTP 404')) {
      return {
        content: [
          {
            type: 'text',
            text:
              `mdr_wait: session ${input.sessionId} is unknown to the server ` +
              '(it ended a while ago, or the server was down for more than a few minutes). ' +
              'Your comments are still in the file(s). Re-read them to pick up ' +
              'any replies or edits, then continue with your plan.',
          },
        ],
      };
    }
    throw err;
  }
  if (progressTimer) clearInterval(progressTimer);
  ctx.signal?.removeEventListener('abort', cancelListener);

  if (result.status === 'done') {
    return {
      content: [
        {
          type: 'text',
          text: withEditedNote(
            result.leftUnsent ? `${WAIT_DONE} ${WAIT_LEFT_UNSENT}` : WAIT_DONE,
            result.editedFiles,
          ),
        },
      ],
    };
  }

  if (result.status === 'aborted') {
    return {
      content: [
        {
          type: 'text',
          text: withEditedNote(
            WAIT_ABORTED_TEXT[result.reason] ?? `Review session ended (${result.reason}).`,
            result.editedFiles,
          ),
        },
      ],
    };
  }

  // status === 'pending' — timed out, agent should re-poll
  return {
    content: [{ type: 'text', text: WAIT_STILL_REVIEWING(input.sessionId) }],
  };
}

/** Distinct file paths a batch touches, in first-mentioned order. */
function batchFilePaths(input: ReviewInput): string[] {
  const seen = new Set<string>();
  for (const item of [...(input.comments ?? []), ...(input.replies ?? [])]) {
    seen.add(item.filePath);
  }
  return [...seen];
}

/** The shared tail of both mdr_comment forms: post the batch, summarize it. */
async function postReviewBatch(
  sessionId: string,
  input: ReviewInput,
  ctx: ToolCallContext,
  nextStep: (origin: PostReviewResult['origin']) => string,
): Promise<ToolCallResult> {
  let postResult: PostReviewResult;
  try {
    postResult = await ctx.client.postReview(sessionId, {
      comments: input.comments,
      replies: input.replies,
    });
  } catch (err) {
    const e = err as Error & { failedComments?: number[]; failedReplies?: number[] };
    const detailParts: string[] = [];
    if (e.failedComments?.length)
      detailParts.push(`failedComments: ${JSON.stringify(e.failedComments)}`);
    if (e.failedReplies?.length)
      detailParts.push(`failedReplies: ${JSON.stringify(e.failedReplies)}`);
    const detail = detailParts.length > 0 ? ` ${detailParts.join('; ')}` : '';
    return {
      isError: true,
      content: [{ type: 'text', text: `mdr_comment: ${withAddFilesHint(e.message)}${detail}` }],
    };
  }

  // Name the files the batch wrote to, never the session's declared list:
  // "posted N comment(s) to X" must mean the comments went to X (#80).
  const fileList = batchFilePaths(input).join(', ');
  return {
    content: [
      {
        type: 'text',
        text:
          `mdr_comment: posted ${postResult.commentsWritten} comment(s) and ` +
          `${postResult.repliesWritten} reply(ies) to ${fileList}. ` +
          `Session ID: ${sessionId}. ` +
          nextStep(postResult.origin),
      },
    ],
  };
}

/**
 * Handler for the mdr_comment tool. The agent calls this to post comments (and
 * optionally replies) to a file and immediately returns. The agent should then
 * call mdr_wait to block until the user has finished engaging.
 *
 * Two forms. With `sessionId`, post into a session that already exists and
 * return it unchanged — no grantAccess, no createSession, no browser tab. This
 * is the only way to reach the user-origin session an `mdr_request_review`
 * handoff opened: createSession's dedupe filters on origin, so the filePaths
 * form below always mints a second session for a file the user is already
 * reading, costing them a duplicate tab and a stacked banner row.
 *
 * With `filePaths`:
 *   1. grantAccess for every file path.
 *   2. createSession with origin='agent'.
 *   3. openInBrowser (non-fatal).
 *   4. postReview — always fire-and-forget.
 *   5. Return immediately, nudging agent to call mdr_wait.
 */
export async function handleReviewToolCall(
  input: ReviewInput,
  ctx: ToolCallContext,
): Promise<ToolCallResult> {
  // Attach form: the session exists, so skip creation entirely. Access and
  // session membership are the server's call — it resolves every path and
  // rejects any that is not in the named session's own filePaths, which is
  // stricter than the grantAccess roots check the creating form does here.
  if (input.sessionId !== undefined) {
    // Which tool goes on with the review depends on who opened it: mdr_wait
    // rejects a user-origin session with a 409 (`/agent-wait only applies to
    // agent-origin sessions`), which is exactly the mdr_request_review handoff
    // this form exists to serve. A server older than #78 doesn't say, and then
    // only the caller knows.
    const id = input.sessionId;
    return postReviewBatch(id, input, ctx, (origin) => {
      if (origin === 'agent') {
        return `When you have finished posting, call mdr_wait with sessionId "${id}".`;
      }
      if (origin === 'user') {
        return (
          `The user opened this review: do NOT call mdr_wait, which rejects it. When you ` +
          `have finished posting, continue with mdr_request_review and sessionId "${id}".`
        );
      }
      return (
        `If you opened this session with mdr_comment, call mdr_wait with ` +
        `sessionId "${id}" when you have finished posting. If it ` +
        `came from an mdr_request_review handoff, do NOT call mdr_wait; it ` +
        `rejects user-origin sessions. Continue with mdr_request_review and ` +
        `that sessionId instead.`
      );
    });
  }

  // 1. Grant access
  await ctx.client.grantAccess(input.filePaths);

  // 2. Create agent-origin session
  const session = await ctx.client.createSession({
    filePaths: input.filePaths,
    // Undefined stays undefined: the server resolves it from the reader's
    // saved preference. `?? false` here made that inheritance unreachable.
    enableResolve: input.enableResolve,
    origin: 'agent',
  });

  // Defensive assertion: createSession should always return an agent-origin
  // session here (the server filters dedupe by origin). If a future server
  // bug ever returns a user-origin session, fail loudly rather than tell the
  // agent to call mdr_wait — that combination would deadlock because
  // user-origin sessions don't resolve via setSessionDone.
  if (session.origin !== undefined && session.origin !== 'agent') {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text:
            `mdr_comment: server returned a ${session.origin}-origin session, but mdr_comment ` +
            `requires agent-origin. This is a server bug — file an issue.`,
        },
      ],
    };
  }

  const fullUrl = `${ctx.baseUrl.replace(/\/$/, '')}${session.url}`;
  if (session.created !== false) {
    await openBrowserOnce(fullUrl, ctx.openInBrowser);
  }
  ctx.sendProgress?.(`mdr: opening review at ${fullUrl}`);

  // 3. Post review (always fire-and-forget — no waitForAsk)
  // 4. Return immediately — nudge agent to call mdr_wait
  return postReviewBatch(
    session.sessionId,
    input,
    ctx,
    () =>
      `When you have finished posting all feedback, call mdr_wait with ` +
      `sessionId "${session.sessionId}" to block until the user has engaged.`,
  );
}

/**
 * mdr_add_files: widen an open session with more files (#117). Each tab
 * showing the session opens the new files by itself, so there is no browser
 * to open here.
 */
export async function handleAddFilesToolCall(
  input: AddFilesInput,
  ctx: Pick<ToolCallContext, 'client'>,
): Promise<ToolCallResult> {
  let result: AddFilesResult;
  try {
    await ctx.client.grantAccess(input.filePaths);
    result = await ctx.client.addSessionFiles(input.sessionId, input.filePaths);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const status = (err as { status?: unknown }).status;
    // A session that ended (409) or is gone (404) can't grow: say so and point
    // at the way forward rather than surfacing a bare HTTP error. Only the
    // route's own 404 counts: a server older than the route 404s too, with no
    // JSON body, and starting a new review would not help there.
    if (status === 409 || (status === 404 && msg === 'Session not found')) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text:
              `mdr_add_files: session ${input.sessionId} is no longer open, so it can't take ` +
              'more files. Start a new review that covers every file instead.',
          },
        ],
      };
    }
    if (status === 404) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text:
              'mdr_add_files: the running mdr server does not know this tool, so it is ' +
              'probably older than this mdr mcp. Ask the reviewer to restart mdr, or ' +
              'start a new review that covers every file instead.',
          },
        ],
      };
    }
    return { isError: true, content: [{ type: 'text', text: `mdr_add_files: ${msg}` }] };
  }

  const next =
    'Carry on with the same sessionId: mdr_request_review to wait for the ' +
    "reviewer's next batch, or mdr_comment to post comments on the new file(s).";
  const text =
    result.added.length === 0
      ? `mdr_add_files: session ${input.sessionId} already covers ${input.filePaths.join(', ')}. ` +
        `Nothing was added. ${next}`
      : `mdr_add_files: added ${result.added.join(', ')} to session ${input.sessionId}, which ` +
        `now covers ${result.filePaths.length} file(s). The reviewer's mdr tab opens the ` +
        `new file(s). ${next}`;
  return { content: [{ type: 'text', text }] };
}

/**
 * mdr_baseline: ask the server to keep a copy of each file as it is now, so
 * the reviewer's diff can show what the agent changed. Non-blocking.
 * The route checks each path against the allowed roots when it reads the
 * file, so there is no separate access call.
 */
export async function handleBaselineToolCall(
  input: BaselineInput,
  ctx: Pick<ToolCallContext, 'client'>,
): Promise<ToolCallResult> {
  const result = await ctx.client.captureBaseline(input);
  const paths = result.baselines.map((b) => b.path);
  return {
    content: [
      {
        type: 'text',
        text:
          `mdr_baseline: saved a before copy of ${paths.length} file(s): ${paths.join(', ')}. ` +
          `Edit them now. When you are done, hand them to the user with mdr_request_review: ` +
          `pass these paths to start a review, or, if a review session is already open for ` +
          `them, pass its sessionId (without filePaths) to continue it.`,
      },
    ],
  };
}

function describeVerdict(d: DecidedDecision): string {
  const v = d.verdict;
  const note = d.note ? ` (note: ${d.note})` : '';
  const match =
    d.matchesSuggestion === undefined
      ? ''
      : d.matchesSuggestion
        ? ' (matches your suggestion)'
        : ' (overrides your suggestion)';
  if ('option' in v) {
    const label = v.label?.trim() ? v.label : `Option ${v.option + 1}`;
    return `${label}${match}${note}`;
  }
  if ('discuss' in v) return `Discuss${note}`;
  // The note is the answer itself, so it is the verdict, not a note on one.
  if ('own' in v) return `Own answer${match}: ${d.note ?? ''}`;
  return v.reason === 'removed' ? 'skipped (marker removed from the file)' : `skipped${note}`;
}

/** A review of its own for a deck, opened in the browser unless it was open. */
async function openDeckSession(filePath: string, ctx: ToolCallContext): Promise<string> {
  await ctx.client.grantAccess([filePath]);
  // No enableResolve: nothing in a deck reads it, so the session takes the
  // reader's own resolve setting, the server's default for a new session.
  const session = await ctx.client.createSession({ filePaths: [filePath], origin: 'agent' });
  const fullUrl = `${ctx.baseUrl.replace(/\/$/, '')}${session.url}`;
  if (session.created !== false) await openBrowserOnce(fullUrl, ctx.openInBrowser);
  return session.sessionId;
}

/** The call that goes on with a review a deck was posted into: which it is depends on who opened it. */
function goOnWith(id: string, origin: PostFocusResult['origin']): string {
  const waiting = `mdr_wait with sessionId "${id}"`;
  const asking = `mdr_request_review with sessionId "${id}" (no filePaths)`;
  if (origin === 'agent') return waiting;
  if (origin === 'user') return `${asking}, not mdr_wait`;
  return `${asking} if the user opened it, or ${waiting} if you did`;
}

const STILL_OPEN = 'The review this deck was part of is still open:';

/** For an end that does not say whether the review a deck was posted into is still there. */
const mayGoOn = (joined: string | undefined, origin: PostFocusResult['origin']): string =>
  joined === undefined
    ? ''
    : ' The review this deck was part of may still be open: to go on with it, call ' +
      `${goOnWith(joined, origin)}.`;

/** What an agent whose deck got no verdicts does next. */
function afterNoVerdicts(
  reason: string,
  joined: string | undefined,
  origin: PostFocusResult['origin'],
): string {
  if (joined === undefined) return ' Continue with your plan.';
  switch (reason) {
    case 'released':
      return ` ${STILL_OPEN} to go on with it, call ${goOnWith(joined, origin)}.`;
    // A restart, which a review with no file left that it may read does not get through.
    case 'file_untrusted':
      return mayGoOn(joined, origin);
    default:
      // The reader may have sent comments as they ended it, or answered the agent's.
      return (
        ' The review it was part of has ended too: for what the user left there, call ' +
        `${goOnWith(joined, origin)}. Then continue with your plan.`
      );
  }
}

/**
 * mdr_critique: open a session for one file, write a deck of decision markers,
 * and block until the user sends their verdicts (or the deck ends another
 * way). Mirrors handleAskToolCall's cancel handling: cancelling releases
 * just this ask, never the session.
 */
export async function handleFocusToolCall(
  input: FocusInput,
  ctx: ToolCallContext & {
    /**
     * Whether the "Critique (beta)" setting is on, read from the saved
     * preferences at call time. Required: a caller that forgets it must not post.
     */
    focusEnabled: () => boolean;
  },
): Promise<ToolCallResult> {
  // First, before any access grant, session or browser window: the beta gate.
  if (!ctx.focusEnabled()) {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: 'Critique is off. Turn on "Critique (beta)" in md-redline settings.',
        },
      ],
    };
  }
  // Into a review that is open already (#503) as mdr_comment's sessionId form does: no
  // grant, no session and no tab of its own. The server checks the file is part of it.
  const joined = input.sessionId;
  const sessionId = joined ?? (await openDeckSession(input.filePath, ctx));

  let posted: PostFocusResult;
  try {
    posted = await ctx.client.postFocus(sessionId, {
      filePath: input.filePath,
      decisions: input.decisions,
      author: input.author,
    });
  } catch (err) {
    const e = err as Error & { failedDecisions?: number[] };
    const detail = e.failedDecisions?.length
      ? ` failedDecisions: ${JSON.stringify(e.failedDecisions)}`
      : '';
    // The server's words for a review it no longer knows, and for one that ended.
    const alone = 'Call mdr_critique without sessionId to give the deck a review of its own.';
    const over =
      joined === undefined || !/^session not found/i.test(e.message)
        ? ''
        : /finished/.test(e.message)
          ? `. For what the user left in that review, call ${goOnWith(joined, undefined)}. ${alone}`
          : `. ${alone}`;
    return {
      isError: true,
      content: [
        { type: 'text', text: `mdr_critique: ${withAddFilesHint(e.message)}${over}${detail}` },
      ],
    };
  }
  const warn = posted.warnings.length > 0 ? ` Warnings: ${posted.warnings.join('; ')}.` : '';
  ctx.sendProgress?.(
    `mdr: posted ${input.decisions.length} decision(s); waiting for the user to send`,
  );

  let elapsed = 0;
  const progressTimer = ctx.sendProgress
    ? setInterval(() => {
        elapsed += ASK_PROGRESS_INTERVAL_MS / 1000;
        ctx.sendProgress?.(`mdr: still waiting for the user to send (${elapsed}s elapsed)`);
      }, ASK_PROGRESS_INTERVAL_MS)
    : null;
  if (progressTimer && 'unref' in progressTimer) {
    (progressTimer as { unref: () => void }).unref();
  }

  // Cancelling releases just this deck, never the session, as mdr_ask does.
  const cancelListener = () => {
    void ctx.client.releaseAsk(sessionId, posted.askId).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('HTTP 404') && !(err instanceof ServerUnreachableError)) {
        console.warn(`[mcp] releaseAsk on cancel failed:`, err);
      }
    });
  };
  if (ctx.signal?.aborted) cancelListener();
  else ctx.signal?.addEventListener('abort', cancelListener, { once: true });

  // A deck can take the reader far longer than one request can stay open, so
  // this polls in bounded requests until the deck ends, the same loop mdr_ask
  // uses (#131). The signal only stops the client's reconnect retry.
  let result: Exclude<AskWaitResult, { status: 'pending' }>;
  try {
    for (;;) {
      if (ctx.signal?.aborted) {
        result = { status: 'no_reply', reason: 'released' };
        break;
      }
      let polled: AskWaitResult;
      try {
        polled = await ctx.client.waitForAsk(
          sessionId,
          posted.askId,
          POLL_TIMEOUT_SECONDS,
          ctx.signal,
        );
      } catch (err) {
        if (err instanceof ServerUnreachableError) {
          // Not released: the deck and every verdict chosen so far are in the
          // file and, since sessions survive a restart, may still be pending
          // on the server once it is back. Posting the deck again would stack
          // a duplicate on top of it.
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text:
                  `mdr_critique: lost the connection while waiting for the user to send the deck ` +
                  `and could not reconnect. Whether the send was delivered is unknown. ` +
                  `The deck is still in the file: do not call mdr_critique again for it. ` +
                  `Re-read the file later: if its markers now carry "decided", those are the ` +
                  `answers the user sent; otherwise any verdicts in the file are drafts, not decisions.` +
                  mayGoOn(joined, posted.origin),
              },
            ],
          };
        }
        // Any other failure (HTTP 500, a transient 404): release the deck so
        // it does not hold the session's ask slot, as mdr_ask does.
        void ctx.client.releaseAsk(sessionId, posted.askId).catch(() => {});
        const reason = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text:
                `mdr_critique: lost track of the deck (${reason}). It was withdrawn. ` +
                `Verdicts left in the file were never sent: they are the user's drafts, not decisions. ` +
                `You can call mdr_critique again${joined === undefined ? '' : ' with the same sessionId'}.` +
                mayGoOn(joined, posted.origin),
            },
          ],
        };
      }
      if (polled.status !== 'pending') {
        result = polled;
        break;
      }
    }
  } finally {
    if (progressTimer) clearInterval(progressTimer);
    ctx.signal?.removeEventListener('abort', cancelListener);
  }

  if (result.status === 'decided') {
    const decided = result.decisions.filter((d) => !('skipped' in d.verdict)).length;
    const lines = result.decisions.map(
      (d, i) => `${i + 1}. ${d.question} -> ${describeVerdict(d)}`,
    );
    const carried = result.comments ?? [];
    const commentsBlock =
      carried.length > 0
        ? '\n\nComments the user left while deciding:\n' +
          carried
            .map(
              (c) =>
                `- on "${c.anchor}" (commentId ${c.commentId}): ${c.text}` +
                c.replies.map((r) => `\n    reply: ${r}`).join('') +
                (c.revisit
                  ? '\n    An answer of yours does not settle this one: the user reworded, reopened or replied on it since you first got it. Address it again as it reads now.'
                  : ''),
            )
            .join('\n')
        : '';
    return {
      content: [
        {
          type: 'text',
          text: withEditedNote(
            `mdr_critique: user decided ${decided} of ${result.decisions.length} decision(s). ` +
              `Session ID: ${sessionId}.${warn}\n\n` +
              lines.join('\n') +
              commentsBlock +
              (carried.length > 0
                ? '\n\nHandle the comments above like any review comment: make the change, or reply with mdr_comment. They will not be sent to you again.'
                : '') +
              '\n\n```json\n' +
              JSON.stringify(result.decisions, null, 2) +
              '\n```\n\n' +
              "Picked options and own answers are resolved in the file; Discuss threads stay open for your reply. An own answer is the reader's final call in their words: " +
              'apply it as written and do not ask about it again. Answer each Discuss verdict after this call with mdr_ask, ' +
              'passing that decision\'s commentId and this Session ID. A reply of "Decided: <option>" there is the reader\'s final call: apply it and resolve the thread. Skipped decisions stay in the file for the reader to decide later: ' +
              'do not act on them or ask about them again.' +
              (joined === undefined
                ? ''
                : `\n\n${STILL_OPEN} to go on with it once you have acted on the answers, call ` +
                  `${goOnWith(joined, posted.origin)}.`),
            result.editedFiles,
          ),
        },
      ],
    };
  }
  if (result.status === 'reply') {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: 'mdr_critique: server returned a reply result for a deck. This is a server bug.',
        },
      ],
    };
  }
  const reasons: Record<string, string> = {
    released: 'your tool call was cancelled before the user sent the deck',
    tab_closed: 'the mdr browser tab was closed before the user sent the deck',
    cancelled: 'the user cancelled the review session',
    done_without_reply: 'the user ended the review without sending the deck',
    timeout: 'the review session timed out',
    agent_silent: 'the session was closed because nothing was posted in time',
    file_untrusted:
      'the mdr server restarted and no longer trusts the folder the deck is in, so the user cannot send it',
    send_state_lost:
      'the server lost track of whether the send was delivered across a restart, so delivery is unknown',
  };
  if (result.reason === 'send_state_lost') {
    return {
      content: [
        {
          type: 'text',
          text: withEditedNote(
            `mdr_critique: no verdicts received. Reason: ${reasons.send_state_lost}; ` +
              'do not call mdr_critique again for this deck. Re-read the file: if its markers now carry "decided", ' +
              'those are the answers the user sent; otherwise any verdicts in the file are drafts, not decisions.' +
              mayGoOn(joined, posted.origin),
            result.editedFiles,
          ),
        },
      ],
    };
  }
  return {
    content: [
      {
        type: 'text',
        text: withEditedNote(
          `mdr_critique: no verdicts received. Reason: ${reasons[result.reason] ?? result.reason}. ` +
            "Verdicts left in the file were never sent: they are the user's drafts, not decisions. Do not act on them." +
            afterNoVerdicts(result.reason, joined, posted.origin),
          result.editedFiles,
        ),
      },
    ],
  };
}
