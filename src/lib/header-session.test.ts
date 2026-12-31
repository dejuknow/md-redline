import { describe, it, expect } from 'vitest';
import { pickHeaderSessions } from './header-session';
import type { ReviewSession } from '../hooks/useReviewSession';

function session(id: string, overrides: Partial<ReviewSession> = {}): ReviewSession {
  return {
    id,
    filePaths: [`/tmp/${id}.md`],
    enableResolve: false,
    status: 'open',
    sentCommentIds: [],
    waitingForAgent: false,
    origin: 'agent',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

/** Reviews with a question waiting, with comments ready to send, and on the reader's turn at all. */
const needs = (asked: string[] = [], ready: string[] = [], turn: string[] = []) => ({
  asked: (s: ReviewSession) => asked.includes(s.id),
  readyToSend: (s: ReviewSession) => ready.includes(s.id),
  readersTurn: (s: ReviewSession) => [...asked, ...ready, ...turn].includes(s.id),
});

describe('pickHeaderSessions', () => {
  it('returns null primary for no sessions', () => {
    expect(pickHeaderSessions([], needs())).toEqual({
      primary: null,
      others: [],
      heldEnded: false,
    });
  });

  it('prefers a session with pending questions', () => {
    const a = session('a', { origin: 'user' });
    const b = session('b');
    const c = session('c');
    const { primary } = pickHeaderSessions([a, b, c], needs(['c'], ['a']));
    // Pending questions outrank a review that is ready to send.
    expect(primary?.id).toBe('c');
  });

  it('then one ready to send', () => {
    const a = session('a');
    const b = session('b', { origin: 'user' });
    const c = session('c', { origin: 'user' });
    const { primary } = pickHeaderSessions([a, b, c], needs([], ['c'], ['b']));
    expect(primary?.id).toBe('c');
  });

  it("then one on the reader's turn", () => {
    const a = session('a', { origin: 'user' });
    const b = session('b');
    expect(pickHeaderSessions([a, b], needs([], [], ['b'])).primary?.id).toBe('b');
  });

  it('keeps input order for the rest', () => {
    const a = session('a');
    const b = session('b', { origin: 'user' });
    const c = session('c');
    const { primary, others } = pickHeaderSessions([a, b, c], needs());
    expect(primary?.id).toBe('a');
    expect(others.map((s) => s.id)).toEqual(['b', 'c']);
  });

  it('others excludes the primary', () => {
    const a = session('a');
    const b = session('b');
    const c = session('c');
    const { primary, others } = pickHeaderSessions([a, b, c], needs(['b']));
    expect(primary?.id).toBe('b');
    expect(others.map((s) => s.id)).toEqual(['a', 'c']);
  });

  describe('the file the reader has open', () => {
    const shown = { id: null };

    it('its review takes the row, even from a question or a ready send elsewhere', () => {
      const a = session('a');
      const b = session('b', { origin: 'user' });
      const c = session('c', { origin: 'user' });
      const { primary, others } = pickHeaderSessions(
        [a, b, c],
        needs(['a'], ['b']),
        shown,
        '/tmp/c.md',
      );
      expect(primary?.id).toBe('c');
      expect(others.map((s) => s.id)).toEqual(['a', 'b']);
    });

    it('of two reviews on it, the one that needs the reader comes first', () => {
      const a = session('a', { filePaths: ['/tmp/x.md'] });
      const b = session('b', { filePaths: ['/tmp/x.md', '/tmp/y.md'], origin: 'user' });
      const pick = (asked: string[], ready: string[]) =>
        pickHeaderSessions([a, b], needs(asked, ready), shown, '/tmp/x.md').primary?.id;
      expect(pick([], [])).toBe('a');
      expect(pick([], ['b'])).toBe('b');
      expect(pick(['a'], ['b'])).toBe('a');
    });

    it('with no review on it, the row goes by need as before', () => {
      const a = session('a');
      const b = session('b');
      const { primary } = pickHeaderSessions([a, b], needs(['b']), shown, '/tmp/z.md');
      expect(primary?.id).toBe('b');
    });

    it('a held row stays when the reader opens another file', () => {
      const a = session('a');
      const b = session('b');
      const { primary } = pickHeaderSessions([a, b], needs(), { id: 'a', hold: true }, '/tmp/b.md');
      expect(primary?.id).toBe('a');
    });
  });

  describe('a review whose critique has gone out', () => {
    const lastDeck = { sentAt: '2026-01-01T00:10:00.000Z', decided: 2, skipped: 0 };
    const sent = session('sent', {
      lastDeck,
      lastAgentActivityAt: '2026-01-01T00:01:00.000Z',
      filePaths: ['/tmp/x.md'],
    });

    it('gives the row to any live review, on the open file or not', () => {
      const same = session('same', { origin: 'user', filePaths: ['/tmp/x.md'] });
      const other = session('other', { origin: 'user' });
      for (const live of [same, other]) {
        const { primary } = pickHeaderSessions([sent, live], needs(), { id: 'sent' }, '/tmp/x.md');
        expect(primary?.id).toBe(live.id);
      }
    });

    it('keeps it when nothing else is open', () => {
      expect(pickHeaderSessions([sent], needs()).primary?.id).toBe('sent');
    });

    it('goes on as before when the reader started it (#503)', () => {
      const mine = { ...sent, id: 'mine', origin: 'user' as const };
      const other = session('other', { origin: 'user' });
      const { primary } = pickHeaderSessions([mine, other], needs(), { id: 'mine' }, '/tmp/x.md');
      expect(primary?.id).toBe('mine');
    });

    it('is live again once its agent asks, posts, or comes back', () => {
      const other = session('other');
      const posted = { ...sent, lastAgentActivityAt: '2026-01-01T00:20:00.000Z' };
      const pick = (s: ReviewSession, need = needs()) =>
        pickHeaderSessions([other, s], need, { id: null }, '/tmp/x.md').primary?.id;
      expect(pick(sent)).toBe('other');
      expect(pick(sent, needs(['sent']))).toBe('sent');
      expect(pick(posted)).toBe('sent');
      expect(pick(sent, needs([], [], ['sent']))).toBe('sent');
    });
  });

  describe('the shown review and the hold', () => {
    it('picks by priority when not held, even over the review shown last', () => {
      const a = session('a', { origin: 'user' });
      const b = session('b', { origin: 'user' });
      // A was shown; its send went out, so only B is ready now.
      const { primary, others } = pickHeaderSessions([a, b], needs([], ['b']), {
        id: 'a',
      });
      expect(primary?.id).toBe('b');
      expect(others.map((s) => s.id)).toEqual(['a']);
    });

    it('a question elsewhere takes the row from a review ready to send when not held', () => {
      const a = session('a', { origin: 'user' });
      const b = session('b');
      const { primary } = pickHeaderSessions([a, b], needs(['b'], ['a']), {
        id: 'a',
      });
      expect(primary?.id).toBe('b');
    });

    it('ties keep input order rather than the review shown last', () => {
      const a = session('a');
      const b = session('b');
      expect(pickHeaderSessions([a, b], needs(['a', 'b']), { id: 'b' }).primary?.id).toBe('a');
    });

    it('keeps the shown review while held, over a higher priority', () => {
      const a = session('a', { origin: 'user' });
      const b = session('b', { origin: 'user' });
      const { primary, heldEnded } = pickHeaderSessions([a, b], needs(['b']), {
        id: 'a',
        hold: true,
      });
      expect(primary?.id).toBe('a');
      expect(heldEnded).toBe(false);
    });

    it('a held review that ended gives the row to the next by priority and says so', () => {
      const b = session('b', { origin: 'user' });
      const c = session('c', { origin: 'user' });
      const { primary, heldEnded } = pickHeaderSessions([b, c], needs([], ['c']), {
        id: 'a',
        hold: true,
      });
      expect(primary?.id).toBe('c');
      expect(heldEnded).toBe(true);
    });

    it('a shown review that ended while not held is not reported as held', () => {
      const b = session('b');
      const { primary, heldEnded } = pickHeaderSessions([b], needs(), { id: 'a' });
      expect(primary?.id).toBe('b');
      expect(heldEnded).toBe(false);
    });
  });
});
