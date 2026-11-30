import { useCallback } from 'react';
import type { StoredDraft } from '../lib/comment-drafts';
import type { ShowToast } from './useToast';
import type { UndoEntry, UndoSlot } from './useUndoSlot';

interface Params {
  undoSlot: Pick<UndoSlot, 'offer' | 'take'>;
  /** Writes the removed record back (useDraftStore.restore). */
  restore: (d: StoredDraft) => void;
  showToast: ShowToast;
}

/**
 * The undo for a discarded draft: pass the result as the draft session's
 * `onDiscard`. It offers an entry in the shared undo slot and a toast with an
 * Undo action. `run` consumes the entry first, so the toast's Undo and Cmd+Z
 * cannot both bring the draft back.
 */
export function useDraftDiscardUndo({ undoSlot, restore, showToast }: Params) {
  const { offer, take } = undoSlot;
  return useCallback(
    (removed: StoredDraft) => {
      const entry: UndoEntry = {
        kind: 'draft-discard',
        what: 'draft',
        filePath: removed.file,
        run: () => {
          if (!take(entry)) return;
          restore(removed);
          showToast('Draft restored.', 'info');
        },
      };
      offer(entry);
      showToast('Draft discarded.', 'info', { label: 'Undo', onClick: entry.run });
    },
    [offer, take, restore, showToast],
  );
}
