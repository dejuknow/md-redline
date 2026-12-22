/**
 * Where the key sits on each line of a frontmatter block (null for a line
 * without one), for both views: the
 * reading view's box and edit mode's lines draw the same keys heavier.
 *
 * A line-shape heuristic, not a YAML parse, and presentation only: nothing
 * may depend on which runs count as keys. `key:` for YAML, `key =` for TOML;
 * list items, nested maps' values and folded lines have none.
 *
 * A folded value continues on deeper-indented lines, and those lines
 * routinely contain a colon of their own: a URL, a ratio, a time, a wrapped
 * "Note: ...". Matching key shape alone paints `http` and `3` as keys. A
 * continuation is a deeper-indented line following a key that already had a
 * value on it; a deeper-indented line under a key with NO inline value is a
 * nested key or a list item, which is a different thing.
 */
export function frontmatterKeys(lines: readonly string[]): ({ from: number; to: number } | null)[] {
  let lastKeyIndent = -1;
  let lastKeyHadValue = false;
  return lines.map((line) => {
    const keyed = /^([ \t]*)([A-Za-z0-9_.-]+)[ \t]*[:=](.*)$/.exec(line);
    const indent = /^[ \t]*/.exec(line)![0].length;
    if (!keyed || (lastKeyHadValue && indent > lastKeyIndent)) return null;
    const [, leading, key, rest] = keyed;
    lastKeyIndent = indent;
    lastKeyHadValue = rest.trim().length > 0;
    return { from: leading.length, to: leading.length + key.length };
  });
}
