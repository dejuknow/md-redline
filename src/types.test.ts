import { describe, it, expect } from 'vitest';
import { decisionVerdict, getEffectiveStatus, isDecision, verdictLabel } from './types';
import type { DecisionSpec, MdComment } from './types';

function makeComment(overrides: Partial<MdComment> = {}): MdComment {
  return {
    id: 'test-id',
    anchor: 'some text',
    text: 'a comment',
    author: 'User',
    timestamp: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('getEffectiveStatus', () => {
  it("returns 'open' when status is 'open'", () => {
    expect(getEffectiveStatus(makeComment({ status: 'open' }))).toBe('open');
  });

  it("returns 'resolved' when status is 'resolved'", () => {
    expect(getEffectiveStatus(makeComment({ status: 'resolved' }))).toBe('resolved');
  });

  it("returns 'resolved' when status is 'accepted' (legacy backward compat)", () => {
    const comment = makeComment();
    // Cast to bypass type checking since 'accepted' is a legacy value
    (comment as unknown as Record<string, unknown>).status = 'accepted';
    expect(getEffectiveStatus(comment)).toBe('resolved');
  });

  it("returns 'resolved' when resolved boolean is true (legacy)", () => {
    expect(getEffectiveStatus(makeComment({ resolved: true }))).toBe('resolved');
  });

  it("returns 'open' when no status and no resolved field", () => {
    expect(getEffectiveStatus(makeComment())).toBe('open');
  });

  it("returns 'open' when status is undefined and resolved is false", () => {
    expect(getEffectiveStatus(makeComment({ status: undefined, resolved: false }))).toBe('open');
  });
});

// A decision marker is JSON in the user's own file, so these cases are the
// ones a hand edit (or a find-and-replace across the document) produces.
const spec = (over: Record<string, unknown> = {}): DecisionSpec =>
  ({
    why: 'Only conversion lever.',
    stakes: 'blocks',
    options: [{ label: 'Keep' }, { label: 'Raise', detail: 'to 5' }],
    ...over,
  }) as DecisionSpec;

const decision = (over: Record<string, unknown> = {}) => makeComment({ decision: spec(over) });

describe('isDecision', () => {
  it('accepts a well-formed decision', () => {
    expect(isDecision(decision())).toBe(true);
    expect(isDecision(decision({ suggested: 1 }))).toBe(true);
    expect(isDecision(decision({ cites: [{ anchor: 'cap is 3', note: 'here' }] }))).toBe(true);
  });

  it('rejects a comment with no decision at all', () => {
    expect(isDecision(makeComment())).toBe(false);
    expect(isDecision(makeComment({ decision: null as unknown as DecisionSpec }))).toBe(false);
    expect(isDecision(makeComment({ decision: 'yes' as unknown as DecisionSpec }))).toBe(false);
  });

  it('rejects options that are not labelled objects', () => {
    expect(isDecision(decision({ options: [null, null] }))).toBe(false);
    expect(isDecision(decision({ options: ['Keep', 'Raise'] }))).toBe(false);
    expect(isDecision(decision({ options: [{ label: 'Keep' }, { label: '' }] }))).toBe(false);
    expect(
      isDecision(decision({ options: [{ label: 'Keep' }, { label: 'Raise', detail: 7 }] })),
    ).toBe(false);
    // One option is a statement, not a decision.
    expect(isDecision(decision({ options: [{ label: 'Keep' }] }))).toBe(false);
    expect(isDecision(decision({ options: 'Keep' }))).toBe(false);
  });

  it('rejects a cites field that is not an array of anchored objects', () => {
    expect(isDecision(decision({ cites: 'x' }))).toBe(false);
    expect(isDecision(decision({ cites: [{ note: 'no anchor' }] }))).toBe(false);
    expect(isDecision(decision({ cites: [null] }))).toBe(false);
  });

  it('rejects an unknown stakes tier and a non-string why', () => {
    expect(isDecision(decision({ stakes: 'huge' }))).toBe(false);
    expect(isDecision(decision({ stakes: undefined }))).toBe(false);
    expect(isDecision(decision({ why: 42 }))).toBe(false);
  });

  it('rejects a suggested index that does not point at an option', () => {
    expect(isDecision(decision({ suggested: 9 }))).toBe(false);
    expect(isDecision(decision({ suggested: -1 }))).toBe(false);
    expect(isDecision(decision({ suggested: 1.5 }))).toBe(false);
    expect(isDecision(decision({ suggested: '1' }))).toBe(false);
  });
});

describe('decisionVerdict', () => {
  const reply = (over: Record<string, unknown> = {}) => ({
    id: 'r1',
    text: '',
    author: 'Dennis',
    timestamp: '2024-01-01T00:00:00.000Z',
    ...over,
  });

  it('returns null when no reply carries a verdict', () => {
    expect(decisionVerdict(decision())).toBeNull();
    expect(decisionVerdict(makeComment({ replies: [] }))).toBeNull();
    // An agent reply (mdr_comment) has no verdict, so a Discuss round-trip
    // cannot masquerade as an answer.
    expect(
      decisionVerdict(makeComment({ replies: [reply({ id: 'r-agent', author: 'Claude' })] })),
    ).toBeNull();
  });

  it('picks the last verdict reply, with its note and id', () => {
    const c = makeComment({
      replies: [
        reply({ id: 'r1', text: 'first', verdict: { option: 0 } }),
        reply({ id: 'r-agent', text: 'context', author: 'Claude' }),
        reply({ id: 'r2', text: 'final', verdict: { discuss: true } }),
      ],
    });
    expect(decisionVerdict(c)).toEqual({
      verdict: { discuss: true },
      note: 'final',
      replyId: 'r2',
    });
  });

  it('reads an own answer', () => {
    const c = makeComment({ replies: [reply({ text: 'keep it', verdict: { own: true } })] });
    expect(decisionVerdict(c)).toMatchObject({ verdict: { own: true }, note: 'keep it' });
  });

  it('skips a verdict it cannot read, so a hand edit never counts as an answer', () => {
    const c = makeComment({
      replies: [
        reply({ id: 'r1', text: 'real', verdict: { option: 1, label: 'Raise' } }),
        reply({ id: 'r2', text: 'junk', verdict: { maybe: true } }),
        reply({ id: 'r3', text: 'junk', verdict: { option: -1 } }),
        reply({ id: 'r4', text: 'junk', verdict: { own: true, discuss: false } }),
        reply({ id: 'r5', text: 'junk', verdict: { option: 0, own: true } }),
      ],
    });
    expect(decisionVerdict(c)?.replyId).toBe('r1');
  });

  it('reads a legacy option verdict with an empty label', () => {
    const c = makeComment({ replies: [reply({ verdict: { option: 1 } })] });
    expect(decisionVerdict(c)?.verdict).toEqual({ option: 1, label: '' });
  });
});

describe('verdictLabel', () => {
  const spec: DecisionSpec = {
    why: 'w',
    stakes: 'blocks',
    options: [{ label: 'Keep' }, { label: 'Raise' }],
  };
  it('prefers the stored label over the current option text', () => {
    expect(verdictLabel({ option: 1, label: 'Old name' }, spec)).toBe('Old name');
  });
  it('falls back to the option label for a legacy verdict', () => {
    expect(verdictLabel({ option: 1 } as never, spec)).toBe('Raise');
  });
  it('is null for Discuss, an own answer or an out-of-range legacy option', () => {
    expect(verdictLabel({ discuss: true }, spec)).toBeNull();
    expect(verdictLabel({ own: true }, spec)).toBeNull();
    expect(verdictLabel({ option: 9 } as never, spec)).toBeNull();
  });
});
