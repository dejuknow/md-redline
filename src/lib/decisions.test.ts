import { describe, expect, it } from 'vitest';
import type { MdComment } from '../types';
import { deckMembership, stakesRank, STAKES_LABEL } from './decisions';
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
