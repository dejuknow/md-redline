import { getEffectiveStatus, isDecision, type DecisionStakes, type MdComment } from '../types';

export const STAKES_LABEL: Record<DecisionStakes, string> = {
  blocks: 'Blocks launch',
  shapes: 'Shapes scope',
  minor: 'Nice to settle',
};

export function stakesRank(s: DecisionStakes): number {
  return s === 'blocks' ? 0 : s === 'shapes' ? 1 : 2;
}

/**
 * Decision markers of a session that are still part of a pending deck.
 * Unlike selectAgentAsks, an answered decision stays selected: the deck is
 * sent as a batch, so a verdict on disk does not make the card disappear.
 */
export function selectDecisions(comments: MdComment[], sessionId: string | null): MdComment[] {
  if (!sessionId) return [];
  return comments.filter(
    (c) =>
      isDecision(c) &&
      // A legacy marker that was already sent is a record, never a live deck.
      !c.decision.sentAt &&
      c.agentInitiated === true &&
      c.expectsReply === true &&
      c.sessionId === sessionId &&
      getEffectiveStatus(c) === 'open',
  );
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
