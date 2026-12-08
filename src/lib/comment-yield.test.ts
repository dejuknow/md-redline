import { describe, expect, it } from 'vitest';
import { addReply, insertComment, removeComment, resolveComment } from './comment-parser';
import { commentLoss, isCommentOnlyChange } from './comment-yield';

const base = '# Plan\n\nThe first paragraph.\n\nThe second paragraph.\n';
const withA = insertComment(base, 'first', 'Why?', 'Dennis', undefined, undefined, undefined, 'a');

describe('isCommentOnlyChange', () => {
  it('is true for a comment added, replied to, resolved or deleted', () => {
    expect(isCommentOnlyChange(base, withA)).toBe(true);
    expect(isCommentOnlyChange(withA, addReply(withA, 'a', 'Because.', 'Dennis'))).toBe(true);
    expect(isCommentOnlyChange(withA, resolveComment(withA, 'a'))).toBe(true);
    expect(isCommentOnlyChange(withA, removeComment(withA, 'a'))).toBe(true);
  });

  it('is false when prose changed too, or nothing did', () => {
    expect(isCommentOnlyChange(base, withA.replace('second', 'other'))).toBe(false);
    expect(isCommentOnlyChange(base, base.replace('first', 'opening'))).toBe(false);
    expect(isCommentOnlyChange(withA, withA)).toBe(false);
  });
});

describe('commentLoss', () => {
  const disk = base.replace('The second paragraph.', 'An agent rewrote this.');

  it('names a new comment the disk version lacks', () => {
    expect(commentLoss(base, withA, disk)).toEqual({ newIds: ['a'], otherChanges: 0 });
  });

  it('counts replies, resolves and deletes on comments the disk still has', () => {
    const diskA = insertComment(
      disk,
      'first',
      'Why?',
      'Dennis',
      undefined,
      undefined,
      undefined,
      'a',
    );
    expect(commentLoss(withA, resolveComment(withA, 'a'), diskA).otherChanges).toBe(1);
    expect(commentLoss(withA, addReply(withA, 'a', 'Ok.', 'Dennis'), diskA).otherChanges).toBe(1);
    expect(commentLoss(withA, removeComment(withA, 'a'), diskA).otherChanges).toBe(1);
  });

  it('does not count a change the disk version already has, or a delete it also made', () => {
    const resolved = resolveComment(withA, 'a');
    expect(commentLoss(withA, resolved, resolved)).toEqual({ newIds: [], otherChanges: 0 });
    expect(commentLoss(withA, removeComment(withA, 'a'), disk)).toEqual({
      newIds: [],
      otherChanges: 0,
    });
  });
});
