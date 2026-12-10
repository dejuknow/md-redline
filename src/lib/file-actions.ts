import { getApiErrorMessage, readJsonResponse } from './http';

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
 * A failure with no `code` is `uncertain`: no answer came, or one the client
 * cannot read as a refusal (a proxy's 502 or 504, an unreadable body, the
 * server's generic 500). The server may have acted before it went wrong, so a
 * caller that can look (a rename, by listing the folder) should.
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
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch {
    return { ok: false, uncertain: true, error: 'Could not reach md-redline.' };
  }
  const data = await readJsonResponse<ActionBody>(res).catch(() => null);
  const path = typeof data?.path === 'string' ? data.path : okPath;
  if (res.ok && path !== undefined) {
    const warnings = warningsOf(data);
    return warnings.length > 0 ? { ok: true, path, warnings } : { ok: true, path };
  }
  const error = getApiErrorMessage(res, data, 'The file action failed.');
  const code = typeof data?.code === 'string' ? (data.code as FileActionCode) : undefined;
  return code ? { ok: false, error, code } : { ok: false, error, uncertain: true };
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
