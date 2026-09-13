import { type EditorState, RangeSetBuilder, type Extension } from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
} from '@codemirror/view';
import { syntaxTree, ensureSyntaxTree } from '@codemirror/language';

// Lezer markdown node names for the syntax punctuation we hide off the active
// line: heading hashes, emphasis/strong stars, inline-code backticks, and GFM
// strikethrough tildes. These map exactly to the in-scope prose constructs.
const HIDDEN_MARK_NODES = new Set([
  'HeaderMark',
  'EmphasisMark',
  'CodeMark',
  'StrikethroughMark',
]);

// Inside these, content is verbatim source (edit-as-source) and nothing is
// hidden. Note `CodeMark` is emitted both for inline-code backticks AND for
// fenced-code fences — without this guard the fence ``` lines would vanish.
const VERBATIM_PARENTS = new Set(['FencedCode', 'CodeBlock', 'HTMLBlock']);

function insideVerbatimBlock(node: { node: { parent: unknown } }): boolean {
  let parent = (node.node as { parent: { name: string; parent: unknown } | null }).parent;
  while (parent) {
    if (VERBATIM_PARENTS.has(parent.name)) return true;
    parent = parent.parent as { name: string; parent: unknown } | null;
  }
  return false;
}

function activeLineNumbers(state: EditorState): Set<number> {
  const lines = new Set<number>();
  for (const range of state.selection.ranges) {
    const startLine = state.doc.lineAt(range.from).number;
    const endLine = state.doc.lineAt(range.to).number;
    for (let n = startLine; n <= endLine; n++) lines.add(n);
  }
  return lines;
}

/**
 * Ranges of markdown syntax punctuation to hide so the document reads as
 * rendered prose. A mark on a line that intersects the selection is left
 * visible (revealed) so the user can edit the raw syntax on the active line.
 */
export function computeHiddenSyntaxRanges(
  state: EditorState,
): Array<{ from: number; to: number }> {
  const tree = ensureSyntaxTree(state, state.doc.length, 5000) ?? syntaxTree(state);
  const active = activeLineNumbers(state);
  const out: Array<{ from: number; to: number }> = [];
  tree.iterate({
    enter: (node) => {
      if (!HIDDEN_MARK_NODES.has(node.name)) return;
      if (node.from === node.to) return;
      // Never hide fence backticks or anything inside a code/HTML block.
      if (insideVerbatimBlock(node)) return;
      const line = state.doc.lineAt(node.from);
      if (active.has(line.number)) return;
      out.push({ from: node.from, to: node.to });
    },
  });
  out.sort((a, b) => a.from - b.from);
  return out;
}

function buildDecorations(state: EditorState): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  for (const { from, to } of computeHiddenSyntaxRanges(state)) {
    builder.add(from, to, Decoration.replace({}));
  }
  return builder.finish();
}

/**
 * Live-preview: hide markdown syntax punctuation on every line except the one
 * the cursor is on, giving a rendered look while keeping the raw markdown in the
 * buffer. Recomputes on document and selection changes.
 */
export function livePreview(): Extension {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = buildDecorations(view.state);
      }
      update(update: ViewUpdate) {
        if (update.docChanged || update.selectionSet || update.viewportChanged) {
          this.decorations = buildDecorations(update.state);
        }
      }
    },
    { decorations: (v) => v.decorations },
  );
}
