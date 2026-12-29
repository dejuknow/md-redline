import { describe, expect, it } from 'vitest';
import { mergeReaderEdit } from './reader-edits';

describe('mergeReaderEdit', () => {
  it('keeps the first starting point across saves', () => {
    const first = mergeReaderEdit(undefined, 'A', 'B');
    expect(mergeReaderEdit(first, 'B', 'C')).toEqual({ before: 'A', after: 'C' });
  });

  it('drops an edit the reader undid', () => {
    expect(mergeReaderEdit({ before: 'A', after: 'B' }, 'B', 'A')).toBeUndefined();
  });

  it('still reports going back to the old text over an agent change in between', () => {
    // A -> B by the reader, B -> C by the agent, C -> A by the reader: the
    // agent last wrote C, so A is news to it.
    expect(mergeReaderEdit({ before: 'A', after: 'B' }, 'C', 'A')).toEqual({
      before: null,
      after: 'A',
    });
  });

  it('reports a file the reader put back, whatever it holds later', () => {
    const restored = mergeReaderEdit(undefined, null, 'A');
    expect(restored).toEqual({ before: null, after: 'A' });
    expect(mergeReaderEdit(restored, 'A', 'B')).toEqual({ before: null, after: 'B' });
  });
});
