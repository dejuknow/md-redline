import { type EditorState, Facet, type Extension, type Range, StateField } from '@codemirror/state';
import { Decoration, type DecorationSet, EditorView, WidgetType } from '@codemirror/view';
import { syntaxTree, ensureSyntaxTree } from '@codemirror/language';
import { tableCellRange, tableSourceField } from './tableCommands';
import { renderMarkdown } from '../markdown/pipeline';
import type { MermaidResult } from '../hooks/useMermaidRenderer';
import { focusField, setFocus } from './focus';
import { searchConfig } from './search';
import { cellSelection, installTableCells, syncTableCells } from './tableCells';

/**
 * Block-level widgets: a table, a Mermaid diagram, or a lone image is drawn
 * as its rendered form (through the app's own markdown pipeline) until the
 * selection enters its source range while the editor is focused, or while
 * an active search has landed a hit there (see shouldReveal below). These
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
 * editor is focused or a search is active. The search box, not the editor,
 * holds DOM focus while the user types a query and cycles hits with Enter,
 * so `focusField` alone would never see a search-driven selection as
 * focused; treating a non-empty query as focus-equivalent lets a hit inside
 * a table or diagram still open to source when the active hit lands there.
 */
function shouldReveal(state: EditorState, from: number, to: number): boolean {
  if (!selectionTouches(state, from, to)) return false;
  return state.field(focusField) || state.facet(searchConfig).query !== '';
}

/**
 * A table is edited in its rendered grid (tableCells.ts), so a caret in a
 * cell that can be edited there leaves it rendered. It still opens to
 * source for a selection reaching into it, a cell holding HTML, or an
 * active search hit.
 */
function shouldRevealTable(state: EditorState, from: number, to: number): boolean {
  if (!shouldReveal(state, from, to)) return false;
  if (state.facet(searchConfig).query !== '') return true;
  if (state.field(tableSourceField, false) === from) return true;
  const sel = state.selection.main;
  if (sel.head < from || sel.head > to) return true;
  return cellSelection(state) === null;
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
  constructor(
    source: string,
    filePath: string | undefined,
    kind: string,
    keepLineBreaks: boolean | undefined,
  ) {
    super();
    this.source = source;
    this.filePath = filePath;
    this.kind = kind;
    this.keepLineBreaks = keepLineBreaks;
  }
  private render(source: string) {
    return renderMarkdown(source, this.filePath, {
      allowFrontmatter: false,
      keepLineBreaks: this.keepLineBreaks,
    });
  }
  toDOM(view: EditorView) {
    const d = document.createElement('div');
    d.className = `cm-md-block cm-md-block-${this.kind} prose max-w-none`;
    d.innerHTML = this.render(this.source);
    // A table is edited in place, cell by cell (tableCells.ts). The render
    // hook reads the context live, since this DOM outlives this widget.
    const cells =
      this.kind === 'table'
        ? installTableCells(d, view, (src) => {
            const ctx = view.state.facet(richContext);
            return renderMarkdown(src, ctx.filePath, {
              allowFrontmatter: false,
              keepLineBreaks: ctx.keepLineBreaks,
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
      other.keepLineBreaks === this.keepLineBreaks
    );
  }
  // A table keeps its DOM across edits, so a cell being typed in keeps its
  // focus and caret while the rest of the grid redraws around it.
  updateDOM(dom: HTMLElement) {
    if (this.kind !== 'table' || !dom.classList.contains('cm-md-block-table')) return false;
    syncTableCells(dom, this.render(this.source), this.source);
    return true;
  }
  ignoreEvent() {
    return true;
  }
}

/**
 * A rendered Mermaid diagram. Carries the same fullscreen-expand button as
 * the rendered view's widget (MarkdownViewer.tsx), keyed by source text and
 * source-order index so the host can look the diagram back up.
 */
class MermaidWidget extends WidgetType {
  /** Same discriminator HtmlBlockWidget carries; richMarkdown.ts reads it. */
  readonly kind = 'mermaid';
  readonly svg: string;
  readonly source: string;
  readonly blockIndex: number;
  readonly onExpand: ((source: string, blockIndex: number) => void) | undefined;
  constructor(
    svg: string,
    source: string,
    blockIndex: number,
    onExpand: ((source: string, blockIndex: number) => void) | undefined,
  ) {
    super();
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
    const svgDiv = document.createElement('div');
    svgDiv.className = 'mermaid-svg';
    svgDiv.innerHTML = this.svg;
    d.appendChild(svgDiv);
    d.addEventListener('mousedown', (e) => {
      e.preventDefault();
      // Same reuse hazard as HtmlBlockWidget: resolve the position live.
      const pos = view.posAtDOM(d);
      view.dispatch({ selection: { anchor: pos } });
      view.focus();
    });
    const expandBtn = document.createElement('button');
    expandBtn.className = 'mermaid-block-expand';
    expandBtn.type = 'button';
    expandBtn.setAttribute('aria-label', 'Open in fullscreen');
    expandBtn.title = 'Open in fullscreen';
    expandBtn.dataset.mermaidSource = this.source;
    expandBtn.dataset.mermaidBlockIndex = String(this.blockIndex);
    expandBtn.innerHTML = `<svg fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M3.75 3.75v4.5m0-4.5h4.5m-4.5 0L9 9M3.75 20.25v-4.5m0 4.5h4.5m-4.5 0L9 15M20.25 3.75h-4.5m4.5 0v4.5m0-4.5L15 9m5.25 11.25h-4.5m4.5 0v-4.5m0 4.5L15 15"/></svg>`;
    // The wrapper's own mousedown moves the cursor into the fence; the
    // button must not trigger that, only its own click (open fullscreen).
    expandBtn.addEventListener('mousedown', (e) => e.stopPropagation());
    expandBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.onExpand?.(this.source, this.blockIndex);
    });
    d.appendChild(expandBtn);
    return d;
  }
  eq(other: MermaidWidget) {
    return (
      other.svg === this.svg && other.blockIndex === this.blockIndex && other.source === this.source
    );
  }
  ignoreEvent() {
    return true;
  }
}

/**
 * Block widgets: a table, a Mermaid diagram, or a lone image is drawn as its
 * rendered form until the selection enters its source range and shouldReveal
 * says so (focused, or an active search).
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
  tree.iterate({
    enter: (n) => {
      if (n.name === 'Table') {
        if (shouldRevealTable(state, n.from, n.to)) return false;
        // A table inside a blockquote carries the quote's marks on its rows,
        // and one opening a list item starts after the bullet; either would
        // render garbled or lose its marker as a widget, so both stay source.
        if (n.node.getChildren('QuoteMark').length > 0) return false;
        if (n.from !== state.doc.lineAt(n.from).from) return false;
        const [a, b] = lineSpan(n.from, n.to);
        const src = state.sliceDoc(n.from, n.to);
        decos.push(
          Decoration.replace({
            widget: new HtmlBlockWidget(src, ctx.filePath, 'table', ctx.keepLineBreaks),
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
            widget: new MermaidWidget(svg, src, blockIndex, ctx.onOpenMermaidFullscreen),
            block: true,
          }).range(a, b),
        );
        return false;
      }
      if (n.name === 'Paragraph') {
        const img = n.node.firstChild;
        if (
          img &&
          img.name === 'Image' &&
          img.from === n.from &&
          img.to === n.to &&
          !shouldReveal(state, n.from, n.to)
        ) {
          const [a, b] = lineSpan(n.from, n.to);
          const src = state.sliceDoc(n.from, n.to);
          decos.push(
            Decoration.replace({
              widget: new HtmlBlockWidget(src, ctx.filePath, 'image', ctx.keepLineBreaks),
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
      tr.startState.facet(richContext) !== tr.state.facet(richContext) ||
      tr.startState.facet(searchConfig) !== tr.state.facet(searchConfig) ||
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
  return [focusField, tableSourceField, blockWidgetsField];
}
