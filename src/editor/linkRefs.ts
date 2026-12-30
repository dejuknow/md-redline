import type { EditorState, Text } from '@codemirror/state';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import type { SyntaxNode, Tree } from '@lezer/common';
import { getFrontmatterRange } from '../lib/comment-parser';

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

/** The containers a definition can sit in; the walk enters nothing else. */
const CONTAINERS = new Set(['Document', 'Blockquote', 'BulletList', 'OrderedList', 'ListItem']);

const byTree = new WeakMap<Tree, { doc: Text; value: Definitions }>();
const byState = new WeakMap<EditorState, Definitions>();

/** The whole document's tree, as the decorations draw from it: a definition
 *  below the parsed part would otherwise leave a link above drawn literal.
 *  Asked once per state (byState), so one update spends one parse budget. */
function fullTree(state: EditorState): Tree {
  return ensureSyntaxTree(state, state.doc.length, 100) ?? syntaxTree(state);
}

/** A label's text as written, without the quote marks and indentation a
 *  label running over lines carries on its continuation lines. */
function labelText(state: EditorState, from: number, to: number): string {
  return state.sliceDoc(from, to).replace(/\n[ \t]*(?:>[ \t]?)*/g, '\n');
}

/** Whether a `^label` is a footnote's: GFM ends a footnote label at
 *  whitespace, so `[^two words]` is an ordinary reference. */
function footnoteLabel(text: string): boolean {
  return text.length > 1 && text.startsWith('^') && !/\s/.test(text);
}

function definitions(state: EditorState): Definitions {
  const known = byState.get(state);
  if (known) return known;
  const tree = fullTree(state);
  const hit = byTree.get(tree);
  const value = hit && hit.doc === state.doc ? hit.value : scan(state, tree);
  if (!hit || hit.value !== value) byTree.set(tree, { doc: state.doc, value });
  byState.set(state, value);
  return value;
}

/** The definitions in the document. Only block structure is walked: a
 *  definition is a block, and a footnote definition's `[^label]` is a link
 *  opening a paragraph's line. Frontmatter is YAML or TOML, never markdown. */
function scan(state: EditorState, tree: Tree): Definitions {
  const value: Definitions = { links: new Set(), notes: new Set() };
  const head = state.sliceDoc(0, 3);
  const fm = head === '---' || head === '+++' ? getFrontmatterRange(state.doc.toString()) : null;
  const fmEnd = fm ? fm.end : 0;
  tree.iterate({
    enter: (n) => {
      if (CONTAINERS.has(n.name)) return true;
      if (n.from < fmEnd) return false;
      if (n.name === 'LinkReference') {
        const label = n.node.getChild('LinkLabel');
        if (!label) return false;
        const text = labelText(state, label.from + 1, label.to - 1);
        // GFM reads `[^x]: ...` as a footnote definition, whatever follows.
        if (footnoteLabel(text)) value.notes.add(normalizeLabel(text.slice(1)));
        else value.links.add(normalizeLabel(text));
        return false;
      }
      if (n.name === 'Paragraph') {
        for (let c = n.node.firstChild; c; c = c.nextSibling) {
          const label = c.name === 'Link' && footnoteOf(state, c);
          if (label && opensNote(state, c)) value.notes.add(normalizeLabel(label.slice(1)));
        }
      }
      return false;
    },
  });
  return value;
}

/** Quote marks, a list marker and indentation: what may come before a
 *  footnote definition on its line. */
const LINE_PREFIX = /^[ \t]*(?:>[ \t]?)*[ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)?$/;

/** The `^label` of a `Link` spelled as a footnote's (`[^label]`), or null. */
function footnoteOf(state: EditorState, node: SyntaxNode): string | null {
  const label = closeMark(node)?.nextSibling ? null : shortcutLabel(state, node);
  return label && footnoteLabel(label) ? label : null;
}

/** Whether `node`, spelled as a footnote's, opens the note: `[^label]:` at the
 *  start of a line (after any quote or list syntax). GFM lets one interrupt a
 *  paragraph, so it need not open a block in lezer's parse. */
function opensNote(state: EditorState, node: SyntaxNode): boolean {
  if (state.sliceDoc(node.to, node.to + 1) !== ':') return false;
  return LINE_PREFIX.test(state.sliceDoc(state.doc.lineAt(node.from).from, node.from));
}

/**
 * What of `node` is a footnote's syntax, or null: a call to a note (`[^1]`), or
 * the label a note opens with (`[^1]: `). The page draws numbers of its own for
 * both, so neither is part of the document's words.
 */
export function footnoteMark(
  state: EditorState,
  node: SyntaxNode,
): { from: number; to: number } | null {
  const pastColon = (at: number) =>
    at + /^:[ \t]*/.exec(state.sliceDoc(at, state.doc.lineAt(at).to))![0].length;
  if (node.name === 'LinkReference') {
    // A note of one word reads as a link's definition.
    const label = node.getChild('LinkLabel');
    if (!label || !footnoteLabel(labelText(state, label.from + 1, label.to - 1))) return null;
    return { from: label.from, to: pastColon(label.to) };
  }
  if (node.name !== 'Link' || !footnoteOf(state, node)) return null;
  if (isUndefinedReference(state, node)) return null;
  return { from: node.from, to: opensNote(state, node) ? pastColon(node.to) : node.to };
}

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
  return labelText(state, open.to, close.from);
}

/**
 * Whether `node` (a `Link` or `Image`) is a reference whose label the
 * document does not define, or a link around another: the reading view draws
 * its marks as literal text, so the editor must not draw it, reveal it or edit
 * it as a link.
 */
export function isUndefinedReference(state: EditorState, node: SyntaxNode): boolean {
  if (node.name !== 'Link' && node.name !== 'Image') return false;
  const close = closeMark(node);
  if (!close) return false;
  const after = close.nextSibling;
  // An inline link or image: `[text](url)`. A link cannot hold another, so
  // one with a link in its text is that link's surroundings.
  if (after?.name === 'LinkMark') return node.name === 'Link' && holdsLink(state, node);
  let label: string;
  if (after?.name === 'LinkLabel' && after.to - after.from > 2) {
    label = labelText(state, after.from + 1, after.to - 1);
  } else {
    const text = shortcutLabel(state, node);
    if (text === null) return false;
    // A footnote call: `[^1]`, its label without whitespace.
    if (node.name === 'Link' && !after && footnoteLabel(text))
      return !definitions(state).notes.has(normalizeLabel(text.slice(1)));
    label = text;
  }
  return !definitions(state).links.has(normalizeLabel(label));
}

/** Whether a link sits in the text of `node` (readingSyntax.ts nests them). */
function holdsLink(state: EditorState, node: SyntaxNode): boolean {
  for (let c = node.firstChild; c; c = c.nextSibling) {
    if (c.name === 'Link' ? !isUndefinedReference(state, c) : holdsLink(state, c)) return true;
  }
  return false;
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
