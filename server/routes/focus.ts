import { randomUUID } from 'crypto';
import type { Hono } from 'hono';
import type {
  AskQuestion,
  AskReservation,
  DecidedDecision,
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
import {
  decisionVerdict,
  verdictLabel,
  isDecision,
  type DecisionSpec,
  type DecisionStakes,
  type MdComment,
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
>;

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
    if ('discuss' in v.verdict) {
      return { commentId: q.commentId, question: q.text, verdict: { discuss: true }, ...note };
    }
    const label = verdictLabel(v.verdict, marker.decision) ?? '';
    const suggested = marker.decision.suggested;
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

    // Take the ask slot before writing, so a 409 never leaves markers behind
    // and a racing ask cannot slip in between the write and the registration.
    const reservation = reviewSessions.reserveAsk(id);
    if (!reservation) {
      return c.json(
        { error: 'a previous ask or deck is still pending; send or end the current deck first' },
        409,
      );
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
      let superseded = 0;
      let closedFirst = false;
      try {
        await transformFile(filePath, (current) => {
          // The transform may be the only code that sees the file under its
          // lock, so every per-run result is reset here.
          warnings.length = 0;
          failed.length = 0;
          questions.length = 0;
          inserted.length = 0;
          superseded = 0;
          const clean = parseComments(current).cleanMarkdown;
          const plain = stripInlineFormatting(clean).plain;
          // Decisions left by an earlier deck that nothing is waiting on are
          // swept in the same write as the new deck, so a failed post removes
          // nothing. Liveness is read here, under the lock.
          const live = reviewSessions.liveAskCommentIds();
          let next = transformCommentMarkers(current, (cm) => {
            if (!cm?.id || !cm.decision || typeof cm.decision !== 'object') return { type: 'keep' };
            if (live.has(cm.id) || decisionVerdict(cm) || cm.decision.sentAt)
              return { type: 'keep' };
            superseded++;
            if ((cm.replies ?? []).length === 0) return { type: 'remove' };
            // A thread someone replied on stays, as an ordinary comment.
            const rest = { ...cm };
            delete rest.decision;
            delete rest.expectsReply;
            return { type: 'replace', comment: rest };
          });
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
          // The last check before the write: a close that won until now wins,
          // and nothing is written. From here a close waits for the commit.
          reservation.declareMarkers(inserted);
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
      if (superseded > 0)
        warnings.push(`removed ${superseded} unanswered decisions from an earlier deck`);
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
      return c.json({ askId, commentIds: inserted, warnings, superseded }, 201);
    }
  });

  app.post('/api/review-sessions/:id/decisions/send', async (c) => {
    const id = c.req.param('id');
    if (!reviewSessions.getSession(id)) return c.json({ error: 'Session not found' }, 404);
    const ask = reviewSessions.getPendingAsks(id).find((a) => a.kind === 'focus');
    if (!ask) return c.json({ error: 'No pending deck' }, 404);
    const filePath = ask.questions[0].filePath;

    let decisions: DecidedDecision[] = [];
    try {
      // Read and clear under one lock so a verdict written between the read
      // and the clear cannot be reported one way and stored another.
      const { original, updated } = await transformFile(filePath, (current) => {
        decisions = buildDecidedResult(ask.questions, parseComments(current).comments);
        const ids = new Set(ask.questions.map((q) => q.commentId));
        // Stamp sentAt as the flag clears: every other way a deck ends also
        // clears expectsReply, so this is what lets the rail say "Sent"
        // rather than "the review ended first".
        const sentAt = new Date().toISOString();
        return transformCommentMarkers(current, (cm) => {
          if (!cm?.id || !ids.has(cm.id) || !cm.expectsReply) return { type: 'keep' };
          const cleared = { ...cm };
          delete cleared.expectsReply;
          if (cleared.decision && typeof cleared.decision === 'object') {
            cleared.decision = { ...cleared.decision, sentAt };
          }
          return { type: 'replace', comment: cleared };
        });
      });
      if (updated !== null && updated !== original) notifyFileChanged(filePath);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'read failed';
      return c.json({ error: `could not read the deck: ${msg}` }, 500);
    }
    if (!reviewSessions.resolveDecisions(id, ask.askId, decisions)) {
      return c.json({ error: 'deck already resolved' }, 409);
    }
    const skipped = decisions.filter((d) => 'skipped' in d.verdict).length;
    console.log(
      `[focus] deck ${ask.askId} sent: ${decisions.length - skipped} decided, ${skipped} skipped`,
    );
    return c.json({ ok: true, decided: decisions.length - skipped, skipped });
  });
}
