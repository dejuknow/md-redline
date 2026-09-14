import { useState, useRef, useEffect, useLayoutEffect } from 'react';
import type { SelectionInfo } from '../types';
import type { BlockKind, FormatCommand, FormatState } from '../editor/blockCommands';
import { useAutoResize } from '../hooks/useAutoResize';
import { useSettings } from '../contexts/SettingsContext';
import { getPrimaryModifierLabel } from '../lib/platform';
import { SELECTION_MARK_SELECTOR } from '../lib/selection-mark';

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
  onSubmit: (
    anchor: string,
    text: string,
    contextBefore: string,
    contextAfter: string,
    hintOffset: number,
  ) => void;
  onCancel: () => void;
  onLock: () => void;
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

const BLOCK_LABEL: Record<BlockKind, string> = {
  text: 'Text',
  h1: 'Heading 1',
  h2: 'Heading 2',
  h3: 'Heading 3',
  h4: 'Heading 4',
  h5: 'Heading 5',
  h6: 'Heading 6',
  bullet: 'Bulleted list',
  ordered: 'Numbered list',
  task: 'Task list',
  quote: 'Quote',
  codeblock: 'Code block',
};
// The chord after the primary modifier.
const BLOCK_SHORTCUT: Record<BlockKind, string> = {
  text: 'Shift+0',
  h1: 'Shift+1',
  h2: 'Shift+2',
  h3: 'Shift+3',
  h4: 'Shift+4',
  h5: 'Shift+5',
  h6: 'Shift+6',
  ordered: 'Shift+7',
  bullet: 'Shift+8',
  task: 'Shift+9',
  quote: "Shift+'",
  codeblock: 'Alt+C',
};
// In shortcut order, so the menu reads 0 to 9 and on.
const BLOCK_MENU: BlockKind[] = [
  'text',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'ordered',
  'bullet',
  'task',
  'quote',
  'codeblock',
];

export function CommentForm({
  selection,
  isPending,
  autoExpand,
  hidden = false,
  overlayOpen = false,
  onSubmit,
  onCancel,
  onLock,
  editTools,
}: Props) {
  const { settings } = useSettings();
  const TEMPLATES = settings.templates;
  const COMMENT_MAX_LENGTH = settings.commentMaxLength;
  const modLabel = getPrimaryModifierLabel();
  const [isExpanded, setIsExpanded] = useState(!!settings.quickComment && !isPending);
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
  const [text, setText] = useState('');
  // True while a template prefill sits untouched; Escape then clears the
  // prefill instead of closing the form.
  const [prefillPristine, setPrefillPristine] = useState(false);
  const [showTemplates, setShowTemplates] = useState(
    settings.quickComment ? settings.showTemplatesByDefault : false,
  );
  const [showPillMenu, setShowPillMenu] = useState(false);
  // The selection rect is a snapshot from selection time; on scroll the pill
  // follows its text instead of floating over whatever scrolled underneath.
  // Preferred source is the live DOM selection; when that has been collapsed
  // (locked selections survive as SelectionInfo only), fall back to shifting
  // the snapshot by how far the document scroller moved since capture.
  const [liveRect, setLiveRect] = useState<{ top: number; bottom: number; left: number } | null>(
    null,
  );
  const scrollBaselineRef = useRef<number | null>(null);
  const getDocScroller = () =>
    (document.querySelector('[data-doc-page]')?.parentElement as HTMLElement | null) ?? null;
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const formRef = useRef<HTMLDivElement>(null);
  const [formSize, setFormSize] = useState<{ height: number; width: number } | null>(null);
  useAutoResize(inputRef, text);

  useEffect(() => {
    if (isExpanded && inputRef.current) {
      const el = inputRef.current;
      el.focus();
      const len = el.value.length;
      el.setSelectionRange(len, len);
    }
  }, [isExpanded]);

  // Auto-expand when triggered by keyboard shortcut. Guarded on isPending for
  // the same reason as the quick-comment effect below: onLock commits, and a
  // pending selection must stay collapsed and adjustable until the user says
  // otherwise.
  useEffect(() => {
    if (autoExpand && !isExpanded && !isPending) {
      onLock();
      setIsExpanded(true);
    }
  }, [autoExpand, isExpanded, isPending, onLock]);

  // Quick comment: lock selection on mount when starting expanded. Skipped
  // while pending, both because there is nothing to lock yet and because
  // onLock commits the pending selection, which would auto-open the form on
  // touch.
  useEffect(() => {
    if (settings.quickComment && !isPending) {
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
      // clear the selection that menu acts on. Tested by target rather than by
      // button, because a touch long-press opens the same menu and its
      // compatibility mousedown reports button 0, indistinguishable from a
      // left-click. Presses anywhere else still dismiss, whatever the button.
      if (target?.closest?.(SELECTION_MARK_SELECTOR)) return;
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

  // Reset expanded state when selection changes
  const selectionKey = `${selection.text}:${selection.rect.top}:${selection.rect.left}`;
  const prevSelectionKeyRef = useRef(selectionKey);
  useEffect(() => {
    if (prevSelectionKeyRef.current !== selectionKey) {
      prevSelectionKeyRef.current = selectionKey;
      if (!settings.quickComment) setIsExpanded(false);
      setText('');
      setPrefillPristine(false);
      setShowTemplates(settings.quickComment ? settings.showTemplatesByDefault : false);
      setShowPillMenu(false);
      setShowBlockMenu(false);
      setLiveRect(null);
      scrollBaselineRef.current = getDocScroller()?.scrollTop ?? null;
      setFormSize(null);
    }
  }, [selectionKey, settings.quickComment, settings.showTemplatesByDefault]);

  // Baseline for the scroll-delta fallback, captured once per mount (the
  // selection-change effect above refreshes it for subsequent selections).
  useEffect(() => {
    scrollBaselineRef.current = getDocScroller()?.scrollTop ?? null;
  }, []);

  // Follow the selection while the pill is showing. Capture-phase listener
  // catches the document panel's inner scroll container without needing a ref
  // to it.
  useEffect(() => {
    if (isExpanded) return;
    // Coalesce into one measurement per frame. Touch scrolling fires scroll
    // events faster than the compositor paints, and measuring on every one of
    // them lands the repositioned pill a frame out of step with the text it is
    // tracking, which reads as jitter on a tablet.
    let frame = 0;
    const measure = () => {
      frame = 0;
      const sel = window.getSelection();
      if (sel && sel.rangeCount > 0 && !sel.isCollapsed) {
        const r = sel.getRangeAt(0).getBoundingClientRect();
        setLiveRect((prev) =>
          prev && prev.top === r.top && prev.bottom === r.bottom && prev.left === r.left
            ? prev
            : { top: r.top, bottom: r.bottom, left: r.left },
        );
        return;
      }
      const scroller = getDocScroller();
      if (!scroller || scrollBaselineRef.current === null) return;
      const delta = scroller.scrollTop - scrollBaselineRef.current;
      const next = {
        top: selection.rect.top - delta,
        bottom: selection.rect.bottom - delta,
        left: selection.rect.left,
      };
      setLiveRect((prev) =>
        prev && prev.top === next.top && prev.bottom === next.bottom && prev.left === next.left
          ? prev
          : next,
      );
    };
    const remeasure = () => {
      if (frame) return;
      frame = requestAnimationFrame(measure);
    };
    document.addEventListener('scroll', remeasure, { capture: true, passive: true });
    return () => {
      if (frame) cancelAnimationFrame(frame);
      document.removeEventListener('scroll', remeasure, { capture: true } as EventListenerOptions);
    };
  }, [isExpanded, selection.rect]);

  // Measures after useAutoResize above has sized the textarea for this text:
  // both are layout effects and run in declaration order. Measured before the
  // resize, a paste or a dictated sentence leaves the form placed for its old
  // height, pushing the buttons off the bottom of the viewport.
  useLayoutEffect(() => {
    const node = formRef.current;
    if (!node) return;

    const nextSize = {
      height: Math.ceil(node.getBoundingClientRect().height),
      width: Math.ceil(node.getBoundingClientRect().width),
    };

    setFormSize((current) =>
      current?.height === nextSize.height && current?.width === nextSize.width ? current : nextSize,
    );
  }, [isExpanded, showTemplates, text, selectionKey]);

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
  const left = clamp(
    anchorRect.left,
    viewportPadding,
    Math.max(viewportPadding, viewportWidth - formWidth - viewportPadding),
  );
  // Hide (do not unmount) while the selection is scrolled out of view; it
  // reappears when the text scrolls back in.
  const anchorOffscreen = anchorRect.bottom < 0 || anchorRect.top > viewportHeight;

  const style: React.CSSProperties = {
    position: 'fixed',
    left: `${left}px`,
    top: `${top}px`,
    maxHeight: `${Math.max(0, viewportHeight - viewportPadding * 2)}px`,
    zIndex: 50,
    visibility: anchorOffscreen ? 'hidden' : undefined,
  };

  const handleSubmit = () => {
    if (!text.trim() || text.length > COMMENT_MAX_LENGTH) return;
    onSubmit(
      selection.text,
      text.trim(),
      selection.contextBefore,
      selection.contextAfter,
      selection.offset,
    );
    setText('');
    setPrefillPristine(false);
    setIsExpanded(false);
    setShowTemplates(false);
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      handleSubmit();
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
  const focusOwedRef = useRef(false);
  useEffect(() => {
    const cameBack = wasHiddenRef.current && !hidden;
    wasHiddenRef.current = hidden;
    if (!isExpanded) {
      focusOwedRef.current = false;
      return;
    }
    if (cameBack) {
      if (overlayOpen) focusOwedRef.current = true;
      else inputRef.current?.focus();
      return;
    }
    if (focusOwedRef.current && !overlayOpen && !hidden) {
      focusOwedRef.current = false;
      const active = document.activeElement;
      if (!active || active === document.body) inputRef.current?.focus();
    }
  }, [hidden, isExpanded, overlayOpen]);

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

  if (!isExpanded) {
    // With the formatting cluster on the pill, every template folds into the
    // overflow so the pill stays short.
    const pillTemplates = editTools ? [] : TEMPLATES.slice(0, 2);
    const menuTemplates = editTools ? TEMPLATES : TEMPLATES.slice(2);
    const fmt = editTools?.getState();
    const menuClass = `absolute z-10 py-1 bg-surface-raised border border-border rounded-lg shadow-lg ${
      showAbove ? 'bottom-full mb-1.5' : 'top-full mt-1.5'
    }`;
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
        {showBlockMenu && editTools && (
          <div data-block-menu className={`${menuClass} right-0 min-w-44`} role="menu">
            {BLOCK_MENU.map((kind) => (
              <button
                key={kind}
                role="menuitemradio"
                aria-checked={fmt?.block === kind}
                onMouseDown={keepFocus}
                onClick={() => runFormat(kind)}
                className={`flex w-full items-center justify-between gap-4 px-3 py-1.5 text-xs transition-colors ${
                  fmt?.block === kind
                    ? 'bg-tint-primary text-primary-text font-medium'
                    : 'text-content-secondary hover:bg-tint hover:text-content'
                }`}
              >
                {BLOCK_LABEL[kind]}
                <span className="text-[10px] font-mono text-content-muted">
                  {modLabel}+{BLOCK_SHORTCUT[kind]}
                </span>
              </button>
            ))}
          </div>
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
                className={`${toolClass(fmt.block !== 'text')} font-medium whitespace-nowrap`}
              >
                {BLOCK_LABEL[fmt.block]}{' '}
                <span className="text-[9px] text-content-muted">&#9660;</span>
              </button>
            </>
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      ref={formRef}
      style={surfaceStyle}
      aria-hidden={hidden || undefined}
      data-comment-form
      className="w-80 bg-surface-raised rounded-xl shadow-xl border border-border overflow-x-hidden overflow-y-auto"
    >
      {/* Anchor preview */}
      <div className="px-3 pt-3 pb-2 border-b border-border-subtle bg-surface-secondary">
        <p className="text-xs text-content-secondary mb-1">Commenting on:</p>
        <p className="text-xs font-mono text-comment-anchor-text bg-comment-anchor-bg rounded px-2 py-1 truncate border border-comment-anchor-border">
          &ldquo;{selection.text}&rdquo;
        </p>
      </div>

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
      <div className="p-3">
        <textarea
          ref={inputRef}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setPrefillPristine(false);
          }}
          onKeyDown={handleKeyDown}
          placeholder="Add your comment..."
          rows={1}
          maxLength={COMMENT_MAX_LENGTH}
          className="w-full text-sm border border-border-subtle rounded-lg px-3 py-2 resize-none focus:outline-none focus:ring-2 focus:ring-primary focus:border-transparent placeholder:text-content-muted bg-surface text-content overflow-hidden"
        />
        {text.length > COMMENT_MAX_LENGTH * 0.8 && (
          <p
            className={`text-right text-xs mt-1 ${
              text.length >= COMMENT_MAX_LENGTH ? 'text-danger font-medium' : 'text-content-muted'
            }`}
          >
            {text.length}/{COMMENT_MAX_LENGTH}
          </p>
        )}
        <div className="flex items-center justify-between mt-2">
          <div className="flex items-center gap-2">
            <span className="text-xs text-content-muted">{modLabel}+Enter</span>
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
          </div>
          <div className="flex gap-2">
            <button
              onClick={onCancel}
              className="text-xs px-3 py-1.5 text-content-secondary hover:bg-tint rounded-md transition-colors"
            >
              Cancel
            </button>
            <button
              onClick={handleSubmit}
              disabled={!text.trim() || text.length > COMMENT_MAX_LENGTH}
              className="text-xs px-3 py-1.5 bg-primary text-on-primary rounded-md hover:bg-primary-hover transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
            >
              Comment
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
