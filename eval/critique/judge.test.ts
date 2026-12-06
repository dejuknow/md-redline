import { describe, expect, it } from 'vitest';
import type { FocusDecisionInput } from '../../server/mcp-stdio/types.js';
import { buildJudgeArgs, buildJudgePrompt, parseJudgeOutput, runJudge } from './judge.js';
import type { CritiqueExpected } from './types.js';

const EXPECTED: CritiqueExpected = {
  planted: [{ id: 'seats', summary: 'seat conflict', anchorHints: ['x'], weight: 'must' }],
  traps: [{ id: 'typo', summary: 'a typo' }],
  cardCount: { min: 1, max: 3 },
};

const CARD: FocusDecisionInput = {
  anchor: 'Up to 3',
  question: 'How many seats?',
  why: 'Sections disagree.',
  stakes: 'shapes',
  options: [{ label: '3' }, { label: '5', detail: 'matches the prompt' }],
  suggested: 1,
  unless: 'support load',
};

const good = (over: Record<string, unknown> = {}) => ({
  index: 0,
  matches: 'seats',
  otherIsRealDecision: false,
  answerableAlone: 2,
  optionsDistinct: 1,
  whySelfContained: 2,
  stakesHonest: 0,
  ...over,
});

describe('parseJudgeOutput', () => {
  it('parses a bare JSON object', () => {
    const r = parseJudgeOutput(JSON.stringify({ cards: [good()] }), 1, EXPECTED);
    expect(r.cards[0]).toMatchObject({ matches: 'seats', optionsDistinct: 1 });
  });
  it('strips a code fence and surrounding prose', () => {
    const text = 'Here you go:\n```json\n' + JSON.stringify({ cards: [good()] }) + '\n```\n';
    expect(parseJudgeOutput(text, 1, EXPECTED).cards).toHaveLength(1);
  });
  it('rejects text with no JSON', () => {
    expect(() => parseJudgeOutput('I cannot grade this.', 1, EXPECTED)).toThrow(/no JSON/);
  });
  it('rejects broken JSON', () => {
    expect(() => parseJudgeOutput('{"cards": [', 1, EXPECTED)).toThrow();
    expect(() => parseJudgeOutput('{"cards": [}', 1, EXPECTED)).toThrow(/not valid JSON/);
  });
  it('rejects a missing cards array or the wrong count', () => {
    expect(() => parseJudgeOutput('{"verdicts": []}', 1, EXPECTED)).toThrow(/cards/);
    expect(() =>
      parseJudgeOutput(JSON.stringify({ cards: [good(), good({ index: 1 })] }), 1, EXPECTED),
    ).toThrow(/2 card/);
  });
  it('rejects unknown ids, bad ratings, bad booleans and repeated indexes', () => {
    const one =
      (c: unknown, n = 1) =>
      () =>
        parseJudgeOutput(JSON.stringify({ cards: c }), n, EXPECTED);
    expect(one([good({ matches: 'nope' })])).toThrow(/unknown matches/);
    expect(one([good({ stakesHonest: 3 })])).toThrow(/stakesHonest/);
    expect(one([good({ answerableAlone: 1.5 })])).toThrow(/answerableAlone/);
    expect(one([good({ otherIsRealDecision: 'yes' })])).toThrow(/boolean/);
    expect(one([good(), good()], 2)).toThrow(/repeated/);
    expect(one([good({ index: 5 })])).toThrow(/bad index/);
  });
  it('accepts trap ids and other', () => {
    const r = parseJudgeOutput(
      JSON.stringify({ cards: [good({ index: 1, matches: 'other' }), good({ matches: 'typo' })] }),
      2,
      EXPECTED,
    );
    expect(r.cards.map((c) => c.matches)).toEqual(['typo', 'other']);
  });
});

describe('runJudge', () => {
  it('retries once on a malformed reply', async () => {
    const replies = ['not json', JSON.stringify({ cards: [good()] })];
    const run = await runJudge({
      doc: 'Up to 3',
      expected: EXPECTED,
      cards: [CARD],
      model: 'm',
      cwd: '/tmp',
      call: async () => replies.shift()!,
    });
    expect(run.raw).toHaveLength(2);
    expect(run.result.cards).toHaveLength(1);
  });
  it('fails with a clear error after two malformed replies', async () => {
    await expect(
      runJudge({
        doc: 'Up to 3',
        expected: EXPECTED,
        cards: [CARD],
        model: 'm',
        cwd: '/tmp',
        call: async () => 'still not json',
      }),
    ).rejects.toThrow(/judge failed twice: judge output has no JSON object/);
  });
});

describe('judge prompt and args', () => {
  it('includes the doc, planted, traps and every card field', () => {
    const p = buildJudgePrompt('THE DOC', EXPECTED, [CARD]);
    for (const s of [
      'THE DOC',
      'seats',
      'seat conflict',
      'typo',
      'How many seats?',
      '[suggested]',
      'support load',
    ]) {
      expect(p).toContain(s);
    }
  });
  it('pins the model and gives the judge no tools', () => {
    const args = buildJudgeArgs('prompt', 'judge-model');
    expect(args).toEqual(expect.arrayContaining(['--model', 'judge-model', '--strict-mcp-config']));
    expect(args[args.indexOf('--allowedTools') + 1]).toBe('');
    expect(args[args.indexOf('--output-format') + 1]).toBe('text');
  });
});
