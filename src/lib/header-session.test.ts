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

const never = () => false;

describe('pickHeaderSessions', () => {
  it('returns null primary for no sessions', () => {
    expect(pickHeaderSessions([], new Map(), never)).toEqual({
      primary: null,
      others: [],
      heldEnded: false,
    });
  });

  it('prefers a session with pending questions', () => {
    const a = session('a', { origin: 'user' });
    const b = session('b');
    const c = session('c');
    const { primary } = pickHeaderSessions(
      [a, b, c],
      new Map([
        ['b', 0],
        ['c', 2],
      ]),
      (s) => s.id === 'a',
    );
    // Pending questions outrank a review that is ready to send.
    expect(primary?.id).toBe('c');
  });

  it('then a user session ready to send', () => {
    const a = session('a');
    const b = session('b', { origin: 'user' });
    const c = session('c', { origin: 'user' });
    const { primary } = pickHeaderSessions([a, b, c], new Map(), (s) => s.id === 'c');
    expect(primary?.id).toBe('c');
  });

  it('ignores readyToSend for an agent session', () => {
    const a = session('a', { origin: 'user' });
    const b = session('b');
    const { primary } = pickHeaderSessions([a, b], new Map(), (s) => s.id === 'b');
    expect(primary?.id).toBe('a');
  });

  it('keeps input order for the rest', () => {
    const a = session('a');
    const b = session('b', { origin: 'user' });
    const c = session('c');
    const { primary, others } = pickHeaderSessions([a, b, c], new Map(), never);
    expect(primary?.id).toBe('a');
    expect(others.map((s) => s.id)).toEqual(['b', 'c']);
  });

  it('others excludes the primary', () => {
    const a = session('a');
    const b = session('b');
    const c = session('c');
    const { primary, others } = pickHeaderSessions([a, b, c], new Map([['b', 1]]), never);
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
        new Map([['a', 2]]),
        (s) => s.id === 'b',
        shown,
        '/tmp/c.md',
      );
      expect(primary?.id).toBe('c');
      expect(others.map((s) => s.id)).toEqual(['a', 'b']);
    });

    it('of two reviews on it, the one that needs the reader comes first', () => {
      const a = session('a', { filePaths: ['/tmp/x.md'] });
      const b = session('b', { filePaths: ['/tmp/x.md', '/tmp/y.md'], origin: 'user' });
      const pick = (asks: Map<string, number>, ready: string) =>
        pickHeaderSessions([a, b], asks, (s) => s.id === ready, shown, '/tmp/x.md').primary?.id;
      expect(pick(new Map(), '')).toBe('a');
      expect(pick(new Map(), 'b')).toBe('b');
      expect(pick(new Map([['a', 1]]), 'b')).toBe('a');
    });

    it('with no review on it, the row goes by need as before', () => {
      const a = session('a');
      const b = session('b');
      const { primary } = pickHeaderSessions(
        [a, b],
        new Map([['b', 1]]),
        never,
        shown,
        '/tmp/z.md',
      );
      expect(primary?.id).toBe('b');
    });

    it('a held row stays when the reader opens another file', () => {
      const a = session('a');
      const b = session('b');
      const { primary } = pickHeaderSessions(
        [a, b],
        new Map(),
        never,
        { id: 'a', hold: true },
        '/tmp/b.md',
      );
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
        const { primary } = pickHeaderSessions(
          [sent, live],
          new Map(),
          never,
          { id: 'sent' },
          '/tmp/x.md',
        );
        expect(primary?.id).toBe(live.id);
      }
    });

    it('keeps it when nothing else is open', () => {
      expect(pickHeaderSessions([sent], new Map(), never).primary?.id).toBe('sent');
    });

    it('is live again once its agent asks or posts', () => {
      const other = session('other');
      const posted = { ...sent, lastAgentActivityAt: '2026-01-01T00:20:00.000Z' };
      const pick = (s: ReviewSession, asks: Map<string, number>) =>
        pickHeaderSessions([other, s], asks, never, { id: null }, '/tmp/x.md').primary?.id;
      expect(pick(sent, new Map())).toBe('other');
      expect(pick(sent, new Map([['sent', 1]]))).toBe('sent');
      expect(pick(posted, new Map())).toBe('sent');
    });
  });

  describe('the shown review and the hold', () => {
    it('picks by priority when not held, even over the review shown last', () => {
      const a = session('a', { origin: 'user', waitingForAgent: true });
      const b = session('b', { origin: 'user' });
      // A was shown; its send went out, so only B is ready now.
      const { primary, others } = pickHeaderSessions([a, b], new Map(), (s) => s.id === 'b', {
        id: 'a',
      });
      expect(primary?.id).toBe('b');
      expect(others.map((s) => s.id)).toEqual(['a']);
    });

    it('a question elsewhere takes the row from a review ready to send when not held', () => {
      const a = session('a', { origin: 'user' });
      const b = session('b');
      const { primary } = pickHeaderSessions([a, b], new Map([['b', 1]]), (s) => s.id === 'a', {
        id: 'a',
      });
      expect(primary?.id).toBe('b');
    });

    it('ties keep input order rather than the review shown last', () => {
      const a = session('a');
      const b = session('b');
      const asks = new Map([
        ['a', 1],
        ['b', 1],
      ]);
      expect(pickHeaderSessions([a, b], asks, never, { id: 'b' }).primary?.id).toBe('a');
    });

    it('keeps the shown review while held, over a higher priority', () => {
      const a = session('a', { origin: 'user', waitingForAgent: true });
      const b = session('b', { origin: 'user' });
      const { primary, heldEnded } = pickHeaderSessions([a, b], new Map([['b', 2]]), never, {
        id: 'a',
        hold: true,
      });
      expect(primary?.id).toBe('a');
      expect(heldEnded).toBe(false);
    });

    it('a held review that ended gives the row to the next by priority and says so', () => {
      const b = session('b', { origin: 'user' });
      const c = session('c', { origin: 'user' });
      const { primary, heldEnded } = pickHeaderSessions([b, c], new Map(), (s) => s.id === 'c', {
        id: 'a',
        hold: true,
      });
      expect(primary?.id).toBe('c');
      expect(heldEnded).toBe(true);
    });

    it('a shown review that ended while not held is not reported as held', () => {
      const b = session('b');
      const { primary, heldEnded } = pickHeaderSessions([b], new Map(), never, { id: 'a' });
      expect(primary?.id).toBe('b');
      expect(heldEnded).toBe(false);
    });
  });
});
