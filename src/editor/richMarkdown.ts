import {
  type EditorState,
  type Extension,
  type Range,
  type Text,
} from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from '@codemirror/view';
import { syntaxTree } from '@codemirror/language';
import type { SyntaxNode } from '@lezer/common';
import { setFocus, focusField } from './focus';
import { blockWidgetsField, richContext } from './blockWidgets';

export { setFocus, focusField };

/**
 * Obsidian-style live preview for the whole document. Everything below is a
 * decoration over the raw markdown buffer: the source bytes are never touched,
 * only how they are drawn. A construct reads as rendered prose until the
 * cursor lands on its line, at which point the source shows so it can be
 * edited. Block-level constructs (tables, Mermaid diagrams, lone images) are
 * decorated by their own state field in blockWidgets.ts; this file only
 * handles inline syntax, frontmatter, and focus tracking.
 */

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

class IndentWidget extends WidgetType {
  readonly depth: number;
  constructor(depth: number) {
    super();
    this.depth = depth;
  }
  toDOM() {
    const s = document.createElement('span');
    s.className = 'cm-md-indent';
    s.style.width = `${this.depth * 1.625}em`;
    return s;
  }
  eq(other: IndentWidget) {
    return other.depth === this.depth;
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
 * Frontmatter is not a lang-markdown node. A document that opens with `---`
 * and closes it on a later line gets those lines drawn as a source block.
 * Takes the `Text` doc directly (never `doc.toString()`, which would copy
 * the whole buffer on every decoration rebuild) and reads it line by line,
 * giving up after 200 lines so a document with no closing fence doesn't scan
 * to the end. Returns 1-based line numbers, inclusive, or null.
 */
export function frontmatterLines(doc: Text): { from: number; to: number } | null {
  if (doc.line(1).text !== '---') return null;
  const limit = Math.min(doc.lines, 200);
  for (let n = 2; n <= limit; n++) {
    if (doc.line(n).text === '---') return { from: 1, to: n };
  }
  return null;
}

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

  const fm = frontmatterLines(state.doc);
  const fmRange = fm ? { from: state.doc.line(fm.from).from, to: state.doc.line(fm.to).to } : null;
  if (fm) for (let n = fm.from; n <= fm.to; n++) addLineClass(state.doc.line(n).from, 'cm-md-frontmatter');

  for (const { from, to } of view.visibleRanges) {
    tree.iterate({
      from,
      to,
      enter: (n) => {
        const node = n.node;
        const name = n.name;

        if (fmRange && n.from >= fmRange.from && n.from < fmRange.to) return false;
        if (inReplaced(n.from)) return false;

        if (name === 'Table') {
          addLineClassRange(n.from, n.to, 'cm-md-source');
          return true;
        }
        if (name === 'FencedCode') {
          addLineClassRange(n.from, n.to, 'cm-md-code');
          addLineClass(n.from, 'cm-md-fence');
          addLineClass(n.from, 'cm-md-fence-open');
          addLineClass(n.to, 'cm-md-fence');
          addLineClass(n.to, 'cm-md-fence-close');
          // The rendered view never shows the fences. They collapse to the
          // code slab's padding until the cursor is inside the block.
          const inside = state.selection.ranges.some((r) => r.from <= n.to && r.to >= n.from);
          if (!(state.field(focusField) && inside)) {
            addLineClass(n.from, 'cm-md-fence-hidden');
            addLineClass(n.to, 'cm-md-fence-hidden');
          }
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
            // Nesting depth is structural (ListItem ancestors), not the
            // number of spaces, which is what the rendered view indents by.
            let depth = 0;
            for (let p = node.parent; p; p = p.parent) if (p.name === 'ListItem') depth++;
            addLineClass(n.from, `cm-md-indent-${Math.min(depth, 6)}`);
            const lineStart = state.doc.lineAt(mark.from).from;
            if (depth > 0 && mark.from > lineStart && !onActiveLine(n.from)) {
              // The leading spaces become one spacer the width of the rendered
              // view's nested-list padding, whatever the source indentation.
              decos.push(
                Decoration.replace({ widget: new IndentWidget(depth) }).range(lineStart, mark.from),
              );
            }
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
          } else if (/\d/.test(text)) {
            // The number stays editable text but sits in the same gutter the
            // rendered view's counter uses.
            const end = state.sliceDoc(n.to, n.to + 1) === ' ' ? n.to + 1 : n.to;
            decos.push(Decoration.mark({ class: 'cm-md-num' }).range(n.from, end));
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
  return [focusField, richPlugin];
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
