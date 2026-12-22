import { describe, expect, it } from 'vitest';
import { Text } from '@codemirror/state';
import { frontmatterLines } from './frontmatter';

const doc = (s: string) => Text.of(s.split('\n'));

describe('frontmatterLines', () => {
  it('finds the block between the fences', () => {
    expect(frontmatterLines(doc('---\na: 1\nb: 2\n---\n\n# Title'))).toEqual({ from: 1, to: 4 });
  });

  it('gives up past 200 lines unless told to read further', () => {
    const keys = Array.from({ length: 250 }, (_, i) => `k${i}: ${i}`).join('\n');
    const long = doc(`---\n${keys}\n---\n\n# Title`);
    expect(frontmatterLines(long)).toBeNull();
    expect(frontmatterLines(long, Infinity)).toEqual({ from: 1, to: 252 });
  });

  it('is null without an opening fence', () => {
    expect(frontmatterLines(doc('# Title\n---\n'))).toBeNull();
  });
});
