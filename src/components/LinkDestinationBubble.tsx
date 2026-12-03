import { useEffect, useState, type RefObject } from 'react';
import { describeLink, type LinkDestination } from '../lib/link-destination';
import { isDesktopApp } from '../lib/desktop';

/** Long enough that a pointer crossing the page on its way elsewhere does not flash it. */
const HOVER_DELAY_MS = 120;

interface Shown {
  anchor: Element;
  destination: LinkDestination;
}

/**
 * Where the link under the pointer, or the one focused from the keyboard, goes:
 * a small label pinned to the document pane's bottom-left corner, as a browser
 * shows it. Pinned rather than beside the link so it never covers the text
 * around it, which is what the reader selects and comments on.
 *
 * Listens on the prose column, which holds both the document and the rendered
 * diff, so neither viewer needs wiring. Mounted and unmounted with that column.
 */
export function LinkDestinationBubble({
  containerRef,
  homeDir,
}: {
  containerRef: RefObject<HTMLElement | null>;
  homeDir: string;
}) {
  // Kept apart so pointing at a link and leaving it again hands the label
  // back to the link focused from the keyboard. Hover wins while it lasts.
  const [hovered, setHovered] = useState<Shown | null>(null);
  const [focused, setFocused] = useState<Shown | null>(null);
  const shown = hovered ?? focused;

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const desktop = isDesktopApp();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cancel = () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    };
    const anchorOf = (target: EventTarget | null): Element | null =>
      target instanceof Element ? target.closest('a[href]') : null;
    const describe = (anchor: Element): Shown | null => {
      const destination = describeLink(anchor, { desktop, homeDir });
      return destination ? { anchor, destination } : null;
    };

    const onMouseOver = (e: MouseEvent) => {
      // A drag selecting text passes over links; naming each is noise. Also
      // drops a hover queued just before the drag began outside the column.
      if (e.buttons !== 0) {
        cancel();
        return;
      }
      const anchor = anchorOf(e.target);
      if (!anchor) return;
      cancel();
      timer = setTimeout(() => {
        timer = undefined;
        // The viewer may have replaced its HTML while this waited.
        if (anchor.isConnected) setHovered(describe(anchor));
      }, HOVER_DELAY_MS);
    };
    const onMouseOut = (e: MouseEvent) => {
      const anchor = anchorOf(e.target);
      if (!anchor) return;
      // Moving between a link's own children (a highlight inside it) is not leaving it.
      if (e.relatedTarget instanceof Node && anchor.contains(e.relatedTarget)) return;
      cancel();
      setHovered(null);
    };
    const onFocusIn = (e: FocusEvent) => {
      const anchor = anchorOf(e.target);
      // Only keyboard focus: a click focuses the link too, and hover has it covered.
      if (!anchor || !matchesFocusVisible(anchor)) return;
      setFocused(describe(anchor));
    };
    const onFocusOut = () => setFocused(null);
    const onMouseDown = () => {
      cancel();
      setHovered(null);
      setFocused(null);
    };

    container.addEventListener('mouseover', onMouseOver);
    container.addEventListener('mouseout', onMouseOut);
    container.addEventListener('focusin', onFocusIn);
    container.addEventListener('focusout', onFocusOut);
    container.addEventListener('mousedown', onMouseDown);
    return () => {
      cancel();
      container.removeEventListener('mouseover', onMouseOver);
      container.removeEventListener('mouseout', onMouseOut);
      container.removeEventListener('focusin', onFocusIn);
      container.removeEventListener('focusout', onFocusOut);
      container.removeEventListener('mousedown', onMouseDown);
    };
  }, [containerRef, homeDir]);

  // The viewers replace their HTML wholesale (a highlight pass, an agent edit,
  // another file), which removes the link without a leave event. Escape hides
  // it too, without taking the key from anything else.
  useEffect(() => {
    const container = containerRef.current;
    if ((!hovered && !focused) || !container) return;
    const dropDetached = () => {
      if (hovered && !hovered.anchor.isConnected) setHovered(null);
      if (focused && !focused.anchor.isConnected) setFocused(null);
    };
    // Once now, for a replacement that landed before this effect ran.
    dropDetached();
    const observer = new MutationObserver(dropDetached);
    observer.observe(container, { childList: true, subtree: true });
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setHovered(null);
      setFocused(null);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      observer.disconnect();
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [hovered, focused, containerRef]);

  if (!shown) return null;
  const { kind, text, suffix, note } = shown.destination;
  return (
    <div
      data-testid="link-destination"
      // Visual only: screen readers get a local link's path from its own
      // aria-description, and a live region would announce every hover.
      aria-hidden="true"
      className="absolute left-2 bottom-2 z-20 flex items-center gap-1.5 max-w-[calc(100%-64px)] px-2.5 py-1.5 rounded-md border border-border bg-surface-raised shadow-sm text-[11.5px] leading-none font-medium text-content-secondary whitespace-nowrap overflow-hidden pointer-events-none"
    >
      {kind === 'web' ? <GlobeIcon /> : kind === 'file' ? <FileIcon /> : <LinkIcon />}
      <span className="min-w-0 overflow-hidden text-ellipsis">
        {text}
        {suffix && <span className="text-content-muted">{suffix}</span>}
      </span>
      {note && (
        <span className="shrink-0 pl-1.5 ml-0.5 border-l border-border font-normal text-content-muted">
          {note}
        </span>
      )}
    </div>
  );
}

function matchesFocusVisible(el: Element): boolean {
  try {
    return el.matches(':focus-visible');
  } catch {
    // An engine without the selector: treat focus as keyboard focus.
    return true;
  }
}

const iconProps = {
  width: 12,
  height: 12,
  viewBox: '0 0 16 16',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.5,
  className: 'shrink-0 text-content-muted',
  'aria-hidden': true,
} as const;

function GlobeIcon() {
  return (
    <svg {...iconProps}>
      <circle cx="8" cy="8" r="6.5" />
      <path d="M1.5 8h13M8 1.5c2 2 2.8 4 2.8 6.5S10 12.5 8 14.5M8 1.5C6 3.5 5.2 5.5 5.2 8S6 12.5 8 14.5" />
    </svg>
  );
}

function FileIcon() {
  return (
    <svg {...iconProps} strokeLinejoin="round">
      <path d="M4 1.5h5.5L13 5v9.5H4z" />
      <path d="M9.5 1.5V5H13" />
    </svg>
  );
}

function LinkIcon() {
  return (
    <svg {...iconProps} strokeLinecap="round">
      <path d="M6.5 9.5l3-3" />
      <path d="M7 4.5l1-1a2.8 2.8 0 014 4l-1 1M9 11.5l-1 1a2.8 2.8 0 01-4-4l1-1" />
    </svg>
  );
}
