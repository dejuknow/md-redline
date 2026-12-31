import { randomUUID } from 'crypto';
import type { Hono } from 'hono';
import type {
  AskQuestion,
  AskReservation,
  CarriedComment,
  DecidedDecision,
  DecidedResult,
  PendingAsk,
  ReviewSession,
  ReviewSessionStore,
} from '../review-sessions';
import type { ReviewSessionRoutesDeps } from './review-sessions';
import {
  insertComment,
  parseComments,
  removeComment,
  stripInlineFormatting,
  transformCommentMarkers,
} from '../../src/lib/comment-parser';
import { compactSentDecisions } from '../../src/lib/decision-records';
import {
  againKeysById,
  isAgentReply,
  isCommentSent,
  replyKey,
  sentInSession,
  standingKeys,
} from '../../src/lib/answered-comments';
import {
  decisionVerdict,
  getEffectiveStatus,
  verdictLabel,
  verdictNeedsNote,
  isDecision,
  type DecisionSpec,
  type DecisionStakes,
  type MdComment,
  type Verdict,
} from '../../src/types';

const MAX_DECISIONS = 30;
const MAX_TEXT = 64 * 1024;
const MAX_ANCHOR = 8 * 1024;
const MAX_CONTEXT = 8 * 1024;
const MAX_AUTHOR = 64;
const MAX_CITES = 5;
const STAKES: DecisionStakes[] = ['blocks', 'shapes', 'minor'];

export interface FocusDecisionBody {
  anchor: string;
  contextBefore?: string;
  contextAfter?: string;
  question: string;
  why: string;
  stakes: DecisionStakes;
  options: Array<{ label: string; detail?: string }>;
  suggested?: number;
  /** Trimmed; present exactly when `suggested` is. */
  unless?: string;
  cites?: Array<{ anchor: string; note?: string }>;
}

type Deps = Pick<
  ReviewSessionRoutesDeps,
  'resolveAndValidate' | 'readFileText' | 'transformFile' | 'notifyFileChanged'
> & {
  /** The "Critique (beta)" setting, read fresh on each deck post. */
  isFocusEnabled: () => Promise<boolean>;
  /** The largest file the server will open: a deck may not push a file past it. */
  maxFileBytes: number;
};

function str(v: unknown, max = MAX_TEXT): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= max;
}

/** Length-only cap for an optional field already known to be a string, mirroring validate.ts. */
function bounded(field: string, value: string, max: number): string | null {
  return value.length > max
    ? `${field} exceeds maximum length of ${max} chars (got ${value.length})`
    : null;
}

/** Shape check with the field path in the message, mirroring validate.ts. */
export function validateDecisionBody(raw: unknown, i: number): FocusDecisionBody | string {
  const p = `decisions[${i}]`;
  if (typeof raw !== 'object' || raw === null) return `${p} must be an object`;
  const d = raw as Record<string, unknown>;
  if (!str(d.anchor, MAX_ANCHOR)) return `${p}.anchor must be a non-empty string`;
  if (!str(d.question)) return `${p}.question must be a non-empty string`;
  if (!str(d.why)) return `${p}.why must be a non-empty string`;
  if (!STAKES.includes(d.stakes as DecisionStakes))
    return `${p}.stakes must be one of blocks, shapes, minor`;
  if (!Array.isArray(d.options) || d.options.length < 2 || d.options.length > 4)
    return `${p}.options must have 2 to 4 entries`;
  const options: FocusDecisionBody['options'] = [];
  for (let j = 0; j < d.options.length; j++) {
    const o = d.options[j] as Record<string, unknown>;
    if (typeof o !== 'object' || o === null || !str(o.label, MAX_CONTEXT))
      return `${p}.options[${j}].label must be a non-empty string`;
    if (o.detail !== undefined) {
      if (typeof o.detail !== 'string')
        return `${p}.options[${j}].detail must be a string if present`;
      const detailTooLong = bounded(`${p}.options[${j}].detail`, o.detail, MAX_CONTEXT);
      if (detailTooLong) return detailTooLong;
    }
    options.push(o.detail ? { label: o.label, detail: o.detail as string } : { label: o.label });
  }
  if (
    d.suggested !== undefined &&
    (!Number.isInteger(d.suggested) ||
      (d.suggested as number) < 0 ||
      (d.suggested as number) >= options.length)
  )
    return `${p}.suggested must index an option`;
  let unless: string | undefined;
  if (d.suggested !== undefined || d.unless !== undefined) {
    if (d.unless !== undefined && typeof d.unless !== 'string')
      return `${p}.unless must be a string if present`;
    const trimmed = typeof d.unless === 'string' ? d.unless.trim() : '';
    if (d.suggested !== undefined && trimmed.length === 0)
      return `${p}.unless is required when suggested is set`;
    const unlessTooLong = bounded(`${p}.unless`, trimmed, MAX_CONTEXT);
    if (unlessTooLong) return unlessTooLong;
    // An unless with nothing suggested has nothing to qualify, so it is dropped.
    if (d.suggested !== undefined) unless = trimmed;
  }
  let cites: FocusDecisionBody['cites'];
  if (d.cites !== undefined) {
    if (!Array.isArray(d.cites)) return `${p}.cites must be an array if present`;
    if (d.cites.length > MAX_CITES) return `${p}.cites must have at most ${MAX_CITES} entries`;
    cites = [];
    for (let j = 0; j < d.cites.length; j++) {
      const c = d.cites[j] as Record<string, unknown>;
      if (typeof c !== 'object' || c === null || !str(c.anchor, MAX_ANCHOR))
        return `${p}.cites[${j}].anchor must be a non-empty string`;
      if (c.note !== undefined) {
        if (typeof c.note !== 'string') return `${p}.cites[${j}].note must be a string if present`;
        const noteTooLong = bounded(`${p}.cites[${j}].note`, c.note, MAX_CONTEXT);
        if (noteTooLong) return noteTooLong;
      }
      cites.push(c.note ? { anchor: c.anchor, note: c.note as string } : { anchor: c.anchor });
    }
  }
  for (const k of ['contextBefore', 'contextAfter'] as const) {
    const v = d[k];
    if (v !== undefined) {
      if (typeof v !== 'string') return `${p}.${k} must be a string if present`;
      const tooLong = bounded(`${p}.${k}`, v, MAX_CONTEXT);
      if (tooLong) return tooLong;
    }
  }
  return {
    anchor: d.anchor,
    contextBefore: d.contextBefore as string | undefined,
    contextAfter: d.contextAfter as string | undefined,
    question: d.question,
    why: d.why,
    stakes: d.stakes as DecisionStakes,
    options,
    suggested: d.suggested as number | undefined,
    unless,
    cites,
  };
}

/** Pure: the decided result for a deck, read off the markers on disk. */
export function buildDecidedResult(
  questions: AskQuestion[],
  comments: MdComment[],
): DecidedDecision[] {
  return questions.map((q) => {
    const marker = comments.find((c) => c.id === q.commentId);
    if (!marker || !isDecision(marker)) {
      return {
        commentId: q.commentId,
        question: q.text,
        verdict: { skipped: true, reason: 'removed' },
      };
    }
    const v = decisionVerdict(marker);
    if (!v) return { commentId: q.commentId, question: q.text, verdict: { skipped: true } };
    const note = v.note.trim().length > 0 ? { note: v.note } : {};
    const suggested = marker.decision.suggested;
    if ('discuss' in v.verdict) {
      return { commentId: q.commentId, question: q.text, verdict: { discuss: true }, ...note };
    }
    if ('own' in v.verdict) {
      return {
        commentId: q.commentId,
        question: q.text,
        verdict: { own: true },
        ...note,
        // The reader wrote their own answer instead of any option, the
        // suggested one included.
        ...(suggested !== undefined ? { matchesSuggestion: false } : {}),
      };
    }
    const label = verdictLabel(v.verdict, marker.decision) ?? '';
    return {
      commentId: q.commentId,
      question: q.text,
      verdict: { option: v.verdict.option, label },
      ...note,
      ...(suggested !== undefined ? { matchesSuggestion: v.verdict.option === suggested } : {}),
    };
  });
}

export function registerFocusRoutes(
  app: Hono,
  reviewSessions: ReviewSessionStore,
  deps: Deps,
): void {
  const { resolveAndValidate, transformFile, notifyFileChanged } = deps;

  app.post('/api/review-sessions/:id/focus', async (c) => {
    if (!(await deps.isFocusEnabled()))
      return c.json(
        {
          error: 'Critique is off. Turn on "Critique (beta)" in md-redline settings.',
        },
        403,
      );
    const id = c.req.param('id');
    const session = reviewSessions.getSession(id);
    if (!session) return c.json({ error: 'Session not found' }, 404);
    if (session.status !== 'open')
      return c.json({ error: 'session not found or already finished' }, 409);

    let body: { filePath?: unknown; decisions?: unknown; author?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }
    if (typeof body.filePath !== 'string' || body.filePath.length === 0)
      return c.json({ error: 'filePath must be a non-empty string' }, 400);
    if (
      !Array.isArray(body.decisions) ||
      body.decisions.length < 1 ||
      body.decisions.length > MAX_DECISIONS
    )
      return c.json({ error: `decisions must have 1 to ${MAX_DECISIONS} entries` }, 400);
    const decisions: FocusDecisionBody[] = [];
    for (let i = 0; i < body.decisions.length; i++) {
      const v = validateDecisionBody(body.decisions[i], i);
      if (typeof v === 'string') return c.json({ error: v }, 400);
      decisions.push(v);
    }
    // Trim, then cap: the author lands in every marker this call writes, so
    // an overlong one is cut to fit rather than refused.
    const author =
      typeof body.author === 'string' && body.author.trim().length > 0
        ? body.author.trim().slice(0, MAX_AUTHOR)
        : 'Agent';

    let filePath: string;
    try {
      filePath = await resolveAndValidate(body.filePath);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'invalid path' }, 400);
    }
    if (!session.filePaths.includes(filePath))
      return c.json({ error: 'filePath not part of this session' }, 400);

    await reviewSessions.persistBeforeAsking();
    // Take the ask slot before writing, so a 409 never leaves markers behind
    // and a racing ask cannot slip in between the write and the registration.
    const reservation = reviewSessions.reserveAsk(id);
    if (!reservation) {
      // It can end while the request was read and the sessions were saved.
      if (reviewSessions.getSession(id)?.status !== 'open')
        return c.json({ error: 'session not found or already finished' }, 409);
      return c.json({ error: pendingAskError(reviewSessions.getPendingAsks(id)[0]?.kind) }, 409);
    }
    try {
      return await postDeck(reservation);
    } finally {
      reservation.release();
    }

    async function postDeck(reservation: AskReservation) {
      // Deck order: stakes tier, then the agent's order within a tier.
      const ordered = decisions
        .map((d, i) => ({ d, i, rank: STAKES.indexOf(d.stakes) }))
        .sort((a, b) => a.rank - b.rank || a.i - b.i);

      const warnings: string[] = [];
      const failed: number[] = [];
      const questions: AskQuestion[] = [];
      const inserted: string[] = [];
      let closedFirst = false;
      let tooLarge = 0;
      try {
        await transformFile(filePath, (current) => {
          // The transform may be the only code that sees the file under its
          // lock, so every per-run result is reset here.
          warnings.length = 0;
          failed.length = 0;
          questions.length = 0;
          inserted.length = 0;
          closedFirst = false;
          tooLarge = 0;
          const clean = parseComments(current).cleanMarkdown;
          const plain = stripInlineFormatting(clean).plain;
          // Markers from earlier decks are left as they are, so the reader can
          // resume them later.
          let next = current;
          for (const { d, i } of ordered) {
            const cites = (d.cites ?? []).filter((cite, j) => {
              const ok = clean.includes(cite.anchor) || plain.includes(cite.anchor);
              if (!ok)
                warnings.push(`decisions[${i}].cites[${j}]: anchor not found: "${cite.anchor}"`);
              return ok;
            });
            const decision: DecisionSpec = {
              why: d.why,
              stakes: d.stakes,
              options: d.options,
              ...(d.suggested !== undefined ? { suggested: d.suggested, unless: d.unless } : {}),
              ...(cites.length > 0 ? { cites } : {}),
            };
            const commentId = `cmt_${randomUUID()}`;
            const before = next;
            next = insertComment(
              next,
              d.anchor,
              d.question,
              author,
              d.contextBefore,
              d.contextAfter,
              undefined,
              commentId,
              { agentInitiated: true, expectsReply: true, sessionId: id, decision },
            );
            if (next === before) {
              failed.push(i);
              continue;
            }
            inserted.push(commentId);
            questions.push({
              commentId,
              filePath,
              anchor: d.anchor,
              text: d.question,
              contextBefore: d.contextBefore,
              contextAfter: d.contextAfter,
            });
          }
          // One file, so "no partial decks" is a single null: nothing is written.
          if (failed.length > 0) return null;
          // A deck that pushes the file past what the server opens would leave
          // the reader a file they can no longer load, so nothing is written.
          const size = Buffer.byteLength(next, 'utf8');
          if (size > deps.maxFileBytes) {
            tooLarge = size;
            return null;
          }
          // The last check before the write: a close that won until now wins,
          // and nothing is written. From here a close waits for the commit.
          if (!reservation.beginWrite()) {
            closedFirst = true;
            return null;
          }
          return next;
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'write failed';
        return c.json({ error: `focus deck write failed: ${msg}` }, 500);
      }
      if (closedFirst) {
        return c.json({ error: 'session not found or already finished' }, 409);
      }
      if (tooLarge > 0) {
        return c.json(
          {
            error: `the deck would make the file too large to open (${tooLarge} bytes; limit ${deps.maxFileBytes})`,
          },
          413,
        );
      }
      if (failed.length > 0) {
        const first = decisions[failed[0]];
        return c.json(
          {
            error: `decisions[${failed[0]}]: anchor not found: "${first.anchor.slice(0, 60)}"`,
            failedDecisions: failed,
          },
          400,
        );
      }
      notifyFileChanged(filePath);
      reviewSessions.recordAgentComments(id, questions.length);

      let askId: string;
      try {
        askId = reservation.commit(questions, 'focus').askId;
      } catch (err) {
        // Lost the race with another ask: take the markers back out.
        reviewSessions.unrecordAgentComments(id, questions.length);
        try {
          await transformFile(filePath, (current) => {
            let next = current;
            for (const cid of inserted) next = removeComment(next, cid);
            return next;
          });
          notifyFileChanged(filePath);
        } catch (rollbackErr) {
          console.error(`[focus] rollback failed for ${filePath}:`, rollbackErr);
        }
        return c.json({ error: err instanceof Error ? err.message : 'addAsk failed' }, 409);
      }
      // Name the session after the agent only once the deck is written and its
      // ask registered, as /agent-comments does, so a rolled-back deck cannot
      // lock in its name. The banner reads the name from the session.
      reviewSessions.recordAgentAuthor(id, author);
      return c.json(
        { askId, commentIds: inserted, warnings, superseded: 0, origin: session?.origin },
        201,
      );
    }
  });

  app.post('/api/review-sessions/:id/decisions/send', async (c) => {
    const id = c.req.param('id');
    const session = reviewSessions.getSession(id);
    if (!session) return c.json({ error: 'Session not found' }, 404);
    let body: { askId?: unknown; expected?: unknown; again?: unknown; retry?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }
    if (typeof body.askId !== 'string' || body.askId.length === 0)
      return c.json({ error: 'askId must be a non-empty string' }, 400);
    const askId = body.askId;
    const again = parseAgain(body.again);
    if (!again) return c.json({ error: 'again must be an array of strings' }, 400);

    // A repeat of a send that already went out answers with its counts.
    const settled = reviewSessions.getSettledAsk(id, askId);
    if (settled?.status === 'decided') return c.json({ ok: true, ...deckCounts(settled) });
    const ask = reviewSessions
      .getPendingAsks(id)
      .find((a) => a.askId === askId && a.kind === 'focus');
    if (!ask) return c.json({ error: 'that deck is no longer pending' }, 409);
    if (reviewSessions.isSending(askId))
      return c.json({ error: 'that deck is already being sent', retry: true }, 409);

    const expected = parseExpected(body.expected, ask);
    if (typeof expected === 'string') return c.json({ error: expected }, 400);

    if (!reviewSessions.beginSend(id, askId))
      return c.json({ error: 'that deck is no longer pending' }, 409);
    // From here every way out settles or cancels the send, which also lets a
    // close that waited on it run.
    const filePath = ask.questions[0].filePath;
    const questionIds = ask.questions.map((q) => q.commentId);
    // A release that arrived during the send ends the deck now; its markers
    // stop asking, as the release route would have done.
    const cancelSend = async () => {
      const released = reviewSessions.cancelSend(askId);
      if (released) await clearExpectsReply(filePath, questionIds);
    };
    let mismatch = false;
    let wrote = false;
    try {
      const { original, updated } = await transformFile(filePath, async (current) => {
        mismatch = false;
        const comments = parseComments(current).comments;
        // What the reader sent must be what is on disk, card by card: a save
        // still in flight, or an answer from another tab, means the reader
        // did not see what would be delivered.
        if (!matchesDisk(expected, comments)) {
          mismatch = true;
          return null;
        }
        const sentAt = new Date().toISOString();
        const carried = carriedComments(comments, ask, session.id, reviewSessions, again);
        const result: DecidedResult = {
          status: 'decided',
          decisions: buildDecidedResult(ask.questions, comments),
          comments: carried.comments,
        };
        const compacted = compactSentDecisions(current, questionIds, sentAt);
        // Saved before the file changes, so a restart in between replays
        // exactly this result, or finds the file untouched and offers the deck
        // again. A failed save rejects: nothing is written.
        reviewSessions.recordSendResult(askId, {
          result,
          sentAt,
          sentCommentIds: carried.commentIds,
          sentReplyIds: [...carried.keys, ...verdictReplyKeys(compacted, questionIds)],
        });
        await reviewSessions.persistNow();
        return compacted;
      });
      wrote = updated !== null && updated !== original;
    } catch (err) {
      await cancelSend();
      const msg = err instanceof Error ? err.message : 'write failed';
      console.warn(`[focus] deck ${askId} send failed: ${msg}`);
      return c.json({ error: `could not send the deck: ${msg}` }, 500);
    }
    if (mismatch) {
      await cancelSend();
      // The client flushes its saves before each attempt, so a mismatch on
      // its one resend is not a save in flight: the file changed elsewhere.
      if (body.retry === true)
        return c.json(
          { error: 'your answers changed in another window. Reopen the deck and send again.' },
          409,
        );
      return c.json({ error: 'answers still saving', retry: true }, 409);
    }
    if (wrote) notifyFileChanged(filePath);
    const result = reviewSessions.settleSend(askId);
    if (!result) return c.json({ error: 'that deck is no longer pending' }, 409);
    const counts = deckCounts(result);
    console.log(`[focus] deck ${askId} sent: ${counts.decided} decided, ${counts.skipped} skipped`);
    return c.json({ ok: true, ...counts });
  });

  /** Clear `expectsReply` on these markers (kept, as a record). Best effort. */
  async function clearExpectsReply(filePath: string, commentIds: string[]): Promise<void> {
    const ids = new Set(commentIds);
    try {
      const { original, updated } = await transformFile(filePath, (current) =>
        transformCommentMarkers(current, (cm) => {
          if (!cm?.id || !ids.has(cm.id) || !cm.expectsReply) return { type: 'keep' };
          const cleared = { ...cm };
          delete cleared.expectsReply;
          return { type: 'replace', comment: cleared };
        }),
      );
      if (updated !== null && updated !== original) notifyFileChanged(filePath);
    } catch (err) {
      console.warn(`[focus] could not clear expectsReply in ${filePath}:`, err);
    }
  }
}

/** Why a review can't take a deck now, and what its agent can do about it. */
function pendingAskError(kind: PendingAsk['kind'] | undefined): string {
  if (kind === 'ask')
    return (
      "a question asked with mdr_ask is still waiting for the user's answer in this review, " +
      'which takes one question or deck at a time. Post the deck once it is answered'
    );
  if (kind === 'focus')
    return (
      'an earlier deck is still waiting for the user to send it in this review, which takes one ' +
      'question or deck at a time. Post this one once that is sent or ended'
    );
  return 'something else is being posted to this review; try again in a moment';
}

/** The replies a sent deck's verdicts now read as, by `replyKey`: the agent has them. */
function verdictReplyKeys(compacted: string, questionIds: readonly string[]): string[] {
  const ids = new Set(questionIds);
  return parseComments(compacted).comments.flatMap((c) => {
    const last = ids.has(c.id) && c.decided ? c.replies?.[c.replies.length - 1] : undefined;
    return last ? [replyKey(last)] : [];
  });
}

function deckCounts(result: DecidedResult): { decided: number; skipped: number } {
  const skipped = result.decisions.filter((d) => 'skipped' in d.verdict).length;
  return { decided: result.decisions.length - skipped, skipped };
}

/** The optional `again` body field: the comments the reader wants looked at again (`againKey`), by id. */
function parseAgain(raw: unknown): Map<string, string> | null {
  if (raw === undefined) return new Map();
  if (!Array.isArray(raw) || raw.some((key) => typeof key !== 'string')) return null;
  return againKeysById(raw as string[]);
}

interface ExpectedAnswer {
  commentId: string;
  verdict: Verdict | null;
  note: string;
}

function parseVerdict(v: unknown): Verdict | null | undefined {
  if (v === null) return null;
  if (typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  if (o.discuss === true && o.option === undefined && o.own === undefined) return { discuss: true };
  if (o.own === true && o.option === undefined && o.discuss === undefined) return { own: true };
  if (Number.isInteger(o.option) && (o.option as number) >= 0) {
    if (o.label !== undefined && typeof o.label !== 'string') return undefined;
    return { option: o.option as number, label: (o.label as string | undefined) ?? '' };
  }
  return undefined;
}

/**
 * The reader's complete answer map for the deck: exactly one entry per
 * question, `verdict: null` for a card they saw unanswered.
 */
function parseExpected(raw: unknown, ask: PendingAsk): ExpectedAnswer[] | string {
  if (!Array.isArray(raw)) return 'expected must be an array';
  const ids = new Set(ask.questions.map((q) => q.commentId));
  const seen = new Set<string>();
  const out: ExpectedAnswer[] = [];
  for (let i = 0; i < raw.length; i++) {
    const e = raw[i] as Record<string, unknown> | null;
    if (typeof e !== 'object' || e === null || typeof e.commentId !== 'string')
      return `expected[${i}].commentId must be a string`;
    if (!ids.has(e.commentId)) return `expected[${i}]: unknown commentId ${e.commentId}`;
    if (seen.has(e.commentId)) return `expected[${i}]: duplicate commentId ${e.commentId}`;
    seen.add(e.commentId);
    const verdict = parseVerdict(e.verdict);
    if (verdict === undefined) return `expected[${i}].verdict must be a verdict or null`;
    if (e.note !== undefined && typeof e.note !== 'string')
      return `expected[${i}].note must be a string`;
    const note = (e.note as string | undefined) ?? '';
    // Discuss and an own answer are their note: without one the agent gets
    // a verdict that says nothing.
    if (verdict !== null && verdictNeedsNote(verdict) && note.trim().length === 0)
      return 'every Discuss and own answer needs a note';
    out.push({ commentId: e.commentId, verdict, note });
  }
  for (const id of ids) if (!seen.has(id)) return `expected is missing commentId ${id}`;
  if (out.every((e) => e.verdict === null)) return 'nothing to send';
  return out;
}

/**
 * Every expected answer equals the marker on disk: verdict kind, option
 * index, the label the reader picked and the trimmed note. A card expected
 * unanswered must have no verdict on disk. A missing or malformed marker
 * has no verdict.
 */
function matchesDisk(expected: ExpectedAnswer[], comments: MdComment[]): boolean {
  return expected.every((e) => {
    const marker = comments.find((c) => c.id === e.commentId);
    const disk = marker && isDecision(marker) ? decisionVerdict(marker) : null;
    if (e.verdict === null || disk === null) return e.verdict === null && disk === null;
    if (e.note.trim() !== disk.note.trim()) return false;
    if ('discuss' in e.verdict || 'discuss' in disk.verdict)
      return 'discuss' in e.verdict && 'discuss' in disk.verdict;
    if ('own' in e.verdict || 'own' in disk.verdict)
      return 'own' in e.verdict && 'own' in disk.verdict;
    const spec = (marker as MdComment & { decision: DecisionSpec }).decision;
    return (
      e.verdict.option === disk.verdict.option &&
      verdictLabel(e.verdict, spec) === verdictLabel(disk.verdict, spec)
    );
  });
}

/**
 * Comments the reader left in the deck's file while the deck was live, so
 * they reach the agent with it: open, top-level, not the agent's, not a
 * decision, written at or after the deck was posted, and not already sent.
 * Also returns what to mark sent for them: the ids, and how they stand
 * (`standingKeys`). Only the page knows which the reader wants looked at
 * `again`.
 */
function carriedComments(
  comments: MdComment[],
  ask: PendingAsk,
  sessionId: string,
  store: ReviewSessionStore,
  again: ReadonlyMap<string, string>,
): { comments: CarriedComment[]; commentIds: string[]; keys: string[] } {
  const session: ReviewSession | undefined = store.getSession(sessionId);
  // Another open session on this file may have been the one the reader meant
  // these comments for: they stay for its ordinary Send.
  const deckFile = ask.questions[0]?.filePath;
  const otherOpen = store
    .listOpenSessions()
    .some((s) => s.id !== sessionId && deckFile !== undefined && s.filePaths.includes(deckFile));
  if (otherOpen) return { comments: [], commentIds: [], keys: [] };
  const since = Date.parse(ask.createdAt);
  const sent = sentInSession(session ?? { sentCommentIds: [] });
  const standing = standingKeys(comments, deckFile ?? '', (c) => again.get(c.id) ?? null);
  const out: CarriedComment[] = [];
  const keys: string[] = [];
  for (const c of comments) {
    if (c.agentInitiated === true || c.decision !== undefined || c.decided !== undefined) continue;
    if (getEffectiveStatus(c) !== 'open') continue;
    const at = Date.parse(c.timestamp);
    if (!Number.isFinite(at) || !Number.isFinite(since) || at < since) continue;
    if (isCommentSent(c.id, [sent], standing)) continue;
    out.push({
      commentId: c.id,
      anchor: c.anchor,
      text: c.text,
      replies: (c.replies ?? [])
        .filter((r) => !isAgentReply(r, c.author))
        .map((r) => (typeof r.text === 'string' ? r.text : '')),
    });
    keys.push(...(standing.get(c.id) ?? []));
  }
  const commentIds = out.map((c) => c.commentId);
  const revisit = new Set(store.revisitWithDeck(sessionId, commentIds, keys));
  return {
    comments: out.map((c) => (revisit.has(c.commentId) ? { ...c, revisit: true } : c)),
    commentIds,
    keys,
  };
}

/**
 * After a restart, settle or reopen each deck whose send had stored its
 * result. The file decides: if any of the deck's markers carries `decided`,
 * the write happened and the stored result is delivered as is; otherwise the
 * write never landed and the deck is pending again. A file that cannot be
 * read decides nothing: a deck with a stored result ends as no_reply
 * `send_state_lost` rather than being reopened. Nothing is rebuilt from
 * the markers. A deck written as sent with no stored result (which the
 * durable save before the write should prevent) ends as no_reply
 * `send_state_lost` rather than staying pending and unsendable.
 *
 * A deck whose file is not read yet when `waitFor` stops waiting is settled
 * once it is. `settling` gives a deck the agent let go of in between, whose
 * markers still ask.
 */
export async function reconcileRestoredSends(
  store: ReviewSessionStore,
  readFileText: (path: string) => Promise<string>,
  waitFor: (path: string, settling: Promise<PendingAsk | null>) => Promise<unknown> = (_, s) => s,
): Promise<void> {
  for (const ask of store.listPendingAsks()) {
    if (ask.kind !== 'focus') continue;
    // One the restart cut short; it goes on being sent (see restoreState).
    const stored = store.getSendRecord(ask.askId) !== null;
    const settling = reconcileRestoredSend(store, ask, stored, readFileText);
    await waitFor(ask.questions[0].filePath, settling).catch(() => {});
  }
}

async function reconcileRestoredSend(
  store: ReviewSessionStore,
  ask: PendingAsk,
  stored: boolean,
  readFileText: (path: string) => Promise<string>,
): Promise<PendingAsk | null> {
  const ids = new Set(ask.questions.map((q) => q.commentId));
  let written = false;
  let readOk = false;
  try {
    const comments = parseComments(await readFileText(ask.questions[0].filePath)).comments;
    written = comments.some((c) => ids.has(c.id) && c.decided !== undefined);
    readOk = true;
  } catch (err) {
    console.warn(`[focus] could not read the deck file for ${ask.askId} on restore:`, err);
  }
  // The file answered late, and the reader is sending the deck by now.
  if (!stored && store.isSending(ask.askId)) return null;
  if (stored) {
    if (!readOk) {
      // The file could not be read, so whether the write landed is unknown.
      // Reopening could resend over a compacted file (409 forever) and lose
      // the exact result, so end the ask as delivery unknown instead.
      store.endLostSend(ask.askId);
    } else if (written) store.settleSend(ask.askId);
    else return store.cancelSend(ask.askId);
  } else if (written && store.endLostSend(ask.askId)) {
    // Written as sent with no result saved: it cannot be replayed, and left
    // pending it could never be sent again (its cards are no longer
    // decisions). It has ended, so the agent learns delivery is unknown.
    console.warn(`[focus] deck ${ask.askId} was written but its result was not saved`);
  }
  return null;
}
