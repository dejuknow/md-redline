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
import type { SyntaxNode } from '@lezer/common';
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
    // item's own 0.375em.
    s.style.width = `${this.depth * 2}em`;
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
          // The rendered quote opens and closes with curly quotes. Marking
          // the first and last lines' text (not the lines) puts the CSS
          // glyph in the same text run, so it kerns like the rendered one.
          const textFrom = (line: Line) => {
            const m = /^\s*>\s?/.exec(line.text);
            return line.from + (m ? m[0].length : 0);
          };
          // The typography plugin's `blockquote p:first-of-type::before` and
          // `p:last-of-type::after`: the first and last paragraph of the
          // quote, whatever stands before or after them (a comment, a list, a
          // fence); none at all when it holds no paragraph.
          let opening: SyntaxNode | null = null;
          let closing: SyntaxNode | null = null;
          for (let c = node.firstChild; c; c = c.nextSibling) {
            if (c.name !== 'Paragraph') continue;
            opening ??= c;
            closing = c;
          }
          if (opening) {
            const first = state.doc.lineAt(opening.from);
            const a = textFrom(first);
            if (a < first.to)
              decos.push(Decoration.mark({ class: 'cm-md-quote-open' }).range(a, first.to));
          }
          if (closing) {
            const last = state.doc.lineAt(closing.to);
            const b = textFrom(last);
            if (b < last.to)
              decos.push(Decoration.mark({ class: 'cm-md-quote-close' }).range(b, last.to));
          }
          const opened = state.field(openLineField, false)?.from;
          // A line a key just opened to type into stays a line.
          for (const from of quoteGapLines(state, node))
            if (from !== opened) addLineClass(from, 'cm-md-quote-gap');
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
                const lead = /^[ \t]*/.exec(cont.text)![0].length;
                if (lead > 0) {
                  const deco = Decoration.replace({}).range(cont.from, cont.from + lead);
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
        // ---- HTML comments, drawn as the rendered view draws them ----
        // (Below the guard: a comment in a revealed table is source, like its row.)
        if (name === 'CommentBlock' || name === 'Comment') {
          const text = withoutMarkers(state, n.from, n.to);
          // A review marker on its own is not one.
          if (!text) return false;
          // A comment that is a whole top-level block takes the line's font
          // and spacing; one beside other text only restyles its own run.
          if (node.parent?.name === 'Document' && ONE_HTML_COMMENT.test(text)) {
            addLineClassRange(n.from, n.to, 'cm-md-html-comment');
            addLineClass(n.from, 'cm-md-html-comment-first');
            if (text.includes('\n')) addLineClassRange(n.from, n.to, 'cm-md-html-comment-pre');
          } else {
            // Only the comments: lezer's block runs to the end of the line,
            // and the text after `-->` keeps its prose style.
            for (const m of state.sliceDoc(n.from, n.to).matchAll(COMMENT_OR_MARKER)) {
              if (m[1]) continue; // a review marker, hidden in both views
              const from = n.from + m.index;
              decos.push(
                Decoration.mark({ class: 'cm-md-html-comment-text' }).range(
                  from,
                  from + m[0].length,
                ),
              );
            }
            // On a quote line of its own it is still a block, of its own height.
            const alone = ONE_HTML_COMMENT.test(text) && !text.includes('\n');
            if (node.parent?.name === 'Blockquote' && alone)
              addLineClass(n.from, 'cm-md-quote-comment');
          }
          return false;
        }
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
  addContextClasses(state, merged, replaced, lineDecos, openText, addLineClass, (pos, style) => {
    const from = state.doc.lineAt(pos).from;
    const had = lineStyles.get(from);
    lineStyles.set(from, had ? `${had}; ${style}` : style);
    // A line with no class of its own still needs its decoration.
    if (!lineDecos.has(from)) lineDecos.set(from, []);
  });

  for (const [pos, classes] of lineDecos) {
    if (inReplaced(pos)) continue;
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

/** One HTML comment and nothing else. */
const ONE_HTML_COMMENT = /^<!--(?:(?!-->)[\s\S])*-->$/;

/** Each HTML comment in a run of text; a review marker is captured in group 1. */
const COMMENT_OR_MARKER = /(<!-- @comment\{.*?\} -->)|<!--[\s\S]*?-->/gs;

/** A node's text without review markers, which are hidden in both views. */
function withoutMarkers(state: EditorState, from: number, to: number): string {
  return state.sliceDoc(from, to).replace(createCommentMarkerRegex(), '').trim();
}

/** Whether a CommentBlock is a comment the reader sees: more than the
 *  review markers, which both views strip. */
function shownComment(state: EditorState, node: SyntaxNode): boolean {
  return node.name === 'CommentBlock' && withoutMarkers(state, node.from, node.to) !== '';
}

/** The lines of a quote that only separate two of its paragraphs (the `>`
 *  between them). In the reading view that is the paragraphs' margin, not a
 *  line of text. Blank lines beside a list, a code block or a nested quote
 *  are left at their full height, and so are those beside a block that is
 *  only a review marker, which the reading view does not draw. The line a
 *  key just opened to type into counts as the paragraph it will become, so
 *  the first character moves nothing. */
function quoteGapLines(state: EditorState, quote: SyntaxNode): number[] {
  const { doc } = state;
  interface Kid {
    drawn: boolean;
    para: boolean;
    from: number;
    to: number;
  }
  const kids: Kid[] = [];
  for (let c = quote.firstChild; c; c = c.nextSibling) {
    if (c.name === 'QuoteMark') continue;
    const para = c.name === 'Paragraph';
    kids.push({
      drawn: para || shownComment(state, c),
      para,
      from: doc.lineAt(c.from).number,
      to: doc.lineAt(c.to).number,
    });
  }
  const open = openQuoteLine(state);
  if (
    open &&
    open.number >= doc.lineAt(quote.from).number &&
    open.number <= doc.lineAt(quote.to).number
  ) {
    const at = kids.findIndex((k) => k.from > open.number);
    const virtual = { drawn: true, para: true, from: open.number, to: open.number };
    const before = kids[at < 0 ? kids.length - 1 : at - 1];
    if (!before || before.to < open.number) kids.splice(at < 0 ? kids.length : at, 0, virtual);
  }
  const lines: number[] = [];
  for (let i = 1; i < kids.length; i++) {
    const prev = kids[i - 1];
    const next = kids[i];
    if (!(prev.para || next.para) || !prev.drawn || !next.drawn) continue;
    for (let n = prev.to + 1; n < next.from; n++) {
      const line = doc.line(n);
      if (/^[ \t>]*$/.test(line.text)) lines.push(line.from);
    }
  }
  return lines;
}

/** The empty line a key just opened inside a quote, while the caret is on it
 *  (openLineField): a paragraph in waiting. */
function openQuoteLine(state: EditorState): Line | null {
  const mark = state.field(openLineField, false);
  const sel = state.selection;
  if (!mark || sel.ranges.length > 1 || !sel.main.empty) return null;
  const line = state.doc.lineAt(sel.main.head);
  return line.from === mark.from && /^[ \t]*>[ \t>]*$/.test(line.text) ? line : null;
}

/** The prose size, as a length: the em of body text, which the editor's
 *  own drawing (quote padding, fences, rules) scales with. */
const P = 'var(--mdr-prose)';

/** A block spacing from the shared table in index.css (`--mdr-space-*`). */
const S = (name: string) => `var(--mdr-space-${name})`;

/**
 * A block's rendered top and bottom margins, from the spacing table the
 * reading view shares (index.css), or null for a block whose spacing the
 * editor leaves alone (frontmatter, raw HTML, the document's edges).
 */
function blockMargins(k: LineKind): { top: string; bottom: string } | null {
  switch (k.t) {
    case 'li': {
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
    case 'comment': {
      const own = S(k.pre ? 'comment-pre' : 'comment');
      return { top: own, bottom: own };
    }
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
  // The comment's own margin rule outweighs the one that drops it.
  if (k.t === 'comment') return own;
  if (k.t === 'h' && k.level === 2) return own;
  if (k.t === 'quote') return S('text');
  if (k.t === 'table' || k.t === 'mermaid') return own;
  return '0px';
}

/** What a block's edge line already adds above or below its text, as
 *  padding or a transparent border, beyond the line itself. */
function edgeExtra(k: LineKind, classes: readonly string[], side: 'top' | 'bottom'): string {
  switch (k.t) {
    case 'quote':
      return `calc(0.35 * ${P})`;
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
  // Two comments on adjacent lines are two blocks, spaced by their margins.
  const twoComments = next.t === 'comment' && next.first;
  if (prev.t === next.t && prev.t !== 'h' && prev.t !== 'hr' && !twoComments) return null;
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
  if (next.t === 'text' || next.t === 'h' || next.t === 'comment') {
    const extraAbove = edgeExtra(prev, prevClasses, 'bottom');
    return { side: 'below', style: `padding-top: max(0px, calc(${gap} - ${extraAbove}))` };
  }
  if (prev.t === 'comment') return { side: 'above', style: `padding-bottom: ${rest}` };
  return null;
}

/** What a line is, as far as the spacing between blocks is concerned. */
type LineKind =
  | { t: 'edge' }
  | { t: 'h'; level: number }
  | { t: 'li'; depth: number; h?: number }
  /** A line of a top-level HTML comment: `pre` when its body spans lines,
   *  `first` on the line it opens on, which tells two adjacent ones apart. */
  | { t: 'comment'; pre: boolean; first: boolean }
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

function addContextClasses(
  state: EditorState,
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
    // A heading inside a list item belongs to the list, as far as the
    // spacing between blocks goes.
    else if (classes.includes('cm-md-li')) {
      const indent = classes.map((c) => /^cm-md-indent-(\d)$/.exec(c)).find(Boolean);
      kind = {
        t: 'li',
        depth: indent ? Number(indent[1]) : 0,
        h: heading ? Number(heading[1]) : undefined,
      };
    } else if (heading) kind = { t: 'h', level: Number(heading[1]) };
    else if (classes.includes('cm-md-quote')) kind = { t: 'quote' };
    else if (classes.includes('cm-md-mermaid')) kind = { t: 'mermaid' };
    else if (classes.includes('cm-md-code')) kind = { t: 'code' };
    else if (classes.includes('cm-md-source')) kind = { t: 'table' };
    else if (classes.includes('cm-md-frontmatter')) kind = { t: 'frontmatter' };
    else if (classes.includes('cm-md-hr-line')) kind = { t: 'hr' };
    else if (MARKER_ONLY_LINE.test(line.text)) kind = { t: 'marker' };
    else if (classes.includes('cm-md-html-comment'))
      kind = {
        t: 'comment',
        pre: classes.includes('cm-md-html-comment-pre'),
        first: classes.includes('cm-md-html-comment-first'),
      };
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
      if (k.t === 'blank') {
        addLineClass(line.from, 'cm-md-blank');
        const prev = step(n, -1);
        const next = step(n, 1);
        const gap = blankGap(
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
        const prev = step(n, -1);
        const next = step(n, 1).kind;
        if (prev.kind.t !== 'quote') addLineClass(line.from, 'cm-md-quote-first');
        if (next.t !== 'quote') addLineClass(line.from, 'cm-md-quote-last');
      } else if (k.t === 'li') {
        const prev = step(n, -1).kind;
        const next = step(n, 1).kind;
        if (prev.t !== 'li') addLineClass(line.from, 'cm-md-li-first');
        // A list straight after a paragraph line, with no blank line between
        // (a list may interrupt a paragraph): the rendered view still puts
        // the paragraph gap there, which a blank line would otherwise draw.
        if (prev.t === 'text' && k.depth === 0 && !inContainer(state, step(n, -1).n))
          addLineClass(line.from, 'cm-md-li-after-text');
        if (next.t !== 'li') addLineClass(line.from, 'cm-md-li-last');
        // Into a nested list, or back out of one, at any depth.
        if (prev.t === 'li' && k.depth > prev.depth) addLineClass(line.from, 'cm-md-li-nest-in');
        if (prev.t === 'li' && k.depth < prev.depth) addLineClass(line.from, 'cm-md-li-after-nest');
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
