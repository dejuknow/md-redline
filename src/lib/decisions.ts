import {
  decisionVerdict,
  getEffectiveStatus,
  isDecision,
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

/** An ended marker with something worth copying: an answer, or a Discuss still waiting. */
export function isCopyable(c: MdComment, liveIds: ReadonlySet<string> = new Set()): boolean {
  if (!isResumable(c, liveIds)) return false;
  const answer = decisionVerdict(c);
  if (!answer) return false;
  return 'discuss' in answer.verdict ? !discussAnswered(c) : true;
}
