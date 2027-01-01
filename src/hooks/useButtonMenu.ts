import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useDismiss } from './useDismiss';

/**
 * A button that opens a menu of `role="menuitem"` buttons. It closes on a press
 * or focus outside it, and on Escape (`useDismiss`). Opened by keyboard, the
 * focus starts on the item marked `aria-current`, or the first, and moves with
 * the arrows, Home and End. Closed from inside the menu, it goes back to the
 * button.
 */
export function useButtonMenu() {
  const [open, setOpen] = useState(false);
  /** Goes on the element that holds the button and the menu. */
  const ref = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const byKeyboardRef = useRef(false);
  const close = useCallback(() => setOpen(false), []);
  const closeToButton = useCallback(() => {
    setOpen(false);
    if (menuRef.current?.contains(document.activeElement)) buttonRef.current?.focus();
  }, []);
  useDismiss(open, ref, close, { onEscape: closeToButton });

  const items = () =>
    Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []);
  useLayoutEffect(() => {
    if (!open || !byKeyboardRef.current) return;
    const all = items();
    (all.find((el) => el.hasAttribute('aria-current')) ?? all[0])?.focus();
  }, [open]);

  const onButtonClick = (e: React.MouseEvent) => {
    // A click with no press behind it came from Enter or Space.
    byKeyboardRef.current = e.detail === 0;
    setOpen((o) => !o);
  };
  const onMenuKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Tab') {
      // Not prevented: the focus moves on from the button.
      closeToButton();
      return;
    }
    const all = items();
    const at = all.indexOf(document.activeElement as HTMLButtonElement);
    let next: number;
    if (e.key === 'ArrowDown') next = (at + 1) % all.length;
    else if (e.key === 'ArrowUp') next = at <= 0 ? all.length - 1 : at - 1;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = all.length - 1;
    else return;
    e.preventDefault();
    all[next]?.focus();
  };

  return { open, close, closeToButton, ref, buttonRef, menuRef, onButtonClick, onMenuKeyDown };
}
