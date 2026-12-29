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

  // `at` is set with the first comment or reply since the reader's last answer.
  const { comments: count, at } = s.agentPosted ?? { comments: 0, at: null };
  if (waiting) {
    return at ? { whose: 'reader', why: 'posted', count } : { whose: 'reader', why: 'back' };
  }
  if (at) return { whose: 'agent', why: 'posted', count, at };
  return given ? { whose: 'agent', why: 'given', given } : { whose: 'agent', why: 'starting' };
}

/**
 * What a review would leave behind if it ended now, for End review to ask about.
 * `unopened`: files of the review this page has not got open, so it cannot see
 * what is in them.
 */
export type Leftover = { unopened: readonly string[] } & (
  | {
      kind: 'comments';
      count: number;
      /** What else the agent will hear it did not get. */
      also: 'answer' | 'decisions' | null;
    }
  /** Nothing else unsent, but the unopened files may hold some. */
  | { kind: 'unopened' }
  /** Answered decisions that were never sent. */
  | { kind: 'decisions'; count: number }
  | { kind: 'unanswered'; what: 'question' | 'decision'; count: number }
);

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
      ? { kind: 'decisions', count: turn.answered, unopened }
      : { kind: 'unanswered', what: 'decision', count: turn.total, unopened };
  }
  if (turn.why === 'question') {
    return { kind: 'unanswered', what: 'question', count: turn.count, unopened };
  }
  if (unopened.length > 0) return { kind: 'unopened', unopened };
  return null;
}
