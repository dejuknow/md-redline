import { Annotation } from '@codemirror/state';
import { myersLineDiff } from '../lib/diff';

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

interface Replace {
  from: number;
  to: number;
  insert: string;
}

/** The most lines, or words of one changed stretch, the diff will search
 *  through before it takes the whole stretch as one replace. */
const MAX_EDITS = 400;
const LINES = /[^\n]*\n|[^\n]+$/g;
const MARKER_OPEN = '<!-- @comment{';
const MARKER_CLOSE = '} -->';
/** A marker is one word of its own, apart from the text it is written against.
 *  Every character is in one match (the last alternative is for a `<` that
 *  opens a marker with no end). */
const WORDS = /<!-- @comment\{[^\n]*?\} -->|(?:(?!<!-- @comment\{)\S)+\s*|\s+|\S/g;

/** `cur` cut down to where it differs from `next`: one replace per stretch of
 *  `unit`s (lines, words) that changed, or null when too much did. */
function replacesBy(unit: RegExp, cur: string, next: string): Replace[] | null {
  const diff = myersLineDiff(cur.match(unit) ?? [], next.match(unit) ?? [], MAX_EDITS);
  if (!diff) return null;
  const out: Replace[] = [];
  let pos = 0;
  let open: Replace | null = null;
  for (const { type, text } of diff) {
    if (type === 'same') {
      open = null;
      pos += text.length;
      continue;
    }
    if (!open) out.push((open = { from: pos, to: pos, insert: '' }));
    if (type === 'added') open.insert += text;
    else open.to = pos += text.length;
  }
  return out;
}

/** The part of a replace that changes anything, its shared ends cut off. */
function trimmed({ from, to, insert }: Replace, cur: string): Replace {
  let start = 0;
  const max = Math.min(to - from, insert.length);
  while (start < max && cur[from + start] === insert[start]) start++;
  let end = 0;
  while (end < max - start && cur[to - 1 - end] === insert[insert.length - 1 - end]) end++;
  return { from: from + start, to: to - end, insert: insert.slice(start, insert.length - end) };
}

/** `outer` as one replace per stretch of `unit`s in it that changed. */
function replacesWithin(outer: Replace, unit: RegExp, cur: string): Replace[] {
  const least = trimmed(outer, cur);
  if (isPlain(least, cur)) return [least];
  const parts = replacesBy(unit, cur.slice(outer.from, outer.to), outer.insert);
  return parts?.map((p) => ({ ...p, from: outer.from + p.from, to: outer.from + p.to })) ?? [outer];
}

/**
 * Whether a trimmed replace is one insertion or one deletion, which no diff can
 * better: by words, a space put into "foobar bar" reads as a "bar" taken out
 * of the first word and another put in further on. Not one that takes the end
 * of a marker and the start of the next, where the first or the second marker
 * is what went (or came): that would leave the other known as two halves.
 */
function isPlain({ from, to, insert }: Replace, cur: string): boolean {
  if (from !== to && insert !== '') return false;
  const taken = from === to ? insert : cur.slice(from, to);
  const at = taken.indexOf(MARKER_OPEN);
  if (at === -1) return true;
  // What stands before it, back to the last marker opening, is a marker not closed.
  const before = cur.slice(cur.lastIndexOf('\n', from - 1) + 1, from);
  const open = before.lastIndexOf(MARKER_OPEN);
  return open === -1 || before.indexOf(MARKER_CLOSE, open) !== -1;
}

/** The replaces that turn `cur` into `next`, in order, or null when equal.
 *
 * One per place that changed, not one from the first to the last: everything
 * inside a replace is new text to the editor, so a word the reader deleted
 * between two places an agent wrote would come back, on Undo, in one of
 * those places (#394), and a caret there would be thrown to its edge.
 *
 * CodeMirror normalises \r\n and lone \r to \n when it builds the doc, so
 * `next` (an external prop such as a file read from disk) can carry line
 * endings the live doc never has; diffing them as plain strings would then
 * report a spurious edit on every line. Both sides are normalised before
 * diffing (`cur` only defensively, since it already comes from the doc) so a
 * pure line-ending difference is a no-op and any real edit is reported with
 * LF-only insert text.
 */
export function minimalReplaces(cur: string, next: string): Replace[] | null {
  const a = normalizeLineBreaks(cur);
  const b = normalizeLineBreaks(next);
  if (a === b) return null;
  const whole = trimmed({ from: 0, to: a.length, insert: b }, a);
  if (isPlain(whole, a)) return [whole];
  // Whole lines from here, so neither diff sees half a word or half a marker.
  const head = a.slice(0, whole.from).lastIndexOf('\n') + 1;
  const nl = a.indexOf('\n', whole.to);
  const tail = nl < 0 ? a.length : nl + 1;
  const lines = { from: head, to: tail, insert: b.slice(head, b.length - (a.length - tail)) };
  return replacesWithin(lines, LINES, a)
    .flatMap((part) => replacesWithin(part, WORDS, a))
    .map((part) => trimmed(part, a));
}
