/** File extensions treated as markdown, lowercase and with the leading dot. */
export const MARKDOWN_EXTENSIONS = ['.md', '.markdown'] as const;

/** True for a markdown extension including its leading dot, e.g. from `path.extname`. */
export function isMarkdownExtension(ext: string): boolean {
  return (MARKDOWN_EXTENSIONS as readonly string[]).includes(ext.toLowerCase());
}

/**
 * True when the last segment of a file name, absolute path or URL path ends in
 * a markdown extension (case-insensitive). Mirrors `path.extname`: a segment
 * whose only dot is its first character (".md") has no extension. Accepts both
 * separators and is pure, so the SPA can use it. The server uses Node's own
 * `extname` with `isMarkdownExtension` instead. Keep both copies in step with
 * MARKDOWN_EXTENSIONS: bin/cli.js and src-tauri/src/main.rs (`is_markdown_ext`).
 */
export function isMarkdownPath(path: string): boolean {
  const name = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return false;
  return isMarkdownExtension(name.slice(dot));
}

/**
 * Like `isMarkdownPath`, for a path on the server's host, given its
 * `/api/platform` value. A POSIX host splits only on `/`, so `report\\.md` is
 * one file name; Windows, or a host not known yet, splits on both separators.
 */
export function isMarkdownHostPath(path: string, hostPlatform: string | null | undefined): boolean {
  return hostPlatform && hostPlatform !== 'win32' ? isMarkdownUrlPath(path) : isMarkdownPath(path);
}

/**
 * Like `isMarkdownPath`, for a DECODED URL path: only `/` separates segments,
 * so a backslash is part of the file name (on POSIX `report\\.md` is one name).
 * An empty last segment (trailing slash) is a folder, not markdown.
 */
export function isMarkdownUrlPath(path: string): boolean {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return false;
  return isMarkdownExtension(name.slice(dot));
}
