import { TOAST_BG, TOAST_FG } from './Toast';

/**
 * Quiet persistent notice for a draft store that cannot write to disk. Same
 * inverted-surface treatment as the toast and the update pill, stacked above
 * them; it stays while the store is failing and goes once a write lands.
 */
export function DraftSaveNotice({ saveError }: { saveError: boolean }) {
  if (!saveError) return null;
  return (
    <div
      role="status"
      aria-live="polite"
      data-draft-save-notice
      className="fixed bottom-[calc(9rem+var(--review-dock-offset,0px))] right-4 z-50"
    >
      <div
        className="px-4 py-2.5 rounded-lg shadow-lg text-sm font-medium"
        style={{ background: TOAST_BG, color: TOAST_FG }}
      >
        Drafts aren&apos;t being saved. Retrying.
      </div>
    </div>
  );
}
