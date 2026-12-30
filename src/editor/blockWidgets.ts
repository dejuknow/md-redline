import {
  type EditorState,
  Facet,
  type Extension,
  Prec,
  type Range,
  StateField,
} from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  keymap,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from '@codemirror/view';
import { syntaxTree, ensureSyntaxTree } from '@codemirror/language';
import { isSecondaryClick } from '../lib/platform';
import type { SyntaxNode, Tree } from '@lezer/common';
import { stopWatchingTables, watchTablesIn } from '../lib/table-overflow';
import { tableCellRange, tableSource, tableSourceField } from './tableCommands';
import { decodeDiagramText, getStrippedMarkerRanges } from '../lib/comment-parser';
import { renderMarkdown, type HtmlCommentVisibility } from '../markdown/pipeline';
import { commentVisibility } from './hiddenComments';
import { isUndefinedReference } from './linkRefs';
import type { MermaidResult } from '../hooks/useMermaidRenderer';
import { focusField, setFocus } from './focus';
import { openedMatch } from './search';
import { paintSearch, searchMarks } from './searchMarks';
import {
  detailsToggled,
  HtmlIslandWidget,
  htmlIslands,
  islandOpened,
  islandPress,
  islandSource,
  renderIsland,
  type HtmlIsland,
} from './htmlIslands';
import { itemsAround } from './nestedBlocks';
import { cellSelection, installTableCells, syncTableCells, tableCommentClick } from './tableCells';
import { activeCommentFacet, commentAnchorsIn, sentCommentsFacet } from './comments';
import {
  applyMermaidSvgTextHighlight,
  getMermaidHighlightTheme,
  MERMAID_SVG_HIGHLIGHT_BG_CLASS,
} from '../lib/mermaid-highlights';
import { clearSearchMatches } from '../lib/search-highlight';
import { arrowLine } from './blockGaps';
import {
  imageEdgeFlush,
  undrawnTop,
  isReferenceImage,
  measureOnLoad,
  referenceDefinitions,
} from './inlineImages';

/**
 * Block-level widgets: a table, a Mermaid diagram, or a lone image is drawn
 * as its rendered form (through the app's own markdown pipeline) until the
 * selection enters its source range while the editor is focused, or while
 * a search has landed on a match there that it does not show (see shouldReveal
 * below). These
 * live in their own state field, separate from richMarkdown.ts's inline
 * decorations, because CodeMirror only accepts block replacements from a
 * StateField and never lets one nest inside another.
 */

/** Rendering context the block widgets need: local-image rewriting and SVGs. */
export interface RichContext {
  filePath?: string;
  mermaidSvgMap?: Map<string, MermaidResult>;
  keepLineBreaks?: boolean;
  onOpenMermaidFullscreen?: (source: string, blockIndex: number) => void;
}

export const richContext = Facet.define<RichContext, RichContext>({
  combine: (values) => values[0] ?? {},
});

function selectionTouches(state: EditorState, from: number, to: number): boolean {
  return state.selection.ranges.some((r) => r.from <= to && r.to >= from);
}

/**
 * True when the source at [from, to) should stay revealed instead of
 * collapsing into a widget: the selection touches the range, and either the
 * editor is focused or the active search match is in it with nothing drawn
 * there to show it. The search box, not the editor, holds DOM focus while the
 * user types a query and cycles matches with Enter.
 */
function shouldReveal(state: EditorState, from: number, to: number): boolean {
  if (!selectionTouches(state, from, to)) return false;
  return state.field(focusField) || matchOpened(state, from, to);
}

/** Whether the search opened the source `from`..`to` for its active match. */
function matchOpened(state: EditorState, from: number, to: number): boolean {
  const at = state.field(openedMatch, false) ?? null;
  return at !== null && at >= from && at <= to;
}

/**
 * A table is edited in its rendered grid (tableCells.ts), so a caret in a
 * cell that can be edited there leaves it rendered. It still opens to
 * source for a selection reaching into it, a cell holding HTML, or an
 * active search match the grid does not show (where a link goes).
 */
function shouldRevealTable(state: EditorState, from: number, to: number): boolean {
  if (!shouldReveal(state, from, to)) return false;
  if (matchOpened(state, from, to)) return true;
  const source = state.field(tableSourceField, false) ?? null;
  if (source !== null && source >= from && source <= to) return true;
  const sel = state.selection.main;
  if (sel.head < from || sel.head > to) return true;
  return cellSelection(state) === null;
}

/** The class of a table or diagram that is the page's first block. */
const FIRST = 'cm-md-block-first';

/** What an image widget renders with: no comments, the pipeline's default. */
const DROP_COMMENTS: HtmlCommentVisibility = {
  renderHtmlComments: false,
  hiddenCommentPrefixes: [],
};

/** The pipeline's options for `visibility` (commentVisibility). */
function commentOptions(visibility: HtmlCommentVisibility) {
  return {
    renderHtmlComments: visibility.renderHtmlComments,
    hiddenCommentPrefixes: [...visibility.hiddenCommentPrefixes],
  };
}

/** What the reading view draws `source` from: a comment's marker in inline
 *  code would be text otherwise, and show. */
function withoutMarkers(source: string): string {
  let out = '';
  let at = 0;
  for (const { start, end } of getStrippedMarkerRanges(source)) {
    out += source.slice(at, start);
    at = end;
  }
  return out + source.slice(at);
}

/**
 * A block rendered through the app's own markdown pipeline (tables, images),
 * so it looks exactly like the rendered view. Clicking it moves the cursor into
 * the block, which reveals the source.
 */
class HtmlBlockWidget extends WidgetType {
  readonly source: string;
  readonly filePath: string | undefined;
  readonly kind: string;
  readonly keepLineBreaks: boolean | undefined;
  /** Extra classes: an image's margins the gaps beside it take over
   *  (imageEdgeFlush). */
  readonly extraClass: string;
  /** The document's reference definitions, for a table whose cells hold a
   *  reference-style image; rendered after it, where they draw nothing. */
  readonly refs: string;
  /** Which HTML comments show, as in the reading view (a table's cells). */
  readonly comments: HtmlCommentVisibility;
  /** How many list items the block is in: it starts at the text of the
   *  innermost, as in the reading view. */
  readonly items: number;
  /** Whether it is the first thing on the page (isFirst). */
  readonly first: boolean;
  constructor(
    source: string,
    filePath: string | undefined,
    kind: string,
    keepLineBreaks: boolean | undefined,
    extraClass = '',
    refs = '',
    comments: HtmlCommentVisibility = DROP_COMMENTS,
    items = 0,
    first = false,
  ) {
    super();
    this.source = source;
    this.filePath = filePath;
    this.kind = kind;
    this.keepLineBreaks = keepLineBreaks;
    this.extraClass = extraClass;
    this.refs = refs;
    this.comments = comments;
    this.items = items;
    this.first = first;
  }
  private place(dom: HTMLElement) {
    dom.classList.toggle(FIRST, this.first);
    dom.classList.toggle('cm-md-nested', this.items > 0);
    if (this.items) dom.style.setProperty('--mdr-in', String(this.items));
    else dom.style.removeProperty('--mdr-in');
  }
  private render(text: string) {
    const source = withoutMarkers(text);
    return renderMarkdown(this.refs ? `${source}\n\n${this.refs}` : source, this.filePath, {
      allowFrontmatter: false,
      keepLineBreaks: this.keepLineBreaks,
      ...commentOptions(this.comments),
    });
  }
  toDOM(view: EditorView) {
    const d = document.createElement('div');
    d.className = `cm-md-block cm-md-block-${this.kind} prose max-w-none ${this.extraClass}`.trim();
    this.place(d);
    d.innerHTML = this.render(this.source);
    // An image (alone, or in a table cell) has no height until it loads.
    measureOnLoad(view, d);
    watchTablesIn(d);
    // A table is edited in place, cell by cell (tableCells.ts). The render
    // hook reads the context live, since this DOM outlives this widget.
    const cells =
      this.kind === 'table'
        ? installTableCells(d, view, (text) => {
            const src = withoutMarkers(text);
            const ctx = view.state.facet(richContext);
            const { state } = view;
            const tree = ensureSyntaxTree(state, state.doc.length, 200) ?? syntaxTree(state);
            const refs = tableRefs(state, tree, src);
            return renderMarkdown(refs ? `${src}\n\n${refs}` : src, ctx.filePath, {
              allowFrontmatter: false,
              keepLineBreaks: ctx.keepLineBreaks,
              ...commentOptions(state.facet(commentVisibility)),
            });
          })
        : null;
    d.addEventListener('mousedown', (e) => {
      const cell = (e.target as HTMLElement | null)?.closest?.<HTMLElement>('td,th');
      // A click inside the cell being edited places the caret there.
      if (cell?.hasAttribute('data-cell-editing')) return;
      e.preventDefault();
      if (cell && cells?.press(cell, e)) return;
      // CodeMirror reuses this DOM node (and this closure) across edits when
      // eq() says the widget is unchanged, so the block's position must be
      // resolved fresh from the DOM rather than captured at construction.
      const pos = view.posAtDOM(d);
      // A cell that cannot be edited in place (it holds HTML) opens the
      // table's source, with the caret at the end of that cell's text,
      // where the reader is looking.
      const tr = cell?.closest('tr');
      if (cell && tr && this.kind === 'table') {
        const col = Array.from(tr.children).indexOf(cell);
        const body = tr.parentElement;
        const row = cell.tagName === 'TH' || !body ? 0 : Array.from(body.children).indexOf(tr) + 1;
        const range = tableCellRange(view.state, pos, row, col);
        if (range) {
          view.dispatch({ selection: { anchor: range.to } });
          view.focus();
          return;
        }
      }
      view.dispatch({ selection: { anchor: pos } });
      view.focus();
    });
    return d;
  }
  eq(other: HtmlBlockWidget) {
    return (
      other.source === this.source &&
      other.filePath === this.filePath &&
      other.keepLineBreaks === this.keepLineBreaks &&
      other.extraClass === this.extraClass &&
      other.refs === this.refs &&
      other.comments === this.comments &&
      other.items === this.items &&
      other.first === this.first
    );
  }
  // A table keeps its DOM across edits, so a cell being typed in keeps its
  // focus and caret while the rest of the grid redraws around it.
  updateDOM(dom: HTMLElement, view: EditorView) {
    if (this.kind !== 'table' || !dom.classList.contains('cm-md-block-table')) return false;
    this.place(dom);
    syncTableCells(dom, this.render(this.source), this.source);
    // An image a cell now holds has no height until it loads.
    measureOnLoad(view, dom);
    watchTablesIn(dom);
    return true;
  }
  destroy(dom: HTMLElement) {
    stopWatchingTables(dom);
  }
  ignoreEvent() {
    return true;
  }
}

/** Marks a diagram label painted with a comment, as a table cell's mark
 *  carries data-grid-comment; LiveEditor measures card positions from it. */
export const DIAGRAM_MARK = 'data-diagram-comment';

/** The Mermaid fence a widget's DOM stands for, resolved live: CodeMirror
 *  reuses the DOM across edits, so a position captured earlier goes stale. */
function fenceAt(view: EditorView, dom: HTMLElement): { from: number; to: number } | null {
  let pos: number;
  try {
    pos = view.posAtDOM(dom);
  } catch {
    return null;
  }
  let n: SyntaxNode | null = syntaxTree(view.state).resolveInner(pos, 1);
  while (n && n.name !== 'FencedCode') n = n.parent;
  return n && n.from === pos ? { from: n.from, to: n.to } : null;
}

/** Every place `words` occurs in `text`, ignoring whitespace: Mermaid splits
 *  a long label into rows whose text runs together with no space between. */
function findIgnoringSpace(text: string, words: string): Array<[number, number]> {
  const idx: number[] = [];
  let flat = '';
  for (let i = 0; i < text.length; i++) {
    if (!/\s/.test(text[i])) {
      flat += text[i];
      idx.push(i);
    }
  }
  const needle = words.replace(/\s+/g, '');
  const out: Array<[number, number]> = [];
  if (!needle) return out;
  for (let i = flat.indexOf(needle); i !== -1; i = flat.indexOf(needle, i + needle.length)) {
    out.push([idx[i], idx[i + needle.length - 1] + 1]);
  }
  return out;
}

/**
 * Which label shows the anchored `words`, and where in its text: the same
 * copy of the words as the anchor is in the diagram's source (`before` is
 * the source up to the anchor), or the last copy when the labels have fewer.
 */
export function matchLabel(
  labels: string[],
  before: string,
  words: string,
): { label: number; from: number; to: number } | null {
  // A `%%` line is a Mermaid comment: it draws no label, so a copy of the
  // words there is not one the labels have.
  const copy = findIgnoringSpace(before.replace(/^[ \t]*%%.*$/gm, ''), words).length;
  const hits = labels.flatMap((text, label) =>
    findIgnoringSpace(text, words).map(([from, to]) => ({ label, from, to })),
  );
  return hits[Math.min(copy, hits.length - 1)] ?? null;
}

/**
 * Paint the comments anchored in a diagram's source onto its labels, the
 * way the rendered view does (an SVG <text> holds no <mark>, so each gets a
 * highlight rect). A label used more than once is matched by which copy of
 * the words the anchor is in the source. Skips the work when nothing it
 * paints from has changed.
 */
function paintDiagram(view: EditorView, dom: HTMLElement) {
  if (!dom.isConnected) return;
  const fence = fenceAt(view, dom);
  const svg = dom.querySelector<SVGSVGElement>('.mermaid-svg svg');
  if (!fence || !svg) return;
  const anchors = commentAnchorsIn(view.state, fence.from, fence.to);
  const key = anchors
    .map((a) => `${a.id}:${a.from - fence.from}:${a.to - fence.from}:${a.className}`)
    .join('|');
  if ((dom.dataset.paintedComments ?? '') === key) return;
  // The rects are sized from the labels' boxes, so the key is kept only once
  // they measure true: not while hidden (no layout) or while a typeface is
  // still loading, which repaints when it lands.
  if (dom.getClientRects().length === 0) return;
  if (document.fonts?.status === 'loading') {
    delete dom.dataset.paintedComments;
    void document.fonts.ready.then(() => requestAnimationFrame(() => paintDiagram(view, dom)));
  } else dom.dataset.paintedComments = key;
  for (const r of svg.querySelectorAll(`.${MERMAID_SVG_HIGHLIGHT_BG_CLASS}`)) r.remove();
  for (const el of svg.querySelectorAll<SVGElement>(`[${DIAGRAM_MARK}]`)) {
    el.removeAttribute(DIAGRAM_MARK);
    delete el.dataset.commentIds;
    el.classList.remove('mermaid-comment-highlight', 'mermaid-comment-highlight-active');
    el.style.cursor = '';
  }
  // Under the search's highlights, as in the reading view.
  clearSearchMatches(svg);
  paintAnchors(view, svg, fence, anchors);
  paintSearch(view, dom);
}

function paintAnchors(
  view: EditorView,
  svg: SVGSVGElement,
  fence: { from: number },
  anchors: ReturnType<typeof commentAnchorsIn>,
) {
  if (anchors.length === 0) return;
  const theme = getMermaidHighlightTheme(getComputedStyle(document.documentElement));
  const labels = Array.from(svg.querySelectorAll<SVGElement>('text'));
  const texts = labels.map((el) => el.textContent ?? '');
  for (const an of anchors) {
    // A trace would have to be a rect over the label, which is not faint by
    // any reading: resolved comments stay unpainted in diagrams, as in Read.
    if (an.className.includes('comment-highlight-resolved')) continue;
    const words = decodeDiagramText(view.state.sliceDoc(an.from, an.to));
    const before = decodeDiagramText(view.state.sliceDoc(fence.from, an.from));
    const found = matchLabel(texts, before, words);
    if (!found) continue;
    const hit = { el: labels[found.label], a: found.from, b: found.to };
    const active = an.className.includes('comment-highlight-active');
    const ids = hit.el.dataset.commentIds ? hit.el.dataset.commentIds.split(',') : [];
    if (!ids.includes(an.id)) ids.push(an.id);
    hit.el.dataset.commentIds = ids.join(',');
    hit.el.setAttribute(DIAGRAM_MARK, '');
    hit.el.classList.add('mermaid-comment-highlight');
    if (active) hit.el.classList.add('mermaid-comment-highlight-active');
    applyMermaidSvgTextHighlight(hit.el, theme, active, hit.a, hit.b, an.id);
  }
}

/**
 * Open a diagram's source for editing, with the caret on its first source
 * line (or the end of its last, coming up from below), focused, in the one
 * transaction that reveals it: a caret placed first and focused after would
 * land on the widget. The source takes the diagram's place, so only what is
 * below it moves.
 */
function openDiagramSource(
  view: EditorView,
  fence: { from: number; to: number },
  fromBelow = false,
) {
  const doc = view.state.doc;
  const open = doc.lineAt(fence.from).number;
  const close = doc.lineAt(fence.to).number;
  const caret = fromBelow
    ? doc.line(Math.max(open, close - 1)).to
    : doc.line(Math.min(close, open + 1)).from;
  view.focus();
  view.dispatch({
    selection: { anchor: caret },
    effects: setFocus.of(true),
    scrollIntoView: true,
  });
}

/**
 * Arrowing up or down onto a drawn diagram opens its source, as arrowing
 * onto a table steps into its grid, instead of jumping over it, which is
 * what the editor does with a block it draws as one piece.
 */
function stepIntoDiagram(forward: boolean) {
  return (view: EditorView): boolean => {
    const sel = view.state.selection.main;
    if (!sel.empty) return false;
    const { doc } = view.state;
    const line = doc.lineAt(sel.head);
    // The next line, or across the space between blocks the one beyond it.
    const next = arrowLine(view.state, line, forward);
    if (!next) return false;
    let fence: { from: number; to: number } | null = null;
    view.state.field(blockWidgetsField).between(next.from, next.to, (from, to, deco) => {
      const { widget } = deco.spec;
      if (!(widget instanceof MermaidWidget || widget instanceof HtmlIslandWidget)) return;
      if (forward ? from === next.from : to === next.to) fence = { from, to };
    });
    if (!fence) return false;
    // Still inside a wrapped line: the arrow moves within it first.
    if (doc.lineAt(view.moveVertically(sel, forward).head).number === line.number) return false;
    openDiagramSource(view, fence, !forward);
    return true;
  };
}

/**
 * A rendered Mermaid diagram. Carries the same fullscreen-expand button as
 * the rendered view's widget (MarkdownViewer.tsx), keyed by source text and
 * source-order index so the host can look the diagram back up.
 *
 * A click leaves the picture where it is (a click on a commented label
 * opens that comment); the source opens on purpose, with the Edit diagram
 * button, a double-click, or arrowing in from the line above or below.
 */
class MermaidWidget extends WidgetType {
  /** Same discriminator HtmlBlockWidget carries; richMarkdown.ts reads it. */
  readonly kind = 'mermaid';
  readonly svg: string;
  readonly source: string;
  readonly blockIndex: number;
  readonly first: boolean;
  readonly onExpand: ((source: string, blockIndex: number) => void) | undefined;
  constructor(
    svg: string,
    source: string,
    blockIndex: number,
    onExpand: ((source: string, blockIndex: number) => void) | undefined,
    first: boolean,
  ) {
    super();
    this.first = first;
    this.svg = svg;
    this.source = source;
    this.blockIndex = blockIndex;
    this.onExpand = onExpand;
  }
  toDOM(view: EditorView) {
    const d = document.createElement('div');
    // Same markup as MarkdownViewer's mermaid pass, so the panel, padding
    // and expand button style identically in both modes.
    d.className = 'cm-md-block cm-md-block-mermaid mermaid-block';
    if (this.first) d.classList.add(FIRST);
    const svgDiv = document.createElement('div');
    svgDiv.className = 'mermaid-svg';
    svgDiv.innerHTML = this.svg;
    d.appendChild(svgDiv);
    d.addEventListener('mousedown', (e) => {
      // No caret placement and no native selection: the picture stays.
      e.preventDefault();
      // Only a plain primary press opens a label's comment: not the menu's
      // click, and not the first press of a double-click, which opens the
      // source.
      if (e.button !== 0 || e.detail > 1 || isSecondaryClick(e)) return;
      const label = (e.target as Element | null)?.closest?.<SVGElement>(`[${DIAGRAM_MARK}]`);
      const id = label?.dataset.commentIds?.split(',')[0];
      if (id) view.state.facet(tableCommentClick)?.(id);
    });
    const openSource = () => {
      const fence = fenceAt(view, d);
      if (fence) openDiagramSource(view, fence);
    };
    d.addEventListener('dblclick', (e) => {
      e.preventDefault();
      openSource();
    });
    // The buttons act on their own click (Enter or Space from the keyboard
    // too), never on the wrapper's mousedown.
    const button = (cls: string, label: string, icon: string, act: () => void) => {
      const b = document.createElement('button');
      b.className = cls;
      b.type = 'button';
      b.setAttribute('aria-label', label);
      b.title = label;
      b.innerHTML = icon;
      b.addEventListener('mousedown', (e) => e.stopPropagation());
      b.addEventListener('dblclick', (e) => e.stopPropagation());
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        act();
      });
      return b;
    };
    d.appendChild(
      button(
        'mermaid-block-edit',
        'Edit diagram',
        `<svg fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="m16.862 4.487 1.687-1.688a1.875 1.875 0 1 1 2.652 2.652L10.582 16.07a4.5 4.5 0 0 1-1.897 1.13L6 18l.8-2.685a4.5 4.5 0 0 1 1.13-1.897l8.932-8.931Zm0 0L19.5 7.125"/></svg>`,
        openSource,
      ),
    );
    const expandBtn = button(
      'mermaid-block-expand',
      'Open in fullscreen',
      `<svg fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M3.75 3.75v4.5m0-4.5h4.5m-4.5 0L9 9M3.75 20.25v-4.5m0 4.5h4.5m-4.5 0L9 15M20.25 3.75h-4.5m4.5 0v4.5m0-4.5L15 9m5.25 11.25h-4.5m4.5 0v-4.5m0 4.5L15 15"/></svg>`,
      () => this.onExpand?.(this.source, this.blockIndex),
    );
    expandBtn.dataset.mermaidSource = this.source;
    expandBtn.dataset.mermaidBlockIndex = String(this.blockIndex);
    d.appendChild(expandBtn);
    // The label rects are measured from the laid-out SVG.
    requestAnimationFrame(() => paintDiagram(view, d));
    return d;
  }
  eq(other: MermaidWidget) {
    return (
      other.svg === this.svg &&
      other.blockIndex === this.blockIndex &&
      other.source === this.source &&
      other.first === this.first
    );
  }
  ignoreEvent() {
    return true;
  }
}

/**
 * Keeps the diagrams' label highlights current after an edit and when the
 * active or sent comment changes, as tableHighlights does for the grids.
 */
const diagramHighlights = ViewPlugin.fromClass(
  class {
    update(u: ViewUpdate) {
      const facets =
        u.startState.facet(activeCommentFacet) !== u.state.facet(activeCommentFacet) ||
        u.startState.facet(sentCommentsFacet) !== u.state.facet(sentCommentsFacet);
      if (!u.docChanged && !facets && !u.viewportChanged) return;
      const view = u.view;
      queueMicrotask(() => {
        for (const d of view.contentDOM.querySelectorAll<HTMLElement>('.cm-md-block-mermaid')) {
          paintDiagram(view, d);
        }
      });
    }
  },
);

/** The definitions a table's cells may need: only when one holds an image. */
function tableRefs(state: EditorState, tree: Tree, source: string): string {
  return source.includes('![') ? referenceDefinitions(state, tree) : '';
}

/**
 * Block widgets: a table, a Mermaid diagram, or a lone image is drawn as its
 * rendered form until the selection enters its source range and shouldReveal
 * says so (focused, or a search match nothing drawn shows).
 */
function buildBlockWidgets(state: EditorState): DecorationSet {
  const ctx = state.facet(richContext);
  const tree = ensureSyntaxTree(state, state.doc.length, 200) ?? syntaxTree(state);
  const decos: Range<Decoration>[] = [];
  // Every mermaid fence counts toward the index, whether or not it gets a
  // widget, so indices stay aligned with collectMermaidBlocks.
  let mermaidIndex = 0;
  const lineSpan = (from: number, to: number) =>
    [state.doc.lineAt(from).from, state.doc.lineAt(to).to] as const;
  // Nothing drawn above: a table or a diagram keeps its top margin there,
  // where no blank line is its gap.
  const top = state.doc.line(undrawnTop(state) + 1).from;
  const isFirst = (lineStart: number) => lineStart === top;
  const islands = htmlIslands(state, tree);
  const drawnIslands = new Set<HtmlIsland>();
  let island = 0;
  tree.iterate({
    enter: (n) => {
      while (island < islands.length && islands[island].to <= n.from) island++;
      const within = islands[island];
      if (within && n.name !== 'Document' && n.from >= within.from) {
        if (drawnIslands.has(within)) return false;
        // The run's first block draws all of it.
        const [a, b] = lineSpan(within.from, within.to);
        const options = {
          filePath: ctx.filePath,
          keepLineBreaks: ctx.keepLineBreaks,
          comments: state.facet(commentVisibility),
        };
        const opens = n.from === within.from && shouldReveal(state, a, b);
        if (opens) islandOpened(state, tree, within, options);
        const rendered =
          n.from === within.from &&
          !opens &&
          // A comment's highlight is on the editor's own text.
          !commentAnchorsIn(state, a, b).length &&
          renderIsland(state, tree, within, options);
        if (rendered) {
          drawnIslands.add(within);
          decos.push(
            Decoration.replace({
              widget: new HtmlIslandWidget(
                islandSource(state, within),
                rendered,
                isFirst(a),
                within.items,
              ),
              block: true,
            }).range(a, b),
          );
          return false;
        }
      }
      if (n.name === 'Table') {
        const [a, b] = lineSpan(n.from, n.to);
        if (shouldRevealTable(state, a, n.to)) return false;
        // A table inside a blockquote carries the quote's marks on its rows,
        // and one opening a list item starts after the bullet; either would
        // render garbled or lose its marker as a widget, so both stay source.
        if (n.node.getChildren('QuoteMark').length > 0) return false;
        if (state.sliceDoc(a, n.from).trim()) return false;
        const src = tableSource(state, n.from, n.to);
        decos.push(
          Decoration.replace({
            widget: new HtmlBlockWidget(
              src,
              ctx.filePath,
              'table',
              ctx.keepLineBreaks,
              '',
              tableRefs(state, tree, src),
              state.facet(commentVisibility),
              itemsAround(n.node).items,
              isFirst(a),
            ),
            block: true,
          }).range(a, b),
        );
        return false;
      }
      if (n.name === 'FencedCode') {
        const info = n.node.getChild('CodeInfo');
        const lang = info ? state.sliceDoc(info.from, info.to).trim() : '';
        if (lang !== 'mermaid') return false;
        // Only the fence style collectMermaidBlocks recognises (exactly three
        // backticks) counts toward the index the fullscreen button reports;
        // any other style has no entry there and stays source.
        if (!/^```mermaid\s*$/.test(state.doc.lineAt(n.from).text)) return false;
        const blockIndex = mermaidIndex++;
        if (shouldReveal(state, n.from, n.to)) return false;
        const text = n.node.getChild('CodeText');
        const src = text ? state.sliceDoc(text.from, text.to).trim() : '';
        const svg = ctx.mermaidSvgMap?.get(src)?.svg;
        if (!svg) return false;
        const [a, b] = lineSpan(n.from, n.to);
        decos.push(
          Decoration.replace({
            widget: new MermaidWidget(
              svg,
              src,
              blockIndex,
              ctx.onOpenMermaidFullscreen,
              isFirst(a),
            ),
            block: true,
          }).range(a, b),
        );
        return false;
      }
      if (n.name === 'Paragraph') {
        const img = n.node.firstChild;
        if (
          img &&
          // One in a list item or a quote is drawn in its line, which has the
          // item's inset and the quote's rule (inlineImages.ts). One whose
          // source runs over two lines cannot be: it is drawn here, without
          // the marker of an item it opens.
          (n.node.parent?.name === 'Document' ||
            state.doc.lineAt(n.from).number < state.doc.lineAt(n.to).number) &&
          img.name === 'Image' &&
          img.from === n.from &&
          img.to === n.to &&
          // An embed (`![[file]]`) or a label with no definition is text.
          !isUndefinedReference(state, img) &&
          !shouldReveal(state, n.from, n.to)
        ) {
          const [a, b] = lineSpan(n.from, n.to);
          // A reference image renders on its own only with the definitions.
          const refs = isReferenceImage(state, img) ? referenceDefinitions(state, tree) : '';
          const src = state.sliceDoc(n.from, n.to) + (refs ? `\n\n${refs}` : '');
          // The gaps beside it take over its margins, as for an image in a
          // line (richMarkdown.ts reads the same rule for the spacing).
          const flush = imageEdgeFlush(state, n.node, true, true);
          const extra = [
            flush.top ? 'cm-md-image-flush-top' : '',
            flush.bottom ? 'cm-md-image-flush-bottom' : '',
          ].join(' ');
          decos.push(
            Decoration.replace({
              widget: new HtmlBlockWidget(
                src,
                ctx.filePath,
                'image',
                ctx.keepLineBreaks,
                extra,
                '',
                undefined,
                itemsAround(n.node).items,
              ),
              block: true,
            }).range(a, b),
          );
        }
        return false;
      }
      return true;
    },
  });
  return Decoration.set(decos, true);
}

export const blockWidgetsField = StateField.define<DecorationSet>({
  create: buildBlockWidgets,
  update(value, tr) {
    const focusChanged = tr.effects.some((e) => e.is(setFocus));
    if (
      tr.docChanged ||
      tr.selection ||
      focusChanged ||
      tr.effects.some((e) => e.is(detailsToggled)) ||
      tr.startState.facet(richContext) !== tr.state.facet(richContext) ||
      tr.startState.facet(commentVisibility) !== tr.state.facet(commentVisibility) ||
      tr.startState.field(openedMatch, false) !== tr.state.field(openedMatch, false) ||
      tr.startState.field(tableSourceField, false) !== tr.state.field(tableSourceField, false) ||
      syntaxTree(tr.startState) !== syntaxTree(tr.state)
    ) {
      return buildBlockWidgets(tr.state);
    }
    return value;
  },
  provide: (f) => EditorView.decorations.from(f),
});

export function blockWidgets(): Extension {
  // buildBlockWidgets reads focusField (via shouldReveal); include it here so
  // blockWidgets() works stand-alone, without richMarkdown() also installed.
  // CodeMirror dedupes a StateField by identity, so when both extensions are
  // present (the normal case, in LiveEditor.tsx) this is a no-op.
  return [
    focusField,
    tableSourceField,
    openedMatch,
    blockWidgetsField,
    searchMarks,
    islandPress(),
    diagramHighlights,
    Prec.high(
      keymap.of([
        { key: 'ArrowDown', run: stepIntoDiagram(true) },
        { key: 'ArrowUp', run: stepIntoDiagram(false) },
      ]),
    ),
  ];
}
