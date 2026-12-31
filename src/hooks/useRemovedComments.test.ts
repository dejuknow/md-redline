// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addReply,
  editComment,
  editReply,
  insertComment,
  parseComments,
  removeComment,
  removeReply,
  resolveComment,
} from '../lib/comment-parser';
import type { Loss } from '../lib/removed-comments';
import { REMOVED_COMMENTS_STORAGE_KEY, useRemovedComments } from './useRemovedComments';

const PATH = '/docs/plan.md';
const PAGE = '# Plan\n\nThe beta opens in week one.\n';
const RAW = insertComment(PAGE, 'week one', 'Which week?', 'Sam', '', '', undefined, 'c1');
const { comments } = parseComments(RAW);
const LOSS: Loss = { comments, page: PAGE, ahead: new Set() };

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
    act(() => hook.current.note(PATH, LOSS));
    expect(idsIn(hook)).toEqual(['c1']);
    expect(localStorage.getItem(REMOVED_COMMENTS_STORAGE_KEY)).not.toContain('# Plan');
    const reloaded = open();
    expect(idsIn(reloaded)).toEqual(['c1']);
    expect(reloaded.current.putBack(PATH, 'c1', PAGE)).toBe(RAW);
  });

  it('goes by the page it was on while it knows it', () => {
    const hook = open();
    act(() => hook.current.note(PATH, LOSS));
    const now = PAGE.replace('The beta opens in week one', 'It opens in June') + '\nMore.\n';
    expect(hook.current.putBack(PATH, 'c1', now)).toMatch(/-->It opens in June/);
    expect(hook.current.putBack(PATH, 'other', now)).toBeNull();
  });

  it('drops one once it is on disk, and not before', () => {
    const hook = open();
    act(() => hook.current.note(PATH, LOSS));
    hook.current.putBack(PATH, 'c1', PAGE);
    act(() => hook.current.noteOnDisk(PATH, PAGE));
    expect(idsIn(hook)).toEqual(['c1']);
    act(() => hook.current.noteOnDisk('/docs/other.md', RAW));
    expect(idsIn(hook)).toEqual(['c1']);
    act(() => hook.current.noteOnDisk(PATH, RAW));
    expect(idsIn(hook)).toEqual([]);
    expect(localStorage.getItem(REMOVED_COMMENTS_STORAGE_KEY)).toBe('{}');
  });

  it('keeps one that came back without all of its words', () => {
    const hook = open();
    const said = addReply(RAW, 'c1', 'Or June?', 'Sam');
    act(() => hook.current.note(PATH, { ...LOSS, comments: parseComments(said).comments }));
    act(() => hook.current.noteOnDisk(PATH, RAW));
    expect(idsIn(hook)).toEqual(['c1']);
    // Its words go to the one that is there.
    expect(hook.current.putBack(PATH, 'c1', RAW)).toBe(said);
    act(() => hook.current.noteOnDisk(PATH, addReply(said, 'c1', 'June.', 'Agent')));
    expect(idsIn(hook)).toEqual([]);
  });

  it('goes by what the reader did to the one in the file', () => {
    const reworded = editComment(RAW, 'c1', 'June?');
    const older = editComment(RAW, 'c1', 'Which?');
    const left = (before: string, after: string) => {
      localStorage.clear();
      const hook = open();
      act(() => hook.current.note(PATH, LOSS));
      act(() => hook.current.noteSaved(PATH, before, after));
      return idsIn(hook).length;
    };
    // Other work of theirs, with or without an older one there.
    expect(left(PAGE, `${PAGE}More.\n`)).toBe(1);
    expect(left(older, `${older}More.\n`)).toBe(1);
    expect(left(older, addReply(older, 'c1', 'Hm.', 'Sam'))).toBe(1);
    // Put back, and reworded before that was saved.
    expect(left(PAGE, RAW)).toBe(0);
    expect(left(PAGE, reworded)).toBe(0);
    // Reworded or finished as it came back.
    expect(left(older, reworded)).toBe(0);
    expect(left(older, resolveComment(older, 'c1'))).toBe(0);
    expect(left(older, removeComment(older, 'c1'))).toBe(0);
  });

  it('takes in what the reader changed in a copy without all of its words', () => {
    const asked = addReply(RAW, 'c1', 'Or June?', 'Sam');
    const full = addReply(asked, 'c1', 'Or May?', 'Sam');
    const [{ replies }] = parseComments(full).comments;
    const after = (change: (raw: string) => string) => {
      localStorage.clear();
      const hook = open();
      act(() => hook.current.note(PATH, { ...LOSS, comments: parseComments(full).comments }));
      const now = change(asked);
      act(() => hook.current.noteSaved(PATH, asked, now));
      const back = hook.current.putBack(PATH, 'c1', now);
      const [c] = parseComments(back!).comments;
      return [c.text, ...(c.replies ?? []).map((r) => r.text)];
    };
    expect(after((raw) => raw)).toEqual(['Which week?', 'Or June?', 'Or May?']);
    expect(after((raw) => editComment(raw, 'c1', 'When?'))).toEqual([
      'When?',
      'Or June?',
      'Or May?',
    ]);
    expect(after((raw) => editReply(raw, 'c1', replies![0].id, 'July?'))).toEqual([
      'Which week?',
      'July?',
      'Or May?',
    ]);
    expect(after((raw) => removeReply(raw, 'c1', replies![0].id))).toEqual([
      'Which week?',
      'Or May?',
    ]);
    expect(after((raw) => addReply(raw, 'c1', 'Hm.', 'Sam'))).toEqual([
      'Which week?',
      'Or June?',
      'Hm.',
      'Or May?',
    ]);
  });

  it('still has the reply made to such a copy when the next has only the others', () => {
    const full = addReply(RAW, 'c1', 'Or June?', 'Sam');
    const hook = open();
    act(() => hook.current.note(PATH, { ...LOSS, comments: parseComments(full).comments }));
    act(() => hook.current.noteSaved(PATH, RAW, addReply(RAW, 'c1', 'Hm.', 'Sam')));
    act(() => hook.current.noteOnDisk(PATH, full));
    const [c] = parseComments(hook.current.putBack(PATH, 'c1', full)!).comments;
    expect(c.replies?.map((r) => r.text)).toEqual(['Or June?', 'Hm.']);
  });

  it('writes nothing when there is nothing to change', () => {
    const hook = open();
    const set = vi.spyOn(Storage.prototype, 'setItem');
    act(() => {
      hook.current.note(PATH, { ...LOSS, comments: [] });
      hook.current.noteOnDisk(PATH, RAW);
      hook.current.noteSaved(PATH, PAGE, RAW);
    });
    expect(set).not.toHaveBeenCalled();
  });

  it('is the same in another window', () => {
    const [here, other] = [open(), open()];
    act(() => here.current.note(PATH, LOSS));
    // It finds the same one gone before word of it comes.
    act(() => other.current.note(PATH, LOSS));
    expect(idsIn(other)).toEqual(['c1']);
    act(() => here.current.noteOnDisk(PATH, RAW));
    hear();
    expect(idsIn(other)).toEqual([]);
  });

  it('has what another window added before word of it comes', () => {
    const newest = addReply(RAW, 'c1', 'Or June?', 'Sam');
    const [here, other] = [open(), open()];
    act(() => here.current.note(PATH, LOSS));
    const more = { ...LOSS, comments: parseComments(newest).comments };
    act(() => other.current.note(PATH, more));
    expect(here.current.read(PATH)[0].comment.replies).toHaveLength(1);
    expect(here.current.putBack(PATH, 'c1', PAGE)).toBe(newest);
  });

  it('has the newest words of two windows, whichever is told last', () => {
    const newest = addReply(RAW, 'c1', 'Or June?', 'Sam');
    const [here, other] = [open(), open()];
    act(() => here.current.note(PATH, { ...LOSS, comments: parseComments(newest).comments }));
    // This one was still behind when it heard.
    act(() => other.current.note(PATH, LOSS));
    hear();
    for (const hook of [here, other]) expect(hook.current.putBack(PATH, 'c1', PAGE)).toBe(newest);
  });

  it('goes with the file when it is renamed or trashed', () => {
    const hook = open();
    act(() => hook.current.note(PATH, LOSS));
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
    act(() => hook.current.note(PATH, LOSS));
    act(() => hook.current.note(PATH, { ...LOSS, comments: [{ ...comments[0], id: 'c2' }] }));
    expect(idsIn(hook)).toEqual(['c1', 'c2']);
    // Also once another window wrote of a file of its own.
    vi.restoreAllMocks();
    const other = open();
    act(() => other.current.note('/docs/other.md', LOSS));
    hear();
    expect(idsIn(hook)).toEqual(['c1', 'c2']);
    expect(idsIn(hook, '/docs/other.md')).toEqual(['c1']);
    // The next write that goes through has them all.
    act(() => hook.current.note('/docs/third.md', LOSS));
    const reloaded = open();
    expect(idsIn(reloaded)).toEqual(['c1', 'c2']);
    expect(idsIn(reloaded, '/docs/other.md')).toEqual(['c1']);
  });

  it('puts what storage refused beside what another window wrote of the same file', () => {
    const [hook, other] = [open(), open()];
    const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('full');
    });
    act(() => hook.current.note(PATH, LOSS));
    refuse.mockRestore();
    act(() => other.current.note(PATH, { ...LOSS, comments: [{ ...comments[0], id: 'c2' }] }));
    hear();
    expect(idsIn(hook).sort()).toEqual(['c1', 'c2']);
    act(() => hook.current.note('/docs/third.md', LOSS));
    expect(idsIn(open()).sort()).toEqual(['c1', 'c2']);
  });
});
