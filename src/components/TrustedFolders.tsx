import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { readJsonResponse } from '../lib/http';
import { tildeShortenPath } from '../lib/path-utils';
import { ConfirmDialog } from './ConfirmDialog';

/** As `GET /api/trusted-folders` answers (server/trusted-folders.ts). */
export interface TrustedFolder {
  path: string;
  state: 'ok' | 'unreachable' | 'moved' | 'invalid' | 'unknown';
  home?: boolean;
  unsaved?: boolean;
  stillOpen?: { by: 'folder' | 'start'; path: string };
  keeps?: string[];
}

interface Props {
  /** The reader's home folder, for showing paths in it as `~/...`. */
  homeDir: string;
  /** A folder was removed: what is open may not be readable any more. */
  onRemoved?: () => void;
}

function noteOf(folder: TrustedFolder): string {
  if (folder.state === 'invalid') return 'Not a full folder path, so it opens nothing';
  if (folder.state === 'unreachable') return 'Can\u2019t be reached right now';
  if (folder.state === 'moved') return 'Now points to another folder';
  if (folder.unsaved) return 'Only until md-redline restarts';
  return folder.home ? 'Your home folder' : '';
}

/** The folders md-redline may open files in, each with a way to take it back (#412). */
export function TrustedFolders({ homeDir, onRemoved }: Props) {
  const [folders, setFolders] = useState<TrustedFolder[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [asking, setAsking] = useState<TrustedFolder | null>(null);
  const [busy, setBusy] = useState(false);
  const listRef = useRef<HTMLUListElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  // An answer to an older request never replaces a newer one: a list read before
  // a removal would bring the folder back.
  const requestRef = useRef(0);
  // Where the focus goes once the row that had it is gone.
  const focusRowRef = useRef<number | null>(null);

  const load = useCallback(async (): Promise<TrustedFolder[] | null> => {
    const request = ++requestRef.current;
    let next: TrustedFolder[] | null = null;
    try {
      const res = await fetch('/api/trusted-folders');
      const data = res.ok ? await readJsonResponse<{ folders?: TrustedFolder[] }>(res) : null;
      next = Array.isArray(data?.folders) ? data.folders : null;
    } catch {
      // Said below.
    }
    if (request !== requestRef.current) return null;
    if (next) setFolders(next);
    else setProblem('Could not load the folders.');
    return next;
  }, []);

  useEffect(() => {
    void load();
    const requests = requestRef;
    return () => {
      requests.current++;
    };
  }, [load]);

  const remove = async (folder: TrustedFolder) => {
    setAsking(null);
    setProblem(null);
    setBusy(true);
    const row = folders?.findIndex((f) => f.path === folder.path) ?? -1;
    const request = ++requestRef.current;
    let left: TrustedFolder[] | null = null;
    try {
      const res = await fetch('/api/trusted-folders/remove', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: folder.path }),
      });
      const data = res.ok ? await readJsonResponse<{ folders?: TrustedFolder[] }>(res) : null;
      left = Array.isArray(data?.folders) ? data.folders : null;
    } catch {
      // The answer was lost, not necessarily the removal: the list tells.
    }
    if (left && request === requestRef.current) setFolders(left);
    left ??= await load();
    setBusy(false);
    if (left?.some((f) => f.path === folder.path)) {
      setProblem(`Could not remove ${nameOf(folder)}.`);
      return;
    }
    if (left) focusRowRef.current = row;
    // With no answer at all it may still be gone.
    else setProblem(`Could not check that ${nameOf(folder)} was removed.`);
    onRemoved?.();
  };

  // The next row's button, the last one's when there is none, or the heading.
  // Only when the focus went with the row: a reader who moved on keeps theirs.
  useEffect(() => {
    const row = focusRowRef.current;
    if (row === null) return;
    focusRowRef.current = null;
    if (document.activeElement && document.activeElement !== document.body) return;
    const buttons = listRef.current?.querySelectorAll('button') ?? [];
    (buttons[Math.min(row, buttons.length - 1)] ?? headingRef.current)?.focus();
  }, [folders, busy]);

  // Saved folders are real paths, and the home folder can be behind a link.
  const home = folders?.find((f) => f.home)?.path ?? homeDir;
  const shown = (path: string) => tildeShortenPath(path, home);
  const nameOf = (folder: TrustedFolder) => (folder.home ? '~' : shown(folder.path));
  const exceptIn = (kept: string[] = []) => {
    if (kept.length === 0) return '';
    const more = kept.length - 1;
    const others = more === 0 ? '' : ` and ${more} other folder${more === 1 ? '' : 's'} inside it`;
    return `, except in ${shown(kept[0])}${others}, which stay${more === 0 ? 's' : ''} trusted`;
  };
  const question = asking && {
    title: `Remove ${nameOf(asking) || 'this entry'}?`,
    message: !asking.stillOpen
      ? `md-redline will ask before opening anything in this folder again${exceptIn(asking.keeps)}. Files you have open from ${asking.keeps?.length ? 'the rest of it' : 'it'} can\u2019t be saved or reloaded until you allow it.`
      : asking.stillOpen.by === 'folder'
        ? `It is inside ${shown(asking.stillOpen.path)}, which stays trusted, so md-redline can still open it.`
        : `md-redline was started in ${shown(asking.stillOpen.path)}, so it can still open this folder until it restarts.`,
  };

  return (
    <div data-setting="trusted-folders">
      <h3
        ref={headingRef}
        tabIndex={-1}
        className="text-sm font-semibold text-content outline-none"
      >
        Trusted folders
      </h3>
      <p className="text-xs text-content-muted mt-0.5 mb-2">
        md-redline and your agent can open Markdown files in these folders. Remove one and
        md-redline asks before opening anything in it again.
      </p>
      {folders?.length === 0 && (
        <p className="text-xs text-content-secondary">
          None yet. md-redline asks before it opens a file in a new folder.
        </p>
      )}
      {!!folders?.length && (
        <ul
          ref={listRef}
          aria-label="Trusted folders"
          className="rounded-md border border-border-subtle divide-y divide-border-subtle bg-surface"
        >
          {folders.map((folder) => {
            const path = nameOf(folder);
            const note = noteOf(folder);
            return (
              <li key={folder.path} className="flex items-center gap-2 pl-3 pr-1.5 py-1.5">
                <span className="min-w-0 truncate text-sm text-content" title={folder.path}>
                  {path || '(empty)'}
                </span>
                {note && <span className="shrink-0 text-xs text-content-muted">{note}</span>}
                <button
                  type="button"
                  aria-label={`Remove ${path || 'empty entry'}`}
                  title="Remove"
                  // Not `disabled`, which would drop the focus.
                  aria-disabled={busy}
                  onClick={() => {
                    if (!busy) setAsking(folder);
                  }}
                  className="ml-auto shrink-0 p-1 rounded text-content-muted hover:text-content hover:bg-tint"
                >
                  <svg
                    aria-hidden
                    className="h-3.5 w-3.5"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth={2}
                  >
                    <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {problem && (
        <p role="alert" className="text-xs text-danger mt-1.5">
          {problem}
        </p>
      )}
      {/* On the page itself: Settings closes on a press outside its own panel, and the
          question covers all of it. */}
      {question &&
        createPortal(
          <div
            onPointerDown={(e) => e.stopPropagation()}
            onPointerUp={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
          >
            <ConfirmDialog
              open
              title={question.title}
              message={question.message}
              confirmLabel="Remove"
              onConfirm={() => void remove(asking!)}
              onCancel={() => setAsking(null)}
            />
          </div>,
          document.body,
        )}
    </div>
  );
}
