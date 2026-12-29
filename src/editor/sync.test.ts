import { describe, it, expect } from 'vitest';
import { minimalReplaces } from './sync';

/** `cur` with the replaces applied, checking they are in order and apart. */
function apply(cur: string, next: string) {
  const replaces = minimalReplaces(cur, next)!;
  let out = '';
  let pos = 0;
  for (const r of replaces) {
    expect(r.from).toBeGreaterThanOrEqual(pos);
    out += cur.slice(pos, r.from) + r.insert;
    pos = r.to;
  }
  return out + cur.slice(pos);
}

describe('minimalReplaces', () => {
  it('returns null for identical text', () => {
    expect(minimalReplaces('abc', 'abc')).toBeNull();
  });
  it('finds an insertion', () => {
    expect(minimalReplaces('ab', 'aXb')).toEqual([{ from: 1, to: 1, insert: 'X' }]);
  });
  it('finds a deletion', () => {
    expect(minimalReplaces('aXb', 'ab')).toEqual([{ from: 1, to: 2, insert: '' }]);
  });
  it('handles a marker inserted before repeated text', () => {
    const cur = 'foo foo';
    const next = 'foo <!-- @comment{"id":"1"} -->foo';
    expect(minimalReplaces(cur, next)).toHaveLength(1);
    expect(apply(cur, next)).toBe(next);
  });
  it('takes one of two touching markers out, or puts it in, whole', () => {
    const [one, two] = ['1', '2'].map((id) => `<!-- @comment{"id":"${id}","text":"a"} -->`);
    const both = `on ${one}${two}word`;
    expect(minimalReplaces(both, `on ${two}word`)).toEqual([
      { from: 3, to: 3 + one.length, insert: '' },
    ]);
    expect(minimalReplaces(`on ${two}word`, both)).toEqual([{ from: 3, to: 3, insert: one }]);
  });
  it('takes one insertion for what it is, where the words read otherwise', () => {
    const space = [{ from: 3, to: 3, insert: ' ' }];
    expect(minimalReplaces('foobar bar tail', 'foo bar bar tail')).toEqual(space);
    // Beside a change on another line too.
    expect(minimalReplaces('foobar bar tail\nx\ny\n', 'foo bar bar tail\nx\nz\n')).toEqual([
      ...space,
      { from: 18, to: 19, insert: 'z' },
    ]);
    // A reply put into a marker, and taken out again.
    const [bare, replied] = ['', ',"replies":[]'].map((r) => `a <!-- @comment{"id":"1"${r}} -->b`);
    expect(minimalReplaces(bare, replied)).toHaveLength(1);
    expect(minimalReplaces(replied, bare)).toEqual([
      { from: replied.indexOf(',"replies'), to: replied.indexOf('} -->'), insert: '' },
    ]);
  });
  it('leaves what lies between two changed places alone, on other lines or the same one', () => {
    expect(minimalReplaces('one\ntwo\nthree\nfour\n', 'ONE\ntwo\nthree\nFOUR\n')).toEqual([
      { from: 0, to: 3, insert: 'ONE' },
      { from: 14, to: 18, insert: 'FOUR' },
    ]);
    expect(minimalReplaces('the first and last word', 'the 1st and final word')).toEqual([
      { from: 4, to: 7, insert: '1' },
      { from: 14, to: 18, insert: 'final' },
    ]);
  });
  it('turns any text into any other', () => {
    const words = ['a', 'b ', 'cc', '\n', '\n\n', ' ', 'd'];
    let seed = 7;
    const pick = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const make = () => Array.from({ length: pick(14) }, () => words[pick(words.length)]).join('');
    for (let i = 0; i < 2000; i++) {
      const [cur, next] = [make(), make()];
      if (cur !== next) expect(apply(cur, next)).toBe(next);
    }
  });
  it('takes a rewrite too large to search as one replace', () => {
    const cur = Array.from({ length: 900 }, (_, i) => `old ${i}`).join('\n');
    const next = Array.from({ length: 900 }, (_, i) => `new ${i * 7}x`).join('\n');
    expect(minimalReplaces(cur, next)!.length).toBeLessThan(5);
    expect(apply(cur, next)).toBe(next);
  });
  it('treats a CRLF-only difference from the normalised doc as no change', () => {
    const cur = 'line1\nline2\nline3';
    const next = 'line1\r\nline2\r\nline3';
    expect(minimalReplaces(cur, next)).toBeNull();
  });
  it('reports a real edit inside a CRLF next with LF-only insert text', () => {
    const cur = 'line1\nline2\nline3';
    const next = 'line1\r\nlineTWO\r\nline3';
    expect(apply(cur, next)).toBe('line1\nlineTWO\nline3');
  });
});
