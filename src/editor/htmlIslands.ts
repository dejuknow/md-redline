import type { EditorState, Text as Doc } from '@codemirror/state';
import { EditorView, WidgetType } from '@codemirror/view';
import type { SyntaxNode, Tree } from '@lezer/common';
import {
  isHtmlCommentShown,
  renderMarkdown,
  type HtmlCommentVisibility,
} from '../markdown/pipeline';
import { sanitizeRenderedMarkdown } from '../lib/sanitize-html';
import { MDR_MARKER_PREFIX } from '../lib/comment-parser';
import { setFocus } from './focus';
import { frontmatterLines } from './frontmatter';
import { isTextTag } from './inlineHtml';
import { imageSpan, measureOnLoad, referenceDefinitions } from './inlineImages';
import { normalizeLabel } from './linkRefs';

/**
 * Raw HTML blocks, drawn as the reading view draws them: a run of the
 * document's blocks from one that opens an element (`<details>`, `<div>`,
 * `<h3>` in a paragraph) to the one that closes it, with the markdown between
 * them. The page reads a tag left open into the blocks after it, so the run
 * goes through the reading view's own pipeline as a whole. It is a block
 * widget (blockWidgets.ts), and source while the selection touches it.
 */
export interface HtmlIsland {
  from: number;
  to: number;
  /** How many list items it is in, and the columns their indent takes. */
  items: number;
  indent: number;
}

const S = (name: string) => `var(--mdr-space-${name})`;

/** Elements HTML ends by itself, at the next one of their kind or at the end
 *  of what they are in. */
const OPTIONAL_END = new Set(
  'p li dt dd tr td th thead tbody tfoot caption colgroup option optgroup rp rt'.split(' '),
);
const VOID = new Set(
  'area base br col embed hr img input link meta param source track wbr'.split(' '),
);
/** Elements whose text HTML does not read tags in. */
const RAW_TEXT = /^(script|style|textarea|title|xmp|iframe|noembed|noframes)$/;

/** An HTML comment, or a tag by CommonMark's grammar. */
const TOKEN =
  /<!--[\s\S]*?-->|<(\/?)([a-zA-Z][a-zA-Z\d-]*)(?:\s+[a-zA-Z_:][\w.:-]*(?:\s*=\s*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*\s*\/?>/g;

type Tag = { name: string; close: boolean };

/** The tags of `html`, in order. */
function readTags(html: string, out: Tag[]): void {
  TOKEN.lastIndex = 0;
  for (let m = TOKEN.exec(html); m; m = TOKEN.exec(html)) {
    const name = m[2]?.toLowerCase();
    if (!name || VOID.has(name)) continue;
    out.push({ name, close: !!m[1] });
    if (m[1] || !RAW_TEXT.test(name)) continue;
    // Its text ends at its own closing tag, whatever is in it.
    const end = html.slice(TOKEN.lastIndex).search(new RegExp(`</${name}[\\s>]`, 'i'));
    if (end >= 0) TOKEN.lastIndex += end;
  }
}

/** The tags in `block`, in order: an HTML block's own, and those in text. */
function blockTags(state: EditorState, block: SyntaxNode): Tag[] {
  const out: Tag[] = [];
  if (!state.sliceDoc(block.from, block.to).includes('<')) return out;
  block.cursor().iterate((n) => {
    if (n.name === 'HTMLBlock' || n.name === 'HTMLTag') {
      readTags(state.sliceDoc(n.from, n.to), out);
      return false;
    }
    return !/^(FencedCode|CodeBlock|InlineCode)$/.test(n.name);
  });
  return out;
}

/** Follows `tags` through the elements `open`, outermost first. */
function follow(tags: readonly Tag[], open: string[]): void {
  for (const { name, close } of tags) {
    const at = close ? open.lastIndexOf(name) : open.push(name);
    if (close && at >= 0) open.length = at;
  }
}

/** Whether `block` holds HTML that is not just text with a look: a block of
 *  it, or a paragraph with an element of a block in it. */
function opensIsland(state: EditorState, block: SyntaxNode): boolean {
  // One that is only an image is drawn in its line (inlineImages.ts).
  if (block.name === 'HTMLBlock') return imageSpan(state, block) === null;
  if (block.name !== 'Paragraph') return false;
  const source = state.sliceDoc(block.from, block.to);
  if (!source.includes('<')) return false;
  // Nothing but tags: a row of badges, or an anchor.
  if (!/\S/.test(source.replace(TOKEN, ''))) return imageSpan(state, block) === null;
  let found = false;
  block.cursor().iterate((n) => {
    if (found) return false;
    if (n.name !== 'HTMLTag') return;
    const tag = /^<\/?([a-zA-Z][a-zA-Z\d-]*)/.exec(state.sliceDoc(n.from, n.to));
    if (tag && !/^img$/i.test(tag[1]) && !isTextTag(tag[1].toLowerCase())) found = true;
  });
  return found;
}

/** Elements the page draws something for, with no text in them. */
const BOX =
  /<(?:h[1-6]|hr|br|img|input|picture|pre|blockquote|details|summary|ul|ol|li|dl|dt|dd|table|t[rdh]|thead|tbody|tfoot)[\s/>]/i;
const SCRIPT = /<script[\s>][\s\S]*?<\/script\s*>/gi;

/**
 * Whether the page draws nothing for an island: an anchor, a script, a video
 * (the sanitizer drops both), a comment it hides. It is hidden as a hidden
 * comment is (hiddenComments.ts).
 */
export function drawsNothing(source: string, comments: HtmlCommentVisibility): boolean {
  const rest = source
    .replace(SCRIPT, '')
    .replace(/<!--([\s\S]*?)-->/g, (_, text) =>
      isHtmlCommentShown(text, comments) ? 'shown' : '',
    );
  return !BOX.test(rest) && !/\S/.test(rest.replace(TOKEN, ''));
}

const empties = new Map<string, string | null>();

/** The margin of the empty element the page has for an island it draws
 *  nothing for, or null when it has none (the sanitizer drops a script). */
export function emptyMargin(source: string): string | null {
  let margin = empties.get(source);
  if (margin === undefined) {
    const template = document.createElement('template');
    template.innerHTML = sanitizeRenderedMarkdown(renderMarkdown(source));
    const { content } = template;
    margin = content.querySelector('p') ? S('text') : content.firstElementChild ? '0px' : null;
    if (empties.size > 1000) empties.clear();
    empties.set(source, margin);
  }
  return margin;
}

/** How many elements whose closing tag turns out to be another's are followed
 *  to the document's end: each costs a walk over all of its tags. */
const MOST_UNCLOSED = 20;

const islandsByTree = new WeakMap<Tree, HtmlIsland[]>();

/** An island's markdown, less the indent of the items it is in. */
export function islandSource(state: EditorState, { from, to, indent }: HtmlIsland): string {
  const source = state.sliceDoc(from, to);
  return indent ? source.replace(new RegExp(`\\n[ \\t]{1,${indent}}`, 'g'), '\n') : source;
}

/** The document's islands. `tree` is the parse of `state`'s document. */
export function htmlIslands(state: EditorState, tree: Tree): HtmlIsland[] {
  const hit = islandsByTree.get(tree);
  if (hit) return hit;
  const out: HtmlIsland[] = [];
  const fm = frontmatterLines(state.doc);
  const start = fm ? state.doc.line(fm.to).to : 0;
  let unclosed = 0;
  // Read once each: a tag nothing closes is followed over all of them.
  const tags = new Map<number, Tag[]>();
  const tagsOf = (block: SyntaxNode) => {
    let own = tags.get(block.from);
    if (!own) tags.set(block.from, (own = blockTags(state, block)));
    return own;
  };
  // Where each name is closed last, so one that nothing closes (`<name>`, a
  // placeholder) is not followed at all.
  let closes: Map<string, number> | null = null;
  const closesAfter = (name: string, pos: number) => {
    if (!closes) {
      closes = new Map();
      const scan = (block: SyntaxNode | null) => {
        for (let b = block; b; b = b.nextSibling)
          if (/List$|^ListItem$/.test(b.name)) scan(b.firstChild);
          else for (const t of tagsOf(b)) if (t.close) closes!.set(t.name, b.from);
      };
      scan(tree.topNode.firstChild);
    }
    return (closes.get(name) ?? -1) > pos;
  };
  // The blocks of the document or of a list item. Not of a quote, whose rule
  // and marks run through its lines.
  const read = (first: SyntaxNode | null, items: number, indent: number) => {
    for (let c = first; c; c = c.nextSibling) {
      if (/^(Bullet|Ordered)List$/.test(c.name)) {
        for (const item of c.getChildren('ListItem')) {
          const mark = item.getChild('ListMark');
          if (mark)
            read(mark.nextSibling, items + 1, mark.to + 1 - state.doc.lineAt(mark.from).from);
        }
        continue;
      }
      if (unclosed >= MOST_UNCLOSED || c.from < start || !opensIsland(state, c)) continue;
      const { from } = c;
      const open: string[] = [];
      let last: SyntaxNode = c;
      const waits = () => open.some((tag) => !OPTIONAL_END.has(tag));
      follow(tagsOf(c), open);
      if (open.some((tag) => !OPTIONAL_END.has(tag) && !closesAfter(tag, from))) continue;
      while (waits() && last.nextSibling) {
        last = last.nextSibling;
        follow(tagsOf(last), open);
      }
      if (waits()) {
        unclosed++;
        continue;
      }
      const source = state.sliceDoc(c.from, last.to);
      // One an item opens with has the item's marker on its line.
      const alone = !/\S/.test(state.sliceDoc(state.doc.lineAt(c.from).from, c.from));
      // Source, all the same: a review comment's highlight and a diagram, which
      // only the editor's own lines draw, and a footnote, numbered by the page.
      if (
        alone &&
        !source.includes(`<!--${MDR_MARKER_PREFIX}`) &&
        !/^ *```mermaid|\[\^/m.test(source)
      )
        out.push({ from: c.from, to: last.to, items, indent });
      c = last;
    }
  };
  read(tree.topNode.firstChild, 0, 0);
  islandsByTree.set(tree, out);
  return out;
}

const ITEM = 'calc(0.5 * var(--mdr-prose))';
const IMAGE_MARGIN = 'calc(2 * var(--mdr-prose))';

/** The reading view's margins above and below an element, where it has any
 *  (the typography plugin's). */
const MARGINS: Record<string, readonly [string, string]> = {
  P: [S('text'), S('text')],
  UL: [S('text'), S('text')],
  OL: [S('text'), S('text')],
  DL: [S('text'), S('text')],
  DT: [S('text'), '0px'],
  LI: [ITEM, ITEM],
  DD: [ITEM, '0px'],
  BLOCKQUOTE: [S('quote'), S('quote')],
  PRE: [S('code'), S('code')],
  HR: [S('hr'), S('hr')],
  H1: ['0px', S('h1-bottom')],
  H2: [S('h2-top'), S('h2-bottom')],
  H3: [S('h3-top'), S('h3-bottom')],
  H4: [S('h4-top'), S('h4-bottom')],
  IMG: [IMAGE_MARGIN, IMAGE_MARGIN],
  PICTURE: [IMAGE_MARGIN, IMAGE_MARGIN],
};
/** Elements a child's margin goes through, to the block around them. */
const THROUGH = /^(P|DIV|DETAILS|SECTION|A|UL|OL|LI|DL|DT|DD|BLOCKQUOTE)$/;
const DRAWN = 'img,hr,br,input,video,audio,table,svg';

/** What an island has at its top or bottom: its outermost element there, that
 *  element's margin and the widest inside it that collapses with it. */
export interface IslandEdge {
  tag: string;
  own: string;
  inner: string[];
}
const NO_EDGE: IslandEdge = { tag: '', own: '0px', inner: [] };

/** The margin of an HTML comment the page shows as a block of its own. */
const commentMargin = (el: HTMLElement) =>
  el.classList.contains('doc-html-comment--pre')
    ? S('comment-pre')
    : el.classList.contains('doc-html-comment--block')
      ? S('comment')
      : undefined;

/** Takes the margins at one edge of `root` off the elements there: the
 *  spacing between blocks draws them (richMarkdown.ts, addContextClasses). */
function takeEdge(root: DocumentFragment, side: 0 | 1): IslandEdge {
  let edge: IslandEdge | null = null;
  const walk = (parent: ParentNode & Node) => {
    let n = side ? parent.lastChild : parent.firstChild;
    for (; n; n = side ? n.previousSibling : n.nextSibling) {
      if (n.nodeType === Node.COMMENT_NODE) continue;
      if (!(n instanceof HTMLElement)) {
        if (/\S/.test(n.textContent ?? '')) return;
        continue;
      }
      const table = n.classList.contains('table-scroll');
      const margin = table ? S('table') : (commentMargin(n) ?? MARGINS[n.tagName]?.[side]);
      if (!edge) edge = { tag: table ? 'TABLE' : n.tagName, own: margin ?? '0px', inner: [] };
      else if (margin) edge.inner.push(margin);
      if (margin) n.style[side ? 'marginBottom' : 'marginTop'] = '0';
      const empty = !/\S/.test(n.textContent ?? '') && !n.matches(DRAWN) && !n.querySelector(DRAWN);
      if (!empty) {
        if (!table && THROUGH.test(n.tagName) && !(side && n.matches('details:not([open])')))
          walk(n);
        return;
      }
      // Nothing in it: its margins meet, and the next one's meet them.
      const other = MARGINS[n.tagName]?.[side ? 0 : 1];
      if (other) {
        edge.inner.push(other);
        n.style[side ? 'marginTop' : 'marginBottom'] = '0';
      }
    }
  };
  walk(root);
  return edge ?? NO_EDGE;
}

export interface RenderedIsland {
  html: string;
  top: IslandEdge;
  bottom: IslandEdge;
}

const cache = new Map<string, RenderedIsland | null>();
const CACHE_CHARS = 32_000_000;
let cacheChars = 0;
const entryChars = (key: string, island: RenderedIsland | null) =>
  key.length + (island?.html.length ?? 0);
const LABEL = /\[((?:\\.|[^[\]\\])+)\]/g;
let defs: { of: string; byLabel: Map<string, string> } = { of: '', byLabel: new Map() };

/** The definitions out of all the document's, `refs`, that `source` may use. */
function usedDefinitions(source: string, refs: string): string {
  if (!refs) return '';
  if (defs.of !== refs) {
    const byLabel = new Map<string, string>();
    for (const def of refs.split('\n\n')) {
      const label = normalizeLabel(/^\[((?:\\.|[^\]\\])+)\]:/.exec(def)?.[1] ?? '');
      // The first one of a name is the one that counts.
      if (label && !byLabel.has(label)) byLabel.set(label, def);
    }
    defs = { of: refs, byLabel };
  }
  const used = new Set<string>();
  for (const [, label] of source.matchAll(LABEL)) {
    const def = defs.byLabel.get(normalizeLabel(label));
    if (def) used.add(def);
  }
  return [...used].join('\n\n');
}

/** An island as the reading view draws it, or null when it draws nothing. */
export function renderIsland(
  state: EditorState,
  tree: Tree,
  island: HtmlIsland,
  options: {
    filePath: string | undefined;
    keepLineBreaks: boolean | undefined;
    comments: HtmlCommentVisibility;
  },
): RenderedIsland | null {
  const source = islandSource(state, island);
  const refs = source.includes('[')
    ? usedDefinitions(source, referenceDefinitions(state, tree))
    : '';
  const { filePath, keepLineBreaks, comments } = options;
  const key = JSON.stringify([
    filePath,
    keepLineBreaks,
    comments.renderHtmlComments,
    comments.hiddenCommentPrefixes,
    refs,
    source,
  ]);
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const template = document.createElement('template');
  template.innerHTML = sanitizeRenderedMarkdown(
    renderMarkdown(refs ? `${source}\n\n${refs}` : source, filePath, {
      allowFrontmatter: false,
      keepLineBreaks,
      renderHtmlComments: comments.renderHtmlComments,
      hiddenCommentPrefixes: [...comments.hiddenCommentPrefixes],
    }),
  );
  const root = template.content;
  let out: RenderedIsland | null = null;
  if (/\S/.test(root.textContent ?? '') || root.querySelector(DRAWN)) {
    const top = takeEdge(root, 0);
    const bottom = takeEdge(root, 1);
    out = { html: template.innerHTML, top, bottom };
  }
  cacheChars += entryChars(key, out);
  cache.set(key, out);
  while (cacheChars > CACHE_CHARS && cache.size > 1) {
    const oldest = cache.keys().next().value as string;
    cacheChars -= entryChars(oldest, cache.get(oldest) ?? null);
    cache.delete(oldest);
  }
  return out;
}

/**
 * Where in an island's source (islandSource) a press on its drawing goes: the
 * words under it, looked for from the start of the block they are in.
 */
function sourceAt(dom: HTMLElement, source: string, e: MouseEvent): number {
  const at = (e.target as Element | null)?.closest?.('[data-src-start]');
  const start = at && dom.contains(at) ? Number(at.getAttribute('data-src-start')) : 0;
  const doc = dom.ownerDocument as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
  };
  const caret = doc.caretPositionFromPoint?.(e.clientX, e.clientY);
  const range = caret ? null : doc.caretRangeFromPoint?.(e.clientX, e.clientY);
  const node = caret?.offsetNode ?? range?.startContainer;
  const offset = caret?.offset ?? range?.startOffset ?? 0;
  if (node?.nodeType === Node.TEXT_NODE && dom.contains(node)) {
    // The line of text the press is on: a node's text may run over several.
    const text = (node as Text).data;
    const lineStart = offset ? text.lastIndexOf('\n', offset - 1) + 1 : 0;
    const lineEnd = text.indexOf('\n', offset);
    const words = text.slice(lineStart, lineEnd < 0 ? undefined : lineEnd);
    const found = words.trim() ? source.indexOf(words, start) : -1;
    if (found >= 0) return found + offset - lineStart;
  }
  return Math.min(start, source.length);
}

/** The document's position for `at` in the source of the island drawn from
 *  line start `from`: past the indent its lines carry there. */
function docPos(doc: Doc, from: number, source: string, at: number): number {
  const lines = source.slice(0, at).split('\n');
  const n = doc.lineAt(from).number + lines.length - 1;
  if (n > doc.lines) return doc.length;
  const line = doc.line(n);
  const indent = line.length - source.split('\n')[lines.length - 1].length;
  return Math.min(line.from + Math.max(0, indent) + lines[lines.length - 1].length, line.to);
}

export class HtmlIslandWidget extends WidgetType {
  /** What the spacing around it reads (richMarkdown.ts). */
  readonly kind = 'html';
  readonly source: string;
  readonly rendered: RenderedIsland;
  /** Whether it is the first thing on the page. */
  readonly first: boolean;
  /** How many list items it is in. */
  readonly items: number;
  constructor(source: string, rendered: RenderedIsland, first: boolean, items: number) {
    super();
    this.items = items;
    this.source = source;
    this.rendered = rendered;
    this.first = first;
  }
  toDOM(view: EditorView) {
    const d = document.createElement('div');
    d.className = 'cm-md-block cm-md-block-html prose max-w-none';
    if (this.items) {
      d.classList.add('cm-md-nested');
      d.style.setProperty('--mdr-in', String(this.items));
    }
    d.innerHTML = this.rendered.html;
    // Text of its own at an end, which no selector sees: the element beside
    // it is not the first or the last there (`.prose > :last-child`).
    for (const side of ['firstChild', 'lastChild'] as const) {
      const text = d[side];
      if (text?.nodeType !== Node.TEXT_NODE || !/\S/.test(text.textContent ?? '')) continue;
      const end = document.createElement('i');
      end.hidden = true;
      if (side === 'firstChild') d.prepend(end);
      else d.append(end);
    }
    // The page's first block loses its own margin, not one inside it.
    const { tag, own, inner } = this.rendered.top;
    const kept = tag === 'H2' || tag === 'TABLE' ? [own, ...inner] : inner;
    if (this.first && kept.length) d.style.paddingTop = `max(0px, ${kept.join(', ')})`;
    measureOnLoad(view, d);
    // One that opens and closes changes height (`toggle` does not bubble).
    d.addEventListener('toggle', () => view.requestMeasure(), true);
    d.addEventListener('mousedown', (e) => {
      const summary = (e.target as Element | null)?.closest?.('summary');
      // On its triangle a press opens and closes it, as in the reading view.
      if (summary && e.clientX < summary.getBoundingClientRect().left + TRIANGLE) return;
      e.preventDefault();
      if (e.button !== 0) return;
      const { doc, selection } = view.state;
      const head = docPos(doc, view.posAtDOM(d), this.source, sourceAt(d, this.source, e));
      view.focus();
      view.dispatch({
        selection: { anchor: e.shiftKey ? selection.main.anchor : head, head },
        effects: setFocus.of(true),
      });
    });
    // The press has opened the source; nothing in the drawing acts on it too.
    d.addEventListener('click', (e) => {
      const target = e.target as Element | null;
      const summary = target?.closest?.('summary');
      if (summary && e.clientX < summary.getBoundingClientRect().left + TRIANGLE) return;
      e.preventDefault();
    });
    return d;
  }
  eq(other: HtmlIslandWidget) {
    return (
      other.rendered === this.rendered && other.first === this.first && other.items === this.items
    );
  }
  ignoreEvent() {
    return true;
  }
}
/** The width of a `<summary>`'s triangle, in px. */
const TRIANGLE = 18;
