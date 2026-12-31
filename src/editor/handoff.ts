import { EditorSelection, EditorState, type Extension } from '@codemirror/state';
import { historyField } from '@codemirror/commands';
import type { EditorView } from '@codemirror/view';
import { homesField } from './markersInCode';
import { outsideHistory } from './undoMarkers';

/**
 * What one editor hands the other when the view switches while editing (the
 * rich editor in the rendered view, the source editor in the raw view): the
 * text, the caret, where the caret's line sat on screen and the undo history.
 * Positions are raw offsets in the buffer, which is the same text in both.
 */
export interface EditorHandoff {
  doc: string;
  caret: number;
  /** The top of the caret's own row (not its line's: a wrapped line can
   *  start above the viewport) minus the scroller's top; null when the
   *  caret was outside the viewport. */
  caretTop: number | null;
  /** Start of the first line at or below the scroller's top. */
  topPos: number;
  /** The history field as `EditorState.toJSON` writes it. */
  history: unknown;
  /** What the history does not know (`outsideHistory`), which its undo goes by. */
  outside: unknown;
  /** Where the markers a code fence pushed out go back to (`homesField`). */
  homes: unknown;
}

const CARRIED = { history: historyField, outside: outsideHistory, homes: homesField };

/** Takes the handoff from a view. Settling (an open line, a table) is the
 *  editor's job and comes first. */
export function captureHandoff(view: EditorView, scrollEl: HTMLElement): EditorHandoff {
  const { state } = view;
  const caret = state.selection.main.head;
  const rect = scrollEl.getBoundingClientRect();
  const line = view.lineBlockAt(caret);
  // The caret's own row decides whether it is on screen: a long wrapped
  // line can start above the viewport with the caret inside it.
  const coords = view.coordsAtPos(caret);
  const caretY = coords ? coords.top : view.documentTop + line.top;
  const caretBottom = coords ? coords.bottom : view.documentTop + line.bottom;
  const onScreen = caretBottom > rect.top && caretY < rect.bottom;
  // A row cut by the viewport's edge is handed as fully inside it, so the
  // arriving editor, whose row may be shorter or taller, never puts the
  // caret off screen.
  const caretTop = Math.max(
    0,
    Math.min(caretY - rect.top, rect.bottom - rect.top - (caretBottom - caretY)),
  );
  const first = view.lineBlockAtHeight(rect.top - view.documentTop);
  const topPos =
    view.documentTop + first.top < rect.top - 0.5 && first.to < state.doc.length
      ? first.to + 1
      : first.from;
  const { history, outside, homes } = state.toJSON(CARRIED);
  return {
    doc: state.doc.toString(),
    caret,
    caretTop: onScreen ? caretTop : null,
    topPos,
    history,
    outside,
    homes,
  };
}

const normalize = (text: string) => text.replace(/\r\n?/g, '\n');

/** Whether a handoff is for `doc` (line endings aside): the arriving editor
 *  then starts from it rather than from a fresh mount. */
export function handoffFits(h: EditorHandoff | null | undefined, doc: string): h is EditorHandoff {
  return !!h && normalize(h.doc) === normalize(doc);
}

/**
 * The arriving editor's state from a handoff: `doc` with the handed caret and
 * undo history. Null when `doc` is not the handed text (line endings aside:
 * the buffer splits on either). History the receiving editor cannot load
 * gives a fresh state with the same text and caret instead. Effects a history
 * event carried (the rich editor's open-line records) do not survive JSON;
 * the changes do.
 */
export function stateFromHandoff(
  h: EditorHandoff,
  doc: string,
  extensions: Extension[],
): EditorState | null {
  if (!handoffFits(h, doc)) return null;
  try {
    return EditorState.fromJSON(
      {
        doc,
        selection: { ranges: [{ anchor: h.caret, head: h.caret }], main: 0 },
        history: h.history,
        outside: h.outside,
        homes: h.homes,
      },
      { extensions },
      CARRIED,
    );
  } catch {
    const fresh = EditorState.create({ doc, extensions });
    return fresh.update({
      selection: EditorSelection.cursor(Math.max(0, Math.min(h.caret, fresh.doc.length))),
    }).state;
  }
}

/** Where the arriving editor puts the page: the caret's row at its height
 *  when it was on screen (`pos` is the caret, whose own row is aligned),
 *  else the top line at the top. */
export function handoffTarget(h: EditorHandoff): { pos: number; y: number } {
  return h.caretTop !== null ? { pos: h.caret, y: h.caretTop } : { pos: h.topPos, y: 0 };
}

/** An editor's first state: from the handoff when it fits `doc`, else fresh. */
export function initialState({
  doc,
  handoff,
  extensions,
}: {
  doc: string;
  handoff?: EditorHandoff | null;
  extensions: Extension[];
}): EditorState {
  return (
    (handoff ? stateFromHandoff(handoff, doc, extensions) : null) ??
    EditorState.create({ doc, extensions })
  );
}
