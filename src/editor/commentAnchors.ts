import { Facet, StateField, type Extension } from '@codemirror/state';
import { Decoration, type DecorationSet, EditorView } from '@codemirror/view';
import { parseComments } from '../lib/comment-parser';

/**
 * Paints each comment's anchored text the way the rendered view does: a
 * `mark`-style decoration carrying `data-comment-ids`, which is exactly what
 * the comments rail measures to place its cards. The marker bytes themselves
 * are hidden by the marker-chip field; only the anchor is visible.
 */

export const activeCommentFacet = Facet.define<string | null, string | null>({
  combine: (v) => v[0] ?? null,
});

/**
 * `cleanOffset` is where the marker sits, which is a hint, not the anchor's
 * position: a marker on its own line precedes the list bullet of the line it
 * annotates. Search for the anchor text nearest the hint, like the viewer does.
 */
function locateAnchor(clean: string, anchor: string, hint?: number): number | null {
  if (!anchor) return null;
  const h = hint ?? 0;
  const after = clean.indexOf(anchor, h);
  const before = clean.lastIndexOf(anchor, h);
  if (after === -1 && before === -1) return null;
  if (after === -1) return before;
  if (before === -1) return after;
  return after - h <= h - before ? after : before;
}

function build(text: string, activeId: string | null): DecorationSet {
  const { comments, cleanMarkdown, cleanToRawOffset } = parseComments(text);
  const ranges = [];
  for (const c of comments) {
    const at = locateAnchor(cleanMarkdown, c.anchor, c.cleanOffset);
    if (at == null) continue;
    const from = cleanToRawOffset(at);
    const to = cleanToRawOffset(at + c.anchor.length);
    if (to <= from) continue;
    const isActive = c.id === activeId;
    ranges.push(
      Decoration.mark({
        class: `comment-highlight cm-comment-anchor${isActive ? ' comment-highlight-active' : ''}`,
        attributes: { 'data-comment-ids': c.id },
      }).range(from, to),
    );
  }
  return Decoration.set(ranges, true);
}

const field = StateField.define<DecorationSet>({
  create: (s) => build(s.doc.toString(), s.facet(activeCommentFacet)),
  update(value, tr) {
    const activeChanged =
      tr.startState.facet(activeCommentFacet) !== tr.state.facet(activeCommentFacet);
    if (!tr.docChanged && !activeChanged) return value;
    return build(tr.state.doc.toString(), tr.state.facet(activeCommentFacet));
  },
  provide: (f) => EditorView.decorations.from(f),
});

/** Raw-document range of a comment's anchor, or null when it can't be located. */
export function anchorRange(text: string, id: string): { from: number; to: number } | null {
  const { comments, cleanMarkdown, cleanToRawOffset } = parseComments(text);
  const c = comments.find((x) => x.id === id);
  if (!c) return null;
  const at = locateAnchor(cleanMarkdown, c.anchor, c.cleanOffset);
  if (at == null) return null;
  return { from: cleanToRawOffset(at), to: cleanToRawOffset(at + c.anchor.length) };
}

export function commentAnchors(): Extension {
  return field;
}
