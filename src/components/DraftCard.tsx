import { useAuthorColor } from '../contexts/AuthorColorsContext';
import type { DraftView } from '../hooks/useDraftSession';
import { isMeaningfulDraftText } from '../lib/comment-drafts';

export interface DraftCardProps {
  view: DraftView;
  /** The passage the draft is about. */
  quote: string;
  /**
   * Always show the quote: a list row, with no highlight beside it. A margin
   * card shows it only when there is no highlight to point at.
   */
  showQuote?: boolean;
  /** The longest comment the settings allow; past it Post stays off. */
  maxLength?: number;
  /** Resuming has to leave the raw view or the diff first; say so. */
  resumeInRendered?: boolean;
  onResume(id: string): void;
  onPost(id: string): void;
  onDiscard(id: string): void;
  onSelectNewText(id: string): void;
  onCancelRetarget(): void;
}

const SELECT_NEW_TEXT = 'Select new text to post this draft';
const WAITING_FOR_SAVE = 'Waiting for the file to save';

/** Why Post is off for this draft, or null when it can post. */
function postReason(view: DraftView, maxLength: number | undefined): string | null {
  const { draft } = view;
  if (view.stale !== null || draft.failed) return SELECT_NEW_TEXT;
  if (view.waitingForSave) return WAITING_FOR_SAVE;
  if (!isMeaningfulDraftText(draft.text, draft.prefillPristine)) return 'Write something to post';
  if (maxLength !== undefined && draft.text.length > maxLength) {
    return `Too long to post (limit ${maxLength})`;
  }
  return null;
}

/**
 * An unsent comment in the margin. Muted and dashed so it is never taken for
 * a posted one: a Draft label, the author byline (always shown), the start of
 * the text, and its two actions. Clicking the body reopens it in the composer.
 */
export function DraftCard({
  view,
  quote,
  showQuote: alwaysQuote = false,
  maxLength,
  resumeInRendered = false,
  onResume,
  onPost,
  onDiscard,
  onSelectNewText,
  onCancelRetarget,
}: DraftCardProps) {
  const { draft } = view;
  const authorColor = useAuthorColor(draft.author);
  const needsNewText = view.stale !== null || draft.failed;
  const reason = postReason(view, maxLength);
  // Only a draft with no highlight to point at needs its passage spelled out.
  const showQuote = alwaysQuote || needsNewText || view.retargeting;

  return (
    <div
      data-draft-card={draft.id}
      className="bg-surface border border-dashed border-border rounded-lg overflow-hidden"
    >
      <button
        type="button"
        aria-label={resumeInRendered ? 'Resume in rendered view' : 'Resume draft'}
        // Its post is waiting on a save: there is nothing to edit until then.
        disabled={view.waitingForSave}
        title={
          view.waitingForSave
            ? WAITING_FOR_SAVE
            : resumeInRendered
              ? 'Resume in rendered view'
              : undefined
        }
        onClick={() => onResume(draft.id)}
        className="block w-full text-left px-3 pt-2 pb-1 cursor-pointer hover:bg-tint transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-ring disabled:cursor-default disabled:hover:bg-transparent"
      >
        <span className="flex items-center gap-1.5 text-xs text-content-muted">
          <span className="font-medium uppercase tracking-wide text-[10px]">Draft</span>
          <span aria-hidden>&middot;</span>
          <span
            className="inline-block w-2.5 h-2.5 rounded-full shrink-0"
            style={{ backgroundColor: authorColor }}
          />
          <span className="truncate">{draft.author}</span>
        </span>
        {showQuote && (
          <span className="mt-1 block text-xs italic text-content-muted line-clamp-1 wrap-anywhere">
            {quote}
          </span>
        )}
        {view.retargeting ? (
          <span className="mt-1 block text-[13px] text-content-secondary">
            Select the text this draft is about
          </span>
        ) : (
          <span
            data-draft-card-text
            className="mt-1 block text-[13px] leading-snug text-content-secondary line-clamp-3 wrap-anywhere whitespace-pre-wrap"
          >
            {draft.text}
          </span>
        )}
      </button>
      <div className="px-3 pb-2 pt-1 flex items-center gap-3 text-xs">
        {view.retargeting ? (
          <button
            type="button"
            onClick={onCancelRetarget}
            className="text-content-secondary hover:text-content hover:underline"
          >
            Cancel
          </button>
        ) : (
          <>
            {needsNewText ? (
              <button
                type="button"
                onClick={() => onSelectNewText(draft.id)}
                className="font-medium text-primary hover:underline"
              >
                Select new text
              </button>
            ) : null}
            <button
              type="button"
              aria-label="Post draft"
              disabled={reason !== null}
              title={reason ?? undefined}
              onClick={() => onPost(draft.id)}
              className="font-medium text-primary hover:underline disabled:text-content-muted disabled:no-underline disabled:cursor-not-allowed"
            >
              Post
            </button>
            <button
              type="button"
              aria-label="Discard draft"
              onClick={() => onDiscard(draft.id)}
              className="text-content-secondary hover:text-content hover:underline"
            >
              Discard
            </button>
          </>
        )}
      </div>
    </div>
  );
}
