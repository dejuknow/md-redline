import { useEffect, useState, type RefObject } from 'react';

/** The dialogs that are up, the last one opened on top. */
const open: RefObject<HTMLElement | null>[] = [];

/**
 * The keyboard in a dialog over the page: Escape closes it, Tab stays among its
 * buttons, and the focus goes back where it came from afterwards. With one over
 * another (the quit question), only the one on top has it.
 */
export function useModalKeys(panelRef: RefObject<HTMLElement | null>, onClose: () => void): void {
  useEffect(() => {
    open.push(panelRef);
    return () => void open.splice(open.indexOf(panelRef), 1);
  }, [panelRef]);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      // Handled: the one on top can be gone by now, with this one next to hear it.
      if (e.defaultPrevented || open.at(-1) !== panelRef) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if (e.key === 'Tab' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        // Not Ctrl+Tab, which switches document tabs in the desktop app. Every Tab, not just the ones at the ends: Safari's own skips buttons.
        const buttons = [
          ...(panelRef.current?.querySelectorAll<HTMLElement>('button:not(:disabled)') ?? []),
        ];
        if (buttons.length === 0) return;
        e.preventDefault();
        const at = buttons.indexOf(document.activeElement as HTMLElement);
        const next = e.shiftKey ? (at <= 0 ? buttons.length : at) - 1 : (at + 1) % buttons.length;
        buttons[next].focus();
      }
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [panelRef, onClose]);

  // Read while rendering, before the caller moves the focus to a button. Only
  // focus the reader can see goes back: a button they clicked would come out
  // of it holding a focus they never gave it.
  const [opener] = useState(() => {
    const el = document.activeElement;
    return el instanceof HTMLElement && el.matches(':focus-visible') ? el : null;
  });
  useEffect(
    () => () => {
      if (document.activeElement === document.body && opener?.isConnected) {
        opener.focus({ preventScroll: true });
      }
    },
    [opener],
  );
}
