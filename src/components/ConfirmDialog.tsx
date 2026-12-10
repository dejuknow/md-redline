import { useEffect, useId, useRef } from 'react';
import { ActionButton } from './ActionButton';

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
  const titleId = useId();

  useEffect(() => {
    if (!open) return;
    (focusCancel ? cancelRef : confirmRef).current?.focus();
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCancel();
      }
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [open, onCancel, focusCancel]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center" onClick={onCancel}>
      {/* Backdrop */}
      <div className="absolute inset-0 bg-black/40 overlay-backdrop-enter" />

      {/* Dialog */}
      {/* The role also tells App's Escape handling that the key is this
          dialog's to use, so cancelling keeps a comment draft (#100). */}
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="relative w-full max-w-sm bg-surface-raised rounded-xl shadow-2xl border border-border p-5 overlay-panel-enter"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 id={titleId} className="text-sm font-semibold text-content mb-1">
          {title}
        </h3>
        <p className="text-xs text-content-secondary mb-5">{message}</p>

        <div className="flex justify-end gap-2">
          <ActionButton ref={cancelRef} size="sm" intent="neutral" onClick={onCancel}>
            {cancelLabel}
          </ActionButton>
          <ActionButton ref={confirmRef} size="sm" intent="danger" onClick={onConfirm}>
            {confirmLabel}
          </ActionButton>
        </div>
      </div>
    </div>
  );
}
