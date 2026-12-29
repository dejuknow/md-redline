import { getStrippedMarkerRanges } from '../src/lib/comment-parser';
import { revOf } from './file-version';

/**
 * The reader's own changes to a file's text during a review, so the agent can
 * be told to read it again. Comments, replies and verdicts live in the same
 * file as markers and reach the agent another way, so they do not count.
 *
 * `before` names the text the reader started from, and `after` the text their
 * last save left. An edit undone again leaves nothing to report. `before` is
 * null when that can't be told: the file did not exist, or someone else wrote
 * it in between.
 */
export interface ReaderEdit {
  before: string | null;
  after: string;
}

/**
 * Names a file's text without its comment markers, whatever its line endings
 * and whether or not its last line ends in one: a comment on a file that is
 * only frontmatter has to add that newline to get a line of its own.
 */
export function textRevOf(raw: string): string {
  let text = '';
  let from = 0;
  for (const range of getStrippedMarkerRanges(raw)) {
    text += raw.slice(from, range.start);
    from = range.end;
  }
  text += raw.slice(from);
  return revOf(text.replace(/\r\n/g, '\n').replace(/\n$/, ''));
}

/**
 * The edit on record after the reader's save took the text from `previous`
 * (null: the file was gone) to a different `next`, or undefined when nothing
 * of theirs is left to report. Both are `textRevOf`.
 */
export function mergeReaderEdit(
  known: ReaderEdit | undefined,
  previous: string | null,
  next: string,
): ReaderEdit | undefined {
  if (!known) return { before: previous, after: next };
  const before = known.after === previous ? known.before : null;
  return before === next ? undefined : { before, after: next };
}
