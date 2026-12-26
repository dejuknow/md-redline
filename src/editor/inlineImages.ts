import type { EditorState, Text } from '@codemirror/state';
import { type EditorView, WidgetType } from '@codemirror/view';
import type { SyntaxNode, Tree } from '@lezer/common';
import { isBlank } from './blank';
import { hiddenComments, type HiddenComment } from './hiddenComments';
import { renderMarkdown } from '../markdown/pipeline';
import { sanitizeRenderedMarkdown } from '../lib/sanitize-html';
import { createCommentMarkerRegex } from '../lib/comment-parser';

/**
 * Images drawn inside a line of the editor, as the reading view draws them:
 * a markdown image anywhere in the text (mid-sentence, inside a link as a
 * badge, in a heading, a list item or a quote) and an HTML `<img>` tag, inline
 * or as an HTML block that is only the tag. A top-level paragraph that is only
 * a markdown image is a block widget (blockWidgets.ts); tables draw theirs in
 * the grid. The element is the one the reading view's pipeline makes from the
 * same source (rewriteLocalUrls resolves a relative `src` against the open
 * file, rehype-sanitize and DOMPurify keep the same attributes), so it takes
 * the same size and sits on the line the same way.
 */

/**
 * One complete `<img>` start tag and nothing else, by CommonMark's grammar
 * for an open tag (attribute values may hold a `>` inside quotes).
 */
const IMG_TAG =
  /^<img(?:\s+[a-zA-Z_:][a-zA-Z0-9_.:-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*\s*\/?>$/i;

/** A source range the editor draws as an image, and how to render it. */
export interface ImageSpan {
  from: number;
  to: number;
  /** The syntax node's name, which keys its reveal (spanKey). */
  name: string;
  html: boolean;
}

/**
 * The image `node` stands for, or null: an `Image`, an `HTMLTag` that is one
 * `<img>`, or an `HTMLBlock` whose whole text is one `<img>` (the range is
 * the tag, without the block's surrounding whitespace). Whether it is drawn
 * also depends on the render (imageHtml) and the reveal.
 */
export function imageSpan(state: EditorState, node: SyntaxNode): ImageSpan | null {
  if (node.name === 'Image') return { from: node.from, to: node.to, name: node.name, html: false };
  if (node.name !== 'HTMLTag' && node.name !== 'HTMLBlock') return null;
  // Only what opens with `<img` is read whole (a data: URI makes a long
  // tag); past a size no tag reaches in practice, a block is left as source.
  if (node.to - node.from > 2_000_000) return null;
  if (!/^\s*<img[\s/>]/i.test(state.sliceDoc(node.from, Math.min(node.to, node.from + 64))))
    return null;
  const text = state.sliceDoc(node.from, node.to);
  const lead = text.length - text.trimStart().length;
  const tag = text.trim();
  if (!IMG_TAG.test(tag)) return null;
  return { from: node.from + lead, to: node.from + lead + tag.length, name: node.name, html: true };
}

/** Whether an `Image` node names its target by reference (`![alt][ref]`,
 *  `![alt][]`, `![alt]`), so it renders only with the document's
 *  definitions beside it. */
export function isReferenceImage(state: EditorState, node: SyntaxNode): boolean {
  if (node.name !== 'Image') return false;
  // An inline destination opens with `(`, even an empty one (`![alt]()`).
  for (let c = node.firstChild; c; c = c.nextSibling)
    if (c.name === 'LinkMark' && state.sliceDoc(c.from, c.to) === '(') return false;
  return true;
}

/** The document's reference definitions, read once per parse. */
const definitionsByTree = new WeakMap<Tree, string>();

/** The reference definitions a reference-style image needs to render on its
 *  own: every definition in the document, as source. `tree` is the parse of
 *  `state`'s document, and keys the cache. */
export function referenceDefinitions(state: EditorState, tree: Tree): string {
  const hit = definitionsByTree.get(tree);
  if (hit !== undefined) return hit;
  const defs: string[] = [];
  tree.iterate({
    enter: (n) => {
      if (n.name === 'LinkReference') {
        defs.push(state.sliceDoc(n.from, n.to));
        return false;
      }
      // Definitions are blocks: nothing inline holds one.
      return !/^(Paragraph|ATXHeading|SetextHeading|FencedCode|CodeBlock|HTMLBlock|Table)/.test(
        n.name,
      );
    },
  });
  const out = defs.join('\n\n');
  definitionsByTree.set(tree, out);
  return out;
}

const cache = new Map<string, string | null>();
// The decorations walk the whole document in order on every rebuild, so a
// limit below the document's image count would evict each entry just before
// it is read again. Bounded by size too: a data: URI makes a long entry.
const CACHE_LIMIT = 5000;
const CACHE_CHARS = 32_000_000;
let cacheChars = 0;
const entryChars = (key: string, html: string | null) => key.length + (html?.length ?? 0);

/**
 * The reading view's `<img>` for an image's source, as sanitized HTML, or
 * null when the pipeline makes no image of it (a reference-style image whose
 * definition is missing reads as text in both views). `refs` is the
 * document's reference definitions, for a reference-style image. Cached: the
 * decorations are rebuilt on every caret move.
 */
export function imageHtml(source: string, filePath: string | undefined, refs = ''): string | null {
  const key = `${filePath ?? ''}\u0000${refs}\u0000${source}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  // Its own paragraph (or HTML block), so nothing around it changes the parse.
  const rendered = renderMarkdown(refs ? `${source}\n\n${refs}` : source, filePath, {
    allowFrontmatter: false,
  });
  // The second layer the reading view puts its HTML through too.
  const template = document.createElement('template');
  template.innerHTML = sanitizeRenderedMarkdown(rendered);
  const imgs = template.content.querySelectorAll('img');
  // Exactly one image, so a source the pipeline reads differently (an image
  // tag that turned into text) is never drawn as some other element.
  const html = imgs.length === 1 ? imgs[0].outerHTML : null;
  cacheChars += entryChars(key, html);
  cache.set(key, html);
  while (cache.size > CACHE_LIMIT || (cacheChars > CACHE_CHARS && cache.size > 1)) {
    const oldest = cache.keys().next().value as string;
    cacheChars -= entryChars(oldest, cache.get(oldest) ?? null);
    cache.delete(oldest);
  }
  return html;
}

/**
 * Asks the editor to measure again once an image has its size, so the
 * line's height (and everything below it) is read from the drawn image, not
 * from the empty box it had before it loaded. A broken image settles too.
 */
const listening = new WeakSet<HTMLImageElement>();

export function measureOnLoad(view: EditorView, root: HTMLElement) {
  const imgs = root instanceof HTMLImageElement ? [root] : [...root.querySelectorAll('img')];
  for (const img of imgs) {
    // Once per element: a table re-renders in place on every edit. One that
    // failed before is complete at once, but turns into its text only later.
    if ((img.complete && img.naturalWidth) || listening.has(img)) continue;
    listening.add(img);
    const done = () => {
      if (view.dom.isConnected) view.requestMeasure();
    };
    img.addEventListener('load', done, { once: true });
    img.addEventListener('error', done, { once: true });
  }
}

/** The node beside `node` that way, past quote and list marks. */
export function sibling(node: SyntaxNode, dir: 1 | -1): SyntaxNode | null {
  let n = dir > 0 ? node.nextSibling : node.prevSibling;
  while (n && /^(Quote|List)Mark$/.test(n.name)) n = dir > 0 ? n.nextSibling : n.prevSibling;
  return n;
}

/**
 * Which of an image's margins the spacing between blocks takes over, for an
 * image at the top or bottom edge of `block`. On the page every image is a
 * block with a 2em margin, which collapses with the margins of the block it
 * opens or closes, of the items and quotes that block opens or closes, and of
 * the block beside them, so the gap there is the largest of them. The editor
 * draws that gap as a blank line or a line's padding, which a margin does not
 * collapse with, so the image drops the margin and the gap (richMarkdown.ts,
 * addContextClasses) counts it instead. Not at the document's edges, where no
 * gap is drawn and the margin collapses as the page's does (a list or a quote
 * draws one at the top, its first line's), nor right against raw HTML shown as
 * source, which draws none.
 */
export function imageEdgeFlush(
  state: EditorState,
  block: SyntaxNode,
  top: boolean,
  bottom: boolean,
  /** Whether raw HTML there is drawn (htmlIslands.ts), not its source. */
  htmlDrawnAt: (pos: number) => boolean = () => false,
): { top: boolean; bottom: boolean } {
  const { doc } = state;
  const from = doc.lineAt(block.from).number;
  const to = doc.lineAt(block.to).number;
  const quoted = hasQuote(block);
  const { hidden, top: undrawn } = pageTop(state);
  const only = block.firstChild;
  // A block widget (blockWidgets.ts), which takes no padding of its own.
  const lone =
    block.parent?.name === 'Document' &&
    only?.name === 'Image' &&
    only.from === block.from &&
    only.to === block.to;
  // Whether a block right against this one, or against what it opens or
  // closes, has its gap drawn between them.
  const against = (dir: 1 | -1) => {
    let n = block;
    let beside = sibling(n, dir);
    while (!beside && n.parent && n.parent.name !== 'Document') {
      n = n.parent;
      beside = sibling(n, dir);
    }
    if (!beside) return dir < 0 && n !== block;
    // Nothing draws one between two widgets.
    if (lone) {
      const info = beside.name === 'FencedCode' && beside.getChild('CodeInfo');
      if (info && state.sliceDoc(info.from, info.to).trim() === 'mermaid') return false;
      if (beside.name === 'Table') return false;
    }
    // A later paragraph of an item is passed over as the item's own text, but
    // under a quote or code (baseKindOf), a heading or a rule.
    if (dir < 0 && n === block && block.parent?.name === 'ListItem')
      return /^(Blockquote|FencedCode|CodeBlock|.*Heading\d|HorizontalRule)$/.test(beside.name);
    // Two paragraphs touch only through a review marker, which makes them one.
    if (beside.name === 'CommentBlock') {
      const line = doc.lineAt(beside.from);
      return !hidden.has(line.number) && !MARKER_GONE_LINE.test(line.text);
    }
    if (beside.name === 'HTMLBlock') return !lone && htmlDrawnAt(beside.from);
    return !(beside.name === n.name && n === block);
  };
  // The next line that way past those the page never sees (a review marker
  // alone on its line, which the spacing steps over too), if it is blank. A
  // hidden comment's line between two blocks is their gap as well.
  const blank = (n: number, dir: 1 | -1) => {
    let gap = false;
    for (; n >= 1 && n <= doc.lines; n += dir)
      if (hidden.has(n)) gap = block.parent?.name === 'Document';
      else if (!MARKER_GONE_LINE.test(doc.line(n).text)) break;
    if (n < 1 || n > doc.lines) return false;
    if (gap) return true;
    const { text } = doc.line(n);
    return isBlank(quoted ? text.replace(/>/g, ' ') : text);
  };
  const opens = from - 1 <= undrawn;
  return {
    top: top && (against(-1) || (!opens && blank(from - 1, -1))),
    bottom: bottom && (blank(to + 1, 1) || against(1)),
  };
}

function hasQuote(node: SyntaxNode): boolean {
  for (let n = node.parent; n; n = n.parent) if (n.name === 'Blockquote') return true;
  return false;
}

/**
 * A line the comment parser removes whole, line break and all: one marker
 * from the line's first column to its end (getStandaloneStripEnd). The
 * reading view never sees it, so it is transparent to its neighbours.
 */
export const MARKER_GONE_LINE = new RegExp(`^${createCommentMarkerRegex().source}$`);

interface PageTop {
  comments: readonly HiddenComment[];
  /** The lines of nothing but hidden comments and link definitions. */
  hidden: ReadonlySet<number>;
  /** How many lines above the first block draw nothing. */
  top: number;
}
const tops = new WeakMap<Text, PageTop>();

function pageTop(state: EditorState): PageTop {
  const { doc } = state;
  const comments = hiddenComments(state);
  const hit = tops.get(doc);
  // The list is made anew when the parse or the settings change.
  if (hit && hit.comments === comments) return hit;
  const hidden = new Set(comments.flatMap((h) => h.lines));
  let n = 1;
  for (; n <= doc.lines; n++) {
    const { text } = doc.line(n);
    if (!isBlank(text) && !hidden.has(n) && !MARKER_GONE_LINE.test(text)) break;
  }
  const value = { comments, hidden, top: n <= doc.lines ? n - 1 : 0 };
  tops.set(doc, value);
  return value;
}

/** How many lines above the first block the reading view draws nothing of:
 *  blank ones, review markers, and hidden comments and link definitions. */
export function undrawnTop(state: EditorState): number {
  return pageTop(state).top;
}

interface ImageLayout {
  /** A list item that opens with an image keeps a row for its marker, and the
   *  image's margin below that (WebKit), or draws the two side by side. */
  markerRow: boolean;
  /** An image in a link loses its top margin after the empty row a break
   *  leaves below another image (WebKit). */
  linkAfterBreak: boolean;
}
let layout: ImageLayout | null = null;

/**
 * How this browser lays out an image, a block, where the page has it among
 * inline content and browsers differ: asked of the browser, once, with the
 * page's own elements, as the editor's lines are built from others.
 */
export function imageLayout(): ImageLayout {
  if (layout) return layout;
  const probe = document.createElement('div');
  probe.setAttribute('aria-hidden', 'true');
  probe.style.cssText =
    'position:absolute;visibility:hidden;width:200px;font:16px/20px sans-serif;contain:strict';
  const img = '<img alt="" style="display:block;width:10px;height:10px;margin:7px 0">';
  probe.innerHTML =
    `<ul style="list-style:disc outside;margin:0;padding:0 0 0 30px"><li>${img}</li></ul>` +
    `<p>${img}<br>${img}</p><p>${img}<br><a>${img}</a></p>`;
  document.body.append(probe);
  const [item, plain, link] = [...probe.querySelectorAll('li, p')].map(
    (e) => e.getBoundingClientRect().height,
  );
  probe.remove();
  layout = { markerRow: item > 20, linkAfterBreak: link < plain - 1 };
  return layout;
}

/** An image drawn in its line: the reading view's own `<img>` element. */
export class ImageWidget extends WidgetType {
  readonly html: string;
  /** The margins the spacing around its block takes over (imageEdgeFlush). */
  readonly flushTop: boolean;
  readonly flushBottom: boolean;
  constructor(html: string, flushTop = false, flushBottom = false) {
    super();
    this.html = html;
    this.flushTop = flushTop;
    this.flushBottom = flushBottom;
  }
  eq(other: ImageWidget) {
    return (
      other.html === this.html &&
      other.flushTop === this.flushTop &&
      other.flushBottom === this.flushBottom
    );
  }
  toDOM(view: EditorView) {
    const template = document.createElement('template');
    template.innerHTML = this.html;
    const img = template.content.firstElementChild as HTMLImageElement;
    img.classList.add('cm-md-image');
    if (this.flushTop) img.classList.add('cm-md-image-flush-top');
    if (this.flushBottom) img.classList.add('cm-md-image-flush-bottom');
    // A press on it places the caret (which reveals its source); a native
    // image drag would carry the picture off instead.
    img.draggable = false;
    measureOnLoad(view, img);
    return img;
  }
  // The editor handles a press on it as on text: the caret lands on the
  // nearer side, and a drag selects across it.
  ignoreEvent() {
    return false;
  }
}
