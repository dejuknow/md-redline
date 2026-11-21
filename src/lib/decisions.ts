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
 * Deck order comes from the server's pending ask (stakes tier, then the
 * agent's order). Markers the server does not list (it restarted, or the
 * list is stale) go last in document order so nothing is hidden.
 */
export function orderDeck(decisions: MdComment[], order: readonly string[]): MdComment[] {
  const rank = new Map(order.map((id, i) => [id, i]));
  const listed = decisions.filter((c) => rank.has(c.id));
  const rest = decisions.filter((c) => !rank.has(c.id));
  listed.sort((a, b) => (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0));
  rest.sort((a, b) => (a.cleanOffset ?? 0) - (b.cleanOffset ?? 0));
  return [...listed, ...rest];
}
