import { describe, expect, it } from 'vitest';
import type { ReviewSession } from '../hooks/useReviewSession';
import { reviewLeftover, reviewTurn, type ReviewTurn } from './review-turn';

const at = (minute: number) => `2026-01-01T10:${String(minute).padStart(2, '0')}:00.000Z`;
const session = (over: Partial<ReviewSession> = {}): ReviewSession => ({
  id: 's',
  filePaths: ['/a.md'],
  enableResolve: false,
  status: 'open',
  sentCommentIds: [],
  waitingForAgent: false,
  agentWaiting: true,
  origin: 'user',
  createdAt: at(0),
  ...over,
});
const turn = (over: Partial<ReviewSession>, asks = 0, deck?: { total: number; answered: number }) =>
  reviewTurn(session(over), asks, deck);
const comments = { what: 'comments' as const, count: 2, at: at(5) };

describe('reviewTurn', () => {
  it("what the agent asked is the reader's to answer, waiting or not, a critique first", () => {
    for (const agentWaiting of [true, false]) {
      expect(turn({ agentWaiting }, 2)).toEqual({ whose: 'reader', why: 'question', count: 2 });
      expect(turn({ agentWaiting }, 2, { total: 3, answered: 1 })).toEqual({
        whose: 'reader',
        why: 'critique',
        total: 3,
        answered: 1,
      });
    }
    // Every card of it settled elsewhere.
    expect(turn({}, 0, { total: 0, answered: 0 }).why).toBe('review');
  });

  it("a review asked for is the reader's until they send, and again once the agent is back", () => {
    expect(turn({})).toEqual({ whose: 'reader', why: 'review' });
    expect(turn({ agentWaiting: false, lastGiven: comments })).toEqual({
      whose: 'agent',
      why: 'given',
      given: comments,
    });
    expect(turn({ lastGiven: comments })).toEqual({ whose: 'reader', why: 'back' });
  });

  it('a server that does not say leaves a review with the one who was asked', () => {
    expect(turn({ agentWaiting: undefined }).whose).toBe('reader');
    expect(turn({ agentWaiting: undefined, origin: 'agent' }).whose).toBe('agent');
  });

  describe('a review the agent opened', () => {
    const own = (over: Partial<ReviewSession>) => turn({ origin: 'agent', ...over });
    const posted = { agentPosted: { comments: 4, replies: 1, at: at(3) } };

    it("is the agent's while it posts, and the reader's once it waits", () => {
      expect(own({ agentWaiting: false })).toEqual({ whose: 'agent', why: 'starting' });
      expect(own({ agentWaiting: false, ...posted })).toEqual({
        whose: 'agent',
        why: 'posted',
        count: 4,
        at: at(3),
      });
      expect(own(posted)).toEqual({ whose: 'reader', why: 'posted', count: 4 });
      expect(own({ agentPosted: { comments: 0, replies: 1, at: at(3) } })).toEqual({
        whose: 'reader',
        why: 'posted',
        count: 0,
      });
    });

    it("goes by the reader's last answer until the agent posts after it", () => {
      const answered = {
        agentPosted: { comments: 0, replies: 0, at: null },
        lastGiven: { ...comments, what: 'answers' as const },
      };
      expect(own({ ...answered, agentWaiting: false })).toMatchObject({
        whose: 'agent',
        why: 'given',
      });
      // It took the answer and has nothing new to show.
      expect(own(answered)).toEqual({ whose: 'reader', why: 'back' });
      expect(own({ ...answered, ...posted }).why).toBe('posted');
    });
  });
});

describe('reviewLeftover', () => {
  const question = turn({}, 1);
  const critique = (answered: number) => turn({}, 0, { total: 3, answered });
  const left = (unsent: number, on: ReviewTurn, unopened: string[] = []) =>
    reviewLeftover(unsent, on, unopened);

  it('is nothing when all is sent and answered', () => {
    expect(left(0, turn({}))).toBeNull();
    expect(left(0, turn({ agentWaiting: false, lastGiven: comments }))).toBeNull();
  });

  it('is what the reader wrote before what they were asked', () => {
    expect(left(2, turn({}))).toEqual({
      kind: 'comments',
      count: 2,
      also: null,
      unopened: [],
    });
    expect(left(2, question)).toMatchObject({ kind: 'comments', also: 'answer' });
    expect(left(2, critique(0))).toMatchObject({ also: 'answer' });
    expect(left(2, critique(1))).toMatchObject({ also: 'decisions' });
  });

  it("is a critique's answers, or that there are none", () => {
    expect(left(0, critique(2))).toEqual({ kind: 'decisions', count: 2, unopened: [] });
    expect(left(0, critique(0))).toEqual({
      kind: 'unanswered',
      what: 'decision',
      count: 3,
      unopened: [],
    });
    expect(left(0, question)).toMatchObject({ kind: 'unanswered', what: 'question', count: 1 });
  });

  it('is a file this page cannot see into, beside anything it knows of', () => {
    const unopened = ['/b.md'];
    expect(left(0, turn({}), unopened)).toEqual({ kind: 'unopened', unopened });
    expect(left(2, turn({}), unopened)).toMatchObject({ kind: 'comments', unopened });
    expect(left(0, question, unopened)).toMatchObject({ kind: 'unanswered', unopened });
    expect(left(0, critique(0), unopened)).toMatchObject({ kind: 'unanswered', unopened });
    expect(left(0, critique(1), unopened)).toMatchObject({ kind: 'decisions', unopened });
  });
});
