import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { SelectionInfo } from '../types';

interface Params {
  /**
   * The file whose comment form can show right now: the active file, loaded,
   * in the rendered view. Null in the raw view, with no file open, and while
   * a file is still loading.
   */
  surfaceFile: string | null;
  /** The committed selection, from useSelection. */
  selection: SelectionInfo | null;
  /**
   * A touch or pen selection not yet committed, from useSelection. Committing
   * it later keeps the same object, and it was made on the markdown on screen
   * now, not on whatever an edit has left by the time the reader taps.
   */
  pendingSelection?: SelectionInfo | null;
  /**
   * The active file's text as a selection reads it: its markdown without
   * comments, and anything else that changes the rendered page. A selection
   * whose file no longer reads as it did when it was made cannot take a
   * comment.
   */
  docText: string;
  /**
   * The rendered view showing the file is the diff overlay, whose page text
   * includes deleted blocks. A selection's offset and context read there do
   * not hold in the plain viewer.
   */
  underDiff: boolean;
  clearSelection: () => void;
}

/**
 * Tracks which document the committed selection was made on (#196, #212).
 *
 * A selection is only placeable on the markdown it was made on. If the file
 * changed meanwhile, the selection may now point at other words, or at a copy
 * of the same words the reader never chose, and nothing on the page can prove
 * which. An edit landing while the reader types makes the selection
 * unplaceable, and the form says so. Comments added, resolved or replied to do
 * not count as a change, since they leave the markdown the reader selects in
 * alone.
 *
 * Also clears the selection when its file leaves the rendered view, since a
 * selection belongs to the document it was made in. Unsent drafts are kept by
 * useDraftSession, which runs after this.
 */
export function useCommentDrafts({
  surfaceFile,
  selection,
  pendingSelection = null,
  docText,
  underDiff,
  clearSelection,
}: Params) {
  // The markdown and the view each selection was made on, read when the
  // selection first shows up here. Recorded from committed renders only, in a
  // layout effect, which runs before the form's report.
  const selectionDocRef = useRef<{
    selection: SelectionInfo | null;
    docText: string;
    underDiff: boolean;
  }>({ selection: null, docText, underDiff });
  // The file, markdown and view the committed selection was made in, as state
  // so a render can tell a selection that is still another file's, or one
  // whose file has changed under an open form (#212).
  const [owner, setOwner] = useState<{
    selection: SelectionInfo | null;
    file: string | null;
    doc: string;
    underDiff: boolean;
  }>({ selection: null, file: null, doc: docText, underDiff });
  // The markdown and view a pending selection was made on, for when it is
  // committed.
  const pendingDocRef = useRef<{
    selection: SelectionInfo | null;
    docText: string;
    underDiff: boolean;
  }>({ selection: null, docText, underDiff });
  useLayoutEffect(() => {
    if (pendingSelection !== null && pendingDocRef.current.selection !== pendingSelection) {
      pendingDocRef.current = { selection: pendingSelection, docText, underDiff };
    }
    if (selectionDocRef.current.selection !== selection) {
      const pending = pendingDocRef.current;
      const madeOn =
        selection !== null && pending.selection === selection
          ? pending
          : { selection, docText, underDiff };
      selectionDocRef.current = madeOn;
      setOwner({
        selection,
        file: surfaceFile,
        doc: madeOn.docText,
        underDiff: madeOn.underDiff,
      });
    }
  }, [selection, pendingSelection, docText, underDiff, surfaceFile]);

  const prevSurfaceRef = useRef(surfaceFile);
  useEffect(() => {
    const prev = prevSurfaceRef.current;
    if (prev === surfaceFile) return;
    prevSurfaceRef.current = surfaceFile;
    // A selection belongs to the document it was made in.
    if (prev !== null) clearSelection();
  }, [surfaceFile, clearSelection]);

  // What the committed selection was made on. A form left open while the file
  // changes is judged against the markdown recorded when its selection was
  // committed (#212).
  const madeOn =
    selection !== null && owner.selection === selection && owner.file === surfaceFile
      ? owner
      : null;

  const reason: 'changed' | 'diff' | null =
    madeOn === null
      ? null
      : madeOn.doc !== docText
        ? 'changed'
        : madeOn.underDiff && !underDiff
          ? 'diff'
          : null;

  return {
    /**
     * The markdown the committed selection was made on, to check the file
     * against again at submit. Null with no committed selection, and for the
     * render or two before a new one is recorded.
     */
    selectionDoc: madeOn?.doc ?? null,
    /** The committed selection was made in the diff overlay. Null with none recorded. */
    selectionUnderDiff: madeOn?.underDiff ?? null,
    /**
     * The committed selection cannot take a comment: the file's markdown is
     * not the one it was made on, or it was made in the diff overlay and the
     * plain viewer shows the file now. Its selection must not be painted
     * either, since the viewer would find the words somewhere else.
     */
    selectionUnplaceable: reason !== null,
    /** Why the committed selection cannot take a comment, or null when it can. */
    unplaceableReason: reason,
    /**
     * The committed selection still belongs to a file that is no longer on
     * screen: the commit that switches files renders before the selection is
     * cleared. Nothing may show or act on it.
     */
    selectionStale:
      selection !== null && owner.selection === selection && owner.file !== surfaceFile,
  };
}
