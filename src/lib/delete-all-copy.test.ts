import { describe, expect, it } from 'vitest';
import { deleteAllMessage } from './delete-all-copy';

describe('deleteAllMessage', () => {
  it('names drafts when there are any, or while they are still loading', () => {
    expect(deleteAllMessage(0)).toContain('delete all comments.');
    expect(deleteAllMessage(2)).toContain('delete all comments and drafts.');
    expect(deleteAllMessage(0, true)).toContain('delete all comments and drafts.');
  });
});
