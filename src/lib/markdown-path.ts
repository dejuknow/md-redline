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
 * `extname` with `isMarkdownExtension` instead. Keep bin/cli.js in step with
 * MARKDOWN_EXTENSIONS.
 */
export function isMarkdownPath(path: string): boolean {
  const name = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return false;
  return isMarkdownExtension(name.slice(dot));
}
