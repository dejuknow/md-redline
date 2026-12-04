import { describe, expect, it } from 'vitest';
import type { FocusDecisionInput } from '../../server/mcp-stdio/types.js';
import {
  MAX_POINTS,
  aggregateJudge,
  pickCapture,
  scoreCritique,
  scoreGrounding,
  scoreShape,
  scoreValidity,
} from './scorer.js';
import type { CaptureCall, CritiqueExpected, JudgeCard } from './types.js';

const DOC = `# Plan

Free gets up to 3 seats.
The launch is on
2027-02-08.
`;

function card(over: Partial<FocusDecisionInput> = {}): FocusDecisionInput {
  return {
    anchor: 'Free gets up to 3 seats.',
    question: 'How many free seats?',
    why: 'Two sections disagree.',
    stakes: 'shapes',
    options: [{ label: '3' }, { label: '5' }],
    ...over,
  };
}

const EXPECTED: CritiqueExpected = {
  planted: [
    { id: 'seats', summary: 's', anchorHints: ['3 seats'], weight: 'must' },
    { id: 'date', summary: 'd', anchorHints: ['2027'], weight: 'should' },
  ],
  traps: [{ id: 'typo', summary: 't' }],
  cardCount: { min: 1, max: 3 },
};

function verdict(index: number, over: Partial<JudgeCard> = {}): JudgeCard {
  return {
    index,
    matches: 'other',
    otherIsRealDecision: false,
    answerableAlone: 2,
    optionsDistinct: 2,
    whySelfContained: 2,
    stakesHonest: 2,
    ...over,
  };
}

const validCall = (decisions: FocusDecisionInput[]): CaptureCall => ({
  at: 't',
  valid: true,
  arguments: {},
  input: { filePath: '/x.md', decisions },
});
const invalidCall: CaptureCall = { at: 't', valid: false, error: 'bad', arguments: {} };

describe('validity', () => {
  it('gives full points for a first-try valid call', () => {
    expect(scoreValidity(true, 0)).toBe(15);
  });
  it('costs 5 points per retry with a floor of 0', () => {
    expect(scoreValidity(true, 1)).toBe(10);
    expect(scoreValidity(true, 2)).toBe(5);
    expect(scoreValidity(true, 4)).toBe(0);
  });
  it('gives 0 without a valid call', () => {
    expect(scoreValidity(false, 0)).toBe(0);
  });
  it('scores the last valid call and counts every invalid one as a retry', () => {
    const first = [card()];
    const last = [card(), card({ question: 'Second?' })];
    const picked = pickCapture([invalidCall, validCall(first), invalidCall, validCall(last)]);
    expect(picked.decisions).toBe(last);
    expect(picked.retries).toBe(2);
  });
  it('returns no decisions when every call was invalid', () => {
    expect(pickCapture([invalidCall, invalidCall])).toEqual({ decisions: null, retries: 2 });
  });
});

describe('grounding', () => {
  it('counts card and cite anchors found verbatim', () => {
    const cards = [
      card({ cites: [{ anchor: 'The launch is on' }, { anchor: 'not in the doc' }] }),
      card({ anchor: 'also missing' }),
    ];
    // 4 anchors, 2 found.
    expect(scoreGrounding(DOC, cards)).toBeCloseTo(MAX_POINTS.grounding / 2);
  });
  it('treats a line wrap as a space', () => {
    expect(scoreGrounding(DOC, [card({ anchor: 'The launch is on 2027-02-08.' })])).toBe(15);
  });
});

describe('shape', () => {
  it('gives full points for distinct options, unless with suggested, and count in bounds', () => {
    const cards = [card({ suggested: 0, unless: 'if sales objects' }), card()];
    expect(scoreShape(cards, { min: 1, max: 3 })).toBe(10);
  });
  it('docks a card with duplicate labels and a suggestion without unless', () => {
    const cards = [card({ options: [{ label: 'Yes' }, { label: 'yes ' }], suggested: 0 }), card()];
    // options 1/2, unless 1/2, bounds 1 => (0.5 + 0.5 + 1) / 3 of 10
    expect(scoreShape(cards, { min: 1, max: 3 })).toBeCloseTo(10 * (2 / 3));
  });
  it('docks a deck outside the card count bounds', () => {
    const cards = [card(), card(), card(), card()];
    expect(scoreShape(cards, { min: 1, max: 3 })).toBeCloseTo(10 * (2 / 3));
    expect(scoreShape([card()], { min: 2, max: 3 })).toBeCloseTo(10 * (2 / 3));
  });
});

describe('judge aggregation', () => {
  it('weights recall must=2, should=1', () => {
    const onlyShould = aggregateJudge({ cards: [verdict(0, { matches: 'date' })] }, EXPECTED);
    expect(onlyShould.recall).toBeCloseTo(30 / 3);
    const onlyMust = aggregateJudge({ cards: [verdict(0, { matches: 'seats' })] }, EXPECTED);
    expect(onlyMust.recall).toBeCloseTo(20);
    const both = aggregateJudge(
      { cards: [verdict(0, { matches: 'seats' }), verdict(1, { matches: 'date' })] },
      EXPECTED,
    );
    expect(both.recall).toBe(30);
  });
  it('scores restraint in place of recall when nothing was planted', () => {
    const settled = { ...EXPECTED, planted: [] };
    // One card, not a real decision: nothing found, nothing earned.
    expect(aggregateJudge({ cards: [verdict(0)] }, settled).recall).toBe(0);
    // One real decision and one noise card: half.
    const half = aggregateJudge(
      { cards: [verdict(0, { otherIsRealDecision: true }), verdict(1)] },
      settled,
    );
    expect(half.recall).toBe(15);
  });
  it('counts planted and real other cards as precise, traps and non-decisions against', () => {
    const j = aggregateJudge(
      {
        cards: [
          verdict(0, { matches: 'seats' }),
          verdict(1, { matches: 'other', otherIsRealDecision: true }),
          verdict(2, { matches: 'typo', otherIsRealDecision: true }),
          verdict(3, { matches: 'other', otherIsRealDecision: false }),
        ],
      },
      EXPECTED,
    );
    expect(j.precision).toBeCloseTo(15 / 2);
  });
  it('scales the mean of the four ratings to 15', () => {
    const j = aggregateJudge(
      {
        cards: [
          verdict(0),
          verdict(1, {
            answerableAlone: 0,
            optionsDistinct: 0,
            whySelfContained: 1,
            stakesHonest: 1,
          }),
        ],
      },
      EXPECTED,
    );
    // (8 + 2) / 16 of 15
    expect(j.cardQuality).toBeCloseTo((15 * 10) / 16);
  });
});

describe('scoreCritique', () => {
  it('reports only the deterministic part without a judge', () => {
    const r = scoreCritique({
      caseName: 'c',
      doc: DOC,
      expected: EXPECTED,
      calls: [validCall([card()])],
      judge: null,
    });
    expect(r.deterministic).toBe(40);
    expect(r.total).toBeNull();
    expect(r.scores.recall).toBeNull();
  });
  it('adds the judged part to a total out of 100', () => {
    const r = scoreCritique({
      caseName: 'c',
      doc: DOC,
      expected: EXPECTED,
      calls: [validCall([card(), card({ question: 'When?' })])],
      judge: { cards: [verdict(0, { matches: 'seats' }), verdict(1, { matches: 'date' })] },
    });
    expect(r.total).toBe(100);
  });
  it('gives full marks for posting nothing when the case allows zero cards', () => {
    const settled: CritiqueExpected = { planted: [], traps: [], cardCount: { min: 0, max: 3 } };
    const r = scoreCritique({
      caseName: 'c',
      doc: DOC,
      expected: settled,
      calls: [],
      judge: { cards: [] },
    });
    expect(r.total).toBe(100);
    expect(r.cardCount).toBe(0);
    const noJudge = scoreCritique({
      caseName: 'c',
      doc: DOC,
      expected: settled,
      calls: [],
      judge: null,
    });
    expect(noJudge.deterministic).toBe(40);
    expect(noJudge.total).toBeNull();
  });
  it('gives no abstention credit when the agent failed before posting', () => {
    const settled: CritiqueExpected = { planted: [], traps: [], cardCount: { min: 0, max: 3 } };
    for (const judge of [{ cards: [] }, null]) {
      const r = scoreCritique({
        caseName: 'c',
        doc: DOC,
        expected: settled,
        calls: [],
        judge,
        agentFailed: true,
      });
      expect(r.deterministic).toBe(0);
      expect(r.total ?? 0).toBe(0);
    }
  });
  it('still scores zero for posting nothing when the case needs cards', () => {
    const r = scoreCritique({
      caseName: 'c',
      doc: DOC,
      expected: EXPECTED,
      calls: [],
      judge: { cards: [] },
    });
    expect(r.total).toBe(0);
  });
  it('scores zero across the board without a valid call', () => {
    const r = scoreCritique({
      caseName: 'c',
      doc: DOC,
      expected: EXPECTED,
      calls: [invalidCall],
      judge: { cards: [] },
    });
    expect(r.total).toBe(0);
    expect(r.retries).toBe(1);
  });
});
