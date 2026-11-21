import { describe, expect, it } from 'vitest';
import type { MdComment } from '../types';
import { orderDeck, selectDecisions, stakesRank, STAKES_LABEL } from './decisions';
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

describe('selectDecisions', () => {
  it('keeps pending decision markers of the session, answered or not', () => {
    const answered = decision('d2', {
      replies: [
        {
          id: 'r',
          text: '',
          author: 'U',
          timestamp: 't',
          verdict: { option: 0, label: 'Keep' },
        },
      ],
    });
    const out = selectDecisions(
      [decision('d1'), answered, decision('d3', { sessionId: 'other' })],
      's1',
    );
    expect(out.map((c) => c.id)).toEqual(['d1', 'd2']);
  });

  it('drops markers whose expectsReply was cleared, resolved ones, and plain asks', () => {
    const out = selectDecisions(
      [
        decision('d1', { expectsReply: undefined }),
        decision('d2', { status: 'resolved' }),
        decision('d3', { decision: undefined }),
        decision('d4'),
      ],
      's1',
    );
    expect(out.map((c) => c.id)).toEqual(['d4']);
  });

  it('returns nothing without a session', () => {
    expect(selectDecisions([decision('d1')], null)).toEqual([]);
  });
});

describe('orderDeck', () => {
  it('follows the given order and appends unknown ids by document offset', () => {
    const out = orderDeck(
      [
        decision('d1', { cleanOffset: 30 }),
        decision('d2', { cleanOffset: 10 }),
        decision('d3', { cleanOffset: 20 }),
      ],
      ['d3', 'd1'],
    );
    expect(out.map((c) => c.id)).toEqual(['d3', 'd1', 'd2']);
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
});
