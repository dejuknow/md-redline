import { useState, useRef, useEffect, useLayoutEffect, useId, useCallback } from 'react';
import type { CommentDraft, SelectionInfo } from '../types';
import type { FormatCommand, FormatState } from '../editor/blockCommands';
import { BLOCK_LABEL, BlockPickerMenu } from './BlockPickerMenu';
import { useAutoResize } from '../hooks/useAutoResize';
import { useSettings } from '../contexts/SettingsContext';
import { getPrimaryModifierLabel } from '../lib/platform';
import { composerAnchorViewportBox, type SelectionBox } from '../lib/anchor-measure';
import { isOnPendingSelection } from '../lib/selection-mark';
import { clampToContainer } from '../lib/selection-resolver';
import { isMeaningfulDraftText } from '../lib/comment-drafts';
import { useAuthorColor } from '../contexts/AuthorColorsContext';
import { useSendNow } from '../contexts/SendNowContext';
import { SubmitOrSendNow } from './SplitButton';

/** Where the margin slot puts the box, in viewport pixels. */
export interface MarginSlotPosition {
  left: number;
  top: number;
  width: number;
}

interface Props {
  selection: SelectionInfo;
  /** True while this is an uncommitted touch/pen selection the user may still
   * be adjusting with the native handles. Such a selection must never start
   * expanded: quick comment skips the pill for mouse, where the selection is
   * already final on mouseup, but on touch that would swallow the adjustment
   * step the pending flow exists for. */
  isPending?: boolean;
  autoExpand?: boolean;
  /**
   * False when the file has nowhere to place a comment on this selection. The
   * pill then says so instead of offering Comment, and nothing opens the form.
   * An open form ignores it, except to lift the failed-submit state once the
   * file can place the selection again.
   */
  placeable?: boolean;
  /**
   * Hide while the viewer's context menu is open. Both surfaces carry Comment
   * and the same templates, and the menu's submenu opens straight over the
   * pill's own template row. Hidden with visibility rather than by unmounting
   * or returning null, so the textarea keeps its size, its caret and its node:
   * a draft comes back exactly as it was left.
   */
  hidden?: boolean;
  /**
   * An overlay (search, Settings, the command palette, the comments drawer)
   * is open. It owns the keyboard, so the draft must not take focus back from
   * it; it gets focus back when the overlay closes instead (#100).
   */
  overlayOpen?: boolean;
  /**
   * Returns false when the comment could not be placed in the file. The form
   * then keeps the draft and says why, so the reader does not lose what they
   * typed (#191).
   */
  onSubmit: (
    anchor: string,
    text: string,
    contextBefore: string,
    contextAfter: string,
    hintOffset: number,
    /** To go to the review's agent right away (`SendNowContext`). */
    now: boolean,
  ) => boolean | void;
  onCancel: () => void;
  onLock: () => void;
  /**
   * Release the lock and keep the selection. Called when an empty open form
   * gives way to the unavailable status, so the reader's next drag lands.
   */
  onUnlock?: () => void;
  /**
   * A draft to open on, read when the form mounts: one the reader left behind
   * on this selection by switching tabs or to the raw view (#196). The form
   * opens with the text in it, and in the failed-submit state when the file
   * can no longer place the selection.
   */
  initialDraft?: Pick<CommentDraft, 'text' | 'prefillPristine' | 'failed'>;
  /**
   * Told what is in the field whenever it changes, and once on mount. The form
   * is the only place a draft lives while it is open, and it unmounts without
   * warning when its file leaves the screen.
   */
  onDraftChange?: (draft: CommentDraft) => void;
  /**
   * Why the selection cannot take a comment when the selected text is not to
   * blame: the file changed since it was made, whether the form stayed open
   * (#212) or its draft was handed back after the reader was away (#196), or
   * it was made in the diff view and the plain view shows the file now. A
   * failed submit and the status pill say so instead of blaming the text.
   */
  failedReason?: 'changed' | 'diff';
  /**
   * The selection `s` was put in place of, when an edit elsewhere in the file
   * moved its words (useSelection's movedFrom). A moved selection is the same
   * one: the form keeps its state and only follows it on the page.
   */
  movedFrom?: (s: SelectionInfo) => SelectionInfo | null;
  /**
   * Escape with text worth keeping calls this instead of onCancel, so the
   * draft is set aside rather than thrown away. Without it Escape cancels.
   */
  onSetAside?: () => void;
  /** Told whether the form is expanded, on mount and on every change. */
  onExpandedChange?: (expanded: boolean) => void;
  /** When given, the expanded form offers a Discard button that calls it. */
  onDiscard?: () => void;
  /**
   * While set and expanded, the form sits in the margin slot this returns each
   * frame (null keeps the last position). Without it the form floats by its
   * selection. Dropping it while open moves the same form to its floating
   * place, text, caret and focus intact.
   */
  marginSlot?: () => MarginSlotPosition | null;
  /** In the margin: show the quote block (the passage cannot be highlighted). */
  showQuote?: boolean;
  /** The expanded form's outer height, measured before paint, reported only when it changes. */
  onHeightChange?: (height: number) => void;
  /** Clip rect (the document scrollport) so the margin form never draws over chrome. */
  clipRect?: () => DOMRect | null;
  /** Shown in the margin form's byline. */
  authorName?: string;
  /**
   * Formatting controls for the pill, present only while the document is
   * being edited: the editor's own commands and the state of its selection.
   * `getState` is read on every render so a control reflects the selection
   * after each command, without the form tracking the editor itself.
   */
  editTools?: EditTools;
}

export interface EditTools {
  getState: () => FormatState;
  run: (cmd: FormatCommand) => void;
}

const noop = () => {};

/** What tells one selection from another for the form: its words and where they show. */
function selectionKeyOf(s: SelectionInfo): string {
  return `${s.text}:${s.rect.top}:${s.rect.left}`;
}

/** `s` is the selection keyed `prevKey`, carried across one or more edits. */
function wasMovedFrom(
  s: SelectionInfo,
  prevKey: string,
  movedFrom: ((s: SelectionInfo) => SelectionInfo | null) | undefined,
): boolean {
  if (!movedFrom) return false;
  for (let at = movedFrom(s), hops = 0; at !== null && hops < 50; at = movedFrom(at), hops++) {
    if (selectionKeyOf(at) === prevKey) return true;
  }
  return false;
}

const getDocScroller = () =>
  (document.querySelector('[data-doc-page]')?.parentElement as HTMLElement | null) ?? null;
const getDocPage = () => document.querySelector<HTMLElement>('[data-doc-page]');
const getProseColumn = () => document.querySelector<HTMLElement>('[data-prose-column]');

/** How far the document is scrolled, and where on screen the selection is painted, if it is. */
interface SelectionPlace {
  scrollTop: number;
  painted: SelectionBox | null;
}
function selectionPlace(): SelectionPlace | null {
  const scroller = getDocScroller();
  return (
    scroller && { scrollTop: scroller.scrollTop, painted: composerAnchorViewportBox(scroller) }
  );
}

/** The browser's own selection, while there is one, cut to the document's text
 *  as the snapshot was: a drag that ends below the text reaches past it. */
function liveSelection(): Range | null {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  const text = getProseColumn();
  return (text && clampToContainer(range, text)) ?? range;
}

/**
 * The way back from a failed post where Escape keeps the draft. Cancel keeps
 * it as a card too, so "copy it and cancel" would end in a duplicate.
 */
const SET_ASIDE_HINT = 'Press Escape to set it aside, then use Select new text on its card';

export function CommentForm({
  selection,
  isPending,
  autoExpand,
  placeable = true,
  hidden = false,
  overlayOpen = false,
  onSubmit,
  onCancel,
  onLock,
  editTools,
  onUnlock = noop,
  movedFrom,
  initialDraft,
  onDraftChange,
  failedReason,
  onSetAside,
  onExpandedChange,
  onDiscard,
  marginSlot,
  showQuote = false,
  onHeightChange,
  clipRect,
  authorName,
}: Props) {
  const authorColor = useAuthorColor(authorName ?? '');
  const { settings } = useSettings();
  const TEMPLATES = settings.templates;
  const COMMENT_MAX_LENGTH = settings.commentMaxLength;
  const modLabel = getPrimaryModifierLabel();
  // A draft handed back opens the form whatever else is true: it was open
  // when the reader left, and the text has nowhere else to show.
  const [isExpanded, setIsExpanded] = useState(
    !!initialDraft || (!!settings.quickComment && !isPending && placeable),
  );
  const [showBlockMenu, setShowBlockMenu] = useState(false);
  // Bumped after each formatting command so the controls re-read the
  // editor's state even when the selection's text did not change.
  const [formatTick, setFormatTick] = useState(0);
  const runFormat = (cmd: FormatCommand) => {
    editTools?.run(cmd);
    setShowBlockMenu(false);
    setFormatTick((t) => t + 1);
  };
  void formatTick;
  const [text, setText] = useState(initialDraft?.text ?? '');
  // True while a template prefill sits untouched; Escape then clears the
  // prefill instead of closing the form. Not in the failed state below, where
  // the text is the reader's to keep.
  const [prefillPristine, setPrefillPristine] = useState(
    !!initialDraft?.prefillPristine && placeable,
  );
  // True after a submit the file could not place. Cleared with the selection,
  // since a retry on the same selection fails the same way. A draft handed
  // back for text the file has since lost starts here, since its submit would
  // fail the same way.
  const [anchorFailed, setAnchorFailed] = useState(
    !!initialDraft && (!!initialDraft.failed || !placeable),
  );
  const anchorAlertId = useId();
  // Closed over a draft handed back: a template click would replace it.
  const [showTemplates, setShowTemplates] = useState(
    !initialDraft && settings.quickComment ? settings.showTemplatesByDefault : false,
  );
  const [showPillMenu, setShowPillMenu] = useState(false);
  // The selection rect is a snapshot from selection time; the pill follows its
  // text from there instead of floating over whatever moved underneath.
  // Preferred source is the live DOM selection; when that has been collapsed
  // (locked selections survive as SelectionInfo only), the snapshot shifts by
  // how far each edge of the painted selection has moved since. That is not
  // always how far the document scrolled: a diagram or an image landing above
  // moves the text, or the scroller under it (#417). With nothing painted, the
  // scroll decides.
  const [liveRect, setLiveRect] = useState<SelectionBox | null>(null);
  const baselineRef = useRef<SelectionPlace | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const formRef = useRef<HTMLDivElement>(null);
  // The pill's status region (role="status") stays in the page for as long as
  // the pill does, and a message is put in it only once it has been there for
  // a frame: a live region inserted with its message already in it is often
  // not announced. The pill switching between Comment and the unavailable
  // status keeps the same region, so the change is announced too.
  const [statusRegionReady, setStatusRegionReady] = useState(false);
  const statusRegionFrameRef = useRef(0);
  const statusRegionRef = useCallback((node: HTMLDivElement | null) => {
    cancelAnimationFrame(statusRegionFrameRef.current);
    if (node) {
      statusRegionFrameRef.current = requestAnimationFrame(() => setStatusRegionReady(true));
    } else {
      setStatusRegionReady(false);
    }
  }, []);
  const [formSize, setFormSize] = useState<{ height: number; width: number } | null>(null);
  // In the margin the open form sits in a slot laid out like a card, so it
  // keeps one height while the reader types: the textarea stays at four lines
  // and scrolls inside instead of growing, or every wrap would move the cards
  // around it. Only the pill and the floating form follow their text.
  const inMargin = !!marginSlot && isExpanded;
  useAutoResize(inputRef, text, !inMargin);
  // Read by the placement updater, which runs from scroll and resize events
  // between renders, and by the focus effects, which run on their own deps.
  const inMarginRef = useRef(inMargin);
  inMarginRef.current = inMargin;
  const marginSlotRef = useRef(marginSlot);
  marginSlotRef.current = marginSlot;
  const clipRectRef = useRef(clipRect);
  clipRectRef.current = clipRect;
  const onExpandedChangeRef = useRef(onExpandedChange);
  onExpandedChangeRef.current = onExpandedChange;
  // Where the floating form would go, for a margin form whose slot is not
  // known yet; set during render below.
  const floatingPositionRef = useRef({ left: 0, top: 0 });
  // True once the margin form has a position of its own to keep.
  const marginPlacedRef = useRef(false);
  // Focus that never scrolls anything in the margin: the form is placed by
  // its slot, and the browser revealing the textarea would move the page or
  // the form's own content out from under the reader.
  const focusInput = useCallback(() => {
    inputRef.current?.focus(inMarginRef.current ? { preventScroll: true } : undefined);
  }, []);

  // Focus the form could not take when it was due, to be taken when the
  // overlay holding the keyboard closes (see the effect below handleKeyDown).
  // A draft handed back under an open overlay (the find bar, the comments
  // drawer) starts out owed for the same reason (#100).
  const focusOwedRef = useRef(!!initialDraft && overlayOpen);

  // A passive effect, so it runs after every layout effect of the commit,
  // the margin placement among them: focus lands on a form already in place.
  useEffect(() => {
    if (isExpanded && inputRef.current && !focusOwedRef.current) {
      const el = inputRef.current;
      focusInput();
      const len = el.value.length;
      el.setSelectionRange(len, len);
    }
  }, [isExpanded, focusInput]);

  // Before paint, so a parent laying out a slot for the open form can reserve
  // it in the same frame the form appears.
  useLayoutEffect(() => {
    onExpandedChange?.(isExpanded);
  }, [onExpandedChange, isExpanded]);

  // Closing by unmount (replaced by another selection's form, or the file
  // leaving the screen) is a close too.
  useLayoutEffect(() => () => onExpandedChangeRef.current?.(false), []);

  useEffect(() => {
    onDraftChange?.({ selection, text, prefillPristine, failed: anchorFailed });
  }, [onDraftChange, selection, text, prefillPristine, anchorFailed]);

  // Quick comment: lock selection on mount when starting expanded. Skipped
  // while pending, both because there is nothing to lock yet and because
  // onLock commits the pending selection, which would auto-open the form on
  // touch. Skipped for a selection the file cannot place, which never opens.
  // A draft handed back is open either way, so its selection is locked too.
  useEffect(() => {
    if (initialDraft || (settings.quickComment && !isPending && placeable)) {
      onLock();
    }
    // Only run on mount — quickComment won't change mid-lifecycle of this instance
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Click outside: dismiss if expanded with empty text.
  useEffect(() => {
    if (!isExpanded) return;
    const handler = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (!formRef.current || formRef.current.contains(target) || text.trim()) return;
      // A press on the text you selected is engagement, not dismissal: it is
      // how the viewer's context menu is opened, and cancelling here would
      // clear the selection that menu acts on. Tested by where the press
      // lands rather than by button, because a touch long-press opens the same
      // menu and its compatibility mousedown reports button 0,
      // indistinguishable from a left-click. Presses anywhere else still
      // dismiss, whatever the button.
      if (isOnPendingSelection(e)) return;
      // Nor is a press inside a surface that exists to keep the selection
      // alive. The viewer's context menu carries this attribute and its items
      // act on the selection, so cancelling here would clear the selection out
      // from under the item the reader is in the middle of clicking.
      if (target?.closest?.('[data-preserve-selection]')) return;
      onCancel();
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [isExpanded, text, onCancel]);

  // The block picker closes on a press anywhere outside the pill, like the
  // margin's copy of the same menu.
  useEffect(() => {
    if (!showBlockMenu) return;
    const handler = (e: MouseEvent) => {
      if (formRef.current?.contains(e.target as Node)) return;
      setShowBlockMenu(false);
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [showBlockMenu]);

  // Reset expanded state when selection changes
  const selectionKey = selectionKeyOf(selection);
  // The shortcut or the menu's Comment asked for the form on this selection
  // (the auto-expand effect below opens it).
  const wantsAutoExpand = !!autoExpand && !isPending && placeable;
  const prevSelectionKeyRef = useRef(selectionKey);
  useEffect(() => {
    if (prevSelectionKeyRef.current !== selectionKey) {
      const prevKey = prevSelectionKeyRef.current;
      prevSelectionKeyRef.current = selectionKey;
      // The same words, moved by an edit elsewhere (more than once, when the
      // markdown and the page land in separate renders): only where the form
      // sits changes.
      if (wasMovedFrom(selection, prevKey, movedFrom)) {
        setLiveRect(null);
        baselineRef.current = selectionPlace();
        return;
      }
      // A form that stays open over a typed draft keeps the draft.
      let keepsDraft = false;
      if (isExpanded && !placeable && !text.trim()) {
        // A triple-click widened the word quick comment opened to a line the
        // file cannot place. Nothing typed, so nothing to keep: show why, and
        // release the lock, or the status would sit on a selection that
        // ignores the reader's next drag.
        setIsExpanded(false);
        onUnlock();
      } else if (!settings.quickComment) {
        if (!wantsAutoExpand) setIsExpanded(false);
      } else if (!isExpanded && !isPending && placeable) {
        // The pill on a selection the file could not place is never locked,
        // so the next drag lands here. Quick comment opens it as on mount.
        onLock();
        setIsExpanded(true);
      } else {
        keepsDraft = isExpanded && !!text.trim();
      }
      if (!keepsDraft) {
        setText('');
        setPrefillPristine(false);
      }
      setAnchorFailed(false);
      setShowTemplates(settings.quickComment ? settings.showTemplatesByDefault : false);
      setShowPillMenu(false);
      setShowBlockMenu(false);
      setLiveRect(null);
      baselineRef.current = selectionPlace();
      setFormSize(null);
    }
  }, [
    selection,
    selectionKey,
    movedFrom,
    settings.quickComment,
    settings.showTemplatesByDefault,
    placeable,
    isExpanded,
    isPending,
    text,
    wantsAutoExpand,
    onLock,
    onUnlock,
  ]);

  // Auto-expand when triggered by keyboard shortcut or the context menu.
  // Guarded on isPending for the same reason as the quick-comment effect
  // above: onLock commits, and a pending selection must stay collapsed and
  // adjustable until the user says otherwise.
  //
  // A layout effect, so the form opens in the same commit as the key press and
  // takes focus before the next key arrives. From a passive effect the expand
  // could land a render later, and keys typed right after Cmd+Enter went to
  // the page and were lost. It runs before the selection-change effect above
  // (a passive one) whatever the order they are declared in, so that effect
  // leaves the form open when this one asked for it: the menu's Comment can
  // adopt a new selection in the same render that asks for the form.
  useLayoutEffect(() => {
    if (autoExpand && !isExpanded && !isPending && placeable) {
      onLock();
      setIsExpanded(true);
    }
  }, [autoExpand, isExpanded, isPending, placeable, onLock]);

  // The file changed under an open form, for the same selection (a new
  // selection is handled above). Placeable again: Comment comes back, but a
  // failed submit on a selection that was placeable all along stays failed.
  // No longer placeable: an empty form gives way to the status as it would
  // for a new selection; a draft stays, and submit says why (or, when the
  // file changed, the form says so at once).
  const prevAvailabilityRef = useRef({ selectionKey, placeable, selection });
  useEffect(() => {
    const prev = prevAvailabilityRef.current;
    prevAvailabilityRef.current = { selectionKey, placeable, selection };
    if (prev.selectionKey !== selectionKey || prev.placeable === placeable) return;
    if (!isExpanded) {
      // Selecting the same words again after an edit made them unplaceable
      // (#212) gives the same key, so the selection-change effect above never
      // runs; open the form here the way quick comment does for a new one.
      // Only for a new selection: the file going back to what it was leaves
      // the reader wherever they are now (Find, another field).
      if (placeable && prev.selection !== selection && settings.quickComment && !isPending) {
        onLock();
        setIsExpanded(true);
      }
      return;
    }
    if (placeable) {
      setAnchorFailed(false);
    } else if (!text.trim()) {
      setIsExpanded(false);
      onUnlock();
    } else if (failedReason) {
      // The file changed under a typed draft (#212): show why now, the way a
      // draft handed back does, rather than leave Comment and the templates
      // offering a submit that will be refused.
      setAnchorFailed(true);
      setShowTemplates(false);
      setPrefillPristine(false);
    }
  }, [
    selectionKey,
    placeable,
    selection,
    failedReason,
    isExpanded,
    text,
    onLock,
    onUnlock,
    settings.quickComment,
    isPending,
  ]);

  // Where the snapshot was taken, captured once per mount (the
  // selection-change effect above refreshes it for subsequent selections).
  useEffect(() => {
    baselineRef.current = selectionPlace();
  }, []);

  // Follow the selection while the pill is showing: as the document scrolls,
  // and as its text or its panel changes size. Capture-phase listener catches
  // the document panel's inner scroll container without needing a ref to it.
  useEffect(() => {
    if (isExpanded) return;
    // Coalesce into one measurement per frame. Touch scrolling fires scroll
    // events faster than the compositor paints, and measuring on every one of
    // them lands the repositioned pill a frame out of step with the text it is
    // tracking, which reads as jitter on a tablet.
    let frame = 0;
    const follow = (next: SelectionBox) =>
      setLiveRect((prev) => {
        const at = prev ?? selection.rect;
        return at.top === next.top && at.bottom === next.bottom && at.left === next.left
          ? prev
          : next;
      });
    const measure = () => {
      frame = 0;
      const live = liveSelection();
      if (live) {
        const r = live.getBoundingClientRect();
        follow({ top: r.top, bottom: r.bottom, left: r.left });
        return;
      }
      const from = baselineRef.current;
      const now = selectionPlace();
      if (!from || !now) return;
      const scrolled = from.scrollTop - now.scrollTop;
      const { painted } = now;
      // First painted after the baseline: where it was then, by the scroll.
      if (painted) {
        from.painted ??= {
          top: painted.top - scrolled,
          bottom: painted.bottom - scrolled,
          left: painted.left,
        };
      }
      const was = painted && from.painted;
      follow({
        top: selection.rect.top + (was ? painted.top - was.top : scrolled),
        bottom: selection.rect.bottom + (was ? painted.bottom - was.bottom : scrolled),
        left: selection.rect.left + (was ? painted.left - was.left : 0),
      });
    };
    const remeasure = () => {
      if (frame) return;
      frame = requestAnimationFrame(measure);
    };
    document.addEventListener('scroll', remeasure, { capture: true, passive: true });
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(remeasure);
      // The text's column, since the page around it is never shorter than the
      // window, and the scroller, whose width moves the page sideways.
      for (const el of [getDocScroller(), getDocPage(), getProseColumn()]) {
        if (el) observer.observe(el);
      }
    }
    return () => {
      if (frame) cancelAnimationFrame(frame);
      document.removeEventListener('scroll', remeasure, { capture: true } as EventListenerOptions);
      observer?.disconnect();
    };
  }, [isExpanded, selection.rect]);

  // Measures after useAutoResize above has sized the textarea for this text:
  // both are layout effects and run in declaration order. Measured before the
  // resize, a paste or a dictated sentence leaves the form placed for its old
  // height, pushing the buttons off the bottom of the viewport. The alert for
  // a comment the file could not place grows the form the same way, and the
  // pill's unavailable status is taller and narrower than its buttons.
  // Not in the margin, where the size is the slot's and nothing reads it: a
  // margin measurement (four fixed lines, the slot's width) would place the
  // floating form after a fallback for a smaller box than it is. Leaving the
  // margin changes inMargin, so the fallback's commit measures the floating
  // form before paint, after useAutoResize has refitted its textarea and the
  // placement cleanup below has taken the slot's width away (layout effect
  // cleanups run before any layout effect of the commit). In the margin the
  // pill's size is dropped too, so a slot not known yet places the form by the
  // open form's default size rather than the pill's.
  useLayoutEffect(() => {
    if (inMargin) {
      setFormSize(null);
      return;
    }
    const node = formRef.current;
    if (!node) return;

    const nextSize = {
      height: Math.ceil(node.getBoundingClientRect().height),
      width: Math.ceil(node.getBoundingClientRect().width),
    };

    setFormSize((current) =>
      current?.height === nextSize.height && current?.width === nextSize.width ? current : nextSize,
    );
  }, [
    isExpanded,
    showTemplates,
    text,
    selectionKey,
    anchorFailed,
    placeable,
    statusRegionReady,
    inMargin,
  ]);

  // The margin form's place, written straight to its style: it follows its
  // slot through every scroll frame, and a React state update per frame would
  // re-render the form (and everything typing depends on) sixty times a
  // second. React's style leaves left, top and width alone in the margin, so
  // nothing a render does undoes this. The clip is the scrollport itself, so
  // a slot scrolled under the toolbar is cut off at its edge rather than
  // drawn over it, and the shadow shows wherever the scrollport has room for
  // it. Clipped, never display or visibility: those blur the textarea.
  const placeInMargin = useCallback(() => {
    const node = formRef.current;
    if (!node) return;
    const slot = marginSlotRef.current?.() ?? null;
    if (slot) {
      node.style.left = `${slot.left}px`;
      node.style.top = `${slot.top}px`;
      node.style.width = `${slot.width}px`;
      marginPlacedRef.current = true;
    } else if (!marginPlacedRef.current) {
      // No slot yet and no place to keep: where the floating form would be,
      // at its width, rather than wherever the page's flow happens to put a
      // fixed box, shrunk to fit.
      node.style.left = `${floatingPositionRef.current.left}px`;
      node.style.top = `${floatingPositionRef.current.top}px`;
      node.style.width = '320px';
    }
    const clip = clipRectRef.current?.() ?? null;
    if (!clip) {
      node.style.clipPath = '';
      return;
    }
    const box = node.getBoundingClientRect();
    node.style.clipPath = `inset(${clip.top - box.top}px ${box.right - clip.right}px ${
      box.bottom - clip.bottom
    }px ${clip.left - box.left}px)`;
  }, []);

  // Every render in the margin places the form before paint: the first one,
  // so the first painted frame is already at the slot, and the later ones,
  // since a render can change the form's height (the clip) or the slot.
  useLayoutEffect(() => {
    if (inMargin) placeInMargin();
  });

  // Between renders: scroll (capture, for the document panel's own
  // scroller), window resize, and the scrollport or the page resizing. The
  // scrollport resizes when chrome comes and goes (the explorer opening or
  // closing); the page follows with a width transition of its own that, when
  // its width is not capped, runs on after the scrollport has stopped. Scroll
  // and resize place once per frame however many events arrive in it.
  useLayoutEffect(() => {
    if (!inMargin) return;
    const node = formRef.current;
    let frame = 0;
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        placeInMargin();
      });
    };
    // The textarea scrolling its own text moves nothing.
    const onScroll = (e: Event) => {
      if (e.target instanceof Node && node?.contains(e.target)) return;
      schedule();
    };
    // The observer reports after layout, in the frame about to paint, so the
    // form moves in that frame. Through a scheduled frame it would trail a
    // width transition by one frame, up to 20px off its column.
    const placeNow = () => {
      if (frame) {
        cancelAnimationFrame(frame);
        frame = 0;
      }
      placeInMargin();
    };
    document.addEventListener('scroll', onScroll, { capture: true, passive: true });
    window.addEventListener('resize', schedule);
    const scroller = getDocScroller();
    const docPage = getDocPage();
    const observer =
      (scroller || docPage) && typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(placeNow)
        : null;
    if (scroller) observer?.observe(scroller);
    if (docPage) observer?.observe(docPage);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      document.removeEventListener('scroll', onScroll, { capture: true } as EventListenerOptions);
      window.removeEventListener('resize', schedule);
      observer?.disconnect();
      marginPlacedRef.current = false;
      // Leaving the margin (closed, or floating for the rest of this open):
      // React has already put back left and top for the floating place; the
      // slot's width and the clip are this effect's to take away.
      if (node) {
        node.style.width = '';
        node.style.clipPath = '';
      }
    };
  }, [inMargin, placeInMargin]);

  // After the placement above, so the height is measured at the slot's width.
  // Only in the margin, where a slot is laid out for it; the floating form
  // places itself and is not measured on every render.
  const reportedHeightRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    const node = formRef.current;
    if (!inMargin || !onHeightChange || !node) {
      reportedHeightRef.current = null;
      return;
    }
    const height = Math.ceil(node.getBoundingClientRect().height);
    if (height === reportedHeightRef.current) return;
    reportedHeightRef.current = height;
    onHeightChange(height);
  });

  // Position the form near the selection (the live rect when the pill has
  // been following a scroll, the snapshot otherwise).
  const anchorRect = liveRect ?? selection.rect;
  const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);
  const viewportPadding = 12;
  const viewportHeight = window.innerHeight;
  const viewportWidth = window.innerWidth;
  const formHeight = formSize?.height ?? (isExpanded ? (showTemplates ? 280 : 220) : 44);
  const formWidth = formSize?.width ?? (isExpanded ? 320 : 300);
  const belowTop = anchorRect.bottom + 8;
  const aboveTop = anchorRect.top - formHeight - 8;
  const showAbove =
    belowTop + formHeight > viewportHeight - viewportPadding && aboveTop >= viewportPadding;
  const top = clamp(
    showAbove ? aboveTop : belowTop,
    viewportPadding,
    Math.max(viewportPadding, viewportHeight - formHeight - viewportPadding),
  );
  // A selection that starts in the scrolled-off part of a code block has its
  // left edge outside the page: the form stays off whatever is beside it.
  const pageLeft =
    document.querySelector('[data-doc-page]')?.getBoundingClientRect().left ?? viewportPadding;
  const left = clamp(
    anchorRect.left,
    Math.max(viewportPadding, pageLeft),
    Math.max(viewportPadding, viewportWidth - formWidth - viewportPadding),
  );
  // Hide the pill (do not unmount it) while the selection is scrolled out of
  // view; it reappears when the text scrolls back in. Only the pill follows
  // its text, so the open form is never hidden: nothing would bring it back,
  // and it would sit there invisible with the selection locked under it. That
  // is where a draft handed back in a shorter window used to land, its rect a
  // snapshot from the taller one (#196). The clamp above keeps it in view.
  const anchorOffscreen = !isExpanded && (anchorRect.bottom < 0 || anchorRect.top > viewportHeight);

  floatingPositionRef.current = { left, top };

  const style: React.CSSProperties = inMargin
    ? // Placed by placeInMargin, which owns left, top and width here.
      {
        position: 'fixed',
        maxHeight: `${Math.max(0, viewportHeight - viewportPadding * 2)}px`,
        zIndex: 50,
      }
    : {
        position: 'fixed',
        left: `${left}px`,
        top: `${top}px`,
        maxHeight: `${Math.max(0, viewportHeight - viewportPadding * 2)}px`,
        zIndex: 50,
        visibility: anchorOffscreen ? 'hidden' : undefined,
      };

  const canSendNow = useSendNow() !== null;
  const handleSubmit = (now = false) => {
    if (!text.trim() || text.length > COMMENT_MAX_LENGTH || anchorFailed) return;
    const placed = onSubmit(
      selection.text,
      text.trim(),
      selection.contextBefore,
      selection.contextAfter,
      selection.offset,
      now,
    );
    if (placed === false) {
      setAnchorFailed(true);
      // Templates can't help a draft that has nowhere to go.
      setShowTemplates(false);
      // The draft is now the reader's to keep, so Escape must not clear it.
      setPrefillPristine(false);
      // Comment turns off under the reader's click, which would drop focus to
      // the page and leave Escape with nothing to act on.
      inputRef.current?.focus();
      return;
    }
    setText('');
    setPrefillPristine(false);
    setIsExpanded(false);
    setShowTemplates(false);
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      handleSubmit(e.shiftKey && canSendNow);
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      // Only a fresh press. A held Escape that just closed an overlay goes on
      // repeating after the draft takes its focus back, and must not carry on
      // into cancelling the draft (#100).
      if (e.repeat) return;
      if (prefillPristine && text) {
        setText('');
        setPrefillPristine(false);
        return;
      }
      if (onSetAside && isMeaningfulDraftText(text, prefillPristine)) {
        onSetAside();
        return;
      }
      onCancel();
    }
  };

  // A browser blurs the focused element when an ancestor becomes invisible, so
  // an expanded composer comes back caretless after the menu closes. Put focus
  // where the reader left it, unless the menu closed because an overlay opened
  // (#100): opening search or Settings closes every menu in the same commit,
  // and taking focus then put the reader's keystrokes into the draft, and let
  // Escape in Settings discard it. The focus is owed instead, and paid when
  // the overlay closes, if nothing else has claimed it by then.
  const wasHiddenRef = useRef(hidden);
  useEffect(() => {
    const cameBack = wasHiddenRef.current && !hidden;
    wasHiddenRef.current = hidden;
    if (!isExpanded) {
      focusOwedRef.current = false;
      return;
    }
    if (cameBack) {
      if (overlayOpen) focusOwedRef.current = true;
      else focusInput();
      return;
    }
    if (focusOwedRef.current && !overlayOpen && !hidden) {
      focusOwedRef.current = false;
      const active = document.activeElement;
      if (!active || active === document.body) focusInput();
    }
  }, [hidden, isExpanded, overlayOpen, focusInput]);

  const handleExpand = () => {
    onLock(); // Lock the selection so mouseup events don't clear it
    setIsExpanded(true);
  };

  const handleTemplateClick = (template: string) => {
    setText(template);
    setPrefillPristine(true);
    setShowTemplates(false);
    inputRef.current?.focus();
  };

  const handlePillTemplate = (templateText: string) => {
    onLock();
    setText(templateText);
    setPrefillPristine(true);
    setShowTemplates(false);
    setIsExpanded(true);
  };

  const handlePillOverflow = () => {
    setShowBlockMenu(false);
    // Deliberately does NOT lock. onLock commits a pending touch selection, so
    // peeking at the overflow menu used to freeze handle adjustment for good.
    // The selection is safe without it: mouseup inside [data-comment-form]
    // already bails, and the pill carries that attribute.
    setShowPillMenu((prev) => !prev);
  };

  // Hidden with styles rather than by returning null. Returning null discards
  // the DOM: the textarea comes back at its one-line default because
  // useAutoResize only runs on input, the caret is gone because the focus
  // effect only runs on expand, and formRef goes null so the click-outside
  // dismissal silently stops working while the menu is up. `visibility` rather
  // than `opacity`, so an invisible composer stays out of the tab order and out
  // of the accessibility tree; the browser blurs what it hides, so the caret is
  // put back by the effect above.
  const surfaceStyle: React.CSSProperties = hidden
    ? { ...style, visibility: 'hidden', pointerEvents: 'none' }
    : style;

  // First child of both pills, so React keeps the one region across them.
  // Not a button and no handlers: on an unplaceable selection there is nothing
  // to do but pick other text, and a tap must not commit or open anything.
  const statusRegion = (
    <div ref={statusRegionRef} role="status">
      {!placeable && statusRegionReady && (
        <div className="selection-pill-enter px-3 py-1.5 max-w-[calc(100vw-24px)] bg-surface-raised border border-border rounded-2xl shadow-lg">
          <div className="max-w-72 text-xs text-danger-text">
            {failedReason === 'changed' ? (
              <>
                <p className="font-semibold">The file changed since you selected this text.</p>
                <p className="mt-0.5">Select it again to comment.</p>
              </>
            ) : failedReason === 'diff' ? (
              <>
                <p className="font-semibold">This text was selected in the diff view.</p>
                <p className="mt-0.5">Select it again here, or show the diff to comment there.</p>
              </>
            ) : selection.deleted ? (
              <>
                <p className="font-semibold">
                  {selection.deleted === 'all'
                    ? 'This text was deleted.'
                    : 'Part of this text was deleted.'}
                </p>
                <p className="mt-0.5">It is no longer in the file.</p>
              </>
            ) : (
              <>
                <p className="font-semibold">Can&rsquo;t comment on this text.</p>
                <p className="mt-0.5">
                  Part of it is written differently in the file. Try a shorter selection.
                </p>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );

  if (!isExpanded && !placeable) {
    return (
      <div ref={formRef} style={surfaceStyle} aria-hidden={hidden || undefined} data-comment-form>
        {statusRegion}
      </div>
    );
  }

  if (!isExpanded) {
    // The editing pill carries the formatting cluster instead of template
    // chips and their overflow: the templates show again once Comment opens
    // the form, and the pill stays short.
    const pillTemplates = editTools ? [] : TEMPLATES.slice(0, 2);
    const menuTemplates = editTools ? [] : TEMPLATES.slice(2);
    const fmt = editTools?.getState();
    const toolClass = (on: boolean) =>
      `px-2 py-1 rounded-full text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-ring ${
        on
          ? 'bg-tint-primary text-primary-text'
          : 'text-content-secondary hover:bg-tint hover:text-content'
      }`;
    // Pill controls never take focus: the editor keeps it, and its selection.
    const keepFocus = (e: React.SyntheticEvent) => e.preventDefault();
    return (
      <div ref={formRef} style={surfaceStyle} aria-hidden={hidden || undefined} data-comment-form>
        {statusRegion}
        {showBlockMenu && editTools && fmt && (
          <BlockPickerMenu
            current={fmt.block}
            table={fmt.table}
            onPick={runFormat}
            className={`absolute right-0 ${showAbove ? 'bottom-full mb-1.5' : 'top-full mt-1.5'}`}
          />
        )}
        {showPillMenu && menuTemplates.length > 0 && (
          <div
            data-pill-template-menu
            className={`absolute right-0 z-10 min-w-40 max-w-64 py-1 bg-surface-raised border border-border rounded-lg shadow-lg ${
              showAbove ? 'bottom-full mb-1.5' : 'top-full mt-1.5'
            }`}
          >
            {menuTemplates.map((t) => (
              <button
                key={t.label}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  setShowPillMenu(false);
                  handlePillTemplate(t.text);
                }}
                className="block w-full text-left px-3 py-1.5 text-xs text-content-secondary hover:bg-tint hover:text-content transition-colors truncate"
              >
                {t.label}
              </button>
            ))}
          </div>
        )}
        <div className="selection-pill-enter flex items-center gap-0.5 px-1.5 py-1 max-w-[calc(100vw-24px)] overflow-hidden bg-surface-raised border border-border rounded-full shadow-lg">
          <button
            // Named for the touch flow: this is the button that promotes a
            // pending touch/pen selection. A mouse selection is already
            // committed by the time the pill renders, so the same button just
            // expands. One control, one name, both modalities.
            data-testid="pending-selection-commit"
            onMouseDown={(e) => e.preventDefault()} // Prevent stealing focus/clearing selection
            onTouchEnd={(e) => {
              // The tap that expands would otherwise collapse the native
              // selection first. Commit reads a stored snapshot so it survives
              // either way, but this keeps the highlight up while it opens.
              e.preventDefault();
              handleExpand();
            }}
            onClick={handleExpand}
            className="flex items-center gap-1.5 pl-2.5 pr-2 py-1 rounded-full text-sm font-medium text-primary-text hover:bg-tint-primary transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-ring"
          >
            <svg
              className="w-3.5 h-3.5"
              aria-hidden="true"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={2}
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M20 4H4a1 1 0 00-1 1v11a1 1 0 001 1h3v4l5-4h8a1 1 0 001-1V5a1 1 0 00-1-1z"
              />
            </svg>
            Comment
          </button>
          {pillTemplates.length > 0 && <span className="w-px self-stretch my-1 bg-border" />}
          {pillTemplates.map((t) => (
            <button
              key={t.label}
              onMouseDown={(e) => e.preventDefault()}
              // Same reason as the Comment button: on touch, mousedown is
              // synthesised after the selection has already collapsed, so
              // preventing it there is too late to keep the pending selection.
              onTouchEnd={(e) => {
                e.preventDefault();
                handlePillTemplate(t.text);
              }}
              onClick={() => handlePillTemplate(t.text)}
              className="px-2.5 py-1 rounded-full text-xs text-content-secondary hover:bg-tint transition-colors max-w-36 truncate focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-ring"
            >
              {t.label}
            </button>
          ))}
          {menuTemplates.length > 0 && (
            <button
              onMouseDown={(e) => e.preventDefault()}
              onTouchEnd={(e) => {
                e.preventDefault();
                handlePillOverflow();
              }}
              onClick={handlePillOverflow}
              aria-label="More templates"
              aria-expanded={showPillMenu}
              className={`px-2 py-1 rounded-full text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-ring ${
                showPillMenu
                  ? 'bg-surface-inset text-content'
                  : 'text-content-secondary hover:bg-tint'
              }`}
            >
              &#8943;
            </button>
          )}
          {editTools && fmt && (
            <>
              <span className="w-px self-stretch my-1 bg-border" />
              <button
                onMouseDown={keepFocus}
                onClick={() => runFormat('bold')}
                aria-label="Bold"
                aria-pressed={fmt.bold}
                title={`Bold (${modLabel}+B)`}
                className={`${toolClass(fmt.bold)} font-bold`}
              >
                B
              </button>
              <button
                onMouseDown={keepFocus}
                onClick={() => runFormat('italic')}
                aria-label="Italic"
                aria-pressed={fmt.italic}
                title={`Italic (${modLabel}+I)`}
                className={`${toolClass(fmt.italic)} italic font-serif`}
              >
                I
              </button>
              <button
                onMouseDown={keepFocus}
                onClick={() => runFormat('strike')}
                aria-label="Strikethrough"
                aria-pressed={fmt.strike}
                title={`Strikethrough (${modLabel}+Shift+X)`}
                className={`${toolClass(fmt.strike)} line-through`}
              >
                S
              </button>
              <button
                onMouseDown={keepFocus}
                onClick={() => runFormat('code')}
                aria-label="Code"
                aria-pressed={fmt.code}
                title={`Code (${modLabel}+E)`}
                className={`${toolClass(fmt.code)} font-mono text-[11px]`}
              >
                &lt;/&gt;
              </button>
              <button
                onMouseDown={keepFocus}
                onClick={() => runFormat('link')}
                aria-label={fmt.link ? 'Edit link' : 'Link'}
                aria-pressed={fmt.link}
                title={
                  fmt.link ? `Edit link URL (${modLabel}+Shift+K)` : `Link (${modLabel}+Shift+K)`
                }
                className={toolClass(fmt.link)}
              >
                <svg
                  className="w-3.5 h-3.5"
                  aria-hidden="true"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeWidth={2}
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    d="M10 13a5 5 0 007.5.5l3-3a5 5 0 00-7-7l-1.7 1.7M14 11a5 5 0 00-7.5-.5l-3 3a5 5 0 007 7l1.7-1.7"
                  />
                </svg>
              </button>
              <span className="w-px self-stretch my-1 bg-border" />
              <button
                data-testid="block-picker"
                onMouseDown={keepFocus}
                onClick={() => {
                  setShowPillMenu(false);
                  setShowBlockMenu((v) => !v);
                }}
                aria-haspopup="menu"
                aria-expanded={showBlockMenu}
                title="Block type"
                className={`${toolClass(fmt.table || fmt.block !== 'text')} font-medium whitespace-nowrap`}
              >
                {fmt.table ? 'Table' : BLOCK_LABEL[fmt.block]}{' '}
                <span className="text-[9px] text-content-muted">&#9660;</span>
              </button>
            </>
          )}
        </div>
      </div>
    );
  }

  const submitOff = !text.trim() || text.length > COMMENT_MAX_LENGTH || anchorFailed;
  const nearLimit = text.length > COMMENT_MAX_LENGTH * 0.8;
  const counterTone =
    text.length >= COMMENT_MAX_LENGTH ? 'text-danger font-medium' : 'text-content-muted';

  return (
    <div
      ref={formRef}
      style={surfaceStyle}
      aria-hidden={hidden || undefined}
      data-comment-form
      className={
        inMargin
          ? // The look of the active card: it is being edited.
            'bg-surface-raised rounded-lg shadow-md border border-primary-border ring-1 ring-primary-ring overflow-x-hidden overflow-y-auto'
          : 'w-80 bg-surface-raised rounded-xl shadow-xl border border-border overflow-x-hidden overflow-y-auto'
      }
    >
      {/* Every block below keeps its place in both looks, so moving between
          the margin and the floating place never remounts the textarea. */}
      {inMargin && (
        // Bylines are never hidden, the reader's own included. The row stays
        // without a name, so the card's height does not depend on it.
        <div className="flex items-center gap-1.5 h-8 px-3 pt-1 text-xs text-content-muted">
          {authorName && (
            <>
              <span
                aria-hidden="true"
                className="inline-block w-2.5 h-2.5 rounded-full shrink-0"
                style={{ backgroundColor: authorColor }}
              />
              <span className="truncate">{authorName}</span>
            </>
          )}
        </div>
      )}

      {/* Anchor preview. In the margin the passage is highlighted beside the
          card, so the quote shows only when it cannot be. Hidden, it is still
          read out, since a highlight says nothing to a screen reader. */}
      {inMargin && !showQuote && (
        <p className="sr-only">Commenting on: &ldquo;{selection.text}&rdquo;</p>
      )}
      {(!inMargin || showQuote) && (
        <div
          data-composer-quote
          className="px-3 pt-3 pb-2 border-b border-border-subtle bg-surface-secondary"
        >
          <p className="text-xs text-content-secondary mb-1">Commenting on:</p>
          <p
            className={`text-xs font-mono text-comment-anchor-text bg-comment-anchor-bg rounded px-2 py-1 truncate border ${
              anchorFailed ? 'border-danger' : 'border-comment-anchor-border'
            }`}
          >
            &ldquo;{selection.text}&rdquo;
          </p>
        </div>
      )}

      {/* Templates */}
      {showTemplates && (
        <div className="px-3 pt-2 pb-1 border-b border-border-subtle bg-surface-secondary">
          <p className="text-xs text-content-secondary mb-1.5">Quick templates:</p>
          <div className="flex flex-wrap gap-1 mb-1">
            {TEMPLATES.map((t) => (
              <button
                key={t.label}
                onClick={() => handleTemplateClick(t.text)}
                className="text-[10px] px-2 py-1 rounded-md bg-surface border border-border-subtle text-content-secondary hover:bg-tint-primary hover:text-primary-text hover:border-primary-border transition-colors"
              >
                {t.label}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Input */}
      <div className={inMargin && !showQuote ? 'px-3 pt-1 pb-3' : 'p-3'}>
        <textarea
          ref={inputRef}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setPrefillPristine(false);
          }}
          onKeyDown={handleKeyDown}
          aria-describedby={anchorFailed ? anchorAlertId : undefined}
          placeholder="Add your comment..."
          // Four lines in the margin, sized by rows (height auto); the
          // floating form's useAutoResize sets the height itself.
          rows={inMargin ? 4 : 1}
          style={inMargin ? { height: 'auto' } : undefined}
          maxLength={COMMENT_MAX_LENGTH}
          className={`w-full text-sm border border-border-subtle rounded-lg px-3 py-2 resize-none focus:outline-none focus:ring-2 focus:ring-primary focus:border-transparent placeholder:text-content-muted bg-surface text-content ${
            inMargin ? 'overflow-y-auto' : 'overflow-hidden'
          }`}
        />
        {!inMargin && nearLimit && (
          <p className={`text-right text-xs mt-1 ${counterTone}`}>
            {text.length}/{COMMENT_MAX_LENGTH}
          </p>
        )}
        {anchorFailed && (
          <div
            id={anchorAlertId}
            role="alert"
            className="mt-2 rounded-md bg-danger-bg px-2.5 py-2 text-xs text-danger-text"
          >
            {failedReason === 'changed' ? (
              <>
                <p className="font-semibold">The file changed since you selected this text.</p>
                <p className="mt-0.5">
                  {onSetAside
                    ? `Your draft is still here. ${SET_ASIDE_HINT}.`
                    : 'Your draft is still here. Copy it, cancel, and select the text again.'}
                </p>
              </>
            ) : failedReason === 'diff' ? (
              <>
                <p className="font-semibold">This text was selected in the diff view.</p>
                <p className="mt-0.5">
                  {onSetAside
                    ? `Your draft is still here. ${SET_ASIDE_HINT}, or show the diff to post it there.`
                    : 'Your draft is still here. Copy it, cancel, and select the text again here, or show the diff to post it there.'}
                </p>
              </>
            ) : (
              <>
                <p className="font-semibold">Can&rsquo;t find this text in the file.</p>
                <p className="mt-0.5">
                  {onSetAside
                    ? `Your draft is still here. ${SET_ASIDE_HINT} to pick nearby text.`
                    : 'Your draft is still here. Copy it, cancel, and select nearby text to try again.'}{' '}
                  Symbols like &amp; and footnote numbers often cause this.
                </p>
              </>
            )}
          </div>
        )}
        {/* The buttons never shrink, so nothing pushes Comment out of the form. */}
        <div className="flex items-center justify-between gap-2 mt-2">
          <div className="flex items-center gap-2 min-w-0">
            {/* In the margin the count takes the shortcut's place in this row,
                not a line of its own, so the card keeps its height. */}
            {inMargin && nearLimit && (
              <span className={`text-xs whitespace-nowrap ${counterTone}`}>
                {text.length}/{COMMENT_MAX_LENGTH}
              </span>
            )}
            {/* Comment is off until the selection changes, so its shortcut is too. With a
                menu on the button, that is where it says so. */}
            {!anchorFailed && !canSendNow && !(inMargin && nearLimit) && (
              <span className="text-xs text-content-muted">{modLabel}+Enter</span>
            )}
            {/* A template click replaces the text, so it would overwrite the draft. */}
            {!anchorFailed && (
              <button
                onClick={() => setShowTemplates(!showTemplates)}
                className={`text-xs px-1.5 py-0.5 rounded transition-colors ${
                  showTemplates
                    ? 'bg-primary-bg-strong text-primary-text'
                    : 'text-content-muted hover:text-primary-text hover:bg-tint-primary'
                }`}
                title="Quick templates"
              >
                <svg
                  className="w-3.5 h-3.5"
                  aria-hidden="true"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeWidth={2}
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    d="M3.75 6.75h16.5M3.75 12h16.5m-16.5 5.25H12"
                  />
                </svg>
              </button>
            )}
          </div>
          <div data-comment-form-actions className="flex shrink-0 gap-2">
            {/* One way out, named for what it does: Cancel closes a form with
                nothing worth keeping (never typed in, or emptied again); once
                there is text, Discard deletes the draft (with Undo). Clicking
                away, Escape or a new selection keeps it. */}
            {onDiscard ? (
              <button
                onClick={onDiscard}
                aria-label="Discard draft"
                className="text-xs px-3 py-1.5 text-content-secondary hover:bg-tint rounded-md transition-colors"
              >
                Discard
              </button>
            ) : (
              <button
                onClick={onCancel}
                className="text-xs px-3 py-1.5 text-content-secondary hover:bg-tint rounded-md transition-colors"
              >
                Cancel
              </button>
            )}
            {canSendNow ? (
              <SubmitOrSendNow
                label="Comment"
                menuLabel="More ways to comment"
                onSubmit={handleSubmit}
                disabled={submitOff}
              />
            ) : (
              <button
                onClick={() => handleSubmit()}
                disabled={submitOff}
                className="text-xs px-3 py-1.5 bg-primary text-on-primary rounded-md hover:bg-primary-hover transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
              >
                Comment
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
