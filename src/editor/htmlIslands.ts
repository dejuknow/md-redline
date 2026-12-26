import {
  EditorSelection,
  StateEffect,
  type EditorState,
  type Extension,
  type Text as Doc,
} from '@codemirror/state';
import { EditorView, WidgetType } from '@codemirror/view';
import type { SyntaxNode, Tree } from '@lezer/common';
import {
  isHtmlCommentShown,
  renderMarkdown,
  type HtmlCommentVisibility,
} from '../markdown/pipeline';
import { sanitizeRenderedMarkdown } from '../lib/sanitize-html';
import { MDR_MARKER_PREFIX } from '../lib/comment-parser';
import { detailsKey, detailsOpen, rememberDetails } from '../lib/details-state';
import { stopWatchingTables, watchTablesIn } from '../lib/table-overflow';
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

/** A tag or a comment of raw HTML, and where in it. A comment has no name. */
interface HtmlToken extends Tag {
  from: number;
  to: number;
}

/** The tags and comments of `html`, in order. */
export function* htmlTokens(html: string): Generator<HtmlToken> {
  const token = new RegExp(TOKEN);
  for (let m = token.exec(html); m; m = token.exec(html)) {
    const name = m[2]?.toLowerCase() ?? '';
    const close = !!m[1];
    yield { name, close, from: m.index, to: token.lastIndex };
    if (close || !RAW_TEXT.test(name)) continue;
    // Its text ends at its own closing tag, whatever is in it.
    const end = html.slice(token.lastIndex).search(new RegExp(`</${name}[\\s>]`, 'i'));
    if (end >= 0) token.lastIndex += end;
  }
}

/** The tags of `html` that open or close an element, in order. */
function readTags(html: string, out: Tag[]): void {
  for (const { name, close } of htmlTokens(html))
    if (name && !VOID.has(name)) out.push({ name, close });
}

/** Where each tag in the islands of the document is, in order. */
export function islandTags(state: EditorState, tree: Tree): { from: number; to: number }[] {
  const out: { from: number; to: number }[] = [];
  for (const { from, to } of htmlIslands(state, tree))
    tree.iterate({
      from,
      to,
      enter: (n) => {
        if (n.name !== 'HTMLBlock' && n.name !== 'HTMLTag') return;
        for (const m of state.sliceDoc(n.from, n.to).matchAll(TOKEN))
          if (m[2]) out.push({ from: n.from + m.index, to: n.from + m.index + m[0].length });
        return false;
      },
    });
  return out;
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
const MOST_EMPTIES = 1000;

/** The margin of the empty element the page has for an island it draws
 *  nothing for, or null when it has none (the sanitizer drops a script). */
export function emptyMargin(html: string): string | null {
  // An anchor's name makes no difference to it, and a page can have many.
  const source = html.replace(/="[^"\n]*"/g, '=""');
  let margin = empties.get(source);
  if (margin === undefined) {
    const template = document.createElement('template');
    template.innerHTML = sanitizeRenderedMarkdown(renderMarkdown(source));
    const { content } = template;
    margin = content.querySelector('p') ? S('text') : content.firstElementChild ? '0px' : null;
    if (empties.size >= MOST_EMPTIES) empties.delete(empties.keys().next().value!);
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
  /** What each `<details>` in it is known by (details-state.ts). */
  details: string[];
  top: IslandEdge;
  bottom: IslandEdge;
}

/** An island's page HTML, and what each way its `<details>` stand makes of it. */
interface CachedIsland {
  html: string;
  details: string[];
  drawn: Map<string, RenderedIsland>;
}
const cache = new Map<string, CachedIsland | null>();
const CACHE_CHARS = 32_000_000;
let cacheChars = 0;
const entryChars = (key: string, island: CachedIsland | null) =>
  key.length + 2 * (island?.html.length ?? 0);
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

/** The island whose source is open, and how its `<details>` stood as it was. */
let left: {
  from: number;
  filePath: string | undefined;
  states: (boolean | undefined)[];
} | null = null;

interface IslandOptions {
  filePath: string | undefined;
  keepLineBreaks: boolean | undefined;
  comments: HtmlCommentVisibility;
}

/** An island's page HTML, or null when it draws nothing. */
function islandHtml(
  state: EditorState,
  tree: Tree,
  island: HtmlIsland,
  options: IslandOptions,
): CachedIsland | null {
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
  let hit = cache.get(key);
  if (hit === undefined) {
    // The definitions go first, as the first of a name is the one that counts
    // and the island may hold another.
    const before = refs ? `${refs}\n\n` : '';
    const template = document.createElement('template');
    template.innerHTML = sanitizeRenderedMarkdown(
      renderMarkdown(before + source, filePath, {
        allowFrontmatter: false,
        keepLineBreaks,
        renderHtmlComments: comments.renderHtmlComments,
        hiddenCommentPrefixes: [...comments.hiddenCommentPrefixes],
      }),
    );
    const root = template.content;
    if (before)
      for (const el of root.querySelectorAll('[data-src-start]'))
        for (const name of ['data-src-start', 'data-src-end'])
          if (el.hasAttribute(name))
            el.setAttribute(name, String(Number(el.getAttribute(name)) - before.length));
    hit =
      /\S/.test(root.textContent ?? '') || root.querySelector(DRAWN)
        ? {
            html: template.innerHTML,
            details: [...root.querySelectorAll('details')].map((d) => detailsKey(d, filePath)),
            drawn: new Map(),
          }
        : null;
    cacheChars += entryChars(key, hit);
    cache.set(key, hit);
    while (cacheChars > CACHE_CHARS && cache.size > 1) {
      const oldest = cache.keys().next().value as string;
      cacheChars -= entryChars(oldest, cache.get(oldest) ?? null);
      cache.delete(oldest);
    }
  }
  return hit;
}

/** Called while an island is source: notes how its `<details>` stood before
 *  any of it was edited. */
export function islandOpened(
  state: EditorState,
  tree: Tree,
  island: HtmlIsland,
  options: IslandOptions,
): void {
  const { filePath } = options;
  if (left?.from === island.from && left.filePath === filePath) return;
  const details = islandHtml(state, tree, island, options)?.details ?? [];
  left = { from: island.from, filePath, states: details.map(detailsOpen) };
}

/** An island as the reading view draws it, or null when it draws nothing. */
export function renderIsland(
  state: EditorState,
  tree: Tree,
  island: HtmlIsland,
  options: IslandOptions,
): RenderedIsland | null {
  const hit = islandHtml(state, tree, island, options);
  if (!hit) return null;
  const states = hit.details.map(detailsOpen);
  // One edited since it was drawn has another text: it stands as it did.
  if (left?.from === island.from && left.filePath === options.filePath) {
    if (left.states.length === states.length)
      left.states.forEach((open, i) => {
        if (open === undefined || states[i] !== undefined) return;
        rememberDetails(hit.details[i], open);
        states[i] = open;
      });
    left = null;
  }
  const as = states.map((open) => (open === undefined ? '-' : open ? 1 : 0)).join('');
  let drawn = hit.drawn.get(as);
  if (!drawn) {
    const template = document.createElement('template');
    template.innerHTML = hit.html;
    const root = template.content;
    root.querySelectorAll('details').forEach((d, i) => {
      if (states[i] !== undefined) d.toggleAttribute('open', states[i]);
    });
    const top = takeEdge(root, 0);
    const bottom = takeEdge(root, 1);
    drawn = { html: template.innerHTML, details: hit.details, top, bottom };
    if (hit.drawn.size > 8) hit.drawn.clear();
    hit.drawn.set(as, drawn);
  }
  return drawn;
}

/** `source` with everything the page shows no text for blanked out, each
 *  character in its place: tags, and where a link goes. */
function shownSource(source: string): string {
  const blank = (m: string) => '\0'.repeat(m.length);
  return source.replace(TOKEN, blank).replace(/\]\([^()\n]*\)/g, blank);
}

/** Where the `nth` (from 0) `words` in `text` is, or the last there is. */
function nthIndex(text: string, words: string, nth: number, from: number): number {
  let at = -1;
  for (let i = text.indexOf(words, from); i >= 0 && nth >= 0; nth--) {
    at = i;
    i = text.indexOf(words, i + words.length);
  }
  return at;
}

/**
 * Where in an island's source (islandSource) a place in its drawing is: the
 * words there, looked for from the start of the block they are in, past as
 * many of the same as the drawing has before them.
 */
export function sourceAt(dom: HTMLElement, source: string, node: Node, offset: number): number {
  const el = node instanceof Element ? node : node.parentElement;
  const at = el?.closest('[data-src-start]');
  const block = at && dom.contains(at) ? at : dom;
  const start = Math.min(Number(block.getAttribute('data-src-start') ?? 0), source.length);
  if (node.nodeType !== Node.TEXT_NODE || !dom.contains(node)) return start;
  const { data } = node as Text;
  let before = '';
  const texts = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  for (let t = texts.nextNode(); t && t !== node; t = texts.nextNode()) before += (t as Text).data;
  const shown = shownSource(source);
  // The line of text it is on (a node's text may run over several), or, where
  // that is written another way, the word.
  for (const end of [/\n/, /\s/]) {
    let from = offset;
    while (from > 0 && !end.test(data[from - 1])) from--;
    let to = offset;
    while (to < data.length && !end.test(data[to])) to++;
    const words = data.slice(from, to);
    if (!words.trim()) continue;
    const earlier = (before + data.slice(0, from)).split(words).length - 1;
    const found = nthIndex(shown, words, earlier, start);
    if (found >= 0) return found + offset - from;
  }
  return start;
}

/** The place in the page under a press: a text node and how far in. */
function placeAt(e: MouseEvent): { node: Node; offset: number } | null {
  const doc = (e.target as Node).ownerDocument as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
  };
  const caret = doc.caretPositionFromPoint?.(e.clientX, e.clientY);
  if (caret) return { node: caret.offsetNode, offset: caret.offset };
  const range = doc.caretRangeFromPoint?.(e.clientX, e.clientY);
  return range ? { node: range.startContainer, offset: range.startOffset } : null;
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
    watchTablesIn(d);
    sources.set(d, this.source);
    // One that opens or closes is drawn again: what it ends in, and so the gap
    // below it, is not the same. (`toggle` does not bubble. One drawn open
    // sends it too.)
    const all = [...d.querySelectorAll('details')];
    const stood = all.map((el) => el.open);
    d.addEventListener(
      'toggle',
      (e) => {
        const i = all.indexOf(e.target as HTMLDetailsElement);
        if (i < 0 || stood[i] === all[i].open) return;
        rememberDetails(this.rendered.details[i], all[i].open);
        view.dispatch({ effects: detailsToggled.of(null) });
      },
      true,
    );
    // The press has opened the source; nothing in the drawing acts on it too.
    d.addEventListener('click', (e) => {
      if (!onTriangle(e)) e.preventDefault();
    });
    return d;
  }
  destroy(dom: HTMLElement) {
    stopWatchingTables(dom);
  }
  eq(other: HtmlIslandWidget) {
    return (
      other.rendered === this.rendered && other.first === this.first && other.items === this.items
    );
  }
  ignoreEvent(e: Event) {
    // A press goes on to the editor (islandPress), but for one on a triangle.
    return !(
      e.type === 'mousedown' &&
      (e as MouseEvent).button === 0 &&
      !onTriangle(e as MouseEvent)
    );
  }
}

/** Sent when the reader opens or closes a `<details>`: islands are drawn as
 *  they now stand (details-state.ts). */
export const detailsToggled = StateEffect.define<null>();

/** The source each island on the page is drawn from. */
const sources = new WeakMap<Element, string>();

/** The width of a `<summary>`'s triangle, in px. */
const TRIANGLE = 18;
/** On its triangle a press opens and closes a `<details>`, as in the reading
 *  view. */
function onTriangle(e: MouseEvent): boolean {
  const summary = (e.target as Element | null)?.closest?.('summary');
  return !!summary && e.clientX < summary.getBoundingClientRect().left + TRIANGLE;
}

/** How far a press moves before it selects, in px. */
const DRAG = 5;

/**
 * A press on an island opens its source with the caret at the words pressed,
 * and a drag from there selects. The source takes the drawing's place at once,
 * so what is under the pointer changes; a press that hardly moves is a click.
 */
export function islandPress(): Extension {
  return EditorView.mouseSelectionStyle.of((view, press) => {
    const dom = (press.target as Element | null)?.closest?.<HTMLElement>('.cm-md-block-html');
    const source = dom ? sources.get(dom) : undefined;
    if (!dom || source === undefined || press.button !== 0) return null;
    const place = placeAt(press);
    const at = place ? sourceAt(dom, source, place.node, place.offset) : 0;
    let start = docPos(view.state.doc, view.posAtDOM(dom), source, at);
    let before = view.state.selection;
    return {
      get(e, extend, multiple) {
        const moved = Math.hypot(e.clientX - press.clientX, e.clientY - press.clientY) >= DRAG;
        const head = moved ? view.posAtCoords({ x: e.clientX, y: e.clientY }, false) : start;
        if (extend) return EditorSelection.single(before.main.anchor, head);
        return multiple
          ? before.addRange(EditorSelection.range(start, head))
          : EditorSelection.single(start, head);
      },
      update(u) {
        if (!u.docChanged) return;
        start = u.changes.mapPos(start);
        before = before.map(u.changes);
      },
    };
  });
}
