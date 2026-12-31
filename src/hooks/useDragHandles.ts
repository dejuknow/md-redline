import { useState, useEffect, useCallback, useRef } from 'react';
import type { MarkdownViewerHandle } from '../components/MarkdownViewer';
import type { MdComment } from '../types';
import { cutLongCode } from '../lib/code-blocks';
import { applyMermaidHighlightStyles, getMermaidHighlightTheme } from '../lib/mermaid-highlights';
import { collectVisibleTextNodes, getVisibleTextContent } from '../lib/visible-text';

interface Position {
  top: number;
  left: number;
  height: number;
}

interface HandlePositions {
  start: Position;
  end: Position;
}

interface UseDragHandlesOptions {
  viewerRef: React.RefObject<MarkdownViewerHandle | null>;
  scrollContainerRef: React.RefObject<HTMLElement | null>;
  /** The page sheet: the drag handles' actual CSS positioning ancestor. */
  pageRef: React.RefObject<HTMLElement | null>;
  activeCommentId: string | null;
  comments: MdComment[];
  onAnchorChange: (commentIds: string[], newAnchor: string) => void;
}

interface UseDragHandlesReturn {
  handlePositions: HandlePositions | null;
  /** True when a drag began. The caller takes pointer capture only then. */
  onHandlePointerDown: (handle: 'start' | 'end', pointerId: number) => boolean;
}

/**
 * Marks belonging to the comment being dragged. One definition: the selector
 * was written out four times in this file, and adding a third active-mark
 * class meant finding every copy. Deliberately not MarkdownViewer's
 * getActiveMarks(), whose selector omits the `mark.` prefix and so also matches
 * SVG <text> marks, which this hook's DOM surgery must not unwrap.
 */
const ACTIVE_MARK_SELECTOR = 'mark.comment-highlight-active, mark.mermaid-comment-highlight-active';

/** Put the container back to a snapshot and re-point the drag at the marks in it. */
function restoreMarkup(
  container: HTMLElement,
  html: string,
  drag: { markEls: HTMLElement[] },
): void {
  container.innerHTML = html;
  cutLongCode(container);
  drag.markEls = Array.from(container.querySelectorAll(ACTIVE_MARK_SELECTOR)) as HTMLElement[];
}

function caretFromPoint(x: number, y: number): { node: Node; offset: number } | null {
  if ('caretPositionFromPoint' in document) {
    const pos = (
      document as unknown as {
        caretPositionFromPoint(x: number, y: number): { offsetNode: Node; offset: number } | null;
      }
    ).caretPositionFromPoint(x, y);
    if (pos) return { node: pos.offsetNode, offset: pos.offset };
  }
  if ('caretRangeFromPoint' in document) {
    const range = document.caretRangeFromPoint(x, y);
    if (range) return { node: range.startContainer, offset: range.startOffset };
  }
  return null;
}

const SVG_NS_DRAG = 'http://www.w3.org/2000/svg';

/** Drag-to-resize doesn't work on SVG <text> marks: the drag logic re-wraps
 *  portions of the anchor in an HTML <mark> via range.surroundContents, but
 *  SVG <text> can't render HTML children, so the wrapped text disappears.
 *  The semantics also don't really fit — you can't "extend" a mermaid label
 *  past its rendered characters. Skip handles for these marks entirely. */
export function isSvgTextMark(markEl: Element): boolean {
  return markEl.namespaceURI === SVG_NS_DRAG && markEl.tagName.toLowerCase() === 'text';
}

/**
 * Handle positions are relative to `positionRoot`, the page sheet, because
 * that's the drag handle's actual CSS positioning ancestor (the page has
 * `position: relative` so the margin layer can anchor to it; the column
 * wrapper in between has none). The page scrolls together with its marks,
 * so unlike the old scroll-container-relative calc, no scrollTop/scrollLeft
 * term is needed here.
 */
function computePositions(markEls: Element[], positionRoot: HTMLElement): HandlePositions | null {
  const draggable = markEls.filter((el) => !isSvgTextMark(el));
  if (draggable.length === 0) return null;

  const allRects: DOMRect[] = [];
  for (const markEl of draggable) {
    const rects = markEl.getClientRects();
    for (let i = 0; i < rects.length; i++) {
      allRects.push(rects[i]);
    }
  }
  if (allRects.length === 0) return null;

  const rootRect = positionRoot.getBoundingClientRect();
  const firstRect = allRects[0];
  const lastRect = allRects[allRects.length - 1];

  return {
    start: {
      top: firstRect.top - rootRect.top,
      left: firstRect.left - rootRect.left,
      height: firstRect.height,
    },
    end: {
      top: lastRect.top - rootRect.top,
      left: lastRect.right - rootRect.left,
      height: lastRect.height,
    },
  };
}

/** Get container-relative text offset for a node+offset pair.
 *  Uses Range API to handle both text nodes and element nodes
 *  (caretFromPoint can return element nodes at block boundaries). */
function getContainerTextOffset(container: HTMLElement, targetNode: Node, offset: number): number {
  const range = document.createRange();
  range.selectNodeContents(container);
  try {
    range.setEnd(targetNode, offset);
  } catch {
    return 0;
  }
  return getVisibleTextContent(range.cloneContents()).length;
}

/** The nearest ancestor that scrolls vertically, or null. */
function scrollingAncestor(el: HTMLElement): HTMLElement | null {
  for (let node = el.parentElement; node; node = node.parentElement) {
    const overflow = getComputedStyle(node).overflowY;
    if (overflow === 'auto' || overflow === 'scroll') return node;
  }
  return null;
}

export function useDragHandles({
  viewerRef,
  scrollContainerRef,
  pageRef,
  activeCommentId,
  comments,
  onAnchorChange,
}: UseDragHandlesOptions): UseDragHandlesReturn {
  const [handlePositions, setHandlePositions] = useState<HandlePositions | null>(null);

  // Refs for drag state (avoid stale closures in event handlers)
  const dragRef = useRef<{
    handle: 'start' | 'end';
    /**
     * The pointer that started this drag. A tablet has more than one, and
     * without this a second finger anywhere on the page moves the anchor.
     */
    pointerId: number;
    commentIds: string[];
    originalAnchor: string;
    initialHtml: string;
    // Container-relative text offsets for the fixed boundary
    fixedStartOffset: number;
    fixedEndOffset: number;
    // Current text offsets (updated during drag)
    currentStartOffset: number;
    currentEndOffset: number;
    isMermaid: boolean;
    markEls: HTMLElement[];
  } | null>(null);

  // Store drag listener cleanup so we can call it on unmount
  const dragCleanupRef = useRef<(() => void) | null>(null);

  // Compute handle positions when active comment changes
  const updatePositions = useCallback(() => {
    const markEls = viewerRef.current?.getActiveMarks() || [];
    const page = pageRef.current;
    if (markEls.length === 0 || !page) {
      setHandlePositions(null);
      return;
    }
    setHandlePositions(computePositions(markEls, page));
  }, [viewerRef, pageRef]);

  // Recalculate positions when activeCommentId or comments change
  useEffect(() => {
    // Small delay to let useLayoutEffect in MarkdownViewer run first
    const raf = requestAnimationFrame(updatePositions);
    return () => cancelAnimationFrame(raf);
  }, [activeCommentId, comments, updatePositions]);

  // Recalculate on scroll and resize
  useEffect(() => {
    if (!activeCommentId) return;
    const scrollContainer = scrollContainerRef.current;
    if (!scrollContainer) return;

    const handler = () => {
      if (!dragRef.current) updatePositions();
    };
    scrollContainer.addEventListener('scroll', handler, { passive: true });
    window.addEventListener('resize', handler);
    // Pane toggles and the page's width transitions resize the container
    // without a window resize; reposition on those too. The container alone
    // is not enough: it resizes instantly while the page animates its width
    // over 150ms (re-wrapping the text and moving the marks), so observe the
    // page as well; it fires throughout the transition including the settled
    // frame.
    const ro = new ResizeObserver(handler);
    ro.observe(scrollContainer);
    const page = pageRef.current;
    if (page) ro.observe(page);
    // Presentation attributes reflow the text under the marks. Theme is not
    // purely chromatic (the dark ones set their own body and bold font-weights)
    // and the typeface toggle swaps serif for sans, so either one re-measures
    // every glyph and slides the marks horizontally. Line count usually holds,
    // so no observed box resizes and none of the listeners above fire, leaving
    // the handles parked at their old x until the next scroll. Size is included
    // for completeness: it currently changes height too, so the ResizeObserver
    // already catches it, but that is incidental rather than guaranteed.
    //
    // Observed with subtree, because these live on different elements: theme on
    // the document element, the prose pair on the viewer wrapper. The filter
    // keeps the callback off every other attribute mutation, and the rAF lets
    // the reflow land before measuring.
    const presentationObserver = new MutationObserver(() => {
      requestAnimationFrame(handler);
    });
    presentationObserver.observe(document.documentElement, {
      attributes: true,
      subtree: true,
      attributeFilter: ['data-theme', 'data-prose-font', 'data-prose-size'],
    });
    return () => {
      scrollContainer.removeEventListener('scroll', handler);
      window.removeEventListener('resize', handler);
      ro.disconnect();
      presentationObserver.disconnect();
    };
  }, [activeCommentId, scrollContainerRef, pageRef, updatePositions]);

  const onHandlePointerDown = useCallback(
    (handle: 'start' | 'end', pointerId: number): boolean => {
      // One drag at a time. Two fingers, one per handle, both fired pointerdown
      // and the second overwrote dragRef: the first drag was orphaned mid-flight
      // with its listeners still attached, and the second snapshotted the
      // already-mutated DOM as its "original", so a later Escape or cancel
      // reverted to a document that had never existed. The pointerId filter on
      // the move handler cannot help here; it only sees events for a drag that
      // has already started.
      if (dragRef.current) return false;

      const markEls = viewerRef.current?.getActiveMarks() || [];
      const container = viewerRef.current?.getContainer();
      if (markEls.length === 0 || !container) return false;

      const commentIds = markEls[0].dataset.commentIds?.split(',') || [];

      // Find the mark's text boundaries across ALL active marks
      const firstMark = markEls[0];
      const lastMark = markEls[markEls.length - 1];

      const firstWalker = document.createTreeWalker(firstMark, NodeFilter.SHOW_TEXT);
      const firstTextNode = firstWalker.nextNode() as Text | null;

      const lastWalker = document.createTreeWalker(lastMark, NodeFilter.SHOW_TEXT);
      let lastTextNode: Text | null = null;
      let tn: Text | null;
      while ((tn = lastWalker.nextNode() as Text | null)) {
        lastTextNode = tn;
      }
      if (!lastTextNode) lastTextNode = firstTextNode;

      if (!firstTextNode || !lastTextNode) return false;

      const startOffset = getContainerTextOffset(container, firstTextNode, 0);
      const endOffset = getContainerTextOffset(
        container,
        lastTextNode,
        lastTextNode.textContent?.length || 0,
      );
      const originalAnchor = getVisibleTextContent(container).slice(startOffset, endOffset);

      dragRef.current = {
        handle,
        pointerId,
        commentIds,
        originalAnchor,
        initialHtml: container.innerHTML,
        fixedStartOffset: startOffset,
        fixedEndOffset: endOffset,
        currentStartOffset: startOffset,
        currentEndOffset: endOffset,
        isMermaid: markEls.some((mark) => mark.classList.contains('mermaid-comment-highlight')),
        markEls,
      };

      document.body.classList.add('anchor-dragging');

      /**
       * Everything a move does: caret lookup, two full text walks, an innerHTML
       * serialize for the rollback snapshot, unwrap plus normalize over the
       * whole prose subtree, re-wrap, and getClientRects on every mark, which
       * forces layout immediately after mutating it.
       */
      const applyMoveAt = (clientX: number, clientY: number) => {
        const drag = dragRef.current;
        if (!drag) return;

        // PointerEvent extends MouseEvent, so the caret lookup is unchanged.
        let caret = caretFromPoint(clientX, clientY);
        if (!caret || !container.contains(caret.node)) {
          // A pointer past the text's edge (the page margin beside a line,
          // above the first line, below the last) means the nearest edge of
          // the text, not "no move". Dropping it made a fast flick, which the
          // browser may deliver as one jump into the margin, move the anchor
          // nowhere, and it stopped even a slow drag at whatever its last
          // in-text sample happened to be (#60).
          // The part of the container actually on screen: a long document
          // runs past its scrolling pane, and the toolbar sits over the top of
          // the window, where caretFromPoint finds nothing of the text.
          const box = container.getBoundingClientRect();
          const pane = scrollingAncestor(container)?.getBoundingClientRect();
          const left = Math.max(box.left, pane?.left ?? 0, 0);
          const right = Math.min(box.right, pane?.right ?? Infinity, window.innerWidth);
          const top = Math.max(box.top, pane?.top ?? 0, 0);
          const bottom = Math.min(box.bottom, pane?.bottom ?? Infinity, window.innerHeight);
          const x = Math.min(Math.max(clientX, left + 1), right - 1);
          const y = Math.min(Math.max(clientY, top + 1), bottom - 1);
          if (x === clientX && y === clientY) return;
          caret = caretFromPoint(x, y);
          if (!caret || !container.contains(caret.node)) return;
        }

        // Don't allow dragging into another comment's mark. A resolved
        // anchor's trace is not one: it is a memento of a settled thread, and
        // overlapping it is what the drag did freely for as long as resolved
        // comments painted nothing at all. Counting it here turns the trace
        // into an invisible wall the drag stops dead against, with only a 1px
        // dotted underline on screen to explain why.
        // From the caret node ITSELF when it is an element, not its parent:
        // caretFromPoint returns element nodes at block boundaries (see
        // getContainerTextOffset), and starting one level up walks straight past
        // a mark the caret landed directly on, so the guard below never fires
        // and the drag runs into a neighbouring comment's anchor. Boundary hits
        // are common on touch, where the finger covers the target.
        const caretEl =
          caret.node.nodeType === Node.ELEMENT_NODE
            ? (caret.node as Element)
            : caret.node.parentElement;
        const parentMark = caretEl?.closest?.('mark:not(.comment-highlight-resolved)');
        if (
          parentMark &&
          !drag.markEls.some((m) => m.contains(caret.node)) &&
          !drag.markEls.includes(parentMark as HTMLElement)
        ) {
          return;
        }

        const caretOffset = getContainerTextOffset(container, caret.node, caret.offset);

        let newStartOffset: number;
        let newEndOffset: number;

        if (drag.handle === 'start') {
          newStartOffset = caretOffset;
          newEndOffset = drag.fixedEndOffset;
        } else {
          newStartOffset = drag.fixedStartOffset;
          newEndOffset = caretOffset;
        }

        // Ensure valid range
        if (newStartOffset >= newEndOffset) return;

        // Pre-validate text length before modifying DOM
        const fullText = getVisibleTextContent(container);
        const newText = fullText.slice(newStartOffset, newEndOffset);
        if (newText.length < 2) return;

        // Snapshot DOM before mutation so we can roll back if re-wrapping fails
        const snapshot = container.innerHTML;
        viewerRef.current?.forgetPage();

        // Unwrap all active marks, preserving their children
        const parents = new Set<Node>();
        container.querySelectorAll(ACTIVE_MARK_SELECTOR).forEach((oldMark) => {
          const parent = oldMark.parentNode;
          if (parent) {
            while (oldMark.firstChild) parent.insertBefore(oldMark.firstChild, oldMark);
            parent.removeChild(oldMark);
            parents.add(parent);
          }
        });
        parents.forEach((parent) => parent.normalize());
        cutLongCode(container);

        // Collect text node positions after normalize
        const nodeInfos: { node: Text; globalStart: number; length: number }[] = [];
        let pos = 0;
        for (const textNode of collectVisibleTextNodes(container)) {
          const len = textNode.textContent?.length || 0;
          nodeInfos.push({ node: textNode, globalStart: pos, length: len });
          pos += len;
        }

        // Find text nodes that overlap the new range
        const wraps: { node: Text; start: number; end: number }[] = [];
        for (const info of nodeInfos) {
          const nodeEnd = info.globalStart + info.length;
          if (nodeEnd <= newStartOffset || info.globalStart >= newEndOffset) continue;
          const localStart = Math.max(0, newStartOffset - info.globalStart);
          const localEnd = Math.min(info.length, newEndOffset - info.globalStart);
          if (localStart < localEnd) {
            const slice = info.node.textContent?.slice(localStart, localEnd) || '';
            if (slice.trim()) {
              wraps.push({ node: info.node, start: localStart, end: localEnd });
            }
          }
        }

        if (wraps.length === 0) {
          // Nothing to wrap — roll back so the old highlight stays visible
          restoreMarkup(container, snapshot, drag);
          return;
        }

        // Wrap each portion in reverse order to avoid invalidating earlier nodes
        const newMarks: HTMLElement[] = [];
        for (let i = wraps.length - 1; i >= 0; i--) {
          const { node, start, end } = wraps[i];
          const range = document.createRange();
          range.setStart(node, start);
          range.setEnd(node, end);
          const mark = document.createElement('mark');
          if (drag.isMermaid) {
            mark.className = 'mermaid-comment-highlight mermaid-comment-highlight-active';
            // Mermaid labels need inline styles; class-only marks break wrapping in foreignObject.
            applyMermaidHighlightStyles(
              mark,
              getMermaidHighlightTheme(getComputedStyle(document.documentElement)),
              true,
            );
          } else {
            mark.className = 'comment-highlight comment-highlight-active';
          }
          mark.dataset.commentIds = drag.commentIds.join(',');
          try {
            range.surroundContents(mark);
            newMarks.unshift(mark);
          } catch {
            // Skip if wrapping fails
          }
        }

        if (newMarks.length > 0) {
          drag.markEls = newMarks;
          drag.currentStartOffset = newStartOffset;
          drag.currentEndOffset = newEndOffset;
        } else {
          // All wrapping failed — roll back
          restoreMarkup(container, snapshot, drag);
        }

        // Update handle positions
        const page = pageRef.current;
        if (page && drag.markEls.length > 0) {
          const positions = computePositions(drag.markEls, page);
          if (positions) setHandlePositions(positions);
        }
      };

      // NOT coalesced onto an animation frame, though the work per move is
      // heavy enough to want it. The pipeline above only moves an anchor when
      // it walks: applying just the last position of a gesture, which is what
      // coalescing does, moves the anchor NOWHERE. Measured directly, with
      // frames running normally: a 300px drag in 5 steps extends the anchor, and
      // the same drag in 1 step leaves it exactly as it started. Coalescing
      // therefore reads as a drag that silently does nothing, and it did: it
      // turned an existing spec red on CI, where a loaded runner starved the
      // frame and collapsed every step into one. Anything that batches these
      // has to keep the intermediate positions, so understand why a jump is
      // inert before trying again.
      const handlePointerMove = (e: PointerEvent) => {
        const drag = dragRef.current;
        if (!drag || e.pointerId !== drag.pointerId) return;
        applyMoveAt(e.clientX, e.clientY);
      };

      /**
       * Detach and forget, once, for every way a drag can end.
       *
       * There are four: released, cancelled by the system, abandoned with
       * Escape, and unmounted mid-gesture. Each used to carry its own copy of
       * the removals, which is exactly the shape that loses one when a fifth
       * arrives. `pointercancel` IS that fifth: touch fires it and a mouse
       * effectively never does, so a missed teardown there leaves the hook
       * mid-drag with listeners attached and the page still marked dragging,
       * on the platform least able to recover from it.
       */
      const detach = () => {
        document.removeEventListener('pointermove', handlePointerMove);
        document.removeEventListener('pointerup', handlePointerUp);
        document.removeEventListener('pointercancel', handlePointerCancel);
        document.removeEventListener('lostpointercapture', handleLostCapture);
        document.removeEventListener('keydown', handleKeyDown);
        document.body.classList.remove('anchor-dragging');
        dragRef.current = null;
        dragCleanupRef.current = null;
      };

      /** Put the document back the way it was before the drag touched it. */
      const revert = () => {
        const drag = dragRef.current;
        // Not over a page the viewer has built since, for an agent's edit: that
        // one holds none of the drag's marks, and the old text must not return.
        if (!drag?.markEls.some((mark) => container.contains(mark))) return;
        restoreMarkup(container, drag.initialHtml, drag);
        viewerRef.current?.forgetPage();
      };

      const handlePointerUp = (e: PointerEvent) => {
        const drag = dragRef.current;
        if (drag && e.pointerId !== drag.pointerId) return;
        if (drag) {
          // Use container text offsets to get the full anchor including whitespace
          // between styled elements that weren't wrapped in marks
          const newAnchor = getVisibleTextContent(container).slice(
            drag.currentStartOffset,
            drag.currentEndOffset,
          );
          if (newAnchor.length >= 2 && newAnchor !== drag.originalAnchor) {
            onAnchorChange(drag.commentIds, newAnchor);
          }
        }
        detach();
      };

      /**
       * The system took the gesture away: a palm landed, a system edge swipe
       * started, the browser decided this was a scroll after all. Nothing was
       * released, so committing the half-finished anchor would write an edit
       * the reader never completed. Revert, exactly as Escape does.
       */
      const handlePointerCancel = (e: PointerEvent) => {
        const drag = dragRef.current;
        if (drag && e.pointerId !== drag.pointerId) return;
        revert();
        detach();
        updatePositions();
      };

      const handleKeyDown = (e: KeyboardEvent) => {
        if (e.key === 'Escape') {
          revert();
          detach();
          updatePositions();
        }
      };

      /**
       * The element being dragged was taken out of the DOM under us: the
       * comment was deleted or resolved with a shortcut, the file watcher
       * refreshed it away, or the viewer itself was swapped for the raw or diff
       * view. Removing a capturing element fires THIS, not `pointercancel`, and
       * pointer events keep arriving at the document afterwards, so without it
       * the drag stayed live and the release committed an anchor edit for a
       * comment that no longer existed, writing it to the file.
       */
      const handleLostCapture = () => {
        revert();
        detach();
        updatePositions();
      };

      document.addEventListener('pointermove', handlePointerMove);
      document.addEventListener('pointerup', handlePointerUp);
      document.addEventListener('pointercancel', handlePointerCancel);
      document.addEventListener('lostpointercapture', handleLostCapture);
      document.addEventListener('keydown', handleKeyDown);

      dragCleanupRef.current = detach;
      return true;
    },
    [viewerRef, pageRef, onAnchorChange, updatePositions],
  );

  // Clean up drag listeners on unmount
  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
    };
  }, []);

  return {
    handlePositions: activeCommentId ? handlePositions : null,
    onHandlePointerDown,
  };
}
