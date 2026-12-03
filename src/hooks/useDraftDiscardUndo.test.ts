// @vitest-environment jsdom

import { describe, it, expect, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useUndoSlot } from './useUndoSlot';
import { useDraftDiscardUndo } from './useDraftDiscardUndo';
import type { StoredDraft } from '../lib/comment-drafts';

const removed: StoredDraft = {
  id: 'draft:1',
  commentId: 'c-1',
  file: '/a.md',
  author: 'Dennis',
  text: 'a thought',
  prefillPristine: false,
  failed: false,
  selection: { text: 'anchor', contextBefore: '', contextAfter: '', offset: 0 },
  underDiff: false,
  docHash: 'h',
  rev: 4,
  createdAt: 1,
  updatedAt: 2,
};

function setup(activeFilePath: string | null = '/a.md') {
  const restore = vi.fn();
  const showToast = vi.fn();
  const { result } = renderHook(() => {
    const slot = useUndoSlot(activeFilePath);
    const onDiscard = useDraftDiscardUndo({ undoSlot: slot, restore, showToast });
    return { slot, onDiscard };
  });
  return { result, restore, showToast };
}

describe('useDraftDiscardUndo', () => {
  it('offers an undo entry and a toast with an Undo action', () => {
    const { result, showToast } = setup();
    act(() => result.current.onDiscard(removed));
    expect(result.current.slot.available).toMatchObject({
      kind: 'draft-discard',
      what: 'draft',
      filePath: '/a.md',
    });
    expect(showToast).toHaveBeenCalledWith('Draft discarded.', 'info', {
      label: 'Undo',
      onClick: expect.any(Function),
    });
  });

  it('undo brings a discarded draft back', () => {
    const { result, restore, showToast } = setup();
    act(() => result.current.onDiscard(removed));
    act(() => {
      result.current.slot.undoLast();
    });
    expect(restore).toHaveBeenCalledWith(removed);
    expect(showToast).toHaveBeenLastCalledWith('Draft restored.', 'info');
    expect(result.current.slot.available).toBeNull();
  });

  it('Undo from the toast and Cmd+Z restore a discarded draft once', () => {
    const { result, restore, showToast } = setup();
    act(() => result.current.onDiscard(removed));
    const toastUndo = showToast.mock.calls[0][2].onClick as () => void;
    act(() => toastUndo());
    act(() => {
      result.current.slot.undoLast();
    });
    act(() => toastUndo());
    expect(restore).toHaveBeenCalledTimes(1);
  });

  it('Cmd+Z then the toast Undo restores once too', () => {
    const { result, restore, showToast } = setup();
    act(() => result.current.onDiscard(removed));
    const toastUndo = showToast.mock.calls[0][2].onClick as () => void;
    act(() => {
      result.current.slot.undoLast();
    });
    act(() => toastUndo());
    expect(restore).toHaveBeenCalledTimes(1);
  });

  it('a newer undo replaces the draft one', () => {
    const { result, restore, showToast } = setup();
    act(() => result.current.onDiscard(removed));
    const toastUndo = showToast.mock.calls[0][2].onClick as () => void;
    act(() =>
      result.current.slot.offer({
        kind: 'comment-delete',
        what: 'delete',
        filePath: '/a.md',
        run: vi.fn(),
      }),
    );
    act(() => toastUndo());
    expect(restore).not.toHaveBeenCalled();
  });
});
