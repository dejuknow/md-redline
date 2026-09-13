import { StateField, RangeSetBuilder, type Extension } from '@codemirror/state';
import { Decoration, type DecorationSet, EditorView } from '@codemirror/view';
import { createCommentMarkerRegex, parseComments } from '../lib/comment-parser';

/** All `<!-- @comment{...} -->` marker spans in `text`, in document order. */
export function markerRanges(text: string): Array<{ from: number; to: number }> {
  const re = createCommentMarkerRegex();
  const out: Array<{ from: number; to: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    out.push({ from: m.index, to: m.index + m[0].length });
  }
  return out;
}

function buildDecorations(text: string): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  for (const { from, to } of markerRanges(text)) {
    // Hide the marker entirely (no widget). A visible chip interrupts the text
    // mid-word; the comment is still shown in the rendered view and sidebar.
    // The marker bytes stay in the buffer and round-trip on commit.
    builder.add(from, to, Decoration.replace({}));
  }
  return builder.finish();
}

/** Decoration set marking every comment marker as an atomic chip. */
export const markerChipField = StateField.define<DecorationSet>({
  create: (state) => buildDecorations(state.doc.toString()),
  update(value, tr) {
    if (!tr.docChanged) return value;
    return buildDecorations(tr.state.doc.toString());
  },
  provide: (f) => EditorView.decorations.from(f),
});

// Since markers are hidden, give a subtle in-editor signal that a comment is
// anchored here by underlaying its anchor text. Uses Decoration.set (not the
// builder) so overlapping comment anchors are allowed.
function buildAnchorMarks(text: string): DecorationSet {
  const { comments, cleanToRawOffset } = parseComments(text);
  const ranges = [];
  for (const c of comments) {
    if (c.cleanOffset == null || !c.anchor) continue;
    const from = cleanToRawOffset(c.cleanOffset);
    const to = cleanToRawOffset(c.cleanOffset + c.anchor.length);
    if (to > from) ranges.push(Decoration.mark({ class: 'cm-comment-anchor' }).range(from, to));
  }
  return Decoration.set(ranges, true);
}

/** Decoration set highlighting the anchored text of every comment. */
export const commentAnchorField = StateField.define<DecorationSet>({
  create: (state) => buildAnchorMarks(state.doc.toString()),
  update(value, tr) {
    if (!tr.docChanged) return value;
    return buildAnchorMarks(tr.state.doc.toString());
  },
  provide: (f) => EditorView.decorations.from(f),
});

/**
 * Extension that renders comment markers as atomic, read-only chips: the cursor
 * skips over them, they can't be split or typed into, and the marker bytes
 * round-trip verbatim in the document. Also subtly highlights the anchored text
 * so the hidden comment is still discoverable while editing.
 */
export function commentMarkerChips(): Extension {
  return [
    markerChipField,
    commentAnchorField,
    EditorView.atomicRanges.of((view) => view.state.field(markerChipField)),
  ];
}
