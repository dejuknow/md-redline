import type { EditorState } from '@codemirror/state';
import { syntaxTree } from '@codemirror/language';
import type { EditorView } from '@codemirror/view';
import type { SyntaxNode } from '@lezer/common';
import { decodeEntity, htmlElements } from './inlineText';
import { isUndefinedReference, linkTail } from './linkRefs';
import { uniqueSlugs } from '../lib/heading-slugs';
import type { TocHeading } from '../components/MarkdownViewer';

export interface EditorHeading extends TocHeading {
  /** Document offset of the heading's first character. */
  pos: number;
}

const HEADING = /^(?:ATXHeading|SetextHeading)(\d)$/;
// Nodes whose source text is syntax, not heading text. An HTML comment,
// review comment markers among them, never shows in the rendered heading.
const MARKS = new Set([
  'HeaderMark',
  'Comment',
  'EmphasisMark',
  'CodeMark',
  'StrikethroughMark',
  'LinkMark',
]);

/** A range of a heading's source, and what its text has there instead. */
type Swap = [from: number, to: number, text?: string];

/** The ranges of `node`'s source that the rendered heading's text leaves
 *  out or, for a character reference, reads as its character: marks, a link's whole tail (`](url "title")`, `][label]`) and an
 *  image, which has no text there. A reference with no definition is text,
 *  brackets and all, as the reading view draws it. */
function syntaxRanges(state: EditorState, node: SyntaxNode, out: Swap[]): void {
  const literal = isUndefinedReference(state, node);
  if (node.name === 'Image' && !literal) {
    out.push([node.from, node.to]);
    return;
  }
  const tail = literal ? null : node.name === 'Link' && linkTail(node);
  if (tail) out.push([tail.from, tail.to]);
  for (let c = node.firstChild; c; c = c.nextSibling) {
    if (tail && c.from >= tail.from) break;
    if (MARKS.has(c.name)) {
      if (!(literal && c.name === 'LinkMark')) out.push([c.from, c.to]);
    } else if (c.name === 'Entity') {
      const text = decodeEntity(state.sliceDoc(c.from, c.to));
      if (text) out.push([c.from, c.to, text]);
    } else syntaxRanges(state, c, out);
  }
}

function headingText(state: EditorState, node: SyntaxNode, tags: readonly Swap[]): string {
  const skip: Swap[] = [];
  syntaxRanges(state, node, skip);
  skip.push(...tags);
  skip.sort((a, b) => a[0] - b[0]);
  // A setext heading's underline is a line of its own below the text.
  const underline = node.name.startsWith('Setext') ? node.getChild('HeaderMark') : null;
  const end = underline ? underline.from : node.to;
  let out = '';
  let cursor = node.from;
  for (const [from, to, text = ''] of skip) {
    if (from > cursor) out += state.sliceDoc(cursor, from);
    if (from >= cursor) out += text;
    cursor = Math.max(cursor, to);
  }
  if (cursor < end) out += state.sliceDoc(cursor, end);
  return out.trim();
}

/** Headings in document order with the same ids the other views produce. */
export function extractHeadings(state: EditorState): EditorHeading[] {
  const found: Array<{ text: string; level: number; pos: number }> = [];
  const tree = syntaxTree(state);
  // (Read off the same parse: asking for more of it, once per heading, could
  // hold up a long document that is still being parsed.)
  const tags = htmlElements(state, tree).flatMap((e) => e.tags.map((t): Swap => [t.from, t.to]));
  tags.sort((a, b) => a[0] - b[0]);
  let at = 0;
  const tagsIn = (from: number, to: number) => {
    while (at < tags.length && tags[at][0] < from) at++;
    const start = at;
    while (at < tags.length && tags[at][1] <= to) at++;
    return tags.slice(start, at);
  };
  tree.iterate({
    enter: (n) => {
      const m = HEADING.exec(n.name);
      if (!m) return true;
      const text = headingText(state, n.node, tagsIn(n.from, n.to));
      found.push({ text, level: Number(m[1]), pos: n.from });
      return false;
    },
  });
  const ids = uniqueSlugs(found.map((h) => h.text));
  return found.map((h, i) => ({ ...h, id: ids[i] }));
}

/**
 * The same rule useHeadingTracking applies to DOM headings: the last heading
 * at or above the container top, unless the first one below it sits within
 * 60% of the viewport height.
 */
export function activeHeadingAt(
  view: EditorView,
  headings: EditorHeading[],
  scrollEl: HTMLElement,
): string | null {
  const containerTop = scrollEl.getBoundingClientRect().top;
  const threshold = scrollEl.clientHeight * 0.6;
  let lastAbove: string | null = null;
  let firstBelow: string | null = null;
  let firstBelowTop = Infinity;
  for (const h of headings) {
    const top = view.documentTop + view.lineBlockAt(h.pos).top - containerTop;
    if (top <= 0) lastAbove = h.id;
    else if (top < firstBelowTop) {
      firstBelowTop = top;
      firstBelow = h.id;
    }
  }
  return firstBelow !== null && firstBelowTop < threshold ? firstBelow : (lastAbove ?? firstBelow);
}
