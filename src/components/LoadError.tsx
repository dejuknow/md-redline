import {
  getParentDir,
  getPathBasename,
  middleTruncatePath,
  tildeShortenPath,
} from '../lib/path-utils';

/** What the server says for a path it cannot stat or read (`GET /api/file` 404). */
export const NOT_FOUND_ERROR = 'File not found or not readable';

interface Props {
  /** Absolute path of the file the tab was asked to show. */
  filePath: string;
  /** The tab's load error, as the server or the client worded it. */
  error: string;
  /** User's home directory; used to tilde-shorten the displayed path. */
  homeDir?: string;
  /** True while a retry is in flight; the card stays up and says so. */
  pending?: boolean;
  onRetry: () => void;
  /** Opens the file's folder in the explorer. Left out when the path has no parent. */
  onShowFolder?: (dir: string) => void;
  onClose: () => void;
}

/**
 * Takes over the page when a file could not be loaded and there is no content
 * to show: a missing file, a read the server refused for a reason other than
 * permission, a file too large to open. A failed reload of a document still on
 * screen keeps the document and reports through the page notice instead.
 */
export function LoadError({
  filePath,
  error,
  homeDir = '',
  pending = false,
  onRetry,
  onShowFolder,
  onClose,
}: Props) {
  const displayPath = tildeShortenPath(filePath, homeDir);
  const fileName = getPathBasename(filePath) || displayPath;
  const dir = getParentDir(filePath);
  // The server's 404 wording is for logs; say what it usually means instead.
  // Any other error is already specific (a size limit, a network failure).
  const detail = error === NOT_FOUND_ERROR ? 'It may have been moved, renamed or deleted.' : error;

  const quietButton =
    'px-2 py-1 rounded text-[11px] font-medium text-content-secondary hover:text-content hover:bg-surface-inset transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40';

  return (
    // role=status + aria-live, like the permission card: swapping the
    // document region for a card is silent to a screen reader on its own.
    <div
      data-testid="load-error"
      role="status"
      aria-live="polite"
      className="absolute inset-0 z-20 overflow-y-auto bg-surface-secondary flex justify-center px-6 pt-[14vh] pb-8"
    >
      <div className="w-full max-w-xs flex flex-col items-center text-center">
        <div className="w-11 h-11 rounded-xl bg-surface-inset border border-border-subtle flex items-center justify-center">
          <svg
            className="w-5 h-5 text-content-muted"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
            strokeWidth={1.5}
            aria-hidden="true"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              d="M19.5 14.25v-2.625a3.375 3.375 0 00-3.375-3.375h-1.5A1.125 1.125 0 0113.5 7.125v-1.5a3.375 3.375 0 00-3.375-3.375H8.25m5.231 13.481L15 17.25m-4.5-4.5L12 14.25m0 0l1.5 1.5M12 14.25l1.5-1.5M12 14.25l-1.5 1.5M10.5 2.25H5.625c-.621 0-1.125.504-1.125 1.125v17.25c0 .621.504 1.125 1.125 1.125h12.75c.621 0 1.125-.504 1.125-1.125V11.25a9 9 0 00-9-9z"
            />
          </svg>
        </div>

        <h2 className="mt-4 text-sm font-semibold text-content">
          md-redline can&rsquo;t open this file
        </h2>
        <p
          data-testid="load-error-detail"
          className="mt-1.5 text-xs leading-relaxed text-content-secondary break-words"
        >
          {detail}
        </p>

        <div className="mt-4 w-full rounded-lg border border-border-subtle bg-surface-inset px-3 py-2.5 text-left">
          <div className="text-xs font-medium text-content truncate" title={fileName}>
            {fileName}
          </div>
          <div className="mt-0.5 text-[11px] text-content-muted truncate" title={filePath}>
            {middleTruncatePath(displayPath)}
          </div>
        </div>

        <button
          type="button"
          // aria-disabled rather than disabled, so focus stays on the button
          // through a retry that fails again.
          onClick={pending ? undefined : onRetry}
          aria-disabled={pending}
          data-testid="load-error-retry"
          className="mt-4 px-3.5 py-1.5 rounded-md bg-primary text-on-primary text-xs font-medium hover:bg-primary-hover transition-colors aria-disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
        >
          {pending ? 'Trying again…' : 'Try again'}
        </button>

        <div className="mt-2 flex items-center gap-1">
          {onShowFolder && dir && (
            <button
              type="button"
              onClick={() => onShowFolder(dir)}
              data-testid="load-error-show-folder"
              className={quietButton}
            >
              Show folder
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            data-testid="load-error-close"
            className={quietButton}
          >
            Close tab
          </button>
        </div>
      </div>
    </div>
  );
}
