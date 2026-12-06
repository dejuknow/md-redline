import { describe, expect, it } from 'vitest';
import type { MdComment } from '../types';
import {
  deckMembership,
  discussAnswered,
  discussTurn,
  hasCompleteAnswer,
  isCopyable,
  isResumable,
  resumableIds,
  stakesRank,
  STAKES_LABEL,
} from './decisions';
import { selectAgentAsks } from './agent-asks';

function decision(id: string, extra: Partial<MdComment> = {}): MdComment {
  return {
    id,
    anchor: 'a',
    text: 'q',
    author: 'Claude',
    timestamp: 't',
    agentInitiated: true,
    expectsReply: true,
    sessionId: 's1',
    decision: { why: 'w', stakes: 'blocks', options: [{ label: 'x' }, { label: 'y' }] },
    ...extra,
  };
}

describe('deckMembership', () => {
  it("takes membership and order from the ask's ids, not from the markers", () => {
    const out = deckMembership(
      ['d3', 'gone', 'd1'],
      [
        decision('d1', { cleanOffset: 30 }),
        decision('d2', { cleanOffset: 10 }),
        decision('d3', { cleanOffset: 20 }),
      ],
    );
    // d2 is a pending marker the ask does not list: not part of this deck.
    expect(out.decisions.map((c) => c.id)).toEqual(['d3', 'd1']);
    // A listed id with no marker is shown as removed.
    expect(out.removedIds).toEqual(['gone']);
  });

  it('counts a listed marker that is no longer a decision as removed', () => {
    const out = deckMembership(
      ['d1', 'd2'],
      [decision('d1'), decision('d2', { decision: undefined })],
    );
    expect(out.decisions.map((c) => c.id)).toEqual(['d1']);
    expect(out.removedIds).toEqual(['d2']);
  });

  it('includes a listed marker whatever its fields say: the ask, not the marker, decides membership', () => {
    const out = deckMembership(['d1'], [decision('d1', { sessionId: 'other' })]);
    expect(out.decisions.map((c) => c.id)).toEqual(['d1']);
  });
});

describe('stakes', () => {
  it('ranks and labels the three tiers', () => {
    expect([stakesRank('blocks'), stakesRank('shapes'), stakesRank('minor')]).toEqual([0, 1, 2]);
    expect(STAKES_LABEL.blocks).toBe('Blocks launch');
    expect(STAKES_LABEL.shapes).toBe('Shapes scope');
    expect(STAKES_LABEL.minor).toBe('Nice to settle');
  });
});

describe('selectAgentAsks with decisions present', () => {
  it('does not report a decision marker as a pending question', () => {
    expect(selectAgentAsks([decision('d1')], 's1')).toEqual([]);
  });

  it('does not count a legacy sentAt marker the ask does not list', () => {
    const legacy = decision('d9', {
      decision: {
        why: 'w',
        stakes: 'blocks',
        sentAt: '2026-01-01T00:00:00Z',
        options: [{ label: 'x' }, { label: 'y' }],
      },
    });
    const out = deckMembership(['d1'], [decision('d1'), legacy]);
    expect(out.decisions.map((c) => c.id)).toEqual(['d1']);
    expect(out.removedIds).toEqual([]);
  });

  it('counts a legacy sentAt marker when the ask lists its id (the ask decides, as for any marker)', () => {
    const legacy = decision('d9', {
      decision: {
        why: 'w',
        stakes: 'blocks',
        sentAt: '2026-01-01T00:00:00Z',
        options: [{ label: 'x' }, { label: 'y' }],
      },
    });
    const out = deckMembership(['d9'], [legacy]);
    expect(out.decisions.map((c) => c.id)).toEqual(['d9']);
  });
});

describe('resume rules', () => {
  const ended = (id: string, extra: Partial<MdComment> = {}) =>
    decision(id, { expectsReply: undefined, sessionId: undefined, ...extra });
  const reply = (extra: Partial<NonNullable<MdComment['replies']>[number]>) => ({
    id: 'r',
    text: 'n',
    author: 'U',
    timestamp: 't',
    ...extra,
  });
  const withStakes = (id: string, stakes: 'blocks' | 'shapes' | 'minor', extra = {}) =>
    ended(id, {
      decision: { why: 'w', stakes, options: [{ label: 'x' }, { label: 'y' }] },
      ...extra,
    });
  const optionAnswer = [reply({ verdict: { option: 0, label: 'x' } })];
  const discussAnswer = (after: ReturnType<typeof reply>[] = []) => [
    reply({ verdict: { discuss: true } }),
    ...after,
  ];

  describe('isResumable', () => {
    it('is true for an ended unanswered marker', () => {
      expect(isResumable(ended('a'))).toBe(true);
    });
    it('is true for an ended answered marker', () => {
      expect(isResumable(ended('a', { replies: optionAnswer }))).toBe(true);
    });
    it('is false while the marker expects a reply', () => {
      expect(isResumable(decision('a'))).toBe(false);
    });
    it('is false when its id is live, even with the flag cleared', () => {
      expect(isResumable(ended('a'), new Set(['a']))).toBe(false);
    });
    it('is false once sent', () => {
      const c = ended('a');
      c.decision = { ...c.decision!, sentAt: '2026-11-24T00:00:00Z' };
      expect(isResumable(c)).toBe(false);
    });
    it('is false when resolved', () => {
      expect(isResumable(ended('a', { status: 'resolved' }))).toBe(false);
    });
    it('is false for a plain comment', () => {
      const c = ended('a');
      delete c.decision;
      expect(isResumable(c)).toBe(false);
    });
  });

  describe('resumableIds', () => {
    it('orders by stakes then file order and skips resolved', () => {
      const list = [
        withStakes('m1', 'minor'),
        withStakes('b1', 'blocks'),
        withStakes('s1', 'shapes'),
        withStakes('b2', 'blocks'),
        withStakes('b3', 'blocks', { status: 'resolved' }),
      ];
      expect(resumableIds(list)).toEqual(['b1', 'b2', 's1', 'm1']);
    });
  });

  describe('discussAnswered', () => {
    const agentText = { author: 'Claude', text: 'x' };
    it('is true when a later reply has no agent field', () => {
      expect(discussAnswered(ended('a', { replies: discussAnswer([reply(agentText)]) }))).toBe(
        true,
      );
    });
    it('is false when the later reply is from the reader', () => {
      const replies = discussAnswer([reply({ ...agentText, agent: false })]);
      expect(discussAnswered(ended('a', { replies }))).toBe(false);
    });
    it('is false when the agent reply is before the verdict', () => {
      const replies = [reply({ id: 'p', ...agentText }), ...discussAnswer()];
      expect(discussAnswered(ended('a', { replies }))).toBe(false);
    });
    it('is false for an option verdict with a later reply', () => {
      const replies = [...optionAnswer, reply(agentText)];
      expect(discussAnswered(ended('a', { replies }))).toBe(false);
    });
  });

  describe('isCopyable', () => {
    it('is true for an option verdict', () => {
      expect(isCopyable(ended('a', { replies: optionAnswer }))).toBe(true);
    });
    it('is true for an own answer', () => {
      expect(isCopyable(ended('a', { replies: [reply({ verdict: { own: true } })] }))).toBe(true);
    });
    it('is true for an unanswered Discuss', () => {
      expect(isCopyable(ended('a', { replies: discussAnswer() }))).toBe(true);
    });
    it('is false for an answered Discuss', () => {
      const replies = discussAnswer([reply({ author: 'Claude' })]);
      expect(isCopyable(ended('a', { replies }))).toBe(false);
    });
    it('is false without a verdict', () => {
      expect(isCopyable(ended('a'))).toBe(false);
    });
    it('is false while the marker expects a reply', () => {
      expect(isCopyable(decision('a', { replies: optionAnswer }))).toBe(false);
    });
  });
});

describe('hasCompleteAnswer', () => {
  const withVerdict = (verdict: object, text: string): MdComment =>
    decision('a', {
      replies: [{ id: 'r', text, author: 'U', timestamp: 't', verdict } as never],
    });
  it('needs words for an own answer or a question, not for an option', () => {
    expect(hasCompleteAnswer(decision('a'))).toBe(false);
    expect(hasCompleteAnswer(withVerdict({ option: 0, label: 'Keep' }, ''))).toBe(true);
    expect(hasCompleteAnswer(withVerdict({ own: true }, ' '))).toBe(false);
    expect(hasCompleteAnswer(withVerdict({ own: true }, 'Keep it'))).toBe(true);
    expect(hasCompleteAnswer(withVerdict({ discuss: true }, ''))).toBe(false);
  });
});

describe('discussTurn', () => {
  const sent = (replies: MdComment['replies'], extra: Partial<MdComment> = {}): MdComment => ({
    id: 't',
    anchor: 'a',
    text: 'q',
    author: 'Claude',
    timestamp: 't',
    status: 'open',
    decided: { sentAt: 't', stakes: 'blocks', verdict: 'discuss', options: ['A', 'B'] },
    replies,
    ...extra,
  });
  const question = {
    id: 'r1',
    text: 'Before deciding: why?',
    author: 'U',
    timestamp: 't',
    agent: false,
    verdict: { discuss: true as const },
  };
  const answer = { id: 'r2', text: 'Because.', author: 'Claude', timestamp: 't' };
  const reader = { id: 'r3', text: 'Decided: A', author: 'U', timestamp: 't', agent: false };

  it("is the agent's until it answers, then the reader's, then the agent's again", () => {
    const followUp = { ...reader, text: 'And the cost?' };
    expect(discussTurn(sent([question]))).toBe('agent');
    expect(discussTurn(sent([question, answer]))).toBe('reader');
    expect(discussTurn(sent([question, answer, followUp]))).toBe('agent');
  });

  it("is 'decided' once the reader's last reply makes the call", () => {
    expect(discussTurn(sent([question, answer, reader]))).toBe('decided');
    // An agent reply after it hands the move back to the reader.
    expect(discussTurn(sent([question, answer, reader, { ...answer, id: 'r4' }]))).toBe('reader');
    // Only a reader reply makes the call.
    expect(discussTurn(sent([question, answer, { ...reader, agent: undefined }]))).toBe('reader');
  });

  it('starts from the last verdict reply', () => {
    const again = { ...question, id: 'r5', text: 'Before deciding: and now?' };
    expect(discussTurn(sent([question, answer, again]))).toBe('agent');
    expect(discussTurn(sent([question, answer, again, { ...answer, id: 'r6' }]))).toBe('reader');
    // A later verdict reply is a new question, not a reply after the first one.
    const reasked = { ...question, id: 'r7', text: 'Decided: not yet, why A?' };
    expect(discussTurn(sent([question, answer, reasked]))).toBe('agent');
  });

  it('is null once resolved, for other verdicts, and without a verdict reply', () => {
    expect(discussTurn(sent([question, answer], { status: 'resolved' }))).toBeNull();
    expect(
      discussTurn(
        sent([question], { decided: { sentAt: 't', stakes: 'blocks', verdict: 'option' } }),
      ),
    ).toBeNull();
    expect(discussTurn(sent([answer]))).toBeNull();
  });
});
