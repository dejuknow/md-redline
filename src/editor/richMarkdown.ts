import {
  type ChangeSet,
  type EditorState,
  type Extension,
  type Line,
  Prec,
  type Range,
  StateEffect,
  StateField,
  type Text,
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
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import type { SyntaxNode, Tree } from '@lezer/common';
import { setFocus, focusField } from './focus';
import { blockWidgetsField, richContext } from './blockWidgets';
import { deleteSoftBreak, joinedLines } from './softBreaks';
import { createCommentMarkerRegex } from '../lib/comment-parser';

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

// A revealed table shows its source verbatim too: hiding a cell's inline
// marks would throw its columns out of line.
const VERBATIM_PARENTS = new Set(['FencedCode', 'CodeBlock', 'HTMLBlock', 'CommentBlock', 'Table']);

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

/**
 * The list marker's gutter off the active line: the disc is drawn by CSS
 * (::before) so it can be sized and placed like the rendered view's list
 * marker. On the active line the source character is real text in the same
 * gutter (see the ListMark branch below), so the text never moves when the
 * caret arrives and the marker itself can be edited.
 */
class BulletWidget extends WidgetType {
  toDOM() {
    const s = document.createElement('span');
    s.className = 'cm-md-bullet';
    s.setAttribute('aria-hidden', 'true');
    return s;
  }
  eq() {
    return true;
  }
  ignoreEvent() {
    return false;
  }
}

/**
 * A block marker revealed on the active line: the hashes of a heading, a
 * quote's chevron, a list's dash or number. `from`..`to` is the marker's own
 * text, editable in place; `end` is where the line's content starts, past
 * the space that follows the marker (hidden, and atomic, so the caret goes
 * from the content straight to the marker).
 */
export interface BlockMark {
  from: number;
  to: number;
  end: number;
  kind: 'heading' | 'quote' | 'bullet' | 'ordered';
}

class CheckboxWidget extends WidgetType {
  readonly checked: boolean;
  constructor(checked: boolean) {
    super();
    this.checked = checked;
  }
  toDOM(view: EditorView) {
    // The same disabled native checkbox the rendered view draws, so the two
    // modes share the platform's exact box, tick and colours. It stays on the
    // active line too (revealing `[ ]` would shift the text); the wrapper
    // toggles the marker on click since a disabled input takes no events.
    const wrap = document.createElement('span');
    wrap.className = 'cm-md-checkbox-wrap';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.disabled = true;
    input.checked = this.checked;
    input.className = 'cm-md-checkbox';
    input.setAttribute('aria-hidden', 'true');
    input.tabIndex = -1;
    wrap.appendChild(input);
    wrap.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const from = view.posAtDOM(wrap);
      const marker = view.state.sliceDoc(from, from + 3);
      if (!/^\[[ xX]\]$/.test(marker)) return;
      view.dispatch({ changes: { from, to: from + 3, insert: this.checked ? '[ ]' : '[x]' } });
    });
    return wrap;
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
    // Each rendered level is the nested list's 1.625em padding plus the
    // item's own 0.375em, in the list's ems even when the item's text is a
    // heading.
    s.style.width = `calc(${this.depth * 2} * var(--mdr-prose))`;
    return s;
  }
  eq(other: IndentWidget) {
    return other.depth === this.depth;
  }
}

/**
 * The rendered loose item in miniature, invisible and zero-width at the start
 * of a loose list item's first line: an item with its marker, at the item's
 * line height, around one paragraph line. The reading view's marker keeps the
 * item's 1.75 line height beside text set at the paragraph's 1.625, which
 * moves the text: Chromium pushes the paragraph down by the difference in
 * half-leading, WebKit sets the marker in the paragraph's first line box and
 * grows it at the top and the bottom. Each engine lays this copy out the way
 * it lays out its own reading view, so the line grows by the same amounts,
 * rounded by the same font metrics. For an item that opens with a fence
 * (`code`), the copy's text is a code line, where the rendered marker sits.
 */
class LooseItemStrut extends WidgetType {
  readonly code: boolean;
  constructor(code = false) {
    super();
    this.code = code;
  }
  toDOM() {
    const strut = document.createElement('span');
    strut.className = this.code ? 'cm-md-loose-strut cm-md-loose-strut-code' : 'cm-md-loose-strut';
    strut.setAttribute('aria-hidden', 'true');
    const item = strut.appendChild(document.createElement('span'));
    item.className = 'cm-md-loose-strut-item';
    const text = item.appendChild(document.createElement('span'));
    text.className = 'cm-md-loose-strut-text';
    text.textContent = '\u200b';
    return strut;
  }
  eq(other: LooseItemStrut) {
    return other.code === this.code;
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
  // The same delimiters as createFrontmatterRegex: `---` or `+++`, closed
  // by the one that opened it, trailing blanks allowed.
  const open = /^(---|\+\+\+)[ \t]*$/.exec(doc.line(1).text);
  if (!open) return null;
  const close = new RegExp(`^\\${open[1][0]}{3}[ \t]*$`);
  const limit = Math.min(doc.lines, 200);
  for (let n = 2; n <= limit; n++) {
    if (close.test(doc.line(n).text)) return { from: 1, to: n };
  }
  return null;
}

/** A line ending in a hard line break (two spaces, or a backslash). */
export const HARD_BREAK = / {2,}$|\\$/;

/** Marks the line the caret lands on as one a key just opened to type into
 *  (Enter, Shift+Enter); `afterBreak` when Shift+Enter made it. */
export const markOpenLine = StateEffect.define<{ afterBreak: boolean }>();

/** What a key that opened a line recorded: the change that puts back exactly
 *  what it replaced (comment markers included), the document it left, and
 *  where the caret was before it. */
export interface OpenLineRecord {
  afterBreak: boolean;
  undo: ChangeSet;
  after: Text;
  before: number;
}

/** Carries a record through undo and redo (blockGaps.ts, `openLineHistory`):
 *  a redo that leaves exactly the document the key left records it again. */
export const openLineRecord = StateEffect.define<OpenLineRecord>();

/**
 * The line a key opened to type into, by its start, for as long as the caret
 * stays on it. Recorded rather than read off the blank lines around the
 * caret, so a blank line that was already in the file (in a code block, a
 * loose list, under a line ending in a backslash) is never taken for one and
 * tidied away. Not for a key that replaced a selection: undoing it would put
 * back what the reader deleted.
 */
export const openLineField = StateField.define<(OpenLineRecord & { from: number }) | null>({
  create: () => null,
  update(value, tr) {
    const head = tr.state.selection.main.head;
    for (const e of tr.effects) {
      if (e.is(markOpenLine)) {
        const sel = tr.startState.selection;
        if (sel.ranges.length > 1 || !sel.main.empty) return null;
        return {
          from: tr.state.doc.lineAt(head).from,
          afterBreak: e.value.afterBreak,
          undo: tr.changes.invert(tr.startState.doc),
          after: tr.state.doc,
          before: sel.main.head,
        };
      }
      if (e.is(openLineRecord))
        return tr.state.doc.eq(e.value.after)
          ? { ...e.value, from: tr.state.doc.lineAt(head).from }
          : null;
    }
    if (!value) return null;
    const from = tr.changes.mapPos(value.from, -1);
    if (tr.state.selection.ranges.length > 1 || tr.state.doc.lineAt(head).from !== from)
      return null;
    return from === value.from ? value : { ...value, from };
  },
});

/**
 * The empty line the caret was just put on to type into (openLineField),
 * while it is still empty and the caret on it. It is drawn as the line it
 * becomes once typed in, so the first keystroke moves nothing below it, and
 * it is tidied away if left empty (blockGaps.ts).
 */
export function openLine(state: EditorState): { line: Line; afterBreak: boolean } | null {
  const mark = state.field(openLineField, false);
  if (!mark) return null;
  const sel = state.selection;
  if (sel.ranges.length > 1 || !sel.main.empty) return null;
  const { doc } = state;
  const line = doc.lineAt(sel.main.head);
  if (line.from !== mark.from || line.text.trim()) return null;
  if (mark.afterBreak) {
    const prev = line.number > 1 ? doc.line(line.number - 1) : null;
    if (!prev || !prev.text.trim() || !/ {2,}$/.test(prev.text)) return null;
  }
  return { line, afterBreak: mark.afterBreak };
}

/**
 * The change that takes the open line away again: the exact inverse of the
 * key that opened it, so whatever was there before (a hard break, the file's
 * own ending, a quote's prefix, a comment's stored anchor) comes back byte
 * for byte. Only while the caret is on that line, the line is still empty
 * (bar a quote's marks or an item's indent) and the document is still what
 * that key left (typing on the line and deleting it again counts); otherwise
 * null, and the line simply stays. The empty check matters when the key also
 * carried text onto the line (Enter in the middle of a paragraph), or when a
 * redo replays it together with the typing history grouped with it.
 * `before` is where the caret was before the key, valid once undone.
 */
export function openLineUndo(state: EditorState): { changes: ChangeSet; before: number } | null {
  const mark = state.field(openLineField, false);
  if (!mark || mark.undo.empty) return null;
  const sel = state.selection;
  if (sel.ranges.length > 1 || !sel.main.empty) return null;
  const line = state.doc.lineAt(sel.main.head);
  if (line.from !== mark.from || !/^[ \t>]*$/.test(line.text)) return null;
  if (state.doc !== mark.after && !state.doc.eq(mark.after)) return null;
  return { changes: mark.undo, before: mark.before };
}

function lineClass(cls: string) {
  return Decoration.line({ class: cls });
}

export interface RichDecorations {
  decorations: DecorationSet;
  /** The marker widgets (bullets, indents, margin marks): the caret steps
   *  over them and Backspace removes each whole, like the rendered marker
   *  they stand for. */
  atomic: DecorationSet;
  /** The revealed block markers on the active lines, for the marker keys. */
  blockMarks: BlockMark[];
}

export function buildRichDecorations(view: EditorView): RichDecorations {
  const { state } = view;
  // Syntax is revealed at the cursor only while the editor is focused; an
  // unfocused document reads as pure prose.
  const active = state.field(focusField) ? selectionLines(state) : new Set<number>();
  const decos: Range<Decoration>[] = [];
  const atomic: Range<Decoration>[] = [];
  const blockMarks: BlockMark[] = [];
  const addBlockMark = (mark: BlockMark) => blockMarks.push(mark);
  // The single space after a block marker is the gutter's job: hidden, and
  // atomic so the caret steps from the content straight onto the marker.
  const hideMarkerSpace = (at: number): number => {
    if (state.sliceDoc(at, at + 1) !== ' ') return at;
    const deco = Decoration.replace({}).range(at, at + 1);
    decos.push(deco);
    atomic.push(deco);
    return at + 1;
  };
  // Ranges swallowed by a block widget; nothing inside them gets decorated.
  // The widget's kind still matters to the lines around it (see kindOf).
  const replaced: Array<{ from: number; to: number; kind: string }> = [];
  state.field(blockWidgetsField).between(0, state.doc.length, (from, to, value) => {
    const widget = value.spec.widget as { kind?: string } | undefined;
    replaced.push({ from, to, kind: widget?.kind ?? 'block' });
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
  if (fm)
    for (let n = fm.from; n <= fm.to; n++)
      addLineClass(state.doc.line(n).from, 'cm-md-frontmatter');

  // The whole document, not the viewport. CodeMirror drops a line's measured
  // height when the decorations on it change, and a window that follows
  // the viewport changes them on every scroll: a line leaving the window
  // loses its hidden syntax, goes back to an estimate, and the page above
  // the reader quietly changes length (a shift on the mode switch, the rail
  // marks drifting). Decorating everything keeps every height stable; the
  // plugin below skips rebuilds that would produce the same set.
  const merged = [{ from: 0, to: state.doc.length }];

  // The parse only advances in idle time, so right after mount the tree can
  // stop partway through the document; a line past that point would draw as
  // plain text (and be measured at a plain line's height). Ask the parser
  // to cover the document; the work is incremental, and when it runs out of
  // time the plugin rebuilds as the tree grows.
  const tree = ensureSyntaxTree(state, state.doc.length, 100) ?? syntaxTree(state);
  // Read from that same tree, so the lists' spacing and this walk agree.
  const lists = listSpacing(state, tree);

  for (const { from, to } of merged) {
    tree.iterate({
      from,
      to,
      enter: (n) => {
        const node = n.node;
        const name = n.name;

        // Skip what lies inside the frontmatter, but still walk a node that
        // only starts there (the Document itself), or nothing after the
        // frontmatter would be decorated.
        if (fmRange && n.from >= fmRange.from && n.to <= fmRange.to) return false;
        if (inReplaced(n.from)) return false;

        if (name === 'Table') {
          addLineClassRange(n.from, n.to, 'cm-md-source');
          return true;
        }
        if (name === 'FencedCode') {
          addLineClassRange(n.from, n.to, 'cm-md-code');
          const info = node.getChild('CodeInfo');
          if (info && state.sliceDoc(info.from, info.to).trim() === 'mermaid') {
            addLineClassRange(n.from, n.to, 'cm-md-mermaid');
          }
          // The rendered pre sets its strut at 0.875em but the code inside
          // at text-sm (0.875rem, 1.25rem line height). The line carries the
          // strut; this mark gives the text the code element's own metrics.
          const codeText = node.getChild('CodeText');
          if (codeText) {
            for (let pos = codeText.from; pos <= codeText.to; ) {
              const line = state.doc.lineAt(pos);
              const from = Math.max(line.from, codeText.from);
              const to = Math.min(line.to, codeText.to);
              if (to > from)
                decos.push(Decoration.mark({ class: 'cm-md-code-text' }).range(from, to));
              if (line.to >= codeText.to) break;
              pos = line.to + 1;
            }
          }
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
        // A setext heading's underline is part of the heading: spacing steps
        // over it, and it takes no room unless the caret is on it.
        if (h && name.startsWith('Setext')) {
          const under = state.doc.lineAt(n.to);
          if (under.from > n.from) {
            addLineClass(under.from, 'cm-md-setext-under');
            if (!onActiveLine(under.from)) addLineClass(under.from, 'cm-md-marker-line');
          }
        }
        if (name === 'Blockquote') {
          addLineClassRange(n.from, n.to, 'cm-md-quote');
          // The rendered quote opens and closes with curly quotes, on its
          // paragraphs: the typography plugin's `blockquote p:first-of-type`
          // and `p:last-of-type`, which also reach the paragraphs of a loose
          // list's items in it (each item's own first and last) but nothing
          // in a tight list, whose items hold no paragraph. Marking the
          // first and last lines' text (not the lines) puts the CSS glyph in
          // the same text run, so it kerns like the rendered one.
          const textFrom = (line: Line) => {
            const m = /^\s*>\s?/.exec(line.text);
            return line.from + (m ? m[0].length : 0);
          };
          const markEnds = (parent: SyntaxNode) => {
            const loose =
              parent.name !== 'ListItem' ||
              !!lists.items.get(state.doc.lineAt(parent.from).number)?.loose;
            const paras: SyntaxNode[] = [];
            for (let c = parent.firstChild; c; c = c.nextSibling) {
              if (c.name === 'Paragraph' || (c.name === 'Task' && parent.name === 'ListItem'))
                paras.push(c);
              else if (c.name === 'BulletList' || c.name === 'OrderedList' || c.name === 'ListItem')
                markEnds(c);
            }
            if (!loose || !paras.length) return;
            const open = paras[0];
            const openTo = state.doc.lineAt(open.from).to;
            if (open.from < openTo)
              decos.push(Decoration.mark({ class: 'cm-md-quote-open' }).range(open.from, openTo));
            const close = paras[paras.length - 1];
            const b = Math.max(textFrom(state.doc.lineAt(close.to)), close.from);
            if (b < close.to)
              decos.push(Decoration.mark({ class: 'cm-md-quote-close' }).range(b, close.to));
          };
          markEnds(node);
        }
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
            if (depth > 0 && mark.from > lineStart) {
              // The leading spaces become one spacer the width of the rendered
              // view's nested-list padding, whatever the source indentation.
              // On the active line too: revealing the spaces would shift the
              // item. The spacer is atomic, so Backspace removes the whole
              // indent in one step.
              const deco = Decoration.replace({ widget: new IndentWidget(depth) }).range(
                lineStart,
                mark.from,
              );
              decos.push(deco);
              atomic.push(deco);
            }
            // The item's own text on lines after its first (a line broken
            // with Shift+Enter; a soft-wrapped line is joined) lines up under
            // the text, as in the rendered view, whatever its source indent.
            const firstLine = state.doc.lineAt(n.from).number;
            for (let c = node.firstChild; c; c = c.nextSibling) {
              // A task item's text is a Task node, not a Paragraph.
              if (c.name !== 'Paragraph' && c.name !== 'Task') continue;
              for (
                let ln = Math.max(firstLine + 1, state.doc.lineAt(c.from).number);
                ln <= state.doc.lineAt(c.to).number;
                ln++
              ) {
                const cont = state.doc.line(ln);
                addLineClass(cont.from, 'cm-md-li-cont');
                addLineClass(cont.from, `cm-md-indent-${Math.min(depth, 6)}`);
                // In a quote, past its parsed `>` marks (not a `>` in the
                // text) and the space the last one hides.
                let quote = 0;
                if (cont.text.includes('>')) {
                  tree.iterate({
                    from: cont.from,
                    to: cont.to,
                    enter: (q) => {
                      if (q.name === 'QuoteMark' && q.from >= cont.from && q.to <= cont.to)
                        quote = Math.max(quote, q.to - cont.from);
                    },
                  });
                  if (quote && cont.text[quote] === ' ') quote += 1;
                }
                const lead = /^[ \t]*/.exec(cont.text.slice(quote))![0].length;
                if (lead > 0) {
                  const from = cont.from + quote;
                  const deco = Decoration.replace({}).range(from, from + lead);
                  decos.push(deco);
                  atomic.push(deco);
                }
              }
            }
          }
        }
        if (name === 'HorizontalRule') {
          // A rule is a rule for spacing whether or not its source shows.
          addLineClass(n.from, 'cm-md-hr-line');
          if (!onActiveLine(n.from)) {
            decos.push(Decoration.replace({ widget: new HrWidget() }).range(n.from, n.to));
            addLineClass(n.from, 'cm-md-hr-drawn');
          }
          return false;
        }
        // ---- Inline marks ----
        if (hasAncestor(node, VERBATIM_PARENTS)) return true;
        const hidden = !onActiveLine(n.from);

        if (name === 'StrongEmphasis')
          decos.push(Decoration.mark({ class: 'cm-md-strong' }).range(n.from, n.to));
        else if (name === 'Emphasis')
          decos.push(Decoration.mark({ class: 'cm-md-em' }).range(n.from, n.to));
        else if (name === 'Strikethrough')
          decos.push(Decoration.mark({ class: 'cm-md-strike' }).range(n.from, n.to));
        else if (name === 'InlineCode')
          decos.push(Decoration.mark({ class: 'cm-md-inline-code' }).range(n.from, n.to));
        else if (name === 'Link' || name === 'Autolink')
          decos.push(Decoration.mark({ class: 'cm-md-link' }).range(n.from, n.to));
        else if (name === 'ListMark') {
          const text = state.sliceDoc(n.from, n.to);
          if (!/\d/.test(text) && !inReplaced(n.from)) {
            if (hidden) {
              // Bullet plus the following space become one glyph.
              const end = state.sliceDoc(n.to, n.to + 1) === ' ' ? n.to + 1 : n.to;
              const deco = Decoration.replace({ widget: new BulletWidget() }).range(n.from, end);
              decos.push(deco);
              atomic.push(deco);
            } else {
              // On the active line the dash is real text in the same gutter.
              decos.push(
                Decoration.mark({ class: 'cm-md-bullet cm-md-bullet-source' }).range(n.from, n.to),
              );
              addBlockMark({ from: n.from, to: n.to, end: hideMarkerSpace(n.to), kind: 'bullet' });
            }
          } else if (/\d/.test(text)) {
            // The number stays editable text but sits in the same gutter the
            // rendered view's counter uses.
            decos.push(Decoration.mark({ class: 'cm-md-num' }).range(n.from, n.to));
            const end = hideMarkerSpace(n.to);
            if (!hidden) addBlockMark({ from: n.from, to: n.to, end, kind: 'ordered' });
          }
        } else if (name === 'TaskMarker') {
          const checked = /x/i.test(state.sliceDoc(n.from, n.to));
          const deco = Decoration.replace({ widget: new CheckboxWidget(checked) }).range(
            n.from,
            n.to,
          );
          decos.push(deco);
          atomic.push(deco);
        } else if (name === 'Image' && hidden) {
          // Inline image mid-paragraph: keep source for the spike (alt only).
        } else if (
          !hidden &&
          n.from < n.to &&
          ((name === 'HeaderMark' && node.parent?.name.startsWith('ATXHeading')) ||
            name === 'QuoteMark') &&
          /^\s*$/.test(state.sliceDoc(state.doc.lineAt(n.from).from, n.from))
        ) {
          // The caret is on this line: the marker is real, editable text,
          // drawn in the margin (positioned out of the line's flow by CSS)
          // so the heading or quote keeps its place. A closing `#` run is
          // left as it is: only the marker that opens the line moves out.
          const kind = name === 'HeaderMark' ? 'heading' : 'quote';
          // The count class lets the stylesheet tighten a long hash run.
          const cls = `cm-md-mark-margin cm-md-mark-${kind} cm-md-mark-n${n.to - n.from}`;
          decos.push(Decoration.mark({ class: cls }).range(n.from, n.to));
          addBlockMark({ from: n.from, to: n.to, end: hideMarkerSpace(n.to), kind });
        } else if (hidden && HIDDEN_INLINE_MARKS.has(name)) {
          if (n.from === n.to) return;
          let end = n.to;
          // Swallow the single space after `#`, `>` so headings/quotes align.
          if (
            (name === 'HeaderMark' || name === 'QuoteMark') &&
            state.sliceDoc(end, end + 1) === ' '
          )
            end += 1;
          decos.push(Decoration.replace({}).range(n.from, end));
        } else if (hidden && HIDDEN_INLINE_NODES.has(name)) {
          // Only the URL half of a `[text](url)` link hides; a bare URL on its
          // own (an autolink) is the whole line's content.
          if (n.from < n.to && (name !== 'URL' || node.parent?.name === 'Link'))
            decos.push(Decoration.replace({}).range(n.from, n.to));
        } else if (hidden && name === 'Escape') {
          decos.push(Decoration.replace({}).range(n.from, n.from + 1));
        }
        return true;
      },
    });
  }

  // The empty line the caret was just put on is drawn as the line it becomes
  // once typed in: a list item's next line under a list item, a paragraph
  // line anywhere else (see openLine).
  const open = openLine(state);
  let openText = 0;
  if (open && !inReplaced(open.line.from)) {
    const above =
      open.line.number > 1 ? (lineDecos.get(state.doc.line(open.line.number - 1).from) ?? []) : [];
    const inItem = above.includes('cm-md-li') || above.includes('cm-md-li-cont');
    if (open.afterBreak && inItem) {
      addLineClass(open.line.from, 'cm-md-li-cont');
      const indent = above.find((c) => c.startsWith('cm-md-indent-'));
      if (indent) addLineClass(open.line.from, indent);
      if (open.line.length > 0) {
        const deco = Decoration.replace({}).range(open.line.from, open.line.to);
        decos.push(deco);
        atomic.push(deco);
      }
    } else if (!lineDecos.has(open.line.from)) openText = open.line.number;
  }

  const lineStyles = new Map<number, string>();
  addContextClasses(
    state,
    lists,
    merged,
    replaced,
    lineDecos,
    openText,
    addLineClass,
    (pos, style) => {
      const from = state.doc.lineAt(pos).from;
      const had = lineStyles.get(from);
      lineStyles.set(from, had ? `${had}; ${style}` : style);
      // A line with no class of its own still needs its decoration.
      if (!lineDecos.has(from)) lineDecos.set(from, []);
    },
  );

  for (const [pos, classes] of lineDecos) {
    if (inReplaced(pos)) continue;
    if (
      classes.includes('cm-md-li') &&
      (classes.includes('cm-md-li-loose') || classes.some((c) => /^cm-md-h[1-4]$/.test(c)))
    )
      decos.push(Decoration.widget({ widget: new LooseItemStrut(), side: -1 }).range(pos));
    else if (classes.includes('cm-md-code') && lists.fenceFirst.has(state.doc.lineAt(pos).number))
      decos.push(Decoration.widget({ widget: new LooseItemStrut(true), side: -1 }).range(pos));
    const style = lineStyles.get(pos);
    decos.push(
      (style
        ? Decoration.line({ class: classes.join(' '), attributes: { style } })
        : lineClass(classes.join(' '))
      ).range(pos),
    );
  }

  return {
    decorations: Decoration.set(decos, true),
    atomic: Decoration.set(atomic, true),
    blockMarks,
  };
}

/** The prose size, as a length: the em of body text, which the editor's
 *  own drawing (quote padding, fences, rules) scales with. */
const P = 'var(--mdr-prose)';

/** A block spacing from the shared table in index.css (`--mdr-space-*`). */
const S = (name: string) => `var(--mdr-space-${name})`;

/** The nested list's own margin, and the gap into or out of one. */
const NEST_GAP = `calc(0.75 * ${P})`;

/**
 * The margin of a paragraph in a loose list's item, where it does not open or
 * close a top-level item (those take a paragraph's 1.25em): the typography
 * plugin's `> ul > li p` sets 0.75em in a top-level bullet list, nested lists
 * included, and nothing narrows it in a numbered list or a quote's list.
 */
function itemParagraph(k: { ulRoot?: boolean }): string {
  return k.ulRoot ? NEST_GAP : S('text');
}

/** An item's own margin, which every gap between items collapses with. */
const ITEM_GAP = `calc(0.5 * ${P})`;

/** The larger of a few lengths, as their margins collapse: one of the three
 *  list lengths where it can be, else the CSS max of them all. */
function widest(gaps: string[]): string {
  const ranked = [ITEM_GAP, NEST_GAP, S('text')];
  const all = [...new Set(gaps)];
  if (all.every((g) => ranked.includes(g)))
    return ranked[Math.max(...all.map((g) => ranked.indexOf(g)))];
  return `max(${all.join(', ')})`;
}

/**
 * What one item line brings to the gap on its `side`: a heading's margin
 * when the item's text is a heading, a paragraph's when its list is loose
 * (`inner` for one beside a nested list rather than at the item's edge),
 * else the item's own 0.5em.
 */
function itemEdge(k: LineKind, side: 'top' | 'bottom', inner: boolean): string {
  if (k.t !== 'li') return ITEM_GAP;
  if (k.h) {
    const m = blockMargins({ t: 'h', level: k.h });
    return m ? m[side] : ITEM_GAP;
  }
  if (!k.loose) return ITEM_GAP;
  return k.depth === 0 && !inner ? S('text') : itemParagraph(k);
}

/**
 * The gap between two list item lines, `prev` above `next`, as the reading
 * view draws it, when it differs from what the item classes give a tight
 * list of plain items (0.5em between items, 0.75em into or out of a nested
 * list): next to a loose list's item, whose text is a paragraph, or an item
 * whose text is a heading. The margins collapse: the items' 0.5em, a nested
 * list's 0.75em, and the paragraphs' or headings' own. Null leaves the
 * classes, or for a blank line its default, to it.
 */
function listGap(prev: LineKind, next: LineKind): string | null {
  if (prev.t !== 'li' || next.t !== 'li') return null;
  if (!prev.loose && !next.loose && !prev.h && !next.h) return null;
  // Into a nested list: its margin, and the paragraph or heading above it.
  if (next.depth > prev.depth)
    return widest([NEST_GAP, itemEdge(prev, 'bottom', true), itemEdge(next, 'top', true)]);
  // Back out of one: its margin, the block that closed it, and the next
  // item's.
  if (next.depth < prev.depth)
    return widest([NEST_GAP, itemEdge(prev, 'bottom', false), itemEdge(next, 'top', false)]);
  // The next item of the same list.
  if (prev.list !== next.list) return null;
  return widest([ITEM_GAP, itemEdge(prev, 'bottom', false), itemEdge(next, 'top', false)]);
}

/**
 * A block's rendered top and bottom margins, from the spacing table the
 * reading view shares (index.css), or null for a block whose spacing the
 * editor leaves alone (frontmatter, raw HTML, the document's edges).
 */
function blockMargins(k: LineKind): { top: string; bottom: string } | null {
  switch (k.t) {
    case 'li': {
      // A list that opens or closes a quote: the quote's margins outside it.
      if (k.quote) return { top: S('quote'), bottom: S('quote') };
      // A heading as an item's text: its margins collapse through the item's.
      const h = k.h ? blockMargins({ t: 'h', level: k.h }) : null;
      const own = S('text');
      return h
        ? { top: `max(${own}, ${h.top})`, bottom: `max(${own}, ${h.bottom})` }
        : { top: own, bottom: own };
    }
    case 'text':
    case 'image':
      return { top: S('text'), bottom: S('text') };
    case 'quote':
      return { top: S('quote'), bottom: S('quote') };
    case 'code':
      return { top: S('code'), bottom: S('code') };
    case 'table':
      return { top: S('table'), bottom: S('table') };
    case 'mermaid':
      return { top: S('mermaid'), bottom: S('mermaid') };
    case 'hr':
      return { top: S('hr'), bottom: S('hr') };
    case 'h':
      if (k.level === 1) return { top: '0px', bottom: S('h1-bottom') };
      if (k.level >= 2 && k.level <= 4) {
        return { top: S(`h${k.level}-top`), bottom: S(`h${k.level}-bottom`) };
      }
      return null;
    default:
      return null;
  }
}

/** The plugin's `h2 + *`, `h3 + *`, `h4 + *` and `hr + *` rule: the block
 *  after one of these drops its top margin. */
function dropsNextMargin(k: LineKind): boolean {
  return (k.t === 'h' && k.level >= 2 && k.level <= 4) || k.t === 'hr';
}

/**
 * The top margin a block keeps after `prev`. The rule above zeroes the
 * block's own margin, but not one that collapses through it from inside: a
 * quote's paragraph, a table's or a diagram's wrapper. An h2 keeps its own.
 */
function topMarginAfter(prev: LineKind, k: LineKind, own: string): string {
  if (!dropsNextMargin(prev)) return own;
  if (k.t === 'h' && k.level === 2) return own;
  // A loose list's first paragraph collapses through, as a quote's does.
  if (k.t === 'quote' || (k.t === 'li' && k.loose)) return S('text');
  if (k.t === 'table' || k.t === 'mermaid') return own;
  return '0px';
}

/** What a block's edge line already adds above or below its text, as
 *  padding or a transparent border, beyond the line itself. */
function edgeExtra(k: LineKind, classes: readonly string[], side: 'top' | 'bottom'): string {
  switch (k.t) {
    case 'quote':
      return `calc(0.35 * ${P})`;
    case 'li':
      // A list at a quote's edge draws the quote's 0.35em there (see
      // addContextClasses); blank lines lie outside a quote's lists.
      return k.quote ? `calc(0.35 * ${P})` : '0px';
    case 'code':
      return classes.includes('cm-md-fence-hidden') ? `calc(0.25 * ${P})` : '0px';
    case 'hr':
      // The drawn rule's line carries its margin as padding; the source
      // line, shown while the caret is on it, carries none.
      if (!classes.includes('cm-md-hr-drawn')) return '0px';
      return side === 'top' && classes.includes('cm-md-hr-flush') ? '0px' : `calc(1.75 * ${P})`;
    case 'h':
      if (side === 'bottom' || classes.includes('cm-md-h-flush')) return '0px';
      if (k.level === 2) return `calc(${S('h2-top')} - ${S('text')})`;
      if (k.level === 3) return `calc(${S('h3-top')} - ${S('text')})`;
      if (k.level >= 4) return `calc(0.25 * ${P})`;
      return '0px';
    default:
      return '0px';
  }
}

/**
 * The height of a blank line between two blocks: the rendered gap between
 * them (adjacent margins collapse, so the larger one), less what the two
 * edge lines already draw. Null leaves the blank line at its default, a
 * paragraph gap: next to frontmatter, raw HTML, an edge of the document or
 * another blank line.
 */
function blankGap(
  prev: LineKind,
  prevClasses: readonly string[],
  next: LineKind,
  nextClasses: readonly string[],
): string | null {
  // Between two items the blank line is the whole gap between them; the
  // item below it adds none (see addContextClasses).
  const items = listGap(prev, next);
  if (items) return items;
  const above = blockMargins(prev);
  const below = blockMargins(next);
  if (!above || !below) return null;
  const top = topMarginAfter(prev, next, below.top);
  // The flush class is added to the heading after this line is read.
  const flush = dropsNextMargin(prev) && ((next.t === 'h' && next.level >= 3) || next.t === 'hr');
  const extraAbove = edgeExtra(prev, prevClasses, 'bottom');
  const extraBelow = flush ? '0px' : edgeExtra(next, nextClasses, 'top');
  return `max(0px, calc(max(${above.bottom}, ${top}) - ${extraAbove} - ${extraBelow}))`;
}

/**
 * The gap between two blocks with no blank line between them, as a style
 * for one of the two edge lines: padding below the block above when that is
 * text, a heading or a rule (nothing drawn at its edge), the transparent
 * border below a hidden closing fence, else padding above the block below
 * when that is text or a heading. Null within one block (a paragraph's lines, a
 * quote's, a fence's), after a list or between text and a list (their own
 * classes space them) and for blocks the editor leaves alone.
 */
function tightGap(
  prev: LineKind,
  prevClasses: readonly string[],
  next: LineKind,
  nextClasses: readonly string[],
): { side: 'above' | 'below'; style: string } | null {
  // Text straight before a list has its own class (cm-md-li-after-text).
  if (prev.t === 'li' || (next.t === 'li' && prev.t === 'text')) return null;
  if (prev.t === next.t && prev.t !== 'h' && prev.t !== 'hr') return null;
  const above = blockMargins(prev);
  const below = blockMargins(next);
  if (!above || !below) return null;
  const gap = `max(${above.bottom}, ${topMarginAfter(prev, next, below.top)})`;
  const flush = dropsNextMargin(prev) && ((next.t === 'h' && next.level >= 3) || next.t === 'hr');
  const extraBelow = flush ? '0px' : edgeExtra(next, nextClasses, 'top');
  const rest = `max(0px, calc(${gap} - ${extraBelow}))`;
  if (prev.t === 'text' || prev.t === 'h' || prev.t === 'hr')
    return { side: 'above', style: `padding-bottom: ${rest}` };
  // A hidden closing fence's transparent border is outside the code slab.
  if (prev.t === 'code' && prevClasses.includes('cm-md-fence-hidden'))
    // The line's height is fixed (border-box): 0.75P of slab plus the border.
    return {
      side: 'above',
      style: `border-bottom-width: ${rest}; height: calc(0.75 * ${P} + ${rest})`,
    };
  if (next.t === 'text' || next.t === 'h') {
    const extraAbove = edgeExtra(prev, prevClasses, 'bottom');
    return { side: 'below', style: `padding-top: max(0px, calc(${gap} - ${extraAbove}))` };
  }
  return null;
}

/** What a line is, as far as the spacing between blocks is concerned. */
type LineKind =
  | { t: 'edge' }
  | { t: 'h'; level: number }
  | {
      t: 'li';
      depth: number;
      h?: number;
      /** From listSpacing: its list's first item's start, whether the list
       *  is loose, and whether it sits in a top-level bullet list. */
      list?: number;
      loose?: boolean;
      ulRoot?: boolean;
      /** The item sits in a quote. */
      quote?: boolean;
    }
  | {
      t:
        | 'quote'
        | 'code'
        | 'mermaid'
        | 'table'
        | 'image'
        | 'block'
        | 'blank'
        | 'marker'
        | 'frontmatter'
        | 'hr'
        | 'text';
    };

/** A line that is nothing but a comment marker (drawn at zero height). */
/** A line that is nothing but a comment marker, from the parser's own
 *  marker pattern so the two never disagree on what a marker is. */
export const MARKER_ONLY_LINE = new RegExp(`^\\s*${createCommentMarkerRegex().source}\\s*$`);

/**
 * A line the comment parser removes whole, line break and all: one marker
 * from the line's first column to its end (getStandaloneStripEnd). The
 * reading view never sees it, so it is transparent to its neighbours.
 */
const MARKER_GONE_LINE = new RegExp(`^${createCommentMarkerRegex().source}$`);
const MARKER_ANYWHERE = new RegExp(createCommentMarkerRegex().source, 'g');

/**
 * A line with a comment marker and nothing else but whitespace (or a
 * quote's marks), which the parser does not remove whole: it strips only the
 * marker, so the reading view gets a blank line there, indentation and all.
 */
function markerBlankLine(text: string): boolean {
  if (!text.includes('<!--') || MARKER_GONE_LINE.test(text)) return false;
  const rest = text.replace(MARKER_ANYWHERE, '');
  return rest !== text && BLANKISH.test(rest);
}

/**
 * Spacing between blocks in the rendered view comes from collapsing margins,
 * so a line's padding here depends on what precedes and follows it: the blank
 * line after an h2 is the heading's margin, not a paragraph gap; a list's
 * first item carries no top padding; a quote's last line pads the bottom.
 * These are read from the document rather than from CSS sibling selectors
 * because CodeMirror renders only a window of lines, and the first line in
 * that window has no previous sibling in the DOM. A line that is only a
 * comment marker (drawn at zero height) is transparent to its neighbours.
 */
/** Whether line `n`'s text sits in a list item or a quote. */
function inContainer(state: EditorState, n: number): boolean {
  if (n < 1 || n > state.doc.lines) return false;
  const line = state.doc.line(n);
  const at = line.from + (/^\s*/.exec(line.text)?.[0].length ?? 0);
  for (let p: SyntaxNode | null = syntaxTree(state).resolveInner(at, 1); p; p = p.parent) {
    if (p.name === 'ListItem' || p.name === 'Blockquote') return true;
  }
  return false;
}

/** A line with nothing on it, or nothing but a quote's marks. */
const BLANKISH = /^[\s>]*$/;
const LIST_NODES = new Set(['BulletList', 'OrderedList']);
/** The nodes a list can sit in; the walk below enters nothing else. */
const LIST_WALK = new Set(['Document', 'Blockquote', 'BulletList', 'OrderedList', 'ListItem']);

export interface ListSpacing {
  /** Each list item's first line: its list (the start of the list's first
   *  item), whether that list is loose, whether the item's text on that line
   *  is a paragraph (its first block is one, starting there), and whether it
   *  sits in a top-level bullet list (see itemParagraph). Where two items
   *  start on one line (`- - a`), the outer one, whose indent the line
   *  takes. */
  items: Map<number, { list: number; loose: boolean; para: boolean; ulRoot: boolean }>;
  /** The lines of a loose list's item text, set as paragraphs: each item's
   *  first line and the lines of the paragraphs directly in it, and a line
   *  Shift+Enter just opened below one of them. */
  looseText: Set<number>;
  /** The first line of a paragraph that is not its item's first block. */
  paraStarts: Set<number>;
  /** A quote's empty lines (`>` and nothing else) between two items of a list
   *  in it, or two blocks of one item: the quote's blank lines. */
  quoteGaps: Set<number>;
  /** The first code line of a fence that opens a list item on the item's
   *  line: the rendered item's marker sits on it. */
  fenceFirst: Set<number>;
}

/**
 * Which lists are loose, as CommonMark has it: a blank line between two of
 * its items, or between two blocks directly in one item. The reading view
 * then sets every item's text as a paragraph, so the whole list takes
 * paragraph spacing, not just the items a blank line separates. A nested
 * list is loose or tight on its own. A comment marker on its own line splits
 * the list for the parser but not for the reading view, which strips the
 * marker first, so the lists on either side of one count as one list.
 * One walk over the containers, never into a paragraph.
 */
export function listSpacing(state: EditorState, tree: Tree = syntaxTree(state)): ListSpacing {
  // The result depends on the text, the parse it is read from (the one the
  // decoration walk uses) and the line a key just opened, never on the caret
  // alone: a move of the caret, or the rebuild a focus change starts, reuses
  // the last one.
  const opened = openLine(state);
  const open = opened ? `${opened.line.number}:${opened.afterBreak}` : '';
  const hit = listSpacingCache.get(tree);
  if (hit && hit.doc === state.doc && hit.open === open) return hit.value;
  const value = computeListSpacing(state, tree, opened);
  listSpacingCache.set(tree, { doc: state.doc, open, value });
  return value;
}

const listSpacingCache = new WeakMap<Tree, { doc: Text; open: string; value: ListSpacing }>();

function computeListSpacing(
  state: EditorState,
  tree: Tree,
  opened: ReturnType<typeof openLine>,
): ListSpacing {
  const { doc } = state;
  const items: ListSpacing['items'] = new Map();
  const looseText = new Set<number>();
  const paraStarts = new Set<number>();
  const quoteGaps = new Set<number>();
  const fenceFirst = new Set<number>();
  // The empty line a key just opened is drawn as the line it becomes, so it
  // does not loosen the list it sits in.
  const open = opened?.line.number ?? 0;
  // A blank line strictly between the line `end` is on and the line `start`
  // is on (only blank lines and comment markers can lie between siblings).
  const blankBetween = (end: number, start: number) => {
    const last = doc.lineAt(start).number - 1;
    let blank = false;
    for (let m = doc.lineAt(end).number + 1; m <= last; m++) {
      const text = doc.line(m).text;
      // A line the parser leaves blank once it strips a marker counts; one
      // it removes whole does not.
      if (m === open || !(BLANKISH.test(text) || markerBlankLine(text))) continue;
      blank = true;
      if (text.includes('>')) quoteGaps.add(m);
    }
    return blank;
  };
  // In a quote the parser hangs the `>` of the lines inside a list item on
  // the item, beside its blocks.
  const notBlock = (node: SyntaxNode) =>
    node.name === 'ListMark' || node.name === 'QuoteMark' || markerBlock(node);
  const markerBlock = (node: SyntaxNode) => {
    if (node.name !== 'CommentBlock') return false;
    const last = doc.lineAt(node.to).number;
    for (let m = doc.lineAt(node.from).number; m <= last; m++)
      if (!MARKER_ONLY_LINE.test(doc.line(m).text) && !markerBlankLine(doc.line(m).text))
        return false;
    return true;
  };
  // Where a list's or an item's own content ends: before the comment markers
  // closing it, which the reading view strips (a blank line above one still
  // separates the item from the next).
  const contentEnd = (node: SyntaxNode): number => {
    if (node.name !== 'ListItem' && !LIST_NODES.has(node.name)) return node.to;
    let last: SyntaxNode | null = null;
    for (let c = node.firstChild; c; c = c.nextSibling) if (!notBlock(c)) last = c;
    return last ? contentEnd(last) : node.to;
  };
  // A bullet list goes on only with the same bullet, a numbered one with the
  // same delimiter.
  const markOf = (list: SyntaxNode) => {
    const mark = list.firstChild?.getChild('ListMark');
    return mark ? state.sliceDoc(mark.to - 1, mark.to) : '';
  };
  type Group = { id: number; loose: boolean };
  const groupOf = new Map<number, Group>();
  // Whether each list (by its start) is, or is nested in, a bullet list at
  // the top of the document: the one the plugin's `> ul > li p` reaches.
  const ulRootOf = new Map<number, boolean>();
  const pending: {
    line: number;
    group: Group;
    ulRoot: boolean;
    para: boolean;
    text: number[];
  }[] = [];
  tree.iterate({
    enter: (n) => {
      if (!LIST_WALK.has(n.name)) return false;
      if (!LIST_NODES.has(n.name)) return true;
      const list = n.node;
      let group: Group | undefined;
      let before = list.prevSibling;
      let marker = false;
      while (before && markerBlock(before)) {
        marker = true;
        before = before.prevSibling;
      }
      if (marker && before && before.name === list.name && markOf(before) === markOf(list)) {
        group = groupOf.get(before.from);
        if (group && blankBetween(contentEnd(before), list.from)) group.loose = true;
      }
      group ??= { id: list.from, loose: false };
      groupOf.set(list.from, group);
      const parent = list.parent;
      const ulRoot =
        parent?.name === 'ListItem'
          ? !!(parent.parent && ulRootOf.get(parent.parent.from))
          : parent?.name === 'Document' && list.name === 'BulletList';
      ulRootOf.set(list.from, ulRoot);
      let prevItem: SyntaxNode | null = null;
      for (let item = list.firstChild; item; item = item.nextSibling) {
        if (item.name !== 'ListItem') continue;
        if (prevItem && blankBetween(contentEnd(prevItem), item.from)) group.loose = true;
        prevItem = item;
        const first = doc.lineAt(item.from).number;
        // The item's first line is a paragraph only when its first block is
        // one, starting there: an empty item, or one that opens with a fence,
        // a quote or a table, has none in the reading view.
        let para = false;
        const text: number[] = [];
        let prevBlock: SyntaxNode | null = null;
        for (let c = item.firstChild; c; c = c.nextSibling) {
          if (notBlock(c)) continue;
          if (!prevBlock && (c.name === 'Paragraph' || c.name === 'Task')) {
            para = doc.lineAt(c.from).number === first;
            if (para) text.push(first);
          }
          const code = !prevBlock && c.name === 'FencedCode' && c.getChild('CodeText');
          if (code && doc.lineAt(c.from).number === first)
            fenceFirst.add(doc.lineAt(code.from).number);
          if (prevBlock && blankBetween(contentEnd(prevBlock), c.from)) group.loose = true;
          if (c.name === 'Paragraph' || c.name === 'Task') {
            const from = doc.lineAt(c.from).number;
            const to = doc.lineAt(c.to).number;
            for (let ln = Math.max(from, first + 1); ln <= to; ln++) text.push(ln);
            if (prevBlock && from > first) paraStarts.add(from);
          }
          prevBlock = c;
        }
        pending.push({ line: first, group, ulRoot, para, text });
      }
      return true;
    },
  });
  // Outer lists are walked first, so the first item set on a line is the
  // outermost.
  for (const { line, group, ulRoot, para, text } of pending) {
    if (!items.has(line)) items.set(line, { list: group.id, loose: group.loose, para, ulRoot });
    if (group.loose) for (const ln of text) looseText.add(ln);
  }
  // A line Shift+Enter opened in a loose item's text is already a line of
  // that paragraph, so typing into it moves nothing.
  if (opened?.afterBreak && looseText.has(open - 1)) looseText.add(open);
  return { items, looseText, paraStarts, quoteGaps, fenceFirst };
}

function addContextClasses(
  state: EditorState,
  lists: ListSpacing,
  ranges: readonly { from: number; to: number }[],
  replaced: readonly { from: number; to: number; kind: string }[],
  lineDecos: ReadonlyMap<number, string[]>,
  /** The empty line the caret was put on to type a paragraph (openLine). */
  openText: number,
  addLineClass: (pos: number, cls: string) => void,
  addLineStyle: (pos: number, style: string) => void,
) {
  const { doc } = state;
  const kinds = new Map<number, LineKind>();
  // A line a soft break joined to the one before it is part of that visual
  // line, so, like a marker-only line, it is stepped over: the block ends (or
  // goes on) where the visual line does.
  const joined = joinedLines(state);
  // Which block widget, if any, covers each line: looked up per line, not
  // scanned per line (that made the rebuild O(lines x widgets)).
  const replacedByLine = new Map<number, { from: number; to: number; kind: string }>();
  for (const r of replaced) {
    const last = doc.lineAt(Math.max(r.from, Math.min(r.to - 1, doc.length))).number;
    for (let n = doc.lineAt(r.from).number; n <= last; n++) replacedByLine.set(n, r);
  }
  const kindOf = (n: number): LineKind => {
    if (n < 1 || n > doc.lines) return { t: 'edge' };
    const cached = kinds.get(n);
    if (cached) return cached;
    const line = doc.line(n);
    let kind: LineKind = { t: 'text' };
    const rep = replacedByLine.get(n);
    const classes = lineDecos.get(line.from) ?? [];
    const heading = classes.map((c) => /^cm-md-h(\d)$/.exec(c)).find(Boolean);
    if (
      joined.has(n) ||
      classes.includes('cm-md-setext-under') ||
      classes.includes('cm-md-li-cont')
    )
      kind = { t: 'marker' };
    else if (rep) kind = { t: rep.kind as 'table' | 'image' | 'mermaid' | 'block' };
    // A quote's empty line between two items of its list is the gap between
    // them, as a blank line is outside a quote.
    else if (lists.quoteGaps.has(n)) kind = { t: 'blank' };
    // A heading inside a list item belongs to the list, as far as the
    // spacing between blocks goes.
    else if (classes.includes('cm-md-li')) {
      const indent = classes.map((c) => /^cm-md-indent-(\d)$/.exec(c)).find(Boolean);
      const item = lists.items.get(n);
      kind = {
        t: 'li',
        depth: indent ? Number(indent[1]) : 0,
        h: heading ? Number(heading[1]) : undefined,
        list: item?.list,
        // An item's text is a paragraph only in a loose list, and only when
        // the item opens with one (a heading, a fence or nothing is none).
        loose: !!item?.loose && !!item?.para && !heading,
        ulRoot: item?.ulRoot,
        quote: classes.includes('cm-md-quote'),
      };
    } else if (heading) kind = { t: 'h', level: Number(heading[1]) };
    else if (classes.includes('cm-md-quote')) kind = { t: 'quote' };
    else if (classes.includes('cm-md-mermaid')) kind = { t: 'mermaid' };
    else if (classes.includes('cm-md-code')) kind = { t: 'code' };
    else if (classes.includes('cm-md-source')) kind = { t: 'table' };
    else if (classes.includes('cm-md-frontmatter')) kind = { t: 'frontmatter' };
    else if (classes.includes('cm-md-hr-line')) kind = { t: 'hr' };
    // A marker line as the reading view gets it: gone, or a blank line.
    else if (MARKER_GONE_LINE.test(line.text)) kind = { t: 'marker' };
    else if (markerBlankLine(line.text)) kind = { t: 'blank' };
    else if (n === openText) kind = { t: 'text' };
    else if (line.text.trim() === '') kind = { t: 'blank' };
    kinds.set(n, kind);
    return kind;
  };
  // Nearest non-marker neighbour in either direction, with its line number.
  const step = (n: number, dir: 1 | -1): { n: number; kind: LineKind } => {
    let m = n + dir;
    while (m >= 1 && m <= doc.lines && kindOf(m).t === 'marker') m += dir;
    return { n: m, kind: kindOf(m) };
  };

  // A line in a quote, as the block it is inside the quote: an item's own,
  // a fence's, a table's or a paragraph's line.
  const insideQuote = (n: number, k: LineKind): LineKind => {
    if (k.t === 'li') return { ...k, quote: false };
    if (k.t !== 'quote' || n < 1 || n > doc.lines) return k;
    const classes = lineDecos.get(doc.line(n).from) ?? [];
    const heading = classes.map((c) => /^cm-md-h(\d)$/.exec(c)).find(Boolean);
    if (heading) return { t: 'h', level: Number(heading[1]) };
    if (classes.includes('cm-md-mermaid')) return { t: 'mermaid' };
    if (classes.includes('cm-md-code')) return { t: 'code' };
    if (classes.includes('cm-md-source')) return { t: 'table' };
    return { t: 'text' };
  };
  // Whether the line beside line `n` (above or below, past comment markers)
  // is in a quote.
  const inQuote = (n: number, dir: 1 | -1) => {
    let m = n + dir;
    while (m >= 1 && m <= doc.lines && MARKER_GONE_LINE.test(doc.line(m).text)) m += dir;
    return (
      m >= 1 && m <= doc.lines && (lineDecos.get(doc.line(m).from) ?? []).includes('cm-md-quote')
    );
  };

  // The nearest block above, as step has it, except that an item's later
  // paragraph (blank lines, then lines read as the item's own) is passed
  // over whole, blank lines and all: the block above it is the item.
  const above = (n: number) => {
    let prev = step(n, -1);
    while (prev.kind.t === 'blank' && lists.paraStarts.has(prev.n + 1)) prev = pastBlanks(prev.n);
    return prev;
  };
  // The nearest line above blank line `m` that is neither blank nor stepped
  // over. Every blank line of an item with many paragraphs asks it, so each
  // answer is kept for every blank line on the way: one walk in all, not one
  // per blank line.
  const pastBlankLines = new Map<number, { n: number; kind: LineKind }>();
  const pastBlanks = (m: number) => {
    const seen: number[] = [];
    let prev: { n: number; kind: LineKind } = { n: m, kind: kindOf(m) };
    let found: { n: number; kind: LineKind } | undefined;
    while (prev.kind.t === 'blank') {
      found = pastBlankLines.get(prev.n);
      if (found) break;
      seen.push(prev.n);
      prev = step(prev.n, -1);
    }
    found ??= prev;
    for (const s of seen) pastBlankLines.set(s, found);
    return found;
  };

  for (const { from, to } of ranges) {
    const first = doc.lineAt(from).number;
    const last = doc.lineAt(to).number;
    for (let n = first; n <= last; n++) {
      const line = doc.line(n);
      const k = kindOf(n);
      if (k.t !== 'blank' && k.t !== 'marker') {
        // Two blocks with no blank line between them (a heading straight
        // after text, text straight after a closing fence): the rendered gap
        // goes on whichever of the two lines draws nothing at its edge.
        const prev = step(n, -1);
        const tight = tightGap(
          prev.kind,
          lineDecos.get(doc.line(Math.max(prev.n, 1)).from) ?? [],
          k,
          lineDecos.get(line.from) ?? [],
        );
        if (tight?.side === 'above') addLineStyle(doc.line(prev.n).from, tight.style);
        else if (tight) addLineStyle(line.from, tight.style);
      }
      // A loose list's item text is a paragraph: its line height, not the
      // item's.
      if (lists.looseText.has(n) && !(k.t === 'li' && k.h))
        addLineClass(line.from, 'cm-md-li-loose');
      if (k.t === 'blank') {
        addLineClass(line.from, 'cm-md-blank');
        let prev = above(n);
        let next = step(n, 1);
        // A quote's own blank line between two blocks of a list in it: the
        // blocks are spaced as inside the quote, whose margins and edges lie
        // beyond its first and last lines.
        if (lists.quoteGaps.has(n)) {
          prev = { n: prev.n, kind: insideQuote(prev.n, prev.kind) };
          next = { n: next.n, kind: insideQuote(next.n, next.kind) };
        }
        // A second paragraph in an item: the paragraphs' margins (step
        // passes over its lines, which read as the item's own).
        const gap =
          prev.kind.t === 'li' && lists.paraStarts.has(n + 1)
            ? itemParagraph(prev.kind)
            : blankGap(
                prev.kind,
                lineDecos.get(doc.line(Math.max(prev.n, 1)).from) ?? [],
                next.kind,
                lineDecos.get(doc.line(Math.min(next.n, doc.lines)).from) ?? [],
              );
        if (gap) addLineStyle(line.from, `--mdr-gap: ${gap}`);
      } else if ((k.t === 'h' && k.level >= 3) || k.t === 'hr') {
        // The typography plugin's `h2 + *`, `h3 + *` and `h4 + *` rule: no
        // top margin right after one of those headings (an h2 keeps its own).
        const prev = step(n, -1);
        const before = prev.kind.t === 'blank' ? step(prev.n, -1).kind : prev.kind;
        if (dropsNextMargin(before))
          addLineClass(line.from, k.t === 'hr' ? 'cm-md-hr-flush' : 'cm-md-h-flush');
      } else if (k.t === 'quote') {
        // The quote's own first and last lines: not a block's beside one of
        // its empty lines inside a list (a blank line as far as spacing goes).
        const inside = (s: { n: number; kind: LineKind }) =>
          s.kind.t === 'quote' || lists.quoteGaps.has(s.n);
        if (!inside(step(n, -1))) addLineClass(line.from, 'cm-md-quote-first');
        if (!inside(step(n, 1))) addLineClass(line.from, 'cm-md-quote-last');
      } else if (k.t === 'li') {
        const prev = above(n).kind;
        const next = step(n, 1).kind;
        if (prev.t !== 'li') addLineClass(line.from, 'cm-md-li-first');
        // A list straight after a paragraph line, with no blank line between
        // (a list may interrupt a paragraph): the rendered view still puts
        // the paragraph gap there, which a blank line would otherwise draw.
        const afterText = prev.t === 'text' && k.depth === 0 && !inContainer(state, above(n).n);
        if (afterText) addLineClass(line.from, 'cm-md-li-after-text');
        if (next.t !== 'li') addLineClass(line.from, 'cm-md-li-last');
        // Into a nested list, or back out of one, at any depth.
        if (prev.t === 'li' && k.depth > prev.depth) addLineClass(line.from, 'cm-md-li-nest-in');
        if (prev.t === 'li' && k.depth < prev.depth) addLineClass(line.from, 'cm-md-li-after-nest');
        // A list that opens a quote draws the quote's edge above it.
        const quoteTop = k.quote && !inQuote(n, -1);
        if (quoteTop) addLineClass(line.from, 'cm-md-quote-first');
        // Next to a loose list's item: the gap above as one length (a blank
        // line above draws it instead). Tight lists keep their classes.
        if (k.loose || k.h || (prev.t === 'li' && (prev.loose || prev.h)) || quoteTop) {
          const gap =
            listGap(prev, k) ??
            (afterText
              ? widest([S('text'), itemEdge(k, 'top', false)])
              : prev.t === 'li'
                ? ITEM_GAP
                : '0px');
          addLineStyle(line.from, `padding-top: ${quoteTop ? `calc(${gap} + 0.35 * ${P})` : gap}`);
        }
      }
      // And below the line that closes it, the item's own or one of its later
      // lines.
      const own = lineDecos.get(line.from) ?? [];
      if (
        own.includes('cm-md-quote') &&
        (k.t === 'li' || own.includes('cm-md-li-cont')) &&
        !inQuote(n, 1)
      ) {
        addLineClass(line.from, 'cm-md-quote-last');
        addLineStyle(line.from, `padding-bottom: calc(0.35 * ${P})`);
      }
    }
  }
}

/**
 * Backspace at the start of a block's content peels its marker back one
 * step, the way the rendered heading or bullet reads: `## ` becomes `# `,
 * and `# `, `- `, `1. ` or `> ` goes away whole, never leaving `-text`
 * behind (the default command would delete just the hidden space). Delete
 * from inside a marker removes it whole too. Anything else next to an
 * atomic range (a nested-list spacer, a task box) removes that range whole,
 * since CodeMirror's atomic ranges only redirect a caret that would land
 * strictly inside one.
 */
function deleteMarker(view: EditorView, forward: boolean): boolean {
  const { main } = view.state.selection;
  if (!main.empty) return false;
  // At a soft break the visible character is the space it draws as.
  if (deleteSoftBreak(view, forward)) return true;
  const plugin = view.plugin(richPlugin);
  if (!plugin) return false;
  const mark = plugin.blockMarks.find((m) =>
    forward ? main.from >= m.from && main.from <= m.to && m.end > m.to : main.from === m.end,
  );
  if (mark) {
    const peel = !forward && mark.kind === 'heading' && mark.to - mark.from > 1;
    const from = peel ? mark.to - 1 : mark.from;
    const to = peel ? mark.to : mark.end;
    view.dispatch({
      changes: { from, to },
      // After a peel the caret stays at the content's start, ready to peel
      // again; otherwise it lands where the marker was.
      selection: { anchor: peel ? mark.end - 1 : from },
      userEvent: forward ? 'delete.forward' : 'delete.backward',
    });
    return true;
  }
  const atomic = plugin.atomic;
  let hit: { from: number; to: number } | null = null;
  atomic.between(main.from, main.from, (from, to) => {
    if (from < to && (forward ? from === main.from : to === main.from)) hit = { from, to };
  });
  if (!hit) return false;
  const { from, to } = hit;
  view.dispatch({
    changes: { from, to },
    selection: { anchor: from },
    userEvent: forward ? 'delete.forward' : 'delete.backward',
  });
  return true;
}

// Highest, not high: lang-markdown's own high-precedence Backspace replaces
// list markup with spaces of the same width (to keep nesting), which is not
// what removing a bullet should look like here.
const markerKeymap = Prec.highest(
  keymap.of([
    { key: 'Backspace', run: (view) => deleteMarker(view, false) },
    { key: 'Delete', run: (view) => deleteMarker(view, true) },
  ]),
);

/**
 * A `#` typed at the start of a heading's content deepens the heading (`## `
 * becomes `### `) rather than starting the text with a hash: the marker's
 * hashes sit in the margin, so this is where a typed one belongs. A heading
 * stops at six: a seventh hash, typed there or in the margin run itself,
 * would turn the line into a paragraph that starts with `#######`, which is
 * never what deepening meant, so it is swallowed.
 */
const hashInput = EditorView.inputHandler.of((view, from, to, text) => {
  if (text !== '#' || from !== to) return false;
  const mark = view
    .plugin(richPlugin)
    ?.blockMarks.find((m) => m.kind === 'heading' && from >= m.from && from <= m.end);
  if (!mark) return false;
  // Swallowed: with no transaction dispatched, CodeMirror resets the DOM
  // itself, so the typed hash never shows.
  if (mark.to - mark.from >= 6) return true;
  if (from !== mark.end) return false;
  view.dispatch({
    changes: { from: mark.to, insert: '#' },
    selection: { anchor: from + 1 },
    userEvent: 'input.type',
  });
  return true;
});

export function richMarkdown(): Extension {
  return [
    focusField,
    richPlugin,
    EditorView.atomicRanges.of((view) => view.plugin(richPlugin)?.atomic ?? Decoration.none),
    markerKeymap,
    hashInput,
  ];
}

/** What the decorations depend on besides the text and the parse: the
 *  selection (which lines and spans are revealed) and focus. */
function richKey(state: EditorState): string {
  if (!state.field(focusField)) return '';
  return state.selection.ranges.map((r) => `${r.from}-${r.to}`).join(',');
}

const richPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    atomic: DecorationSet;
    blockMarks: BlockMark[];
    key: string;
    constructor(view: EditorView) {
      ({
        decorations: this.decorations,
        atomic: this.atomic,
        blockMarks: this.blockMarks,
      } = buildRichDecorations(view));
      this.key = richKey(view.state);
    }
    update(u: ViewUpdate) {
      // The set covers the whole document, so a rebuild is only needed when
      // its inputs change: the text, the parse, the context, or the lines
      // whose syntax is revealed. A scroll on its own is none of those.
      const key = richKey(u.state);
      if (
        u.docChanged ||
        key !== this.key ||
        u.startState.facet(richContext) !== u.state.facet(richContext) ||
        u.startState.field(blockWidgetsField) !== u.state.field(blockWidgetsField) ||
        syntaxTree(u.startState) !== syntaxTree(u.state)
      ) {
        ({
          decorations: this.decorations,
          atomic: this.atomic,
          blockMarks: this.blockMarks,
        } = buildRichDecorations(u.view));
        this.key = key;
      }
    }
  },
  { decorations: (v) => v.decorations },
);
