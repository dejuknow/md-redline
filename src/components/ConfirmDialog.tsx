import { useEffect, useId, useRef, useState } from 'react';
import { ActionButton } from './ActionButton';

/**
 * A question over the page: backdrop, title, message, and the buttons it is
 * given. Escape and a click outside cancel. The caller focuses a button; Tab
 * stays among them, and the focus goes back where it came from afterwards.
 */
export function AlertDialog({
  title,
  message,
  wide = false,
  onCancel,
  children,
}: {
  title: string;
  message: string;
  /** Room for three buttons on one line. */
  wide?: boolean;
  onCancel: () => void;
  children: React.ReactNode;
}) {
  const titleId = useId();
  const messageId = useId();
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCancel();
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
  }, [onCancel]);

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

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center" onClick={onCancel}>
      {/* Backdrop */}
      <div className="absolute inset-0 bg-black/40 overlay-backdrop-enter" />

      {/* Dialog */}
      {/* The role also tells App's Escape handling that the key is this
          dialog's to use, so cancelling keeps a comment draft (#100). */}
      <div
        ref={panelRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={messageId}
        className={`relative w-full ${wide ? 'max-w-[440px]' : 'max-w-sm'} bg-surface-raised rounded-xl shadow-2xl border border-border p-5 overlay-panel-enter`}
        onClick={(e) => e.stopPropagation()}
      >
        <h3 id={titleId} className="text-sm font-semibold text-content mb-1">
          {title}
        </h3>
        <p id={messageId} className="text-xs text-content-secondary mb-5">
          {message}
        </p>

        <div className="flex flex-wrap justify-end gap-2">{children}</div>
      </div>
    </div>
  );
}

interface Props {
  open: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Focus Cancel on open, when confirming loses something (Enter keeps it). */
  focusCancel?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmDialog({
  open,
  title,
  message,
  confirmLabel = 'Delete',
  cancelLabel = 'Cancel',
  focusCancel = false,
  onConfirm,
  onCancel,
}: Props) {
  const confirmRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (open) (focusCancel ? cancelRef : confirmRef).current?.focus();
  }, [open, focusCancel]);

  if (!open) return null;

  return (
    <AlertDialog title={title} message={message} onCancel={onCancel}>
      <ActionButton ref={cancelRef} size="sm" intent="neutral" onClick={onCancel}>
        {cancelLabel}
      </ActionButton>
      <ActionButton ref={confirmRef} size="sm" intent="danger" onClick={onConfirm}>
        {confirmLabel}
      </ActionButton>
    </AlertDialog>
  );
}
