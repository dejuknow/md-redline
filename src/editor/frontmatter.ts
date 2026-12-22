import type { Text } from '@codemirror/state';

/**
 * Frontmatter is not a lang-markdown node. A document that opens with `---`
 * and closes it on a later line gets those lines drawn as a source block.
 * Takes the `Text` doc directly (never `doc.toString()`, which would copy
 * the whole buffer on every decoration rebuild) and reads it line by line,
 * giving up after `maxLines` (200) so a document with no closing fence doesn't
 * scan to the end. Returns 1-based line numbers, inclusive, or null.
 */
export function frontmatterLines(doc: Text, maxLines = 200): { from: number; to: number } | null {
  // The same delimiters as createFrontmatterRegex: `---` or `+++`, closed
  // by the one that opened it, trailing blanks allowed.
  const open = /^(---|\+\+\+)[ \t]*$/.exec(doc.line(1).text);
  if (!open) return null;
  const close = new RegExp(`^\\${open[1][0]}{3}[ \t]*$`);
  const limit = Math.min(doc.lines, maxLines);
  for (let n = 2; n <= limit; n++) {
    if (close.test(doc.line(n).text)) return { from: 1, to: n };
  }
  return null;
}
