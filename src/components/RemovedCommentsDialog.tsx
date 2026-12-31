import { useEffect, useId, useRef } from 'react';
import { useModalKeys } from '../hooks/useModalKeys';
import { timeAgo } from '../lib/time-ago';
import type { MdComment } from '../types';
import { AuthorMark } from './AuthorMark';
import { SECONDARY_ACTION } from './ReviewRow';

interface Props {
  fileName: string;
  /** Latest removal first. */
  comments: readonly MdComment[];
  onPutBack: (id: string) => void;
  onClose: () => void;
}

/**
 * The comments that someone else's save took out of the file before they were handed
 * off, each with a way back into it. An agent takes a comment out once it has handled
 * it, so these are the reader's to judge: nothing goes back by itself.
 */
export function RemovedCommentsDialog({ fileName, comments, onPutBack, onClose }: Props) {
  const titleId = useId();
  const introId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  useModalKeys(panelRef, onClose);
  // Also once a row is gone, and the focus with it.
  useEffect(() => {
    if (!panelRef.current?.contains(document.activeElement)) panelRef.current?.focus();
  }, [comments.length]);

  return (
    <div
      data-overlay
      className="fixed inset-0 z-[100] flex items-center justify-center"
      onClick={onClose}
    >
      <div className="absolute inset-0 bg-black/40 overlay-backdrop-enter" />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={introId}
        tabIndex={-1}
        className="relative w-full max-w-lg mx-4 bg-surface-raised rounded-xl shadow-2xl border border-border overflow-hidden overlay-panel-enter focus:outline-none"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-5 py-3 border-b border-border">
          <h2 id={titleId} className="text-sm font-semibold text-content">
            Removed comments
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="rounded text-content-muted hover:text-content transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
          >
            <svg
              className="w-4 h-4"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={2}
            >
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>
        <div className="max-h-[70vh] overflow-y-auto">
          <p id={introId} className="px-5 pt-3 pb-1 text-xs text-content-secondary">
            Taken out of {fileName} by another program before you handed them off. They are kept
            here for a week.
          </p>
          <ul className="px-5 pb-2 divide-y divide-border-subtle">
            {comments.map((c) => (
              <RemovedComment key={c.id} comment={c} onPutBack={() => onPutBack(c.id)} />
            ))}
          </ul>
        </div>
      </div>
    </div>
  );
}

function RemovedComment({ comment, onPutBack }: { comment: MdComment; onPutBack: () => void }) {
  const wordsId = useId();
  const when = timeAgo(comment.timestamp);
  const replies = comment.replies?.length ?? 0;
  return (
    <li data-removed-comment={comment.id} className="flex items-start gap-4 py-3">
      <div className="min-w-0 flex-1">
        {comment.anchor && (
          <p className="truncate text-xs text-content-muted">&ldquo;{comment.anchor}&rdquo;</p>
        )}
        <p id={wordsId} className="mt-0.5 text-[13px] text-content whitespace-pre-wrap break-words">
          {comment.text}
        </p>
        <p className="mt-1 flex items-center gap-1.5 text-xs text-content-muted">
          <AuthorMark author={comment.author} agent={comment.agentInitiated === true} size="sm" />
          <span className="min-w-0 truncate">
            {[
              comment.author,
              when,
              replies > 0 && `${replies} ${replies === 1 ? 'reply' : 'replies'}`,
            ]
              .filter(Boolean)
              .join(' \u00b7 ')}
          </span>
        </p>
      </div>
      <button
        type="button"
        aria-describedby={wordsId}
        className={`${SECONDARY_ACTION} shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40`}
        onClick={onPutBack}
      >
        Put it back
      </button>
    </li>
  );
}
