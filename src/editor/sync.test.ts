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
  it('treats a CRLF-only difference from the normalised doc as no change', () => {
    const cur = 'line1\nline2\nline3';
    const next = 'line1\r\nline2\r\nline3';
    expect(minimalReplace(cur, next)).toBeNull();
  });
  it('reports a real edit inside a CRLF next with LF-only insert text', () => {
    const cur = 'line1\nline2\nline3';
    const next = 'line1\r\nlineTWO\r\nline3';
    const r = minimalReplace(cur, next)!;
    expect(r.insert).not.toContain('\r');
    expect(cur.slice(0, r.from) + r.insert + cur.slice(r.to)).toBe('line1\nlineTWO\nline3');
  });
});
