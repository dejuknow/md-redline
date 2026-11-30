import { describe, it, expect } from 'vitest';
import {
  draftPostBlocker,
  draftStaleReason,
  hashDocKey,
  isDraftId,
  isMeaningfulDraftText,
  countUnpostedDrafts,
  liveDrafts,
  newDraftIds,
  type StoredDraft,
} from './comment-drafts';
import { insertComment, parseComments } from './comment-parser';

function draft(over: Partial<StoredDraft> = {}): StoredDraft {
  return {
    id: 'draft:1',
    commentId: 'c1',
    file: '/a.md',
    author: 'User',
    text: 'hello',
    prefillPristine: false,
    failed: false,
    selection: { text: 'x', contextBefore: '', contextAfter: '', offset: 0 },
    underDiff: false,
    docHash: 'h1',
    rev: 1,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

const NOW = { docHash: 'h1', underDiff: false, maxLength: 10 };

describe('comment drafts', () => {
  it('hashDocKey is deterministic and differs for different keys', () => {
    expect(hashDocKey('a\u0000b')).toBe(hashDocKey('a\u0000b'));
    expect(hashDocKey('a\u0000b')).not.toBe(hashDocKey('a\u0000c'));
  });

  it('isMeaningfulDraftText ignores whitespace and untouched prefills', () => {
    expect(isMeaningfulDraftText('  ', false)).toBe(false);
    expect(isMeaningfulDraftText('x', true)).toBe(false);
    expect(isMeaningfulDraftText('x', false)).toBe(true);
  });

  it('draftStaleReason reports changed and diff, else null', () => {
    expect(draftStaleReason(draft(), { docHash: 'h1', underDiff: false })).toBeNull();
    expect(draftStaleReason(draft(), { docHash: 'h2', underDiff: false })).toBe('changed');
    expect(draftStaleReason(draft({ underDiff: true }), { docHash: 'h1', underDiff: false })).toBe(
      'diff',
    );
    expect(
      draftStaleReason(draft({ underDiff: true }), { docHash: 'h1', underDiff: true }),
    ).toBeNull();
  });

  it('liveDrafts drops a draft whose comment is already in the file', () => {
    const a = draft({ id: 'draft:a', commentId: 'ca' });
    const b = draft({ id: 'draft:b', commentId: 'cb' });
    expect(liveDrafts([a, b], new Set(['ca']))).toEqual([b]);
  });

  it('countUnpostedDrafts leaves out a draft whose comment is in the content', () => {
    const a = draft({ id: 'draft:a', commentId: 'ca' });
    const b = draft({ id: 'draft:b', commentId: 'cb' });
    expect(countUnpostedDrafts([a, b], ['ca', 'other'])).toBe(1);
    expect(countUnpostedDrafts([a, b], [])).toBe(2);
    expect(countUnpostedDrafts([a, b], undefined)).toBe(2);
  });

  it('draftPostBlocker applies stale, failed, empty, too-long in order', () => {
    expect(draftPostBlocker(draft(), NOW)).toBeNull();
    expect(draftPostBlocker(draft({ failed: true, text: '' }), { ...NOW, docHash: 'h2' })).toBe(
      'changed',
    );
    expect(draftPostBlocker(draft({ failed: true, text: '' }), NOW)).toBe('failed');
    expect(draftPostBlocker(draft({ text: '  ' }), NOW)).toBe('empty');
    expect(draftPostBlocker(draft({ prefillPristine: true }), NOW)).toBe('empty');
    expect(draftPostBlocker(draft({ text: 'x'.repeat(11) }), NOW)).toBe('too-long');
    expect(draftPostBlocker(draft({ text: 'x'.repeat(10) }), NOW)).toBeNull();
  });

  it('newDraftIds gives a draft id and a commentId the parser accepts', () => {
    const { id, commentId } = newDraftIds();
    expect(isDraftId(id)).toBe(true);
    expect(isDraftId(commentId)).toBe(false);
    expect(newDraftIds().id).not.toBe(id);
    const out = insertComment('Hello world', 'world', 'note', 'User', '', '', 6, commentId);
    expect(parseComments(out).comments.map((c) => c.id)).toEqual([commentId]);
  });
});
