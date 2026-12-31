// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { insertComment, parseComments } from '../lib/comment-parser';
import { REMOVED_COMMENTS_STORAGE_KEY, useRemovedComments } from './useRemovedComments';

const PATH = '/docs/plan.md';
const PAGE = '# Plan\n\nThe beta opens in week one.\n';
const RAW = insertComment(PAGE, 'week one', 'Which week?', 'Sam', '', '', undefined, 'c1');
const { comments } = parseComments(RAW);

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const open = () => renderHook(() => useRemovedComments()).result;
type Hook = ReturnType<typeof open>;
const idsIn = (hook: Hook, path = PATH) => hook.current.read(path).map((r) => r.comment.id);
/** Word of a write to storage reaches the other windows. */
const hear = () =>
  act(() => {
    window.dispatchEvent(new StorageEvent('storage', { key: REMOVED_COMMENTS_STORAGE_KEY }));
  });

describe('useRemovedComments', () => {
  it('keeps what was taken out over a reload, without the page it was on', () => {
    const hook = open();
    act(() => hook.current.note(PATH, comments, PAGE));
    expect(idsIn(hook)).toEqual(['c1']);
    expect(localStorage.getItem(REMOVED_COMMENTS_STORAGE_KEY)).not.toContain('# Plan');
    const reloaded = open();
    expect(idsIn(reloaded)).toEqual(['c1']);
    expect(reloaded.current.putBack(PATH, 'c1', PAGE)).toBe(RAW);
  });

  it('goes by the page it was on while it knows it', () => {
    const hook = open();
    act(() => hook.current.note(PATH, comments, PAGE));
    const now = PAGE.replace('The beta opens in week one', 'It opens in June') + '\nMore.\n';
    expect(hook.current.putBack(PATH, 'c1', now)).toMatch(/-->It opens in June/);
    expect(hook.current.putBack(PATH, 'other', now)).toBeNull();
  });

  it('drops one once it is on disk, and not before', () => {
    const hook = open();
    act(() => hook.current.note(PATH, comments, PAGE));
    hook.current.putBack(PATH, 'c1', PAGE);
    act(() => hook.current.noteOnDisk(PATH, PAGE));
    expect(idsIn(hook)).toEqual(['c1']);
    act(() => hook.current.noteOnDisk('/docs/other.md', RAW));
    expect(idsIn(hook)).toEqual(['c1']);
    act(() => hook.current.noteOnDisk(PATH, RAW));
    expect(idsIn(hook)).toEqual([]);
    expect(localStorage.getItem(REMOVED_COMMENTS_STORAGE_KEY)).toBe('{}');
  });

  it('writes nothing when there is nothing to change', () => {
    const hook = open();
    const set = vi.spyOn(Storage.prototype, 'setItem');
    act(() => {
      hook.current.note(PATH, [], PAGE);
      hook.current.noteOnDisk(PATH, RAW);
    });
    expect(set).not.toHaveBeenCalled();
  });

  it('is the same in another window', () => {
    const [here, other] = [open(), open()];
    act(() => here.current.note(PATH, comments, PAGE));
    // It finds the same one gone before word of it comes.
    act(() => other.current.note(PATH, comments, PAGE));
    expect(idsIn(other)).toEqual(['c1']);
    act(() => here.current.noteOnDisk(PATH, RAW));
    hear();
    expect(idsIn(other)).toEqual([]);
  });

  it('goes with the file when it is renamed or trashed', () => {
    const hook = open();
    act(() => hook.current.note(PATH, comments, PAGE));
    act(() => hook.current.rename(PATH, '/docs/new.md'));
    expect([idsIn(hook), idsIn(hook, '/docs/new.md')]).toEqual([[], ['c1']]);
    // With the page it was on.
    const now = PAGE.replace('The beta opens in week one', 'It opens in June');
    expect(hook.current.putBack('/docs/new.md', 'c1', now)).toMatch(/-->It opens in June/);
    act(() => hook.current.forget('/docs/new.md'));
    expect(idsIn(hook, '/docs/new.md')).toEqual([]);
  });

  it('still has them in this window when storage refuses', () => {
    const hook = open();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('full');
    });
    act(() => hook.current.note(PATH, comments, PAGE));
    act(() => hook.current.note(PATH, [{ ...comments[0], id: 'c2' }], PAGE));
    expect(idsIn(hook)).toEqual(['c1', 'c2']);
  });
});
