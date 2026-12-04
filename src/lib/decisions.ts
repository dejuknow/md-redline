import {
  decisionVerdict,
  getEffectiveStatus,
  isDecision,
  verdictNeedsNote,
  type DecisionSpec,
  type DecisionStakes,
  type MdComment,
} from '../types';

export const STAKES_LABEL: Record<DecisionStakes, string> = {
  blocks: 'Blocks launch',
  shapes: 'Shapes scope',
  minor: 'Nice to settle',
};

export function stakesRank(s: DecisionStakes): number {
  return s === 'blocks' ? 0 : s === 'shapes' ? 1 : 2;
}

/**
 * The deck the server's ask describes: its question ids, in its order (stakes
 * tier, then the agent's order). A listed id whose marker is gone, or is no
 * longer a decision, is reported in `removedIds` (it is sent as skipped). A
 * decision marker the ask does not list is not part of this deck, whatever
 * its fields say: another deck on the same file, or one that already ended.
 */
export function deckMembership(
  ids: readonly string[],
  comments: MdComment[],
): { decisions: MdComment[]; removedIds: string[] } {
  const byId = new Map(comments.map((c) => [c.id, c]));
  const decisions: MdComment[] = [];
  const removedIds: string[] = [];
  for (const id of ids) {
    const marker = byId.get(id);
    if (marker && isDecision(marker)) decisions.push(marker);
    else removedIds.push(id);
  }
  return { decisions, removedIds };
}

/**
 * A decision marker left behind by an ended review: no live deck owns it
 * (`liveIds` is every id this server's pending decks list, which covers a
 * live marker whose flag was cleared), it was never sent, and it is still open.
 */
export function isResumable(
  c: MdComment,
  liveIds: ReadonlySet<string> = new Set(),
): c is MdComment & { decision: DecisionSpec } {
  return (
    isDecision(c) &&
    c.expectsReply !== true &&
    !liveIds.has(c.id) &&
    !c.decision.sentAt &&
    getEffectiveStatus(c) !== 'resolved'
  );
}

/** Ids of the resumable markers: stakes tier first, then file order. */
export function resumableIds(
  comments: readonly MdComment[],
  liveIds: ReadonlySet<string> = new Set(),
): string[] {
  return comments
    .filter((c): c is MdComment & { decision: DecisionSpec } => isResumable(c, liveIds))
    .map((c, index) => ({ id: c.id, rank: stakesRank(c.decision.stakes), index }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((e) => e.id);
}

/**
 * The marker's verdict reply is a Discuss and a later reply has no verdict and
 * did not come from the reader (`agent !== false`).
 */
export function discussAnswered(c: MdComment): boolean {
  const answer = decisionVerdict(c);
  if (!answer || !('discuss' in answer.verdict)) return false;
  const replies = c.replies ?? [];
  const at = replies.findIndex((r) => r.id === answer.replyId);
  return replies.slice(at + 1).some((r) => !r.verdict && r.agent !== false);
}

/**
 * Answered for progress: a verdict, and words where the verdict needs them.
 * An own answer or a question with no note yet is still to do.
 */
export function hasCompleteAnswer(c: MdComment): boolean {
  const v = decisionVerdict(c);
  return !!v && !(verdictNeedsNote(v.verdict) && v.note.trim().length === 0);
}

/** The reply prefix a Decide now pick writes, which the MCP handler also reads. */
export const DECIDED_REPLY_PREFIX = 'Decided:';

export type DiscussTurn = 'agent' | 'reader' | 'decided';

/**
 * Whose move it is on a sent "Ask before deciding" thread that is still open:
 * 'agent' while the reader's question (or last reply) waits for an answer,
 * 'reader' once the agent has answered and the decision is the reader's to
 * make, 'decided' once the reader's last reply made the call ("Decided: ...")
 * and the agent has yet to apply it. Counted from the last verdict reply, as
 * `decisionVerdict` reads it. null for any other comment.
 */
export function discussTurn(c: MdComment): DiscussTurn | null {
  if (c.decided?.verdict !== 'discuss' || getEffectiveStatus(c) === 'resolved') return null;
  const replies = c.replies ?? [];
  const at = replies.findLastIndex((r) => r.verdict);
  // No verdict reply: a hand-edited thread, with no question to track.
  if (at < 0) return null;
  const after = replies.slice(at + 1);
  const last = after[after.length - 1];
  if (!last) return 'agent';
  if (last.agent !== false) return 'reader';
  return last.text.trimStart().startsWith(DECIDED_REPLY_PREFIX) ? 'decided' : 'agent';
}

/** An ended marker with something worth copying: an answer, or a Discuss still waiting. */
export function isCopyable(c: MdComment, liveIds: ReadonlySet<string> = new Set()): boolean {
  if (!isResumable(c, liveIds)) return false;
  const answer = decisionVerdict(c);
  if (!answer) return false;
  return 'discuss' in answer.verdict ? !discussAnswered(c) : true;
}
