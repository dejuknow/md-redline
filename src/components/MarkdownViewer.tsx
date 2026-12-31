import {
  memo,
  useRef,
  useLayoutEffect,
  forwardRef,
  useImperativeHandle,
  useMemo,
  useEffect,
} from 'react';
import { resolveSelection } from '../lib/selection-resolver';
import { smoothScrollTo } from '../lib/smooth-scroll';
import { foldedAway, holdFolds, unfold } from '../lib/details-state';
import type { MdComment } from '../types';
import type { DraftSelection } from '../lib/comment-drafts';
import { getEffectiveStatus, hasNoPlace } from '../types';
import { stripAnchorFormatting, stripInlineFormatting } from '../lib/comment-parser';
import {
  copiesIn,
  copyAtPlace,
  pageBlocks,
  placeOnPage,
  type PageBlock,
  type PagePlace,
} from '../lib/page-place';
import { renderedAnchorTexts } from '../lib/anchor-rendered-text';
import { assignHeadingIds } from '../lib/heading-slugs';
import { handleLocalLinkClick, type LocalLinkTarget } from '../lib/source-jump';
import { sanitizeRenderedMarkdown } from '../lib/sanitize-html';
import {
  useMermaidRenderer,
  extractMermaidSources,
  type MermaidResult,
} from '../hooks/useMermaidRenderer';
import { collectVisibleTextNodes } from '../lib/visible-text';
import {
  ACTIVE_MATCH,
  clearSearchMatches,
  highlightSearchMatches,
  scrollMarkToCenter,
} from '../lib/search-highlight';
import {
  applyMermaidHighlightStyles,
  applyMermaidSvgTextHighlight,
  getMermaidHighlightTheme,
} from '../lib/mermaid-highlights';
import {
  SELECTED_CHIP_ATTR,
  SELECTION_MARK_CLASS,
  SELECTION_MARK_SELECTOR,
  boxListText,
  canHighlightSelection,
  clearPendingSelection,
  highlightMayNotPaint,
  isOnPendingSelection,
  pendingSelectionRanges,
  setPendingSelection,
} from '../lib/selection-mark';
import { isSecondaryClick } from '../lib/platform';
import { colorCodeBlocks, cutLongCode } from '../lib/code-blocks';
import { watchTableOverflow } from '../lib/table-overflow';
import { selectWordAtPoint } from '../lib/word-at-point';
import { BLOCK_TAGS, type TextWrap, wrapInBlock } from '../lib/wrap-marks';
import { codeBlockOf, codeBlockText } from './CodeCopyButton';
import { PROSE_CLASS } from '../editor/proseClass';
import { captureViewportAnchor, viewportAnchorScrollTop } from '../lib/viewport-anchor';

export interface ViewerContextMenuInfo {
  /**
   * 'selection' when user right-clicks on selected text; 'highlight' when on a
   * comment mark; 'code' when on a code block with neither.
   */
  type: 'selection' | 'highlight' | 'code';
  /** Comment IDs (only for 'highlight' type) */
  commentIds?: string[];
  /**
   * The live native selection this was resolved from, when the menu came from
   * a range rather than a painted mark. The consumer compares it with the
   * committed selection: a drag made while the selection was locked leaves the
   * two holding different text, and a menu built from the committed one would
   * sit over one passage while acting on another.
   */
  liveText?: string;
  /**
   * Where that live range starts, in the same visible-text coordinates as a
   * committed selection's `offset`. Text alone cannot tell two copies of the
   * same words apart (#87): a locked selection and a fresh drag over a second
   * occurrence hold the same string.
   */
  liveOffset?: number;
  /**
   * The text of the code block the menu was asked for over, as its copy
   * button would copy it. Set alongside any type, so a selection or comment
   * inside a block still offers the whole block: the hover button is the only
   * other way to copy it, and a touch, a pen or a keyboard can't hover.
   */
  codeText?: string;
  /** Screen coordinates for the menu */
  x: number;
  y: number;
}

/**
 * A rendered diagram (or its error box) replaces the <pre> that carried the
 * block's source span. A link to a line inside it still lands on it, through a
 * range kept for jumps only: as a data-src span it would change what Copy as
 * Markdown slices for a selection across the diagram.
 */
function keepJumpRange(pre: HTMLElement, replacement: HTMLElement): void {
  if (!pre.dataset.srcStart || !pre.dataset.srcEnd) return;
  replacement.dataset.jumpStart = pre.dataset.srcStart;
  replacement.dataset.jumpEnd = pre.dataset.srcEnd;
}

interface Props {
  html: string;
  cleanMarkdown: string;
  /**
   * Which document this is (App passes the file path). A change is a document
   * arriving rather than an edit to the one on screen: the viewer leaves its
   * position to App's restore instead of carrying the outgoing document's
   * place into it.
   */
  documentKey?: string | null;
  comments: MdComment[];
  activeCommentId: string | null;
  selectionText: string | null;
  selectionOffset: number | null;
  /** The text on each side of the selection as it was taken: what tells its
   *  copy of the words from another once a diagram, drawn, moved the offset. */
  selectionContextBefore?: string;
  selectionContextAfter?: string;
  onHighlightClick: (commentId: string) => void;
  /** A link to a Markdown file, with the place in it the link names, if any. */
  onLocalLinkClick?: (path: string, target: LocalLinkTarget) => void;
  /** The same link opened in a tab behind this one: a middle click or
   *  Cmd/Ctrl-click. */
  onLocalLinkOpenInBackground?: (path: string, target: LocalLinkTarget) => void;
  /** A middle click or Cmd/Ctrl-click on a link to a place in this document,
   *  which has no tab to open behind this one. */
  onSameDocumentLinkInBackground?: (fragment: string) => void;
  /** A plain click or Enter on a link to a local path no tab can open. */
  onLocalOtherLink?: (path: string, at: { x: number; y: number }, viaKeyboard: boolean) => void;
  /** A link to a place in this document (`#setup`); returns whether it took
   *  it. The browser follows a link it does not take, or every such link
   *  without it. */
  onFragmentLinkClick?: (fragment: string) => boolean;
  /** Returns whether it opened a menu; the native one is suppressed only then. */
  onContextMenu?: (info: ViewerContextMenuInfo) => boolean;
  sentCommentIds?: string[];
  searchQuery?: string;
  searchActiveIndex?: number;
  onSearchCount?: (count: number) => void;
  /** Called right before the reader is scrolled to a search match they moved
   *  to (a new query, the next or previous match), not on a document's
   *  arrival or a repaint, and only when there is a match to go to: Back
   *  records the jump from where they were (useNavHistory). */
  onSearchJump?: () => void;
  /** Called right before a scroll to a comment's highlight that moves the
   *  page a quarter of a screen or more (a card clicked, N / P, a jump to an
   *  agent's question): Back records the jump from where the reader was. */
  onCommentJump?: () => void;
  theme?: string;
  mermaidSvgMap?: Map<string, MermaidResult>;
  onOpenMermaidFullscreen?: (source: string, blockIndex: number) => void;
  /**
   * Called after each imperative highlight paint so overlays can re-measure
   * anchors. Carries the ids of OPEN comments whose anchor this pass tried to
   * paint and could not find in the rendered DOM: present in the file, but
   * missing from the render (a dropped HTML comment, for instance). `null`
   * means the pass is not authoritative and the caller should keep whatever
   * it already had: a Mermaid block still loading has no text for its labels
   * to match against yet, so a comment anchored inside it would otherwise
   * flash as unpainted for one pass before the diagram catches up.
   */
  onHighlightsPainted?: (unpaintedIds: ReadonlySet<string> | null) => void;
  /**
   * Unsent comment drafts to paint, already filtered by the caller to those
   * that can be placed (not stale, not open in the composer). Each paints as a
   * lighter mark of its own, never as a comment: it has no thread, no active
   * state and no entry in the comment-mark click path. Keep the array stable
   * between renders, since a new identity repaints the document.
   */
  drafts?: ReadonlyArray<{ id: string; selection: DraftSelection }>;
  /** A click on a draft's mark. */
  onDraftClick?: (id: string) => void;
}

export interface TocHeading {
  id: string;
  text: string;
  level: number; // 1-6
}

/**
 * Every painted comment mark that answers for a thread: what a click, a
 * right-click, and scroll-to-comment all look for. One list, because the three
 * of them have to agree: a class wired into the click path but missed in the
 * context-menu path is a mark you can open but not act on.
 *
 * Deliberately NOT the list the active-mark queries use. Those drive
 * drag-resize, and `comment-highlight-resolved-active` is left out of them on
 * purpose: a settled thread offers no anchor handles, and nothing in
 * useDragHandles checks status, so this omission is the only thing enforcing
 * that.
 */
export const COMMENT_MARK_SELECTOR =
  '.comment-highlight, .comment-highlight-sent, .comment-highlight-resolved, .mermaid-comment-highlight';

/**
 * A painted draft: an HTML mark, or an SVG label inside a diagram. Kept out of
 * COMMENT_MARK_SELECTOR on purpose, since a draft is not a thread: nothing that
 * reads that list (drag-resize, the context menu, scroll-to-comment) should
 * treat one as a comment.
 */
const DRAFT_MARK_SELECTOR = '.comment-highlight-draft, .mermaid-comment-draft';

/**
 * The draft ids a painted draft element answers for. An HTML mark is its own
 * element and carries its id in data-comment-ids (so the margin layout finds
 * it); an SVG label can also be a comment's, so its draft ids live apart in
 * data-draft-ids and never touch the comment list.
 */
function draftIdsOf(el: HTMLElement): string[] {
  const raw = el.classList.contains('mermaid-comment-draft')
    ? el.dataset.draftIds
    : el.dataset.commentIds;
  return raw ? raw.split(',') : [];
}

/**
 * The mark a pointer event should act on. `closest` returns the innermost, and
 * for anchors that OVERLAP without matching, the innermost is whichever group
 * happened to be painted last: wrapText walks into existing marks, so a
 * resolved trace on "brute force" nests inside an open comment's mark on
 * "brute force attacks". Clicking the shared words would then open the settled
 * thread while the live comment's card sat untouched.
 *
 * An open comment still needs a decision and a resolved one is a memento, so
 * the live ancestor wins. The cost is that a trace entirely enclosed by an open
 * highlight cannot be clicked; it stays visible, and the thread is still
 * reachable from the rail. Traces that merely start or end inside another
 * anchor keep the part of themselves that sticks out.
 */
/** Text offsets of the live native selection within `container`, or null. */
function liveSelectionOffsets(
  container: HTMLElement,
): { start: number; end: number; text: string } | null {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (!container.contains(range.startContainer) || !container.contains(range.endContainer))
    return null;
  const offsetOf = (node: Node, offset: number) => {
    const probe = document.createRange();
    probe.setStart(container, 0);
    probe.setEnd(node, offset);
    return probe.toString().length;
  };
  const start = offsetOf(range.startContainer, range.startOffset);
  const end = offsetOf(range.endContainer, range.endOffset);
  return end > start ? { start, end, text: range.toString() } : null;
}

/** Re-select the text at `offsets` after its nodes were replaced. */
function restoreSelectionOffsets(
  container: HTMLElement,
  offsets: { start: number; end: number; text: string },
): void {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  let seen = 0;
  let startNode: Node | null = null;
  let startOffset = 0;
  let endNode: Node | null = null;
  let endOffset = 0;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const len = node.textContent?.length ?? 0;
    if (!startNode && seen + len >= offsets.start) {
      startNode = node;
      startOffset = offsets.start - seen;
    }
    if (seen + len >= offsets.end) {
      endNode = node;
      endOffset = offsets.end - seen;
      break;
    }
    seen += len;
  }
  if (!startNode || !endNode) return;
  const range = document.createRange();
  range.setStart(startNode, startOffset);
  range.setEnd(endNode, endOffset);
  // The rebuild may have been for new content (an agent's edit landing);
  // then the same offsets cover other text and the selection is dropped
  // rather than put on words the reader never chose. Whitespace is compared
  // loosely: the rebuilt markup can break lines differently.
  const collapse = (s: string) => s.replace(/\s+/g, ' ').trim();
  if (collapse(range.toString()) !== collapse(offsets.text)) return;
  const sel = window.getSelection();
  if (!sel) return;
  sel.removeAllRanges();
  sel.addRange(range);
}

function markToAct(target: HTMLElement): HTMLElement | null {
  const mark = target.closest(COMMENT_MARK_SELECTOR) as HTMLElement | null;
  if (!mark?.classList.contains('comment-highlight-resolved')) return mark;
  let ancestor = mark.parentElement?.closest(COMMENT_MARK_SELECTOR) as HTMLElement | null;
  while (ancestor) {
    if (!ancestor.classList.contains('comment-highlight-resolved')) return ancestor;
    ancestor = ancestor.parentElement?.closest(COMMENT_MARK_SELECTOR) as HTMLElement | null;
  }
  return mark;
}

export interface MarkdownViewerHandle {
  getContainer: () => HTMLElement | null;
  /**
   * Says that the caller changed the page by hand (an anchor drag draws its
   * own marks), so the next pass builds it instead of keeping it.
   */
  forgetPage: () => void;
  scrollToComment: (commentId: string) => void;
  getActiveMark: () => HTMLElement | null;
  getActiveMarks: () => HTMLElement[];
  getHeadings: () => TocHeading[];
  /** Where a draft's mark is on screen, or null when it is not painted. */
  getDraftRect: (draftId: string) => DOMRect | null;
  /**
   * Scrolls a draft's mark to the middle of the document when it is not
   * wholly in view, at once (not smoothly), so the next getDraftRect reads
   * where it landed. Does nothing when it is not painted.
   */
  revealDraft: (draftId: string) => void;
}

// React.memo prevents re-renders from parent state changes that don't affect our props.
// Combined with ref-based innerHTML (no dangerouslySetInnerHTML), React never touches
// the container's children — our useLayoutEffect is the sole DOM manager.
export const MarkdownViewer = memo(
  forwardRef<MarkdownViewerHandle, Props>(function MarkdownViewer(
    {
      html,
      cleanMarkdown,
      documentKey,
      comments,
      activeCommentId,
      selectionText,
      selectionOffset,
      selectionContextBefore,
      selectionContextAfter,
      onHighlightClick,
      onLocalLinkClick,
      onLocalLinkOpenInBackground,
      onSameDocumentLinkInBackground,
      onLocalOtherLink,
      onFragmentLinkClick,
      onContextMenu: onCtxMenu,
      sentCommentIds,
      searchQuery,
      searchActiveIndex,
      onSearchCount,
      onSearchJump,
      onCommentJump,
      theme,
      mermaidSvgMap: mermaidSvgMapProp,
      onOpenMermaidFullscreen,
      onHighlightsPainted,
      drafts,
      onDraftClick,
    },
    ref,
  ) {
    const containerRef = useRef<HTMLDivElement>(null);
    const activeMarkRef = useRef<HTMLElement | null>(null);
    const searchCountCb = useRef(onSearchCount);
    searchCountCb.current = onSearchCount;
    const searchJumpCb = useRef(onSearchJump);
    searchJumpCb.current = onSearchJump;
    const commentJumpCb = useRef(onCommentJump);
    commentJumpCb.current = onCommentJump;
    // Ref (not a dep) so an unstable onHighlightsPainted identity from the
    // caller doesn't re-trigger the highlight effect below.
    const highlightsPaintedCb = useRef(onHighlightsPainted);
    highlightsPaintedCb.current = onHighlightsPainted;
    // The last rebuild that left a document on screen: which document, and
    // the state that moves the reader when it changes. Null until one has (a
    // fresh mount, or a document still on its first load). The next pass
    // compares against it to tell an arrival, a jump and an edit apart (see
    // the reader's-place capture).
    const lastRebuildRef = useRef<{
      documentKey: string | null | undefined;
      html: string;
      mermaidSvgMap: Map<string, MermaidResult>;
      activeCommentId: string | null;
      searchQuery: string | undefined;
      searchActiveIndex: number | undefined;
    } | null>(null);
    // What the page on screen was built from, and whether that build put the
    // selection into it. Null when the page is not one this component built:
    // before the first build, after an unmount, and once an anchor drag has
    // changed it.
    const builtRef = useRef<{ from: readonly unknown[]; selectionInPage: boolean } | null>(null);
    /** Stops the watchers of the tables the last build put in the page. */
    const stopTablesRef = useRef<Array<() => void>>([]);

    // Mermaid rendering. When App hoists useMermaidRenderer and passes the map
    // as a prop, we use that (so both the viewer and fullscreen modal share the
    // same pre-rendered SVGs). Otherwise fall back to a local hook call so that
    // direct-render usages (e.g. unit tests) continue to work without App wiring.
    // Empty-string source -> hasMermaidBlocks returns false -> the hook is a no-op.
    const localSvgMap = useMermaidRenderer(
      mermaidSvgMapProp ? '' : cleanMarkdown,
      theme || 'light',
    );
    const mermaidSvgMap = mermaidSvgMapProp ?? localSvgMap;

    // What extractMermaidSources recognizes as a fenced Mermaid block, over
    // the REAL cleanMarkdown regardless of whether SVG rendering itself is
    // hoisted to App or done locally above: this only asks "does the
    // renderer's own extraction regex see this fence at all", which does not
    // depend on that. A fence outside its recognized shape (nested in a
    // blockquote or list item, ~~~ fenced, four backticks, trailing text
    // after "mermaid", unclosed) never gets a mermaidSvgMap entry and never
    // will, so the loading guard below must not wait on it forever.
    const extractableMermaidSources = useMemo(
      () => new Set(extractMermaidSources(cleanMarkdown)),
      [cleanMarkdown],
    );

    // Build a mapping from clean markdown offsets to rendered/plain text offsets.
    // cleanOffset lives in clean-markdown space (with ** ## etc), but DOM text is
    // in rendered space (formatting stripped). We need to convert before matching.
    const strippedDoc = useMemo(() => stripInlineFormatting(cleanMarkdown), [cleanMarkdown]);

    useImperativeHandle(ref, () => ({
      getContainer: () => containerRef.current,
      forgetPage: () => {
        builtRef.current = null;
      },
      scrollToComment: (commentId: string) => {
        if (!containerRef.current) return;
        const marks = containerRef.current.querySelectorAll(COMMENT_MARK_SELECTOR);
        const mark = Array.from(marks).find((m) =>
          (m as HTMLElement).dataset.commentIds?.split(',').includes(commentId),
        );
        if (!mark) return;
        // Reveal, do not relocate: an anchor already on screen (with a
        // margin) stays put, so clicking a card never moves the page under
        // the reader; one off screen comes in by the nearest edge, a third of
        // the way down when it is below (reading continues downward from the
        // anchor, so the runway belongs below it). Edit mode has the same
        // rule and numbers in jumpToComment (editor/jumps.ts).
        const scroller = containerRef.current.closest<HTMLElement>('.overflow-y-auto');
        // In a section the reader has folded away it has no place to go to
        // until that opens, which can move the text: a jump, reported before.
        const folded = foldedAway(mark);
        if (folded) {
          commentJumpCb.current?.();
          unfold(mark);
        }
        if (scroller) {
          const markRect = (mark as HTMLElement).getBoundingClientRect();
          const scRect = scroller.getBoundingClientRect();
          const margin = 96;
          if (markRect.top >= scRect.top + margin && markRect.bottom <= scRect.bottom - margin)
            return;
          const top =
            markRect.top < scRect.top + margin
              ? scroller.scrollTop + markRect.top - scRect.top - margin
              : scroller.scrollTop + markRect.top - scRect.top - scRect.height / 3;
          // Where the scroll will really end, within what the scroller can
          // reach: a jump for Back only when that moves the page.
          const reach = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
          const landing = Math.min(Math.max(0, top), reach);
          if (!folded && Math.abs(landing - scroller.scrollTop) >= scroller.clientHeight / 4) {
            commentJumpCb.current?.();
          }
          smoothScrollTo(scroller, top);
        } else {
          mark.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
      },
      getDraftRect: (draftId: string) => {
        const container = containerRef.current;
        if (!container) return null;
        // Compared by attribute rather than built into a selector: draft ids
        // carry a colon.
        let rect: DOMRect | null = null;
        for (const el of container.querySelectorAll<HTMLElement>(DRAFT_MARK_SELECTOR)) {
          if (!draftIdsOf(el).includes(draftId)) continue;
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
      revealDraft: (draftId: string) => {
        const container = containerRef.current;
        if (!container) return;
        let mark: HTMLElement | null = null;
        for (const el of container.querySelectorAll<HTMLElement>(DRAFT_MARK_SELECTOR)) {
          if (draftIdsOf(el).includes(draftId)) {
            mark = el;
            break;
          }
        }
        if (!mark) return;
        unfold(mark);
        const r = mark.getBoundingClientRect();
        const scroller = container.closest<HTMLElement>('.overflow-y-auto');
        if (!scroller) {
          if (r.top >= 0 && r.bottom <= window.innerHeight) return;
          mark.scrollIntoView({ block: 'center', behavior: 'instant' });
          return;
        }
        const sc = scroller.getBoundingClientRect();
        if (r.top >= sc.top && r.bottom <= sc.bottom) return;
        // At once, not a glide: the composer opens at the rect read right
        // after, and an expanded composer does not follow a scroll still
        // running.
        scroller.scrollTo({
          top: scroller.scrollTop + r.top - sc.top - sc.height / 2 + r.height / 2,
          behavior: 'instant',
        });
      },
      getActiveMark: () => activeMarkRef.current,
      getActiveMarks: () => {
        if (!containerRef.current) return [];
        return Array.from(
          containerRef.current.querySelectorAll(
            '.comment-highlight-active, .mermaid-comment-highlight-active',
          ),
        ) as HTMLElement[];
      },
      getHeadings: () => {
        if (!containerRef.current) return [];
        const els = containerRef.current.querySelectorAll('h1, h2, h3, h4, h5, h6');
        return Array.from(els).map((el) => ({
          id: el.id,
          text: el.textContent?.trim() || '',
          level: parseInt(el.tagName[1], 10),
        }));
      },
    }));

    // Delegate clicks on .mermaid-block-expand buttons to open the fullscreen modal.
    useEffect(() => {
      const container = containerRef.current;
      if (!container) return;
      const onClick = (e: MouseEvent) => {
        const target = e.target as HTMLElement;
        const btn = target.closest<HTMLButtonElement>('.mermaid-block-expand');
        if (!btn) return;
        const source = btn.dataset.mermaidSource;
        const blockIndex = Number(btn.dataset.mermaidBlockIndex ?? '0');
        if (source && onOpenMermaidFullscreen) onOpenMermaidFullscreen(source, blockIndex);
      };
      container.addEventListener('click', onClick);
      return () => container.removeEventListener('click', onClick);
    }, [onOpenMermaidFullscreen]);

    // An image that fails to load draws its alt text in place of the picture.
    // WebKit sometimes misses that: an image it laid out while still loading
    // keeps the empty box it had then, so its alt text never shows and the
    // text below sits higher than it does in edit mode. Taking the image out
    // of the layout and putting it back makes WebKit draw it as a failed
    // image. Elsewhere this changes nothing. `error` does not bubble, so the
    // listener captures, and it is in place before the effect below puts the
    // first images in the page.
    useLayoutEffect(() => {
      const container = containerRef.current;
      if (!container) return;
      const onImageError = (e: Event) => {
        const img = e.target;
        if (!(img instanceof HTMLImageElement)) return;
        const display = img.style.display;
        img.style.display = 'none';
        void img.offsetHeight;
        img.style.display = display;
      };
      container.addEventListener('error', onImageError, true);
      return () => container.removeEventListener('error', onImageError, true);
    }, []);

    // Declared before the effect that builds the page, so it is cleaned up
    // first and the build that follows (StrictMode runs both twice) is whole.
    useLayoutEffect(() => {
      const container = containerRef.current;
      return () => {
        for (const stop of stopTablesRef.current) stop();
        stopTablesRef.current = [];
        if (container) clearPendingSelection(container);
        builtRef.current = null;
      };
    }, []);

    // Before the effect that builds the page too: it watches what that one does.
    useLayoutEffect(() => {
      const container = containerRef.current;
      return container ? colorCodeBlocks(container) : undefined;
    }, []);

    // Set innerHTML and apply highlights after React commits.
    // We manage innerHTML ourselves (no dangerouslySetInnerHTML) so React's
    // reconciliation never interferes with our DOM modifications.
    useLayoutEffect(() => {
      const container = containerRef.current;
      if (!container) return;

      const scroller = container.closest<HTMLElement>('.overflow-y-auto');
      const prior = lastRebuildRef.current;
      const arriving = prior === null || prior.documentKey !== documentKey;
      const searchChanged =
        arriving ||
        (prior.searchQuery ?? '') !== (searchQuery ?? '') ||
        prior.searchActiveIndex !== searchActiveIndex;
      const searchMoved = arriving || (!!searchQuery && searchChanged);

      // Every pass that paints the search's matches does it here. Only one
      // that moved the search (a new query, a step to the next or previous
      // match) or brought a document in scrolls to the active one. An agent
      // edit with the find bar open is neither: the reader stays where they
      // are reading, held there by the correction below.
      const paintSearch = () => {
        if (!searchQuery) {
          searchCountCb.current?.(0);
          return;
        }
        const count = highlightSearchMatches(container, searchQuery, searchActiveIndex ?? 0, false);
        const active = searchMoved ? container.querySelector(ACTIVE_MATCH) : null;
        if (active) {
          // A move through the matches (not an arrival) is a jump for Back,
          // reported while the reader is still where they were: before the
          // scroll starts, and before a section opens and moves the text.
          if (!arriving) searchJumpCb.current?.();
          unfold(active);
          scrollMarkToCenter(container, active);
        }
        searchCountCb.current?.(count);
      };
      const findActiveMark = () => {
        // For the drag handles.
        activeMarkRef.current = container.querySelector<HTMLElement>(
          '.comment-highlight-active, .mermaid-comment-highlight-active',
        );
      };

      // A new selection, open comment or search leaves the page as it is, and
      // changes only its own highlights (#86, #550). Building the same page
      // again took seconds in WebKit on a long document, and replaced what the
      // reader pressed before the click came: a link or a highlight clicked
      // with text selected did nothing. A highlight that is drawn into the
      // page takes the build below: a selection of marks or on a diagram's
      // label, now or before, and a comment on such a label.
      const from = [
        html,
        documentKey,
        comments,
        strippedDoc,
        sentCommentIds,
        mermaidSvgMap,
        extractableMermaidSources,
        drafts,
      ];
      const built = builtRef.current;
      let live: ReturnType<typeof liveSelectionOffsets> | undefined;
      if (prior && built && !built.selectionInPage && from.every((v, i) => v === built.from[i])) {
        // The matches go first, as a build looks for the selection's form in a
        // page without them. They move text into other nodes, so a live native
        // selection is noted before, and put back after, as the build does.
        if (searchChanged) {
          live = liveSelectionOffsets(container);
          clearSearchMatches(container);
        }
        const findSelection = (onLabel?: () => void) =>
          (selectionText &&
            rangesForText(
              container,
              selectionText,
              selectionOffset ?? undefined,
              onLabel,
              true,
              selectionContextBefore,
              selectionContextAfter,
            )) ||
          [];
        let ranges = selectionText ? rangesOverPage(findSelection) : [];
        if (ranges && moveActiveHighlight(container, prior.activeCommentId, activeCommentId)) {
          findActiveMark();
          if (searchChanged) {
            paintSearch();
            ranges = findSelection();
            if (live && ranges.length === 0) restoreSelectionOffsets(container, live);
          }
          if (ranges.length > 0) collapseNativeSelection(container);
          paintSelectionOver(container, ranges);
          lastRebuildRef.current = { ...prior, activeCommentId, searchQuery, searchActiveIndex };
          // The comments keep their places, and what is placed beside one or
          // beside the selection measures it again.
          highlightsPaintedCb.current?.(null);
          return;
        }
      }
      for (const stop of stopTablesRef.current) stop();
      stopTablesRef.current = [];
      paintSelectionOver(container, []);

      // Capture each wide table's horizontal scroll BEFORE the innerHTML
      // rebuild below tears the subtree down. This effect re-runs on dep
      // changes that don't touch table content (a comment added or resolved),
      // so without this a reviewer scrolled into a hidden column snaps back to
      // the left the moment they comment.
      // Captured with a content-identity key (not DOM position) so the restore
      // below survives edits/agent rewrites that add or reorder tables.
      // A live native selection inside the container (a word a right-click
      // just selected, a drag not yet committed) dies with the subtree the
      // rebuild replaces; its text offsets are kept so it can be put back.
      const priorSelection = live === undefined ? liveSelectionOffsets(container) : live;
      const priorTableScroll = Array.from(
        container.querySelectorAll<HTMLElement>('.table-scroll__viewport'),
        (vp) => ({ key: tableScrollKey(vp), scrollLeft: vp.scrollLeft }),
      );

      // Capture the reader's place in the document BEFORE the innerHTML
      // rebuild below tears the whole subtree down. Native scroll anchoring
      // needs a node that exists on both sides of a DOM mutation to hold the
      // viewport steady, and a full innerHTML replacement leaves none, so the
      // reader would be displaced by however much content changed above them.
      // See lib/viewport-anchor.ts for how the anchor is identified.
      //
      // Not when a document is arriving: a fresh mount (the diff overlay
      // closing, a return from raw view), a switch to another file, or the
      // first pass with content after one that had none (a tab on its first
      // load). App restores the arriving document's own position
      // (useScrollMemory), and the outgoing document's place means nothing in
      // it. An empty viewer must not be measured anyway: reading layout before
      // the fill below lays the scroller out around nothing and clamps its
      // scrollTop to fit, dropping the reader at the top. Left unread, the
      // browser keeps scrollTop through the fill.
      //
      // An edit always corrects: a pass whose content changed (its HTML, or
      // the diagrams rendered into it), whatever else changed with it.
      // Deleting a comment rewrites the file and clears the active comment in
      // the same commit, and the reader's place matters more than a jump that
      // the deletion did not start.
      //
      // Otherwise not when the pass is a jump: the active comment changed (a
      // jump to it or a card click started a smooth scroll before this commit)
      // or the search moved (the search pass below starts one). The correction
      // is an instant scrollTo, which would abort it. Opening or closing the
      // find bar is not a search move: with no query, nothing scrolls.
      //
      // Every other pass corrects too: a repaint of sent marks, or of a
      // selection painted into the page. Highlights do not move text, but the
      // rebuild re-inserts every image and diagram, and one that refetches or
      // collapses while it loads still shifts what is below it.
      const edited = !arriving && (prior.html !== html || prior.mermaidSvgMap !== mermaidSvgMap);
      const jumping =
        !arriving && !edited && (searchMoved || prior.activeCommentId !== activeCommentId);
      const priorAnchor =
        scroller && !arriving && !jumping ? captureViewportAnchor(scroller, container) : undefined;

      // The rebuild below destroys every text node a native selection inside
      // the viewer points into. Chromium collapses such a selection to a caret
      // at (container, 0), and the rest of the viewer relies on that: the
      // viewer paints the committed selection itself instead.
      // WebKit (Safari) keeps a corrupt one, a range that
      // reports (container, 0) at both ends yet is not collapsed and still
      // paints, and copies, whole blocks from the first one it touched. Over
      // the painted mark that showed as several stacked shades of selection
      // spilling into the margins. Collapse it to Chromium's caret first, so
      // both engines end in the same state.
      collapseNativeSelection(container);

      // The file says how each <details> stands at first; the reader, after.
      const restoreFolds = arriving ? null : holdFolds(container);

      // Set innerHTML from scratch — guarantees a clean starting state
      // Defense-in-depth: rehype-sanitize is the primary sanitizer, but
      // DOMPurify provides a second layer in case of a remark/rehype bypass.
      container.innerHTML = sanitizeRenderedMarkdown(html);
      restoreFolds?.();
      // An empty pass (a tab still on its first load) records nothing, so the
      // pass that brings its content is still the arrival.
      lastRebuildRef.current = container.firstElementChild
        ? { documentKey, html, mermaidSvgMap, activeCommentId, searchQuery, searchActiveIndex }
        : null;

      // The typography plugin zeroes the last block's bottom margin
      // (`.prose > :last-child`). Edit mode ends with the file's trailing
      // newline drawn as one blank source line, so an empty sentinel keeps
      // the last block's own margin here and both modes end at the same
      // height: same maximum scroll, same sticky rail position at the bottom.
      const end = document.createElement('div');
      end.setAttribute('data-prose-end', '');
      end.setAttribute('aria-hidden', 'true');
      container.appendChild(end);

      // --- Heading IDs ---
      assignHeadingIds(container);

      boxListText(container);
      cutLongCode(container);

      // --- Mermaid blocks ---
      // Tracks whether any diagram in this pass has no SVG yet, which makes
      // the pass non-authoritative for the unpainted-anchor report below: a
      // label inside that diagram cannot match anything until the SVG lands,
      // so a comment anchored on it would otherwise flag as unpainted for one
      // pass and then clear itself, flashing as an orphan.
      let mermaidLoading = false;
      const mermaidPres = container.querySelectorAll('pre');
      let mermaidBlockIndex = 0;
      for (const pre of mermaidPres) {
        const code = pre.querySelector('code.language-mermaid');
        if (!code) continue;

        // Capture (and increment) this block's source-order index BEFORE we
        // bail on empty/error/loading sources — the scanners in App and in
        // commentsForDiagram count every fenced Mermaid block, so any skip
        // here would desync indexes for downstream blocks.
        const blockIndexForSource = mermaidBlockIndex;
        mermaidBlockIndex++;

        const source = (code.textContent || '').trim();
        if (!source) continue;

        const result = mermaidSvgMap.get(source);
        if (result?.svg) {
          const wrapper = document.createElement('div');
          wrapper.className = 'mermaid-block';
          keepJumpRange(pre, wrapper);
          const svgDiv = document.createElement('div');
          svgDiv.className = 'mermaid-svg';
          // SVG is already sanitized via DOMPurify in mermaid-renderer.ts
          svgDiv.innerHTML = result.svg;
          wrapper.appendChild(svgDiv);
          const expandBtn = document.createElement('button');
          expandBtn.className = 'mermaid-block-expand';
          expandBtn.type = 'button';
          expandBtn.setAttribute('aria-label', 'Open in fullscreen');
          expandBtn.title = 'Open in fullscreen';
          expandBtn.dataset.mermaidSource = source;
          expandBtn.dataset.mermaidBlockIndex = String(blockIndexForSource);
          // Heroicons "arrows-pointing-out" — matches the rest of the app's icon style.
          expandBtn.innerHTML = `<svg fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M3.75 3.75v4.5m0-4.5h4.5m-4.5 0L9 9M3.75 20.25v-4.5m0 4.5h4.5m-4.5 0L9 15M20.25 3.75h-4.5m4.5 0v4.5m0-4.5L15 9m5.25 11.25h-4.5m4.5 0v-4.5m0 4.5L15 15"/></svg>`;
          wrapper.appendChild(expandBtn);
          // The source span travels with the block so the edit-mode toggle
          // can keep a diagram at the top of the viewport in place.
          for (const attr of ['data-src-start', 'data-src-end']) {
            const v = pre.getAttribute(attr);
            if (v !== null) wrapper.setAttribute(attr, v);
          }
          pre.replaceWith(wrapper);
        } else if (result?.error) {
          const errDiv = document.createElement('div');
          errDiv.className = 'mermaid-block mermaid-error';
          // The rendered block carries its source on its fullscreen button;
          // this one has none, so it carries it itself. viewportAnchorKey reads
          // it so a reader anchored on the diagram is found again.
          errDiv.dataset.mermaidSource = source;
          keepJumpRange(pre, errDiv);
          errDiv.textContent = `Mermaid error: ${result.error}`;
          pre.replaceWith(errDiv);
        } else {
          // No result yet (loading): leave the code block as-is until SVGs
          // are ready. Only count that against the unpainted-anchor report's
          // authority when this source is one the renderer will actually
          // resolve one day; a fence it never extracts renders as a plain
          // code block forever, and its text is already in the comment
          // painter's search space like any other paragraph.
          if (extractableMermaidSources.has(source)) {
            mermaidLoading = true;
            // Its text is the source for now and the diagram's labels later,
            // so the page's text is not final: a selection is not moved
            // across an edit against it (useCommentDrafts).
            pre.setAttribute(MERMAID_PENDING_ATTR, '');
          }
        }
      }

      // --- Comment highlights ---
      // Group comments that share the same anchor AND offset (exact same highlight):
      // where their words are, or where their marker is when the parser can't tell.
      // Convert it (clean markdown space) → plainOffset (rendered text space)
      // so wrapText can correctly match against DOM text node positions.
      //
      // Context is part of the key, not just the payload. insertComment
      // relocates markers out of containers that can't hold them (code fences,
      // frontmatter), which lands every marker from one container on the same
      // offset. Keying on offset and anchor alone then collapses two comments
      // on two different lines that happen to share a value: they merge into
      // one group, paint a single <mark> on the first occurrence, and the
      // second comment silently rides along on it. Their contexts differ, so
      // including them keeps the groups apart and lets findMatchRange resolve
      // each one to its own occurrence.
      // Open and resolved ids are collected apart because a group that has any
      // open member paints the full highlight, and that mark then answers for
      // its OPEN comments only. Everything downstream consumes the whole id
      // list: the click handler and context menu take the first, drag-resize
      // rewrites the anchor of every one, useCommentTicks emits one tick per
      // one. A settled id riding along in a mark that paints as live drags a
      // thread nobody can see into all three. Resolved anchors earn a mark of
      // their own only where nothing live is already covering the passage,
      // which is what the pass did before it grouped them at all.
      const highlightGroups = new Map<
        string,
        {
          openIds: string[];
          resolvedIds: string[];
          anchor: string;
          wordsAt?: number;
          plainOffset?: number;
          contextBefore?: string;
          contextAfter?: string;
        }
      >();
      for (const comment of comments) {
        // Resolved anchors used to be dropped here, which left no trace that a
        // passage had ever been discussed. They now paint a faint dotted
        // underline instead (see comment-highlight-resolved) and still get no
        // margin card, since marginComments filters them out in App. Either
        // mode: a resolved marker is finished with the workflow off too (#159).
        if (hasNoPlace(comment)) continue;
        const isResolved = getEffectiveStatus(comment) === 'resolved';
        const wordsAt = comment.recoveredAnchor ? undefined : comment.wordsAt;
        const cleanOffset = wordsAt ?? comment.cleanOffset;
        const plainOffset =
          cleanOffset != null ? strippedDoc.toPlainOffset(cleanOffset) : undefined;
        // Joined on an explicit NUL escape, never a raw NUL byte in the
        // source (that made the whole file read as binary to grep and other
        // tooling) and never a space, since a space separator lets
        // ["a b", "c"] and ["a", "b c"] produce the same key: the very
        // collision class this key exists to prevent.
        // A rewritten anchor highlights against its recovered text, so the
        // comment keeps a home in the document instead of dropping its mark.
        //
        // Its stored context is dropped along with the old anchor. Those
        // strings describe the neighborhood of text that no longer exists, and
        // pickLiteralOccurrence scores context overlap ABOVE proximity to the
        // hint offset — so a stale contextBefore that happens to match another
        // occurrence of the recovered text wins outright and paints the mark in
        // the wrong place. With no context it falls back to the marker
        // position, which is exactly where recovery took the text from.
        const anchorText = comment.recoveredAnchor ?? comment.anchor;
        const contextBefore = comment.recoveredAnchor ? undefined : comment.contextBefore;
        const contextAfter = comment.recoveredAnchor ? undefined : comment.contextAfter;
        const key = [cleanOffset ?? '', anchorText, contextBefore ?? '', contextAfter ?? ''].join(
          '\u0000',
        );
        const group = highlightGroups.get(key) || {
          openIds: [],
          resolvedIds: [],
          anchor: anchorText,
          wordsAt,
          plainOffset,
          contextBefore,
          contextAfter,
        };
        (isResolved ? group.resolvedIds : group.openIds).push(comment.id);
        highlightGroups.set(key, group);
      }

      const mermaidTheme = getMermaidHighlightTheme(getComputedStyle(document.documentElement));

      // Open comments whose group never painted a mark this pass: present in
      // the file (the group exists at all), absent from the render. A group
      // with any open member is keyed by its open ids only (see below), so a
      // resolved-only group's trace going unpainted is not reported here,
      // since it has no margin card to withhold in the first place.
      const unpaintedOpenIds = new Set(
        comments
          .filter((c) => hasNoPlace(c) && getEffectiveStatus(c) !== 'resolved')
          .map((c) => c.id),
      );
      // Words copied with their marker: the copy that has a place decides.
      for (const c of comments) if (!hasNoPlace(c)) unpaintedOpenIds.delete(c.id);
      // Shared by every group's wrapText below, so the pass walks the whole
      // document about once rather than once per comment.
      const textIndex = createWrapTextIndex(container);
      // The page's text is the same after a highlight, so once is enough.
      let blocks: PageBlock[] | undefined;

      for (const {
        anchor,
        openIds,
        resolvedIds,
        wordsAt,
        plainOffset,
        contextBefore,
        contextAfter,
      } of highlightGroups.values()) {
        // Nothing open on this passage means the trace is the whole story;
        // otherwise the live comments own the mark and the settled ones sit it
        // out, exactly as they did before they were painted at all.
        const allResolved = openIds.length === 0;
        const ids = allResolved ? resolvedIds : openIds;
        const isActive = ids.includes(activeCommentId || '');
        const allSent =
          sentCommentIds &&
          sentCommentIds.length > 0 &&
          ids.every((id) => sentCommentIds.includes(id));
        const painted = wrapText(
          container,
          anchor,
          (mark) => {
            mark.className = allResolved
              ? 'comment-highlight-resolved'
              : allSent
                ? 'comment-highlight-sent'
                : 'comment-highlight';
            mark.dataset.commentIds = ids.join(',');
            if (isActive) {
              // The open active style fills the background, which would undo
              // the whole point of a trace, so resolved gets its own.
              mark.classList.add(
                allResolved ? 'comment-highlight-resolved-active' : 'comment-highlight-active',
              );
            }
          },
          plainOffset,
          contextBefore,
          contextAfter,
          // SVG <text> cannot hold HTML <mark> children, so when the anchor
          // lands inside a sequence-diagram label we decorate the <text>
          // element and draw a precise highlight rect over just the matched
          // character range. Click + scroll handlers already key off
          // `.mermaid-comment-highlight` + `dataset.commentIds`.
          (textEl, matchStart, matchEnd) => {
            if (!textEl.closest('.mermaid-block')) return;
            // A trace inside a diagram would have to be drawn as a rect over
            // the label, which is not faint by any reading. Resolved anchors
            // stay unpainted in diagrams, exactly as before this change.
            if (allResolved) return;
            textEl.classList.add('mermaid-comment-highlight');
            if (isActive) {
              textEl.classList.add('mermaid-comment-highlight-active');
            }
            // Append (not replace) so two highlight groups on the same
            // <text> element both register their ids — the click handler
            // reads this list to decide which thread to activate.
            const existing = textEl.dataset.commentIds ? textEl.dataset.commentIds.split(',') : [];
            for (const id of ids) {
              if (!existing.includes(id)) existing.push(id);
            }
            textEl.dataset.commentIds = existing.join(',');
            // Distinct highlightKey per group so a second pass on the same
            // element doesn't wipe the first group's rects.
            applyMermaidSvgTextHighlight(
              textEl,
              mermaidTheme,
              isActive,
              matchStart,
              matchEnd,
              ids.join('-'),
            );
          },
          false,
          textIndex,
          false,
          wordsAt === undefined
            ? undefined
            : () => placeOnPage((blocks ??= pageBlocks(container)), strippedDoc, wordsAt),
        );
        if (!painted && !allResolved) {
          for (const id of ids) unpaintedOpenIds.add(id);
        }
      }

      // --- Draft highlights ---
      // After the comments. A draft wholly inside a comment's mark nests in
      // it; one that overlaps partway splits the comment's mark (wrapText
      // extracts the overlapping contents). Each one must land at its recorded
      // offset, where the visible text still reads as the draft's words, or it
      // is reported unpainted: a draft is never painted on another copy.
      // Not while a diagram is still loading: its source sits in the visible
      // text until the SVG replaces it, which shifts every offset after it,
      // so a short phrase could match another copy at the saved offset. The
      // pass reports nothing then (null below), and the SVG's arrival runs
      // it again.
      const unpaintedDraftIds = new Set<string>();
      if (drafts && drafts.length > 0 && !mermaidLoading) {
        const style = getComputedStyle(document.documentElement);
        const muted = style.getPropertyValue('--theme-text-muted').trim();
        const draftTheme = { ...mermaidTheme, underline: muted, activeUnderline: muted };
        for (const draft of drafts) {
          const sel = draft.selection;
          const painted = wrapText(
            container,
            sel.text,
            (mark) => {
              mark.className = 'comment-highlight-draft';
              mark.dataset.commentIds = draft.id;
            },
            sel.offset,
            sel.contextBefore,
            sel.contextAfter,
            // SVG <text> takes a sibling rect, as for comments, in the draft's
            // quieter ink. Its id goes in its own attribute, appended, so the
            // label's comment ids (and two drafts on one label) stay intact.
            (textEl, matchStart, matchEnd) => {
              if (!textEl.closest('.mermaid-block')) return;
              textEl.classList.add('mermaid-comment-draft');
              const existing = textEl.dataset.draftIds ? textEl.dataset.draftIds.split(',') : [];
              if (!existing.includes(draft.id)) existing.push(draft.id);
              textEl.dataset.draftIds = existing.join(',');
              applyMermaidSvgTextHighlight(
                textEl,
                draftTheme,
                false,
                matchStart,
                matchEnd,
                `draft-${draft.id}`,
              );
            },
            true,
            textIndex,
            true,
          );
          if (!painted) unpaintedDraftIds.add(draft.id);
        }
        // Same foreignObject quirks as the comment marks below: class-based
        // fills are ignored and text-decoration stops wrapping, so a draft
        // mark inside a diagram label gets inline styles and no underline.
        for (const el of container.querySelectorAll<HTMLElement>(
          '.mermaid-block mark.comment-highlight-draft',
        )) {
          el.style.backgroundColor = style.getPropertyValue('--theme-tint').trim();
          el.style.backgroundImage = 'none';
          el.style.color = mermaidTheme.color;
          el.style.textDecoration = 'none';
          el.style.borderBottom = `1px dashed ${muted}`;
          el.style.display = 'inline';
          el.style.whiteSpace = 'pre-wrap';
          el.style.overflowWrap = 'break-word';
          el.style.setProperty('-webkit-box-decoration-break', 'clone');
          el.style.boxDecorationBreak = 'clone';
        }
      }

      // IMPORTANT: Mermaid highlight quirks (do NOT refactor to class-based styles):
      // 1. Chrome ignores class-based background-color on inline elements inside
      //    SVG foreignObject — only inline style="..." works.
      // 2. CSS text-decoration on <mark> prevents text wrapping inside foreignObject.
      // 3. CSS background shorthand (e.g. linear-gradient) also prevents wrapping.
      // 4. Headless Chromium does NOT reproduce these issues — can't verify headlessly.
      // Solution: keep the <mark> but swap class styles for inline styles.
      for (const mark of container.querySelectorAll(
        '.mermaid-block mark.comment-highlight, .mermaid-block mark.comment-highlight-sent, .mermaid-block mark.comment-highlight-active, .mermaid-block mark.comment-highlight-resolved',
      )) {
        const el = mark as HTMLElement;
        // A resolved anchor inside a diagram paints nothing (quirk 2 rules out
        // the underline), which leaves a mark that is invisible and still a
        // click target: it would open a popover from blank-looking label text
        // and put a density tick where there is no trace to jump to. Diagrams
        // keep the pre-trace behaviour, so strip what makes it interactive
        // rather than only what makes it visible.
        if (el.classList.contains('comment-highlight-resolved')) {
          el.classList.remove('comment-highlight-resolved', 'comment-highlight-resolved-active');
          delete el.dataset.commentIds;
          continue;
        }
        const isActive = el.classList.contains('comment-highlight-active');
        el.classList.remove(
          'comment-highlight',
          'comment-highlight-sent',
          'comment-highlight-active',
        );
        el.classList.add('mermaid-comment-highlight');
        if (isActive) {
          el.classList.add('mermaid-comment-highlight-active');
        }
        applyMermaidHighlightStyles(el, mermaidTheme, isActive);
      }
      // --- Selection highlight ---
      // Painted as highlight ranges where the browser can (see
      // lib/selection-mark.ts for why not as a <mark>), else wrapped in marks
      // here. The ranges are built after the search marks below: wrapping a
      // match moves its text into a new node, and a live range with an end
      // inside that text would be pulled back to the match's start.
      // Mirror the comment-highlight treatment so the pending selection
      // stays visible on sequence-diagram labels while the composer is open.
      let selectionInPage = false;
      const onSelectionSvgText = (textEl: SVGElement, matchStart: number, matchEnd: number) => {
        if (!textEl.closest('.mermaid-block')) return;
        selectionInPage = true;
        textEl.setAttribute('data-composer-anchor', '');
        applyMermaidSvgTextHighlight(textEl, mermaidTheme, true, matchStart, matchEnd);
      };
      let paintSelectionRanges = false;
      if (selectionText) {
        // This first pass draws only the diagram labels, before the search's,
        // which then paint over them as they did over the marks, and decides
        // the selection's form: ranges, unless WebKit might leave one of them
        // unpainted, in which case the whole selection is marks, so everything
        // that reads it finds one form.
        const probe = canHighlightSelection()
          ? rangesForText(
              container,
              selectionText,
              selectionOffset ?? undefined,
              onSelectionSvgText,
              true,
              selectionContextBefore,
              selectionContextAfter,
            )
          : null;
        paintSelectionRanges = probe !== null && !probe.some(highlightMayNotPaint);
        if (!paintSelectionRanges) {
          wrapText(
            container,
            selectionText,
            (mark) => {
              selectionInPage = true;
              mark.className = SELECTION_MARK_CLASS;
              mark.dataset.composerAnchor = '';
            },
            selectionOffset ?? undefined,
            selectionContextBefore,
            selectionContextAfter,
            // The probe already drew any diagram labels.
            probe === null ? onSelectionSvgText : undefined,
            // The selection resolver measured this offset over the same text
            // nodes, so it is exact until a diagram is drawn.
            true,
          );
        }
      }

      paintSearch();

      if (selectionText && paintSelectionRanges) {
        const ranges = rangesForText(
          container,
          selectionText,
          selectionOffset ?? undefined,
          undefined,
          true,
          selectionContextBefore,
          selectionContextAfter,
        );
        if (ranges) paintSelectionOver(container, ranges);
      }
      builtRef.current = { from, selectionInPage };

      findActiveMark();

      // A diagram still loading makes this pass's unpainted report unreliable
      // for any comment anchored inside it, so report nothing rather than a
      // set missing the entries that diagram would have cleared once it
      // rendered. The caller keeps whatever it already had.
      for (const id of unpaintedDraftIds) unpaintedOpenIds.add(id);
      highlightsPaintedCb.current?.(mermaidLoading ? null : unpaintedOpenIds);

      // --- Wide-table scroll cues ---
      // Show an edge fade only when a table overflows, and only on the side(s)
      // with more content. This re-runs with the effect (innerHTML is rebuilt
      // each time), so listeners always target live nodes.
      // Match the captured offsets to the rebuilt tables by identity, then
      // restore each in the loop below. Runs inside useLayoutEffect (pre-paint),
      // so there is no scroll-jump flash.
      const restoredScroll = matchTableScroll(
        priorTableScroll,
        Array.from(
          container.querySelectorAll<HTMLElement>('.table-scroll__viewport'),
          tableScrollKey,
        ),
      );
      let tableIndex = 0;
      for (const host of container.querySelectorAll<HTMLElement>('.table-scroll')) {
        const viewport = host.querySelector<HTMLElement>('.table-scroll__viewport');
        if (!viewport) continue;
        const priorScroll = restoredScroll[tableIndex];
        if (priorScroll) viewport.scrollLeft = priorScroll;
        tableIndex += 1;
        // A scrollable region must be keyboard-reachable (axe:
        // scrollable-region-focusable) — Chromium/Firefox auto-focus
        // overflow containers, but Safari doesn't, so a wide table's hidden
        // content is otherwise unreachable without a mouse. Make the
        // viewport a labeled tab stop, but ONLY while it actually overflows,
        // so narrow tables don't become pointless tab stops. Re-runs on
        // scroll/resize keep this in sync as the window changes.
        const stop = watchTableOverflow(host, (overflowing) => {
          if (overflowing) {
            viewport.setAttribute('tabindex', '0');
            viewport.setAttribute('aria-label', 'Scrollable table');
          } else {
            viewport.removeAttribute('tabindex');
            viewport.removeAttribute('aria-label');
          }
        });
        if (stop) stopTablesRef.current.push(stop);
      }

      // Put back a live selection the rebuild tore down (a word a right-click
      // just selected, a drag not yet committed), but only when no committed
      // selection is painted (a highlight, or marks where that cannot paint):
      // a native range over it is what stacked shades in WebKit (see the
      // collapse above).
      if (
        priorSelection &&
        !container.querySelector(SELECTION_MARK_SELECTOR) &&
        pendingSelectionRanges(container).length === 0
      ) {
        restoreSelectionOffsets(container, priorSelection);
      }
      // --- Restore the reader's place in the document ---
      // Re-find the anchor captured above among the rebuilt blocks and scroll
      // it back to where it was, so an edit above the reader shifts the
      // document under them instead of shifting them under the document. Runs
      // last, after headings/mermaid/highlights/tables have all finished their
      // DOM work, so it measures final layout; still inside this
      // useLayoutEffect (pre-paint). At once: a glide would have the reader
      // watch the document slide back into place. No match (the anchored block
      // was deleted or rewritten) leaves the reader where they are.
      //
      // One case still cuts a jump short: a pass that lands while it is in
      // flight, such as diagrams finishing or an agent edit. That pass is not
      // the jump's own, so it corrects, and the instant correction aborts the
      // smooth scroll. Telling that apart would need to know a smooth scroll is
      // running, which the jump started in an earlier commit and no scroll
      // event has necessarily reported yet.
      if (scroller && priorAnchor) {
        const top = viewportAnchorScrollTop(scroller, container, priorAnchor);
        if (top !== undefined && top !== scroller.scrollTop) {
          scroller.scrollTo({ top, behavior: 'instant' });
        }
      }
    }, [
      html,
      documentKey,
      comments,
      activeCommentId,
      selectionText,
      selectionOffset,
      strippedDoc,
      selectionContextBefore,
      selectionContextAfter,
      sentCommentIds,
      searchQuery,
      searchActiveIndex,
      mermaidSvgMap,
      extractableMermaidSources,
      drafts,
    ]);

    // The selection painted when the mouse was last pressed here.
    const selectionKey = selectionText ? `${selectionOffset ?? ''}:${selectionText}` : null;
    const pressedWithRef = useRef<string | null>(null);

    const handleClick = (e: React.MouseEvent) => {
      // A drag that starts and ends on one highlight or link ends in a click on
      // it. The reader selected its words, and did not ask for it to open. (A
      // click from the keyboard has no press, and no detail.)
      if (e.detail > 0) {
        const container = containerRef.current;
        // The browser's own selection is still up: the drag was over the words
        // selected already, so nothing was painted anew, or over words the file
        // cannot place, which are not painted at all.
        const live = !!container && liveSelectionOffsets(container) !== null;
        if (live && selectionKey !== null) collapseNativeSelection(container);
        if (live || (selectionKey !== null && selectionKey !== pressedWithRef.current)) {
          e.preventDefault();
          return;
        }
      }
      if (
        handleLocalLinkClick(e, {
          onLocalLinkClick,
          onLocalLinkOpenInBackground,
          onSameDocumentLinkInBackground,
          onLocalOtherLink,
          onFragmentLinkClick,
        })
      ) {
        return;
      }

      const target = e.target as HTMLElement;
      const mark = markToAct(target);
      // The innermost of the two wins: a draft painted inside a comment's mark
      // opens the draft, a comment painted inside a draft opens the comment.
      const draftMark = target.closest<HTMLElement>(DRAFT_MARK_SELECTOR);
      const draftIds = draftMark ? draftIdsOf(draftMark) : [];
      if (draftMark && draftIds.length > 0 && (!mark || mark.contains(draftMark))) {
        onDraftClick?.(draftIds[0]);
        return;
      }
      if (mark?.dataset.commentIds) {
        const ids = mark.dataset.commentIds.split(',');
        onHighlightClick(ids[0]);
      }
    };

    const handleContextMenu = (e: React.MouseEvent) => {
      if (!onCtxMenu) return;
      // Shift plus the platform's secondary click asks for the browser's own
      // menu, which is what the chord already means in Chrome on Windows and
      // Linux. Gated on that click rather than on shiftKey alone, because
      // Shift+F10 is the standard KEYBOARD chord for the context menu and
      // arrives with shiftKey set and button 0: testing shiftKey by itself
      // would lock keyboard users out of this menu entirely.
      if (e.shiftKey && isSecondaryClick(e)) return;

      const codeBlock = containerRef.current ? codeBlockOf(e.target, containerRef.current) : null;
      const codeText = codeBlock ? codeBlockText(codeBlock) : undefined;
      // Asks for a menu, and over a code block falls back to one that copies
      // the block when the consumer refuses the menu asked for (a comment
      // that is gone, a selection it cannot resolve): Copy Code Block stays
      // one right-click away there.
      const askMenu = (info: Omit<ViewerContextMenuInfo, 'codeText'>): boolean =>
        onCtxMenu({ ...info, codeText }) ||
        (codeText !== undefined &&
          info.type !== 'code' &&
          onCtxMenu({ type: 'code', codeText, x: info.x, y: info.y }));

      // A selection the reader just made wins over a comment it overlaps
      // (#88): selecting is the more deliberate act, and the comment menu
      // offered no Copy or Comment, so neither was reachable on text that
      // already carried a comment. The comment's own actions stay one
      // right-click away, on its highlight with nothing selected.
      //
      // Committing a selection collapses the browser's own range, and the
      // viewer paints the selection itself. By the time a right-click arrives there is no native selection left for
      // the check below to find, which is why right-clicking one's own
      // selection fell through to the browser's menu. The painted selection
      // IS the selection, so recognize a press on it directly.
      const target = e.target as HTMLElement;
      if (isOnPendingSelection(e)) {
        if (askMenu({ type: 'selection', x: e.clientX, y: e.clientY })) {
          e.preventDefault();
        }
        return;
      }

      // A live native range the click is actually on wins the same way. Only
      // one the click lands inside: a selection elsewhere must not take a
      // comment's right-click away from it.
      const liveSel = window.getSelection();
      const liveRange = liveSel && liveSel.rangeCount > 0 ? liveSel.getRangeAt(0) : null;
      const liveOnTarget =
        liveRange !== null &&
        !liveRange.collapsed &&
        liveSel!.toString().trim().length > 0 &&
        containerRef.current?.contains(liveRange.commonAncestorContainer) === true &&
        liveRange.intersectsNode(target);
      if (liveOnTarget) {
        const liveText = liveSel!.toString().trim();
        const liveOffset = containerRef.current
          ? resolveSelection(containerRef.current)?.offset
          : undefined;
        if (
          askMenu({
            type: 'selection',
            liveText,
            liveOffset,
            x: e.clientX,
            y: e.clientY,
          })
        ) {
          e.preventDefault();
        }
        return;
      }

      // Check if right-click is on a comment highlight
      const mark = markToAct(target);
      if (mark?.dataset.commentIds) {
        const ids = mark.dataset.commentIds.split(',');
        // preventDefault only if a menu actually opened: the consumer refuses a
        // mark whose comment is gone, and eating the native menu for a menu
        // that never appears leaves the reader with no menu at all.
        if (askMenu({ type: 'highlight', commentIds: ids, x: e.clientX, y: e.clientY })) {
          e.preventDefault();
        }
        return;
      }

      // A selection the viewer has not painted (nothing committed yet) still
      // has a live native range, so keep testing for one.
      const sel = window.getSelection();
      const liveText = sel?.toString().trim() ?? '';
      if (sel && liveText.length > 0 && containerRef.current?.contains(sel.anchorNode)) {
        const liveOffset = resolveSelection(containerRef.current)?.offset;
        if (
          askMenu({
            type: 'selection',
            liveText,
            liveOffset,
            x: e.clientX,
            y: e.clientY,
          })
        ) {
          e.preventDefault();
        }
        return;
      }
      // Nothing selected: select the word under the pointer, as a native
      // right-click does on macOS, so a bare word gets this menu rather than
      // the browser's. The consumer resolves the live selection it finds.
      const word = containerRef.current
        ? selectWordAtPoint(e.clientX, e.clientY, containerRef.current)
        : null;
      if (word) {
        if (askMenu({ type: 'selection', liveText: word, x: e.clientX, y: e.clientY })) {
          e.preventDefault();
        }
        return;
      }
      // Blank space inside a code block (an indent, an empty line): the block
      // itself is still something to copy.
      if (codeText !== undefined) {
        if (onCtxMenu({ type: 'code', codeText, x: e.clientX, y: e.clientY })) {
          e.preventDefault();
        }
      }
    };

    return (
      <div
        ref={containerRef}
        className={PROSE_CLASS}
        onMouseDown={() => {
          pressedWithRef.current = selectionKey;
        }}
        onClick={handleClick}
        // A middle click sends no click, only auxclick (WebKit before Safari
        // 18.2 sends a click, which handleClick takes). On a local link (whose
        // href is `#`) the browser would open the app itself in a new window.
        onAuxClick={(e) => {
          if (e.button !== 1) return;
          handleLocalLinkClick(e, {
            onLocalLinkOpenInBackground,
            onSameDocumentLinkInBackground,
            onLocalOtherLink,
          });
        }}
        onContextMenu={handleContextMenu}
      />
    );
  }),
);

/** Find an occurrence of `text` in the container's text nodes and wrap it in <mark> elements.
 *  When `hintOffset` is provided (in rendered/plain-text space), uses it to disambiguate
 *  duplicate anchor text. When `contextBefore`/`contextAfter` are provided, uses them as
 *  primary disambiguation (more reliable than offset across coordinate spaces).
 *  `exactHint` marks a hint measured over these same text nodes, so a match
 *  starting exactly there is taken before any other disambiguation.
 *  Handles text that spans multiple DOM elements.
 *  Returns whether it actually painted something: true if it wrapped at least
 *  one <mark> or handed a match to `onSvgText`, false on every early "no
 *  match" return. Callers use this to tell a real miss (the text is not in
 *  the render at all) apart from paint timing, which nothing here guesses at.
 *
 *  `textIndex`, from createWrapTextIndex, lets a run of calls on one container
 *  (the comment highlight pass) share the walk of the whole document: see
 *  WrapTextIndex. Every call paints exactly what it would without it. */
export function wrapText(
  container: HTMLElement,
  text: string,
  configure: (mark: HTMLElement) => void,
  hintOffset?: number,
  contextBefore?: string,
  contextAfter?: string,
  onSvgText?: (textEl: SVGElement, matchStart: number, matchEnd: number) => void,
  exactHint = false,
  textIndex?: WrapTextIndex,
  /**
   * Paint only where `hintOffset` says, or not at all: no context scoring and
   * no fallback tiers. For callers whose offset is exact and who would rather
   * report a miss than mark another copy of the same words.
   */
  strictAtHint = false,
  /** Where the words are, when the caller can tell. */
  place?: () => PagePlace | null,
): boolean {
  const index = textIndex && textIndex.container === container ? textIndex : undefined;
  const indexed = index?.segments != null;

  // Collect ALL text nodes — include those inside marks to support overlapping highlights.
  // With an index, the whole text is already known, and only the blocks the
  // match spans are walked, once the match is found.
  let allNodeInfo: TextNodeInfo[] = [];
  let fullText: string;
  if (indexed) {
    if (index!.segments!.length === 0) return false;
    fullText = index!.fullText;
  } else {
    const allTextNodes = collectVisibleTextNodes(container);
    if (allTextNodes.length === 0) return false;

    // Build concatenated text with position tracking (all nodes, for offset-based matching)
    let allPos = 0;
    for (const tn of allTextNodes) {
      const len = tn.textContent?.length || 0;
      allNodeInfo.push({ node: tn, globalStart: allPos, length: len });
      allPos += len;
    }
    fullText = allTextNodes.map((n) => n.textContent || '').join('');
  }

  // Find the match. The fallback tiers (literal → stripped → Mermaid label →
  // flexibleSearch) are shared between the hint-offset and no-offset paths;
  // see findMatchRange for the consolidated implementation.
  //
  // An exact hint that lands on the text is taken as is. Without context,
  // findMatchRange takes the first match starting up to 20 characters before
  // the hint, and table cells run together in this text: a double-click on a
  // bold "source" opening a row painted the "knowledge source" ending the row
  // above. Comment hints come from the markdown, where table pipes push them
  // off the rendered text, so they keep the window.
  const matchRange = matchTextAt(
    fullText,
    text,
    hintOffset,
    contextBefore,
    contextAfter,
    exactHint,
    strictAtHint,
    place,
  );
  if (!matchRange) return false;
  const matchStart = matchRange.start;
  const matchEnd = matchRange.end;
  const touched = indexed ? segmentsInRange(index!.segments!, matchStart, matchEnd) : [];
  if (indexed) allNodeInfo = textNodesOfSegments(touched);

  const nonEmptyWraps = wrapsForMatch(allNodeInfo, matchStart, matchEnd);
  if (nonEmptyWraps === null) return false;

  const { visibleWraps, svgTextRanges } = splitSvgWraps(nonEmptyWraps);
  if (onSvgText) {
    for (const [el, range] of svgTextRanges) onSvgText(el, range.start, range.end);
  }
  // A match entirely inside SVG <text> content has nothing left to wrap in an
  // HTML <mark>, but it was still found and handed off, so it counts as painted.
  if (visibleWraps.length === 0) {
    // The SVG styling may have touched the blocks; nothing is tidied here.
    if (indexed) settleIndexAfterWrap(index!, touched, false);
    return svgTextRanges.size > 0;
  }

  const groups = groupWrapsByBlock(visibleWraps);

  // Process each group in reverse to avoid invalidating earlier positions
  for (let g = groups.length - 1; g >= 0; g--) {
    wrapInBlock(groups[g], configure);
  }

  if (indexed) {
    settleIndexAfterWrap(index!, touched);
  } else {
    pruneEmptyInlineFormatting(container);
    if (index) buildWrapTextIndex(index);
  }
  return true;
}

/**
 * Where `text` sits in the container's visible text, by the same rules
 * wrapText documents: a strict hint paints only there, an exact hint that
 * lands on the text is taken as is, and anything else goes through
 * findMatchRange's fallback tiers.
 */
function matchTextAt(
  fullText: string,
  text: string,
  hintOffset: number | undefined,
  contextBefore: string | undefined,
  contextAfter: string | undefined,
  exactHint: boolean,
  strictAtHint: boolean,
  place?: () => PagePlace | null,
): { start: number; end: number } | null {
  if (strictAtHint) {
    return hintOffset !== undefined && fullText.startsWith(text, hintOffset)
      ? { start: hintOffset, end: hintOffset + text.length }
      : strictFlexibleAt(fullText, text, hintOffset);
  }
  return exactHint && hintOffset !== undefined && fullText.startsWith(text, hintOffset)
    ? { start: hintOffset, end: hintOffset + text.length }
    : findMatchRange(fullText, text, hintOffset, contextBefore, contextAfter, place);
}

/** The words in the block of the page that `place` says they are in. */
function matchInPlace(
  fullText: string,
  text: string,
  place: PagePlace,
  contextBefore: string | undefined,
  contextAfter: string | undefined,
): { start: number; end: number } | null {
  const { page, diagram } = place.block;
  const copies = copiesIn(fullText, text, page);
  if (copies.length === 0) return null;
  if (!diagram) return copyAtPlace(fullText, copies, place);
  // A diagram draws its labels in an order of its own: only what was around the
  // words on the page tells which it is.
  const starts = copies.map((c) => c.start);
  const start = pickLiteralOccurrence(
    starts,
    fullText,
    text,
    page.start,
    contextBefore,
    contextAfter,
  );
  return copies[starts.indexOf(start)] ?? copies[0];
}

/**
 * The text nodes a match spans, each with its local offsets, leaving out the
 * whitespace-only slices. Null when the match spans no text node at all.
 */
function wrapsForMatch(
  allNodeInfo: readonly TextNodeInfo[],
  matchStart: number,
  matchEnd: number,
): TextWrap[] | null {
  const wraps: TextWrap[] = [];
  for (const info of allNodeInfo) {
    const nodeEnd = info.globalStart + info.length;
    if (nodeEnd <= matchStart || info.globalStart >= matchEnd) continue;
    const localStart = Math.max(0, matchStart - info.globalStart);
    const localEnd = Math.min(info.length, matchEnd - info.globalStart);
    if (localStart < localEnd) {
      wraps.push({ node: info.node, start: localStart, end: localEnd });
    }
  }
  if (wraps.length === 0) return null;
  return wraps.filter(({ node: tn, start, end }) => {
    const slice = tn.textContent?.slice(start, end) || '';
    return slice.trim().length > 0;
  });
}

/**
 * SVG <text>/<tspan> cannot render HTML children; wrapping a text portion
 * in an HTML <mark> there produces a zero-size mark and the wrapped text
 * disappears, and a highlight range there paints nothing either. Those wraps
 * go to a callback that styles the parent <text> element directly, unioned
 * per element (tspan-split text becomes one span of offsets within the
 * <text>'s own textContent). The rest stay HTML. (foreignObject contents are
 * HTML and count as such.)
 */
function splitSvgWraps(wraps: readonly TextWrap[]): {
  visibleWraps: TextWrap[];
  svgTextRanges: Map<SVGElement, { start: number; end: number }>;
} {
  const visibleWraps: TextWrap[] = [];
  const svgTextRanges = new Map<SVGElement, { start: number; end: number }>();
  for (const w of wraps) {
    const svgTextParent = findSvgTextAncestor(w.node);
    if (svgTextParent) {
      const offset = textNodeOffsetWithin(svgTextParent, w.node);
      if (offset < 0) continue;
      const matchStart = offset + w.start;
      const matchEnd = offset + w.end;
      const existing = svgTextRanges.get(svgTextParent);
      if (existing) {
        existing.start = Math.min(existing.start, matchStart);
        existing.end = Math.max(existing.end, matchEnd);
      } else {
        svgTextRanges.set(svgTextParent, { start: matchStart, end: matchEnd });
      }
    } else {
      visibleWraps.push(w);
    }
  }
  return { visibleWraps, svgTextRanges };
}

/**
 * Wraps grouped by block parent, so the wraps within one block (text nodes
 * split by <strong>) are painted as one piece without a seam, and wraps in
 * different blocks (different <li>s) separately.
 */
function groupWrapsByBlock(wraps: readonly TextWrap[]): TextWrap[][] {
  const groups: TextWrap[][] = [];
  let currentGroup: TextWrap[] = [];
  let currentBlock: Element | null = null;
  for (const w of wraps) {
    const block = getBlockParent(w.node);
    if (block !== currentBlock && currentGroup.length > 0) {
      groups.push(currentGroup);
      currentGroup = [];
    }
    currentBlock = block;
    currentGroup.push(w);
  }
  if (currentGroup.length > 0) groups.push(currentGroup);
  return groups;
}

/**
 * The ranges wrapText would wrap in marks, without touching the DOM: one
 * Range per block the match spans. For painting with the CSS Custom Highlight
 * API, where a <mark> would split the text node and nudge the rest of its line.
 * Matching, SVG <text> handling and grouping are wrapText's, so both paint the
 * same text; `onSvgText` is called the same way. Returns null for a miss, and
 * an empty list for a match that lies entirely in SVG <text>.
 */
/** Marks a Mermaid fence whose diagram has not been drawn yet. */
export const MERMAID_PENDING_ATTR = 'data-mermaid-pending';

export function rangesForText(
  container: HTMLElement,
  text: string,
  hintOffset?: number,
  onSvgText?: (textEl: SVGElement, matchStart: number, matchEnd: number) => void,
  exactHint = false,
  contextBefore?: string,
  contextAfter?: string,
): Range[] | null {
  const textNodes = collectVisibleTextNodes(container);
  if (textNodes.length === 0) return null;
  const allNodeInfo: TextNodeInfo[] = [];
  let pos = 0;
  for (const tn of textNodes) {
    const len = tn.textContent?.length || 0;
    allNodeInfo.push({ node: tn, globalStart: pos, length: len });
    pos += len;
  }
  const fullText = textNodes.map((n) => n.textContent || '').join('');
  const match = matchTextAt(
    fullText,
    text,
    hintOffset,
    contextBefore,
    contextAfter,
    exactHint,
    false,
  );
  if (!match) return null;
  const wraps = wrapsForMatch(allNodeInfo, match.start, match.end);
  if (wraps === null) return null;
  const { visibleWraps, svgTextRanges } = splitSvgWraps(wraps);
  if (onSvgText) {
    for (const [el, range] of svgTextRanges) onSvgText(el, range.start, range.end);
  }
  return groupWrapsByBlock(visibleWraps).map((group) => {
    const first = group[0];
    const last = group[group.length - 1];
    const range = container.ownerDocument.createRange();
    range.setStart(first.node, first.start);
    range.setEnd(last.node, last.end);
    return range;
  });
}

/**
 * The ranges `find` comes to, when a selection can be painted over the page as
 * it stands. Null when it has to go into the page (see the build in
 * MarkdownViewer): it is on a diagram's label, which `find` tells of.
 */
function rangesOverPage(find: (onLabel: () => void) => Range[]): Range[] | null {
  if (!canHighlightSelection()) return null;
  let inLabel = false;
  const ranges = find(() => {
    inLabel = true;
  });
  return inLabel || ranges.some(highlightMayNotPaint) ? null : ranges;
}

/** Paints `ranges` as the container's selection, in place of what it had. */
function paintSelectionOver(container: HTMLElement, ranges: Range[]): void {
  for (const chip of container.querySelectorAll(`code[${SELECTED_CHIP_ATTR}]`)) {
    chip.removeAttribute(SELECTED_CHIP_ATTR);
  }
  if (ranges.length === 0) {
    clearPendingSelection(container);
    return;
  }
  setPendingSelection(container, ranges);
  markCoveredChips(container, ranges);
}

/**
 * Takes the open highlight from one comment to another. False, with nothing
 * changed, when one of them is on a diagram: that highlight is drawn into the
 * diagram, for the build to do.
 */
function moveActiveHighlight(
  container: HTMLElement,
  from: string | null,
  to: string | null,
): boolean {
  if (from === to) return true;
  const changed: [HTMLElement, boolean][] = [];
  for (const mark of container.querySelectorAll<HTMLElement>(COMMENT_MARK_SELECTOR)) {
    const ids = mark.dataset.commentIds?.split(',') ?? [];
    const isActive = ids.includes(to ?? '');
    const wasActive = ids.includes(from ?? '');
    if (!isActive && !wasActive) continue;
    // Also with both on it: a label's comments each have words of their own.
    if (mark.closest('.mermaid-block')) return false;
    if (isActive !== wasActive) changed.push([mark, isActive]);
  }
  for (const [mark, isActive] of changed) {
    // At once, as in a page just built: a mark's own transition is for hover.
    mark.style.transition = 'none';
    mark.classList.toggle(
      mark.classList.contains('comment-highlight-resolved')
        ? 'comment-highlight-resolved-active'
        : 'comment-highlight-active',
      isActive,
    );
    void getComputedStyle(mark).backgroundColor;
    mark.removeAttribute('style');
  }
  return true;
}

/** Collapses the browser's own selection when it is inside the container. */
function collapseNativeSelection(container: HTMLElement): void {
  const native = window.getSelection();
  if (
    native &&
    native.rangeCount > 0 &&
    ((native.anchorNode && container.contains(native.anchorNode)) ||
      (native.focusNode && container.contains(native.focusNode)))
  ) {
    native.collapse(container, 0);
  }
}

/**
 * Flag each inline code chip a painted selection covers whole. A highlight
 * paints only behind the chip's glyphs, inside the chip's own inset fill, so
 * the stylesheet lays the selection's fill over the flagged chip instead, as it
 * does for a chip wrapped in a mark. An attribute changes no layout.
 */
function markCoveredChips(container: HTMLElement, ranges: readonly Range[]): void {
  for (const chip of container.querySelectorAll('code')) {
    if (chip.parentElement?.tagName === 'PRE') continue;
    const walker = document.createTreeWalker(chip, NodeFilter.SHOW_TEXT);
    const first = walker.nextNode() as Text | null;
    if (!first) continue;
    let last = first;
    for (let n = walker.nextNode(); n; n = walker.nextNode()) last = n as Text;
    const covered = ranges.some(
      (r) => r.comparePoint(first, 0) === 0 && r.comparePoint(last, last.data.length) === 0,
    );
    if (covered) chip.setAttribute(SELECTED_CHIP_ATTR, '');
  }
}

type TextNodeInfo = { node: Text; globalStart: number; length: number };

interface WrapTextSegment {
  /** A direct child of the container. */
  node: ChildNode;
  /** Its visible text's span in the container's visible text. */
  start: number;
  end: number;
}

/**
 * The comment highlight pass calls wrapText once per comment group, and each
 * call used to walk every text node in the document to find its anchor: on a
 * long document with many comments that walk was most of the time it took to
 * show the document. Wrapping never changes the visible text, only how it is
 * split into nodes, so the pass keeps the text and the span of each top-level
 * block. A call then matches against the kept text and walks only the blocks
 * its match spans, and tidies only those.
 *
 * The index is built after the first wrap, which tidies the whole container
 * (empty inline elements go); after that, only the blocks a wrap touched can
 * change. When a wrap changes the container's own children (a mark at the top
 * level) or a block's text length (tidying dropped whitespace), the index is
 * dropped and the next call walks everything again and rebuilds it.
 */
export interface WrapTextIndex {
  container: HTMLElement;
  fullText: string;
  /** Null until built, and again whenever a wrap invalidates it. */
  segments: WrapTextSegment[] | null;
  childCount: number;
}

export function createWrapTextIndex(container: HTMLElement): WrapTextIndex {
  return { container, fullText: '', segments: null, childCount: 0 };
}

function visibleTextOf(node: ChildNode): string {
  if (node.nodeType === Node.TEXT_NODE) return (node as Text).data;
  if (node.nodeType !== Node.ELEMENT_NODE) return '';
  let text = '';
  for (const tn of collectVisibleTextNodes(node)) text += tn.data;
  return text;
}

function buildWrapTextIndex(index: WrapTextIndex) {
  const segments: WrapTextSegment[] = [];
  let fullText = '';
  for (const node of index.container.childNodes) {
    const text = visibleTextOf(node);
    segments.push({ node, start: fullText.length, end: fullText.length + text.length });
    fullText += text;
  }
  index.fullText = fullText;
  index.segments = segments;
  index.childCount = index.container.childNodes.length;
}

/** The segments whose text overlaps [start, end), in order. */
function segmentsInRange(
  segments: WrapTextSegment[],
  start: number,
  end: number,
): WrapTextSegment[] {
  // First segment ending after `start`.
  let lo = 0;
  let hi = segments.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (segments[mid].end <= start) lo = mid + 1;
    else hi = mid;
  }
  const out: WrapTextSegment[] = [];
  for (let i = lo; i < segments.length && segments[i].start < end; i++) {
    if (segments[i].end > segments[i].start) out.push(segments[i]);
  }
  return out;
}

function textNodesOfSegments(segments: WrapTextSegment[]): TextNodeInfo[] {
  const out: TextNodeInfo[] = [];
  for (const seg of segments) {
    let pos = seg.start;
    const nodes =
      seg.node.nodeType === Node.TEXT_NODE ? [seg.node as Text] : collectVisibleTextNodes(seg.node);
    for (const node of nodes) {
      out.push({ node, globalStart: pos, length: node.data.length });
      pos += node.data.length;
    }
  }
  return out;
}

/**
 * After an indexed wrap: tidy the blocks it touched, as the full walk tidies
 * the whole container, and keep the index only if nothing it records moved.
 */
function settleIndexAfterWrap(index: WrapTextIndex, touched: WrapTextSegment[], tidy = true) {
  const { container } = index;
  let valid = container.childNodes.length === index.childCount;
  for (const seg of touched) {
    if (seg.node.parentNode !== container) {
      valid = false;
      continue;
    }
    // A wrap across top-level text can leave the container's child count as
    // it was (a mark goes in as an empty node between the runs moves into
    // it), so a text segment's own length is checked as well.
    if (seg.node.nodeType === Node.TEXT_NODE) {
      if ((seg.node as Text).data.length !== seg.end - seg.start) valid = false;
      continue;
    }
    if (seg.node.nodeType !== Node.ELEMENT_NODE) continue;
    const el = seg.node as HTMLElement;
    if (tidy) pruneEmptyInlineFormatting(el);
    if (tidy && isPrunableInline(el)) {
      el.remove();
      valid = false;
      continue;
    }
    if (visibleTextOf(el).length !== seg.end - seg.start) valid = false;
  }
  if (!valid) index.segments = null;
}

function getBlockParent(node: Node): Element | null {
  let el = node.parentElement;
  while (el) {
    if (BLOCK_TAGS.has(el.tagName)) return el;
    el = el.parentElement;
  }
  return null;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

/** Stable-ish identity for a wrapped table, used to match its horizontal
 *  scroll across an innerHTML rebuild by CONTENT rather than DOM position (see
 *  matchTableScroll). The length prefix cheaply separates two tables that
 *  share a 200-char prefix. */
function tableScrollKey(viewport: HTMLElement): string {
  const text = viewport.querySelector('table')?.textContent ?? '';
  return `${text.length}:${text.slice(0, 200)}`;
}

/**
 * Match the table horizontal-scroll offsets captured before an innerHTML
 * rebuild to the tables present after it, by identity key rather than DOM
 * position. `prior` is the pre-rebuild capture and `currentKeys` are the
 * post-rebuild tables' identity keys, both in document order. Returns, per
 * current table, the offset to restore (or undefined to leave it at 0).
 *
 * Keying by identity (not index) is what keeps a live content edit or agent
 * rewrite that inserts/removes/reorders tables from applying a stale offset to
 * the wrong table: an unchanged table keeps its place, a changed or new one
 * starts at 0. Two identical tables consume offsets in order so each still
 * restores. Pure and exported for unit tests.
 */
export function matchTableScroll(
  prior: Array<{ key: string; scrollLeft: number }>,
  currentKeys: string[],
): Array<number | undefined> {
  const buckets = new Map<string, number[]>();
  for (const { key, scrollLeft } of prior) {
    const bucket = buckets.get(key);
    if (bucket) bucket.push(scrollLeft);
    else buckets.set(key, [scrollLeft]);
  }
  return currentKeys.map((key) => buckets.get(key)?.shift());
}

/** Walk up from a text node; return the outermost SVG <text> ancestor, or null
 *  if not inside SVG text content (or if a <foreignObject> switches the context
 *  back to HTML before reaching an SVG text element). Used to redirect wraps
 *  away from SVG <text>/<tspan>/<textPath>, which cannot render HTML children. */
export function findSvgTextAncestor(node: Node): SVGElement | null {
  let el: Element | null = node.parentElement;
  let svgText: SVGElement | null = null;
  while (el) {
    if (el.namespaceURI === SVG_NS) {
      const tag = el.tagName.toLowerCase();
      if (tag === 'foreignobject') return svgText;
      if (tag === 'text') svgText = el as unknown as SVGElement;
      else if (tag === 'tspan' || tag === 'textpath') {
        if (!svgText) svgText = el as unknown as SVGElement;
      }
    }
    el = el.parentElement;
  }
  return svgText;
}

export function isInsideSvgTextContent(node: Node): boolean {
  return findSvgTextAncestor(node) !== null;
}

/** Depth-first char offset of a text node within an ancestor element's full
 *  textContent. Returns -1 if `target` is not a descendant of `ancestor`. */
function textNodeOffsetWithin(ancestor: Element, target: Text): number {
  const walker = document.createTreeWalker(ancestor, NodeFilter.SHOW_TEXT);
  let offset = 0;
  let node: Node | null;
  while ((node = walker.nextNode())) {
    if (node === target) return offset;
    offset += node.textContent?.length || 0;
  }
  return -1;
}

/** Collect every starting index of `needle` in `haystack`. */
function findAllOccurrences(haystack: string, needle: string): number[] {
  if (needle.length === 0) return [];
  const out: number[] = [];
  let sf = 0;
  while (sf < haystack.length) {
    const idx = haystack.indexOf(needle, sf);
    if (idx === -1) break;
    out.push(idx);
    sf = idx + 1;
  }
  return out;
}

/**
 * Choose the best occurrence for the *literal* anchor path. Behavior:
 * - 1 occurrence: take it.
 * - hintOffset absent: take the first.
 * - context provided: score by context match, tiebreak by distance to hint.
 * - no context: search within a window around hint, else closest.
 *
 * The window-then-closest behavior captures drag-expanded anchors where the
 * selection grew leftward of the marker.
 */
function pickLiteralOccurrence(
  occs: number[],
  fullText: string,
  needle: string,
  hintOffset?: number,
  contextBefore?: string,
  contextAfter?: string,
): number {
  if (occs.length === 1) return occs[0];
  if (hintOffset == null) return occs[0];
  if (contextBefore || contextAfter) {
    let bestScore = -1;
    let bestDist = Infinity;
    let best = occs[0];
    for (const occ of occs) {
      let score = 0;
      if (contextBefore) {
        const before = fullText.slice(Math.max(0, occ - contextBefore.length), occ);
        for (let j = 1; j <= Math.min(before.length, contextBefore.length); j++) {
          if (before[before.length - j] === contextBefore[contextBefore.length - j]) score++;
          else break;
        }
      }
      if (contextAfter) {
        const after = fullText.slice(
          occ + needle.length,
          occ + needle.length + contextAfter.length,
        );
        for (let j = 0; j < Math.min(after.length, contextAfter.length); j++) {
          if (after[j] === contextAfter[j]) score++;
          else break;
        }
      }
      const dist = Math.abs(occ - hintOffset);
      if (score > bestScore || (score === bestScore && dist < bestDist)) {
        bestScore = score;
        best = occ;
        bestDist = dist;
      }
    }
    return best;
  }
  // No context — window-then-closest. Re-scan within the window so we keep
  // the original "first match in window" preference; if nothing falls in the
  // window, fall back to the closest occurrence overall.
  const searchWindow = Math.max(20, needle.length);
  const windowed = fullText.indexOf(needle, Math.max(0, hintOffset - searchWindow));
  if (windowed !== -1 && windowed <= hintOffset + 20) return windowed;
  return occs.reduce((b, idx) => (Math.abs(idx - hintOffset) < Math.abs(b - hintOffset) ? idx : b));
}

/**
 * Pick the closest occurrence to the hint, with no context scoring and no
 * window logic. Used for stripped-formatting and Mermaid-label fallbacks.
 */
function pickClosestOccurrence(occs: number[], hintOffset?: number): number {
  if (occs.length === 1) return occs[0];
  if (hintOffset == null) return occs[0];
  return occs.reduce((b, idx) => (Math.abs(idx - hintOffset) < Math.abs(b - hintOffset) ? idx : b));
}

// Mermaid node syntax: an identifier (capital-first is the Mermaid convention)
// followed by a bracketed label that contains at least one alphabetic char.
// The alphabetic-char requirement excludes incidental matches like `arr[0]` or
// `map[key]` from prose where the bracketed text is purely numeric or operator.
// Mermaid labels in practice are human-readable strings ("Clicks Discover", etc.).
//
// The label is captured with character classes (NOT `.*?`) so the regex
// matches in linear time. The original `.*?[A-Za-z].*?` between alternating
// bracket classes is the textbook ReDoS shape — pathological inputs like
// `A[xxxxxxxx...]` failing the final bracket would force catastrophic
// backtracking on every iteration.
const MERMAID_NODE_PATTERN =
  /^[A-Za-z][A-Za-z0-9_]*\s*[[{(>]+([^\]})]*[A-Za-z][^\]})]*)[\]})]+\s*$/s;

// Hard bound on input length before invoking MERMAID_NODE_PATTERN. Real
// Mermaid node anchors are short ("E[Clicks Discover Pages]"); anything
// > 1KB is almost certainly prose, code, or an adversarial agent payload.
// The regex has worst-case backtracking proportional to N² on inputs that
// match the prefix but never anchor the closing bracket — even though
// character classes are linear in the common case, the failure path
// degenerates. Skip entirely above the cap.
const MERMAID_NODE_MAX_LEN = 1024;

/**
 * Find a matching range for `text` in `fullText`. Tiers:
 *   1. Literal exact match (hint/context aware).
 *   2. Flexible whitespace match on the original text (hint aware). A
 *      cross-block anchor carries newlines the concatenated text nodes do not,
 *      so this is really tier 1 with the whitespace loosened.
 *   3. Stripped-formatting fallback (e.g. **bold** → bold).
 *   4. Quoted blocks (a table's source, a rule, an image) as the renderer
 *      draws them, for a selection made across one in edit mode.
 *   5. Mermaid node syntax fallback (e.g. "E[label]" → "label"), with its
 *      own stripped-formatting and flexible-search inner fallbacks.
 *
 * Returns null when no tier finds a match.
 *
 * The whole-text tiers run before the stripped one because the stripper reads
 * markdown source syntax, and an anchor captured from rendered text can carry
 * something that only looks like syntax: `1. ` opening a heading such as
 * "## 1. Current Strategy" parses as an ordered-list marker. Matching the
 * stripped variant first would quietly anchor to "Current Strategy" and drop
 * the number from the highlight, or fail outright and report a lost anchor.
 *
 * Tier 3 also falls through to the later tiers on failure, where it used to stop. An
 * anchor can be both markdown-formatted and Mermaid node syntax
 * ("E[**bold** label]"), and stopping at tier 3 meant such an anchor never
 * reached the label extraction that was written for it. Falling through only
 * ever adds candidates, and each later tier is itself anchored to the same
 * text, so it cannot turn a correct match into a wrong one.
 */
function findMatchRange(
  fullText: string,
  text: string,
  hintOffset?: number,
  contextBefore?: string,
  contextAfter?: string,
  place?: () => PagePlace | null,
): { start: number; end: number } | null {
  // The parser knows which words are a comment's, whatever became of the text
  // around them, which is what tells copies apart otherwise.
  const known = place?.();
  const there = known && matchInPlace(fullText, text, known, contextBefore, contextAfter);
  if (there) return there;

  // Tier 1: literal
  const literalOccs = findAllOccurrences(fullText, text);
  if (literalOccs.length > 0) {
    const start = pickLiteralOccurrence(
      literalOccs,
      fullText,
      text,
      hintOffset,
      contextBefore,
      contextAfter,
    );
    return { start, end: start + text.length };
  }

  // Tier 2: flexible whitespace on the original text
  const flexible = findFlexibleMatch(fullText, text, hintOffset);
  if (flexible) return flexible;

  // Tier 3: stripped formatting
  for (const strippedText of stripAnchorFormatting(text)) {
    if (strippedText === text || strippedText.length === 0) continue;
    const occs = findAllOccurrences(fullText, strippedText);
    if (occs.length > 0) {
      const start = pickClosestOccurrence(occs, hintOffset);
      return { start, end: start + strippedText.length };
    }
    const flexible = findFlexibleMatch(fullText, strippedText, hintOffset);
    if (flexible) return flexible;
  }

  // Tier 4: quoted blocks, as the page draws them
  for (const rendered of renderedAnchorTexts(text)) {
    // Rendered apart from the document, a reference link has no definition
    // and keeps its brackets, which the stripped reading drops.
    for (const drawnText of new Set([rendered, ...stripAnchorFormatting(rendered)])) {
      const drawn = findFlexibleMatch(fullText, drawnText, hintOffset);
      if (drawn) return drawn;
    }
  }

  // Tier 5: Mermaid node syntax
  const mermaidMatch =
    text.length <= MERMAID_NODE_MAX_LEN ? text.match(MERMAID_NODE_PATTERN) : null;
  if (mermaidMatch) {
    const mermaidLabel = mermaidMatch[1];
    if (mermaidLabel && mermaidLabel !== text) {
      const labelOccs = findAllOccurrences(fullText, mermaidLabel);
      if (labelOccs.length > 0) {
        const start = pickClosestOccurrence(labelOccs, hintOffset);
        return { start, end: start + mermaidLabel.length };
      }
      const strippedLabels = stripAnchorFormatting(mermaidLabel).filter(
        (label) => label && label !== mermaidLabel,
      );
      for (const label of strippedLabels) {
        const idx = fullText.indexOf(label);
        if (idx !== -1) return { start: idx, end: idx + label.length };
      }
      for (const label of strippedLabels) {
        const flexible = flexibleSearch(fullText, label);
        if (flexible) return flexible;
      }
      if (strippedLabels.length > 0) return null;
      return flexibleSearch(fullText, mermaidLabel) ?? null;
    }
  }

  return null;
}

/**
 * Backstop on the flexible-match walk below. A pathological anchor whose first
 * word is very common would otherwise rescan the document once per occurrence,
 * for every comment, on every repaint.
 */
const MAX_FLEXIBLE_PROBES = 64;

/**
 * The flexible-whitespace match of `needle` closest to `hintOffset`.
 *
 * Without a hint this is the first match and costs a single scan. With one,
 * the walk stops as soon as a match starts at or past the hint, since matches
 * are enumerated left to right and everything after that point is farther
 * away than the candidate already in hand.
 */
function findFlexibleMatch(
  haystack: string,
  needle: string,
  hintOffset?: number,
): { start: number; end: number } | null {
  let best: { start: number; end: number } | null = null;
  let from = 0;
  for (let probe = 0; probe < MAX_FLEXIBLE_PROBES; probe++) {
    const match = flexibleSearch(haystack, needle, from);
    if (!match) break;
    if (hintOffset === undefined) return match;
    if (best === null || Math.abs(match.start - hintOffset) < Math.abs(best.start - hintOffset)) {
      best = match;
    }
    if (match.start >= hintOffset) break;
    from = match.start + 1;
  }
  return best;
}

/**
 * A whitespace-flexible match that starts exactly at `hintOffset`, or null.
 * A selection across blocks is stored as the browser's toString(), which puts
 * a blank line between blocks where the visible text has one newline (or
 * none), so a literal comparison at the offset can never hold for it. Pinning
 * the start keeps another copy of the words from winning.
 */
function strictFlexibleAt(
  haystack: string,
  needle: string,
  hintOffset: number | undefined,
): { start: number; end: number } | null {
  if (hintOffset === undefined) return null;
  const match = flexibleSearch(haystack, needle, hintOffset);
  return match && match.start === hintOffset ? match : null;
}

/**
 * Search for `needle` in `haystack` with flexible whitespace matching.
 * Whitespace runs in the needle can match zero or more whitespace chars in the haystack,
 * handling cross-element selections where sel.toString() adds newlines that aren't in text nodes.
 */
function flexibleSearch(
  haystack: string,
  needle: string,
  startFrom: number = 0,
): { start: number; end: number } | null {
  const parts = needle.split(/\s+/).filter(Boolean);
  if (parts.length === 0) return null;
  if (parts.length === 1) {
    const idx = haystack.indexOf(parts[0], startFrom);
    return idx === -1 ? null : { start: idx, end: idx + parts[0].length };
  }

  let searchFrom = startFrom;
  while (searchFrom < haystack.length) {
    const firstIdx = haystack.indexOf(parts[0], searchFrom);
    if (firstIdx === -1) return null;

    let pos = firstIdx + parts[0].length;
    let matched = true;
    for (let i = 1; i < parts.length; i++) {
      // Skip optional whitespace between segments
      while (pos < haystack.length && /\s/.test(haystack[pos])) pos++;
      if (haystack.startsWith(parts[i], pos)) {
        pos += parts[i].length;
      } else {
        matched = false;
        break;
      }
    }
    if (matched) return { start: firstIdx, end: pos };
    searchFrom = firstIdx + 1;
  }
  return null;
}

const EMPTY_INLINE_TAGS = new Set(['CODE', 'EM', 'STRONG', 'DEL', 'S', 'SUB', 'SUP', 'SPAN', 'A']);

/** An inline formatting element left with nothing to show, which a wrap can leave behind. */
function isPrunableInline(el: Element): boolean {
  if (!EMPTY_INLINE_TAGS.has(el.tagName)) return false;
  if (el.querySelector('img, svg, input, br, hr, iframe, video, audio, canvas')) return false;
  return (el.textContent || '').trim().length === 0;
}

function pruneEmptyInlineFormatting(container: HTMLElement) {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_ELEMENT);
  const toRemove: HTMLElement[] = [];
  let node: Node | null;

  while ((node = walker.nextNode())) {
    const el = node as HTMLElement;
    if (isPrunableInline(el)) toRemove.push(el);
  }

  for (const el of toRemove.reverse()) {
    el.remove();
  }
}
