import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { remapSelection } from '../lib/selection-remap';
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
   * docText trails the live text (an edit's save is still pending). A new
   * selection is recorded once it lands, not against the older text.
   */
  docPending?: boolean;
  /**
   * The rendered view showing the file is the diff overlay, whose page text
   * includes deleted blocks. A selection's offset and context read there do
   * not hold in the plain viewer.
   */
  underDiff: boolean;
  /**
   * The page's visible text as the viewer shows it now, which a selection's
   * offset and context are read from. Read when a selection is made and again
   * when the file changes, so a selection the edit did not reach moves with
   * its words instead of being refused. Without it, any change refuses the
   * selection.
   */
  readPageText?: () => string | null;
  /**
   * Called before paint with the committed selection and where it sits on the
   * changed page, for the caller to commit in its place. Returns false when it
   * could not, which refuses the selection. Without it, any change refuses
   * the selection.
   */
  onSelectionMoved?: (from: SelectionInfo, to: SelectionInfo) => boolean;
  clearSelection: () => void;
}

interface MadeOn {
  selection: SelectionInfo | null;
  docText: string;
  underDiff: boolean;
  /** The page's visible text when the selection was made, if it could be read. */
  pageText: string | null;
}

/**
 * Tracks which document the committed selection was made on (#196, #212).
 *
 * A selection is only placeable on the markdown it was made on. If the file
 * changed meanwhile, the selection may now point at other words, or at a copy
 * of the same words the reader never chose, and the words alone cannot prove
 * which. Their position can: when the diff between the page before the edit
 * and after it shows the edit left the selected words alone, the selection is
 * moved to where they are now, before paint, and nothing tells the reader.
 * Otherwise it is unplaceable, and the form says so. Comments added, resolved or replied to do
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
  docPending = false,
  underDiff,
  readPageText,
  onSelectionMoved,
  clearSelection,
}: Params) {
  const readPageTextRef = useRef(readPageText);
  readPageTextRef.current = readPageText;
  const onSelectionMovedRef = useRef(onSelectionMoved);
  onSelectionMovedRef.current = onSelectionMoved;

  // The markdown and the view each selection was made on, read when the
  // selection first shows up here. Recorded from committed renders only, in a
  // layout effect, which runs before the form's report.
  const selectionDocRef = useRef<MadeOn>({ selection: null, docText, underDiff, pageText: null });
  // The file, markdown and view the committed selection was made in, as state
  // so a render can tell a selection that is still another file's, or one
  // whose file has changed under an open form (#212).
  const [owner, setOwner] = useState<{
    selection: SelectionInfo | null;
    file: string | null;
    doc: string;
    underDiff: boolean;
    pageText: string | null;
  }>({ selection: null, file: null, doc: docText, underDiff, pageText: null });
  // The markdown and view a pending selection was made on, for when it is
  // committed.
  const pendingDocRef = useRef<MadeOn>({ selection: null, docText, underDiff, pageText: null });
  useLayoutEffect(() => {
    if (docPending) return;
    // After the viewer's own layout effect, so the page read is the one the
    // selection was made on.
    const pageText = () => readPageTextRef.current?.() ?? null;
    if (pendingSelection !== null && pendingDocRef.current.selection !== pendingSelection) {
      pendingDocRef.current = {
        selection: pendingSelection,
        docText,
        underDiff,
        pageText: pageText(),
      };
    }
    if (selectionDocRef.current.selection !== selection) {
      const pending = pendingDocRef.current;
      const madeOn =
        selection !== null && pending.selection === selection
          ? pending
          : { selection, docText, underDiff, pageText: selection !== null ? pageText() : null };
      selectionDocRef.current = madeOn;
      setOwner({
        selection,
        file: surfaceFile,
        doc: madeOn.docText,
        underDiff: madeOn.underDiff,
        pageText: madeOn.pageText,
      });
    }
  }, [selection, pendingSelection, docText, docPending, underDiff, surfaceFile]);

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

  // The file changed under the committed selection, which may yet move with
  // its words: decided before paint, from the page the viewer has just built,
  // and until then neither refused nor painted. Not across the diff overlay,
  // whose page text has the deleted blocks in it.
  const [refused, setRefused] = useState<{ selection: SelectionInfo; doc: string } | null>(null);
  const moving =
    madeOn !== null &&
    madeOn.doc !== docText &&
    madeOn.pageText !== null &&
    !madeOn.underDiff &&
    !underDiff &&
    !(refused !== null && refused.selection === madeOn.selection && refused.doc === docText);
  const movingFrom = moving ? madeOn.selection : null;
  const movingFromPage = moving ? madeOn.pageText : null;
  useLayoutEffect(() => {
    if (movingFrom === null || movingFromPage === null) return;
    const page = readPageTextRef.current?.() ?? null;
    const moved = page !== null ? remapSelection(movingFrom, movingFromPage, page) : null;
    const onMoved = onSelectionMovedRef.current;
    // Committed in place of the old one; the layout effect above then records
    // it as made on the page shown now.
    if (moved === null || !onMoved?.(movingFrom, { ...movingFrom, ...moved })) {
      setRefused({ selection: movingFrom, doc: docText });
    }
  }, [movingFrom, movingFromPage, docText]);

  const reason: 'changed' | 'diff' | null =
    madeOn === null
      ? null
      : madeOn.doc !== docText
        ? moving
          ? null
          : 'changed'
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
    /**
     * The file changed under the committed selection, and whether it moves
     * with its words is decided before this render paints. Not painted
     * meanwhile: its offset is the old page's.
     */
    selectionMoving: moving,
  };
}
