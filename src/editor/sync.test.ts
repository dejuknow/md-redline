import { describe, it, expect } from 'vitest';
import { minimalReplace } from './sync';

describe('minimalReplace', () => {
  it('returns null for identical text', () => {
    expect(minimalReplace('abc', 'abc')).toBeNull();
  });
  it('finds an insertion', () => {
    expect(minimalReplace('ab', 'aXb')).toEqual({ from: 1, to: 1, insert: 'X' });
  });
  it('finds a deletion', () => {
    expect(minimalReplace('aXb', 'ab')).toEqual({ from: 1, to: 2, insert: '' });
  });
  it('handles a marker inserted before repeated text', () => {
    const cur = 'foo foo';
    const next = 'foo <!-- @comment{"id":"1"} -->foo';
    const r = minimalReplace(cur, next)!;
    expect(cur.slice(0, r.from) + r.insert + cur.slice(r.to)).toBe(next);
  });
});
