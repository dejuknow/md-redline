import { randomUUID } from 'crypto';
import type { Hono } from 'hono';
import type { AskQuestion, ReviewSessionStore } from '../review-sessions';
import type { ReviewSessionRoutesDeps } from './review-sessions';
import { insertComment, parseComments, removeComment } from '../../src/lib/comment-parser';
import type { DecisionSpec, DecisionStakes } from '../../src/types';

const MAX_DECISIONS = 30;
const MAX_TEXT = 64 * 1024;
const MAX_ANCHOR = 8 * 1024;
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
  cites?: Array<{ anchor: string; note?: string }>;
}

type Deps = Pick<
  ReviewSessionRoutesDeps,
  'resolveAndValidate' | 'readFileText' | 'transformFile' | 'notifyFileChanged'
>;

function str(v: unknown, max = MAX_TEXT): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= max;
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
    if (typeof o !== 'object' || o === null || !str(o.label))
      return `${p}.options[${j}].label must be a non-empty string`;
    if (o.detail !== undefined && typeof o.detail !== 'string')
      return `${p}.options[${j}].detail must be a string if present`;
    options.push(o.detail ? { label: o.label, detail: o.detail as string } : { label: o.label });
  }
  if (
    d.suggested !== undefined &&
    (!Number.isInteger(d.suggested) ||
      (d.suggested as number) < 0 ||
      (d.suggested as number) >= options.length)
  )
    return `${p}.suggested must index an option`;
  let cites: FocusDecisionBody['cites'];
  if (d.cites !== undefined) {
    if (!Array.isArray(d.cites)) return `${p}.cites must be an array if present`;
    cites = [];
    for (let j = 0; j < d.cites.length; j++) {
      const c = d.cites[j] as Record<string, unknown>;
      if (typeof c !== 'object' || c === null || !str(c.anchor, MAX_ANCHOR))
        return `${p}.cites[${j}].anchor must be a non-empty string`;
      if (c.note !== undefined && typeof c.note !== 'string')
        return `${p}.cites[${j}].note must be a string if present`;
      cites.push(c.note ? { anchor: c.anchor, note: c.note as string } : { anchor: c.anchor });
    }
  }
  for (const k of ['contextBefore', 'contextAfter'] as const) {
    if (d[k] !== undefined && typeof d[k] !== 'string')
      return `${p}.${k} must be a string if present`;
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
    cites,
  };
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
    const author =
      typeof body.author === 'string' && body.author.trim().length > 0
        ? body.author.trim()
        : 'Agent';

    // A path this endpoint cannot even resolve is, from the caller's point of
    // view, indistinguishable from one that resolves fine but is not in the
    // session: either way the deck cannot be written. Collapse both into one
    // message rather than leaking resolveAndValidate's internal wording.
    let filePath: string;
    try {
      filePath = await resolveAndValidate(body.filePath);
    } catch {
      return c.json({ error: 'filePath not part of this session' }, 400);
    }
    if (!session.filePaths.includes(filePath))
      return c.json({ error: 'filePath not part of this session' }, 400);

    // Refuse before writing so a 409 never leaves markers behind.
    if (reviewSessions.getPendingAsks(id).length > 0) {
      return c.json(
        { error: 'a previous ask or deck is still pending; send or end the current deck first' },
        409,
      );
    }

    // Deck order: stakes tier, then the agent's order within a tier.
    const ordered = decisions
      .map((d, i) => ({ d, i, rank: STAKES.indexOf(d.stakes) }))
      .sort((a, b) => a.rank - b.rank || a.i - b.i);

    const warnings: string[] = [];
    const failed: number[] = [];
    const questions: AskQuestion[] = [];
    const inserted: string[] = [];
    try {
      await transformFile(filePath, (current) => {
        const clean = parseComments(current).cleanMarkdown;
        let next = current;
        for (const { d, i } of ordered) {
          const cites = (d.cites ?? []).filter((cite, j) => {
            const ok = clean.includes(cite.anchor);
            if (!ok)
              warnings.push(`decisions[${i}].cites[${j}]: anchor not found: "${cite.anchor}"`);
            return ok;
          });
          const decision: DecisionSpec = {
            why: d.why,
            stakes: d.stakes,
            options: d.options,
            ...(d.suggested !== undefined ? { suggested: d.suggested } : {}),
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
        return failed.length > 0 ? null : next;
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'write failed';
      return c.json({ error: `focus deck write failed: ${msg}` }, 500);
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
      askId = reviewSessions.addAsk(id, questions, 'focus').askId;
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
    return c.json({ askId, commentIds: inserted, warnings }, 201);
  });
}
