import { useCallback, useId, useLayoutEffect, useRef, useState } from 'react';
import { useDismiss } from '../hooks/useDismiss';
import { getPrimaryModifierLabel } from '../lib/platform';

export interface SplitOption {
  label: string;
  hint: string;
  /** As shown, e.g. `Cmd+Enter`. */
  keys: string;
  onPick: () => void;
}

interface Props {
  /** What the button does, and the same again as the menu's first entry. */
  main: SplitOption;
  /** What Shift adds to its keys. */
  shifted: SplitOption;
  /** Names the arrow and the menu. */
  menuLabel: string;
  size?: 'form' | 'card';
  disabled?: boolean;
}

/** Between the button and its menu, and the least between the menu and the window's edge. */
const GAP = 4;
const EDGE = 8;

const SIZES = {
  form: { main: 'px-3 py-1.5', arrow: 'px-1.5', ends: ['rounded-l-md', 'rounded-r-md'] },
  card: { main: 'px-2 py-0.5', arrow: 'px-1', ends: ['rounded-l', 'rounded-r'] },
};
const FILLED =
  'text-xs bg-primary text-on-primary hover:bg-primary-hover transition-colors disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40';

/**
 * A comment box's submit button with a second way to submit behind an arrow. The menu is a
 * popover in the browser's top layer: the margin's boxes are clipped at the page's edge, and
 * there it is not, while it stays inside its box in the document, so a press in it is none
 * outside the box, the comment popover or the drawer.
 */
export function SplitButton({ main, shifted, menuLabel, size = 'form', disabled = false }: Props) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const arrowRef = useRef<HTMLButtonElement>(null);
  /** Opened with the keyboard, and what had the focus then. */
  const openedRef = useRef<{ byKey: boolean; from: Element | null }>({ byKey: false, from: null });
  const id = useId();
  const options = [main, shifted];
  const look = SIZES[size];

  /** Closes the menu, with the focus back where it was unless it has moved on. */
  const close = useCallback(() => {
    setOpen(false);
    if (!menuRef.current?.contains(document.activeElement)) return;
    const { byKey, from } = openedRef.current;
    const back = byKey || !(from instanceof HTMLElement) ? arrowRef.current : from;
    back?.focus({ preventScroll: true });
  }, []);
  useDismiss(open, ref, close);

  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!open || !menu || !ref.current) return;
    menu.showPopover?.();
    const button = ref.current.getBoundingClientRect();
    const { offsetHeight: height, offsetWidth: width } = menu;
    const below = button.bottom + GAP;
    const above = button.top - GAP - height;
    const fitsBelow = below + height <= window.innerHeight - EDGE;
    const left = Math.min(button.right - width, window.innerWidth - EDGE - width);
    menu.style.top = `${fitsBelow || above < EDGE ? below : above}px`;
    menu.style.left = `${Math.max(EDGE, left)}px`;
    const first = menu.querySelector<HTMLElement>('[role="menuitem"]');
    (openedRef.current.byKey ? first : menu)?.focus({ preventScroll: true });
    // It is placed once, and the box it belongs to moves with the text.
    document.addEventListener('scroll', close, { capture: true, passive: true });
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('scroll', close, { capture: true });
      window.removeEventListener('resize', close);
    };
  }, [open, close]);

  const pick = (option: SplitOption) => {
    close();
    option.onPick();
  };

  const onMenuKeyDown = (e: React.KeyboardEvent) => {
    // The page's own keys are not for what is behind an open menu.
    if (!e.metaKey && !e.ctrlKey && !e.altKey) e.stopPropagation();
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      // As in the box, whichever entry has the focus, and there the page leaves it alone.
      e.preventDefault();
      e.stopPropagation();
      pick(e.shiftKey ? shifted : main);
      return;
    }
    if (e.key === 'Tab') {
      e.preventDefault();
      close();
      return;
    }
    const items = [...(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
    const at = items.indexOf(document.activeElement as HTMLElement);
    const next = {
      ArrowDown: (at + 1) % items.length,
      ArrowUp: (at <= 0 ? items.length : at) - 1,
      Home: 0,
      End: items.length - 1,
    }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    items[next]?.focus();
  };

  const toggle = (byKey: boolean) => {
    if (open) return close();
    openedRef.current = { byKey, from: document.activeElement };
    setOpen(true);
  };

  return (
    <div ref={ref} data-split-button className="inline-flex shrink-0">
      <button
        type="button"
        onClick={main.onPick}
        disabled={disabled}
        className={`${FILLED} ${look.main} ${look.ends[0]}`}
      >
        {main.label}
      </button>
      <button
        ref={arrowRef}
        type="button"
        // The box keeps its caret while the mouse opens the menu, and has it back after.
        onMouseDown={(e) => e.preventDefault()}
        onClick={(e) => toggle(e.detail === 0)}
        onKeyDown={(e) => {
          if (e.key !== 'ArrowDown' || open) return;
          e.preventDefault();
          e.stopPropagation();
          toggle(true);
        }}
        disabled={disabled}
        aria-label={menuLabel}
        aria-haspopup="menu"
        aria-expanded={open}
        className={`${FILLED} ${look.arrow} ${look.ends[1]} flex items-center border-l border-on-primary/40`}
      >
        <svg
          className="w-3 h-3"
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
          strokeWidth={2.5}
          aria-hidden="true"
        >
          <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
        </svg>
      </button>
      {open && (
        <div
          ref={menuRef}
          popover="manual"
          role="menu"
          aria-label={menuLabel}
          tabIndex={-1}
          onKeyDown={onMenuKeyDown}
          onMouseDown={(e) => e.preventDefault()}
          className="fixed inset-auto m-0 w-[262px] max-w-[calc(100vw-16px)] rounded-lg border border-border bg-surface-raised text-content shadow-lg p-0 py-1 overflow-hidden focus:outline-none"
        >
          {options.map((option, i) => (
            <button
              key={option.label}
              type="button"
              role="menuitem"
              tabIndex={-1}
              aria-label={option.label}
              aria-describedby={`${id}-${i}`}
              onClick={() => pick(option)}
              className="block w-full px-3 py-1.5 text-left text-xs transition-colors hover:bg-tint focus:bg-tint focus:outline-none"
            >
              <span className="flex items-baseline justify-between gap-2">
                <span>{option.label}</span>
                <span className="text-content-secondary">{option.keys}</span>
              </span>
              <span id={`${id}-${i}`} className="mt-0.5 block text-content-secondary">
                {option.hint}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** The submit button of a comment box whose file is in a review with a Send of its own. */
export function SubmitOrSendNow({
  label,
  onSubmit,
  ...rest
}: Pick<Props, 'menuLabel' | 'size' | 'disabled'> & {
  label: string;
  onSubmit: (now: boolean) => void;
}) {
  const mod = getPrimaryModifierLabel();
  return (
    <SplitButton
      {...rest}
      main={{
        label,
        hint: 'Goes along when you send the rest',
        keys: `${mod}+Enter`,
        onPick: () => onSubmit(false),
      }}
      shifted={{
        label: 'Send now',
        hint: 'The agent gets just this one',
        keys: `${mod}+Shift+Enter`,
        onPick: () => onSubmit(true),
      }}
    />
  );
}
