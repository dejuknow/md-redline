import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  type RefObject,
} from 'react';
import {
  Compartment,
  EditorState,
  StateEffect,
  StateField,
  Transaction,
  type Line,
  type Text,
} from '@codemirror/state';
import {
  BlockType,
  Decoration,
  type DecorationSet,
  EditorView,
  keymap,
  drawSelection,
} from '@codemirror/view';
import { history, historyKeymap, defaultKeymap, indentWithTab } from '@codemirror/commands';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { languages } from '@codemirror/language-data';
import {
  MARKER_ONLY_LINE,
  caretOffSpans,
  frontmatterLines,
  isFenceLine,
  isRuleLine,
  quietReveal,
  visibleTextStart,
  richMarkdown,
  setFocus,
} from './richMarkdown';
import { syntaxTree } from '@codemirror/language';
import type { SyntaxNode } from '@lezer/common';
import {
  blockCommands,
  EMPTY_FORMAT_STATE,
  formatStateAt,
  runFormat,
  type FormatCommand,
  type FormatState,
} from './blockCommands';
import {
  blockWidgets,
  blockWidgetsField,
  DIAGRAM_MARK,
  richContext,
  type RichContext,
} from './blockWidgets';
import { flushTableFormat, tableAutoFormat, tableKeymap } from './tableCommands';
import {
  flushTableGrids,
  tableCellRedirect,
  tableCommentClick,
  tableGridKeymap,
  tableHighlights,
  tableMenu,
} from './tableCells';
import {
  commentLayer,
  activeCommentFacet,
  sentCommentsFacet,
  anchorRange,
  commentAnchorRanges,
  markerRanges,
  moveGluedMarkers,
  type Span,
} from './comments';
import { type Match, openMatch, searchExtension, searchConfig, searchField } from './search';
import {
  diffChunkPositions,
  diffConfig,
  diffOverlay,
  isRemovedBlock,
  overlayRows,
} from './diffOverlay';
import type { DiffMarkPiece } from '../hooks/useDiffMarks';
import type { DiffLine } from '../lib/diff';
import { externalSync, minimalReplaces } from './sync';
import { keepMarkersOnUndo, outsideHistory } from './undoMarkers';
import { liveEditorTheme } from './theme';
import { extractHeadings, activeHeadingAt, pastFirstHeading, type EditorHeading } from './headings';
import { jumps, jumpToChange, jumpToComment, jumpToHeading, jumpToMatch } from './jumps';
import { SELECTION_MARK_CLASS } from '../lib/selection-mark';
import { keepMarkerLinesInParagraphs, softBreaks } from './softBreaks';
import { tidyOpenLine } from './blockGaps';
import { readBlockAt } from './readBlock';
import { readingSyntax } from './readingSyntax';
import { commentVisibility } from './hiddenComments';
import type { HtmlCommentVisibility } from '../markdown/pipeline';
import type { MermaidResult } from '../hooks/useMermaidRenderer';
import {
  createCommentMarkerRegex,
  parseComments,
  rawToCleanOffset as rawToCleanPos,
  stripInlineFormatting,
} from '../lib/comment-parser';
import {
  pageHeightOf,
  pageTopOf,
  restoreScrollTop,
  scrollToExact,
  type ScrollAnchor,
} from '../lib/scroll-anchor';
import type { TocHeading, ViewerContextMenuInfo } from '../components/MarkdownViewer';
import type { RawPlace } from '../components/RawSheet';
import { isSecondaryClick } from '../lib/platform';
import { DRAFT_MARK, draftField, locateDraft, paintedDrafts, setDraftSpans } from './drafts';
import { nestedMarks } from './markNesting';
import type { PaintedDraft } from '../hooks/usePaintedDrafts';
import { isDraftId } from '../lib/comment-drafts';
import {
  captureHandoff,
  handoffFits,
  handoffTarget,
  initialState,
  type EditorHandoff,
} from './handoff';
import { scrollerFor } from './scroller';
import { pageCoverFor } from '../lib/pageCover';

interface Props {
  /** Full raw markdown, markers included. The editor buffer IS this text. */
  rawMarkdown: string;
  filePath?: string;
  /** Fired on every buffer change with the full new text. */
  onChange: (next: string) => void;
  activeCommentId: string | null;
  onHighlightClick?: (id: string) => void;
  /** Called when a jump to a comment is asked for. What it returns is called
   *  just before the jump takes the page away, if it does (for Back). */
  onCommentJump?: () => () => void;
  /** Comments already sent to an agent; painted with the sent treatment. */
  sentCommentIds?: ReadonlySet<string>;
  mermaidSvgMap?: Map<string, MermaidResult>;
  /** Bumped after decorations land so the comments rail can re-measure. The
   *  editor reports no unpainted set (null), so the caller keeps its own. */
  onHighlightsPainted?: (unpaintedIds: ReadonlySet<string> | null) => void;
  /** The scroll container the document lives in. */
  scrollContainerRef?: RefObject<HTMLElement | null>;
  /** Where the reader was in the other view. Applied on mount, before the
   *  first paint, so the toggle does not visibly jump. Read at mount only. */
  initialAnchor?: ScrollAnchor | null;
  /** Take the keyboard on mount. Set when edit mode is switched on, not when
   *  the editor mounts for a tab that was already in edit mode. Read at mount
   *  only. */
  takeFocus?: boolean;
  /** What the other editor handed over on a view switch while editing: the
   *  text, caret, place and undo history. Used instead of `initialAnchor`
   *  and the entry caret when its text is this one. Read at mount only. */
  handoff?: EditorHandoff | null;
  /** Line-break handling for the rendered pipeline (tables, images). */
  keepLineBreaks?: boolean;
  /** Which HTML comments the reading view shows; the editor hides the rest
   *  until the caret reaches one. */
  commentVisibility?: HtmlCommentVisibility;
  onOpenMermaidFullscreen?: (source: string, blockIndex: number) => void;
  /** Live find-in-document query; unset (rather than empty) hides highlights entirely. */
  searchQuery?: string;
  searchActiveIndex?: number;
  onSearchCount?: (count: number) => void;
  /** The App-level committed selection (rendered/plain text). Painting the
   * editor's own selection while it holds this text is what keeps the
   * highlight visible once focus moves into the comment form. */
  selectionText?: string | null;
  selectionOffset?: number | null;
  /** The line handle in the margin was pressed, or a slash typed on an
   *  empty line: open the block picker at that screen rect for the caret's
   *  line. The editor keeps focus. */
  onBlockMenu?: (rect: DOMRect) => void;
  /** A right-click in the editor: on a comment anchor, on the selection,
   *  or on a bare word (selected first). Returns true when a menu opened. */
  onContextMenu?: (info: ViewerContextMenuInfo) => boolean;
  /** The change set since the diff reference, drawn on the lines while the
   *  diff overlay is on (see diffOverlay.ts); null or undefined draws none. */
  diffLines?: DiffLine[] | null;
  /** `useDiffLines`'s clean-to-raw line map, for placing the diff rows. */
  newCleanToRawLine?: number[];
  /** Parked comment drafts to paint, as the reading view paints them. */
  drafts?: readonly PaintedDraft[];
  /** A draft's mark was clicked. */
  onDraftClick?: (id: string) => void;
  /** The drafts that could not be placed, after each new set is located. */
  onDraftsUnpainted?: (ids: ReadonlySet<string>) => void;
  /** Takes no typing while set (the file is on its way to the Trash). The
   *  buffer, its undo history and the scroll position are kept. Table cells
   *  close and do not open, and no command can change the text: only a sync
   *  from outside (a reload, an agent's write) still lands. */
  readOnly?: boolean;
  /** The tab's text is still on its way: the editor mounts empty and the
   *  text arrives as a sync. */
  textLoading?: boolean;
}

/**
 * While read-only, every transaction that would change the text is dropped
 * whole (its history and selection with it), unless it is a sync from
 * outside. This catches what the facets alone do not: commands and table
 * cells that dispatch changes themselves.
 */
const dropLocalChanges = EditorState.transactionFilter.of((tr) =>
  tr.docChanged && !tr.annotation(externalSync) ? [] : tr,
);

/** The editor taking typing, or not. */
function editability(readOnly: boolean) {
  return [
    EditorState.readOnly.of(readOnly),
    EditorView.editable.of(!readOnly),
    readOnly ? dropLocalChanges : [],
  ];
}

export interface LiveEditorHandle {
  /** Put text from outside (an agent's write) into the buffer now, the way a
   *  new `rawMarkdown` would on the next render: a keystroke landing in
   *  between would otherwise be typed into the old text. */
  syncText: (text: string) => void;
  /** The line at the top of the scroll container, as a clean-markdown offset
   *  plus its pixel offset from the container's top edge. */
  viewportAnchor: (scrollEl: HTMLElement) => ScrollAnchor | null;
  /** Page-relative top of every located anchor, rendered or not. */
  anchorTops: (pageEl: HTMLElement) => Map<string, number>;
  scrollToComment: (id: string) => void;
  /** Select the sentence at the caret (or the line's text when the line has
   *  no sentence break), so a comment can be asked for without a drag.
   *  Returns false when there is nothing to select. */
  selectSentence: () => boolean;
  /** Give the editor keyboard focus without scrolling. */
  focus: () => void;
  /** The selected source with comment-marker bytes removed: the selection
   *  as markdown. Null with no selection. */
  selectedMarkdown: () => string | null;
  /** Apply a formatting command to the selection (the pill's controls). */
  format: (cmd: FormatCommand) => void;
  /** What is already on at the selection, for the pill's control states. */
  formatState: () => FormatState;
  getHeadings: () => TocHeading[];
  activeHeadingId: (scrollEl: HTMLElement) => string | null;
  /** Whether the first heading has gone over the top of `scrollEl`. */
  pastFirstHeading: (scrollEl: HTMLElement) => boolean;
  /** Puts a heading's top `offset` pixels below the top of the page. */
  scrollToHeading: (id: string, offset?: number) => void;
  /** Step through the diff overlay's chunks (the toolbar's prev/next). */
  diffNext: () => void;
  diffPrev: () => void;
  /** Go to one chunk of the diff overlay (a scroll-strip mark). */
  diffGoTo: (index: number) => void;
  /** Where each of the diff overlay's rows is, in the scroll container's
   *  content pixels, drawn or not (the scroll strip's marks). */
  diffMarkPieces: (scrollEl: HTMLElement) => DiffMarkPiece[];
  /** The screen rect of a draft's painted mark, null when it is not drawn. */
  getDraftRect: (id: string) => DOMRect | null;
  /** Bring a draft's words into view. */
  revealDraft: (id: string) => void;
  /** The source editor only: where it is looking, as the raw view reports
   *  it, so Done can open the read-only raw view at the same place. */
  rawPlace?: (scrollEl: HTMLElement) => RawPlace | null;
  /** For a view switch while editing: settles what the editor holds open
   *  (a table grid, an empty line opened to type into), which reports its
   *  text through onChange, then takes the caret, place and undo history
   *  for the other editor. */
  handoff: (scrollEl: HTMLElement) => EditorHandoff | null;
}

// Paints the mouse selection the App-level comment form is anchored to, so it
// stays visible once real focus (and CodeMirror's own selection layer) moves
// into the form. Null clears it.
const paintedSelection = StateEffect.define<Span | null>();
const paintedSelectionField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(paintedSelection)) {
        return e.value
          ? Decoration.set([
              Decoration.mark({ tagName: 'mark', class: SELECTION_MARK_CLASS }).range(
                e.value.from,
                e.value.to,
              ),
            ])
          : Decoration.none;
      }
    }
    return tr.docChanged ? value.map(tr.changes) : value;
  },
});

/**
 * `span`'s raw text with any comment-marker bytes removed, so it can be
 * compared against `selectionText`: the App-level selection is read from
 * rendered text, where marker bytes never appear.
 */
/** Block syntax at the start of a line: what the editor draws in the
 *  margin, outside the text a selection reports. */
const LINE_SYNTAX =
  /^[ \t]*(?:#{1,6}[ \t]+|>[ \t]?|[-*+][ \t]+(?:\[[ xX]\][ \t]+)?|\d{1,9}[.)][ \t]+)/gm;

/** The label a footnote opens with, and a call to one: the page's numbers for
 *  them are not the document's words (FOOTNOTE_EXTRAS_SELECTOR). */
const NOTE_SYNTAX = /^[ \t]*\[\^[^\]\s[]+\]:[ \t]*|\[\^[^\]\s[]+\]/gm;

function visibleText(doc: string, span: Span): string {
  let out = '';
  let pos = span.from;
  for (const marker of markerRanges(doc)) {
    if (marker.to <= pos || marker.from >= span.to) continue;
    out += doc.slice(pos, Math.max(marker.from, pos));
    pos = Math.min(Math.max(marker.to, pos), span.to);
  }
  return out + doc.slice(pos, span.to);
}

/** `span`'s text as the page shows it: without the marks of bold, code and links
 *  either, also where it begins or ends inside one. */
function renderedText(doc: string, span: Span): string {
  const { plain, toPlainOffset } = stripInlineFormatting(parseComments(doc).cleanMarkdown);
  const at = (pos: number) => toPlainOffset(rawToCleanPos(doc, pos));
  return plain.slice(at(span.from), at(span.to));
}

/** What is left of a call to a footnote where a selection begins or ends in it. */
const CUT_CALL = /^[^\s[\]]*\]|\[\^?[^\s[\]]*$/g;

/** Whether two readings of a selection are of the same words, however each has
 *  the spaces and signs between them. */
function sameWords(a: string, b: string): boolean {
  const words = (text: string) => {
    const said = text
      .replace(LINE_SYNTAX, '')
      .replace(NOTE_SYNTAX, '')
      .replace(CUT_CALL, '')
      .replace(/\s+/g, '');
    // (All signs, an emoji for one: those are the words.)
    return said.replace(/[^\p{L}\p{N}]+/gu, '') || said;
  };
  return words(a) !== '' && words(a) === words(b);
}

/** CodeMirror's synchronous layout pass: not in the public typings, but it is
 *  what requestMeasure schedules. */
function layoutPass(view: EditorView): void {
  (view as unknown as { measure?: () => void }).measure?.();
}

/**
 * How far the text of the line holding `pos` sits below its line block's top:
 * headings and the first item of a nested list pad above their text, and a
 * hidden code fence stands in for its block's margin with a transparent
 * border. The rendered view measures neither. Null while CodeMirror has the
 * line out of the DOM.
 */
function lineInset(view: EditorView, pos: number): number | null {
  const at = view.domAtPos(view.lineBlockAt(pos).from).node;
  const lineEl = (at instanceof Element ? at : at.parentElement)?.closest('.cm-line');
  if (!lineEl) return null;
  const style = getComputedStyle(lineEl);
  return (parseFloat(style.paddingTop) || 0) + (parseFloat(style.borderTopWidth) || 0);
}

/** Screen y of the text on the line holding `pos`. `undrawn` is the line's
 *  inset for when it is out of the DOM. */
function lineTextTop(view: EditorView, pos: number, undrawn = 0): number {
  return view.documentTop + view.lineBlockAt(pos).top + (lineInset(view, pos) ?? undrawn);
}

// A line's leading block syntax, so the caret lands on the content when the
// handle moves it to another line.
const BLOCK_LEAD = /^(\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?|#{1,6}\s+|>\s?)?/;

// Blocks whose lines a block command would break: the handle shows none.
// A table is not one: its lines get the table commands instead.
const VERBATIM_BLOCKS = new Set(['FencedCode', 'CodeBlock', 'HTMLBlock', 'CommentBlock']);

/**
 * The line handle: one small grip in the sheet's left margin, at the same x
 * on every line, shown for the line under the pointer. It paints on the
 * sheet's colour, so on a heading it covers the start of the hash run only
 * while that line is pointed at; nothing else in the margin is ever
 * overlapped. Pressing it puts the caret on that line if it is not there
 * already and asks the host to open the block picker at the handle's rect,
 * and the handle stays pinned to that line while the picker is open (until
 * a pick changes the document, or a press elsewhere or Escape closes it).
 * Blank lines, marker-only lines,
 * frontmatter and lines inside a code fence (a Mermaid diagram is one), an
 * HTML or comment block show none: a block command there would break the
 * block. A table's lines show it, and the picker then offers the table's
 * own commands.
 */
function installLineHandle(
  view: EditorView,
  host: HTMLElement,
  onOpen: (rect: DOMRect) => void,
): { refresh: (docChanged?: boolean) => void; destroy: () => void } {
  const handle = document.createElement('button');
  handle.type = 'button';
  handle.className = 'mdr-line-handle';
  handle.setAttribute('data-line-handle', '');
  handle.setAttribute('aria-label', 'Block type');
  handle.title = 'Block type';
  handle.tabIndex = -1;
  handle.hidden = true;
  host.appendChild(handle);
  let hovered: number | null = null;
  let pinned: number | null = null;
  let raf = 0;
  const eligible = (line: Line) => {
    if (line.text.trim() === '' || MARKER_ONLY_LINE.test(line.text)) return false;
    const fm = frontmatterLines(view.state.doc);
    if (fm && line.number >= fm.from && line.number <= fm.to) return false;
    for (
      let n: SyntaxNode | null = syntaxTree(view.state).resolveInner(line.from, 1);
      n;
      n = n.parent
    ) {
      if (VERBATIM_BLOCKS.has(n.name)) return false;
    }
    let covered = false;
    view.state.field(blockWidgetsField).between(line.from, line.to, () => {
      covered = true;
    });
    return !covered;
  };
  const place = () => {
    raf = 0;
    const { doc } = view.state;
    const target = pinned ?? hovered;
    const line = target !== null && target <= doc.length ? doc.lineAt(target) : null;
    if (!line || !eligible(line)) {
      handle.hidden = true;
      return;
    }
    // Centre on the line's first row, from the line's own geometry rather
    // than a glyph's coordinates: the first character may be a hidden mark
    // (a heading's hashes, an emphasis star), whose coordinates land above
    // the row.
    const hostTop = host.getBoundingClientRect().top;
    const at = view.domAtPos(line.from).node;
    const lineEl = (at instanceof Element ? at : at.parentElement)?.closest('.cm-line');
    const style = lineEl ? getComputedStyle(lineEl) : null;
    const row = style ? parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.625 : 24;
    const top = lineTextTop(view, line.from) + row / 2 - hostTop - 9;
    handle.style.top = `${Math.round(top)}px`;
    handle.dataset.line = String(line.from);
    handle.hidden = false;
  };
  const refresh = (docChanged = false) => {
    if (docChanged) pinned = null;
    if (!raf) raf = requestAnimationFrame(place);
  };
  const sheet = (host.closest('[data-doc-page]') as HTMLElement | null) ?? host;
  const onMove = (e: MouseEvent) => {
    if (e.target instanceof Element && e.target.closest('[data-line-handle]')) return;
    let next: number | null = null;
    const hostRect = host.getBoundingClientRect();
    const sheetRect = sheet.getBoundingClientRect();
    if (e.clientX >= sheetRect.left && e.clientX <= hostRect.right) {
      const block = view.lineBlockAtHeight(e.clientY - view.documentTop);
      const top = view.documentTop + block.top;
      if (e.clientY >= top && e.clientY <= top + block.height) next = block.from;
    }
    if (next !== hovered) {
      hovered = next;
      refresh();
    }
  };
  // The pin outlives the pointer's trip to the picker and back; it ends
  // with the picker: a pick changes the document (refresh(true)), and a
  // press anywhere else or Escape closes it without one.
  const unpin = () => {
    if (pinned === null) return;
    pinned = null;
    refresh();
  };
  const onDocDown = (e: MouseEvent) => {
    if (!(e.target instanceof Element && e.target.closest('[data-line-handle]'))) unpin();
  };
  const onDocKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') unpin();
  };
  const onLeave = () => {
    if (hovered !== null) {
      hovered = null;
      refresh();
    }
  };
  const onDown = (e: MouseEvent) => {
    e.preventDefault();
    const line = view.state.doc.lineAt(Number(handle.dataset.line ?? 0));
    const caretLine = view.state.doc.lineAt(view.state.selection.main.head);
    if (caretLine.number !== line.number) {
      // The text's start, or past an inline span it opens with: on
      // `- **Bold** item` the lead is the bold's opening edge, which would
      // reveal its marks under the open menu.
      // Never inside a review marker or another hidden atomic range either.
      const lead = line.from + (BLOCK_LEAD.exec(line.text)?.[0].length ?? 0);
      const at = caretOffSpans(view.state, line, lead, atomicOnLine(view, line));
      view.dispatch({ selection: { anchor: at ?? lead } });
    }
    view.focus();
    pinned = line.from;
    onOpen(handle.getBoundingClientRect());
  };
  sheet.addEventListener('mousemove', onMove);
  sheet.addEventListener('mouseleave', onLeave);
  handle.addEventListener('mousedown', onDown);
  document.addEventListener('mousedown', onDocDown, true);
  document.addEventListener('keydown', onDocKey, true);
  return {
    refresh,
    destroy: () => {
      cancelAnimationFrame(raf);
      sheet.removeEventListener('mousemove', onMove);
      sheet.removeEventListener('mouseleave', onLeave);
      document.removeEventListener('mousedown', onDocDown, true);
      document.removeEventListener('keydown', onDocKey, true);
      handle.remove();
    },
  };
}

/**
 * Where each comment anchor's text sits within its line block, measured
 * whenever the anchor is rendered. CodeMirror only has coordinates for lines
 * in its window; for the rest, anchorTops adds this to the block's top so an
 * off-screen anchor reports the same point the rendered view measures (the
 * text's top, not the line's padding edge), and the rail tick stays put.
 */
const anchorTextOffsets = new WeakMap<EditorView, Map<string, number>>();

/** The top of an anchor painted inside a table's grid or on a diagram's
 *  label, which the editor itself can only place at the block's top. */
function gridAnchorTop(view: EditorView, id: string): number | null {
  for (const mark of view.contentDOM.querySelectorAll<HTMLElement>(
    `mark[data-grid-comment], [${DIAGRAM_MARK}]`,
  )) {
    if (mark.dataset.commentIds?.split(',').includes(id)) return mark.getBoundingClientRect().top;
  }
  return null;
}

function recordAnchorOffsets(view: EditorView, anchors: Map<string, Span>): Map<string, number> {
  let offsets = anchorTextOffsets.get(view);
  if (!offsets) {
    offsets = new Map();
    anchorTextOffsets.set(view, offsets);
  }
  for (const [id, { from }] of anchors) {
    const top = gridAnchorTop(view, id) ?? view.coordsAtPos(from)?.top;
    if (top != null) offsets.set(id, top - (view.documentTop + view.lineBlockAt(from).top));
  }
  return offsets;
}

/** Lines the entry caret and the scroll anchor stay off: blank, a marker
 *  on its own, covered by a block widget, or holding inline HTML or an image
 *  (such a line draws taller or shorter once its source is revealed, and
 *  landing on it would move the page). */
function skipsCaret(
  line: { from: number; text: string },
  covered: Array<{ from: number; to: number }>,
): { from: number; to: number } | boolean {
  const widget = covered.find((r) => line.from >= r.from && line.from < r.to);
  if (widget) return widget;
  return (
    /<[a-zA-Z!]|!\[/.test(line.text) || line.text.trim() === '' || MARKER_ONLY_LINE.test(line.text)
  );
}

function coveredRanges(view: EditorView): Array<{ from: number; to: number }> {
  const covered: Array<{ from: number; to: number }> = [];
  view.state.field(blockWidgetsField).between(0, view.state.doc.length, (from, to) => {
    covered.push({ from, to });
  });
  return covered;
}

/**
 * Where on `line` the entry caret goes: its start, or, when the start touches
 * an inline span (a line that opens with `**Bold**`), the first position past
 * the spans, so the caret reveals no inline syntax and the line keeps its
 * width. Null when the line is skipped, or every position touches a span.
 */
function entryCaretOn(
  view: EditorView,
  line: Line,
  covered: Array<{ from: number; to: number }>,
): { from: number; to: number } | number | null {
  const skip = skipsCaret(line, covered);
  if (typeof skip === 'object') return skip;
  // The opening caret shows no fence, so on one it would stand in the box's
  // empty padding; and a rule with the caret on it is its source.
  if (skip || isFenceLine(view.state, line) || isRuleLine(view.state, line)) return null;
  return caretOffSpans(view.state, line, line.from, atomicOnLine(view, line));
}

/** The view's atomic ranges (review markers, hidden marker spaces, joins)
 *  that reach into `line`, for caretOffSpans. */
function atomicOnLine(view: EditorView, line: Line): Array<{ from: number; to: number }> {
  const out: Array<{ from: number; to: number }> = [];
  for (const source of view.state.facet(EditorView.atomicRanges))
    source(view).between(line.from, line.to, (from, to) => {
      if (to > from) out.push({ from, to });
    });
  return out;
}

/**
 * Where the caret goes when edit mode opens: the first line of text that is
 * fully inside the viewport, skipping blank lines, marker-only lines and
 * anything a block widget covers (a caret inside a table's source would open
 * the table), at the line's start or past the inline spans it opens with
 * (entryCaretOn). A blinking caret is what makes the mode visible, since the
 * page itself draws exactly like the rendered view.
 */
function caretForViewport(view: EditorView, scrollEl: HTMLElement): number {
  const { doc } = view.state;
  const top = scrollEl.getBoundingClientRect().top;
  const first = view.lineBlockAtHeight(top - view.documentTop);
  let line = doc.lineAt(first.from);
  if (view.documentTop + first.top < top - 1 && line.number < doc.lines)
    line = doc.line(line.number + 1);
  const start = line;
  // The walk down stops at the last line fully inside the viewport: a caret
  // below it would sit off screen.
  const bottom = scrollEl.getBoundingClientRect().bottom;
  // A visual block can hold several source lines (a hard-wrapped paragraph
  // joined into one), so the bound is the block's last line, or the line
  // before the block when it runs past the bottom.
  const lastBlock = view.lineBlockAtHeight(bottom - view.documentTop);
  const last =
    view.documentTop + lastBlock.bottom > bottom + 1
      ? doc.lineAt(lastBlock.from).number - 1
      : doc.lineAt(lastBlock.to).number;
  const covered = coveredRanges(view);
  while (line.number <= last) {
    const at = entryCaretOn(view, line, covered);
    if (typeof at === 'number') return at;
    if (line.number >= doc.lines) break;
    line = at ? doc.lineAt(Math.min(at.to + 1, doc.length)) : doc.line(line.number + 1);
  }
  // Nothing eligible in the viewport (blank or marker lines, lines that are
  // one link or bold phrase): the nearest eligible line above it.
  for (let n = start.number - 1; n >= 1; n--) {
    const at = entryCaretOn(view, doc.line(n), covered);
    if (typeof at === 'number') return at;
  }
  // Nothing above either. The top line, past any span it opens with, unless
  // a widget covers it (a table or diagram taller than the viewport at the
  // document's start): a caret there would open the widget and move the
  // page, so the first eligible line after it, wherever that is.
  if (!covered.some((r) => start.from >= r.from && start.from < r.to))
    return (
      caretOffSpans(view.state, start, start.from, atomicOnLine(view, start)) ??
      // No safe position (a file that is one link): on its visible text,
      // never on a hidden opening mark. Quiet entry keeps the span hidden.
      visibleTextStart(view.state, start)
    );
  for (line = start; ; ) {
    const at = entryCaretOn(view, line, covered);
    if (typeof at === 'number') return at;
    if (line.number >= doc.lines) break;
    line = at ? doc.lineAt(Math.min(at.to + 1, doc.length)) : doc.line(line.number + 1);
  }
  return start.from;
}

/**
 * Scroll so the line holding the anchor sits at its captured offset.
 *
 * Line heights above the target are estimates until CodeMirror has rendered
 * them, and the container clamps scrollTop to the estimated document height,
 * so a single scroll cannot land this. Before the first paint the other
 * view's height is reserved on the host, its scrollTop is seeded (both views
 * share one rhythm, so it is within a few pixels), and CodeMirror's
 * synchronous layout pass is run until the target line sits where asked. A
 * short loop of frames then absorbs any residual as later measurements
 * settle, and stops the moment anything else moves the container.
 */
function restoreAnchor(
  view: EditorView,
  host: HTMLElement | null,
  scrollEl: HTMLElement,
  anchor: ScrollAnchor,
  current: () => EditorView | null,
  caretRow = false,
): void {
  const { cleanToRawOffset } = parseComments(view.state.doc.toString());
  const raw = Math.min(cleanToRawOffset(anchor.cleanPos), view.state.doc.length);
  // The target's inset, read while the walk below has it drawn: the start of
  // a long block is out of the DOM again once the reader is deep inside it.
  let inset = 0;
  // A handed caret (caretRow) puts its own row at the offset, not its line's
  // top: a wrapped line can start above the viewport. Until that row is
  // drawn, the line's top stands in for it.
  const targetTop = (v: EditorView, pos: number) =>
    (caretRow ? v.coordsAtPos(pos)?.top : undefined) ?? lineTextTop(v, pos, inset);
  if (host) host.style.minHeight = `${anchor.contentHeight}px`;
  // Each pass renders the lines at the current estimate and replaces their
  // estimates, so a few passes converge before anything is painted.
  const measure = () => layoutPass(view);
  // CodeMirror guesses the height of every line it has never drawn, so the
  // document above the target is only an estimate, and correcting for it
  // leaves the target up to a pixel off where the rendered view had it (a
  // visible half-pixel flip on a retina screen). Walking the scroller down to
  // the target a window at a time, with a layout pass at each stop, measures
  // every line above it: both views then share one geometry and the rendered
  // view's own scroll offset puts the line exactly in place. Bounded so a
  // very long document costs at most a few dozen passes before its first paint.
  // The walk covers the whole document, not only the part above the target:
  // the rest then has real heights too (an exact scrollbar and rail from the
  // first frame), and every comment anchor is drawn once, which records its
  // text offset for anchorTops to use while it is out of the window.
  const windowStep = Math.max(scrollEl.clientHeight, 200);
  const anchors = commentAnchorRanges(view.state.doc.toString());
  for (let y = 0, passes = 0; passes < 40; y += windowStep, passes += 1) {
    scrollEl.scrollTop = y;
    measure();
    recordAnchorOffsets(view, anchors);
    inset = lineInset(view, raw) ?? inset;
    if (y >= scrollEl.scrollHeight - scrollEl.clientHeight) break;
  }
  // With every line measured, the page comes out the height the reading
  // view had, and its scroll offset is then exact by construction (see
  // ScrollAnchor.pageHeight). Only a document past the walk's cap needs the
  // block-based correction below.
  // The reservation would make the page measure the other view's height
  // whatever the editor's own is; every line is measured now, so it goes
  // before the comparison (the two differ when the reading view was the
  // diff overlay, which draws removed text the editor draws elsewhere).
  if (host) host.style.minHeight = '';
  const exact = Math.abs(pageHeightOf(scrollEl) - anchor.pageHeight) < 0.5;
  // To the fraction of a pixel only when the page is the same: otherwise
  // the block-based correction below places it.
  if (exact) restoreScrollTop(scrollEl, anchor);
  else scrollEl.scrollTop = anchor.scrollTop;
  measure();
  if (!exact) {
    for (let i = 0; i < 6; i++) {
      const pos = Math.min(raw, view.state.doc.length);
      const d = targetTop(view, pos) - scrollEl.getBoundingClientRect().top - anchor.offset;
      // Sub-pixel: the container rounds scrollTop to device pixels, so a
      // residual smaller than that cannot be corrected and the loop stops.
      if (Math.abs(d) < 0.25) break;
      scrollEl.scrollTop += d;
      measure();
    }
    // Hand CodeMirror the target as a scroll request so the line becomes its
    // scroll anchor and later passes keep it in place. The request can only
    // put a line at or below the viewport top, so a block straddling the top
    // edge (a negative offset) is left to the loop above.
    if (anchor.offset >= 0) {
      view.dispatch({
        effects: EditorView.scrollIntoView(raw, { y: 'start', yMargin: anchor.offset }),
      });
      measure();
    }
    // Every correction above writes whole pixels, which a page zoom snaps
    // to its grid, so the target can sit up to a pixel off the reader's
    // place and every line moves on the switch. Placed to the fraction last,
    // measured from the document's top: at scroll 0 the target line is not
    // drawn, but its height-map place is exact once every line is measured.
    // Last, so it also undoes the scroll request's own placement, which
    // aligns the caret's rect rather than the line's top. With nothing to
    // compare against (no gap limit) it never writes a rounded fallback.
    const pos = Math.min(raw, view.state.doc.length);
    const fromDocTop = targetTop(view, pos) - view.documentTop;
    scrollToExact(
      scrollEl,
      () => view.documentTop + fromDocTop - scrollEl.getBoundingClientRect().top,
      anchor.offset,
      scrollEl.scrollTop,
    );
  }
  let passes = 0;
  let settled = 0;
  let lastHeight = -1;
  let expected = scrollEl.scrollTop;
  const finish = () => {
    if (host) host.style.minHeight = '';
  };
  const step = () => {
    const v = current();
    if (v !== view || !scrollEl.isConnected) {
      finish();
      return;
    }
    if (Math.abs(scrollEl.scrollTop - expected) > 1) {
      finish();
      return;
    }
    const pos = Math.min(raw, v.state.doc.length);
    const delta = targetTop(v, pos) - scrollEl.getBoundingClientRect().top - anchor.offset;
    if (!exact && Math.abs(delta) > 1) scrollEl.scrollTop += delta;
    expected = scrollEl.scrollTop;
    const height = scrollEl.scrollHeight;
    settled = Math.abs(delta) <= 1 && height === lastHeight ? settled + 1 : 0;
    lastHeight = height;
    passes += 1;
    if (settled < 8 && passes < 60) requestAnimationFrame(step);
    else finish();
  };
  step();
}

/**
 * CodeMirror sizes the lines it is not drawing from a default line height
 * it samples from a short plain line in the viewport, and when that sample
 * moves by more than a fraction of a pixel it drops every height it is not
 * looking at and re-estimates from the new sample. Here line heights vary by
 * construct (a short code line is 27px, a short paragraph 29.25px), so the
 * sample changed with every scroll, and the page above the reader changed
 * length after the restore walk had measured it exactly: a shift on the
 * mode switch, rail marks drifting. The sample is pinned to a plain
 * paragraph line by always taking CodeMirror's own fallback probe (a
 * `cm-line` it appends when no line in view is measurable) instead of a
 * line from the viewport. Internal API, guarded: an unexpected shape leaves
 * the editor as it was.
 */
export function pinLineHeightSample(view: EditorView) {
  const docView = (view as unknown as { docView?: DocViewLike }).docView;
  if (!docView || typeof docView.measureTextSize !== 'function' || !docView.tile) return;
  const original = docView.measureTextSize;
  docView.measureTextSize = function (this: DocViewLike) {
    const tile = this.tile;
    if (!tile || typeof tile.blockTiles !== 'function') return original.call(this);
    // An own property shadows the prototype's walk and reports no line, so
    // the probe runs; deleting it afterwards restores the walk.
    tile.blockTiles = () => undefined;
    try {
      return original.call(this);
    } finally {
      delete tile.blockTiles;
    }
  };
}
interface DocViewLike {
  measureTextSize: () => unknown;
  tile?: { blockTiles?: (f: (t: unknown) => unknown) => unknown };
}

/** Brings the search's active match into view. Where a table, a diagram or raw
 *  HTML is drawn with nothing in it that shows the match, its source opens,
 *  with the caret there. */
function goToMatch(view: EditorView, hit: Match): void {
  const open = () => {
    const { state } = view;
    // Another step or an edit has moved on from it.
    const { activeIndex } = state.facet(searchConfig);
    if (state.field(searchField).matches[activeIndex]?.from !== hit.from) return;
    // Typing in a table's cell can make a match there the active one: the
    // cell is open already.
    if (view.contentDOM.querySelector('[data-cell-editing]')) return;
    let drawn = false;
    state.field(blockWidgetsField).between(hit.from, hit.from, (from, to) => {
      if (hit.from >= from && hit.from < to) drawn = true;
    });
    if (drawn) view.dispatch({ selection: { anchor: hit.from }, effects: openMatch.of(hit.from) });
    return drawn;
  };
  // A diagram may have a label that shows it, which only its drawing tells.
  let diagram = false;
  view.state.field(blockWidgetsField).between(hit.from, hit.from, (_from, to, { spec }) => {
    if (hit.from < to && spec.widget.kind === 'mermaid') diagram = true;
  });
  if (!hit.shown && !diagram) open();
  jumpToMatch(view, hit.from, () => {
    if (open()) jumpToMatch(view, hit.from, () => {});
  });
}

/** The editor's markdown language, with comment markers kept inside the
 *  paragraphs they start lines of (see softBreaks.ts). Shared by every
 *  editor: the patch is to its parser, made once.
 *
 *  It has no highlight style. The reading view draws code and prose without
 *  token colours (#40), and a span around a token, even one with no style of
 *  its own, ends the text run, which moves the letters beside it (in Inter
 *  `20:01:42` is spaced as one run; the parser takes `:01:` for an emoji's
 *  name). The fences' own languages are still parsed: Enter indents by them. */
const markdownSupport = markdown({
  base: markdownLanguage,
  codeLanguages: languages,
  extensions: readingSyntax,
});
keepMarkerLinesInParagraphs(markdownSupport.language);

/**
 * The whole document as one CodeMirror 6 editor drawn as rendered prose. The
 * buffer is the raw markdown; syntax shows on the cursor's line and hides
 * elsewhere, comment markers are hidden atomic ranges, and their anchors are
 * painted like the rendered view's highlights.
 */
export const LiveEditor = forwardRef<LiveEditorHandle, Props>(function LiveEditor(
  {
    rawMarkdown,
    filePath,
    onChange,
    activeCommentId,
    onHighlightClick,
    onCommentJump,
    sentCommentIds,
    mermaidSvgMap,
    onHighlightsPainted,
    scrollContainerRef,
    initialAnchor,
    takeFocus,
    handoff,
    keepLineBreaks,
    commentVisibility: visibility,
    onOpenMermaidFullscreen,
    searchQuery,
    searchActiveIndex,
    onSearchCount,
    selectionText,
    selectionOffset,
    onBlockMenu,
    onContextMenu,
    diffLines,
    newCleanToRawLine,
    drafts,
    onDraftClick,
    onDraftsUnpainted,
    readOnly = false,
    textLoading = false,
  }: Props,
  ref,
) {
  const hostRef = useRef<HTMLDivElement>(null);
  const onBlockMenuRef = useRef(onBlockMenu);
  onBlockMenuRef.current = onBlockMenu;
  const onContextMenuRef = useRef(onContextMenu);
  onContextMenuRef.current = onContextMenu;
  const lineHandleRef = useRef<{
    refresh: (docChanged?: boolean) => void;
    destroy: () => void;
  } | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  // A marker glued in front of a list item's dash (or a heading's hashes)
  // turns the line into an HTML comment for the parser; it moves past them
  // once per editor, and the file is saved with it moved (#457). Once, on the
  // tab's own text: not before a loading tab's text arrives, and not while
  // the editor is read-only (it would drop the change). Text that comes in
  // later (an agent's write, a paste into an empty file) is left as it is.
  const gluedRepairPendingRef = useRef(true);
  // The tab's own text, as it stood when it arrived.
  const ownTextRef = useRef<Text | null>(null);
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  const repairGluedMarkers = useCallback(() => {
    const view = viewRef.current;
    if (!view || !gluedRepairPendingRef.current) return;
    gluedRepairPendingRef.current = false;
    let tries = 0;
    const attempt = () => {
      // React's development double mount discards the first view.
      if (viewRef.current !== view) return;
      if (readOnlyRef.current) {
        gluedRepairPendingRef.current = true;
        return;
      }
      // Text that changed since it arrived is no longer the tab's own.
      if (view.state.doc !== ownTextRef.current) return;
      // A long document may still be parsing; each try parses a little
      // more, for up to about five seconds.
      if (!moveGluedMarkers(view) && ++tries < 100) setTimeout(attempt, 50);
    };
    // After this commit: the host's layout effects, which record the tab's
    // text (and so its line endings) for the save, run after this child's.
    queueMicrotask(attempt);
  }, []);
  // The document range under the pointer at the last mouseup inside the
  // editor. Recorded there (not on every selection change) because it must
  // reflect what the mouse selected, not wherever the cursor later ends up.
  const lastMouseSelection = useRef<Span | null>(null);
  // extractHeadings walks the whole syntax tree; the scroll spy calls
  // activeHeadingId every frame, so cache the result per document and only
  // recompute when the doc actually changed.
  // Keyed on the parse as well as the text: right after mount the idle
  // parser may not have reached the end, and the tree grows without the
  // document changing.
  const headingsCache = useRef<{ doc: Text | null; tree: unknown; headings: EditorHeading[] }>({
    doc: null,
    tree: null,
    headings: [],
  });
  const headingsFor = (state: EditorState): EditorHeading[] => {
    const tree = syntaxTree(state);
    const c = headingsCache.current;
    if (c.doc === state.doc && c.tree === tree) return c.headings;
    const headings = extractHeadings(state);
    headingsCache.current = { doc: state.doc, tree, headings };
    return headings;
  };
  const contextCompartment = useRef(new Compartment());
  const visibilityCompartment = useRef(new Compartment());
  const activeCompartment = useRef(new Compartment());
  const sentCompartment = useRef(new Compartment());
  const searchCompartment = useRef(new Compartment());
  const diffCompartment = useRef(new Compartment());
  const editableCompartment = useRef(new Compartment());
  // The chunk the toolbar's prev/next last went to; reset when the diff changes.
  const diffChunkRef = useRef(-1);

  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const paintedRef = useRef(onHighlightsPainted);
  paintedRef.current = onHighlightsPainted;
  const clickRef = useRef(onHighlightClick);
  clickRef.current = onHighlightClick;
  const draftClickRef = useRef(onDraftClick);
  draftClickRef.current = onDraftClick;
  const draftsUnpaintedRef = useRef(onDraftsUnpainted);
  draftsUnpaintedRef.current = onDraftsUnpainted;
  const searchCountRef = useRef(onSearchCount);
  searchCountRef.current = onSearchCount;
  const lastCountRef = useRef(-1);
  // A new function identity every render must not rebuild the block-widget
  // decorations, so the compartment gets one stable wrapper (created once)
  // and the actual callback is read out of a ref.
  const expandRef = useRef(onOpenMermaidFullscreen);
  expandRef.current = onOpenMermaidFullscreen;
  const stableExpand = useRef((source: string, blockIndex: number) => {
    expandRef.current?.(source, blockIndex);
  }).current;

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const ctx: RichContext = {
      filePath,
      mermaidSvgMap,
      keepLineBreaks,
      onOpenMermaidFullscreen: stableExpand,
    };
    let paintRaf = 0;
    let slashRaf = 0;
    const view = new EditorView({
      parent: host,
      dispatchTransactions: keepMarkersOnUndo,
      // A view switch while editing hands over the text, caret and history.
      state: initialState({
        doc: rawMarkdown,
        handoff,
        extensions: [
          // Scrolls (the caret kept in view, jumps) land below the page notice.
          EditorView.scrollMargins.of((view) => ({ top: pageCoverFor(view.dom) })),
          history(),
          drawSelection(),
          keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),
          markdownSupport,
          softBreaks(),
          contextCompartment.current.of(richContext.of(ctx)),
          visibilityCompartment.current.of(visibility ? commentVisibility.of(visibility) : []),
          activeCompartment.current.of(activeCommentFacet.of(activeCommentId)),
          sentCompartment.current.of(sentCommentsFacet.of(sentCommentIds ?? new Set())),
          searchCompartment.current.of(
            searchConfig.of({ query: searchQuery ?? '', activeIndex: searchActiveIndex ?? -1 }),
          ),
          // Part of the first layout, so the restore below measures the
          // document with its diff rows in place.
          diffCompartment.current.of(
            diffConfig.of(
              diffLines && newCleanToRawLine
                ? { lines: diffLines, newCleanToRawLine, filePath, keepLineBreaks }
                : null,
            ),
          ),
          editableCompartment.current.of(editability(readOnly)),
          diffOverlay(),
          richMarkdown(),
          jumps(scrollContainerRef),
          blockCommands(),
          tableKeymap(),
          tableAutoFormat,
          blockWidgets(),
          tableCellRedirect,
          tableGridKeymap(),
          tableMenu.of((rect) => onBlockMenuRef.current?.(rect)),
          tableHighlights,
          tableCommentClick.of((id) =>
            isDraftId(id) ? draftClickRef.current?.(id) : clickRef.current?.(id),
          ),
          commentLayer(),
          outsideHistory,
          paintedDrafts(),
          paintedSelectionField,
          nestedMarks((state) => state.field(paintedSelectionField)),
          searchExtension(),
          liveEditorTheme,
          EditorView.lineWrapping,
          EditorView.updateListener.of((u) => {
            if (u.focusChanged) {
              // Deferred: dispatching inside an update is not allowed.
              const focused = u.view.hasFocus;
              queueMicrotask(() => {
                // An empty line opened to type into and left empty is
                // tidied when the reader moves on to something else on the
                // page, not when they switch to another window and back.
                if (!focused && document.hasFocus()) tidyOpenLine(u.view);
                u.view.dispatch({ effects: setFocus.of(focused) });
              });
            }
            // External syncs (a comment inserted, an agent rewrite, a prop-driven
            // reload) carry externalSync and must not be reported as a user edit,
            // or a tab switch could re-save another tab's just-synced text.
            if (u.docChanged && !u.transactions.some((tr) => tr.annotation(externalSync)))
              onChangeRef.current(u.state.doc.toString());
            if (u.selectionSet || u.docChanged || u.focusChanged)
              lineHandleRef.current?.refresh(u.docChanged);
            // Anchor positions can shift from a doc edit, a scroll bringing
            // new lines into (or out of) the viewport, a resize, or the
            // selection moving the cursor's syntax-reveal window; anything
            // else (e.g. a bare focus change) has nothing for the rail to
            // re-measure.
            if (u.docChanged || u.viewportChanged || u.geometryChanged || u.selectionSet) {
              cancelAnimationFrame(paintRaf);
              paintRaf = requestAnimationFrame(() => paintedRef.current?.(null));
            }
            const s = u.state.field(searchField);
            if (s !== u.startState.field(searchField)) {
              if (s.matches.length !== lastCountRef.current) {
                lastCountRef.current = s.matches.length;
                searchCountRef.current?.(s.matches.length);
              }
            }
            // Scrolling (and, where a drawn block does not show the match,
            // opening the block's source) only happens when the query or active index itself
            // changes, not on every keystroke that shifts match positions
            // while search stays open, or it would re-center the viewport on
            // every character typed.
            const was = u.startState.facet(searchConfig);
            const now = u.state.facet(searchConfig);
            if (was !== now) {
              const hit = s.matches[now.activeIndex];
              // Typing over the last match makes the one before it active,
              // which is no move of the reader's.
              const ranOut = was.query === now.query && was.activeIndex >= s.matches.length;
              if (hit && !ranOut) {
                queueMicrotask(() => goToMatch(u.view, hit));
              }
            }
          }),
          // A slash on an empty line opens the block picker at the caret,
          // the way Notion and Slack do; the slash itself is swallowed. Not
          // inside a fence, an HTML block or a table, where it is text.
          EditorView.inputHandler.of((view, from, to, text) => {
            if (text !== '/' || from !== to) return false;
            if (view.state.doc.lineAt(from).text !== '') return false;
            for (
              let n: SyntaxNode | null = syntaxTree(view.state).resolveInner(from, -1);
              n;
              n = n.parent
            ) {
              if (VERBATIM_BLOCKS.has(n.name) || n.name === 'Table') return false;
            }
            if (!onBlockMenuRef.current) return false;
            // Returning true with no transaction is what makes CodeMirror put
            // the DOM back (it resets the view when the state did not change);
            // dispatching anything here, even an empty transaction, would
            // leave the typed slash on screen.
            // The DOM is mid-reconciliation while an input handler runs, so
            // the caret's coordinates are read once the change has settled.
            cancelAnimationFrame(slashRaf);
            slashRaf = requestAnimationFrame(() => {
              if (viewRef.current !== view) return;
              const c = view.coordsAtPos(view.state.selection.main.head);
              if (c) onBlockMenuRef.current?.(new DOMRect(c.left, c.top, 0, c.bottom - c.top));
            });
            return true;
          }),
          EditorView.domEventHandlers({
            click: (e) => {
              const target = e.target as HTMLElement;
              const el = target.closest<HTMLElement>('[data-comment-ids]');
              // The innermost of the two wins, as in the reading view: a
              // draft inside a comment's mark opens the draft.
              const draft = target.closest<HTMLElement>(`[${DRAFT_MARK}]`);
              const draftId = draft?.getAttribute(DRAFT_MARK)?.split(',')[0];
              if (draftId && (!el || el.contains(draft))) {
                draftClickRef.current?.(draftId);
                return false;
              }
              const id = el?.dataset.commentIds?.split(',')[0];
              if (id) clickRef.current?.(id);
              return false;
            },
            contextmenu: (e, view) => {
              const handler = onContextMenuRef.current;
              if (!handler) return false;
              // Shift plus the secondary click asks for the browser's own menu.
              if (e.shiftKey && isSecondaryClick(e)) return false;
              const target = e.target as HTMLElement;
              const mark = target.closest?.<HTMLElement>('mark[data-comment-ids]');
              if (mark?.dataset.commentIds) {
                const ok = handler({
                  type: 'highlight',
                  commentIds: mark.dataset.commentIds.split(','),
                  x: e.clientX,
                  y: e.clientY,
                });
                if (ok) e.preventDefault();
                return ok;
              }
              // No selection: the word under the pointer becomes one, as a
              // native right-click does on macOS.
              let sel = view.state.selection.main;
              if (sel.empty) {
                const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
                const word = pos == null ? null : view.state.wordAt(pos);
                if (!word) return false;
                view.dispatch({ selection: { anchor: word.from, head: word.to } });
                sel = view.state.selection.main;
              }
              const liveText = visibleText(view.state.doc.toString(), {
                from: sel.from,
                to: sel.to,
              }).trim();
              if (!liveText) return false;
              const ok = handler({ type: 'selection', liveText, x: e.clientX, y: e.clientY });
              if (ok) e.preventDefault();
              return ok;
            },
            mouseup: (_e, view) => {
              const r = view.state.selection.main;
              lastMouseSelection.current = r.empty ? null : { from: r.from, to: r.to };
              return false;
            },
          }),
        ],
      }),
    });
    viewRef.current = view;
    gluedRepairPendingRef.current = true;
    ownTextRef.current = null;
    pinLineHeightSample(view);
    lineHandleRef.current = installLineHandle(view, host, (rect) => onBlockMenuRef.current?.(rect));
    // Runs for every mount of this instance, including React's dev-mode
    // second mount, so whichever view survives is the one positioned. The
    // scroller is found from the host: on a view switch or a reload it
    // mounts with this editor, and its ref is attached only after this.
    const scrollEl = scrollerFor(host, scrollContainerRef);
    const handed = handoffFits(handoff, rawMarkdown) ? handoff : null;
    if (handed && scrollEl) {
      // The caret came with the state. The page goes where the other editor
      // had it: the caret's row at its height, or the top line at the top.
      // restoreAnchor takes a clean offset and walks the document first.
      const target = handoffTarget(handed);
      const pos = Math.min(target.pos, view.state.doc.length);
      restoreAnchor(
        view,
        host,
        scrollEl,
        {
          cleanPos: rawToCleanPos(view.state.doc.toString(), pos),
          offset: target.y,
          scrollTop: 0,
          contentHeight: 0,
          pageHeight: NaN,
        },
        () => viewRef.current,
        handed.caretTop !== null,
      );
    } else if (initialAnchor && scrollEl && !handed) {
      restoreAnchor(view, host, scrollEl, initialAnchor, () => viewRef.current);
    }
    // The caret goes to the first visible line. Switching edit mode on also
    // hands the editor the keyboard, so the mode is legible from the first
    // frame without the page moving (focus() does not scroll). Coming back to
    // a tab already in edit mode does not: a keystroke meant for the page
    // would land in the file, so the reader clicks into the text first. A
    // text field that already has focus (the search box, a comment form)
    // keeps it either way.
    // Quiet: the entry caret reveals no inline syntax, even where it had to
    // land on a span (a file that is one link), until the reader moves it or
    // types.
    // A handed-over caret stays where the reader left it, quiet all the
    // same, and the switch was theirs, so the editor takes the keyboard.
    view.dispatch(
      handed
        ? { effects: quietReveal() }
        : {
            selection: { anchor: scrollEl ? caretForViewport(view, scrollEl) : 0 },
            effects: quietReveal(),
          },
    );
    const active = document.activeElement;
    const inField =
      active instanceof HTMLElement &&
      (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable);
    if ((takeFocus || handed) && !inField) view.focus();
    return () => {
      cancelAnimationFrame(paintRaf);
      cancelAnimationFrame(slashRaf);
      lineHandleRef.current?.destroy();
      lineHandleRef.current = null;
      // An edited table is aligned before the view goes: the change reaches
      // onChange and the save that follows the switch to the reading view.
      flushTableGrids(view);
      flushTableFormat(view);
      tidyOpenLine(view);
      view.destroy();
      viewRef.current = null;
    };
    // The view is created once; props are pushed in through the effects below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // External text changes (a comment inserted, a reload) land as the smallest
  // replaces that turn the buffer into the new text, so the cursor stays put.
  // The change carries externalSync (lets it touch a marker the change filter
  // would otherwise protect) and is excluded from history, so Undo never
  // walks back an agent rewrite or a comment insertion.
  const syncText = useCallback((text: string) => {
    const view = viewRef.current;
    if (!view) return;
    const changes = minimalReplaces(view.state.doc.toString(), text);
    if (!changes) return;
    view.dispatch({
      changes,
      annotations: [externalSync.of(true), Transaction.addToHistory.of(false)],
    });
  }, []);
  useEffect(() => syncText(rawMarkdown), [rawMarkdown, syncText]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: contextCompartment.current.reconfigure(
        richContext.of({
          filePath,
          mermaidSvgMap,
          keepLineBreaks,
          onOpenMermaidFullscreen: stableExpand,
        }),
      ),
    });
  }, [filePath, mermaidSvgMap, keepLineBreaks, stableExpand]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view || view.state.facet(commentVisibility) === visibility) return;
    view.dispatch({
      effects: visibilityCompartment.current.reconfigure(
        visibility ? commentVisibility.of(visibility) : [],
      ),
    });
  }, [visibility]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: editableCompartment.current.reconfigure(editability(readOnly)),
    });
  }, [readOnly]);
  // The glued-marker repair, once the tab's text is in and takes typing.
  useEffect(() => {
    if (textLoading) return;
    if (!ownTextRef.current) ownTextRef.current = viewRef.current?.state.doc ?? null;
    if (!readOnly) repairGluedMarkers();
  }, [rawMarkdown, readOnly, textLoading, repairGluedMarkers]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: sentCompartment.current.reconfigure(
        sentCommentsFacet.of(sentCommentIds ?? new Set()),
      ),
    });
  }, [sentCommentIds]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    // Reopening search after a close must re-report even an unchanged count.
    if (searchQuery === undefined) lastCountRef.current = -1;
    view.dispatch({
      effects: searchCompartment.current.reconfigure(
        searchConfig.of({ query: searchQuery ?? '', activeIndex: searchActiveIndex ?? -1 }),
      ),
    });
  }, [searchQuery, searchActiveIndex]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    diffChunkRef.current = -1;
    view.dispatch({
      effects: diffCompartment.current.reconfigure(
        diffConfig.of(
          diffLines && newCleanToRawLine
            ? { lines: diffLines, newCleanToRawLine, filePath, keepLineBreaks }
            : null,
        ),
      ),
    });
  }, [diffLines, newCleanToRawLine, filePath, keepLineBreaks]);

  // Paints the last mouse selection while the App-level comment form holds
  // its text, so the highlight survives focus moving off the editor. The
  // recorded range is checked against selectionText (after stripping marker
  // bytes, which the rendered text never has): a mismatch means the App
  // selection came from elsewhere (e.g. a Mermaid SVG), so nothing is painted.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    let span: Span | null = null;
    if (selectionText) {
      const candidate = lastMouseSelection.current;
      // The selection's text has no line syntax drawn in the margin (a list
      // number, a bullet, a heading's hashes); the source slice does. And it
      // comes trimmed: a drag that starts or ends on a space still matches. A
      // line break the page joins, and the indent after it, is one space there.
      const plain = (text: string) =>
        text.replace(LINE_SYNTAX, '').replace(NOTE_SYNTAX, '').replace(/\s+/g, ' ').trim();
      const doc = view.state.doc.toString();
      if (
        candidate &&
        (plain(visibleText(doc, candidate)) === plain(selectionText) ||
          sameWords(renderedText(doc, candidate), selectionText))
      ) {
        span = candidate;
      }
    }
    view.dispatch({ effects: paintedSelection.of(span) });
  }, [selectionText, selectionOffset]);

  // Parked drafts: located once per new set (the caller keeps the array's
  // identity until a placement changes), then mapped through edits.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const text = view.state.doc.toString();
    const spans = new Map<string, Span>();
    const unpainted = new Set<string>();
    for (const d of drafts ?? []) {
      const span = locateDraft(text, d.selection);
      if (span) spans.set(d.id, span);
      else unpainted.add(d.id);
    }
    view.dispatch({ effects: setDraftSpans.of(spans) });
    draftsUnpaintedRef.current?.(unpainted);
    const raf = requestAnimationFrame(() => paintedRef.current?.(null));
    return () => cancelAnimationFrame(raf);
  }, [drafts]);

  // The active comment's anchor is painted on every change. The page moves to
  // it only when asked (scrollToComment): a click on its words finds them where
  // they are.
  useEffect(() => {
    viewRef.current?.dispatch({
      effects: activeCompartment.current.reconfigure(activeCommentFacet.of(activeCommentId)),
    });
  }, [activeCommentId]);

  useImperativeHandle(ref, () => ({
    syncText,
    handoff: (scrollEl) => {
      const view = viewRef.current;
      if (!view) return null;
      // What the unmount cleanup would settle, settled now so the handoff
      // (and the save that follows it) has the text the file will keep.
      flushTableGrids(view);
      flushTableFormat(view);
      tidyOpenLine(view);
      return captureHandoff(view, scrollEl);
    },
    format: (cmd) => {
      const view = viewRef.current;
      if (!view) return;
      // The control was clicked with mousedown prevented, so the editor still
      // holds focus and its selection; the command acts on that selection.
      runFormat(view, cmd);
    },
    viewportAnchor: (scrollEl) => {
      const view = viewRef.current;
      if (!view) return null;
      const top = scrollEl.getBoundingClientRect().top;
      const { doc } = view.state;
      const edge = view.lineBlockAtHeight(top - view.documentTop);
      // The rendered view knows a place by its block, not its line, so the
      // anchor is the block the line is in, from the block's own top: a line
      // far inside a list item once put the item's first line at its place.
      // A blank line or a comment's own line has no block, and frontmatter is
      // drawn as a box with no source of its own (of any length, so the scan
      // is not capped here as it is for the decorations rebuilt on every
      // change): there it is the first block below.
      const raw = doc.toString();
      const { cleanMarkdown, cleanToRawOffset } = parseComments(raw);
      const fm = frontmatterLines(doc, Infinity);
      const edgePos = rawToCleanPos(raw, edge.from);
      const cleanPos =
        readBlockAt(cleanMarkdown, edgePos, fm ? rawToCleanPos(raw, doc.line(fm.to).to) : 0) ??
        edgePos;
      const at = Math.min(cleanToRawOffset(cleanPos), doc.length);
      const anchor: ScrollAnchor = {
        cleanPos,
        offset: lineTextTop(view, at) - top,
        scrollTop: scrollEl.scrollTop,
        contentHeight: view.contentDOM.getBoundingClientRect().height,
        pageHeight: pageHeightOf(scrollEl),
        pageTop: pageTopOf(scrollEl) ?? undefined,
      };
      // The block's start can be out of the DOM (a long block, or one below a
      // tall stretch of raw HTML), and so can the lines between it and the
      // edge: drawn for a moment, with nothing painted in between, for the
      // inset the offset lacks and the heights it only had estimates of.
      const first = Math.min(at, edge.from);
      const last = Math.max(at, edge.from);
      if (first < view.viewport.from || last > view.viewport.to) {
        const edgeTop = view.documentTop + edge.top - top;
        scrollEl.scrollTop += view.documentTop + view.lineBlockAt(first).top - top;
        let inset = 0;
        for (let passes = 0; passes < 40; passes += 1) {
          layoutPass(view);
          inset = lineInset(view, at) ?? inset;
          if (view.viewport.to >= last) break;
          scrollEl.scrollTop += Math.max(scrollEl.clientHeight, 200);
        }
        anchor.offset =
          edgeTop + view.lineBlockAt(at).top - view.lineBlockAt(edge.from).top + inset;
        restoreScrollTop(scrollEl, anchor);
      }
      return anchor;
    },
    anchorTops: (pageEl) => {
      const view = viewRef.current;
      const out = new Map<string, number>();
      if (!view) return out;
      const pageTop = pageEl.getBoundingClientRect().top;
      const anchors = commentAnchorRanges(view.state.doc.toString());
      const offsets = recordAnchorOffsets(view, anchors);
      for (const [id, { from }] of anchors) {
        // coordsAtPos is exact for rendered text (a wrapped line's second
        // row measures its own row); lineBlockAt plus the offset recorded
        // the last time the anchor was drawn covers the unrendered rest.
        const top =
          gridAnchorTop(view, id) ??
          view.coordsAtPos(from)?.top ??
          view.documentTop + view.lineBlockAt(from).top + (offsets.get(id) ?? 0);
        out.set(id, top - pageTop);
      }
      for (const [id, { from }] of view.state.field(draftField)) {
        // A draft drawn in a table's grid is measured on its mark there.
        const mark = [...view.contentDOM.querySelectorAll<HTMLElement>(`[${DRAFT_MARK}]`)].find(
          (el) => el.getAttribute(DRAFT_MARK)?.split(',').includes(id),
        );
        const top =
          mark?.getBoundingClientRect().top ??
          view.coordsAtPos(from)?.top ??
          view.documentTop + view.lineBlockAt(from).top;
        out.set(id, top - pageTop);
      }
      return out;
    },
    getDraftRect: (id) => {
      const view = viewRef.current;
      if (!view) return null;
      let rect: DOMRect | null = null;
      for (const el of view.contentDOM.querySelectorAll<HTMLElement>(`[${DRAFT_MARK}]`)) {
        if (!el.getAttribute(DRAFT_MARK)?.split(',').includes(id)) continue;
        const r = el.getBoundingClientRect();
        rect = rect
          ? new DOMRect(
              Math.min(rect.left, r.left),
              Math.min(rect.top, r.top),
              Math.max(rect.right, r.right) - Math.min(rect.left, r.left),
              Math.max(rect.bottom, r.bottom) - Math.min(rect.top, r.top),
            )
          : r;
      }
      return rect;
    },
    revealDraft: (id) => {
      const view = viewRef.current;
      const span = view?.state.field(draftField).get(id);
      if (view && span)
        view.dispatch({
          effects: EditorView.scrollIntoView(span.from, { y: 'nearest', yMargin: 96 }),
        });
    },
    scrollToComment: (id) => {
      const view = viewRef.current;
      if (!view) return;
      const r = anchorRange(view.state.doc.toString(), id);
      if (r) jumpToComment(view, id, r.from, onCommentJump?.());
    },
    selectSentence: () => {
      const view = viewRef.current;
      if (!view) return false;
      const { main } = view.state.selection;
      if (!main.empty) return true;
      const line = view.state.doc.lineAt(main.head);
      // Skip the block's own syntax so the selection is prose, not markup.
      const lead = BLOCK_LEAD.exec(line.text)?.[0].length ?? 0;
      const text = line.text.slice(lead);
      const at = Math.max(0, main.head - line.from - lead);
      let start = 0;
      let end = text.length;
      const breaks = /[.!?]["')\]]*\s+/g;
      let m: RegExpExecArray | null;
      while ((m = breaks.exec(text))) {
        const boundary = m.index + m[0].length;
        if (boundary <= at) start = boundary;
        else {
          end = m.index + m[0].trimEnd().length;
          break;
        }
      }
      while (start < end && /\s/.test(text[start])) start++;
      while (end > start && /\s/.test(text[end - 1])) end--;
      if (end <= start) return false;
      const span = { from: line.from + lead + start, to: line.from + lead + end };
      view.dispatch({ selection: { anchor: span.from, head: span.to } });
      // Painted like a mouse selection once the comment form takes focus.
      lastMouseSelection.current = span;
      return true;
    },
    focus: () => viewRef.current?.focus(),
    selectedMarkdown: () => {
      const view = viewRef.current;
      if (!view) return null;
      const r = view.state.selection.main;
      if (r.empty) return null;
      return visibleText(view.state.doc.toString(), { from: r.from, to: r.to });
    },
    formatState: () =>
      viewRef.current ? formatStateAt(viewRef.current.state) : EMPTY_FORMAT_STATE,
    getHeadings: () => (viewRef.current ? headingsFor(viewRef.current.state) : []),
    activeHeadingId: (scrollEl) =>
      viewRef.current
        ? activeHeadingAt(viewRef.current, headingsFor(viewRef.current.state), scrollEl)
        : null,
    pastFirstHeading: (scrollEl) =>
      viewRef.current
        ? pastFirstHeading(viewRef.current, headingsFor(viewRef.current.state), scrollEl)
        : false,
    scrollToHeading: (id, offset = 0) => {
      const view = viewRef.current;
      if (!view) return;
      const heading = headingsFor(view.state).find((x) => x.id === id);
      if (heading) jumpToHeading(view, heading, offset, (v) => headingsFor(v.state));
    },
    diffNext: () => stepDiffChunk(1),
    diffPrev: () => stepDiffChunk(-1),
    diffMarkPieces: (scrollEl) => {
      const view = viewRef.current;
      if (!view) return [];
      const origin = view.documentTop - scrollEl.getBoundingClientRect().top + scrollEl.scrollTop;
      return overlayRows(view.state).map((row) => {
        // The line's block holds the widgets drawn before and after it.
        const block = view.lineBlockAt(row.pos);
        const pieces = Array.isArray(block.type) ? block.type : [block];
        const piece =
          (row.part === 'removed'
            ? pieces.find((p) => isRemovedBlock(p.widget, row.chunk))
            : pieces.find((p) => p.type === BlockType.Text)) ?? block;
        return {
          index: row.chunk,
          part: row.part,
          top: origin + piece.top,
          height: piece.height,
          // As the page reads: no markers, and no heading, list or quote
          // syntax at the start of a line.
          text: row.text.replace(createCommentMarkerRegex(), '').replace(LINE_SYNTAX, ''),
        };
      });
    },
    diffGoTo: (index) => {
      const view = viewRef.current;
      const pos = view ? diffChunkPositions(view.state)[index] : undefined;
      if (!view || pos == null) return;
      diffChunkRef.current = index;
      jumpToChange(view, index, pos);
    },
  }));

  function stepDiffChunk(dir: 1 | -1) {
    const view = viewRef.current;
    if (!view) return;
    const positions = diffChunkPositions(view.state);
    if (positions.length === 0) return;
    // Before any step, next goes to the first chunk and prev to the last.
    const n =
      diffChunkRef.current < 0
        ? dir > 0
          ? 0
          : positions.length - 1
        : (diffChunkRef.current + dir + positions.length) % positions.length;
    diffChunkRef.current = n;
    jumpToChange(view, n, positions[n]);
  }

  return <div ref={hostRef} className="mdr-live-editor" data-live-editor />;
});
