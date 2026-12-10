import { useEffect, useState } from 'react';

/** A file usually loads in a few milliseconds; "Loading..." shown for that
 * long reads as a flicker, so it waits this long first. */
export const PAGE_LOADING_DELAY_MS = 300;

const NOTICE_BUTTON =
  'h-[22px] shrink-0 px-1.5 rounded-md text-primary-text font-medium hover:bg-tint-primary transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40';

export type EditConflictKind = 'edit' | 'read' | 'gone' | 'deleted';

const CONFLICT_COPY: Record<EditConflictKind, { line: string; title: string }> = {
  edit: {
    line: 'Changed on disk while you were editing',
    title: 'The file changed on disk while you were editing. Your edits are not saved.',
  },
  // Only comment work is unsaved. It is never written over the newer version:
  // taking that version in brings a new comment back as a draft. Shown only
  // when taking it in at once failed.
  read: {
    line: 'Changed on disk before your comment saved',
    title:
      'The file changed on disk before your comment saved. Use the file on disk to take the new version; a new comment comes back as a draft.',
  },
  gone: {
    line: 'Deleted on disk while you were editing',
    title:
      'The file was deleted or moved on disk. Keep my edits saves it again; Discard and close drops them.',
  },
  // Deleted with nothing unsaved: nothing is lost, but the tab no longer
  // shows a file that exists.
  deleted: {
    line: 'Deleted on disk',
    title: 'The file was deleted or moved on disk. Restore file saves this text to it again.',
  },
};

/** The notice's buttons per kind: keep the tab's text, take the disk's, or drop the tab. */
const CONFLICT_ACTIONS: Record<
  EditConflictKind,
  { keep?: string; take?: string; discard?: string }
> = {
  edit: { keep: 'Keep my edits', take: 'Use the file on disk' },
  read: { take: 'Use the file on disk' },
  gone: { keep: 'Keep my edits', discard: 'Discard and close' },
  deleted: { keep: 'Restore file', discard: 'Close tab' },
};

export interface PageNoticeProps {
  /**
   * The file changed on disk while the reader's edits were not on it yet:
   * typing in edit mode, a comment in reading mode, or the file was deleted
   * (`deleted` when the tab had nothing unsaved). The notice then offers the
   * choices in place of the error line.
   */
  editConflict?: EditConflictKind | null;
  onKeepEdits?(): void;
  onTakeDisk?(): void;
  /** A deleted file: close the tab, dropping any edits. */
  onDiscard?(): void;
  error: string | null;
  errorKind: 'access-denied' | 'generic' | null;
  /**
   * True when the document area is showing the permission card, which is the
   * usual access-denied case. The notice then says nothing about it. It still
   * reports a refusal the card declines to take over, which is a tab that kept
   * its content through a failed reload.
   */
  accessRequestShown: boolean;
  /**
   * True when the document area is showing the load-error card, which owns a
   * failed first load. The notice then keeps quiet about the error; it still
   * reports one on a tab that kept its content through a failed reload.
   */
  loadErrorShown?: boolean;
  onTrustFolder(): void;
  isLoading: boolean;
}

/**
 * A thin line at the top of the page card for what the page cannot say for
 * itself: a load error, lost access to a file still on screen (with its Allow
 * button), or a slow first load. It shows nothing when there is nothing to say.
 */
export function PageNotice({
  editConflict = null,
  onKeepEdits,
  onTakeDisk,
  onDiscard,
  error,
  errorKind,
  accessRequestShown,
  loadErrorShown = false,
  onTrustFolder,
  isLoading,
}: PageNoticeProps) {
  const [loadingIsSlow, setLoadingIsSlow] = useState(false);
  useEffect(() => {
    if (!isLoading) {
      setLoadingIsSlow(false);
      return;
    }
    const timer = window.setTimeout(() => setLoadingIsSlow(true), PAGE_LOADING_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [isLoading]);

  const showLostAccess = errorKind === 'access-denied' && !accessRequestShown;
  const genericError =
    errorKind !== 'access-denied' && !loadErrorShown && !editConflict ? error : null;
  const showLoading = isLoading && loadingIsSlow;
  const hasNotice = showLostAccess || !!genericError || showLoading || !!editConflict;

  // The live region stays mounted, empty, so a notice appearing in it is
  // announced; one mounted with its text already inside often is not.
  return (
    <div role="status" className="contents">
      {hasNotice && (
        <div
          data-page-notices
          className="h-8 shrink-0 min-w-0 flex items-center gap-3 px-3 border-b border-border-subtle bg-surface-secondary text-[12px] text-content-muted"
        >
          {genericError && (
            <span className="min-w-0 truncate text-danger font-medium" title={genericError}>
              {genericError}
            </span>
          )}
          {editConflict && (
            <span data-testid="edit-conflict" className="min-w-0 flex items-center gap-1.5">
              <span
                className="min-w-0 truncate text-danger font-medium"
                title={CONFLICT_COPY[editConflict].title}
              >
                {CONFLICT_COPY[editConflict].line}
              </span>
              {CONFLICT_ACTIONS[editConflict].keep && (
                <button type="button" onClick={onKeepEdits} className={NOTICE_BUTTON}>
                  {CONFLICT_ACTIONS[editConflict].keep}
                </button>
              )}
              {CONFLICT_ACTIONS[editConflict].take && (
                <button type="button" onClick={onTakeDisk} className={NOTICE_BUTTON}>
                  {CONFLICT_ACTIONS[editConflict].take}
                </button>
              )}
              {CONFLICT_ACTIONS[editConflict].discard && (
                <button type="button" onClick={onDiscard} className={NOTICE_BUTTON}>
                  {CONFLICT_ACTIONS[editConflict].discard}
                </button>
              )}
            </span>
          )}
          {showLostAccess && (
            <span className="min-w-0 flex items-center gap-1.5 text-content-secondary">
              <span className="min-w-0 truncate" title="Lost access to this file’s folder">
                Lost access to this file&rsquo;s folder
              </span>
              <button
                type="button"
                onClick={onTrustFolder}
                data-testid="toolbar-allow-access"
                className={NOTICE_BUTTON}
              >
                Allow&hellip;
              </button>
            </span>
          )}
          {showLoading && <span className="shrink-0">Loading...</span>}
        </div>
      )}
    </div>
  );
}
