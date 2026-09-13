import { Annotation } from '@codemirror/state';

/**
 * Marks a transaction the host dispatched to mirror a `rawMarkdown` prop
 * change (a comment inserted, an agent rewrite). The change filter lets it
 * touch markers, and it is kept out of the undo history.
 */
export const externalSync = Annotation.define<boolean>();

/** The single replace that turns `cur` into `next`, or null when equal. */
export function minimalReplace(
  cur: string,
  next: string,
): { from: number; to: number; insert: string } | null {
  if (cur === next) return null;
  let start = 0;
  const max = Math.min(cur.length, next.length);
  while (start < max && cur[start] === next[start]) start++;
  let endCur = cur.length;
  let endNext = next.length;
  while (endCur > start && endNext > start && cur[endCur - 1] === next[endNext - 1]) {
    endCur--;
    endNext--;
  }
  return { from: start, to: endCur, insert: next.slice(start, endNext) };
}
