import type { EditorState } from '@codemirror/state';
import { syntaxTree } from '@codemirror/language';
import type { EditorView } from '@codemirror/view';
import type { SyntaxNode, Tree } from '@lezer/common';
import { frontmatterLines } from './frontmatter';
import { htmlTokens } from './htmlIslands';
import { decodeEntity, htmlElements } from './inlineText';
import { isUndefinedReference, linkTail } from './linkRefs';
import { uniqueSlugs } from '../lib/heading-slugs';
import type { TocHeading } from '../components/MarkdownViewer';

export interface EditorHeading extends TocHeading {
  /** Document offset of the heading's first character. */
  pos: number;
  /** And of the end of its text. */
  end: number;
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

/** A quote's mark at the start of a line, and the space after it. */
const quoteMark = (state: EditorState, { from, to }: { from: number; to: number }): Swap => [
  from,
  to + (state.sliceDoc(to, to + 1) === ' ' ? 1 : 0),
];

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
    } else if (c.name === 'QuoteMark') {
      out.push(quoteMark(state, c));
    } else if (c.name === 'Escape') {
      out.push([c.from, c.from + 1]);
    } else if (c.name === 'Entity') {
      const text = decodeEntity(state.sliceDoc(c.from, c.to));
      if (text) out.push([c.from, c.to, text]);
    } else syntaxRanges(state, c, out);
  }
}

/** The text of `from`..`to`, with each of `swaps` as what it reads there. */
function textOf(state: EditorState, from: number, to: number, swaps: Swap[]): string {
  swaps.sort((a, b) => a[0] - b[0]);
  let out = '';
  let cursor = from;
  for (const [start, end, text = ''] of swaps) {
    if (start >= to) break;
    if (start > cursor) out += state.sliceDoc(cursor, start);
    if (start >= cursor) out += text;
    cursor = Math.max(cursor, end);
  }
  if (cursor < to) out += state.sliceDoc(cursor, to);
  return out.trim();
}

/** Where a heading's text ends. A setext heading's underline is a line of its
 *  own below it. */
function textEnd(state: EditorState, node: SyntaxNode): number {
  const underline = node.name.startsWith('Setext') ? node.getChild('HeaderMark') : null;
  return underline ? state.doc.lineAt(underline.from).from - 1 : node.to;
}

function headingText(state: EditorState, node: SyntaxNode, tags: readonly Swap[]): string {
  const swaps = [...tags];
  syntaxRanges(state, node, swaps);
  return textOf(state, node.from, textEnd(state, node), swaps);
}

const REFERENCE = /&(?:#\d+|#x[\da-f]+|[a-z\d]+);/gi;

/** What a block of HTML shows no text for, or other text. */
function htmlSwaps(html: string, at: number): Swap[] {
  const swaps: Swap[] = [];
  for (const t of htmlTokens(html)) swaps.push([at + t.from, at + t.to]);
  for (const m of html.matchAll(REFERENCE)) {
    const text = decodeEntity(m[0]);
    if (text) swaps.push([at + m.index, at + m.index + m[0].length, text]);
  }
  return swaps.sort((a, b) => a[0] - b[0]);
}

/** The text of a heading written as HTML, `from`..`to` between its tags.
 *  `blocks` keeps what is read of a block of HTML, for the next one in it. */
function htmlHeadingText(
  state: EditorState,
  tree: Tree,
  from: number,
  to: number,
  blocks: Map<number, Swap[]>,
): string {
  const swaps: Swap[] = [];
  tree.iterate({
    from,
    to,
    enter: (n) => {
      if (/^(HTMLTag|CommentBlock)$/.test(n.name)) swaps.push([n.from, n.to]);
      else if (n.name === 'QuoteMark') swaps.push(quoteMark(state, n));
      // Markdown between the tags, or in blocks of its own.
      else if (/^(Paragraph|Task|TableCell)$/.test(n.name)) syntaxRanges(state, n.node, swaps);
      else if (n.name === 'HTMLBlock') {
        let all = blocks.get(n.from);
        if (!all) blocks.set(n.from, (all = htmlSwaps(state.sliceDoc(n.from, n.to), n.from)));
        let lo = 0;
        for (let hi = all.length; lo < hi; ) {
          const mid = (lo + hi) >> 1;
          if (all[mid][0] < from) lo = mid + 1;
          else hi = mid;
        }
        for (; lo < all.length && all[lo][0] < to; lo++) swaps.push(all[lo]);
      }
    },
  });
  return textOf(state, from, to, swaps);
}

/** Tags of a block, which end a heading left open in them. */
const HOLDS =
  /^(div|section|article|header|footer|main|details|summary|center|table|t[dhr]|[uo]l|li)$/;

/** Headings in document order with the same ids the other views produce. */
export function extractHeadings(state: EditorState): EditorHeading[] {
  const found: Array<Omit<EditorHeading, 'id'>> = [];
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
  // Its closing fence underlines the last line of it, to the parser.
  const frontmatter = frontmatterLines(state.doc, state.doc.lines);
  const start = frontmatter ? state.doc.line(frontmatter.to).to : 0;
  // The `<h2>` whose end is still to come, which may be blocks further on, and
  // how many elements have been opened in it.
  let open: { level: number; pos: number; from: number; at: number; inside: number } | null = null;
  const blocks = new Map<number, Swap[]>();
  const close = (end: number) => {
    if (!open) return;
    const { level, pos, at, from } = open;
    const text = htmlHeadingText(state, tree, from, end, blocks);
    found.splice(at, 0, { text, level, pos, end });
    open = null;
  };
  tree.iterate({
    from: start,
    enter: (n) => {
      if (n.from < start) return n.to > start;
      if (n.name === 'HTMLBlock' || n.name === 'HTMLTag') {
        for (const tag of htmlTokens(state.sliceDoc(n.from, n.to))) {
          const from = n.from + tag.from;
          if (/^h[1-6]$/.test(tag.name)) {
            // The page ends one at the next, too.
            close(from);
            if (tag.close) continue;
            const level = Number(tag.name[1]);
            open = { level, pos: from, from: n.from + tag.to, at: found.length, inside: 0 };
          } else if (open && HOLDS.test(tag.name)) {
            open.inside += tag.close ? -1 : 1;
            if (open.inside < 0) close(from);
          }
        }
        return false;
      }
      const m = HEADING.exec(n.name);
      if (!m) return true;
      close(n.from);
      const text = headingText(state, n.node, tagsIn(n.from, n.to));
      found.push({ text, level: Number(m[1]), pos: n.from, end: textEnd(state, n.node) });
      return false;
    },
    leave: (n) => {
      if (open && open.pos >= n.from && /^(ListItem|Blockquote|TableCell)$/.test(n.name))
        close(n.to);
    },
  });
  close(state.doc.length);
  const ids = uniqueSlugs(found.map((h) => h.text));
  return found.map((h, i) => ({ ...h, id: ids[i] }));
}

/** The headings drawn in a block the editor sees as one piece, each with its
 *  element there: raw HTML (htmlIslands.ts), or a table with one in a cell. */
function drawnInBlock<H extends { pos: number }>(
  view: EditorView,
  headings: readonly H[],
): Map<H, Element> {
  const drawn = new Map<H, Element>();
  for (const block of view.contentDOM.querySelectorAll('.cm-md-block')) {
    const elements = block.querySelectorAll('h1, h2, h3, h4, h5, h6');
    if (!elements.length) continue;
    const { from, to } = view.lineBlockAt(view.posAtDOM(block));
    const inside = headings.filter((h) => h.pos >= from && h.pos <= to);
    if (inside.length !== elements.length) continue;
    // One in a closed `<details>` has no place of its own.
    inside.forEach((h, i) => {
      if (elements[i].getClientRects().length) drawn.set(h, elements[i]);
    });
  }
  return drawn;
}

/** The element that draws `heading`, or null while it is not on the page. */
export function headingElement(
  view: EditorView,
  headings: readonly EditorHeading[],
  heading: EditorHeading,
): Element | null {
  const inBlock = drawnInBlock(view, headings).get(heading);
  if (inBlock) return inBlock;
  return lineAt(view, heading.pos);
}

function lineAt(view: EditorView, pos: number): Element | null {
  const { node } = view.domAtPos(pos);
  return (node instanceof Element ? node : node.parentElement)?.closest('.cm-line') ?? null;
}

/** The space a line holds around its text as padding, where the page has
 *  margins. None for an element of the page's own. */
function linePadding(el: Element): { top: number; bottom: number } {
  if (!el.matches('.cm-line')) return { top: 0, bottom: 0 };
  const style = getComputedStyle(el);
  const px = (value: string) => parseFloat(value) || 0;
  return {
    top: px(style.paddingTop) + px(style.borderTopWidth),
    bottom: px(style.paddingBottom) + px(style.borderBottomWidth),
  };
}

/** The top on screen of what draws a heading or a comment's words. */
export const drawnTop = (el: Element): number =>
  el.getBoundingClientRect().top + linePadding(el).top;

/** Where the line at `pos` starts and ends, as far as is known off screen. */
function lineBox(view: EditorView, pos: number): { top: number; bottom: number } {
  const { from, to } = view.viewport;
  const el = pos >= from && pos <= to ? lineAt(view, pos) : null;
  const inset = el ? linePadding(el) : { top: 0, bottom: 0 };
  const block = view.lineBlockAt(pos);
  return {
    top: view.documentTop + block.top + inset.top,
    bottom: view.documentTop + block.bottom - inset.bottom,
  };
}

/** Whether the document's first heading has gone over the top of `scrollEl`. */
export function pastFirstHeading(
  view: EditorView,
  headings: readonly EditorHeading[],
  scrollEl: HTMLElement,
): boolean {
  const [first] = headings;
  if (!first) return false;
  const { bottom } =
    drawnInBlock(view, headings).get(first)?.getBoundingClientRect() ?? lineBox(view, first.end);
  return bottom < scrollEl.getBoundingClientRect().top;
}

/**
 * The same rule useHeadingTracking applies to DOM headings: the last heading
 * at or above the container top, unless the first one below it sits within
 * 60% of the viewport height.
 */
export function activeHeadingAt(
  view: EditorView,
  headings: readonly Pick<EditorHeading, 'id' | 'pos'>[],
  scrollEl: HTMLElement,
): string | null {
  const containerTop = scrollEl.getBoundingClientRect().top;
  const threshold = scrollEl.clientHeight * 0.6;
  const drawn = drawnInBlock(view, headings);
  let lastAbove: string | null = null;
  let firstBelow: string | null = null;
  let firstBelowTop = Infinity;
  for (const h of headings) {
    const { top: at } = drawn.get(h)?.getBoundingClientRect() ?? lineBox(view, h.pos);
    const top = at - containerTop;
    if (top <= 0) lastAbove = h.id;
    else if (top < firstBelowTop) {
      firstBelowTop = top;
      firstBelow = h.id;
    }
  }
  return firstBelow !== null && firstBelowTop < threshold ? firstBelow : (lastAbove ?? firstBelow);
}
