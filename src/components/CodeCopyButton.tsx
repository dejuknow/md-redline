import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { copyText } from '../lib/clipboard';

/** Grace for the pointer crossing the gap between a code block and the button. */
const HIDE_DELAY_MS = 150;
/** How long "Copied" stays before the button goes back to its icon. */
const FEEDBACK_MS = 1500;
/** Inset from the block's top-right corner. */
const INSET = 6;
/**
 * Where the button pins, below the scroller's top, while a tall block's top is
 * scrolled away: clear of the section breadcrumb, which floats over that edge
 * (top-2, h-7, so 36px) and can reach the column's right side.
 */
const PINNED_TOP = 42;

type Feedback = 'copied' | 'failed' | null;

interface Position {
  top: number;
  right: number;
}

/**
 * The code block an event landed in, if it is one that can be copied:
 * a fenced or indented block in the rendered document. Not one in the rendered
 * diff, whose text mixes the removed and added sides.
 */
export function codeBlockOf(
  target: EventTarget | null,
  container: HTMLElement,
): HTMLElement | null {
  if (!(target instanceof Element)) return null;
  const pre = target.closest<HTMLElement>('pre');
  if (!pre || !container.contains(pre)) return null;
  if (!pre.querySelector(':scope > code')) return null;
  if (pre.closest('[data-diff-view]')) return null;
  return pre;
}

/**
 * The text a code block shows, as the reader would paste it. Comment
 * highlights wrap the text in marks without adding any, so the code element's
 * text is the source; the renderer ends every block with a newline the fence
 * did not have.
 */
export function codeBlockText(pre: Element): string {
  const code = pre.querySelector(':scope > code');
  const text = code?.textContent ?? '';
  return text.endsWith('\n') ? text.slice(0, -1) : text;
}

/**
 * A copy button in the top-right corner of the code block under the pointer.
 *
 * One floating button for the whole document rather than one per block: the
 * viewer rebuilds its HTML on every highlight pass, and the comment anchors are
 * text offsets into that HTML, so a button inside each block would add text to
 * what the reader selects and what the anchors count. This one lives in a
 * portal, outside the prose, and only reads the block it sits over.
 *
 * It follows the block while the document scrolls, and stays pinned below the
 * scroller's top edge while a tall block's top is scrolled out of view.
 */
export function CodeCopyButton({ containerRef }: { containerRef: RefObject<HTMLElement | null> }) {
  const [block, setBlock] = useState<HTMLElement | null>(null);
  const [position, setPosition] = useState<Position | null>(null);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const pointer = useRef<{ x: number; y: number } | null>(null);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const feedbackTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const cancelHide = useCallback(() => {
    if (hideTimer.current !== undefined) clearTimeout(hideTimer.current);
    hideTimer.current = undefined;
  }, []);
  const scheduleHide = useCallback(() => {
    cancelHide();
    hideTimer.current = setTimeout(() => {
      hideTimer.current = undefined;
      setBlock(null);
    }, HIDE_DELAY_MS);
  }, [cancelHide]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const onMouseOver = (e: MouseEvent) => {
      pointer.current = { x: e.clientX, y: e.clientY };
      // Not during a drag: a selection released over the button would end on
      // something outside the document, and no composer would open for it.
      if (e.buttons !== 0) return;
      const pre = codeBlockOf(e.target, container);
      if (!pre) return;
      cancelHide();
      setBlock(pre);
    };
    const onMouseMove = (e: MouseEvent) => {
      pointer.current = { x: e.clientX, y: e.clientY };
    };
    const onMouseDown = () => {
      cancelHide();
      setBlock(null);
    };
    const onMouseOut = (e: MouseEvent) => {
      const pre = codeBlockOf(e.target, container);
      if (!pre) return;
      const to = e.relatedTarget;
      // Moving within the block (onto a highlight inside it) is not leaving it.
      if (to instanceof Node && pre.contains(to)) return;
      if (to instanceof Node && buttonRef.current?.contains(to)) return;
      scheduleHide();
    };
    container.addEventListener('mouseover', onMouseOver);
    container.addEventListener('mouseout', onMouseOut);
    container.addEventListener('mousemove', onMouseMove);
    container.addEventListener('mousedown', onMouseDown);
    return () => {
      container.removeEventListener('mouseover', onMouseOver);
      container.removeEventListener('mouseout', onMouseOut);
      container.removeEventListener('mousemove', onMouseMove);
      container.removeEventListener('mousedown', onMouseDown);
    };
  }, [containerRef, cancelHide, scheduleHide]);

  // A new block starts without the last one's "Copied".
  useEffect(() => setFeedback(null), [block]);

  useEffect(
    () => () => {
      cancelHide();
      if (feedbackTimer.current !== undefined) clearTimeout(feedbackTimer.current);
    },
    [cancelHide],
  );

  // Follow the block: scrolling, a resize, and the viewer replacing its HTML
  // (a highlight pass, an agent edit, another file) all move or remove it.
  useLayoutEffect(() => {
    if (!block) {
      setPosition(null);
      return;
    }
    let frame = 0;
    const place = () => {
      frame = 0;
      if (!block.isConnected) {
        // The viewer rebuilt its HTML under a still pointer: carry on with
        // the block now under it, if any, rather than wait for a mouse move.
        const container = containerRef.current;
        const at = pointer.current;
        const under =
          container && at && typeof document.elementsFromPoint === 'function'
            ? document
                .elementsFromPoint(at.x, at.y)
                .map((el) => codeBlockOf(el, container))
                .find((pre) => pre != null)
            : null;
        setBlock(under ?? null);
        return;
      }
      const rect = block.getBoundingClientRect();
      const scroller = block.closest<HTMLElement>('.overflow-y-auto');
      const floor = scroller ? scroller.getBoundingClientRect().top : 0;
      const height = buttonRef.current?.offsetHeight ?? 24;
      // Pinned below the scroller's top while the block's own top is above
      // that line, and never past the block's bottom.
      const top = Math.min(
        Math.max(rect.top + INSET, floor + PINNED_TOP),
        rect.bottom - height - INSET,
      );
      if (rect.bottom - height - INSET < floor + PINNED_TOP) {
        setPosition(null);
        return;
      }
      setPosition({ top, right: window.innerWidth - rect.right + INSET });
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(place);
    };
    place();
    window.addEventListener('scroll', schedule, true);
    window.addEventListener('resize', schedule);
    const observer = new MutationObserver(schedule);
    const container = containerRef.current;
    if (container) observer.observe(container, { childList: true, subtree: true });
    return () => {
      if (frame) cancelAnimationFrame(frame);
      window.removeEventListener('scroll', schedule, true);
      window.removeEventListener('resize', schedule);
      observer.disconnect();
    };
  }, [block, containerRef]);

  const handleCopy = useCallback(async () => {
    if (!block) return;
    const ok = await copyText(codeBlockText(block));
    setFeedback(ok ? 'copied' : 'failed');
    if (feedbackTimer.current !== undefined) clearTimeout(feedbackTimer.current);
    feedbackTimer.current = setTimeout(() => {
      feedbackTimer.current = undefined;
      setFeedback(null);
    }, FEEDBACK_MS);
  }, [block]);

  if (!block || !position) return null;
  const label = feedback === 'copied' ? 'Copied' : feedback === 'failed' ? 'Copy failed' : null;
  return createPortal(
    <button
      ref={buttonRef}
      type="button"
      data-testid="code-copy-button"
      // Clicking here must not count as a click away from the reader's
      // selection, or end a drag that would open the comment composer.
      data-preserve-selection
      aria-label={label ?? 'Copy code'}
      title={label ? undefined : 'Copy code'}
      onMouseDown={(e) => e.preventDefault()}
      onMouseEnter={cancelHide}
      onMouseLeave={(e) => {
        if (e.relatedTarget instanceof Node && block.contains(e.relatedTarget)) return;
        scheduleHide();
      }}
      onClick={handleCopy}
      style={{ position: 'fixed', top: position.top, right: position.right }}
      className={`z-30 flex items-center gap-1 h-6 px-1.5 rounded-md border border-border bg-surface-raised shadow-sm text-[11.5px] leading-none font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${
        feedback === 'failed'
          ? 'text-danger'
          : feedback === 'copied'
            ? 'text-content-secondary'
            : 'text-content-muted hover:text-content hover:bg-tint'
      }`}
    >
      {feedback === 'copied' ? <CheckIcon /> : <CopyIcon />}
      {label && <span>{label}</span>}
    </button>,
    document.body,
  );
}

const iconProps = {
  width: 13,
  height: 13,
  viewBox: '0 0 16 16',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.5,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
  className: 'shrink-0',
  'aria-hidden': true,
} as const;

function CopyIcon() {
  return (
    <svg {...iconProps}>
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
      <path d="M10.5 3.5v-.5a1.5 1.5 0 00-1.5-1.5H4A1.5 1.5 0 002.5 3v5A1.5 1.5 0 004 9.5h.5" />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg {...iconProps}>
      <path d="M3 8.5l3 3 7-7" />
    </svg>
  );
}
