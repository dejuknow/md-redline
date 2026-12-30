import { describe, it, expect } from 'vitest';
import type { MdComment } from '../types';
import {
  AUTHOR_COLOR_COUNT,
  addAuthors,
  assignAuthorColors,
  hashString,
  usualAuthorColor,
} from './author-colors';

describe('hashString', () => {
  it('returns a non-negative number', () => {
    expect(hashString('test')).toBeGreaterThanOrEqual(0);
    expect(hashString('another string')).toBeGreaterThanOrEqual(0);
  });

  it('returns the same hash for the same input', () => {
    expect(hashString('hello')).toBe(hashString('hello'));
  });

  it('returns different hashes for different inputs', () => {
    expect(hashString('alice')).not.toBe(hashString('bob'));
  });

  it('returns 0 for empty string', () => {
    expect(hashString('')).toBe(0);
  });

  it('handles single character', () => {
    expect(hashString('a')).toBeGreaterThanOrEqual(0);
  });
});

describe('usualAuthorColor', () => {
  it('is steady for a name and always in range', () => {
    for (const name of ['Alice', 'Bob', 'Claude', '']) {
      const color = usualAuthorColor(name);
      expect(color).toBe(usualAuthorColor(name));
      expect(color).toBeGreaterThanOrEqual(0);
      expect(color).toBeLessThan(AUTHOR_COLOR_COUNT);
    }
  });

  it('survives a name that is not a string', () => {
    expect(usualAuthorColor(42 as unknown as string)).toBe(usualAuthorColor(''));
  });
});

describe('assignAuthorColors', () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
  const comment = (
    author: string,
    minute: number,
    replies: [string, number][] = [],
  ): MdComment => ({
    id: `${author}-${minute}`,
    anchor: 'a',
    text: 't',
    author,
    timestamp: at(minute),
    replies: replies.map(([name, m]) => ({
      id: `${name}-${m}`,
      text: 'r',
      author: name,
      timestamp: at(m),
    })),
  });

  it('parts two authors whose usual color is the same', () => {
    // The clash that started this: both names hash to amber.
    expect(usualAuthorColor('Dennis')).toBe(usualAuthorColor('Codex'));
    const colors = assignAuthorColors([comment('Dennis', 1, [['Codex', 2]])]);
    expect(colors.get('Dennis')).toBe(usualAuthorColor('Dennis'));
    expect(colors.get('Codex')).not.toBe(colors.get('Dennis'));
  });

  it('goes by who wrote first, not by place in the document', () => {
    const colors = assignAuthorColors([comment('Codex', 5), comment('Dennis', 1)]);
    expect(colors.get('Dennis')).toBe(usualAuthorColor('Dennis'));
  });

  it('never changes a color in use when someone new writes', () => {
    const before = [comment('Dennis', 1, [['Codex', 2]])];
    const old = assignAuthorColors(before);
    const now = assignAuthorColors([comment('Claude', 9), comment('Cursor', 8), ...before]);
    for (const [author, color] of old) expect(now.get(author)).toBe(color);
  });

  it('gives eight authors eight colors, then repeats without hanging', () => {
    const names = Array.from({ length: 10 }, (_, i) => `Author ${i}`);
    const colors = assignAuthorColors(names.map((name, i) => comment(name, i)));
    expect(new Set(names.slice(0, 8).map((n) => colors.get(n))).size).toBe(8);
    expect(colors.get('Author 9')).toBe(usualAuthorColor('Author 9'));
  });

  it('keeps every color when the author who wrote first is deleted', () => {
    const known = assignAuthorColors([comment('Dennis', 1), comment('Codex', 2)]);
    expect(assignAuthorColors([comment('Codex', 2)], known)).toBe(known);
  });

  it('keeps every color when someone new arrives with an earlier date', () => {
    // Agents invent timestamps, so a late arrival can claim to be the first.
    const known = assignAuthorColors([comment('Dennis', 5)]);
    const now = assignAuthorColors([comment('Codex', 1), comment('Dennis', 5)], known);
    expect(now.get('Dennis')).toBe(known.get('Dennis'));
    expect(now.get('Codex')).not.toBe(now.get('Dennis'));
  });

  it('gives a name that has not posted yet a free color', () => {
    const colors = addAuthors(assignAuthorColors([comment('Codex', 1)]), ['Dennis', 'Codex']);
    expect(colors.get('Codex')).toBe(usualAuthorColor('Codex'));
    expect(colors.get('Dennis')).not.toBe(colors.get('Codex'));
  });

  it('puts an author with no usable timestamp last', () => {
    const colors = assignAuthorColors([
      { ...comment('Codex', 1), timestamp: 'soon' },
      comment('Dennis', 9),
    ]);
    expect(colors.get('Dennis')).toBe(usualAuthorColor('Dennis'));
  });
});
