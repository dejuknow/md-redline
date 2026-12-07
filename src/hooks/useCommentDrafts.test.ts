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
  readPageText?: () => string | null;
  onSelectionMoved?: (from: SelectionInfo, to: SelectionInfo) => boolean;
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

  describe('when the file changes under a selection', () => {
    const before = [
      'An opening paragraph, long enough to hold forty characters of context.',
      'The reader selected the target phrase in this sentence of the page.',
      'A closing paragraph, long enough to hold forty characters of context.',
    ].join('\n');
    function selectionOn(page: string, text: string): SelectionInfo {
      const offset = page.indexOf(text);
      return {
        text,
        rect: new DOMRect(0, 0, 10, 10),
        contextBefore: page.slice(Math.max(0, offset - 40), offset),
        contextAfter: page.slice(offset + text.length, offset + text.length + 40),
        offset,
      };
    }
    /** The page the viewer shows, which a test swaps as the file changes. */
    function pageReader(initial: string) {
      const page = { text: initial };
      return { page, read: () => page.text };
    }

    it('moves the selection with its words when the edit is elsewhere', () => {
      const sel = selectionOn(before, 'target phrase');
      const { page, read } = pageReader(before);
      const onSelectionMoved = vi.fn<(from: SelectionInfo, to: SelectionInfo) => boolean>(
        () => true,
      );
      const props = { surfaceFile: '/a.md', readPageText: read, onSelectionMoved };
      const h = setup({ ...props, selection: sel, docText: 'v1' });

      const after = before.replace('An opening paragraph', 'A much longer opening paragraph');
      page.text = after;
      h.rerender({ ...props, selection: sel, docText: 'v2' });

      expect(onSelectionMoved).toHaveBeenCalledTimes(1);
      const [from, to] = onSelectionMoved.mock.calls[0];
      expect(from).toBe(sel);
      expect(to).toMatchObject(selectionOn(after, 'target phrase'));
      expect(to.rect).toBe(sel.rect);
      // Never refused while it moves.
      expect(h.result.current.unplaceableReason).toBeNull();
      expect(h.result.current.selectionMoving).toBe(true);

      // The caller commits it; it is then made on the page shown now.
      h.rerender({ ...props, selection: to, docText: 'v2' });
      expect(h.result.current.selectionMoving).toBe(false);
      expect(h.result.current.selectionUnplaceable).toBe(false);
      expect(h.result.current.selectionDoc).toBe('v2');
    });

    it('refuses the selection when the edit reaches its words', () => {
      const sel = selectionOn(before, 'target phrase');
      const { page, read } = pageReader(before);
      const onSelectionMoved = vi.fn<(from: SelectionInfo, to: SelectionInfo) => boolean>(
        () => true,
      );
      const props = { surfaceFile: '/a.md', readPageText: read, onSelectionMoved };
      const h = setup({ ...props, selection: sel, docText: 'v1' });

      page.text = before.replace('target phrase', 'other phrase');
      h.rerender({ ...props, selection: sel, docText: 'v2' });

      expect(onSelectionMoved).not.toHaveBeenCalled();
      expect(h.result.current.unplaceableReason).toBe('changed');
      expect(h.result.current.selectionMoving).toBe(false);

      // The words coming back makes it placeable again, as before.
      page.text = before;
      h.rerender({ ...props, selection: sel, docText: 'v1' });
      expect(h.result.current.unplaceableReason).toBeNull();
    });

    it('tries again on the next change after a refusal', () => {
      const sel = selectionOn(before, 'target phrase');
      const { page, read } = pageReader(before);
      const onSelectionMoved = vi.fn<(from: SelectionInfo, to: SelectionInfo) => boolean>(
        () => true,
      );
      const props = { surfaceFile: '/a.md', readPageText: read, onSelectionMoved };
      const h = setup({ ...props, selection: sel, docText: 'v1' });

      page.text = before.replace('target phrase', 'other phrase');
      h.rerender({ ...props, selection: sel, docText: 'v2' });
      expect(h.result.current.unplaceableReason).toBe('changed');

      page.text = before.replace('A closing', 'One closing');
      h.rerender({ ...props, selection: sel, docText: 'v3' });
      expect(onSelectionMoved).toHaveBeenCalledTimes(1);
    });

    it('refuses the selection when the caller could not commit the move', () => {
      const sel = selectionOn(before, 'target phrase');
      const { page, read } = pageReader(before);
      const onSelectionMoved = vi.fn<(from: SelectionInfo, to: SelectionInfo) => boolean>(
        () => false,
      );
      const props = { surfaceFile: '/a.md', readPageText: read, onSelectionMoved };
      const h = setup({ ...props, selection: sel, docText: 'v1' });

      page.text = before.replace('A closing', 'One closing');
      h.rerender({ ...props, selection: sel, docText: 'v2' });

      expect(onSelectionMoved).toHaveBeenCalledTimes(1);
      expect(h.result.current.unplaceableReason).toBe('changed');
    });

    it('refuses the selection when the changed page cannot be read', () => {
      const sel = selectionOn(before, 'target phrase');
      const page: { text: string | null } = { text: before };
      const onSelectionMoved = vi.fn<(from: SelectionInfo, to: SelectionInfo) => boolean>(
        () => true,
      );
      const props = { surfaceFile: '/a.md', readPageText: () => page.text, onSelectionMoved };
      const h = setup({ ...props, selection: sel, docText: 'v1' });

      // A diagram is still being drawn, say.
      page.text = null;
      h.rerender({ ...props, selection: sel, docText: 'v2' });

      expect(onSelectionMoved).not.toHaveBeenCalled();
      expect(h.result.current.unplaceableReason).toBe('changed');
    });

    it('refuses any change without a page to read', () => {
      const sel = selectionOn(before, 'target phrase');
      const h = setup({ surfaceFile: '/a.md', selection: sel, docText: 'v1' });
      h.rerender({ surfaceFile: '/a.md', selection: sel, docText: 'v2' });
      expect(h.result.current.unplaceableReason).toBe('changed');
    });

    it('does not move a selection across the diff view', () => {
      const sel = selectionOn(before, 'target phrase');
      const { page, read } = pageReader(before);
      const onSelectionMoved = vi.fn<(from: SelectionInfo, to: SelectionInfo) => boolean>(
        () => true,
      );
      const props = { surfaceFile: '/a.md', readPageText: read, onSelectionMoved, underDiff: true };
      const h = setup({ ...props, selection: sel, docText: 'v1' });
      page.text = before.replace('An opening', 'One opening');
      h.rerender({ ...props, selection: sel, docText: 'v2' });
      expect(onSelectionMoved).not.toHaveBeenCalled();
      expect(h.result.current.unplaceableReason).toBe('changed');
    });
  });
});
