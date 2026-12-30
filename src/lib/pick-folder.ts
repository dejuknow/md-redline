import { isMarkdownHostPath } from './markdown-path';

export type FolderPickResult =
  /** `saved: false`: trusted, but only until md-redline stops (#420). */
  | { kind: 'picked'; path: string; saved: boolean }
  | { kind: 'cancelled' }
  | { kind: 'failed'; message?: string };

/** Said when a folder could be opened but not kept in the trusted folders (#420). */
export const FOLDER_NOT_SAVED =
  'md-redline can open this folder for now, but could not save that. It will ask again after a restart.';

/**
 * Opens the native folder picker. `open` titles the dialog for showing a
 * folder in the explorer, `allow` for granting access to a refused one.
 * POST, not GET: this spawns a native dialog and may persist a trusted root,
 * so it must sit behind the application/json guard that a cross-site page
 * cannot satisfy without a preflight.
 */
export async function requestFolderPick(
  purpose: 'open' | 'allow',
  defaultPath?: string,
): Promise<FolderPickResult> {
  const params = new URLSearchParams({ purpose });
  if (defaultPath) params.set('defaultPath', defaultPath);
  try {
    const res = await fetch(`/api/pick-folder?${params.toString()}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    const data = await res
      .json()
      .then(
        (body) =>
          body as { path?: unknown; saved?: unknown; cancelled?: unknown; error?: unknown } | null,
      )
      .catch(() => null);
    if (!res.ok) {
      // Only the server's full-list refusal carries copy worth showing; every
      // other failure reads the same to the user.
      return {
        kind: 'failed',
        message: res.status === 409 && typeof data?.error === 'string' ? data.error : undefined,
      };
    }
    if (data?.cancelled === true) return { kind: 'cancelled' };
    if (typeof data?.path === 'string' && data.path) {
      return { kind: 'picked', path: data.path, saved: data.saved !== false };
    }
    return { kind: 'failed' };
  } catch {
    return { kind: 'failed' };
  }
}

/**
 * Decides whether a path typed in the file opener is a folder or a file. The
 * server answers `/api/browse` for a folder (200) and refuses a file (400).
 * A refused or missing path (403, 404) or any other outcome falls back to the
 * extension, so a typed `.md` still opens as a file. The extension is read
 * with the separators of `hostPlatform` (the server's `/api/platform`), so on a
 * POSIX server `report\\.md` is a markdown file, not a folder. The raw string
 * goes to the server untouched, so backslashes, drive roots and UNC paths keep
 * their meaning.
 */
export async function classifyTypedPath(
  path: string,
  signal?: AbortSignal,
  hostPlatform?: string | null,
): Promise<'folder' | 'file'> {
  const byExtension = isMarkdownHostPath(path, hostPlatform) ? 'file' : 'folder';
  const res = await fetch(`/api/browse?dir=${encodeURIComponent(path)}`, { signal });
  if (res.status === 200) return 'folder';
  if (res.status === 400) return 'file';
  return byExtension;
}
