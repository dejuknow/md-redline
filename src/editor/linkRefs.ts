import type { EditorState, Text } from '@codemirror/state';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import type { SyntaxNode, Tree } from '@lezer/common';

/**
 * Reference links as the reading view reads them. Lezer's markdown parser
 * makes a `Link` node of every `[text]`, `[text][]` and `[text][label]`, but
 * CommonMark (and so the reading view) draws one as a link only when the
 * document defines its label; otherwise it is the literal text, brackets and
 * all. GFM footnote calls (`[^1]`) follow the same rule with footnote
 * definitions (`[^1]: The note.`).
 */

/** A label as CommonMark compares it: whitespace runs collapsed, trimmed,
 *  case folded (micromark's normalizeIdentifier, so `ss` matches `ß`). */
export function normalizeLabel(label: string): string {
  return label
    .replace(/[\t\n\r ]+/g, ' ')
    .replace(/^ | $/g, '')
    .toLowerCase()
    .toUpperCase();
}

interface Definitions {
  /** Normalized labels of the link reference definitions. */
  links: Set<string>;
  /** Normalized labels (without the caret) of the footnote definitions. */
  notes: Set<string>;
}

// Nodes whose text is never a definition or a footnote's label.
const OPAQUE = new Set([
  'FencedCode',
  'CodeBlock',
  'HTMLBlock',
  'CommentBlock',
  'Table',
  'InlineCode',
  'HTMLTag',
  'Comment',
  'Autolink',
  'URL',
]);

const cache = new WeakMap<Tree, { doc: Text; value: Definitions }>();

/** The whole document's tree, as the decorations draw from it: a definition
 *  below the parsed part would otherwise leave a link above drawn literal. */
function fullTree(state: EditorState): Tree {
  return ensureSyntaxTree(state, state.doc.length, 100) ?? syntaxTree(state);
}

function definitions(state: EditorState): Definitions {
  const tree = fullTree(state);
  const hit = cache.get(tree);
  if (hit && hit.doc === state.doc) return hit.value;
  const value: Definitions = { links: new Set(), notes: new Set() };
  tree.iterate({
    enter: (n) => {
      if (OPAQUE.has(n.name)) return false;
      if (n.name === 'LinkReference') {
        const label = n.node.getChild('LinkLabel');
        const text = label ? state.sliceDoc(label.from + 1, label.to - 1) : '';
        // GFM reads `[^x]: ...` as a footnote definition, whatever follows.
        if (text.startsWith('^')) value.notes.add(normalizeLabel(text.slice(1)));
        else if (label) value.links.add(normalizeLabel(text));
        return false;
      }
      if (n.name === 'Link') {
        // A footnote definition: `[^label]:` opening a line (after any
        // quote or list syntax). GFM lets one interrupt a paragraph, so it
        // need not open a block in lezer's parse.
        const label = shortcutLabel(state, n.node);
        if (label?.startsWith('^') && state.sliceDoc(n.to, n.to + 1) === ':') {
          const line = state.doc.lineAt(n.from);
          if (LINE_PREFIX.test(state.sliceDoc(line.from, n.from)))
            value.notes.add(normalizeLabel(label.slice(1)));
        }
        return false;
      }
    },
  });
  cache.set(tree, { doc: state.doc, value });
  return value;
}

/** Quote marks, a list marker and indentation: what may come before a
 *  footnote definition on its line. */
const LINE_PREFIX = /^[ \t]*(?:>[ \t]?)*[ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)?$/;

/** The closing `]` of a link's or image's text. */
function closeMark(node: SyntaxNode): SyntaxNode | null {
  const marks = node.getChildren('LinkMark');
  return marks.length > 1 ? marks[1] : null;
}

/** The text between the brackets of a `[text]` or `[text][]` reference,
 *  or null for any other form. */
function shortcutLabel(state: EditorState, node: SyntaxNode): string | null {
  const open = node.firstChild;
  const close = closeMark(node);
  if (!open || open.name !== 'LinkMark' || !close) return null;
  const after = close.nextSibling;
  if (after && !(after.name === 'LinkLabel' && after.to - after.from === 2)) return null;
  return state.sliceDoc(open.to, close.from);
}

/**
 * Whether `node` (a `Link` or `Image`) is a reference whose label the
 * document does not define: the reading view draws it as literal text, so
 * the editor must not draw it, reveal it or edit it as a link.
 */
export function isUndefinedReference(state: EditorState, node: SyntaxNode): boolean {
  if (node.name !== 'Link' && node.name !== 'Image') return false;
  const close = closeMark(node);
  if (!close) return false;
  const after = close.nextSibling;
  // An inline link or image: `[text](url)`.
  if (after?.name === 'LinkMark') return false;
  let label: string;
  if (after?.name === 'LinkLabel' && after.to - after.from > 2) {
    label = state.sliceDoc(after.from + 1, after.to - 1);
  } else {
    const text = shortcutLabel(state, node);
    if (text === null) return false;
    const defs = definitions(state);
    if (node.name === 'Link' && text.startsWith('^') && !after)
      return !defs.notes.has(normalizeLabel(text.slice(1)));
    label = text;
  }
  return !definitions(state).links.has(normalizeLabel(label));
}

/**
 * A link's or image's tail: from the closing `]` of its text to its end, so
 * `](url "title")`, `][label]`, `][]` or `]`. Hidden as one range, so the
 * space between a URL and its title goes with them.
 */
export function linkTail(node: SyntaxNode): { from: number; to: number } | null {
  const close = closeMark(node);
  return close ? { from: close.from, to: node.to } : null;
}
