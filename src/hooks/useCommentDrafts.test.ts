// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { renderHook, cleanup } from '@testing-library/react';

import { useCommentDrafts } from './useCommentDrafts';
import type { SelectionInfo } from '../types';

function makeSelection(text: string): SelectionInfo {
  return {
    text,
    rect: new DOMRect(0, 0, 10, 10),
    contextBefore: '',
    contextAfter: '',
    offset: 0,
  };
}

interface Props {
  surfaceFile: string | null;
  selection: SelectionInfo | null;
  /** The file's markdown; defaults to one that never changes. */
  docText?: string;
  /** The diff overlay is showing the file; defaults to false. */
  underDiff?: boolean;
  pendingSelection?: SelectionInfo | null;
}

/**
 * The hook with a stand-in for useSelection's clear. The test moves
 * `selection` itself, the way a render after the real one would.
 */
function setup(initial: Props) {
  const clearSelection = vi.fn();
  const view = renderHook(
    (props: Props) =>
      useCommentDrafts({
        docText: 'unchanged document',
        underDiff: false,
        ...props,
        clearSelection,
      }),
    { initialProps: initial },
  );
  return { ...view, clearSelection };
}

afterEach(() => {
  cleanup();
});

describe('useCommentDrafts', () => {
  it('clears the selection when the form loses its file', () => {
    const sel = makeSelection('valid credentials');
    const h = setup({ surfaceFile: '/a.md', selection: sel });

    h.rerender({ surfaceFile: null, selection: sel });

    expect(h.clearSelection).toHaveBeenCalledTimes(1);
  });

  it('clears the selection when one file gives way to another', () => {
    const sel = makeSelection('in a');
    const h = setup({ surfaceFile: '/a.md', selection: sel });

    h.rerender({ surfaceFile: '/b.md', selection: sel });

    expect(h.clearSelection).toHaveBeenCalledTimes(1);
  });

  it('does not clear anything when a file first shows', () => {
    const h = setup({ surfaceFile: null, selection: null });

    h.rerender({ surfaceFile: '/a.md', selection: null });

    expect(h.clearSelection).not.toHaveBeenCalled();
  });

  it("marks a selection still on screen from the file just left as another file's", () => {
    const sel = makeSelection('target phrase');
    const h = setup({ surfaceFile: '/a.md', selection: sel });
    expect(h.result.current.selectionStale).toBe(false);

    // The commit that switches files, before the selection is cleared.
    h.rerender({ surfaceFile: '/b.md', selection: sel });
    expect(h.result.current.selectionStale).toBe(true);

    h.rerender({ surfaceFile: '/b.md', selection: null });
    expect(h.result.current.selectionStale).toBe(false);
    const next = makeSelection('on b');
    h.rerender({ surfaceFile: '/b.md', selection: next });
    expect(h.result.current.selectionStale).toBe(false);
  });

  describe('when the selection was made in the diff view', () => {
    it('only matches while the diff still shows', () => {
      const sel = makeSelection('target phrase');
      const h = setup({ surfaceFile: '/a.md', selection: sel, underDiff: true });
      expect(h.result.current.selectionUnderDiff).toBe(true);

      h.rerender({ surfaceFile: '/a.md', selection: sel, underDiff: false });
      // Its offset was read over the diff's text, deleted blocks included.
      expect(h.result.current.selectionUnplaceable).toBe(true);
      expect(h.result.current.unplaceableReason).toBe('diff');

      h.rerender({ surfaceFile: '/a.md', selection: sel, underDiff: true });
      expect(h.result.current.selectionUnplaceable).toBe(false);
      expect(h.result.current.unplaceableReason).toBeNull();
    });

    it('lets a selection made in the plain view stay placeable over the diff', () => {
      const sel = makeSelection('target phrase');
      const h = setup({ surfaceFile: '/a.md', selection: sel });
      expect(h.result.current.selectionUnderDiff).toBe(false);

      h.rerender({ surfaceFile: '/a.md', selection: sel, underDiff: true });

      expect(h.result.current.selectionUnplaceable).toBe(false);
    });
  });

  it('reports no selection document with nothing committed', () => {
    const h = setup({ surfaceFile: '/a.md', selection: null });
    expect(h.result.current.selectionDoc).toBeNull();
    expect(h.result.current.selectionUnderDiff).toBeNull();
    expect(h.result.current.unplaceableReason).toBeNull();
  });

  // #212: a form left open is judged by the markdown its selection was made on.
  describe('when the file changes under a form that stays open', () => {
    const ORIGINAL = 'original document';
    const EDITED = 'edited document';

    function openForm() {
      const sel = makeSelection('TODO');
      const h = setup({ surfaceFile: '/a.md', selection: sel, docText: ORIGINAL });
      return { h, sel };
    }

    it('is postable while the file is unchanged', () => {
      const { h } = openForm();

      expect(h.result.current.selectionUnplaceable).toBe(false);
      expect(h.result.current.unplaceableReason).toBeNull();
      expect(h.result.current.selectionDoc).toBe(ORIGINAL);
    });

    it('stops being postable when an edit lands, and says the file changed', () => {
      const { h, sel } = openForm();
      h.rerender({ surfaceFile: '/a.md', selection: sel, docText: EDITED });

      expect(h.result.current.selectionUnplaceable).toBe(true);
      expect(h.result.current.unplaceableReason).toBe('changed');
      // Submit checks the source it writes against the original.
      expect(h.result.current.selectionDoc).toBe(ORIGINAL);
    });

    it('is postable again if the file goes back to what it was', () => {
      const { h, sel } = openForm();
      h.rerender({ surfaceFile: '/a.md', selection: sel, docText: EDITED });
      h.rerender({ surfaceFile: '/a.md', selection: sel, docText: ORIGINAL });

      expect(h.result.current.selectionUnplaceable).toBe(false);
    });

    it('judges a plain selection with no form the same way', () => {
      const sel = makeSelection('TODO');
      const h = setup({ surfaceFile: '/a.md', selection: sel, docText: ORIGINAL });
      h.rerender({ surfaceFile: '/a.md', selection: sel, docText: EDITED });

      expect(h.result.current.unplaceableReason).toBe('changed');
    });

    it('lets a selection made after the edit be placed', () => {
      const { h, sel } = openForm();
      h.rerender({ surfaceFile: '/a.md', selection: sel, docText: EDITED });
      const next = makeSelection('TODO');
      h.rerender({ surfaceFile: '/a.md', selection: next, docText: EDITED });

      expect(h.result.current.selectionUnplaceable).toBe(false);
      expect(h.result.current.selectionDoc).toBe(EDITED);
    });

    // Touch and pen: committed only when the reader taps, by which time an
    // edit may have landed. The selection was made on the markdown before it.
    it('judges a pending selection by the markdown it was made on', () => {
      const sel = makeSelection('TODO');
      const h = setup({ surfaceFile: '/a.md', selection: null, docText: ORIGINAL });
      h.rerender({
        surfaceFile: '/a.md',
        selection: null,
        pendingSelection: sel,
        docText: ORIGINAL,
      });
      h.rerender({ surfaceFile: '/a.md', selection: null, pendingSelection: sel, docText: EDITED });
      // The tap commits the same object.
      h.rerender({ surfaceFile: '/a.md', selection: sel, pendingSelection: null, docText: EDITED });

      expect(h.result.current.unplaceableReason).toBe('changed');
      expect(h.result.current.selectionDoc).toBe(ORIGINAL);
    });

    it('stops a selection made in the diff view when the diff is hidden', () => {
      const sel = makeSelection('TODO');
      const h = setup({ surfaceFile: '/a.md', selection: sel, docText: ORIGINAL, underDiff: true });
      h.rerender({ surfaceFile: '/a.md', selection: sel, docText: ORIGINAL, underDiff: false });

      expect(h.result.current.unplaceableReason).toBe('diff');
    });
  });
});
