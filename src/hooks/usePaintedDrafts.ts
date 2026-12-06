import { useRef } from 'react';
import type { DraftView } from './useDraftSession';
import type { DraftSelection } from '../lib/comment-drafts';

export interface PaintedDraft {
  id: string;
  selection: DraftSelection;
}

/** What the viewer needs to place a draft; typing in it changes none of this. */
function signatureOf(drafts: readonly PaintedDraft[]): string {
  return JSON.stringify(
    drafts.map((d) => [
      d.id,
      d.selection.text,
      d.selection.contextBefore,
      d.selection.contextAfter,
      d.selection.offset,
    ]),
  );
}

/**
 * The drafts the viewer should paint: placeable ones (not stale, not open in
 * the composer, not already posted into unsaved content, where the draft would
 * paint over its own comment).
 *
 * The array keeps its identity until a painted draft's placement changes. The
 * viewer rebuilds the whole document when it receives a new array, and every
 * composer keystroke produces new views.
 */
export function usePaintedDrafts(views: readonly DraftView[]): readonly PaintedDraft[] {
  const ref = useRef<{ signature: string; drafts: readonly PaintedDraft[] } | null>(null);
  const next = views
    .filter((v) => v.stale === null && !v.editing && !v.waitingForSave)
    .map((v) => ({ id: v.draft.id, selection: v.draft.selection }));
  const signature = signatureOf(next);
  if (ref.current?.signature === signature) return ref.current.drafts;
  ref.current = { signature, drafts: next };
  return next;
}
