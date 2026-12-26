import { type EditorState, type Extension, StateEffect, StateField } from '@codemirror/state';
import { Decoration, type DecorationSet } from '@codemirror/view';
import {
  findAnchorSpans,
  parseComments,
  resolveAnchorOffset,
  stripInlineFormatting,
} from '../lib/comment-parser';
import type { DraftSelection } from '../lib/comment-drafts';
import type { Span } from './comments';
import { nestedMarks } from './markNesting';

/** The attribute a draft's mark carries its id in. Kept apart from
 *  data-comment-ids so the comment click and menu handlers never take a
 *  draft id for a comment's. */
export const DRAFT_MARK = 'data-draft-ids';

/**
 * Raw-document span of a parked draft's words: the place its comment would be
 * written if it were posted now (resolveAnchorOffset, as insertComment uses),
 * so the editor paints it where the reading view does. Null when the words
 * cannot be placed.
 */
export function locateDraft(text: string, sel: DraftSelection): Span | null {
  if (!sel.text) return null;
  const { cleanMarkdown: clean, cleanToRawOffset } = parseComments(text);
  const start = resolveAnchorOffset(clean, sel.text, {
    contextBefore: sel.contextBefore,
    contextAfter: sel.contextAfter,
    hintOffset: sel.offset,
  });
  if (start === null) return null;
  let span: { start: number; end: number } | null = null;
  if (clean.startsWith(sel.text, start)) span = { start, end: start + sel.text.length };
  else {
    // Words across list items or quote lines, stored without the syntax
    // between them: the occurrence nearest the resolved start.
    const spans = findAnchorSpans(clean, sel.text);
    if (spans.length > 0) {
      span = spans.reduce((a, b) =>
        Math.abs(b.start - start) < Math.abs(a.start - start) ? b : a,
      );
    } else {
      // Words with inline formatting inside them (`**foo** bar`).
      const { plain, toCleanOffset, toPlainOffset } = stripInlineFormatting(clean);
      const p = toPlainOffset(start);
      if (plain.startsWith(sel.text, p)) span = { start, end: toCleanOffset(p + sel.text.length) };
    }
  }
  if (!span) return null;
  const from = cleanToRawOffset(span.start);
  const to = cleanToRawOffset(span.end);
  return to > from ? { from, to } : null;
}

export const setDraftSpans = StateEffect.define<Map<string, Span>>();

/** The painted drafts whose words overlap `from`..`to`, for a widget that
 *  draws them itself (a table's grid). */
export function draftSpansIn(
  state: EditorState,
  from: number,
  to: number,
): Array<{ id: string; from: number; to: number }> {
  const out = [];
  for (const [id, span] of state.field(draftField, false) ?? []) {
    if (span.to > from && span.from < to) out.push({ id, ...span });
  }
  return out;
}

/** Each painted draft's span, mapped through edits until the caller sends a
 *  new set. A draft whose words are deleted outright drops out. */
export const draftField = StateField.define<Map<string, Span>>({
  create: () => new Map(),
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setDraftSpans)) return e.value;
    if (!tr.docChanged || value.size === 0) return value;
    const out = new Map<string, Span>();
    for (const [id, s] of value) {
      const from = tr.changes.mapPos(s.from, 1);
      const to = tr.changes.mapPos(s.to, -1);
      if (to > from) out.set(id, { from, to });
    }
    return out;
  },
});

/** The painted drafts' marks. */
const draftMarks = StateField.define<{ spans: Map<string, Span>; decos: DecorationSet }>({
  create: (state) => drawn(state.field(draftField)),
  update(value, tr) {
    const spans = tr.state.field(draftField);
    return spans === value.spans ? value : drawn(spans);
  },
});

function drawn(spans: Map<string, Span>) {
  const decos = Decoration.set(
    [...spans].map(([id, { from, to }]) =>
      Decoration.mark({
        tagName: 'mark',
        class: 'comment-highlight-draft',
        attributes: { [DRAFT_MARK]: id },
      }).range(from, to),
    ),
    true,
  );
  return { spans, decos };
}

export function paintedDrafts(): Extension {
  return [draftField, draftMarks, nestedMarks((state) => state.field(draftMarks).decos)];
}
