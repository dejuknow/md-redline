import type { LastGiven, ReviewSession } from '../hooks/useReviewSession';

/** A pending critique's cards, and how many the reader has answered. */
export interface DecisionCounts {
  total: number;
  answered: number;
}

/**
 * Whose turn a review is on, and why: what its row opens with, and whether it
 * asks for the reader at all.
 */
export type ReviewTurn =
  | { whose: 'reader'; why: 'question'; count: number }
  | ({ whose: 'reader'; why: 'critique' } & DecisionCounts)
  /** The agent asked for a review, and nothing has been sent yet. */
  | { whose: 'reader'; why: 'review' }
  /** The agent is back from what it was last given. */
  | { whose: 'reader'; why: 'back' }
  /** The agent left comments, or only replies (`count` 0), and waits. */
  | { whose: 'reader'; why: 'posted'; count: number }
  | { whose: 'agent'; why: 'given'; given: LastGiven | null }
  /** The agent has posted but not stopped to wait, and may never. */
  | { whose: 'agent'; why: 'posted'; count: number; at: string }
  | { whose: 'agent'; why: 'starting' };

/**
 * Says only what the page and the server know. An agent does not report that it
 * is working, so its turn runs from what it was given until it comes back
 * (`agentWaiting`), and the row gives the time instead of a claim. Questions and
 * critiques are read from the file, which is ahead of the session list.
 */
export function reviewTurn(
  s: ReviewSession,
  pendingAsks: number,
  deck: DecisionCounts | undefined,
): ReviewTurn {
  if (deck && deck.total > 0) return { whose: 'reader', why: 'critique', ...deck };
  if (pendingAsks > 0) return { whose: 'reader', why: 'question', count: pendingAsks };

  const given = s.lastGiven ?? null;
  // A server that predates the field: a review the reader was asked for is
  // theirs until it says otherwise.
  const waiting = s.agentWaiting ?? s.origin === 'user';
  if (s.origin === 'user') {
    if (!waiting) return { whose: 'agent', why: 'given', given };
    return { whose: 'reader', why: given ? 'back' : 'review' };
  }

  const at = s.lastAgentActivityAt;
  const count = s.agentPosted?.comments ?? 0;
  const posted = count > 0 || (s.agentPosted?.replies ?? 0) > 0;
  // Nothing posted since the reader's last answer.
  const quiet = given !== null && (!at || at <= given.at);
  if (waiting) {
    return posted && !quiet
      ? { whose: 'reader', why: 'posted', count }
      : { whose: 'reader', why: 'back' };
  }
  if (quiet) return { whose: 'agent', why: 'given', given };
  return posted && at
    ? { whose: 'agent', why: 'posted', count, at }
    : { whose: 'agent', why: 'starting' };
}

/** What a review would leave behind if it ended now, for End review to ask about. */
export type Leftover =
  /**
   * `also`: what else the agent will hear it did not get. `unopened`: files of
   * the review this page has not got open, so it cannot see what is in them.
   */
  | {
      kind: 'comments';
      count: number;
      also: 'answer' | 'decisions' | null;
      unopened: readonly string[];
    }
  /** Nothing else unsent, but those files may hold some. */
  | { kind: 'unopened'; files: readonly string[] }
  /** Answered decisions that were never sent. */
  | { kind: 'decisions'; count: number }
  | { kind: 'unanswered'; what: 'question' | 'decision'; count: number };

/** The agent's name within a sentence. It is known only once a batch has supplied one. */
export function agentName(s: ReviewSession): string {
  return s.author ?? 'the agent';
}

export function reviewLeftover(
  unsent: number,
  turn: ReviewTurn,
  unopened: readonly string[],
): Leftover | null {
  if (unsent > 0) {
    const decided = turn.why === 'critique' && turn.answered > 0;
    const asked = turn.why === 'critique' || turn.why === 'question';
    return {
      kind: 'comments',
      count: unsent,
      also: decided ? 'decisions' : asked ? 'answer' : null,
      unopened,
    };
  }
  if (turn.why === 'critique') {
    return turn.answered > 0
      ? { kind: 'decisions', count: turn.answered }
      : { kind: 'unanswered', what: 'decision', count: turn.total };
  }
  if (turn.why === 'question') return { kind: 'unanswered', what: 'question', count: turn.count };
  if (unopened.length > 0) return { kind: 'unopened', files: unopened };
  return null;
}
