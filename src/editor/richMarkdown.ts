import {
  Annotation,
  type ChangeSet,
  EditorState,
  type Extension,
  type Line,
  Prec,
  type Range,
  RangeSet,
  StateEffect,
  StateField,
  type Text,
  Transaction,
  findClusterBreak,
} from '@codemirror/state';
import {
  type BlockWrapper,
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
import {
  ImageWidget,
  imageEdgeFlush,
  imageLayout,
  imageHtml,
  imageSpan,
  isReferenceImage,
  MARKER_GONE_LINE,
  referenceDefinitions,
  sibling,
} from './inlineImages';
import { emptyMargin, type IslandEdge, type RenderedIsland } from './htmlIslands';
import { createCommentMarkerRegex } from '../lib/comment-parser';
import { frontmatterKeys } from '../lib/frontmatter-keys';
import { elementStyle } from './inlineHtml';
import {
  codePadding,
  htmlElements,
  inlineTexts,
  inlineTextsAt,
  type InlineText,
} from './inlineText';
import { footnoteMark, isUndefinedReference, linkTail } from './linkRefs';
import { listNumbers } from './listNumbers';
import { renumberOnDelete } from './listRenumber';
import { markersIn } from './comments';
import { isBlank, leadingBlanks } from './blank';
import { frontmatterLines } from './frontmatter';
import { fenceLeads, isFenceMarkLine, itemsAround, type Lead } from './nestedBlocks';
import { nestedCodeKeys } from './nestedCodeKeys';
import { codeColumns, codeScroll, codeScrollWrapper, codeWidth } from './codeScroll';
import {
  COMMENT_OR_MARKER,
  commentVisibility,
  type HiddenComment,
  hiddenComments,
  inHiddenComment,
  isDefinition,
} from './hiddenComments';

export { setFocus, focusField };

/**
 * Obsidian-style live preview for the whole document. Everything below is a
 * decoration over the raw markdown buffer: the source bytes are never touched,
 * only how they are drawn. A construct reads as rendered prose until the
 * cursor reaches it, at which point the source shows so it can be edited: an
 * inline span (emphasis, code, a link) when the selection touches that span,
 * a block marker when the cursor is on its line. Block-level constructs (tables, Mermaid diagrams, lone images) are
 * decorated by their own state field in blockWidgets.ts; this file only
 * handles inline syntax, frontmatter, and focus tracking.
 */

// Syntax hidden until revealed: a heading's or quote's marker off the active
// line, every other mark while the selection does not touch its span.
const HIDDEN_INLINE_MARKS = new Set([
  'HeaderMark',
  'EmphasisMark',
  'CodeMark',
  'StrikethroughMark',
  'LinkMark',
  'QuoteMark',
]);

// Nodes whose whole range disappears while their span is not touched: a
// reference definition's title. A link's or image's URL, title and label go
// with its whole tail instead (linkTail), so the spaces between them do too.
const HIDDEN_INLINE_NODES = new Set(['URL', 'LinkTitle']);

/** The nodes a hidden tail (`](url "title")`, `][label]`) belongs to. */
const LINKS = new Set(['Link', 'Image']);

/**
 * The inline constructs whose syntax hides. Each one reveals its own marks
 * only while a selection touches it, so the rest of the line keeps its width
 * and does not reflow (Obsidian's live preview does the same). A hidden mark
 * belongs to its parent node; an escape is its own span.
 */
export const INLINE_SPANS = new Set([
  'StrongEmphasis',
  'Emphasis',
  'Strikethrough',
  'InlineCode',
  'Link',
  'Image',
  'Autolink',
  // A reference definition, `[ref]: https://x "Title"`: its colon and title.
  'LinkReference',
  'Escape',
]);

/** The inline marks that hide per span (heading and quote marks reveal with
 *  their line instead). */
const SPAN_MARKS = new Set(['EmphasisMark', 'CodeMark', 'StrikethroughMark', 'LinkMark']);

/**
 * The span whose reveal shows `node`, for a node the decorations hide per
 * span (a mark, a link's URL, title or label, an escape), else null. Every
 * span this returns must be in INLINE_SPANS, or the caret rules that read
 * that set (touchedSpans, caretOffSpans) would miss it; a test checks.
 * Given `state`, a reference with no definition is no span: the reading
 * view draws it as plain text, so nothing of it hides.
 */
export function inlineMarkSpan(node: SyntaxNode, state?: EditorState): SyntaxNode | null {
  if (node.name === 'Escape') return node;
  let span: SyntaxNode | null = null;
  // Only the URL a link or image points to hides. One in its text (the parser
  // makes any address there a URL node too) is what the reader sees; a bare
  // URL on its own (an autolink) is content, and a definition's stays.
  if (node.name === 'URL' || node.name === 'LinkLabel')
    span = node.parent && LINKS.has(node.parent.name) && inTail(node) ? node.parent : null;
  else if (SPAN_MARKS.has(node.name) || node.name === 'LinkTitle') span = node.parent;
  if (span && state && isUndefinedReference(state, span)) return null;
  return span;
}

/** Whether `node`, a child of a link or image, sits after its text. */
function inTail(node: SyntaxNode): boolean {
  const tail = node.parent && linkTail(node.parent);
  return !!tail && node.from >= tail.from;
}

/** Whether `node` sits in the tail of a link or image that has one, which
 *  hides and reveals as one range with it (see linkTail). */
function inLinkTail(state: EditorState, node: SyntaxNode): boolean {
  const link = node.parent;
  if (!link || !LINKS.has(link.name) || isUndefinedReference(state, link)) return false;
  return inTail(node);
}

type Span = { from: number; to: number };

/**
 * The tree the decorations are drawn from. The parse only advances in idle
 * time, so right after mount the stored tree (syntaxTree) can stop partway
 * through the document; this asks the parser to cover it, as far as 100ms
 * allows. The reveal set reads the same tree, or a span past the stored
 * tree's end would be hidden by the decorations and never revealed. The
 * work is kept by the parse context, so a second call on the same state
 * returns at once.
 */
function richTree(state: EditorState): Tree {
  return ensureSyntaxTree(state, state.doc.length, 100) ?? syntaxTree(state);
}

/** A revealed span: its range and its node's name, so a span held through
 *  a change shows only while the parse still has that kind of node there. */
type RevealSpan = Span & { name: string };
const spanKey = (s: RevealSpan) => `${s.name}@${s.from}:${s.to}`;

/**
 * The inline spans a selection range touches: a caret inside one or on
 * either edge (so Backspace right after a closing `**` sees the marks it
 * deletes), or a non-empty range that overlaps one. A caret in bold inside
 * a link touches both. Keyed by `spanKey`, so a select-all over thousands
 * of spans stays linear.
 */
function touchedSpans(state: EditorState, tree: Tree, out: Map<string, RevealSpan>): void {
  for (const r of state.selection.ranges) {
    tree.iterate({
      from: r.from,
      to: r.to,
      enter: (n) => {
        if (!isSpanNode(state, n.node)) return;
        if (hasAncestor(n.node, VERBATIM_PARENTS)) return false;
        if (isUndefinedReference(state, n.node)) return;
        // A range that starts right after a drawn image (or the badge link
        // around one) touches it too: the spaces hidden after an image are
        // selected from there, and must show before they are deleted.
        const meets = !r.empty && n.to === r.from && isImageRun(state, n.node);
        const touch = r.empty
          ? n.from <= r.from && r.from <= n.to
          : (n.from < r.to && n.to > r.from) || meets;
        if (touch) {
          const span = { from: n.from, to: n.to, name: n.name };
          out.set(spanKey(span), span);
        }
      },
    });
    // Text drawn another way: the spaces that collapse, a reference's own.
    for (const t of inlineTextsAt(inlineTexts(state, tree), r.from, r.to))
      if (r.empty || (t.from < r.to && t.to > r.from)) out.set(spanKey(t), t);
    for (const e of htmlElements(state, tree))
      if (r.empty ? e.from <= r.from && r.from <= e.to : e.from < r.to && e.to > r.from)
        out.set(spanKey(e), e);
    // A comment the reading view hides is touched as a span is: a caret on
    // either edge of what is hidden, or anywhere on the lines a comment of
    // its own takes.
    for (const h of hiddenComments(state, tree)) {
      const s = h.span;
      if (r.empty ? s.from <= r.from && r.from <= s.to : s.from < r.to && s.to > r.from) {
        const span = hiddenSpan(h);
        out.set(spanKey(span), span);
      }
    }
  }
}

/** A hidden comment as a revealed span: its own range, not the space hidden
 *  with it, which a character typed beside it changes while the comment
 *  stays (a pinned span must keep its key, see revealField). */
const hiddenSpan = (h: HiddenComment): RevealSpan => ({
  from: h.from,
  to: h.to,
  name: 'HiddenComment',
});

/** The first of `items`, in order of `key`, whose key is past `at`. */
function firstPast<T>(items: readonly T[], key: (item: T) => number, at: number): number {
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (key(items[mid]) <= at) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** The last of `spans` (in order, apart) that starts at or before `pos`: the
 *  only one that can hold it. */
const lastFrom = <T extends Span>(spans: readonly T[], pos: number): T | undefined =>
  spans[firstPast(spans, (s) => s.from, pos) - 1];

/** The comments of `hidden` (in order) that lie within `from`..`to`, or with
 *  `overlapping` that reach into it: found by a binary search, as every
 *  comment node asks. */
function commentsIn(
  hidden: readonly HiddenComment[],
  from: number,
  to: number,
  overlapping = false,
): HiddenComment[] {
  let lo = 0;
  let hi = hidden.length;
  // Comments never overlap, so those ending after `from` are a suffix.
  const before = (h: HiddenComment) => (overlapping ? h.to <= from : h.from < from);
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (before(hidden[mid])) lo = mid + 1;
    else hi = mid;
  }
  const out: HiddenComment[] = [];
  for (let i = lo; i < hidden.length && hidden[i].from < to; i++)
    if (overlapping || hidden[i].to <= to) out.push(hidden[i]);
  return out;
}

/** The hidden comments the decorations hide in `state`: those not revealed. */
function unrevealedComments(
  state: EditorState,
  tree: Tree,
  revealed: ReadonlyMap<string, RevealSpan>,
): HiddenComment[] {
  return hiddenComments(state, tree).filter((h) => !revealed.has(spanKey(hiddenSpan(h))));
}

/**
 * Holds the reveal still where following the selection would move text
 * under the reader. `pinned` is the spans that stay revealed: those revealed
 * before an edit (typing right after `**bold**` puts the caret past the
 * span, and the marks vanishing on the first keystroke would jump the word)
 * or before a mouse selection began (marks appearing mid-drag would move the
 * text under the pointer, and the selection would end at the wrong
 * offset). `drag` and `compose` freeze the set: while a mouse selection is
 * in progress or an input method is composing, only `pinned` shows.
 * `placed` is whether the press that began `drag` has put its selection yet.
 * `quiet` reveals no inline span at all: the caret edit mode opens with
 * (LiveEditor) sets it, so entering never draws syntax, and the reader's
 * first selection move or edit ends it.
 */
interface RevealState {
  pinned: readonly RevealSpan[] | null;
  drag: boolean;
  placed: boolean;
  compose: boolean;
  quiet: boolean;
}

/**
 * Starts or ends a freeze of the reveal set, or quiet entry (see
 * RevealState). `reset` drops the pinned spans as the freeze ends: a stale
 * composition found on a selection move.
 */
export const setRevealFreeze = StateEffect.define<{
  drag?: boolean;
  compose?: boolean;
  quiet?: boolean;
  reset?: boolean;
}>();

/** The inline spans whose marks show in `state`, keyed by `spanKey`: the
 *  pinned ones, plus, unless frozen, those the selection touches. None
 *  while unfocused or quiet. */
export function revealedSpans(
  state: EditorState,
  tree: Tree = richTree(state),
): Map<string, RevealSpan> {
  const out = new Map<string, RevealSpan>();
  if (!state.field(focusField, false)) return out;
  const v = state.field(revealField, false);
  if (v?.quiet) return out;
  if (!v || !(v.drag || v.compose)) touchedSpans(state, tree, out);
  for (const s of v?.pinned ?? []) out.set(spanKey(s), s);
  return out;
}

/**
 * Pinned spans through a change. A span the change replaces text in is
 * dropped (a sync rewriting the line, a deletion into its marks), and so is
 * one no longer on a line the selection is on (Enter, or a sync that put a
 * line break before the caret). Text typed at either edge stays outside.
 * While an input method composes, its replacements land inside the span
 * (each new candidate replaces the last), so a span is only mapped: the
 * decorations show it only if the new parse still has a node of its kind
 * at the mapped range (spanKey), which is the re-check.
 */
function mapPins(spans: readonly RevealSpan[], tr: Transaction, composing: boolean): RevealSpan[] {
  const replaced: Span[] = [];
  tr.changes.iterChangedRanges((fromA, toA) => {
    if (toA > fromA) replaced.push({ from: fromA, to: toA });
  });
  const doc = tr.newDoc;
  const lines = tr.newSelection.ranges.map((r) => ({
    from: doc.lineAt(r.from).from,
    to: doc.lineAt(r.to).to,
  }));
  return spans
    .filter((s) => composing || !replaced.some((r) => r.from < s.to && r.to > s.from))
    .map((s) => ({
      name: s.name,
      from: tr.changes.mapPos(s.from, 1),
      to: tr.changes.mapPos(s.to, -1),
    }))
    .filter((s) => s.from < s.to && lines.some((l) => s.from <= l.to && s.to >= l.from));
}

export const revealField = StateField.define<RevealState>({
  create: () => ({ pinned: null, drag: false, placed: false, compose: false, quiet: false }),
  update(value, tr) {
    let { drag, placed, compose, quiet } = value;
    let focusChanged = false;
    let reset = false;
    for (const e of tr.effects) {
      if (e.is(setRevealFreeze)) {
        if (e.value.drag !== undefined) [drag, placed] = [e.value.drag, false];
        if (e.value.compose !== undefined) compose = e.value.compose;
        if (e.value.quiet !== undefined) quiet = e.value.quiet;
        if (e.value.reset) reset = true;
      }
      if (e.is(setFocus)) focusChanged = true;
    }
    // CodeMirror tags an input method's edits; that is what starts a
    // composition's freeze (revealGuard ends a stale one). Focus moving in
    // or out ends one too.
    if (tr.isUserEvent('input.type.compose')) compose = true;
    else if (focusChanged) compose = false;
    // A click or tap ends a composition in every browser, whatever the
    // view still reports (an EditContext can lose compositionend). Only
    // the flag: what follows is the click's own business.
    else if (tr.isUserEvent('select.pointer')) compose = false;
    // A selection the keyboard moved, or an edit, means the mouse selection
    // is over even if its release never arrived (see revealGuard). Not before
    // the press has put its own selection: where it also brings the focus back
    // to the editor, WebKit moves the caret there first, and CodeMirror reports
    // that as any other move.
    if (tr.isUserEvent('select.pointer')) placed = true;
    else if (
      drag &&
      ((tr.isUserEvent('select') && placed) || tr.isUserEvent('input') || tr.isUserEvent('delete'))
    )
      drag = false;
    // Quiet entry lasts until the reader moves the selection or edits.
    const byUser = tr.annotation(Transaction.userEvent) !== undefined;
    if (quiet && byUser && (tr.selection || tr.docChanged)) quiet = false;

    const wasFrozen = value.drag || value.compose;
    const frozen = drag || compose;
    const edit = tr.docChanged && (tr.isUserEvent('input') || tr.isUserEvent('delete'));
    let pinned: readonly RevealSpan[] | null;
    // A stale composition's reset leaves a mouse selection's freeze alone.
    if (focusChanged || (reset && !drag)) pinned = null;
    // A mouse selection that ends shows what it now touches, once.
    else if (value.drag && !drag && !compose) pinned = null;
    // Entering a freeze, or an edit: what was revealed stays revealed.
    else if (frozen && !wasFrozen) pinned = [...revealedSpans(tr.startState).values()];
    else if (frozen || edit)
      pinned = wasFrozen ? (value.pinned ?? []) : [...revealedSpans(tr.startState).values()];
    // A selection moved by a click, an arrow or a command: follow it.
    else if (tr.selection) pinned = null;
    else pinned = value.pinned;
    if (pinned && tr.docChanged)
      pinned = mapPins(pinned, tr, compose || tr.isUserEvent('input.type.compose'));
    if (pinned && pinned.length === 0) pinned = null;
    if (
      pinned === value.pinned &&
      drag === value.drag &&
      placed === value.placed &&
      compose === value.compose &&
      quiet === value.quiet
    )
      return value;
    return { pinned, drag, placed, compose, quiet };
  },
});

/** The character a plain Backspace or Delete would remove at a caret, or
 *  null for a selection or at the document's edge. */
function deletionTarget(state: EditorState, forward: boolean): Span | null {
  const sel = state.selection;
  if (sel.ranges.length > 1 || !sel.main.empty) return null;
  const head = sel.main.head;
  const line = state.doc.lineAt(head);
  if (forward) {
    if (head >= line.to) return null;
    return { from: head, to: line.from + findClusterBreak(line.text, head - line.from) };
  }
  if (head <= line.from) return null;
  return { from: line.from + findClusterBreak(line.text, head - line.from, false), to: head };
}

/** Whether `line` is the frontmatter's fence line, or holds a code block's
 *  (a list item can open with one). */
export function isFenceLine(state: EditorState, line: Line): boolean {
  const fm = frontmatterLines(state.doc);
  if (fm && line.number <= fm.to) return line.number === fm.from || line.number === fm.to;
  let fence = false;
  richTree(state).iterate({
    from: line.from,
    to: line.to,
    enter: (n) => {
      if (n.name === 'CodeMark' && n.node.parent?.name === 'FencedCode' && n.from >= line.from)
        fence = true;
      return !fence;
    },
  });
  return fence;
}

/** Whether `line` is a horizontal rule's, which shows its source with the
 *  caret on it. */
export function isRuleLine(state: EditorState, line: Line): boolean {
  const at = line.from + /^[ \t>]*/.exec(line.text)![0].length;
  return richTree(state).resolveInner(at, 1).name === 'HorizontalRule';
}

/** Whether a delete from the caret would take part of a fence line, or join
 *  the caret's line onto one. */
function deletesFence(state: EditorState, way: 'back' | 'forward'): boolean {
  const { head } = state.selection.main;
  const line = state.doc.lineAt(head);
  if (isFenceLine(state, line)) return true;
  if (way === 'back')
    return (
      head === line.from && line.number > 1 && isFenceLine(state, state.doc.line(line.number - 1))
    );
  return (
    head === line.to &&
    line.number < state.doc.lines &&
    isFenceLine(state, state.doc.line(line.number + 1))
  );
}

/** Marks the caret move that stood in for a delete at a hidden fence, so a
 *  held key stops there (RevealGuard). */
const stoppedAtFence = Annotation.define<boolean>();

/**
 * A deletion from a caret that would change a hidden fence line (Backspace,
 * or a word or line delete, in text straight below it; a forward one straight
 * above; either from inside the block while quiet entry hides it) goes to the
 * fence instead, which shows it, as keepHiddenComments does for a comment.
 */
const keepHiddenFences = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged || !tr.isUserEvent('delete') || tr.effects.length) return tr;
  const { startState: start } = tr;
  const { main, ranges } = start.selection;
  if (ranges.length > 1 || !main.empty) return tr;
  const { head } = main;
  const { doc } = start;
  const focused = start.field(focusField) && !start.field(revealField).quiet;
  // Each fence line, and where its mark starts, past any indent.
  const fences: { line: Line; mark: number }[] = [];
  const add = (from: number, to: number, marks: number[]) => {
    if (focused && head >= from && head <= to) return;
    fences.push(...marks.map((mark) => ({ line: doc.lineAt(mark), mark })));
  };
  const fm = frontmatterLines(doc);
  if (fm) add(0, doc.line(fm.to).to, [0, doc.line(fm.to).from]);
  tr.changes.iterChangedRanges((fromA, toA) => {
    richTree(start).iterate({
      // Whole lines: an indented fence starts past its line's start.
      from: doc.lineAt(fromA).from,
      to: doc.lineAt(toA).to,
      enter: (n) => {
        if (n.name !== 'FencedCode') return;
        add(
          n.from,
          n.to,
          n.node.getChildren('CodeMark').map((m) => m.from),
        );
        return false;
      },
    });
  });
  const hit = fences.find(
    ({ line }) => tr.newDoc.lineAt(tr.changes.mapPos(line.from, 1)).text !== line.text,
  );
  if (!hit) return tr;
  return {
    selection: { anchor: head > hit.mark ? hit.line.to : hit.mark },
    annotations: stoppedAtFence.of(true),
    scrollIntoView: true,
    userEvent: 'select',
  };
});

const covers = (outer: Span, inner: Span) => outer.from <= inner.from && inner.to <= outer.to;

/** The part of a code span that is drawn: inside its backticks, and the
 *  space that hides with them. */
function codeText(state: EditorState, code: SyntaxNode): Span {
  const pad = codePadding(state, code);
  return { from: code.firstChild!.to + pad, to: code.lastChild!.from - pad };
}

/** Whether `range` lies in the spaces that make a line indented code, hidden
 *  on a slab the caret is not in. */
function inCodeIndent(state: EditorState, tree: Tree, range: Span): boolean {
  const line = state.doc.lineAt(range.from);
  let n: SyntaxNode | null = tree.resolveInner(line.to, -1);
  while (n && n.name !== 'CodeBlock') n = n.parent;
  if (!n) return false;
  // Code that opens a list item is source (CodeBlock, below).
  if (/[^ \t>]/.test(state.sliceDoc(state.doc.lineAt(n.from).from, n.from))) return false;
  const text = n.getChildren('CodeText').find((t) => t.from >= line.from && t.from <= line.to);
  return !!text && range.to <= text.from;
}

/** Whether `range` lies in syntax the decorations hide per span. */
function hidesInline(state: EditorState, range: Span): boolean {
  const tree = richTree(state);
  const hidden = unrevealedComments(state, tree, revealedSpans(state, tree));
  if (inHiddenComment(hidden, range.from, range.to)) return true;
  if (inlineTextsAt(inlineTexts(state, tree), range.from, range.to).some((t) => covers(t, range)))
    return true;
  if (htmlElements(state, tree).some((e) => e.tags.some((t) => covers(t, range)))) return true;
  if (inCodeIndent(state, tree, range)) return true;
  for (let n: SyntaxNode | null = tree.resolveInner(range.from, 1); n; n = n.parent) {
    if (n.from > range.from || n.to < range.to) continue;
    // A drawn image hides all of its source, its alt text included.
    if (drawnImage(state, n, tree)) {
      const img = imageSpan(state, n)!;
      if (img.from <= range.from && range.to <= img.to) return true;
    }
    // The space between a link's URL and its title is no node of its own.
    // (An image is drawn whole, above, or is source.)
    if (n.name === 'Link' && !hasAncestor(n, SOURCE_PARENTS)) {
      const tail = isUndefinedReference(state, n) ? null : linkTail(n);
      if (tail && range.from >= tail.from) return true;
    }
    if (n.name === 'InlineCode' && !hasAncestor(n, SOURCE_PARENTS)) {
      const text = codeText(state, n);
      if (range.from < text.from || range.to > text.to) return true;
    }
    if (!inlineMarkSpan(n, state) || hasAncestor(n, SOURCE_PARENTS)) continue;
    // An escape hides only its backslash.
    if (n.name === 'Escape') return range.from === n.from;
    return true;
  }
  return false;
}

/**
 * Freezes the reveal set for the length of a mouse selection, from the
 * press in the editor to its end, and ends a stale composition freeze.
 *
 * The end of a mouse selection is its release, handled on the window after
 * CodeMirror's own mouseup, which places the selection's end on the layout
 * the reader saw. Some presses never get one (a drag of the selected text,
 * a Ctrl+click that opens the context menu), so a drag, a drop, a cancelled
 * pointer, the context menu, any key, a move with no button held or the
 * window losing focus ends it too, and so does a selection the keyboard
 * moves (revealField). One set of window listeners per view, installed by
 * the first press and removed on every ending and when the view goes.
 *
 * A composition's freeze starts with CodeMirror's compose edits
 * (revealField). Its end is read from CodeMirror too, not from
 * compositionend, which Safari can leave out and which an EditContext
 * delivers elsewhere: the first selection move or edit while the view is
 * not composing ends it.
 */
class RevealGuard {
  private cleanup: (() => void) | null = null;
  private pending = false;
  private reset = false;
  private atFence = false;
  private readonly view: EditorView;
  constructor(view: EditorView) {
    this.view = view;
  }

  /** Ends a mouse selection's freeze, if one is on, and its listeners. */
  finish = (): false => {
    this.cleanup?.();
    this.cleanup = null;
    const { view } = this;
    if (view.dom.isConnected && view.state.field(revealField).drag)
      view.dispatch({ effects: setRevealFreeze.of({ drag: false }) });
    return false;
  };

  start() {
    this.view.dispatch({ effects: setRevealFreeze.of({ drag: true }) });
    if (this.cleanup) return;
    const finish = this.finish;
    const move = (e: MouseEvent) => {
      if (e.buttons === 0) finish();
    };
    const capture = ['keydown', 'contextmenu', 'dragstart', 'dragend', 'drop', 'pointercancel'];
    // Bubble phase on the window: after CodeMirror's own mouseup.
    window.addEventListener('mouseup', finish);
    window.addEventListener('blur', finish);
    window.addEventListener('mousemove', move);
    for (const type of capture) window.addEventListener(type, finish, true);
    this.cleanup = () => {
      window.removeEventListener('mouseup', finish);
      window.removeEventListener('blur', finish);
      window.removeEventListener('mousemove', move);
      for (const type of capture) window.removeEventListener(type, finish, true);
    };
  }

  /**
   * A key ends a stuck mouse selection, and quiet entry, before its own
   * command runs, so a Delete or Backspace never takes syntax the reader
   * cannot see. One that would take a hidden character (Backspace right
   * after a link's hidden `[`) only reveals, and the reader presses it
   * again; one that takes a visible character is left to its own edit,
   * which ends quiet in the same transaction (revealing in the keydown as
   * well made WebKit read its caret back one place early).
   */
  key = (e: KeyboardEvent): boolean => {
    this.finish();
    const { view } = this;
    // A held delete key stops at a hidden comment's edge, where the first
    // press left it (stepToHidden, or keepHiddenComments): the repeats would
    // take the comment, or the quote mark or line break beside one that
    // opens or ends its line, before the reader sees what they are deleting.
    // Moving away from the comment goes on, and so does a fresh press.
    const way = deleteWay(e);
    if (e.repeat && way && view.dom.isConnected) {
      const { main, ranges } = view.state.selection;
      const line = view.state.doc.lineAt(main.head);
      const opensLine = /^[\s>]*$/.test(view.state.sliceDoc(line.from, main.head));
      const endsLine = !view.state.sliceDoc(main.head, line.to).trim();
      const at = main.head;
      if (
        ranges.length === 1 &&
        main.empty &&
        hiddenComments(view.state).some((h) =>
          way === 'back'
            ? h.to === at || (h.from === at && opensLine)
            : h.from === at || (h.to === at && endsLine),
        )
      )
        return true;
      // The same at a fence, when keepHiddenFences stopped this hold there.
      if (this.atFence) return true;
    } else if (!e.repeat) this.atFence = false;
    if (!view.dom.isConnected || !view.state.field(revealField).quiet) return false;
    // A modifier on its own at a hidden comment's edge is the start of a key,
    // not one: ending quiet on it would show the comment the key that follows
    // (Option, then Delete) takes, too late for the reader to see it.
    const { main } = view.state.selection;
    const atComment = (h: HiddenComment) => h.span.from <= main.head && main.head <= h.span.to;
    const single = view.state.selection.ranges.length === 1 && main.empty;
    const comments = single ? hiddenComments(view.state).filter(atComment) : [];
    const byFence = (d: 'back' | 'forward') => single && deletesFence(view.state, d);
    if (MODIFIER_KEYS.has(e.key) && (comments.length || byFence('back') || byFence('forward')))
      return false;
    // Nor on a delete that would take part of a fence quiet entry hides:
    // keepHiddenFences, which goes by what shows, moves the caret to it.
    // Where the key does nothing there, the fence it stopped at still shows.
    if (way && byFence(way)) {
      setTimeout(() => {
        if (view.dom.isConnected && view.state.field(revealField).quiet)
          view.dispatch({ effects: setRevealFreeze.of({ quiet: false }) });
      });
      return false;
    }
    const charWay = charDeleteWay(e);
    const del = charWay !== null;
    const target = del ? deletionTarget(view.state, charWay === 'forward') : null;
    const gaps = view.plugin(richPlugin)?.imageGaps ?? [];
    // A Delete into the spaces hidden after an image only reveals; a
    // Backspace past them is deleteMarker's, which moves to the image.
    const inGap =
      charWay === 'forward' &&
      !!target &&
      gaps.some((g) => g.from <= target.from && target.to <= g.to);
    if (del && target && !inGap && !hidesInline(view.state, target)) return false;
    view.dispatch({ effects: setRevealFreeze.of({ quiet: false }) });
    if (del) return target !== null;
    // A word or line delete toward a comment quiet entry kept hidden only
    // reveals it: ending quiet shows it, and keepHiddenComments, which goes
    // by what shows, would let the delete take it.
    return comments.some(
      (h) =>
        (way === 'back' && main.head > h.span.from) || (way === 'forward' && main.head < h.span.to),
    );
  };

  update(u: ViewUpdate) {
    const v = u.state.field(revealField);
    if (u.transactions.some((tr) => tr.annotation(stoppedAtFence))) this.atFence = true;
    // However the drag ended (a keyboard selection, an edit), its window
    // listeners go with it.
    if (!v.drag && this.cleanup) {
      this.cleanup();
      this.cleanup = null;
    }
    if (!v.compose || !(u.selectionSet || u.docChanged)) return;
    if (u.view.composing || u.view.compositionStarted) return;
    if (u.transactions.some((tr) => tr.isUserEvent('input.type.compose'))) return;
    // A selection move with no edit lets go of what the composition held,
    // as any other selection move does; an edit keeps it, as typing does.
    if (!u.docChanged) this.reset = true;
    if (this.pending) return;
    this.pending = true;
    queueMicrotask(() => {
      const reset = this.reset;
      this.pending = false;
      this.reset = false;
      const { view } = this;
      if (!view.dom.isConnected || view.composing || view.compositionStarted) return;
      if (view.state.field(revealField).compose)
        view.dispatch({ effects: setRevealFreeze.of({ compose: false, reset }) });
    });
  }

  destroy() {
    this.cleanup?.();
    this.cleanup = null;
  }
}

const MODIFIER_KEYS = new Set(['Alt', 'AltGraph', 'Control', 'Meta', 'Shift', 'OS', 'Fn']);

const MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.userAgent);

/** The letter a key with modifiers runs a command by, as CodeMirror's
 *  keymap reads it: the character typed, or the key's place when Option has
 *  turned a Mac's letter into another character. */
function keyLetter(e: KeyboardEvent): string | null {
  if (/^[a-z]$/i.test(e.key)) return e.key.toLowerCase();
  if (e.key.length === 1 && e.key.charCodeAt(0) > 127)
    return /^Key([A-Z])$/.exec(e.code)?.[1].toLowerCase() ?? null;
  return null;
}

/** Which way a key deletes from a caret under the editor's keymap
 *  (@codemirror/commands' standard and, on a Mac, Emacs-style bindings;
 *  Mod-Shift-k, its line delete, is the app's link command): back,
 *  forward, or not at all. */
function deleteWay(e: KeyboardEvent): 'back' | 'forward' | null {
  if (e.key === 'Backspace') return 'back';
  if (e.key === 'Delete') return 'forward';
  const letter = keyLetter(e);
  if (!MAC || !e.ctrlKey || e.metaKey) return null;
  if (letter === 'h') return 'back';
  if (!e.altKey && (letter === 'd' || letter === 'k')) return 'forward';
  return null;
}

/** Which way a key deletes one character: Backspace and Delete, and a
 *  Mac's Ctrl+H and Ctrl+D. */
function charDeleteWay(e: KeyboardEvent): 'back' | 'forward' | null {
  if (!(e.ctrlKey || e.metaKey || e.altKey)) {
    if (e.key === 'Backspace') return 'back';
    if (e.key === 'Delete') return 'forward';
    return null;
  }
  if (!MAC || !e.ctrlKey || e.metaKey || e.altKey) return null;
  const letter = keyLetter(e);
  return letter === 'h' ? 'back' : letter === 'd' ? 'forward' : null;
}

// Highest precedence so a key ends a stuck freeze before a command
// (Backspace after a closing `**`) acts on a span whose marks are hidden.
const revealGuard = Prec.highest(
  ViewPlugin.fromClass(RevealGuard, {
    eventHandlers: {
      mousedown(e) {
        if (e.button === 0) this.start();
        return false;
      },
      dragstart() {
        return this.finish();
      },
      dragend() {
        return this.finish();
      },
      drop() {
        return this.finish();
      },
      pointercancel() {
        return this.finish();
      },
      contextmenu() {
        return this.finish();
      },
      keydown(e) {
        return this.key(e);
      },
    },
  }),
);

/**
 * A deletion from a caret (a word or line delete, or Backspace while the
 * reveal is frozen) that would take any of a comment the reader cannot see
 * goes to the comment instead, which shows it: the reader deletes it, if
 * they mean to, once they can see it. A selection shows the comments it
 * covers, so deleting one is left alone.
 */
const keepHiddenComments = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged || !tr.isUserEvent('delete') || tr.effects.length) return tr;
  const start = tr.startState;
  // One caret: with several, moving one would drop the others.
  if (start.selection.ranges.length > 1 || !start.selection.main.empty) return tr;
  if (!hiddenComments(start).length) return tr;
  const tree = richTree(start);
  const hidden = unrevealedComments(start, tree, revealedSpans(start, tree));
  // The comment nearest the caret, the first the delete reaches.
  const head = start.selection.main.head;
  const away = (h: HiddenComment) => (head <= h.from ? h.from - head : Math.max(0, head - h.to));
  let hit: HiddenComment | undefined;
  tr.changes.iterChangedRanges((fromA, toA) => {
    if (toA > fromA)
      for (const h of commentsIn(hidden, fromA, toA, true))
        if (!hit || away(h) < away(hit)) hit = h;
  });
  if (!hit) return tr;
  return {
    selection: { anchor: head <= hit.from ? hit.from : hit.to },
    scrollIntoView: true,
    userEvent: 'select',
  };
});

/** The effect that starts quiet entry (see RevealState), for the caret
 *  edit mode opens with (LiveEditor). */
export const quietReveal = (): StateEffect<unknown> => setRevealFreeze.of({ quiet: true });

/**
 * The inline spans that start or end on `line`, or cover it, whose marks hide
 * while untouched. Spans inside a table or a code or HTML block are drawn
 * verbatim and left out.
 */
export function inlineSpansOn(state: EditorState, line: Line): Array<{ from: number; to: number }> {
  const spans: Array<{ from: number; to: number }> = [];
  const tree = ensureSyntaxTree(state, line.to, 50) ?? syntaxTree(state);
  tree.iterate({
    from: line.from,
    to: line.to,
    enter: (n) => {
      if (!isSpanNode(state, n.node)) return;
      if (hasAncestor(n.node, VERBATIM_PARENTS)) return false;
      if (isUndefinedReference(state, n.node)) return;
      spans.push({ from: n.from, to: n.to });
    },
  });
  for (const { from, to } of inlineTextsAt(inlineTexts(state, tree), line.from, line.to))
    spans.push({ from, to });
  for (const { from, to } of htmlElements(state, tree))
    if (from <= line.to && to >= line.from) spans.push({ from, to });
  return spans;
}

/**
 * The first position on `line`, from `from` on, that is visible text: past
 * the hidden marks that open the spans starting there (`[`, `**`, a
 * backtick, an escape's backslash, nested ones in turn). A caret that has
 * to land on a span (a line that is one link) goes here rather than on a
 * hidden mark, so a Delete takes a visible character.
 */
export function visibleTextStart(state: EditorState, line: Line, from = line.from): number {
  const tree = ensureSyntaxTree(state, line.to, 50) ?? syntaxTree(state);
  let pos = from;
  for (;;) {
    let next = pos;
    for (const t of inlineTextsAt(inlineTexts(state, tree), pos, pos))
      if (t.from === pos && !t.text) next = t.to;
    for (const e of htmlElements(state, tree))
      for (const t of e.tags) if (t.from === pos && e.tag !== 'br') next = t.to;
    // A drawn image is hidden whole, alt text and all: past its end.
    for (let n: SyntaxNode | null = tree.resolveInner(pos, 1); n; n = n.parent) {
      const img = drawnImage(state, n, tree) && imageSpan(state, n);
      if (!img || img.from !== pos) continue;
      // A badge: on past the hidden end of the link it is the whole text of.
      // (A link that runs on to the next line: just past the image.)
      const link = badgeLink(state, n);
      next = link && link.to <= line.to ? link.to : img.to;
    }
    for (
      let n: SyntaxNode | null = next > pos ? null : tree.resolveInner(pos, 1);
      n;
      n = n.parent
    ) {
      if (n.from !== pos || n.to <= pos) continue;
      const span = inlineMarkSpan(n, state);
      if (span && span.from === pos && !hasAncestor(n, SOURCE_PARENTS)) {
        next =
          n.name === 'Escape'
            ? n.from + 1
            : n.name === 'CodeMark'
              ? codeText(state, span).from
              : n.to;
        break;
      }
    }
    if (next === pos || next > line.to) return pos;
    pos = next;
  }
}

/**
 * The first caret position on `line`, from `from` on, that touches no inline
 * span and is not inside a hidden atomic range, so a caret put there reveals
 * no inline syntax, the line keeps its width, and typing or pasting there is
 * not refused: a review marker (`<!-- @comment ... -->`) is atomic and its
 * filter rejects a change inside it. `atomic` adds the view's other atomic
 * ranges on the line; the markers are found here from the line's text.
 * Null when no such position comes before the line's end (a line that is
 * one bold phrase). The end itself does not count: on a hard-wrapped line it
 * sits inside the hidden join to the next line.
 */
export function caretOffSpans(
  state: EditorState,
  line: Line,
  from = line.from,
  atomic: readonly Span[] = [],
): number | null {
  const spans = inlineSpansOn(state, line);
  const hidden: Span[] = [...atomic];
  // The comment layer's markers, which leave out a code example's; without
  // the layer, every marker on the line.
  const markers = markersIn(state, line.from, line.to);
  if (markers) hidden.push(...markers);
  else {
    const re = createCommentMarkerRegex();
    for (let m = re.exec(line.text); m; m = re.exec(line.text))
      hidden.push({ from: line.from + m.index, to: line.from + m.index + m[0].length });
  }
  let pos = from;
  for (;;) {
    const hit = spans.find((s) => s.from <= pos && pos <= s.to);
    if (hit) {
      if (hit.to >= line.to) return null;
      pos = line.from + findClusterBreak(line.text, hit.to - line.from);
      continue;
    }
    const inside = hidden.find((r) => r.from < pos && pos < r.to);
    if (!inside) break;
    pos = inside.to;
  }
  return pos < line.to ? pos : null;
}

// A revealed table shows its source verbatim too: hiding a cell's inline
// marks would throw its columns out of line.
const VERBATIM_PARENTS = new Set(['FencedCode', 'CodeBlock', 'HTMLBlock', 'CommentBlock', 'Table']);

/**
 * Where inline marks show: verbatim blocks, and an image, which is drawn
 * whole (the checks for a drawn one come first) or left as source.
 */
const SOURCE_PARENTS = new Set([...VERBATIM_PARENTS, 'Image']);

function hasAncestor(node: SyntaxNode, names: Set<string>): boolean {
  for (let p = node.parent; p; p = p.parent) if (names.has(p.name)) return true;
  return false;
}

/** The link an image is the whole text of (a badge, `[![alt](src)](url)`),
 *  else null. */
function badgeLink(state: EditorState, image: SyntaxNode): SyntaxNode | null {
  const link = image.parent;
  const mark = (m: SyntaxNode | null, text: string) =>
    m?.name === 'LinkMark' && state.sliceDoc(m.from, m.to) === text;
  return link?.name === 'Link' && mark(image.prevSibling, '[') && mark(image.nextSibling, ']')
    ? link
    : null;
}

/** A drawn image, or a link whose whole text is one (a badge). */
function isImageRun(state: EditorState, node: SyntaxNode): boolean {
  if (imageSpan(state, node)) return true;
  const img = node.name === 'Link' ? node.getChild('Image') : null;
  return !!img && badgeLink(state, img) === node;
}

/**
 * A node whose syntax reveals per span: the inline constructs, and an HTML
 * `<img>` tag (inline, or a block that is only the tag), which the editor
 * draws as the image until the selection touches it (inlineImages.ts).
 */
function isSpanNode(state: EditorState, node: SyntaxNode): boolean {
  if (INLINE_SPANS.has(node.name)) return true;
  return (node.name === 'HTMLTag' || node.name === 'HTMLBlock') && imageSpan(state, node) !== null;
}

/**
 * The reading view's `<img>` for `node` when the editor draws it as an image
 * (a markdown image or an `<img>` tag the pipeline renders as one), else
 * null. `tree` is the parse `node` comes from.
 */
function drawnImage(state: EditorState, node: SyntaxNode, tree: Tree): string | null {
  const span = imageSpan(state, node);
  if (!span || hasAncestor(node, VERBATIM_PARENTS)) return null;
  // Drawn by a plugin, which may not replace a line break: an image whose
  // source runs over two lines (wrapped alt text, a tag set out over
  // several lines) stays source.
  if (state.doc.lineAt(span.from).number !== state.doc.lineAt(span.to).number) return null;
  let refs = '';
  if (isReferenceImage(state, node)) {
    refs = referenceDefinitions(state, tree);
    if (!refs) return null;
  }
  const filePath = state.facet(richContext).filePath;
  return imageHtml(state.sliceDoc(span.from, span.to), filePath, refs);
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
 * Around a list marker's gutter, an inline block, after which a line may
 * break: an item whose first word is too long for its row (a code span, an
 * address) would leave its marker on a row of its own. The rendered marker is
 * outside the text. A word joiner after it, with no wrapping between them
 * (.cm-md-gutter), keeps the two together. WebKit takes the joiner only as
 * text right beside the inline block, so where the marker is the document's
 * own text (the caret's line), whose joiner is the stylesheet's, only Chromium
 * does. Of two marks over one range CodeMirror nests the first inside the
 * second. Only where the first word could be too long for a row (LONG_WORD).
 */
const LONG_WORD = /^[ \t]*\S{16}/;
const gutterMark = Decoration.mark({ class: 'cm-md-gutter cm-md-gutter-source' });
function inGutter(marker: HTMLElement): HTMLElement {
  const gutter = document.createElement('span');
  gutter.className = 'cm-md-gutter';
  gutter.append(marker, '\u2060');
  return gutter;
}

/**
 * The list marker's gutter off the active line: the disc is drawn by CSS
 * (::before) so it can be sized and placed like the rendered view's list
 * marker. On the active line the source character is real text in the same
 * gutter (see the ListMark branch below), so the text never moves when the
 * caret arrives and the marker itself can be edited.
 */
class BulletWidget extends WidgetType {
  readonly joined: boolean;
  constructor(joined: boolean) {
    super();
    this.joined = joined;
  }
  toDOM() {
    const s = document.createElement('span');
    s.className = 'cm-md-bullet';
    s.setAttribute('aria-hidden', 'true');
    return this.joined ? inGutter(s) : s;
  }
  eq(other: BulletWidget) {
    return other.joined === this.joined;
  }
  ignoreEvent() {
    return false;
  }
}

/**
 * A list number off the active line, where the file's own is not the one the
 * reading view counts to (a gap, `1. 1. 1.`, `01.`, `1)`) or is held to a long
 * first word: the counted one, in the typed number's gutter, whose width is
 * fixed so the text beside it never moves. On the active line the file's number is real text there.
 */
class NumberWidget extends WidgetType {
  readonly text: string;
  readonly joined: boolean;
  constructor(text: string, joined: boolean) {
    super();
    this.text = text;
    this.joined = joined;
  }
  toDOM() {
    const s = document.createElement('span');
    s.className = 'cm-md-num';
    s.textContent = this.text;
    return this.joined ? inGutter(s) : s;
  }
  eq(other: NumberWidget) {
    return other.text === this.text && other.joined === this.joined;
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
 * Its zero-width space is no part of the file, so a selection's text leaves
 * the strut out by class (EDITOR_MARGIN_MARK_SELECTOR).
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

/** The character a reference stands for, or the one space a run is drawn as. */
class TextWidget extends WidgetType {
  readonly text: string;
  constructor(text: string) {
    super();
    this.text = text;
  }
  toDOM() {
    const s = document.createElement('span');
    s.textContent = this.text;
    return s;
  }
  eq(other: TextWidget) {
    return other.text === this.text;
  }
  ignoreEvent() {
    return false;
  }
}

/** A `<br>`. */
class BreakWidget extends WidgetType {
  readonly atEnd: boolean;
  constructor(atEnd: boolean) {
    super();
    this.atEnd = atEnd;
  }
  toDOM() {
    const s = document.createElement('span');
    s.append(document.createElement('br'));
    // With nothing after it a break makes no row: something to put on it.
    if (this.atEnd) s.className = 'cm-md-empty-row';
    return s;
  }
  eq(other: BreakWidget) {
    return other.atEnd === this.atEnd;
  }
  ignoreEvent() {
    return false;
  }
}

/**
 * What a `<br>` that ends at `pos` on `line` is drawn as. At the end of its
 * line, the line's own end is the break; with line breaks kept that end is
 * one more, so the row between the two is empty, unless the text ends there.
 */
function breakAt(state: EditorState, line: Line, pos: number): BreakWidget | null {
  if (!isBlank(line.text.slice(pos - line.from))) return new BreakWidget(false);
  if (!state.facet(richContext).keepLineBreaks) return null;
  return runsOn(state, line, pos) ? new BreakWidget(true) : null;
}

/** Whether the text at `pos` on `line` goes on in the line below. */
function runsOn(state: EditorState, line: Line, pos: number): boolean {
  if (line.number === state.doc.lines) return false;
  let n: SyntaxNode | null = richTree(state).resolveInner(pos, -1);
  while (n && !/^(Paragraph|Task|SetextHeading\d)$/.test(n.name)) n = n.parent;
  // (An underlined heading's text ends above its underline.)
  return !!n && blockTextEnd(state, n) > state.doc.line(line.number + 1).from;
}

/**
 * U+2028, a line separator, which text copied out of some notes apps has:
 * one that ends its line, or one with the spaces after it. Safari's engine
 * breaks the line at one. So with the line's own break after it the page has
 * an empty row there, which a line of its own in the editor has not, and the
 * spaces after one start a row, where the page draws none. (Not `$` for the
 * line's end: to it a separator is one too.)
 */
const SEPARATOR = /\u2028(?:(?=[ \t]*(?![^\n]))|([ \t]+))/g;
const separators = new WeakMap<Text, { at: number; to: number }[]>();

/** The separators of `doc` that need drawing: `to` is the end of the spaces
 *  after one inside its line, or `at` for one that ends it. */
function lineSeparators(doc: Text): { at: number; to: number }[] {
  let found = separators.get(doc);
  if (!found) {
    found = [...doc.toString().matchAll(SEPARATOR)].map((m) => ({
      at: m.index,
      to: m[1] ? m.index + m[0].length : m.index,
    }));
    separators.set(doc, found);
  }
  return found;
}
const emptyRow = Decoration.mark({ class: 'cm-md-empty-row' });
const separatorSpace = Decoration.mark({ class: 'cm-md-separator-space' });

const drawnText = (t: InlineText): Range<Decoration> =>
  Decoration.replace(t.text ? { widget: new TextWidget(t.text) } : {}).range(t.from, t.to);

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

export { frontmatterLines };

/** A line ending in a hard line break (two spaces, or a backslash). */
export const HARD_BREAK = / {2,}$|\\$/;

/** Marks the line the caret lands on as one a key just opened to type into
 *  (Enter, Shift+Enter); `afterBreak` when Shift+Enter made it. */
export const markOpenLine = StateEffect.define<{ afterBreak: boolean }>();

/** What a key that opened a line recorded: the change that puts back exactly
 *  what it replaced (comment markers included), the document it left, where
 *  the caret was before it, and where it was in that document: on the opened
 *  line, past the prefix the key wrote there. */
export interface OpenLineRecord {
  afterBreak: boolean;
  undo: ChangeSet;
  after: Text;
  before: number;
  caret: number;
}

/** Carries a record through undo and redo (blockGaps.ts, `openLineHistory`):
 *  a redo that brings back the line the key opened records it again. */
export const openLineRecord = StateEffect.define<OpenLineRecord>();

/** Whether `doc` is what the key left, or that with something typed where it
 *  left the caret, which a redo can bring back together with the key. */
function isAfterKey(doc: Text, { after, caret }: OpenLineRecord): boolean {
  const typed = doc.length - after.length;
  return (
    typed >= 0 &&
    doc.slice(0, caret).eq(after.slice(0, caret)) &&
    doc.slice(caret + typed).eq(after.slice(caret))
  );
}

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
          caret: head,
        };
      }
      if (e.is(openLineRecord)) {
        const { doc } = tr.state;
        const from = doc.lineAt(head).from;
        return isAfterKey(doc, e.value) && from === e.value.after.lineAt(e.value.caret).from
          ? { ...e.value, from }
          : null;
      }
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
  if (line.from !== mark.from || !isBlank(line.text)) return null;
  if (mark.afterBreak) {
    const prev = line.number > 1 ? doc.line(line.number - 1) : null;
    if (!prev || isBlank(prev.text) || !/ {2,}$/.test(prev.text)) return null;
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
  // A `>` past what the key wrote was text on the line it split, however much
  // it looks like the quote's own mark.
  if (state.sliceDoc(mark.caret, line.to).trim()) return null;
  return { changes: mark.undo, before: mark.before };
}

function lineClass(cls: string) {
  return Decoration.line({ class: cls });
}

export interface RichDecorations {
  decorations: DecorationSet;
  /** Marks that go around every other on their text: a curly quote's, which one
   *  inside another (a comment's highlight on some of it) would draw twice,
   *  and code's, whose size the highlight on it has. */
  outer: DecorationSet;
  /** The marker widgets (bullets, indents, margin marks): the caret steps
   *  over them and Backspace removes each whole, like the rendered marker
   *  they stand for. */
  atomic: DecorationSet;
  /** The revealed block markers on the active lines, for the marker keys. */
  blockMarks: BlockMark[];
  /** The spaces hidden after drawn images (atomic): Backspace from past one
   *  goes to the image rather than deleting what the reader cannot see. */
  imageGaps: Span[];
  /** The boxes around each fence's code lines (codeScroll.ts). */
  wrappers: RangeSet<BlockWrapper>;
  /** The room below the last line, a CSS length (addContextClasses). */
  pageEnd: string | null;
}

/**
 * The part of a paragraph's first line (or with `last`, its last line) that
 * can hold a curly quote as one element. A mark that covers only part of some
 * bold text, a link or code is drawn as two, and the quote with it, so it
 * stops short of one that runs over the line's end. When nothing is drawn
 * before (or after) such a piece, only a comment's marker say, the part is
 * inside it, past its hidden marks. `line` is where the first line ends, or
 * the last line's text starts.
 */
function glyphRange(
  state: EditorState,
  hidden: readonly HiddenComment[],
  paragraph: SyntaxNode,
  line: number,
  last: boolean,
): Span {
  const draws = (from: number, to: number) => {
    let at = from;
    let text = '';
    for (const h of commentsIn(hidden, from, to)) {
      text += state.sliceDoc(at, h.from);
      at = h.to;
    }
    return /\S/.test((text + state.sliceDoc(at, to)).replace(MARKERS, ''));
  };
  let { from, to } = paragraph;
  const lineEnd = state.doc.lineAt(line).to;
  let c = paragraph.firstChild;
  while (c) {
    if (c.to <= line) c = c.nextSibling;
    else if (c.from > line || (c.from === line && !(last && c.to === to && c.to > lineEnd))) break;
    else if (c.from === line && c.firstChild && !isUndefinedReference(state, c)) {
      // Code that closes on the next line, alone: inside its marks, as below.
      line = c.firstChild.to;
      to = (c.getChildren('LinkMark')[1] ?? c.lastChild)?.from ?? to;
      c = c.firstChild;
    } else {
      // Brackets around plain text are drawn as they are, not as a link.
      if (!isUndefinedReference(state, c)) {
        if (last ? draws(c.to, to) : draws(from, c.from))
          return last ? { from: c.to, to } : { from, to: c.from };
        from = c.firstChild?.to ?? from;
        to = (c.getChildren('LinkMark')[1] ?? c.lastChild)?.from ?? to;
      }
      c = c.firstChild;
    }
  }
  return last ? { from: line, to } : { from, to: line };
}

export function buildRichDecorations(view: EditorView): RichDecorations {
  const { state } = view;
  // Syntax is revealed at the cursor only while the editor is focused; an
  // unfocused document reads as pure prose.
  const focused = state.field(focusField);
  const active = focused ? selectionLines(state) : new Set<number>();
  // The caret edit mode opens with shows no fences, until the reader moves it.
  const { quiet } = state.field(revealField);

  const decos: Range<Decoration>[] = [];
  const atomic: Range<Decoration>[] = [];
  const blockMarks: BlockMark[] = [];
  // The boxes fenced code scrolls sideways in.
  const wrappers: Range<BlockWrapper>[] = [];
  // Images at a block's edge whose margin the gap takes over.
  const imageEdges: ImageEdge[] = [];
  const keptMargins = new Set<number>();
  // The hidden spaces after drawn images.
  const imageGaps: Span[] = [];
  let joined: Set<number> | null = null;
  // The lines of text the page's markers go to, past the image an item opens
  // with.
  const markerLines = new Set<number>();
  // The last line that ends in an image and a break (imageBreak).
  let brokenLine = 0;
  // Where the paragraphs start and end that a curly quote opens and closes,
  // and the mark that draws it on their text.
  const quoteOpens = new Map<number, Range<Decoration> | null>();
  const quoteCloses = new Map<number, Range<Decoration> | null>();
  const outer: Range<Decoration>[] = [];
  const quoteBeside = (side: 'open' | 'close', mark: Range<Decoration> | null, at: number) => {
    if (mark) outer.splice(outer.indexOf(mark), 1);
    decos.push(quoteGlyph(side).range(at));
  };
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
  // A block marker drawn in the margin, out of the line's flow (CSS). Alone on
  // its line, before the space that follows it is typed, it leaves the line
  // nothing to give it a height: a wrapper that stays in the flow does. (Of
  // two marks over one range CodeMirror nests the first inside the second.)
  const drawMarginMark = (from: number, to: number, cls: string) => {
    decos.push(Decoration.mark({ class: cls }).range(from, to));
    if (to === state.doc.lineAt(to).to)
      decos.push(Decoration.mark({ class: 'cm-md-mark-alone' }).range(from, to));
  };
  // Ranges swallowed by a block widget; nothing inside them gets decorated.
  // The widget's kind still matters to the lines around it (see kindOf).
  const replaced: Replaced[] = [];
  state.field(blockWidgetsField).between(0, state.doc.length, (from, to, value) => {
    const widget = value.spec.widget as { kind?: string; rendered?: RenderedIsland } | undefined;
    replaced.push({ from, to, kind: widget?.kind ?? 'block', island: widget?.rendered });
  });
  const inReplaced = (pos: number) => pos < (lastFrom(replaced, pos)?.to ?? 0);
  const htmlDrawnAt = (pos: number) => {
    const r = lastFrom(replaced, pos);
    return !!r?.island && pos < r.to;
  };
  const onActiveLine = (pos: number) => active.has(state.doc.lineAt(pos).number);
  // A quote's `>`. Off the caret's line it is hidden with the space after it.
  // On the caret's line the one that opens the line is real, editable text,
  // drawn in the margin (positioned out of the line's flow by CSS) so the
  // quote keeps its place; a later `>` on that line is left as it is.
  const drawQuoteMark = (from: number, to: number) => {
    if (from === to) return;
    if (!onActiveLine(from)) {
      const end = state.sliceDoc(to, to + 1) === ' ' ? to + 1 : to;
      decos.push(Decoration.replace({}).range(from, end));
    } else if (/^\s*$/.test(state.sliceDoc(state.doc.lineAt(from).from, from))) {
      const cls = `cm-md-mark-margin cm-md-mark-quote cm-md-mark-n${to - from}`;
      drawMarginMark(from, to, cls);
      addBlockMark({ from, to, end: hideMarkerSpace(to), kind: 'quote' });
    }
  };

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

  const lineStyles = new Map<number, string>();
  const addLineStyle = (pos: number, style: string) => {
    const from = state.doc.lineAt(pos).from;
    const had = lineStyles.get(from);
    lineStyles.set(from, had ? `${had}; ${style}` : style);
    // A line with no class of its own still needs its decoration.
    if (!lineDecos.has(from)) lineDecos.set(from, []);
  };
  // The list items each line of a quote in a list item is set in by, as its
  // margin; what is inside the quote counts its own from there.
  const insets = new Map<number, number>();
  const insetOf = (pos: number) => insets.get(state.doc.lineAt(pos).number) ?? 0;
  // The indents hidden at the start of nested code lines.
  // Backspace after one deletes from `out`, or all of it (deleteMarker).
  const hideLead = ({ from, to }: Lead, out = from) => {
    const deco = Decoration.replace({ out }).range(from, to);
    decos.push(deco);
    atomic.push(deco);
  };

  // A heading or a rule in a list item, on lines of its own, starts at the
  // item's text, whatever indent its source carries.
  const setIn = (node: SyntaxNode) => {
    const { items, quoted } = itemsAround(node);
    if (!items) return;
    // Backspace takes it out of its innermost item only: to where the text of
    // the item around that one starts.
    let item: SyntaxNode | null = node.parent;
    while (item && item.name !== 'ListItem') item = item.parent;
    item = item?.parent?.parent ?? null;
    const mark = item?.name === 'ListItem' ? item.getChild('ListMark') : null;
    const outer = mark ? mark.to + 1 - state.doc.lineAt(mark.from).from : 0;
    const hide = (line: Line, from: number, to: number) =>
      hideLead({ from, to }, line.from + outer < to ? Math.max(from, line.from + outer) : from);
    const end = state.doc.lineAt(node.to).number;
    for (let ln = state.doc.lineAt(node.from).number; ln <= end; ln++) {
      const line = state.doc.line(ln);
      const lead = /^((?:[ \t]*>)* ?)([ \t]*)/.exec(line.text)!;
      const text = line.from + lead[0].length;
      // The item's own line, set in by its classes.
      if (text < node.from) continue;
      if (quoted) {
        // Past the quote's rule, which stays where it is. A quote that is in
        // an item itself is set in as a whole.
        const inner = items - (insets.get(ln) ?? 0);
        if (inner > 0) addLineStyle(line.from, `--mdr-quote-item: ${inner}`);
        // (On the first line the indent is between marks, hidden with them.)
        if (line.from > node.from && lead[2] && text < line.to)
          hide(line, text - lead[2].length, text);
        continue;
      }
      if (text > line.from && text < line.to) hide(line, line.from, text);
      insets.set(ln, items);
      addLineStyle(line.from, `--mdr-inset: ${items}`);
      addLineClass(line.from, 'cm-md-inset');
    }
  };

  const fm = frontmatterLines(state.doc);
  const fmRange = fm ? { from: state.doc.line(fm.from).from, to: state.doc.line(fm.to).to } : null;
  if (fm) {
    const body: Line[] = [];
    for (let n = fm.from + 1; n < fm.to; n++) body.push(state.doc.line(n));
    // The reading view draws no box for an empty block, so its fences show as
    // source, the only sign of it.
    if (!body.some((l) => l.text.trim())) {
      for (let n = fm.from; n <= fm.to; n++)
        addLineClass(state.doc.line(n).from, 'cm-md-frontmatter-source');
    } else {
      // The fences are the box's top and bottom padding, at that height
      // whether or not they show, so the caret going in moves nothing. They
      // show while it is inside, but not for the caret edit mode opens with.
      const open = state.doc.line(fm.from);
      const close = state.doc.line(fm.to);
      const inside = focused && !quiet && state.selection.ranges.some((r) => r.from <= close.to);
      for (const line of [open, close]) {
        addLineClass(line.from, 'cm-md-frontmatter');
        addLineClass(line.from, 'cm-md-frontmatter-fence');
        if (!inside) addLineClass(line.from, 'cm-md-frontmatter-fence-hidden');
      }
      addLineClass(open.from, 'cm-md-frontmatter-open');
      addLineClass(close.from, 'cm-md-frontmatter-close');
      frontmatterKeys(body.map((l) => l.text)).forEach((key, i) => {
        const { from } = body[i];
        addLineClass(from, 'cm-md-frontmatter');
        if (key)
          decos.push(
            Decoration.mark({ class: 'cm-md-frontmatter-key' }).range(
              from + key.from,
              from + key.to,
            ),
          );
      });
    }
  }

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
  const tree = richTree(state);
  const revealed = revealedSpans(state, tree);
  // The comments the reading view hides, unless the caret has revealed one.
  const concealed = unrevealedComments(state, tree, revealed);
  const concealedLines = new Set(concealed.flatMap((h) => h.lines));
  // Hides the ones in a range, and returns them.
  const hideComments = (from: number, to: number): HiddenComment[] => {
    const own = commentsIn(concealed, from, to);
    for (const h of own) {
      for (let at = h.hideFrom; at < h.hideTo; ) {
        const line = state.doc.lineAt(at);
        const end = Math.min(line.to, h.hideTo);
        if (end > at) decos.push(Decoration.replace({}).range(at, end));
        at = line.to + 1;
      }
      for (const l of h.lines) addLineClass(state.doc.line(l).from, 'cm-md-hidden-line');
    }
    return own;
  };
  // Raw HTML the page draws nothing for is hidden as they are.
  const undrawn = concealed.filter((h) => h.html);
  for (const h of undrawn) hideComments(h.from, h.to);
  // A long line of code scrolls, as in the rendered pre.
  const scrollCode = (
    first: Line,
    last: Line,
    leads: ReadonlyMap<number, Lead>,
    around: { items: number; quoted: boolean },
  ) => {
    const longest = codeWidth(state.doc, first.number, last.number, state.tabSize, leads);
    if (longest === null) return;
    wrappers.push(
      codeScrollWrapper(wrappers.length, {
        items: around.items - (around.quoted ? insetOf(first.from) : 0),
        inset: around.quoted ? insetOf(first.from) : null,
      }).range(first.from, last.to),
    );
    const width = codeColumns(longest);
    if (width)
      for (let i = first.number; i <= last.number; i++)
        decos.push(width.range(state.doc.line(i).from));
  };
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
        // A node a block widget draws whole; not one that only starts with
        // it (the Document, under a widget at the file's first character).
        if (n.to <= (lastFrom(replaced, n.from)?.to ?? -1)) return false;
        if (n.to <= (lastFrom(undrawn, n.from)?.to ?? -1)) return false;

        if (name === 'Table') {
          addLineClassRange(n.from, n.to, 'cm-md-source');
          return true;
        }
        if (isDefinition(state, n)) {
          hideComments(n.from, n.to);
          return false;
        }
        // Code set in by four spaces: the slab a fence's code has. The spaces
        // show while the selection is in it, as what makes it code.
        if (name === 'CodeBlock') {
          const first = state.doc.lineAt(n.from);
          // Code that opens a list item, on its marker's line, stays source.
          if (/[^ \t>]/.test(state.sliceDoc(first.from, n.from))) return true;
          addLineClassRange(n.from, n.to, 'cm-md-code');
          const last = state.doc.lineAt(n.to);
          addLineClass(first.from, 'cm-md-code-opened');
          addLineClass(last.from, 'cm-md-code-unclosed');
          const around = itemsAround(node);
          const texts = new Map(
            node.getChildren('CodeText').map((t) => [state.doc.lineAt(t.from).number, t]),
          );
          const leads = new Map<number, Lead>();
          const touched =
            focused &&
            !quiet &&
            state.selection.ranges.some((r) => r.from <= last.to && r.to >= first.from);
          for (let ln = first.number; ln <= last.number; ln++) {
            const line = state.doc.line(ln);
            if (around.items || around.quoted) {
              addLineClass(line.from, 'cm-md-nested');
              addLineStyle(
                line.from,
                `--mdr-in: ${around.items - (around.quoted ? insetOf(line.from) : 0)}`,
              );
            }
            const text = texts.get(ln);
            if (!text) continue;
            // The first line's quote marks are drawn as any quote line's. The
            // later ones are the code's own, hidden as a fence's are.
            const before = state.sliceDoc(line.from, text.from).trimEnd().length;
            const marks = ln === first.number ? 0 : before && before + 1;
            const from = ln === first.number ? line.from + before : line.from;
            const end = touched ? Math.min(from + marks, text.from) : text.from;
            if (end > from) {
              decos.push(Decoration.replace({}).range(from, end));
              leads.set(ln, { from, to: end });
            }
            const to = Math.min(text.to, line.to);
            if (to > text.from)
              outer.push(Decoration.mark({ class: 'cm-md-code-text' }).range(text.from, to));
          }
          scrollCode(first, last, leads, around);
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
          // A fence left open has no closing line, only code to its end,
          // whose last line draws the slab's bottom.
          const closed = node.getChildren('CodeMark').length > 1;
          // One node, or one a line where the lines are indented (in a list
          // item) or quoted.
          const codeTexts = node.getChildren('CodeText');
          // In a list item or a quote, the block is set in to where the
          // item's or the quote's text is, and its source indent hidden.
          const around = itemsAround(node);
          const firstLine = state.doc.lineAt(n.from).number;
          const lastLine = state.doc.lineAt(n.to).number;
          const leads = fenceLeads(state.doc, node);
          for (const lead of leads.values()) hideLead(lead);
          if (around.items || around.quoted)
            for (let ln = firstLine; ln <= lastLine; ln++) {
              const at = state.doc.line(ln).from;
              addLineClass(at, 'cm-md-nested');
              addLineStyle(at, `--mdr-in: ${around.items - (around.quoted ? insetOf(at) : 0)}`);
            }
          for (const codeText of codeTexts) {
            for (let pos = codeText.from; pos <= codeText.to; ) {
              const line = state.doc.lineAt(pos);
              const from = Math.max(line.from, codeText.from);
              const to = Math.min(line.to, codeText.to);
              if (to > from)
                outer.push(Decoration.mark({ class: 'cm-md-code-text' }).range(from, to));
              if (line.to >= codeText.to) break;
              pos = line.to + 1;
            }
          }
          if (codeTexts.length) {
            const first = state.doc.lineAt(codeTexts[0].from);
            const last = state.doc.lineAt(codeTexts[codeTexts.length - 1].to);
            if (!closed) addLineClass(last.from, 'cm-md-code-unclosed');
            scrollCode(first, last, leads, around);
          }
          addLineClass(n.from, 'cm-md-fence');
          addLineClass(n.from, 'cm-md-fence-open');
          if (closed) {
            addLineClass(n.to, 'cm-md-fence');
            addLineClass(n.to, 'cm-md-fence-close');
          }
          // The rendered view never shows the fences. They collapse to the
          // code slab's padding until the cursor is inside the block, bar the
          // caret edit mode opens with: showing them there would move the page
          // on the switch.
          const inside = state.selection.ranges.some((r) => r.from <= n.to && r.to >= n.from);
          if (!(focused && !quiet && inside)) {
            addLineClass(n.from, 'cm-md-fence-hidden');
            if (closed) addLineClass(n.to, 'cm-md-fence-hidden');
          }
          return true;
        }

        // ---- Line-level classes ----
        const h = /^ATXHeading(\d)$/.exec(name) ?? /^SetextHeading(\d)$/.exec(name);
        if (h) {
          addLineClass(n.from, `cm-md-h${h[1]}`);
          setIn(node);
        }
        // A setext heading's underline is part of the heading: spacing steps
        // over it, and it takes no room unless the caret is on it.
        if (h && name.startsWith('Setext')) {
          const under = state.doc.lineAt(n.to);
          if (under.from > n.from) {
            // Its text may be several lines, one heading.
            const from = state.doc.lineAt(n.from);
            for (let ln = from.number + 1; ln < under.number; ln++) {
              addLineClass(state.doc.line(ln).from, `cm-md-h${h[1]}`);
              addLineClass(state.doc.line(ln).from, 'cm-md-h-cont');
            }
            addLineClass(under.from, 'cm-md-setext-under');
            if (!onActiveLine(under.from)) addLineClass(under.from, 'cm-md-marker-line');
          }
        }
        if (name === 'Blockquote') {
          addLineClassRange(n.from, n.to, 'cm-md-quote');
          const around = itemsAround(node);
          if (around.quoted) {
            addLineClassRange(n.from, n.to, 'cm-md-quote-nested');
            // One rule for each quote it is in. The innermost, visited last,
            // has the last word.
            let quotes = 1;
            for (let p = node.parent; p; p = p.parent) if (p.name === 'Blockquote') quotes++;
            const end = state.doc.lineAt(n.to).number;
            for (let ln = state.doc.lineAt(n.from).number; ln <= end; ln++)
              addLineStyle(state.doc.line(ln).from, `--mdr-quotes: ${quotes}`);
          } else {
            const first = state.doc.lineAt(n.from);
            const last = state.doc.lineAt(n.to).number;
            for (let ln = first.number; ln <= last; ln++) {
              const line = state.doc.line(ln);
              const lead = /^[ \t]*/.exec(line.text)![0].length;
              // The item's own marker is on this line: the item's classes
              // set the text in, and only the quote's rule moves.
              if (ln === first.number && line.from + lead < n.from) {
                if (around.items) {
                  addLineClass(line.from, 'cm-md-quote-at-mark');
                  addLineClass(line.from, 'cm-md-quote-first');
                }
                continue;
              }
              if (lead && lead < line.length) hideLead({ from: line.from, to: line.from + lead });
              if (!around.items) continue;
              insets.set(ln, around.items);
              addLineStyle(line.from, `--mdr-inset: ${around.items}`);
              // The plugin's `> ul > li p` reaches a quote's paragraphs too.
              if (inTopBulletList(node)) addLineStyle(line.from, `--mdr-space-text: ${NEST_GAP}`);
              addLineClass(line.from, 'cm-md-inset');
            }
          }
          // The rendered quote opens and closes with curly quotes, on its
          // paragraphs: the typography plugin's `blockquote p:first-of-type`
          // and `p:last-of-type`, which also reach the paragraphs of a loose
          // list's items in it (each item's own first and last) but nothing
          // in a tight list, whose items hold no paragraph. Marking the
          // first and last lines' text (not the lines) puts the CSS glyph in
          // the same text run, so it kerns like the rendered one.
          const textFrom = (line: Line) => {
            const m = /^(?:\s*>\s?)+/.exec(line.text);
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
            const o = glyphRange(state, concealed, open, state.doc.lineAt(open.from).to, false);
            quoteOpens.set(open.from, null);
            if (o.from < o.to) {
              const mark = Decoration.mark({ class: 'cm-md-quote-open' }).range(o.from, o.to);
              outer.push(mark);
              quoteOpens.set(open.from, mark);
            }
            const close = paras[paras.length - 1];
            // The last line that draws any of it: code can close on a line of
            // its own, which joins the one above.
            let ln = state.doc.lineAt(close.to).number;
            const openLine = state.doc.lineAt(close.from).number;
            const range = () => {
              const text = Math.max(textFrom(state.doc.line(ln)), close.from);
              return glyphRange(state, concealed, close, text, true);
            };
            let e = range();
            while (ln > openLine && !/\S/.test(state.sliceDoc(e.from, e.to))) {
              ln--;
              e = range();
            }
            quoteCloses.set(close.to, null);
            if (e.from < e.to) {
              const mark = Decoration.mark({ class: 'cm-md-quote-close' }).range(e.from, e.to);
              outer.push(mark);
              quoteCloses.set(close.to, mark);
            }
          };
          markEnds(node);
          // The `>` lines inside a list in the quote are listSpacing's
          // (quoteGaps), never these, which only lie between the quote's own
          // paragraphs.
          for (const { from, cls } of quoteGapLines(
            state,
            node,
            onActiveLine,
            concealed,
            concealedLines,
          ))
            if (!lists.quoteGaps.has(state.doc.lineAt(from).number))
              for (const c of cls) addLineClass(from, c);
        }
        if (name === 'ListItem') {
          addLineClass(n.from, 'cm-md-li');
          const mark = node.getChild('ListMark');
          if (mark) {
            // Nesting depth is structural (ListItem ancestors), not the
            // number of spaces, which is what the rendered view indents by.
            let depth = 0;
            for (let p = node.parent; p; p = p.parent) if (p.name === 'ListItem') depth++;
            const total = depth;
            // In a quote that is itself in an item, from the quote on.
            depth -= insetOf(n.from);
            addLineClass(n.from, `cm-md-indent-${Math.min(depth, 9)}`);
            const lineStart = state.doc.lineAt(mark.from).from;
            // (One that opens on its parent item's own line, `- - `, follows
            // that item's marker, which is as wide as a level.)
            const outer = node.parent?.parent;
            const besideOuter = outer?.name === 'ListItem' && outer.from >= lineStart;
            const lead = /[ \t]*$/.exec(state.sliceDoc(lineStart, mark.from))![0].length;
            if (besideOuter) {
              if (lead > 1) hideLead({ from: mark.from - lead + 1, to: mark.from });
            } else if (depth > 0 && mark.from > lineStart) {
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
            } else if (depth === 0) {
              // A list set in by a space or three is no further in on the
              // page. In a quote, past the space its mark hides.
              const quoted = lead < mark.from - lineStart ? 1 : 0;
              if (lead > quoted) hideLead({ from: mark.from - lead + quoted, to: mark.from });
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
                addLineClass(cont.from, `cm-md-indent-${Math.min(total - insetOf(cont.from), 9)}`);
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
                // A quote's own lines in an item hid theirs already.
                if (lead > 0 && !(quote === 0 && insets.has(ln))) {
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
          setIn(node);
          if (!onActiveLine(n.from)) {
            decos.push(Decoration.replace({ widget: new HrWidget() }).range(n.from, n.to));
            addLineClass(n.from, 'cm-md-hr-drawn');
          }
          return false;
        }
        // ---- Inline marks ----
        // A quoted code line's `>` is the quote's, not the code's.
        if (name === 'QuoteMark' && node.parent?.name === 'FencedCode') {
          // On a code line it is hidden with the indent (fenceLeads).
          if (isFenceMarkLine(node.parent, state.doc.lineAt(n.from))) drawQuoteMark(n.from, n.to);
          return false;
        }
        if (hasAncestor(node, VERBATIM_PARENTS)) return true;
        // ---- Images, drawn as the reading view draws them ----
        // Until the selection touches one, when its source shows in its place.
        if (name === 'Image' || name === 'HTMLTag' || name === 'HTMLBlock') {
          // A revealed one is source: not rendered (a long data: URI being
          // typed in would go through the pipeline on every keystroke).
          const shown = revealed.has(spanKey({ from: n.from, to: n.to, name }));
          const html = shown ? null : drawnImage(state, node, tree);
          if (html) {
            const span = imageSpan(state, node)!;
            // The image and a link whose whole text it is (a badge), while
            // the link's syntax is hidden too: one run on the page.
            let run: Span = span;
            const link = badgeLink(state, node);
            if (link && !revealed.has(spanKey({ from: link.from, to: link.to, name: link.name })))
              run = link;
            // At the top or bottom edge of a block, the gap beside the
            // block takes over the image's margin there.
            let flush = { top: false, bottom: false };
            const block = name === 'HTMLBlock' ? node : (run === span ? node : link!).parent;
            if (block) {
              const edge = blockImageEdge(state, block, run);
              if (edge) {
                // A quote's curly quote is text before its first image, or
                // after its last: a row of its own on the page.
                if (edge.top && quoteOpens.has(block.from)) {
                  quoteBeside('open', quoteOpens.get(block.from)!, run.from);
                  edge.top = false;
                }
                if (edge.bottom && quoteCloses.has(block.to)) {
                  quoteBeside('close', quoteCloses.get(block.to)!, run.to);
                  edge.bottom = false;
                }
                const first = state.doc.lineAt(block.from).number;
                const last = state.doc.lineAt(block.to).number;
                if (edge.top && block.prevSibling?.name === 'ListMark') {
                  // In a loose item the page's marker goes to the first line
                  // of text there is, in a later block, which grows by it as
                  // the line of any loose item does.
                  const later = lists.items.get(first)?.loose ? laterText(block) : null;
                  if (later?.name === 'Paragraph')
                    markerLines.add(state.doc.lineAt(later.from).from);
                  if (run === span && !later && imageLayout().markerRow) edge.top = false;
                  else {
                    addLineClass(state.doc.line(first).from, 'cm-md-li-image');
                    // A small one that is all of the item is no shorter than
                    // the marker beside it (nearly so in a tight item's link).
                    const alone = !block.nextSibling && !imageLayout().markerRow;
                    if (alone && (run === span || lists.items.get(first)?.loose))
                      addLineClass(state.doc.line(first).from, 'cm-md-li-image-min');
                  }
                }
                flush = imageEdgeFlush(state, block, edge.top, edge.bottom, htmlDrawnAt);
                if (edge.bottom && !flush.bottom) keptMargins.add(last);
                const margin = imageMargin(block.name);
                // An HTML block that is only an image is the image itself
                // on the page, a block with its own margins (blockMargins).
                if (name === 'HTMLBlock' && block.parent?.name === 'Document')
                  addLineClass(n.from, 'cm-md-html-image');
                else {
                  // (A tight item's is no paragraph, so a heading or a rule
                  // above drops its own margin.)
                  const above = block.parent?.name === 'ListItem' && sibling(block, -1);
                  const bare =
                    above &&
                    /(Heading[2-4]|Rule)$/.test(above.name) &&
                    !lists.items.get(state.doc.lineAt(block.parent!.from).number)?.loose;
                  if (flush.top && !bare) imageEdges.push({ line: first, side: 'top', margin });
                  if (flush.bottom) imageEdges.push({ line: last, side: 'bottom', margin });
                }
              }
            }
            if (run !== span && brokenLine) {
              const line = state.doc.lineAt(run.from);
              if (
                line.number === brokenLine + 1 &&
                /^[ \t>]*$/.test(state.sliceDoc(line.from, run.from)) &&
                imageLayout().linkAfterBreak
              )
                flush.top = true;
            }
            const deco = Decoration.replace({
              widget: new ImageWidget(html, flush.top, flush.bottom),
            }).range(span.from, span.to);
            decos.push(deco);
            // The caret steps over it as one piece, as over a task box.
            atomic.push(deco);
            {
              // The page draws every image as a block (the stylesheet's
              // preflight), so the text after one starts a line, where the
              // reading view drops the spaces it opens with. The editor
              // keeps spaces, so they are hidden here: those right after
              // the image, or after the hidden end of a link it ends (a
              // badge). Not at the line's end, where a hard break or a
              // soft break's join owns them.
              const end = run.to;
              const line = state.doc.lineAt(end);
              const gap = /^[ \t]+/.exec(state.sliceDoc(end, line.to));
              if (gap && end + gap[0].length < line.to) {
                const space = Decoration.replace({}).range(end, end + gap[0].length);
                decos.push(space);
                atomic.push(space);
                imageGaps.push({ from: end, to: end + gap[0].length });
              }
              // A line break right after an image breaks a line that is
              // empty by then, which the page gives its height.
              const rest = state.sliceDoc(end, line.to).replace(MARKER_ANYWHERE, '');
              const joins = (joined ??= joinedLines(state)).has(line.number + 1);
              // The space a joined one draws would open the row after the
              // image instead (index.css hides it).
              if (joins && isBlank(rest)) {
                const next = state.doc.line(line.number + 1);
                const prefix = /^[ \t>]*/.exec(next.text)![0].length;
                decos.push(afterImage.range(end, next.from + prefix));
              }
              if (
                (/^[ \t]*\\?$/.test(rest) ||
                  // (With line breaks kept, the tag draws the row: breakAt.)
                  (/^[ \t]*<br\s*\/?>[ \t]*$/i.test(rest) &&
                    !state.facet(richContext).keepLineBreaks)) &&
                /^(Paragraph|Task|SetextHeading\d)$/.test(block?.name ?? '') &&
                line.to < blockTextEnd(state, block!) &&
                !joins
              ) {
                decos.push(imageBreak.range(line.to));
                brokenLine = line.number;
              }
            }
            return false;
          }
          // An image the editor does not draw (its source runs over two
          // lines, or a reference with no definition) is source, marks and
          // all, not alt text run into its path.
          if (!shown && name === 'Image') return false;
        }
        // ---- HTML comments, drawn as the rendered view draws them ----
        // (Below the guard: a comment in a revealed table is source, like its row.)
        if (name === 'CommentBlock' || name === 'Comment') {
          // The comments the reading view hides take no room: hidden with
          // the space beside them, or whole lines with a comment of their own
          // (spaced by addContextClasses and quoteGapLines). The caret
          // reveals one as source, as it reveals a span's marks.
          const own = hideComments(n.from, n.to);
          const ownFrom = new Set(own.map((h) => h.from));
          const text = shownText(state, n.from, n.to, own);
          // A review marker on its own is not one, nor a hidden comment.
          if (!text) return false;
          // One over several lines has its delimiters on rows of their own.
          // (Found by its match: a marker or a hidden comment may sit beside it.)
          const wide =
            /^(Document|Blockquote)$/.test(node.parent?.name ?? '') && ONE_HTML_COMMENT.test(text)
              ? [...state.sliceDoc(n.from, n.to).matchAll(COMMENT_OR_MARKER)].find(
                  (m) => !m[1] && !ownFrom.has(n.from + m.index) && m[0].includes('\n'),
                )
              : undefined;
          if (wide) {
            const start = n.from + wide.index + 4;
            const end = n.from + wide.index + wide[0].length - 3;
            const lead = /^[ \t]*/.exec(state.sliceDoc(start, end))![0].length;
            const tail = /[ \t]*$/.exec(state.sliceDoc(start, end))![0].length;
            const row = (from: number, to: number) => {
              const widget = new BreakWidget(false);
              decos.push(
                from < to
                  ? Decoration.replace({ widget }).range(from, to)
                  : Decoration.widget({ widget, side: 1 }).range(from),
              );
            };
            const line = state.doc.lineAt(start);
            if (start + lead < line.to) row(start, start + lead);
            if (!/^[ \t>]*$/.test(state.sliceDoc(state.doc.lineAt(end).from, end)))
              row(end - tail, end);
          }
          // A comment that is a whole top-level block takes the line's font
          // and spacing; one beside other text only restyles its own run.
          if (node.parent?.name === 'Document' && ONE_HTML_COMMENT.test(text)) {
            addLineClassRange(n.from, n.to, 'cm-md-html-comment');
            addLineClass(n.from, 'cm-md-html-comment-first');
            if (text.includes('\n')) addLineClassRange(n.from, n.to, 'cm-md-html-comment-pre');
          } else {
            // In a quote, each line after the comment's first opens with the
            // quote's `>`, drawn as any quote line's and left out of the
            // comment's run, as the reading view leaves it out of the text.
            const prefixEnd = new Map<number, number>();
            for (let c = node.firstChild; c; c = c.nextSibling) {
              if (c.name !== 'QuoteMark') continue;
              drawQuoteMark(c.from, c.to);
              const end = state.sliceDoc(c.to, c.to + 1) === ' ' ? c.to + 1 : c.to;
              const line = state.doc.lineAt(c.from).from;
              prefixEnd.set(line, Math.max(prefixEnd.get(line) ?? 0, end));
            }
            // Only the comments: lezer's block runs to the end of the line,
            // and the text after `-->` keeps its prose style.
            for (const m of state.sliceDoc(n.from, n.to).matchAll(COMMENT_OR_MARKER)) {
              if (m[1]) continue; // a review marker, hidden in both views
              const from = n.from + m.index;
              if (ownFrom.has(from)) continue;
              const to = from + m[0].length;
              for (let at = from; at < to; ) {
                const line = state.doc.lineAt(at);
                const start = Math.max(at, prefixEnd.get(line.from) ?? at);
                const end = Math.min(line.to, to);
                if (end > start)
                  decos.push(
                    Decoration.mark({ class: 'cm-md-html-comment-text' }).range(start, end),
                  );
                // The line's end too, which shows as a space when it is joined.
                if (line.to < to)
                  decos.push(
                    Decoration.mark({ class: 'cm-md-html-comment-text' }).range(
                      line.to,
                      line.to + 1,
                    ),
                  );
                at = line.to + 1;
              }
            }
            // On a quote line of its own it is still a block, of its own
            // height; over several lines, the block a body with line breaks
            // makes, at its line height.
            if (node.parent?.name === 'Blockquote' && ONE_HTML_COMMENT.test(text)) {
              if (!text.includes('\n')) addLineClass(n.from, 'cm-md-quote-comment');
              else addLineClassRange(n.from, n.to, 'cm-md-quote-comment-pre');
            }
          }
          return false;
        }
        // Block markers (list, heading, quote, task) reveal with their line:
        // they sit in the margin, so the line keeps its place either way.
        const hidden = !onActiveLine(n.from);
        // Inline syntax reveals per span, only for the span the selection
        // touches (or one held revealed, see revealField), so a click
        // elsewhere on the line moves nothing.
        const spanHidden = () => {
          const span = inlineMarkSpan(node, state);
          return (
            !!span && !revealed.has(spanKey({ from: span.from, to: span.to, name: span.name }))
          );
        };
        // Hides `from`..`to` one line at a time: a plugin's decorations may
        // not replace a line break (a title or label can sit on the next
        // line), and the soft-break field joins the lines.
        const hideLines = (from: number, to: number) => {
          for (let at = from; at < to; ) {
            const line = state.doc.lineAt(at);
            const end = Math.min(line.to, to);
            if (end > at) decos.push(Decoration.replace({}).range(at, end));
            at = line.to + 1;
          }
        };
        // A link's or image's tail (`](url "title")`, `][label]`) hides as
        // one range, the spaces between its parts with it, while the link
        // is not touched. A reference with no definition is plain text.
        const hideTail = () => {
          if (revealed.has(spanKey({ from: n.from, to: n.to, name }))) return;
          const tail = linkTail(node);
          if (tail) hideLines(tail.from, tail.to);
        };
        const literal = LINKS.has(name) && isUndefinedReference(state, node);
        // No look of its own: it says what a selection's words leave out.
        const note = footnoteMark(state, node);
        if (note)
          decos.push(Decoration.mark({ class: 'cm-md-footnote' }).range(note.from, note.to));

        if (name === 'StrongEmphasis')
          decos.push(Decoration.mark({ class: 'cm-md-strong' }).range(n.from, n.to));
        else if (name === 'Emphasis')
          decos.push(Decoration.mark({ class: 'cm-md-em' }).range(n.from, n.to));
        else if (name === 'Strikethrough')
          decos.push(Decoration.mark({ class: 'cm-md-strike' }).range(n.from, n.to));
        else if (name === 'InlineCode')
          decos.push(Decoration.mark({ class: 'cm-md-inline-code' }).range(n.from, n.to));
        else if (literal) {
          // Drawn as the reading view draws it: the text, brackets and all.
        } else if (name === 'Link' || name === 'Autolink') {
          decos.push(Decoration.mark({ class: 'cm-md-link' }).range(n.from, n.to));
          if (name === 'Link') hideTail();
        } else if (
          name === 'URL' &&
          !node.parent?.type.is('LinkReference') &&
          node.parent?.name !== 'Autolink' &&
          (!LINKS.has(node.parent?.name ?? '') ||
            (isUndefinedReference(state, node.parent!) &&
              // What a link around another would have pointed to is text, and
              // so a link only when it is an address.
              (!inTail(node) || /^(?:https?:\/\/|www\.)/i.test(state.sliceDoc(n.from, n.to)))))
        ) {
          // A bare address, a link on the page too. There an email address
          // is one without the scheme before it or the resource after it.
          const text = state.sliceDoc(n.from, n.to);
          const scheme = /^(?:mailto|xmpp):/.exec(text)?.[0].length ?? 0;
          const slash = scheme ? text.indexOf('/') : -1;
          const to = slash < 0 ? n.to : n.from + slash;
          decos.push(Decoration.mark({ class: 'cm-md-link' }).range(n.from + scheme, to));
        } else if (name === 'ListMark') {
          const text = state.sliceDoc(n.from, n.to);
          const long = LONG_WORD.test(state.sliceDoc(n.to, state.doc.lineAt(n.to).to));
          const gutter = long ? [gutterMark.range(n.from, n.to)] : [];
          if (!/\d/.test(text) && !inReplaced(n.from)) {
            if (hidden) {
              // Bullet plus the following space become one glyph.
              const end = state.sliceDoc(n.to, n.to + 1) === ' ' ? n.to + 1 : n.to;
              const deco = Decoration.replace({ widget: new BulletWidget(long) }).range(
                n.from,
                end,
              );
              decos.push(deco);
              atomic.push(deco);
            } else {
              // On the active line the dash is real text in the same gutter.
              decos.push(
                Decoration.mark({ class: 'cm-md-bullet cm-md-bullet-source' }).range(n.from, n.to),
                ...gutter,
              );
              const end = hideMarkerSpace(n.to);
              addBlockMark({ from: n.from, to: n.to, end, kind: 'bullet' });
            }
          } else if (/\d/.test(text)) {
            // The number sits in the same gutter the rendered view's counter
            // uses: editable text, or the number the reading view counts to
            // where the file's differs and the caret is elsewhere.
            const counted = lists.numbers.get(n.from);
            const shown = counted === undefined ? text : `${counted}.`;
            if (hidden && (long || shown !== text)) {
              const deco = Decoration.replace({ widget: new NumberWidget(shown, long) }).range(
                n.from,
                n.to,
              );
              decos.push(deco);
              atomic.push(deco);
            } else
              decos.push(Decoration.mark({ class: 'cm-md-num' }).range(n.from, n.to), ...gutter);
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
        } else if (inLinkTail(state, node)) {
          // Hidden or revealed with its link's whole tail (hideTail). A
          // revealed image's tail is source (drawn ones returned above).
        } else if (name === 'QuoteMark') {
          drawQuoteMark(n.from, n.to);
        } else if (
          !hidden &&
          n.from < n.to &&
          name === 'HeaderMark' &&
          node.parent?.name.startsWith('ATXHeading') &&
          /^\s*$/.test(state.sliceDoc(state.doc.lineAt(n.from).from, n.from))
        ) {
          // The caret is on this line: the marker is real, editable text,
          // drawn in the margin (positioned out of the line's flow by CSS)
          // so the heading keeps its place. A closing `#` run is left as it
          // is: only the marker that opens the line moves out.
          // The count class lets the stylesheet tighten a long hash run.
          const cls = `cm-md-mark-margin cm-md-mark-heading cm-md-mark-n${n.to - n.from}`;
          drawMarginMark(n.from, n.to, cls);
          addBlockMark({ from: n.from, to: n.to, end: hideMarkerSpace(n.to), kind: 'heading' });
        } else if (
          HIDDEN_INLINE_MARKS.has(name) &&
          (name === 'HeaderMark' ? hidden : spanHidden())
        ) {
          if (n.from === n.to) return;
          let start = n.from;
          let end = n.to;
          // Swallow the single space after `#` so headings align.
          if (name === 'HeaderMark' && state.sliceDoc(end, end + 1) === ' ') end += 1;
          // And the space that keeps a backtick in code apart from its marks.
          if (name === 'CodeMark') {
            const text = codeText(state, node.parent!);
            if (n.from === node.parent!.from) end = text.from;
            else start = text.to;
          }
          hideLines(start, end);
        } else if (HIDDEN_INLINE_NODES.has(name) && spanHidden()) {
          hideLines(n.from, n.to);
        } else if (name === 'Escape' && spanHidden()) {
          decos.push(Decoration.replace({}).range(n.from, n.from + 1));
        }
        return true;
      },
    });
  }

  // Text the reading view draws another way (inlineText.ts), until the
  // selection touches it.
  for (const t of inlineTexts(state, tree))
    if (
      !revealed.has(spanKey(t)) &&
      !(t.beside && revealed.has(spanKey(t.beside))) &&
      !inReplaced(t.from)
    )
      decos.push(drawnText(t));

  // HTML elements: their look always, their tags until touched.
  for (const e of htmlElements(state, tree)) {
    if (inReplaced(e.from)) continue;
    const style = e.text && e.text.to > e.text.from ? elementStyle(e.tag) : null;
    if (style) decos.push(style.range(e.text!.from, e.text!.to));
    if (revealed.has(spanKey(e))) continue;
    for (const t of e.tags) {
      const widget = e.tag === 'br' ? breakAt(state, state.doc.lineAt(t.to), t.to) : null;
      decos.push(Decoration.replace(widget ? { widget } : {}).range(t.from, t.to));
    }
  }

  for (const { at, to } of lineSeparators(state.doc)) {
    if (inReplaced(at)) continue;
    const line = state.doc.lineAt(at);
    if (to > at) {
      if (!lineDecos.get(line.from)?.includes('cm-md-code'))
        decos.push(separatorSpace.range(at + 1, to));
    } else if (runsOn(state, line, at + 1) && !(joined ??= joinedLines(state)).has(line.number + 1))
      decos.push(emptyRow.range(at, at + 1));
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

  const pageEnd = addContextClasses(
    state,
    lists,
    merged,
    replaced,
    lineDecos,
    openText,
    imageEdges,
    keptMargins,
    undrawn.flatMap((h) => {
      const margin = emptyMargin(state.sliceDoc(h.from, h.to));
      return margin === null ? [] : [{ line: h.lines[0], margin }];
    }),
    addLineClass,
    addLineStyle,
    onActiveLine,
  );

  for (const pos of markerLines)
    if (!inReplaced(pos))
      decos.push(Decoration.widget({ widget: new LooseItemStrut(), side: -1 }).range(pos));
  for (const [pos, classes] of lineDecos) {
    if (inReplaced(pos)) continue;
    if (
      classes.includes('cm-md-li') &&
      !classes.includes('cm-md-li-image') &&
      (classes.includes('cm-md-li-loose') ||
        classes.includes('cm-md-quote-at-mark') ||
        classes.some((c) => /^cm-md-h[1-4]$/.test(c)))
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
    outer: Decoration.set(oneEach(outer), true),
    atomic: Decoration.set(atomic, true),
    blockMarks,
    imageGaps,
    wrappers: RangeSet.of(wrappers, true),
    pageEnd,
  };
}

/** `marks` with those on the very same text (the curly quotes of a quote of one
 *  line) as one. CodeMirror gives two such marks no fixed order, and redrawing
 *  part of the line swapped them, which drew another pair of quotes there. */
function oneEach(marks: readonly Range<Decoration>[]): Range<Decoration>[] {
  const byPlace = new Map<string, Range<Decoration>>();
  for (const mark of marks) {
    const place = `${mark.from} ${mark.to}`;
    const other = byPlace.get(place);
    const cls = other && `${other.value.spec.class} ${mark.value.spec.class}`;
    byPlace.set(place, cls ? Decoration.mark({ class: cls }).range(mark.from, mark.to) : mark);
  }
  return [...byPlace.values()];
}

/** One HTML comment and nothing else. */
const ONE_HTML_COMMENT = /^<!--(?:(?!-->)[\s\S])*-->$/;

/** Each review marker in a run of text. */
const MARKERS = /<!-- @comment\{.*?\} -->/g;

/** A comment node's text without review markers and without the hidden
 *  comments in `hidden` (which may hold others too). */
function shownText(
  state: EditorState,
  from: number,
  to: number,
  hidden: readonly HiddenComment[],
): string {
  let text = '';
  let at = from;
  for (const h of commentsIn(hidden, from, to)) {
    text += state.sliceDoc(at, h.from);
    at = h.to;
  }
  text += state.sliceDoc(at, to);
  return text.replace(createCommentMarkerRegex(), '').trim();
}

/** Whether a CommentBlock is a comment the reader sees: more than the
 *  review markers, which both views strip, and the comments the reading
 *  view hides. */
function shownComment(
  state: EditorState,
  node: SyntaxNode,
  hidden: readonly HiddenComment[],
): boolean {
  return node.name === 'CommentBlock' && shownText(state, node.from, node.to, hidden) !== '';
}

/**
 * The space between two of a quote's paragraphs, or a paragraph and a
 * comment the reader sees, as classes for the lines that draw it. In the
 * reading view that space is the blocks' collapsed margins, not lines of
 * text: the `>` lines between them (one or several, which the reading view
 * closes up, and a line that is only a review marker, which it strips) are
 * one margin, drawn on the caret's line when the caret is among them and
 * else on the first, the others taking no room. With no line between them
 * (a comment straight after a paragraph or before one), the lower block's
 * first line is padded by that margin. Beside a comment over several lines
 * the margin is that comment's, the wider one. Blank lines beside a list, a
 * code block or a nested quote are left at their full height. A block that
 * is only a review marker, or only comments the reading view hides, is not
 * drawn, so it does not count: its lines are part of the margin, and draw it
 * when the caret is not among them. The line a
 * key just opened to type into counts as the paragraph it will become, so
 * the first character moves nothing; while a selection sits on it, it is
 * still a line of its own, between two margins, so nothing moves then
 * either.
 */
function quoteGapLines(
  state: EditorState,
  quote: SyntaxNode,
  onCaretLine: (pos: number) => boolean,
  hidden: readonly HiddenComment[],
  hiddenLines: ReadonlySet<number>,
): Array<{ from: number; cls: string[] }> {
  const { doc } = state;
  interface Kid {
    drawn: boolean;
    para: boolean;
    /** A comment whose body has line breaks: the wider margin. */
    pre: boolean;
    from: number;
    to: number;
  }
  const kids: Kid[] = [];
  for (let c = quote.firstChild; c; c = c.nextSibling) {
    if (c.name === 'QuoteMark') continue;
    const para = c.name === 'Paragraph';
    const comment = shownComment(state, c, hidden);
    // Only review markers (stripped before the reading view sees the quote)
    // or comments it hides.
    if (c.name === 'CommentBlock' && !comment) continue;
    kids.push({
      drawn: para || comment,
      para,
      pre: comment && shownText(state, c.from, c.to, hidden).includes('\n'),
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
    const virtual = { drawn: true, para: true, pre: false, from: open.number, to: open.number };
    const before = kids[at < 0 ? kids.length - 1 : at - 1];
    if (!before || before.to < open.number) kids.splice(at < 0 ? kids.length : at, 0, virtual);
  }
  const opened = state.field(openLineField, false)?.from;
  const out: Array<{ from: number; cls: string[] }> = [];
  // Before the quote's first block and after its last, a hidden comment's
  // lines and the empty ones beside them are nothing at all in the reading
  // view, which starts and ends the quote at its blocks: they take no room,
  // and the quote's edges pass over them (cm-md-quote-edge). The line a key
  // opened, or the caret's, is never folded away, here or between blocks.
  const kept = (n: number) => doc.line(n).from === opened || onCaretLine(doc.line(n).from);
  const edge = (a: number, b: number) => {
    const lines: number[] = [];
    for (let n = a; n <= b; n++) {
      const line = doc.line(n);
      if (!hiddenLines.has(n) && !/^[ \t>]*$/.test(line.text.replace(MARKER_ANYWHERE, ''))) return;
      lines.push(n);
    }
    if (!lines.some((n) => hiddenLines.has(n))) return;
    for (const n of lines)
      if (!kept(n))
        out.push({ from: doc.line(n).from, cls: ['cm-md-quote-fold', 'cm-md-quote-edge'] });
  };
  const first = doc.lineAt(quote.from).number;
  const last = doc.lineAt(quote.to).number;
  if (!kids.length) edge(first, last);
  else {
    edge(first, kids[0].from - 1);
    edge(kids[kids.length - 1].to + 1, last);
  }
  for (let i = 1; i < kids.length; i++) {
    const prev = kids[i - 1];
    const next = kids[i];
    const pre = prev.pre || next.pre;
    // Two comments that touch: their own margin.
    if (prev.drawn && next.drawn && !prev.para && !next.para && next.from === prev.to + 1) {
      const cls = pre ? 'cm-md-quote-tight-pre' : 'cm-md-quote-tight-comment';
      out.push({ from: doc.line(next.from).from, cls: [cls] });
      continue;
    }
    if (!(prev.para || next.para) || !prev.drawn || !next.drawn) {
      // Blocks this does not space (a heading, a list, a fence) keep their
      // own lines between them, but a hidden comment's are not there in the
      // reading view, nor the blank lines it alone adds: one blank line
      // stays if there was any.
      const between: number[] = [];
      for (let n = prev.to + 1; n < next.from; n++) between.push(n);
      if (between.some((n) => hiddenLines.has(n))) {
        const blankish = (n: number) =>
          /^[ \t>]*$/.test(doc.line(n).text.replace(MARKER_ANYWHERE, ''));
        const blank =
          between.find((n) => kept(n) && blankish(n)) ??
          between.find((n) => !hiddenLines.has(n) && blankish(n));
        for (const n of between)
          if (n !== blank && !kept(n) && (hiddenLines.has(n) || blankish(n)))
            out.push({ from: doc.line(n).from, cls: ['cm-md-quote-fold', 'cm-md-quote-edge'] });
      }
      continue;
    }
    if (next.from === prev.to + 1) {
      // Two paragraphs touch only through the line a key just opened (a
      // Shift+Enter break), which typing keeps in the paragraph above.
      if (prev.para && next.para) continue;
      out.push({
        from: doc.line(next.from).from,
        cls: [pre ? 'cm-md-quote-tight-pre' : 'cm-md-quote-tight'],
      });
      continue;
    }
    // The opened line, when it is not a paragraph in waiting (a selection
    // on it), splits the run in two, as the paragraph would.
    const runs: number[][] = [[]];
    for (let n = prev.to + 1; n < next.from; n++) {
      const line = doc.line(n);
      if (line.from === opened) runs.push([]);
      else if (hiddenLines.has(n) || /^[ \t>]*$/.test(line.text.replace(MARKER_ANYWHERE, '')))
        runs[runs.length - 1].push(line.from);
    }
    for (const run of runs) {
      // A hidden comment's line draws the margin when there is one, so the
      // arrow keys, which pass over a folded line, still land on it.
      const gap =
        run.find(onCaretLine) ??
        run.find((from) => hiddenLines.has(doc.lineAt(from).number)) ??
        run[0];
      for (const from of run)
        out.push({
          from,
          cls:
            from !== gap
              ? ['cm-md-quote-fold']
              : pre
                ? ['cm-md-quote-gap', 'cm-md-quote-gap-pre']
                : ['cm-md-quote-gap'],
        });
    }
  }
  return out;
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
 * An image's margin on the page, 2em of the text it sits in: the typography
 * plugin's `img` rule. `block` is the syntax node's name of the block the
 * image opens or closes (a paragraph, a heading, an HTML block); the
 * headings are set in rem (index.css), and an h4 or smaller in the body's
 * size.
 */
function imageMargin(block: string): string {
  const level = /Heading(\d)$/.exec(block)?.[1];
  if (level === '1') return '3rem';
  if (level === '2') return '2.5rem';
  if (level === '3') return '2.25rem';
  return `calc(2 * ${P})`;
}

/** Where a block's text ends: a setext heading's underline is none of it. */
function blockTextEnd(state: EditorState, block: SyntaxNode): number {
  return block.name.startsWith('Setext') ? state.doc.lineAt(block.to).from - 1 : block.to;
}

/** The first block after `block`, in its list item, that has a line of text
 *  for the item's marker: not another image alone, nor a table, which ends the
 *  search. */
function laterText(block: SyntaxNode): SyntaxNode | null {
  for (let n = block.nextSibling; n && n.name !== 'Table'; n = n.nextSibling) {
    const image = n.name === 'Paragraph' && n.firstChild?.name === 'Image' ? n.firstChild : null;
    if (n.name !== 'QuoteMark' && !(image?.from === n.from && image.to === n.to)) return n;
  }
  return null;
}

/** A quote's curly quote beside an image, which has no text to hold it. */
class QuoteGlyphWidget extends WidgetType {
  readonly side: 'open' | 'close';
  constructor(side: 'open' | 'close') {
    super();
    this.side = side;
  }
  eq(other: QuoteGlyphWidget) {
    return other.side === this.side;
  }
  toDOM() {
    const glyph = document.createElement('span');
    glyph.className = `cm-md-quote-${this.side}`;
    glyph.setAttribute('aria-hidden', 'true');
    return glyph;
  }
  ignoreEvent() {
    return false;
  }
}
const quoteGlyph = (side: 'open' | 'close') =>
  Decoration.widget({ widget: new QuoteGlyphWidget(side), side: side === 'open' ? -1 : 1 });

/** The empty line a break right after an image makes on the page. */
class ImageBreakWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const row = document.createElement('span');
    row.className = 'cm-md-empty-row';
    row.setAttribute('aria-hidden', 'true');
    return row;
  }
  ignoreEvent() {
    return false;
  }
}
const afterImage = Decoration.mark({ class: 'cm-md-after-image', inclusive: true });
const imageBreak = Decoration.widget({ widget: new ImageBreakWidget(), side: 1 });

/** An image at the top or bottom edge of a block, on that block's
 *  first or last line, whose margin the gap beside the block takes over. */
interface ImageEdge {
  line: number;
  side: 'top' | 'bottom';
  margin: string;
}

/**
 * Whether the run an image draws as (the image, or a badge's link) opens or
 * closes `block`'s text: nothing drawn before it on its first line or after
 * it on its last. Null for a block that holds no such text.
 */
function blockImageEdge(
  state: EditorState,
  block: SyntaxNode,
  run: Span,
): { top: boolean; bottom: boolean } | null {
  if (block.name === 'HTMLBlock') return { top: true, bottom: true };
  if (!/^(Paragraph|Task|ATXHeading\d|SetextHeading\d)$/.test(block.name)) return null;
  let start = block.from;
  // A heading's text starts past its hashes and the space after them.
  const hashes = block.name.startsWith('ATX') ? block.getChild('HeaderMark') : null;
  if (hashes && hashes.from === block.from) {
    start = hashes.to;
    while (/[ \t]/.test(state.sliceDoc(start, start + 1))) start++;
  }
  let end = blockTextEnd(state, block);
  while (end > start && /\s/.test(state.sliceDoc(end - 1, end))) end--;
  return { top: run.from === start, bottom: run.to === end };
}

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

/** Whether the outermost list around `node` is a bullet list at the top of the
 *  document, the one the plugin's `> ul > li p` reaches. */
function inTopBulletList(node: SyntaxNode): boolean {
  let top = node;
  while (top.parent?.parent) top = top.parent;
  return top.name === 'BulletList';
}

/** An item's own margin, which every gap between items collapses with. */
const ITEM_GAP = `calc(0.5 * ${P})`;

/** The larger of a few lengths, as their margins collapse: one of the three
 *  list lengths where it can be, else the CSS max of them all. */
function widest(gaps: string[]): string {
  const ranked = [ITEM_GAP, NEST_GAP, S('text')];
  const all = [...new Set(gaps)];
  if (all.length === 1) return all[0];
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
  // A later paragraph of the item, under what is above it there.
  if (k.cont && side === 'top') return k.loose ? itemParagraph(k) : '0px';
  if (k.opensQuote) return S('quote');
  if (k.opensCode) return S('code');
  if (k.h) {
    const m = blockMargins({ t: 'h', level: k.h });
    return m ? m[side] : ITEM_GAP;
  }
  if (!k.loose) return ITEM_GAP;
  return k.depth === 0 && !inner ? S('text') : itemParagraph(k);
}

/** An item line as the line below it meets it: where two items start on it
 *  (`- - a`), the inner one. */
function lowerItem(k: LineKind): LineKind {
  if (k.t !== 'li' || !k.inner) return k;
  const { deeper, list, loose, para, ulRoot } = k.inner;
  return { ...k, inner: undefined, depth: k.depth + deeper, list, loose: loose && para, ulRoot };
}

/**
 * The gap between two list item lines, `prev` above `next`, as the reading
 * view draws it, when it differs from what the item classes give a tight
 * list of plain items (0.5em between items, 0.75em into or out of a nested
 * list): next to a loose list's item, whose text is a paragraph, or an item
 * whose text is a heading, a quote or code. The margins collapse: the items' 0.5em, a nested
 * list's 0.75em, and the paragraphs' or headings' own. Null leaves the
 * classes, or for a blank line its default, to it. With `blank` the two are
 * apart by a blank line that leaves the list tight, as a quote's can, and the
 * gap is always this one.
 */
function listGap(prev: LineKind, next: LineKind, blank = false): string | null {
  prev = lowerItem(prev);
  if (prev.t !== 'li' || next.t !== 'li') return null;
  if (!blank && ![prev, next].some((k) => k.loose || k.h || k.opensQuote || k.opensCode))
    return null;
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
 * editor leaves alone (raw HTML, the document's edges).
 */
function blockMargins(k: LineKind): { top: string; bottom: string } | null {
  switch (k.t) {
    case 'li': {
      // A list that opens or closes a quote: the quote's margins outside it.
      if (k.quote && k.h) return blockMargins({ t: 'quote', inner: { t: 'h', level: k.h } });
      if (k.quote || k.opensQuote) return { top: S('quote'), bottom: S('quote') };
      // A heading as an item's text, or code: its margins collapse through
      // the item's.
      const h = k.h
        ? blockMargins({ t: 'h', level: k.h })
        : k.opensCode
          ? blockMargins({ t: 'code' })
          : null;
      const own = S('text');
      if (k.cont) return { top: k.loose ? itemParagraph(k) : '0px', bottom: own };
      return h
        ? { top: `max(${own}, ${h.top})`, bottom: `max(${own}, ${h.bottom})` }
        : { top: own, bottom: own };
    }
    case 'text':
    case 'image':
      return { top: S('text'), bottom: S('text') };
    case 'quote': {
      // A nested one's margins are the same; and what opens or closes the
      // quote collapses through it, where its own is the wider.
      const own = k.inner ? blockMargins(k.inner) : null;
      return own
        ? { top: `max(${S('quote')}, ${own.top})`, bottom: `max(${S('quote')}, ${own.bottom})` }
        : { top: S('quote'), bottom: S('quote') };
    }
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
    case 'frontmatter':
      return { top: '0px', bottom: S('frontmatter') };
    case 'hr':
      return { top: S('hr'), bottom: S('hr') };
    case 'html':
      return {
        top: widest([k.top.own, ...k.top.inner]),
        bottom: widest([k.bottom.own, ...k.bottom.inner]),
      };
    case 'htmlimg':
      return { top: imageMargin('HTMLBlock'), bottom: imageMargin('HTMLBlock') };
    case 'h':
      if (k.level === 1) return { top: '0px', bottom: S('h1-bottom') };
      if (k.level >= 2 && k.level <= 4) {
        return { top: S(`h${k.level}-top`), bottom: S(`h${k.level}-bottom`) };
      }
      // The plugin has no rule for an h5 or h6, so the page's reset holds.
      return { top: '0px', bottom: '0px' };
    default:
      return null;
  }
}

/** Where a block is as to the list item that the block above it is, or is in:
 *  in the `same` one, in one further `outer`, the `next` item of a list it
 *  ends an item of, or `out` of any. */
type Place = 'same' | 'outer' | 'next' | 'out';

/** `prev` as the block below it meets it, in the same item or not. The
 *  heading an item opens with is a heading like any other over a later block
 *  of that item, and one that ends an item drops no margin outside it. */
function itemHeading(prev: LineKind, next: LineKind, place: Place): LineKind {
  // (Over a nested list the two are spaced as items: listGap.)
  if (prev.t === 'li' && next.t === 'li' && !next.cont) return prev;
  if (place === 'same') return prev.t === 'li' && prev.h ? { t: 'h', level: prev.h } : prev;
  return prev.t === 'h' || prev.t === 'hr' || prev.t === 'html' ? { ...prev, ends: true } : prev;
}

/** The margins of the block below: a list's later item has an item's, not its
 *  list's. */
function marginsBelow(next: LineKind, place: Place) {
  if (place !== 'next' || next.t !== 'li') return blockMargins(next);
  const own = widest([ITEM_GAP, itemEdge(next, 'top', false)]);
  return { top: own, bottom: own };
}

/** The margins of the block above `next`. An item's text over a heading, a
 *  rule or raw HTML in an item, its own or one it is nested in, is not the last of that
 *  item: the narrower margin. */
function marginsAbove(prev: LineKind, next: LineKind, place: Place) {
  if (prev.t === 'li' && !prev.h && place !== 'out' && ['h', 'hr', 'html'].includes(next.t)) {
    const text = prev.loose ? itemParagraph(prev) : '0px';
    const own = place === 'same' ? text : widest([NEST_GAP, text]);
    return { top: own, bottom: own };
  }
  return blockMargins(prev);
}

/** The plugin's `h2 + *`, `h3 + *`, `h4 + *` and `hr + *` rule: the block
 *  after one of these drops its top margin. */
function dropsNextMargin(k: LineKind): boolean {
  if (k.t === 'hr') return !k.ends;
  if (k.t === 'html') return !k.ends && /^(H[2-4]|HR)$/.test(k.bottom.tag);
  return k.t === 'h' && k.level >= 2 && k.level <= 4 && !k.ends;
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
  // A loose list's first paragraph collapses through (but not a later one of
  // an item, which is under the heading itself), as a quote's does, and
  // so does the quote or the code a list opens with.
  if (k.t === 'li' && (k.opensQuote || k.opensCode)) return itemEdge(k, 'top', false);
  if (k.t === 'quote' && k.inner) return blockMargins(k.inner)?.top ?? S('text');
  if (k.t === 'li' && k.loose && !k.cont) return itemEdge(k, 'top', k.depth > 0);
  if (k.t === 'quote') return S('text');
  if (k.t === 'table' || k.t === 'mermaid') return own;
  if (k.t === 'html') return /^(H2|TABLE)$/.test(k.top.tag) ? own : widest(['0px', ...k.top.inner]);
  return '0px';
}

/** The padding above and below a drawn rule, in its line. */
const RULE_PAD = `calc(1.75 * ${P})`;
const drawnRule = (k: LineKind | undefined, classes: readonly string[]) =>
  k?.t === 'hr' && classes.includes('cm-md-hr-drawn');

/** What a block's edge line already adds above or below its text, as
 *  padding or a transparent border, beyond the line itself. */
function edgeExtra(k: LineKind, classes: readonly string[], side: 'top' | 'bottom'): string {
  switch (k.t) {
    case 'quote':
      // One inside another draws no edge of its own.
      if (k.nested) return '0px';
      // A rule at its edge has its own padding there.
      return drawnRule(k.inner, classes) ? RULE_PAD : `calc(0.35 * ${P})`;
    case 'li':
      // A list at a quote's edge draws the quote's 0.35em there (see
      // addContextClasses); blank lines lie outside a quote's lists.
      if (k.quote) return `calc(0.35 * ${P})`;
      return k.opensCode ? edgeExtra({ t: 'code' }, classes, side) : '0px';
    case 'code':
      // In a quote the quote's rule runs on past the slab, so the gap is all
      // the blank line's.
      return classes.includes('cm-md-fence-hidden') && !classes.includes('cm-md-quote')
        ? `calc(0.25 * ${P})`
        : '0px';
    case 'hr':
      // The drawn rule's line carries its margin as padding; the source
      // line, shown while the caret is on it, carries none.
      if (!classes.includes('cm-md-hr-drawn')) return '0px';
      return side === 'top' && classes.includes('cm-md-hr-flush') ? '0px' : RULE_PAD;
    case 'h':
      if (side === 'bottom' || classes.includes('cm-md-h-flush')) return '0px';
      if (k.level === 2) return `calc(${S('h2-top')} - ${S('text')})`;
      if (k.level === 3) return `calc(${S('h3-top')} - ${S('text')})`;
      if (k.level === 4) return `calc(0.25 * ${P})`;
      return '0px';
    default:
      return '0px';
  }
}

/**
 * The height of a blank line between two blocks: the rendered gap between
 * them (adjacent margins collapse, so the larger one), less what the two
 * edge lines already draw. Null leaves the blank line at its default, a
 * paragraph gap: next to raw HTML, an edge of the document or
 * another blank line. `images` are the margins of the images at the two
 * blocks' edges, which the gap takes over (ImageEdge): on the page they
 * collapse with the blocks' own.
 */
function blankGap(
  prev: LineKind,
  prevClasses: readonly string[],
  next: LineKind,
  nextClasses: readonly string[],
  images: readonly string[],
  place: Place,
  /** It is between two items of a list, or two blocks of one, in a quote. */
  inList: boolean,
): string | null {
  // Between two items the blank line is the whole gap between them; the
  // item below it adds none (see addContextClasses), but for the room a
  // hidden fence keeps.
  prev = itemHeading(prev, next, place);
  const items = listGap(prev, next, inList);
  if (items) {
    const gap = widest([items, ...images]);
    return next.t === 'li' && next.opensCode
      ? `max(0px, calc(${gap} - ${edgeExtra(next, nextClasses, 'top')}))`
      : gap;
  }
  const above = marginsAbove(prev, next, place);
  const below = marginsBelow(next, place);
  if (!above || !below) return images.length ? `max(${[S('text'), ...images].join(', ')})` : null;
  const top = topMarginAfter(prev, next, below.top);
  // The flush class is added to the heading after this line is read.
  const flush = dropsNextMargin(prev) && ((next.t === 'h' && next.level >= 3) || next.t === 'hr');
  const extraAbove = edgeExtra(prev, prevClasses, 'bottom');
  const extraBelow = flush ? '0px' : edgeExtra(next, nextClasses, 'top');
  const gap = [above.bottom, top, ...images].join(', ');
  return `max(0px, calc(max(${gap}) - ${extraAbove} - ${extraBelow}))`;
}

/**
 * The gap between two blocks with no blank line between them, as a style
 * for one of the two edge lines: padding below the block above when that is
 * text, a heading or a rule (nothing drawn at its edge), the transparent
 * border below a hidden closing fence, the room the frontmatter box keeps
 * below its last line, else padding above the block below
 * when that is text, a heading or a comment. Null within one block (a
 * paragraph's lines, a quote's, a fence's), after a list other than before
 * a comment, between text and a list (their own classes space them) and for
 * blocks the editor leaves alone.
 */
function tightGap(
  prev: LineKind,
  prevClasses: readonly string[],
  next: LineKind,
  nextClasses: readonly string[],
  images: readonly string[],
  place: Place,
): { side: 'above' | 'below'; style: string } | null {
  prev = itemHeading(prev, next, place);
  // Text straight before a list has its own class (cm-md-li-after-text), and
  // two items' lines are spaced by theirs.
  if (next.t === 'li' && (prev.t === 'text' || prev.t === 'li')) return null;
  // The code of a fence that opens an item is on the item's own line, as are
  // the first cells of a table that does (shown as source), and a plain line
  // under an item's is the item's.
  if (
    prev.t === 'li' &&
    ((!prev.cont && ['cm-md-code', 'cm-md-source'].some((c) => prevClasses.includes(c))) ||
      next.t === 'text')
  )
    return null;
  // Two comments on adjacent lines are two blocks, spaced by their margins,
  // and so are two fences.
  const twoBlocks =
    (next.t === 'comment' && next.first) ||
    (next.t === 'code' && nextClasses.includes('cm-md-fence-open'));
  if (prev.t === next.t && prev.t !== 'h' && prev.t !== 'hr' && !twoBlocks) return null;
  const quoted = nextClasses.includes('cm-md-quote') && prevClasses.includes('cm-md-quote');
  // A quote's paragraphs and comments are spaced by quoteGapLines.
  if (quoted && [prev, next].every((k) => k.t === 'text' || k.t === 'comment')) return null;
  const above = marginsAbove(prev, next, place);
  const below = marginsBelow(next, place);
  if (!above || !below) return null;
  const gap = `max(${[above.bottom, topMarginAfter(prev, next, below.top), ...images].join(', ')})`;
  const flush = dropsNextMargin(prev) && ((next.t === 'h' && next.level >= 3) || next.t === 'hr');
  const extraBelow = flush ? '0px' : edgeExtra(next, nextClasses, 'top');
  const rest = `max(0px, calc(${gap} - ${extraBelow}))`;
  // Below an item the gap goes on the block under it: the item's last line
  // may be a later one than its own.
  if (prev.t === 'li')
    return (
      gapAbove(next, nextClasses, gap, quoted) ?? {
        side: 'above',
        style: `padding-bottom: ${rest}`,
      }
    );
  if (prev.t === 'text' || prev.t === 'h' || prev.t === 'hr')
    return { side: 'above', style: `padding-bottom: ${rest}` };
  // A widget below a quote takes no padding: a border, outside its rule.
  if (prev.t === 'quote' && ['mermaid', 'table', 'image', 'html'].includes(next.t))
    return {
      side: 'above',
      style: prevClasses.includes('cm-md-fence-hidden')
        ? fenceEdge('bottom', rest, prevClasses)
        : `border-bottom: max(0px, calc(${rest} - ${edgeExtra(prev, prevClasses, 'bottom')})) solid transparent`,
    };
  // Below the box, room on its last line that the tint leaves out. Not a
  // border: browsers round those to whole pixels.
  if (prev.t === 'frontmatter') return { side: 'above', style: `--mdr-frontmatter-gap: ${rest}` };
  // A hidden closing fence's transparent border is outside the code slab.
  if (prev.t === 'code' && prevClasses.includes('cm-md-fence-hidden') && !quoted)
    // The line's height is fixed (border-box): 0.75P of slab plus the border.
    return {
      side: 'above',
      style: `border-bottom-width: ${rest}; height: calc(0.75 * ${P} + ${rest})`,
    };
  if (next.t === 'text' || next.t === 'h' || next.t === 'comment' || next.t === 'li') {
    const left = `max(0px, calc(${gap} - ${edgeExtra(prev, prevClasses, 'bottom')}))`;
    return next.t === 'li' && next.opensCode
      ? gapAbove({ t: 'code' }, nextClasses, left, quoted)
      : { side: 'below', style: `padding-top: ${left}` };
  }
  if (prev.t === 'comment') return { side: 'above', style: `padding-bottom: ${rest}` };
  // Code in a quote draws nothing outside its slab.
  if (prev.t === 'code' && quoted) return gapAbove(next, nextClasses, gap, quoted);
  if (prev.t === 'code' && (next.t === 'image' || next.t === 'html'))
    return { side: 'above', style: fenceEdge('bottom', gap, prevClasses) };
  // A drawn image or raw HTML takes no padding.
  if (prev.t === 'image' || prev.t === 'html') return gapAbove(next, nextClasses, gap, quoted);
  return null;
}

/** A gap drawn on the first line of the block below it, all of it, or null
 *  for one whose first line cannot take it (a table, a diagram, an image). */
function gapAbove(
  next: LineKind,
  nextClasses: readonly string[],
  gap: string,
  quoted: boolean,
): { side: 'below'; style: string } | null {
  const below = (style: string) => ({ side: 'below' as const, style });
  switch (next.t) {
    case 'text':
    case 'h':
    case 'hr':
    case 'comment':
      return below(`padding-top: ${gap}`);
    case 'quote':
      return next.nested
        ? below(`padding-top: ${gap}; --mdr-quote-in: ${gap}`)
        : below(`--mdr-quote-top: ${gap}`);
    case 'code':
      return below(fenceEdge('top', gap, nextClasses, quoted));
    default:
      return null;
  }
}

/** Room outside a code slab, on its first or last fence line: a border, which
 *  the slab leaves out. The hidden fence's height is fixed, border and all. */
function fenceEdge(
  side: 'top' | 'bottom',
  gap: string,
  classes: readonly string[],
  quoted = false,
): string {
  // Between two blocks of one quote, its rule runs on through the room.
  const border = `border-${side}: ${gap} solid transparent${quoted ? '; --mdr-rule-area: border-box' : ''}`;
  return classes.includes('cm-md-fence-hidden')
    ? `${border}; height: calc(0.75 * ${P} + ${gap})`
    : border;
}

/** A range a block widget (blockWidgets.ts) draws in place of its lines. */
type Replaced = Span & { kind: string; island?: RenderedIsland };

/** What a line is, as far as the spacing between blocks is concerned. */
type LineKind =
  /** A drawn run of raw HTML (htmlIslands.ts), with what it has at its edges. */
  | { t: 'html'; top: IslandEdge; bottom: IslandEdge; ends?: boolean }
  | { t: 'edge' }
  /** `ends`: it is the last of its list item, over a block outside it. */
  | { t: 'h'; level: number; ends?: boolean }
  | { t: 'hr'; ends?: boolean }
  | {
      t: 'li';
      /** The item's own line. */
      at: number;
      depth: number;
      h?: number;
      /** From listSpacing: its list's first item's start, whether the list
       *  is loose, and whether it sits in a top-level bullet list. */
      list?: number;
      loose?: boolean;
      ulRoot?: boolean;
      /** From listSpacing too: the innermost item that starts on the line,
       *  where it is not this one, and an item that holds only a list. */
      inner?: ItemLine['inner'];
      bare?: boolean;
      /** The item sits in a quote. */
      quote?: boolean;
      /** The item opens with a quote, on this line. */
      opensQuote?: boolean;
      /** The item opens with a code block, whose fence is on this line. */
      opensCode?: boolean;
      /** Not the item's own line but a later paragraph of it, straight under
       *  a block nested in the item. */
      cont?: boolean;
    }
  /** A quote's line. `inner` is what it holds when that is not a paragraph
   *  and its margins may be the wider; `nested` for a quote in a quote. */
  | { t: 'quote'; inner?: LineKind; nested?: boolean }
  /** A line of a top-level HTML comment: `pre` when its body spans lines,
   *  `first` on the line it opens on, which tells two adjacent ones apart. */
  | { t: 'comment'; pre: boolean; first: boolean }
  | {
      t:
        | 'code'
        | 'mermaid'
        | 'table'
        | 'image'
        | 'block'
        | 'blank'
        | 'marker'
        | 'frontmatter'
        /** An HTML block that is only an image, drawn: the bare image. */
        | 'htmlimg'
        | 'text';
    };

/** A line that is nothing but a comment marker (drawn at zero height). */
/** A line that is nothing but a comment marker, from the parser's own
 *  marker pattern so the two never disagree on what a marker is. */
export const MARKER_ONLY_LINE = new RegExp(`^\\s*${createCommentMarkerRegex().source}\\s*$`);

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

interface ItemOnLine {
  list: number;
  loose: boolean;
  para: boolean;
  ulRoot: boolean;
}
type ItemLine = ItemOnLine & { inner?: ItemOnLine & { deeper: number }; bare: boolean };

export interface ListSpacing {
  /** Each list item's first line: its list (the start of the list's first
   *  item), whether that list is loose, whether the item's text on that line
   *  is a paragraph (its first block is one, starting there), and whether it
   *  sits in a top-level bullet list (see itemParagraph). Where two items
   *  start on one line (`- - a`), the outer one, whose indent the line
   *  takes, with the innermost as `inner`. `bare` is an item with no text of
   *  its own, only a list on the lines below: the page draws its marker beside
   *  that list's first item. */
  items: Map<number, ItemLine>;
  /** The lines of a loose list's item text, set as paragraphs: each item's
   *  first line and the lines of the paragraphs directly in it, and a line
   *  Shift+Enter just opened below one of them. */
  looseText: Set<number>;
  /** The first line of a paragraph that is not its item's first block, and
   *  the first line of that item. */
  paraStarts: Map<number, number>;
  /** A quote's empty lines (`>` and nothing else) between two items of a list
   *  in it, or two blocks of one item: the quote's blank lines. */
  quoteGaps: Set<number>;
  /** The first code line of a fence that opens a list item on the item's
   *  line: the rendered item's marker sits on it. */
  fenceFirst: Set<number>;
  /** The number the reading view gives each numbered item, by where its
   *  marker starts (listNumbers.ts). */
  numbers: Map<number, number>;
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
export function listSpacing(state: EditorState, tree: Tree = richTree(state)): ListSpacing {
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
  const paraStarts = new Map<number, number>();
  const quoteGaps = new Set<number>();
  const fenceFirst = new Set<number>();
  let numbered = false;
  // The empty line a key just opened is drawn as the line it becomes, so it
  // does not loosen the list it sits in.
  const open = opened?.line.number ?? 0;
  // A blank line strictly between the line `end` is on and the line `start`
  // is on (only blank lines and comment markers can lie between siblings).
  const blankBetween = (end: number, start: number, inList = true) => {
    const last = doc.lineAt(start).number - 1;
    let blank = false;
    for (let m = doc.lineAt(end).number + 1; m <= last; m++) {
      const text = doc.line(m).text;
      // A line the parser leaves blank once it strips a marker counts; one
      // it removes whole does not.
      if (m === open || !(BLANKISH.test(text) || markerBlankLine(text))) continue;
      blank = true;
      if (inList && text.includes('>')) quoteGaps.add(m);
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
  const loosened = new Set<number>();
  const lastBlock = (item: SyntaxNode | null) => {
    let block = item?.lastChild ?? null;
    while (block && notBlock(block)) block = block.prevSibling;
    return block;
  };
  const lastList = (list: SyntaxNode): SyntaxNode => {
    const block = lastBlock(list.lastChild);
    return block && LIST_NODES.has(block.name) ? lastList(block) : list;
  };
  // Whether each list (by its start) is, or is nested in, a bullet list at
  // the top of the document: the one the plugin's `> ul > li p` reaches.
  const ulRootOf = new Map<number, boolean>();
  const pending: {
    line: number;
    group: Group;
    ulRoot: boolean;
    para: boolean;
    bare: boolean;
    text: number[];
  }[] = [];
  tree.iterate({
    enter: (n) => {
      if (!LIST_WALK.has(n.name)) return false;
      if (!LIST_NODES.has(n.name)) return true;
      const list = n.node;
      if (n.name === 'OrderedList') numbered = true;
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
      // In a quote, remark takes a blank `>` before another quote or list for
      // one inside the list it follows: the innermost that ends there.
      let quoted = false;
      for (let p = parent; p && !quoted; p = p.parent) quoted = p.name === 'Blockquote';
      if (quoted) {
        let after = list.nextSibling;
        while (after && notBlock(after)) after = after.nextSibling;
        if (after && (after.name === 'Blockquote' || LIST_NODES.has(after.name)))
          if (blankBetween(contentEnd(list), after.from, false)) loosened.add(lastList(list).from);
      }
      if (loosened.has(list.from)) group.loose = true;
      let prevItem: SyntaxNode | null = null;
      for (let item = list.firstChild; item; item = item.nextSibling) {
        if (item.name !== 'ListItem') continue;
        // (Nor does one below a list in an item loosen the item's own list, there.)
        if (prevItem && blankBetween(contentEnd(prevItem), item.from))
          if (!quoted || !LIST_NODES.has(lastBlock(prevItem)?.name ?? '')) group.loose = true;
        prevItem = item;
        const first = doc.lineAt(item.from).number;
        // The item's first line is a paragraph only when its first block is
        // one, starting there: an empty item, or one that opens with a fence,
        // a quote or a table, has none in the reading view.
        let para = false;
        let bare = false;
        const text: number[] = [];
        let prevBlock: SyntaxNode | null = null;
        for (let c = item.firstChild; c; c = c.nextSibling) {
          if (notBlock(c)) continue;
          if (!prevBlock && (c.name === 'Paragraph' || c.name === 'Task')) {
            para = doc.lineAt(c.from).number === first;
            if (para) text.push(first);
          }
          if (!prevBlock && LIST_NODES.has(c.name)) bare = doc.lineAt(c.from).number > first;
          const code = !prevBlock && c.name === 'FencedCode' && c.getChild('CodeText');
          if (code && doc.lineAt(c.from).number === first)
            fenceFirst.add(doc.lineAt(code.from).number);
          if (prevBlock && blankBetween(contentEnd(prevBlock), c.from))
            if (!quoted || !LIST_NODES.has(prevBlock.name)) group.loose = true;
          if (c.name === 'Paragraph' || c.name === 'Task') {
            const from = doc.lineAt(c.from).number;
            const to = doc.lineAt(c.to).number;
            for (let ln = Math.max(from, first + 1); ln <= to; ln++) text.push(ln);
            if (prevBlock && from > first) paraStarts.set(from, first);
          }
          prevBlock = c;
        }
        pending.push({ line: first, group, ulRoot, para, bare, text });
      }
      return true;
    },
  });
  // Outer lists are walked first, so the first item set on a line is the
  // outermost.
  for (const { line, group, ulRoot, para, bare, text } of pending) {
    const item = { list: group.id, loose: group.loose, para, ulRoot };
    const outer = items.get(line);
    if (!outer) items.set(line, { ...item, bare });
    else outer.inner = { ...item, deeper: (outer.inner?.deeper ?? 0) + 1 };
    if (group.loose) for (const ln of text) looseText.add(ln);
  }
  // A line Shift+Enter opened in a loose item's text is already a line of
  // that paragraph, so typing into it moves nothing.
  if (opened?.afterBreak && looseText.has(open - 1)) looseText.add(open);
  const numbers = numbered ? listNumbers(doc.toString(), tree) : new Map<number, number>();
  return { items, looseText, paraStarts, quoteGaps, fenceFirst, numbers };
}

function addContextClasses(
  state: EditorState,
  lists: ListSpacing,
  ranges: readonly { from: number; to: number }[],
  replaced: readonly Replaced[],
  lineDecos: ReadonlyMap<number, string[]>,
  /** The empty line the caret was put on to type a paragraph (openLine). */
  openText: number,
  imageEdges: readonly ImageEdge[],
  /** The last lines of the blocks that end in an image which keeps its bottom
   *  margin, no gap taking it over. */
  keptMargins: Set<number>,
  /** The hidden raw HTML the page has an empty element for. */
  empties: readonly { line: number; margin: string }[],
  addLineClass: (pos: number, cls: string) => void,
  addLineStyle: (pos: number, style: string) => void,
  onActiveLine: (pos: number) => boolean,
): string | null {
  const { doc } = state;
  const kinds = new Map<number, LineKind>();
  // A line a soft break joined to the one before it is part of that visual
  // line, so, like a marker-only line, it is stepped over: the block ends (or
  // goes on) where the visual line does.
  const joined = joinedLines(state);
  const quiet = !!state.field(revealField, false)?.quiet;
  // Which block widget, if any, covers each line: looked up per line, not
  // scanned per line (that made the rebuild O(lines x widgets)).
  const replacedByLine = new Map<number, Replaced>();
  for (const r of replaced) {
    const last = doc.lineAt(Math.max(r.from, Math.min(r.to - 1, doc.length))).number;
    for (let n = doc.lineAt(r.from).number; n <= last; n++) replacedByLine.set(n, r);
  }
  // The image margins the gaps take over (ImageEdge), on the block's first
  // visual line and its last: a line joined to the one before it, or a
  // setext heading's underline, hands its edge to that line.
  const imgTop = new Map<number, string>();
  const imgBottom = new Map<number, string>();
  const visualLast = (n: number) => {
    while (
      n > 1 &&
      (joined.has(n) || (lineDecos.get(doc.line(n).from) ?? []).includes('cm-md-setext-under'))
    )
      n--;
    return n;
  };
  for (const e of imageEdges) {
    if (e.side === 'top') imgTop.set(e.line, e.margin);
    else imgBottom.set(visualLast(e.line), e.margin);
  }
  for (const r of replaced) {
    if (r.kind !== 'image') continue;
    // A paragraph that is only an image (blockWidgets.ts): its margins.
    let block: SyntaxNode | null = richTree(state).resolveInner(r.to, -1);
    while (block && block.name !== 'Paragraph') block = block.parent;
    if (!block) continue;
    const flush = imageEdgeFlush(state, block, true, true);
    const first = doc.lineAt(r.from).number;
    const last = doc.lineAt(Math.max(r.from, r.to - 1)).number;
    if (flush.top) imgTop.set(first, imageMargin('Paragraph'));
    if (flush.bottom) imgBottom.set(visualLast(last), imageMargin('Paragraph'));
    else keptMargins.add(last);
  }
  const hasImages = imgTop.size > 0 || imgBottom.size > 0;
  // The lines around a hidden comment's own (cm-md-hidden-line) outside a
  // quote (quoteGapLines spaces those): the reading view drops the comment,
  // so it and the blank and marker lines beside it are one space between the
  // blocks on either side. The comment's first line draws it, so the arrow
  // keys, which pass over a folded line, still land there; the others fold.
  // At the document's edge there is no space to draw, and in a list item,
  // with no blank line among them, the item goes straight on.
  const hiddenRuns = new Map<number, 'gap' | 'fold'>();
  {
    const classesOf = (n: number) => lineDecos.get(doc.line(n).from) ?? [];
    const hiddenLine = (n: number) => classesOf(n).includes('cm-md-hidden-line');
    const blank = (n: number) => {
      const text = doc.line(n).text;
      return n !== openText && (isBlank(text) || markerBlankLine(text));
    };
    // The document's own last line, when empty, stays as it is: the caret
    // goes there, and a run that reaches it is at the edge anyway.
    const end = isBlank(doc.line(doc.lines).text) ? doc.lines - 1 : doc.lines;
    const inRun = (n: number) =>
      n <= end &&
      !classesOf(n).includes('cm-md-quote') &&
      (hiddenLine(n) || blank(n) || MARKER_GONE_LINE.test(doc.line(n).text));
    for (let n = 1; n <= doc.lines; n++) {
      if (hiddenRuns.has(n) || !hiddenLine(n) || !inRun(n)) continue;
      let a = n;
      while (a > 1 && inRun(a - 1)) a--;
      let b = n;
      while (b < end && inRun(b + 1)) b++;
      let blanks = false;
      for (let m = a; m <= b; m++) if (!hiddenLine(m) && blank(m)) blanks = true;
      const edge = a === 1 || b >= end;
      const draws = !edge && (blanks || !inContainer(state, n));
      for (let m = a; m <= b; m++) hiddenRuns.set(m, draws && m === n ? 'gap' : 'fold');
    }
    // Blank lines above the first block: the page has nothing of them. The
    // caret is kept off them (caretPlacement), but where it gets there all
    // the same its line shows.
    for (let n = 1, last = leadingBlanks(doc); n <= last; n++)
      if (n !== openText && !onActiveLine(doc.line(n).from)) hiddenRuns.set(n, 'fold');
  }
  const classesAt = (n: number): readonly string[] =>
    n < 1 || n > doc.lines ? [] : (lineDecos.get(doc.line(n).from) ?? []);
  const isQuoted = (n: number) => classesAt(n).includes('cm-md-quote');
  // A quote's `>` lines between two of its blocks, where one is not a
  // paragraph (quoteGapLines spaces those): one margin, drawn on the caret's
  // line or the first, the others taking no room. Not the ones at the
  // quote's own top or bottom.
  const quoteBlanks = new Map<number, 'gap' | 'fold'>();
  {
    const openQuote = openQuoteLine(state)?.number;
    const empty = (n: number) => {
      const classes = classesAt(n);
      return (
        n !== openQuote &&
        classes.includes('cm-md-quote') &&
        !classes.some((c) => /^cm-md-(quote-(gap|fold|edge)|code|source|li)$/.test(c)) &&
        !lists.quoteGaps.has(n) &&
        /^[ \t>]*$/.test(doc.line(n).text)
      );
    };
    const quoted: number[] = [];
    for (const [pos, classes] of lineDecos)
      if (classes.includes('cm-md-quote')) quoted.push(doc.lineAt(pos).number);
    let past = 0;
    for (const n of quoted.sort((a, b) => a - b)) {
      if (n <= past || !empty(n)) continue;
      let b = n;
      while (b < doc.lines && empty(b + 1)) b++;
      if (isQuoted(n - 1) && isQuoted(b + 1)) {
        let at = n;
        for (let m = n; m <= b; m++) if (onActiveLine(doc.line(m).from)) at = m;
        for (let m = n; m <= b; m++) quoteBlanks.set(m, m === at ? 'gap' : 'fold');
      }
      past = b;
    }
  }
  const kindOf = (n: number): LineKind => {
    if (n < 1 || n > doc.lines) return { t: 'edge' };
    const cached = kinds.get(n);
    if (cached) return cached;
    const kind = baseKindOf(n);
    kinds.set(n, kind);
    return kind;
  };
  // A later paragraph of the item whose own line is `n`, as a block.
  const laterText = (n: number): LineKind | null => {
    const kind = kindOf(n);
    if (kind.t !== 'li') return null;
    const loose = !!lists.items.get(n)?.loose;
    return { ...kind, h: undefined, opensQuote: false, opensCode: false, cont: true, loose };
  };
  const baseKindOf = (n: number): LineKind => {
    const rep = replacedByLine.get(n);
    // Whatever its lines are, none of them is drawn.
    if (rep?.island) return { t: 'html', top: rep.island.top, bottom: rep.island.bottom };
    const run = hiddenRuns.get(n);
    if (run) return { t: run === 'gap' ? 'blank' : 'marker' };
    const line = doc.line(n);
    let kind: LineKind = { t: 'text' };
    const classes = lineDecos.get(line.from) ?? [];
    const heading = classes.map((c) => /^cm-md-h(\d)$/.exec(c)).find(Boolean);
    if (
      joined.has(n) ||
      classes.includes('cm-md-setext-under') ||
      classes.includes('cm-md-h-cont') ||
      classes.includes('cm-md-quote-edge') ||
      quoteBlanks.get(n) === 'fold'
    )
      kind = { t: 'marker' };
    else if (classes.includes('cm-md-li-cont')) {
      // Passed over as the item's own text, unless a block nested in the item
      // ends on the line above, which it is then spaced from.
      const own = lists.paraStarts.get(n);
      const above = classesAt(n - 1);
      const under =
        above.includes('cm-md-code') ||
        (above.includes('cm-md-quote') && !isQuoted(n)) ||
        above.some((c) => /^cm-md-(h\d|hr-line|setext-under)$/.test(c));
      kind = (own !== undefined && under ? laterText(own) : null) ?? { t: 'marker' };
    } else if (rep) kind = { t: rep.kind as 'table' | 'image' | 'mermaid' | 'block' };
    // A quote's empty line between two items of its list is the gap between
    // them, as a blank line is outside a quote.
    else if (lists.quoteGaps.has(n) || quoteBlanks.has(n)) kind = { t: 'blank' };
    // A heading inside a list item belongs to the list, as far as the
    // spacing between blocks goes.
    else if (classes.includes('cm-md-li')) {
      const indent = classes.map((c) => /^cm-md-indent-(\d)$/.exec(c)).find(Boolean);
      const item = lists.items.get(n);
      kind = {
        t: 'li',
        at: n,
        depth: indent ? Number(indent[1]) : 0,
        h: heading ? Number(heading[1]) : undefined,
        list: item?.list,
        // An item's text is a paragraph only in a loose list, and only when
        // the item opens with one (a heading, a fence or nothing is none).
        loose: !!item?.loose && !!item?.para && !heading,
        ulRoot: item?.ulRoot,
        quote: classes.includes('cm-md-quote') && !classes.includes('cm-md-quote-at-mark'),
        opensQuote: classes.includes('cm-md-quote-at-mark'),
        opensCode: classes.includes('cm-md-code'),
        inner: item?.inner,
        // As a mark is, hidden until the reader's first move in edit mode.
        bare: !!item?.bare && (quiet || !onActiveLine(line.from)),
      };
    } else if (classes.includes('cm-md-quote')) {
      const inner = insideQuote(n, { t: 'quote' });
      kind = inner.t === 'h' || inner.t === 'hr' ? { t: 'quote', inner } : { t: 'quote' };
    } else if (heading) kind = { t: 'h', level: Number(heading[1]) };
    else if (classes.includes('cm-md-mermaid')) kind = { t: 'mermaid' };
    else if (classes.includes('cm-md-code')) kind = { t: 'code' };
    else if (classes.includes('cm-md-source')) kind = { t: 'table' };
    else if (classes.includes('cm-md-frontmatter')) kind = { t: 'frontmatter' };
    else if (classes.includes('cm-md-frontmatter-source')) kind = { t: 'block' };
    else if (classes.includes('cm-md-hr-line')) kind = { t: 'hr' };
    else if (classes.includes('cm-md-html-image')) kind = { t: 'htmlimg' };
    // A marker line as the reading view gets it: gone, or a blank line.
    else if (MARKER_GONE_LINE.test(line.text)) kind = { t: 'marker' };
    else if (markerBlankLine(line.text)) kind = { t: 'blank' };
    else if (classes.includes('cm-md-html-comment'))
      kind = {
        t: 'comment',
        pre: classes.includes('cm-md-html-comment-pre'),
        first: classes.includes('cm-md-html-comment-first'),
      };
    else if (n === openText) kind = { t: 'text' };
    else if (isBlank(line.text)) kind = { t: 'blank' };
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
    if (k.t !== 'quote') return k;
    const classes = classesAt(n);
    const heading = classes.map((c) => /^cm-md-h(\d)$/.exec(c)).find(Boolean);
    if (heading) return { t: 'h', level: Number(heading[1]) };
    if (classes.includes('cm-md-mermaid')) return { t: 'mermaid' };
    if (classes.includes('cm-md-code')) return { t: 'code' };
    if (classes.includes('cm-md-source')) return { t: 'table' };
    if (classes.includes('cm-md-hr-line')) return { t: 'hr' };
    if (classes.includes('cm-md-quote-comment')) return { t: 'comment', pre: false, first: true };
    if (classes.includes('cm-md-quote-comment-pre'))
      return { t: 'comment', pre: true, first: true };
    if (classes.includes('cm-md-quote-nested')) return { t: 'quote', nested: true };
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

  // The image margins the gap between lines `up` and `down` takes over: the
  // one at the bottom of the block that ends above it and the one at the top
  // of the block that starts below, past what neither draws.
  let upRun = { from: 1, to: 0 };
  let downRun = { from: 1, to: 0 };
  const gapImages = (up: number, down: number): string[] => {
    if (!hasImages) return [];
    const passed = (n: number) =>
      n >= 1 &&
      n <= doc.lines &&
      (hiddenRuns.has(n) ||
        MARKER_GONE_LINE.test(doc.line(n).text) ||
        kindOf(n).t === 'blank' ||
        classesAt(n).some((c) => /^cm-md-quote-(fold|gap)$/.test(c)));
    // The lines come in order, so the last run passed over is most often the
    // one asked for again.
    if (up >= upRun.from && up <= upRun.to) up = upRun.from - 1;
    else {
      const to = up;
      while (passed(up))
        if (up === upRun.to) up = upRun.from - 1;
        else up--;
      upRun = { from: up + 1, to };
    }
    if (down >= downRun.from && down <= downRun.to) down = downRun.to + 1;
    else {
      const from = down;
      while (passed(down)) down++;
      downRun = { from, to: down - 1 };
    }
    return [up < 1 ? undefined : imgBottom.get(visualLast(up)), imgTop.get(down)].filter(
      (m): m is string => !!m,
    );
  };

  // The line of the innermost item that line `n`'s block is in, or 0. An item
  // is in the one its list is in.
  const itemOf = (n: number, k: LineKind): number => {
    if (n < 1 || n > doc.lines) return 0;
    if (k.t === 'li' && k.cont) return k.at;
    const line = doc.line(n);
    const lead = /^[ \t>]*/.exec(line.text)![0].length;
    let node: SyntaxNode | null = richTree(state).resolveInner(line.from + lead, 1);
    for (; node; node = node.parent) {
      if (node.name !== 'ListItem') continue;
      const at = doc.lineAt(node.from).number;
      if (k.t !== 'li' || at < n) return at;
    }
    return 0;
  };
  // Where the block at line `n` is: in the item that `prev`, the block above
  // it at line `up`, is or is in, or out of it.
  const place = (up: number, prev: LineKind, n: number, k: LineKind): Place => {
    if (!['li', 'h', 'hr', 'html'].includes(prev.t)) return 'same';
    const item = prev.t === 'li' ? prev.at : itemOf(up, prev);
    if (prev.t !== 'li' && item && k.t === 'li' && !k.cont && k.list !== undefined)
      if (doc.lineAt(k.list).number < n) return 'next';
    const own = item ? itemOf(n, k) : 0;
    return own === item ? 'same' : own ? 'outer' : 'out';
  };

  // The margins of the empty elements between lines `a` and `b`, which part a
  // heading from what follows it.
  const between = (a: number, b: number) => {
    const out: string[] = [];
    for (let i = b - a > 1 ? firstPast(empties, (e) => e.line, a) : empties.length; ; i++) {
      if (i >= empties.length || empties[i].line >= b) return out;
      out.push(empties[i].margin);
    }
  };
  const parted = (k: LineKind, a: number, b: number): LineKind =>
    dropsNextMargin(k) && between(a, b).length ? ({ ...k, ends: true } as LineKind) : k;

  // The block above a run of blank lines, which draws as one.
  const aboveBlanks = (prev: { n: number; kind: LineKind }) => {
    while (prev.kind.t === 'blank') prev = above(prev.n);
    return prev;
  };

  // The nearest block above, as step has it, except that an item's later
  // paragraph (blank lines, then lines read as the item's own) stands for the
  // item, wherever its own line is.
  const above = (n: number): { n: number; kind: LineKind } => {
    const prev = step(n, -1);
    const item = prev.kind.t === 'blank' ? lists.paraStarts.get(prev.n + 1) : undefined;
    const kind = item === undefined ? null : laterText(item);
    return item !== undefined && kind ? { n: item, kind } : prev;
  };

  // The same for a line right under it. A list that ends a quote is the quote,
  // from outside.
  const aboveLine = (n: number) => {
    const prev = above(n);
    return prev.kind.t === 'li' && prev.kind.quote && !isQuoted(n)
      ? { n: prev.n, kind: { t: 'quote' } as LineKind }
      : prev;
  };

  for (const { from, to } of ranges) {
    const first = doc.lineAt(from).number;
    const last = doc.lineAt(to).number;
    for (let n = first; n <= last; n++) {
      const line = doc.line(n);
      const k = kindOf(n);
      if (hiddenRuns.get(n) === 'fold') addLineClass(line.from, 'cm-md-hidden-fold');
      // The gap between two of a quote's paragraphs (quoteGapLines).
      const quoteGap = classesAt(n).find((c) => /^cm-md-quote-(gap|tight)/.test(c));
      if (quoteGap && hasImages) {
        const images = gapImages(n - 1, quoteGap === 'cm-md-quote-gap' ? n + 1 : n);
        if (images.length) addLineStyle(line.from, `--mdr-image-gap: ${widest(images)}`);
      }
      if (quoteBlanks.get(n) === 'fold') addLineClass(line.from, 'cm-md-quote-fold');
      if (k.t !== 'blank' && k.t !== 'marker') {
        // Two blocks with no blank line between them (a heading straight
        // after text, text straight after a closing fence): the rendered gap
        // goes on whichever of the two lines draws nothing at its edge.
        // Two lines of one quote, as the blocks they are inside it.
        const prev = aboveLine(n);
        const both = isQuoted(n) && isQuoted(prev.n);
        const tight = tightGap(
          both ? insideQuote(prev.n, prev.kind) : prev.kind,
          classesAt(prev.n),
          both ? insideQuote(n, k) : k,
          classesAt(n),
          gapImages(n - 1, n),
          place(prev.n, prev.kind, n, k),
        );
        // An item's text may end on a later line than the one it starts on.
        let last = prev.kind.t === 'li' ? n - 1 : prev.n;
        // Nor need an underlined heading's.
        while (last < n - 1 && classesAt(last + 1).includes('cm-md-h-cont')) last++;
        while (joined.has(last)) last--;
        if (tight?.side === 'above') addLineStyle(doc.line(last).from, tight.style);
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
        // Several blank lines draw as one, this one (foldExtraBlanks). `end`
        // is the last of them; a later paragraph of an item right under it is
        // the block below, though step passes over its lines.
        let end = n;
        while (
          next.kind.t === 'blank' &&
          prev.kind.t !== 'blank' &&
          !lists.paraStarts.has(end + 1)
        ) {
          end = next.n;
          next = step(end, 1);
        }
        // A quote's own blank line between two blocks of a list in it: the
        // blocks are spaced as inside the quote, whose margins and edges lie
        // beyond its first and last lines.
        if (lists.quoteGaps.has(n) || quoteBlanks.has(n)) {
          prev = { n: prev.n, kind: insideQuote(prev.n, prev.kind) };
          next = { n: next.n, kind: insideQuote(next.n, next.kind) };
        }
        // Above a later paragraph of an item, that paragraph is the block
        // below (step passes over its lines, which read as the item's own).
        const item = lists.paraStarts.get(end + 1);
        if (item !== undefined && !(prev.kind.t === 'li' && !prev.kind.h)) {
          const kind = laterText(item);
          if (kind) next = { n: end + 1, kind: insideQuote(item, kind) };
        }
        // A second paragraph in an item: the paragraphs' margins.
        const images = [...gapImages(n - 1, end + 1), ...between(prev.n, next.n)];
        const gap =
          prev.kind.t === 'li' && item !== undefined && !prev.kind.h
            ? widest([prev.kind.opensQuote ? S('quote') : itemParagraph(prev.kind), ...images])
            : blankGap(
                parted(prev.kind, prev.n, next.n),
                lineDecos.get(doc.line(Math.max(prev.n, 1)).from) ?? [],
                next.kind,
                lineDecos.get(doc.line(Math.min(next.n, doc.lines)).from) ?? [],
                images,
                place(prev.n, prev.kind, next.n, next.kind),
                lists.quoteGaps.has(n),
              );
        if (gap) addLineStyle(line.from, `--mdr-gap: ${gap}`);
      } else if (k.t === 'h' && k.level === 2) {
        // An h2 keeps its margin as the page's first block too: the class that
        // sets it outweighs the page's rule for that block.
        if (step(n, -1).kind.t === 'edge') addLineStyle(line.from, `padding-top: ${S('h2-top')}`);
      } else if (k.t === 'table' && !replacedByLine.has(n)) {
        // A table shown as source, where its grid keeps its margin too.
        if (step(n, -1).kind.t === 'edge') addLineStyle(line.from, `padding-top: ${S('table')}`);
      } else if (k.t === 'code') {
        if (step(n, -1).kind.t === 'edge' && classesAt(n).includes('cm-md-fence-hidden'))
          addLineStyle(line.from, fenceEdge('top', '0px', classesAt(n)));
      } else if ((k.t === 'h' && k.level >= 3) || k.t === 'hr') {
        // The typography plugin's `h2 + *`, `h3 + *` and `h4 + *` rule: no
        // top margin right after one of those headings (an h2 keeps its own),
        // nor on the page's first block.
        const prev = step(n, -1);
        const up = aboveBlanks(prev);
        const before = parted(itemHeading(up.kind, k, place(up.n, up.kind, n, k)), up.n, n);
        if (dropsNextMargin(before) || (k.t === 'h' && prev.kind.t === 'edge'))
          addLineClass(line.from, k.t === 'hr' ? 'cm-md-hr-flush' : 'cm-md-h-flush');
      } else if (k.t === 'quote') {
        // The quote's own first and last lines, whose edges it draws.
        const prev = step(n, -1);
        const first = !isQuoted(prev.n);
        const last = !isQuoted(step(n, 1).n);
        const inner = insideQuote(n, k);
        if (first) {
          addLineClass(line.from, 'cm-md-quote-first');
          // The page's first block loses its margin, not its text's.
          if (prev.kind.t === 'edge')
            addLineStyle(
              line.from,
              `--mdr-quote-top: ${widest([blockMargins(inner)?.top ?? S('text'), ...gapImages(n - 1, n)])}`,
            );
        }
        if (last) addLineClass(line.from, 'cm-md-quote-last');
        if (drawnRule(inner, classesAt(n))) {
          if (first && prev.kind.t !== 'edge')
            addLineStyle(line.from, `--mdr-quote-top: ${RULE_PAD}`);
          if (last) addLineStyle(line.from, `--mdr-quote-bottom: ${RULE_PAD}`);
        }
        if (!first && ((inner.t === 'h' && inner.level >= 3) || inner.t === 'hr')) {
          const before = aboveBlanks(prev);
          if (dropsNextMargin(insideQuote(before.n, before.kind)))
            addLineClass(line.from, inner.t === 'hr' ? 'cm-md-hr-flush' : 'cm-md-h-flush');
        }
      } else if (k.t === 'li' && !k.cont) {
        const up = aboveLine(n);
        const both = isQuoted(n) && isQuoted(up.n);
        const prev = lowerItem(both ? insideQuote(up.n, up.kind) : up.kind);
        const below = step(n, 1);
        const next = below.kind;
        if (prev.t !== 'li') addLineClass(line.from, 'cm-md-li-first');
        // A list straight after a paragraph line, with no blank line between
        // (a list may interrupt a paragraph): the rendered view still puts
        // the paragraph gap there, which a blank line would otherwise draw.
        const afterText = prev.t === 'text' && k.depth === 0 && (both || !inContainer(state, up.n));
        if (afterText) addLineClass(line.from, 'cm-md-li-after-text');
        if (next.t !== 'li') addLineClass(line.from, 'cm-md-li-last');
        // Into a nested list, or back out of one, at any depth.
        if (prev.t === 'li' && k.depth > prev.depth) addLineClass(line.from, 'cm-md-li-nest-in');
        if (prev.t === 'li' && k.depth < prev.depth) addLineClass(line.from, 'cm-md-li-after-nest');
        // A list that opens a quote draws the quote's edge above it.
        const quoteTop = k.quote && !inQuote(n, -1);
        if (quoteTop) addLineClass(line.from, 'cm-md-quote-first');
        // A list that opens the document: the page's first block loses its
        // top margin, but only the list's own. Its first item's margin, and
        // the paragraph or heading that item opens with, still collapse into
        // a gap above it, where elsewhere a blank line would draw the gap.
        const docTop = prev.t === 'edge';
        // A list of another kind straight under the last one's items: two
        // lists on the page, with a list's margins between them.
        const newList =
          prev.t === 'li' &&
          k.depth <= prev.depth &&
          k.list !== undefined &&
          k.list !== prev.list &&
          doc.lineAt(k.list).number === n;
        // Next to a loose list's item: the gap above as one length (a blank
        // line above draws it instead). Tight lists keep their classes.
        // The quote or fence nested in the item above, straight above this
        // one, has its own gap already (tightGap).
        const underBlock = prev.t !== 'li' && prev.t !== 'text' && prev.t !== 'blank' && !docTop;
        const images = prev.t === 'blank' ? [] : gapImages(n - 1, n);
        if (
          (k.loose ||
            images.length > 0 ||
            k.h ||
            k.opensQuote ||
            k.opensCode ||
            (prev.t === 'li' && (prev.loose || prev.h || prev.opensQuote)) ||
            quoteTop ||
            docTop ||
            newList) &&
          !(underBlock && !quoteTop)
        ) {
          const own =
            (newList
              ? widest([
                  k.depth === 0 ? S('text') : NEST_GAP,
                  itemEdge(prev, 'bottom', false),
                  itemEdge(k, 'top', false),
                ])
              : listGap(prev, k)) ??
            (afterText
              ? widest([S('text'), itemEdge(k, 'top', false)])
              : prev.t === 'li'
                ? ITEM_GAP
                : docTop
                  ? k.quote
                    ? S('text')
                    : widest([ITEM_GAP, itemEdge(k, 'top', false)])
                  : null);
          const gap = own && images.length ? widest([own, ...images]) : own;
          // The quote's rule starts at its first line's text.
          if (quoteTop)
            addLineStyle(
              line.from,
              gap && docTop
                ? `--mdr-quote-top: ${gap}; padding-top: ${gap}`
                : `padding-top: ${gap ? `calc(${gap} + 0.35 * ${P})` : 'var(--mdr-quote-top, calc(0.35 * var(--mdr-prose)))'}`,
            );
          // Outside the slab of the code it opens with, which takes padding in.
          else if (k.opensCode)
            addLineStyle(
              line.from,
              `padding-top: 0${gap ? `; ${fenceEdge('top', gap, classesAt(n), k.quote)}` : ''}`,
            );
          else addLineStyle(line.from, `padding-top: ${gap ?? '0px'}`);
          if (k.opensQuote) addLineStyle(line.from, `--mdr-quote-top: ${gap ?? '0px'}`);
        }
        // An item that holds only a list takes no room but the gap above it,
        // which is the widest of its own and that list's: its marker is drawn
        // over the line below.
        if (k.bare && next.t === 'li' && below.n === n + 1) {
          addLineClass(line.from, 'cm-md-li-bare');
          if (prev.t === 'li' || docTop)
            addLineStyle(
              line.from,
              `padding-top: ${prev.t === 'li' && prev.bare ? '0px' : widest([NEST_GAP, itemEdge(k, 'top', false), itemEdge(next, 'top', true)])}`,
            );
        }
        if (prev.t === 'li' && prev.bare && up.n === n - 1)
          addLineStyle(line.from, 'padding-top: 0px');
      }
      // And below the line that closes it, the item's own or one of its later
      // lines.
      const own = lineDecos.get(line.from) ?? [];
      if (
        own.includes('cm-md-quote') &&
        !own.includes('cm-md-quote-at-mark') &&
        (k.t === 'li' || own.includes('cm-md-li-cont')) &&
        !inQuote(n, 1)
      ) {
        addLineClass(line.from, 'cm-md-quote-last');
        addLineStyle(line.from, `padding-bottom: calc(0.35 * ${P})`);
      }
    }
  }

  // What the page has below its last block, that block's own margin, less what
  // its last line and the blank line a file ends in already draw. With the
  // page scrolled to its end, any difference would move the text on a switch
  // between the views.
  const last = aboveBlanks(step(doc.lines + 1, -1));
  if (last.kind.t === 'edge') return null;
  let n = doc.lines;
  // Several blank lines are drawn as one, but for a review marker among them.
  let blanks = 0;
  for (; n > 1 && ['blank', 'marker'].includes(kindOf(n).t); n--) {
    const { text } = doc.line(n);
    if (!isBlank(text) && !MARKER_GONE_LINE.test(text)) break;
    if (kindOf(n).t === 'blank' && kindOf(n - 1).t !== 'blank') blanks++;
  }
  const blank = blanks ? ` - ${blanks} * ${S('text')}` : '';
  if (keptMargins.has(n)) return `calc(0px${blank})`;
  const own = blockMargins(last.kind)?.bottom ?? S('text');
  const bottom = last.kind.t !== 'li' && itemOf(last.n, last.kind) ? widest([S('text'), own]) : own;
  return `calc(${bottom} - ${edgeExtra(last.kind, classesAt(last.n), 'bottom')}${blank})`;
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
/**
 * Backspace past the spaces hidden after an image: they are not drawn, so
 * the caret goes to the image's end (revealing it) instead of deleting them.
 */
function stepOverImageGap(view: EditorView): boolean {
  const { main, ranges } = view.state.selection;
  // One caret only: moving it would drop the others.
  if (ranges.length > 1 || !main.empty) return false;
  const gap = view.plugin(richPlugin)?.imageGaps.find((g) => g.to === main.from);
  if (!gap) return false;
  view.dispatch({ selection: { anchor: gap.from }, userEvent: 'select' });
  return true;
}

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
  if (!forward && stepOverImageGap(view)) return true;
  const atomic = plugin.atomic;
  let hit: { from: number; to: number } | null = null;
  atomic.between(main.from, main.from, (from, to, deco) => {
    if (from < to && (forward ? from === main.from : to === main.from))
      hit = { from: forward ? from : (deco.spec.out ?? from), to };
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
    {
      key: 'Backspace',
      run: (view) => deleteMarker(view, false),
      shift: (view) => deleteMarker(view, false),
    },
    { key: 'Delete', run: (view) => deleteMarker(view, true) },
    // Deleting the word before the spaces hidden after an image would take
    // the image with them: the caret goes to the image first, as Backspace.
    { key: 'Mod-Backspace', mac: 'Alt-Backspace', run: stepOverImageGap },
    // And deleting to the line's start, which from the row the image opens
    // would take only those spaces.
    { mac: 'Mod-Backspace', run: stepOverImageGap },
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
    EditorView.contentAttributes.of((view) => {
      const end = view.plugin(richPlugin)?.pageEnd;
      return end ? { style: `--mdr-page-end: ${end}` } : null;
    }),
    focusField,
    revealField,
    revealGuard,
    // Filters run last to first: this one after those that change or refuse a
    // delete (the two below, and the comment layer's, registered later still).
    renumberOnDelete,
    keepHiddenComments,
    keepHiddenFences,
    richPlugin,
    // (Of two marks on the same text the one of lower precedence is outside.)
    Prec.lowest(
      EditorView.decorations.of((view) => view.plugin(richPlugin)?.outer ?? Decoration.none),
    ),
    EditorView.atomicRanges.of((view) => view.plugin(richPlugin)?.atomic ?? Decoration.none),
    EditorView.blockWrappers.of((view) => view.plugin(richPlugin)?.wrappers ?? RangeSet.empty),
    codeScroll(),
    nestedCodeKeys(),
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
    outer: DecorationSet;
    atomic: DecorationSet;
    blockMarks: BlockMark[];
    imageGaps: Span[];
    wrappers: RangeSet<BlockWrapper>;
    pageEnd: string | null;
    key: string;
    constructor(view: EditorView) {
      ({
        decorations: this.decorations,
        outer: this.outer,
        atomic: this.atomic,
        blockMarks: this.blockMarks,
        imageGaps: this.imageGaps,
        wrappers: this.wrappers,
        pageEnd: this.pageEnd,
      } = buildRichDecorations(view));
      this.key = richKey(view.state);
    }
    update(u: ViewUpdate) {
      // The set covers the whole document, so a rebuild is only needed when
      // its inputs change: the text, the parse, the context, the selection
      // (which lines and inline spans are revealed; any caret move counts,
      // so moving between spans on one line updates) or the held reveal. A scroll on its
      // own is none of those.
      const key = richKey(u.state);
      if (
        u.docChanged ||
        key !== this.key ||
        u.startState.facet(richContext) !== u.state.facet(richContext) ||
        u.startState.facet(commentVisibility) !== u.state.facet(commentVisibility) ||
        u.startState.field(blockWidgetsField) !== u.state.field(blockWidgetsField) ||
        u.startState.field(revealField) !== u.state.field(revealField) ||
        syntaxTree(u.startState) !== syntaxTree(u.state)
      ) {
        ({
          decorations: this.decorations,
          outer: this.outer,
          atomic: this.atomic,
          blockMarks: this.blockMarks,
          imageGaps: this.imageGaps,
          wrappers: this.wrappers,
          pageEnd: this.pageEnd,
        } = buildRichDecorations(u.view));
        this.key = key;
      }
    }
  },
  { decorations: (v) => v.decorations },
);
