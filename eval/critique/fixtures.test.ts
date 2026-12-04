import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { discoverCritiqueCases, expectedProblems, validateCases } from './fixtures.js';

const DOC = 'Free gets up to 3 seats.';
const ok = {
  planted: [{ id: 'a', summary: 's', anchorHints: ['3 seats'], weight: 'must' }],
  traps: [{ id: 't', summary: 's' }],
  cardCount: { min: 1, max: 3 },
};

describe('expectedProblems', () => {
  it('accepts a well-formed expectation', () => {
    expect(expectedProblems(ok, DOC)).toEqual([]);
  });
  it('flags an anchor hint that is not verbatim in the doc', () => {
    const bad = { ...ok, planted: [{ ...ok.planted[0], anchorHints: ['4 seats'] }] };
    expect(expectedProblems(bad, DOC).join()).toMatch(/not verbatim/);
  });
  it('flags duplicate ids across planted and traps', () => {
    const bad = { ...ok, traps: [{ id: 'a', summary: 's' }] };
    expect(expectedProblems(bad, DOC).join()).toMatch(/duplicate id a/);
  });
  it('flags min > max and a bad weight', () => {
    const bad = {
      ...ok,
      planted: [{ ...ok.planted[0], weight: 'could' }],
      cardCount: { min: 4, max: 2 },
    };
    const errs = expectedProblems(bad, DOC).join();
    expect(errs).toMatch(/weight/);
    expect(errs).toMatch(/min <= max/);
  });
  it('allows a zero-card minimum only when nothing is planted', () => {
    const zero = { ...ok, cardCount: { min: 0, max: 3 } };
    expect(expectedProblems(zero, DOC).join()).toMatch(/only when nothing is planted/);
    expect(expectedProblems({ ...zero, planted: [] }, DOC)).toEqual([]);
  });
});

describe('shipped fixtures', () => {
  it('are all valid', async () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const cases = await discoverCritiqueCases(join(here, 'fixtures'));
    expect(cases.length).toBeGreaterThanOrEqual(4);
    expect(Object.fromEntries(await validateCases(cases))).toEqual({});
  });
});
