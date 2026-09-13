import {
  type EditorState,
  Facet,
  type Extension,
  type Range,
  StateEffect,
  StateField,
} from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from '@codemirror/view';
import { syntaxTree, ensureSyntaxTree } from '@codemirror/language';
import type { SyntaxNode } from '@lezer/common';
import { renderMarkdown } from '../markdown/pipeline';
import type { MermaidResult } from '../hooks/useMermaidRenderer';

/**
 * Obsidian-style live preview for the whole document. Everything below is a
 * decoration over the raw markdown buffer: the source bytes are never touched,
 * only how they are drawn. A construct reads as rendered prose until the
 * cursor lands on its line (inline syntax) or inside its range (tables and
 * Mermaid diagrams), at which point the source shows so it can be edited.
 */

/** Rendering context the block widgets need: local-image rewriting and SVGs. */
export interface RichContext {
  filePath?: string;
  mermaidSvgMap?: Map<string, MermaidResult>;
}

export const richContext = Facet.define<RichContext, RichContext>({
  combine: (values) => values[0] ?? {},
});

// Inline syntax hidden off the active line.
const HIDDEN_INLINE_MARKS = new Set([
  'HeaderMark',
  'EmphasisMark',
  'CodeMark',
  'StrikethroughMark',
  'LinkMark',
  'QuoteMark',
]);

// Nodes whose whole range disappears off the active line (the URL half of a
// link, an escape backslash).
const HIDDEN_INLINE_NODES = new Set(['URL', 'LinkTitle']);

const VERBATIM_PARENTS = new Set(['FencedCode', 'CodeBlock', 'HTMLBlock', 'CommentBlock']);

function hasAncestor(node: SyntaxNode, names: Set<string>): boolean {
  for (let p = node.parent; p; p = p.parent) if (names.has(p.name)) return true;
  return false;
}

function selectionLines(state: EditorState): Set<number> {
  const lines = new Set<number>();
  for (const r of state.selection.ranges) {
    const a = state.doc.lineAt(r.from).number;
    const b = state.doc.lineAt(r.to).number;
    for (let n = a; n <= b; n++) lines.add(n);
  }
  return lines;
}

function selectionTouches(state: EditorState, from: number, to: number): boolean {
  return state.selection.ranges.some((r) => r.from <= to && r.to >= from);
}

class BulletWidget extends WidgetType {
  toDOM() {
    const s = document.createElement('span');
    s.className = 'cm-md-bullet';
    s.textContent = '•';
    return s;
  }
  eq() {
    return true;
  }
  ignoreEvent() {
    return false;
  }
}

class CheckboxWidget extends WidgetType {
  readonly checked: boolean;
  constructor(checked: boolean) {
    super();
    this.checked = checked;
  }
  toDOM() {
    const s = document.createElement('span');
    s.className = `cm-md-checkbox${this.checked ? ' is-checked' : ''}`;
    s.setAttribute('aria-hidden', 'true');
    return s;
  }
  eq(other: CheckboxWidget) {
    return other.checked === this.checked;
  }
}

class HrWidget extends WidgetType {
  toDOM() {
    const d = document.createElement('div');
    d.className = 'cm-md-hr';
    return d;
  }
  eq() {
    return true;
  }
}

/**
 * A block rendered through the app's own markdown pipeline (tables, images),
 * so it looks exactly like the rendered view. Clicking it moves the cursor into
 * the block, which reveals the source.
 */
class HtmlBlockWidget extends WidgetType {
  readonly source: string;
  readonly from: number;
  readonly filePath: string | undefined;
  readonly kind: string;
  constructor(source: string, from: number, filePath: string | undefined, kind: string) {
    super();
    this.source = source;
    this.from = from;
    this.filePath = filePath;
    this.kind = kind;
  }
  toDOM(view: EditorView) {
    const d = document.createElement('div');
    d.className = `cm-md-block cm-md-block-${this.kind} prose max-w-none`;
    d.innerHTML = renderMarkdown(this.source, this.filePath, { allowFrontmatter: false });
    d.addEventListener('mousedown', (e) => {
      e.preventDefault();
      view.dispatch({ selection: { anchor: this.from } });
      view.focus();
    });
    return d;
  }
  eq(other: HtmlBlockWidget) {
    return other.source === this.source && other.filePath === this.filePath;
  }
  ignoreEvent() {
    return true;
  }
}

class MermaidWidget extends WidgetType {
  readonly svg: string;
  readonly from: number;
  constructor(svg: string, from: number) {
    super();
    this.svg = svg;
    this.from = from;
  }
  toDOM(view: EditorView) {
    const d = document.createElement('div');
    d.className = 'cm-md-block cm-md-block-mermaid';
    d.innerHTML = this.svg;
    d.addEventListener('mousedown', (e) => {
      e.preventDefault();
      view.dispatch({ selection: { anchor: this.from } });
      view.focus();
    });
    return d;
  }
  eq(other: MermaidWidget) {
    return other.svg === this.svg;
  }
  ignoreEvent() {
    return true;
  }
}


// CodeMirror only accepts block decorations from state fields, and a field
// cannot see DOM focus, so focus is mirrored into state by the host.
export const setFocus = StateEffect.define<boolean>();
export const focusField = StateField.define<boolean>({
  create: () => false,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setFocus)) return e.value;
    return value;
  },
});

function touchesFocused(state: EditorState, from: number, to: number): boolean {
  return state.field(focusField) && selectionTouches(state, from, to);
}

/**
 * Block widgets: a table, a Mermaid diagram, or a lone image is drawn as its
 * rendered form until the (focused) selection enters its source range.
 */
function buildBlockWidgets(state: EditorState): DecorationSet {
  const ctx = state.facet(richContext);
  const tree = ensureSyntaxTree(state, state.doc.length, 200) ?? syntaxTree(state);
  const decos: Range<Decoration>[] = [];
  const lineSpan = (from: number, to: number) =>
    [state.doc.lineAt(from).from, state.doc.lineAt(to).to] as const;
  tree.iterate({
    enter: (n) => {
      if (n.name === 'Table') {
        if (touchesFocused(state, n.from, n.to)) return false;
        const [a, b] = lineSpan(n.from, n.to);
        const src = state.sliceDoc(n.from, n.to);
        decos.push(
          Decoration.replace({
            widget: new HtmlBlockWidget(src, n.from, ctx.filePath, 'table'),
            block: true,
          }).range(a, b),
        );
        return false;
      }
      if (n.name === 'FencedCode') {
        const info = n.node.getChild('CodeInfo');
        const lang = info ? state.sliceDoc(info.from, info.to).trim() : '';
        if (lang !== 'mermaid' || touchesFocused(state, n.from, n.to)) return false;
        const text = n.node.getChild('CodeText');
        const src = text ? state.sliceDoc(text.from, text.to).trim() : '';
        const svg = ctx.mermaidSvgMap?.get(src)?.svg;
        if (!svg) return false;
        const [a, b] = lineSpan(n.from, n.to);
        decos.push(
          Decoration.replace({ widget: new MermaidWidget(svg, n.from), block: true }).range(a, b),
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
          !touchesFocused(state, n.from, n.to)
        ) {
          const src = state.sliceDoc(n.from, n.to);
          decos.push(
            Decoration.replace({
              widget: new HtmlBlockWidget(src, n.from, ctx.filePath, 'image'),
              block: true,
            }).range(n.from, n.to),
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
      syntaxTree(tr.startState) !== syntaxTree(tr.state)
    ) {
      return buildBlockWidgets(tr.state);
    }
    return value;
  },
  provide: (f) => EditorView.decorations.from(f),
});

function lineClass(cls: string) {
  return Decoration.line({ class: cls });
}

export function buildRichDecorations(view: EditorView): DecorationSet {
  const { state } = view;
  const tree = syntaxTree(state);
  // Syntax is revealed at the cursor only while the editor is focused; an
  // unfocused document reads as pure prose.
  const active = state.field(focusField) ? selectionLines(state) : new Set<number>();
  const decos: Range<Decoration>[] = [];
  // Ranges swallowed by a block widget; nothing inside them gets decorated.
  const replaced: Array<{ from: number; to: number }> = [];
  state.field(blockWidgetsField).between(0, state.doc.length, (from, to) => {
    replaced.push({ from, to });
  });
  const inReplaced = (pos: number) => replaced.some((r) => pos >= r.from && pos < r.to);
  const onActiveLine = (pos: number) => active.has(state.doc.lineAt(pos).number);

  const lineDecos = new Map<number, string[]>();
  const addLineClass = (pos: number, cls: string) => {
    const line = state.doc.lineAt(pos);
    const arr = lineDecos.get(line.from) ?? [];
    if (!arr.includes(cls)) arr.push(cls);
    lineDecos.set(line.from, arr);
  };
  const addLineClassRange = (from: number, to: number, cls: string) => {
    let pos = from;
    while (pos <= to) {
      const line = state.doc.lineAt(pos);
      addLineClass(line.from, cls);
      if (line.to >= to || line.to >= state.doc.length) break;
      pos = line.to + 1;
    }
  };

  for (const { from, to } of view.visibleRanges) {
    tree.iterate({
      from,
      to,
      enter: (n) => {
        const node = n.node;
        const name = n.name;

        if (inReplaced(n.from)) return false;

        if (name === 'Table') {
          addLineClassRange(n.from, n.to, 'cm-md-source');
          return true;
        }
        if (name === 'FencedCode') {
          addLineClassRange(n.from, n.to, 'cm-md-code');
          addLineClass(n.from, 'cm-md-fence');
          addLineClass(n.to, 'cm-md-fence');
          return true;
        }

        // ---- Line-level classes ----
        const h = /^ATXHeading(\d)$/.exec(name) ?? /^SetextHeading(\d)$/.exec(name);
        if (h) addLineClass(n.from, `cm-md-h${h[1]}`);
        if (name === 'Blockquote') addLineClassRange(n.from, n.to, 'cm-md-quote');
        if (name === 'ListItem') {
          addLineClass(n.from, 'cm-md-li');
          const mark = node.getChild('ListMark');
          if (mark) {
            const spaces = mark.from - state.doc.lineAt(mark.from).from;
            addLineClass(n.from, `cm-md-indent-${Math.min(Math.floor(spaces / 2), 6)}`);
          }
        }
        if (name === 'HorizontalRule') {
          if (!onActiveLine(n.from)) {
            decos.push(Decoration.replace({ widget: new HrWidget() }).range(n.from, n.to));
          }
          return false;
        }
        // ---- Inline marks ----
        if (hasAncestor(node, VERBATIM_PARENTS)) return true;
        const hidden = !onActiveLine(n.from);

        if (name === 'StrongEmphasis') decos.push(Decoration.mark({ class: 'cm-md-strong' }).range(n.from, n.to));
        else if (name === 'Emphasis') decos.push(Decoration.mark({ class: 'cm-md-em' }).range(n.from, n.to));
        else if (name === 'Strikethrough') decos.push(Decoration.mark({ class: 'cm-md-strike' }).range(n.from, n.to));
        else if (name === 'InlineCode') decos.push(Decoration.mark({ class: 'cm-md-inline-code' }).range(n.from, n.to));
        else if (name === 'Link' || name === 'Autolink') decos.push(Decoration.mark({ class: 'cm-md-link' }).range(n.from, n.to));
        else if (name === 'ListMark') {
          const text = state.sliceDoc(n.from, n.to);
          if (!/\d/.test(text) && hidden && !inReplaced(n.from)) {
            // Bullet plus the following space become one glyph.
            const end = state.sliceDoc(n.to, n.to + 1) === ' ' ? n.to + 1 : n.to;
            decos.push(Decoration.replace({ widget: new BulletWidget() }).range(n.from, end));
          }
        } else if (name === 'TaskMarker') {
          if (hidden) {
            const checked = /x/i.test(state.sliceDoc(n.from, n.to));
            decos.push(Decoration.replace({ widget: new CheckboxWidget(checked) }).range(n.from, n.to));
          }
        } else if (name === 'Image' && hidden) {
          // Inline image mid-paragraph: keep source for the spike (alt only).
        } else if (hidden && HIDDEN_INLINE_MARKS.has(name)) {
          if (n.from === n.to) return;
          let end = n.to;
          // Swallow the single space after `#`, `>` so headings/quotes align.
          if ((name === 'HeaderMark' || name === 'QuoteMark') && state.sliceDoc(end, end + 1) === ' ')
            end += 1;
          decos.push(Decoration.replace({}).range(n.from, end));
        } else if (hidden && HIDDEN_INLINE_NODES.has(name)) {
          if (n.from < n.to) decos.push(Decoration.replace({}).range(n.from, n.to));
        } else if (hidden && name === 'Escape') {
          decos.push(Decoration.replace({}).range(n.from, n.from + 1));
        }
        return true;
      },
    });
  }

  for (const [pos, classes] of lineDecos) {
    if (inReplaced(pos)) continue;
    decos.push(lineClass(classes.join(' ')).range(pos));
  }

  return Decoration.set(decos, true);
}

export function richMarkdown(): Extension {
  return [focusField, blockWidgetsField, richPlugin];
}

const richPlugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = buildRichDecorations(view);
      }
      update(u: ViewUpdate) {
        if (
          u.docChanged ||
          u.selectionSet ||
          u.transactions.some((t) => t.effects.some((e) => e.is(setFocus))) ||
          u.viewportChanged ||
          u.startState.facet(richContext) !== u.state.facet(richContext) ||
          syntaxTree(u.startState) !== syntaxTree(u.state)
        ) {
          this.decorations = buildRichDecorations(u.view);
        }
      }
    },
    { decorations: (v) => v.decorations },
);
