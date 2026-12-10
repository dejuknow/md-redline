import { useEffect, useState } from 'react';
import { TOAST_BG, TOAST_FG } from './Toast';

export interface SaveFailure {
  path: string;
  message: string;
}

const ERROR_ICON = 'M12 9v3.75m9-.75a9 9 0 11-18 0 9 9 0 0118 0zm-9 3.75h.008v.008H12v-.008z';

const baseName = (path: string) => path.split(/[\\/]/).pop() || path;

/**
 * Persistent corner notice for edits a write could not put on disk. It floats
 * over the page like the toast and the draft notice, so the document never
 * moves, and stays until a write lands. The edits stay in their tabs; Retry
 * sends them again (so does the next edit).
 *
 * Dismissing hides it for the files failing now, so typing on into a file
 * that keeps failing does not bring it back each time. Another file failing,
 * or one failing again after a write landed, shows it again. The tab's dot
 * and the quit question still say the edits are not on disk.
 */
export function SaveFailedNotice({
  failures,
  onRetry,
}: {
  failures: SaveFailure[];
  onRetry: () => void;
}) {
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());
  const failingKey = failures.map((f) => f.path).join('\n');
  // A file whose write landed leaves the dismissed set: failing again later
  // is news.
  useEffect(() => {
    const failing = new Set(failingKey ? failingKey.split('\n') : []);
    setDismissed((prev) => {
      const kept = [...prev].filter((p) => failing.has(p));
      return kept.length === prev.size ? prev : new Set(kept);
    });
  }, [failingKey]);
  if (failures.length === 0 || failures.every((f) => dismissed.has(f.path))) return null;
  const one = failures.length === 1 ? failures[0] : null;
  const headline = one
    ? `Couldn't save ${baseName(one.path)}`
    : `Couldn't save ${failures.length} files`;
  const detail = one
    ? `${one.message.replace(/\.$/, '')}. Your edits are kept here.`
    : 'Your edits are kept here.';
  return (
    <div role="status" aria-live="polite" data-save-failed-notice className="max-w-sm">
      <div
        className="flex items-start gap-2 px-4 py-2.5 rounded-lg shadow-lg text-sm"
        style={{ background: TOAST_BG, color: TOAST_FG }}
        title={one ? one.path : failures.map((f) => f.path).join('\n')}
      >
        <svg
          className="w-4 h-4 mt-0.5 shrink-0"
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
          strokeWidth={2}
          style={{ color: '#ef4444' }}
          aria-hidden="true"
        >
          <path strokeLinecap="round" strokeLinejoin="round" d={ERROR_ICON} />
        </svg>
        <div className="min-w-0">
          <div className="font-medium truncate">{headline}</div>
          <div className="text-xs opacity-80">{detail}</div>
        </div>
        <button
          type="button"
          onClick={onRetry}
          className="ml-1 shrink-0 px-2 py-0.5 rounded text-xs font-semibold bg-current/10 hover:bg-current/20 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
        >
          Retry
        </button>
        <button
          type="button"
          onClick={() => setDismissed(new Set(failures.map((f) => f.path)))}
          className="ml-1 mt-0.5 shrink-0 opacity-70 hover:opacity-100 transition-opacity rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
          aria-label="Dismiss notification"
        >
          <svg
            className="w-3.5 h-3.5"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
            strokeWidth={2}
            aria-hidden="true"
          >
            <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
          </svg>
        </button>
      </div>
    </div>
  );
}
