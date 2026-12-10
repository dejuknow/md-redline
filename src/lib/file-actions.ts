import { getApiErrorMessage, readJsonResponse } from './http';
import { getParentDir, getPathBasename } from './path-utils';

/** Mirror of the server's codes (server/routes/file-actions.ts). */
export type FileActionCode =
  | 'EDITING_OFF'
  | 'EXISTS'
  | 'IN_REVIEW'
  | 'CHANGED'
  | 'BAD_NAME'
  | 'NOT_MARKDOWN'
  | 'SYMLINK'
  | 'TRASH_FAILED'
  | 'TRASH_UNAVAILABLE';

/**
 * A failure is `uncertain` only when the answer was lost: no answer came, a
 * 5xx without a code (a proxy's 502 or 504, the server's generic 500), or a
 * body that cannot be read (a success without a path included). The server
 * may have acted before it went wrong, so a caller that can look (a rename,
 * by listing the folder) should. Any 4xx is a refusal, code or not: nothing
 * was done, and a listing must not be read as the action's result.
 */
export type FileActionResult =
  | { ok: true; path: string; warnings?: string[] }
  | { ok: false; error: string; code?: FileActionCode; uncertain?: true };

const MAX_NAME_BYTES = 255;
const MARKDOWN_SUFFIX = /\.(md|markdown)$/i;
// Same set as the server: separators plus the characters Windows reserves,
// refused on every platform so a name means the same file everywhere.
const FORBIDDEN_NAME_CHARS = /[/\\<>:"|?*]/;

function hasControlChar(name: string): boolean {
  for (let i = 0; i < name.length; i++) {
    if (name.charCodeAt(i) < 0x20) return true;
  }
  return false;
}

/**
 * Client mirror of the server's name rule, for checks made before asking (is
 * the destination already open in a tab?). Returns the file name the server
 * would use, or null when it would refuse the input.
 */
export function normalizeNewName(input: string): string | null {
  const trimmed = input.trim();
  if (trimmed === '' || trimmed === '.' || trimmed === '..') return null;
  if (FORBIDDEN_NAME_CHARS.test(trimmed) || hasControlChar(trimmed)) return null;
  const name = MARKDOWN_SUFFIX.test(trimmed) ? trimmed : `${trimmed}.md`;
  if (new TextEncoder().encode(name).length > MAX_NAME_BYTES) return null;
  return name;
}

/**
 * How long a file-action request, or the listing that checks one, may take,
 * body included. A request past it counts as a lost answer (`uncertain`), a
 * listing past it as unreadable, so no hold or read-only state waits on a
 * server that never answers.
 */
export const FILE_ACTION_DEADLINE_MS = 60_000;

class DeadlineError extends Error {}

/**
 * Runs `work` with a signal that aborts at the deadline, and rejects with
 * DeadlineError then even if `work` ignores the signal.
 */
async function withDeadline<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new DeadlineError('The file action took too long.'));
    }, FILE_ACTION_DEADLINE_MS);
  });
  try {
    return await Promise.race([work(controller.signal), expired]);
  } finally {
    clearTimeout(timer);
  }
}

type ActionBody = { path?: unknown; warnings?: unknown; code?: unknown; error?: unknown };

function warningsOf(data: ActionBody | null): string[] {
  return data && Array.isArray(data.warnings)
    ? data.warnings.filter((w): w is string => typeof w === 'string')
    : [];
}

/**
 * Posts an action. `okPath` is the path to report when the server's success
 * body carries none (the trash route answers `{ ok: true }`); without it the
 * body must name the resulting path.
 */
async function post(
  url: string,
  body: Record<string, string>,
  okPath?: string,
): Promise<FileActionResult> {
  try {
    return await withDeadline((signal) => postOnce(url, body, okPath, signal));
  } catch {
    // No answer before the deadline: the server may still have acted.
    return { ok: false, uncertain: true, error: 'md-redline did not answer in time.' };
  }
}

async function postOnce(
  url: string,
  body: Record<string, string>,
  okPath: string | undefined,
  signal: AbortSignal,
): Promise<FileActionResult> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
  } catch {
    if (signal.aborted) throw new DeadlineError('The file action took too long.');
    return { ok: false, uncertain: true, error: 'Could not reach md-redline.' };
  }
  const data = await readJsonResponse<ActionBody>(res).catch(() => null);
  const path = typeof data?.path === 'string' ? data.path : okPath;
  if (res.ok && data !== null && path !== undefined) {
    const warnings = warningsOf(data);
    return warnings.length > 0 ? { ok: true, path, warnings } : { ok: true, path };
  }
  const error = getApiErrorMessage(res, data, 'The file action failed.');
  const code = typeof data?.code === 'string' ? (data.code as FileActionCode) : undefined;
  if (code) return { ok: false, error, code };
  const refused = res.status >= 400 && res.status < 500;
  return refused ? { ok: false, error } : { ok: false, error, uncertain: true };
}

export function createFileAt(dir: string, name: string): Promise<FileActionResult> {
  return post('/api/files/create', { dir, name });
}

export function duplicateFileAt(path: string): Promise<FileActionResult> {
  return post('/api/files/duplicate', { path });
}

export function renameFileAt(path: string, name: string): Promise<FileActionResult> {
  return post('/api/files/rename', { path, name });
}

/** On success, `path` is the path that was moved to the Trash. */
export function trashFileAt(path: string): Promise<FileActionResult> {
  return post('/api/files/trash', { path }, path);
}

/**
 * Whether the host's file names ignore case: the default volumes on macOS and
 * Windows do. Unknown (the platform not read yet) counts as ignoring case, the
 * cautious answer for the destination-tab check.
 */
export function namesIgnoreCase(platform: string | null): boolean {
  return platform === null || platform === 'darwin' || platform === 'win32';
}

/**
 * Whether a tab other than `path`'s own is open on `newName` in `path`'s
 * folder. `ignoreCase` compares the way the host's volumes do, so a rename
 * that only changes the case of a name never finds its own tab.
 */
export function destinationTabOpen(
  tabPaths: readonly string[],
  path: string,
  newName: string,
  ignoreCase: boolean,
): boolean {
  const fold = (s: string) => (ignoreCase ? s.toLowerCase() : s);
  const dir = fold(getParentDir(path));
  const name = fold(newName);
  return tabPaths.some(
    (p) => p !== path && fold(getParentDir(p)) === dir && fold(getPathBasename(p)) === name,
  );
}

type ListedFile = { name: string; path: string };

/** The Markdown files listed in `dir`, or null when the listing cannot be read. */
async function listFolder(dir: string): Promise<ListedFile[] | null> {
  try {
    return await withDeadline(async (signal) => {
      const res = await fetch(`/api/browse?dir=${encodeURIComponent(dir)}`, { signal });
      if (!res.ok) return null;
      const data = await readJsonResponse<{ files?: unknown }>(res);
      return Array.isArray(data?.files) ? (data.files as ListedFile[]) : null;
    });
  } catch {
    return null;
  }
}

/**
 * A rename whose answer is unclear (`uncertain`): whether it happened, read
 * from the folder. The new name there and the old one gone means it did;
 * null when the listing says it did not, or cannot be read.
 */
export async function renameShownByListing(
  path: string,
  newName: string,
): Promise<FileActionResult | null> {
  const files = await listFolder(getParentDir(path));
  if (!files) return null;
  const moved = files.find((f) => f.name === newName);
  const oldName = getPathBasename(path);
  if (moved && !files.some((f) => f.name === oldName)) return { ok: true, path: moved.path };
  return null;
}

/**
 * A trash whose answer is unclear (`uncertain`): true when the folder lists
 * without the file, so it went. False when the file is still listed, or the
 * listing cannot be read.
 */
export async function trashShownByListing(path: string): Promise<boolean> {
  const files = await listFolder(getParentDir(path));
  if (!files) return false;
  const name = getPathBasename(path);
  return !files.some((f) => f.name === name);
}

/** `Untitled.md`, then `Untitled 2.md`, ... skipping names in `taken` (any case). */
export function nextUntitledName(taken: readonly string[]): string {
  const used = new Set(taken.map((n) => n.toLowerCase()));
  if (!used.has('untitled.md')) return 'Untitled.md';
  for (let n = 2; ; n++) {
    const candidate = `Untitled ${n}.md`;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
}

/** The part of a file name a rename field selects: before the Markdown extension, else all. */
export function nameStemRange(fileName: string): [number, number] {
  const m = MARKDOWN_SUFFIX.exec(fileName);
  return [0, m && m.index > 0 ? m.index : fileName.length];
}
