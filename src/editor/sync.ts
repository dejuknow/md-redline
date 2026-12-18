import { Annotation } from '@codemirror/state';

/**
 * Marks a transaction the host dispatched to mirror a `rawMarkdown` prop
 * change (a comment inserted, an agent rewrite). The change filter lets it
 * touch markers, and it is kept out of the undo history.
 */
export const externalSync = Annotation.define<boolean>();

/**
 * Marks the editor's own repair of markers glued in front of block syntax
 * (moveGluedMarkers in comments.ts). Saved like an edit, but no one typed
 * it, so nothing that reacts to typing (aligning the table the caret is in)
 * takes it for a user edit.
 */
export const markerRepair = Annotation.define<boolean>();

/** Collapses CRLF and lone CR to LF, the same normalisation CodeMirror
 *  applies to a doc string at creation time. */
function normalizeLineBreaks(s: string): string {
  return s.replace(/\r\n?/g, '\n');
}

/** The single replace that turns `cur` into `next`, or null when equal.
 *
 * CodeMirror normalises \r\n and lone \r to \n when it builds the doc, so
 * `next` (an external prop such as a file read from disk) can carry line
 * endings the live doc never has; diffing them as plain strings would then
 * report a spurious edit on every line. Both sides are normalised before
 * diffing (`cur` only defensively, since it already comes from the doc) so a
 * pure line-ending difference is a no-op and any real edit is reported with
 * LF-only insert text.
 */
export function minimalReplace(
  cur: string,
  next: string,
): { from: number; to: number; insert: string } | null {
  const normCur = normalizeLineBreaks(cur);
  const normNext = normalizeLineBreaks(next);
  if (normCur === normNext) return null;
  let start = 0;
  const max = Math.min(normCur.length, normNext.length);
  while (start < max && normCur[start] === normNext[start]) start++;
  let endCur = normCur.length;
  let endNext = normNext.length;
  while (endCur > start && endNext > start && normCur[endCur - 1] === normNext[endNext - 1]) {
    endCur--;
    endNext--;
  }
  return { from: start, to: endCur, insert: normNext.slice(start, endNext) };
}
