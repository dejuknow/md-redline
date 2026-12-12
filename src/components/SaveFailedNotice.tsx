import { TOAST_BG, TOAST_FG } from './Toast';

export interface SaveFailure {
  path: string;
  message: string;
  /**
   * What gets the edits on disk: `retry` sends them again; `reload` is for a
   * failure only reloading the page gets past (a reload drops the edits, so
   * App asks first); `none` waits on the reader's choice on the file's page.
   */
  action: 'retry' | 'reload' | 'none';
}

const ERROR_ICON = 'M12 9v3.75m9-.75a9 9 0 11-18 0 9 9 0 0118 0zm-9 3.75h.008v.008H12v-.008z';

const ACTION_BUTTON =
  'ml-1 shrink-0 px-2 py-0.5 rounded text-xs font-semibold bg-current/10 hover:bg-current/20 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40';

const baseName = (path: string) => path.split(/[\\/]/).pop() || path;

/**
 * Persistent corner notice for edits a write could not put on disk. It floats
 * over the page like the toast and the draft notice, so the document never
 * moves, and stays until a write lands. The edits stay in their tabs; Retry
 * sends them again (so does the next edit).
 *
 * Dismissing is App's to track (the toolbar's failed icon brings it back):
 * an empty list hides the notice. A failure sending again cannot fix gets no
 * Retry. One only a reload gets past gets Reload instead, and the notice says
 * the edits are kept only until then: App's reload asks before dropping them.
 */
export function SaveFailedNotice({
  failures,
  onRetry,
  onReload,
  onDismiss,
}: {
  failures: SaveFailure[];
  onRetry: () => void;
  onReload: () => void;
  onDismiss: () => void;
}) {
  // The live region stays mounted, empty, so a notice appearing in it is
  // announced; `contents` keeps it out of the corner stack's layout.
  return (
    <div role="status" aria-live="polite" className="contents">
      {failures.length > 0 && (
        <Notice failures={failures} onRetry={onRetry} onReload={onReload} onDismiss={onDismiss} />
      )}
    </div>
  );
}

function Notice({
  failures,
  onRetry,
  onReload,
  onDismiss,
}: {
  failures: SaveFailure[];
  onRetry: () => void;
  onReload: () => void;
  onDismiss: () => void;
}) {
  const one = failures.length === 1 ? failures[0] : null;
  const needsReload = failures.some((f) => f.action === 'reload');
  const kept = needsReload
    ? 'Your edits are kept here until you reload.'
    : 'Your edits are kept here.';
  const headline = one
    ? `Couldn't save ${baseName(one.path)}`
    : `Couldn't save ${failures.length} files`;
  const reason = (f: SaveFailure) => f.message.replace(/\.$/, '');
  return (
    <div data-save-failed-notice className="max-w-sm">
      <div
        className="flex items-start gap-2 px-4 py-2.5 rounded-lg shadow-lg text-sm"
        style={{ background: TOAST_BG, color: TOAST_FG }}
        title={one ? one.path : undefined}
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
          {one ? (
            <div className="text-xs opacity-80">
              {reason(one)}. {kept}
            </div>
          ) : (
            // Each file's own reason: one may be fixed by Retry and another
            // not, and the reader needs to see which.
            <>
              <ul className="text-xs opacity-80">
                {failures.map((f) => (
                  <li key={f.path} className="truncate" title={`${f.path}: ${f.message}`}>
                    <span className="font-medium">{baseName(f.path)}</span>: {reason(f)}
                  </li>
                ))}
              </ul>
              <div className="text-xs opacity-80">{kept}</div>
            </>
          )}
        </div>
        {failures.some((f) => f.action === 'retry') && (
          <button type="button" onClick={onRetry} className={ACTION_BUTTON}>
            Retry
          </button>
        )}
        {needsReload && (
          <button type="button" onClick={onReload} className={ACTION_BUTTON}>
            Reload
          </button>
        )}
        <button
          type="button"
          onClick={onDismiss}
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
