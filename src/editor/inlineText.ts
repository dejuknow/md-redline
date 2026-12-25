import type { EditorState, Text } from '@codemirror/state';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import type { SyntaxNode, Tree } from '@lezer/common';
import { decodeNamedCharacterReference } from 'decode-named-character-reference';
import { frontmatterLines } from './frontmatter';
import { elementsOf, type HtmlElement } from './inlineHtml';
import { isUndefinedReference, linkTail } from './linkRefs';

/**
 * Source text the reading view draws as other text, or not at all: a
 * character reference (`&amp;`), a run of spaces and tabs (one space, or none
 * at the edge of a line), and the backslash of a hard line break. Each is
 * drawn so here until the selection touches it, as an inline span's marks
 * are (richMarkdown.ts).
 */
export interface InlineText {
  /** What it is, for the key it is revealed by. */
  name: 'Entity' | 'Space' | 'Break';
  from: number;
  to: number;
  /** What the page shows in its place. */
  text: string;
  /** For a space, the element whose hidden tag is right beside it: the space
   *  shows when the tag does, or the two would read as one word. */
  beside?: HtmlElement;
}

/** Drawn whole by a widget, or kept as source, spaces and all. */
const VERBATIM = new Set([
  'FencedCode',
  'CodeBlock',
  'HTMLBlock',
  'CommentBlock',
  'Table',
  'LinkReference',
]);

const TEXT_BLOCK = /^(?:Paragraph|Task|ATXHeading\d|SetextHeading\d)$/;

/** Marks that take no room until revealed. */
const MARKS = new Set(['EmphasisMark', 'StrikethroughMark', 'LinkMark', 'CodeMark']);

/** Inline source that is no text of its own: its spaces are left alone. */
const SOLID = new Set(['Image', 'HTMLTag', 'ProcessingInstruction', 'Comment', 'TaskMarker']);

const isMarker = (comment: string) => comment.startsWith('<!-- @comment{');

interface Found {
  texts: InlineText[];
  references: InlineText[];
  elements: HtmlElement[];
}

const cache = new WeakMap<Tree, { doc: Text; value: Found }>();

/** Every such piece of text in the document, in order. Cached per parse. */
export function inlineTexts(state: EditorState, tree?: Tree): readonly InlineText[] {
  return found(state, tree).texts;
}

/** Every character reference, in order, one to a space included: what the
 *  text reads there, whatever is drawn. */
export function characterReferences(state: EditorState): readonly InlineText[] {
  return found(state).references;
}

/** Every HTML element in the document's lines of text, in order (the outer
 *  of two first), read with the text around it: spaces collapse across tags. */
export function htmlElements(state: EditorState, tree?: Tree): readonly HtmlElement[] {
  return found(state, tree).elements;
}

function found(state: EditorState, tree?: Tree): Found {
  const { doc } = state;
  const t = tree ?? ensureSyntaxTree(state, doc.length, 100) ?? syntaxTree(state);
  const hit = cache.get(t);
  if (hit && hit.doc === doc) return hit.value;
  const value = compute(state, t);
  cache.set(t, { doc, value });
  return value;
}

/** Those of `texts` that touch `from`..`to`, its edges included. */
export function inlineTextsAt(
  texts: readonly InlineText[],
  from: number,
  to: number,
): readonly InlineText[] {
  let lo = 0;
  let hi = texts.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (texts[mid].to < from) lo = mid + 1;
    else hi = mid;
  }
  let end = lo;
  while (end < texts.length && texts[end].from <= to) end++;
  return texts.slice(lo, end);
}

/**
 * The character a reference stands for, by the reading view's rules, or null
 * for text that only looks like one.
 */
export function decodeEntity(source: string): string | null {
  const numeric = /^&#(?:x([a-f\d]{1,6})|(\d{1,7}));$/i.exec(source);
  if (numeric) return fromCode(parseInt(numeric[1] ?? numeric[2], numeric[1] ? 16 : 10));
  const name = /^&([a-z\d]+);$/i.exec(source)?.[1];
  return (name && decodeNamedCharacterReference(name)) || null;
}

/** micromark-util-decode-numeric-character-reference: a code that is no
 *  character is the replacement character. */
function fromCode(code: number): string {
  const none =
    code < 9 ||
    code === 11 ||
    (code > 13 && code < 32) ||
    (code > 126 && code < 160) ||
    (code > 0xd7ff && code < 0xe000) ||
    (code > 0xfdcf && code < 0xfdf0) ||
    (code & 0xfffe) === 0xfffe ||
    code > 0x10ffff;
  return none ? '\ufffd' : String.fromCodePoint(code);
}

/**
 * The space inside a code span that hides with each of its backticks: one at
 * both ends, when both have one and there is more than space between them
 * (CommonMark, so that code can start or end with a backtick).
 */
export function codePadding(state: EditorState, code: SyntaxNode): 0 | 1 {
  const open = code.firstChild;
  const close = code.lastChild;
  if (!open || !close || open.from === close.from) return 0;
  const text = state.sliceDoc(open.to, close.from);
  return /^[ \n].*[^ \n].*[ \n]$/s.test(text) ? 1 : 0;
}

function compute(state: EditorState, tree: Tree): Found {
  const { doc } = state;
  const fm = frontmatterLines(doc);
  const fmEnd = fm ? doc.line(fm.to).to : -1;
  // One string, as every block is read again on each key.
  const source = doc.toString();
  const out: Found = { texts: [], references: [], elements: [] };
  tree.iterate({
    enter: (n) => {
      if (n.to <= fmEnd || VERBATIM.has(n.name)) return false;
      if (!TEXT_BLOCK.test(n.name)) return true;
      if (n.from > fmEnd) blockTexts(state, source, n.node, out);
      return false;
    },
  });
  out.texts.sort((a, b) => a.from - b.from || a.to - b.to);
  return out;
}

function blockTexts(state: EditorState, doc: string, block: SyntaxNode, all: Found): void {
  const out = all.texts;
  const lineFrom = (pos: number) => (pos ? doc.lastIndexOf('\n', pos - 1) + 1 : 0);
  const lineTo = (pos: number) => {
    const at = doc.indexOf('\n', pos);
    return at < 0 ? doc.length : at;
  };
  const first = lineFrom(block.from);
  const blockEnd = lineTo(block.to);
  // From past the block's marker, or from its line's start: the spaces before
  // the text belong to neither node.
  const start = first + doc.slice(first, block.from).trimEnd().length;
  // Most text has nothing to draw another way, so most blocks end here. (A
  // space beside a hidden mark can follow another on the page.)
  if (!/[ \t]{2}|[\t\f&\n<]|^ | $|[)*[\]_`~>] | [)*[\]_`~]/.test(doc.slice(start, blockEnd)))
    return;

  // The marks that take no room, by where each starts and ends, so that text
  // is read past them; and the spaces hidden with one.
  const startsAt = new Map<number, number>();
  const endsAt = new Map<number, number>();
  const taken = new Set<number>();
  const hide = (from: number, to: number) => {
    startsAt.set(from, Math.max(to, startsAt.get(from) ?? to));
    endsAt.set(to, Math.min(from, endsAt.get(to) ?? from));
  };
  const past = (pos: number, map: Map<number, number>) => {
    for (let at = map.get(pos); at !== undefined; at = map.get(pos)) pos = at;
    return pos;
  };
  // What is not text: drawn whole, or hidden whole.
  const solid: Array<{ from: number; to: number }> = [];
  const images = new Set<number>();
  const tags: Array<{ from: number; to: number; source: string }> = [];
  // References to a space, which collapses as one that is typed.
  const blanks: Array<{ from: number; to: number }> = [];

  if (start > first && doc[start] === ' ') taken.add(start);
  block.cursor().iterate((c) => {
    const { name, from, to } = c;
    if (name === 'Entity') {
      const text = decodeEntity(doc.slice(from, to));
      if (!text) return;
      const reference: InlineText = { name: 'Entity', from, to, text };
      all.references.push(reference);
      if (/[ \t\n]/.test(text)) blanks.push(reference);
      else out.push(reference);
    } else if (name === 'HardBreak') {
      if (doc[from] !== '\\') return;
      out.push({ name: 'Break', from, to: from + 1, text: '' });
      hide(from, from + 1);
    } else if (name === 'Escape') hide(from, from + 1);
    else if (SOLID.has(name) && !isUndefinedReference(state, c.node)) {
      solid.push({ from, to });
      if (name === 'Image') images.add(to);
      if (name === 'HTMLTag' || name === 'ProcessingInstruction') {
        const source = doc.slice(from, to);
        if (!/^<img[\s/>]/i.test(source)) tags.push({ from, to, source });
      }
      if (name === 'Comment' && isMarker(doc.slice(from, to))) hide(from, to);
      return false;
    } else if (name === 'HeaderMark' && from !== block.from) {
      // The closing hashes show with the line, so the space before them does.
      return;
    } else if (name === 'QuoteMark' || name === 'HeaderMark') {
      // Hidden with the space after it.
      const space = doc[to] === ' ' ? 1 : 0;
      if (space) taken.add(to);
      hide(from, to + space);
    } else if (name === 'Link') {
      const tail = isUndefinedReference(state, c.node) ? null : linkTail(c.node);
      if (!tail) return;
      solid.push(tail);
      hide(tail.from, tail.to);
    } else if (MARKS.has(name)) {
      const span = c.node.parent!;
      if (isUndefinedReference(state, span)) return;
      const pad = name === 'CodeMark' ? codePadding(state, span) : 0;
      if (from === span.from) {
        if (pad) taken.add(to);
        hide(from, to + pad);
      } else {
        if (pad) taken.add(from - 1);
        hide(from - pad, to);
      }
    }
    return;
  });

  // The page starts a new row after a `<br>`, with no space around it.
  const breaksAt = new Set<number>();
  const tagAt = new Map<number, HtmlElement>();
  for (const e of (tags.length && elementsOf(tags)) || []) {
    all.elements.push(e);
    for (const t of e.tags) tagAt.set(t.from, e).set(t.to, e);
    if (e.tag === 'br') breaksAt.add(e.from).add(e.to);
    else for (const t of e.tags) hide(t.from, t.to);
  }

  // In a list item, only the space between the item's marker and its text:
  // its other lines' indents are the item's (richMarkdown.ts).
  let item: SyntaxNode | null = block.parent;
  while (item && item.name !== 'ListItem') item = item.parent;
  const markLine = item ? lineFrom(item.from) : -1;

  // The text with each reference to a space as spaces, at the same offsets.
  let shown = '';
  for (const b of blanks) {
    const at = first + shown.length;
    shown += doc.slice(at, b.from) + ' '.repeat(b.to - b.from);
  }
  shown += doc.slice(first + shown.length, blockEnd);
  const isSpace = (at: number) => /[ \t]/.test(shown[at - first] ?? '');
  // In order, as the spaces are: the first that ends past the one looked at.
  solid.sort((a, b) => a.from - b.from);
  let next = 0;

  for (let line = first; line <= blockEnd; line = lineTo(line) + 1) {
    const lineStart = line === first ? start : line;
    const lineEnd = lineTo(line);
    for (const m of shown.slice(lineStart - first, lineEnd - first).matchAll(/[ \t]+|\f/g)) {
      let from = lineStart + m.index;
      let to = from + m[0].length;
      if (taken.has(from)) from++;
      if (from < to && taken.has(to - 1)) to--;
      while (next < solid.length && solid[next].to <= from) next++;
      if (from >= to || (next < solid.length && solid[next].from < to)) continue;
      const before = past(from, endsAt);
      // An image is drawn on a line of its own, and hides the spaces after it.
      if (images.has(before)) continue;
      const after = past(to, startsAt);
      const beside = tagAt.get(from) ?? tagAt.get(to);
      if (breaksAt.has(before) || breaksAt.has(after)) {
        out.push({ name: 'Space', from, to, text: '', beside });
        continue;
      }
      const leads = before <= lineStart;
      if (leads && item && line !== markLine) continue;
      if (leads || isSpace(before - 1) || after >= lineEnd)
        out.push({ name: 'Space', from, to, text: '', beside });
      else if (doc[from] !== ' ') out.push({ name: 'Space', from, to, text: ' ', beside });
      else if (to - from > 1) out.push({ name: 'Space', from: from + 1, to, text: '', beside });
    }
  }
}
