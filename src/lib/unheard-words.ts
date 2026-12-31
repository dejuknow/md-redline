import type { CommentReply, MdComment } from '../types';
import { isAgentReply, isCommentSent, sentInSession, standingKeys } from './answered-comments';
import { carriedOffset, placeAt, wordsOf } from './comment-yield';
import {
  insertComment,
  LEADING_SCAFFOLDING,
  takesMarkerAtEnd,
  parseComments,
  serializeComment,
  stripInlineFormatting,
  transformCommentMarkers,
} from './comment-parser';
import { computeDiff } from './diff';
import {
  changedSinceGiven,
  givenReplyIds,
  isOpen,
  revisitKey,
  wordsKey,
  type HandedOffRecord,
} from './handed-off';

export interface KeptWords {
  /** `disk` with the comments open again. */
  text: string;
  /** Those comments, as they are in it. */
  opened: MdComment[];
  /** Taken out of the file, with no place found to put them back. */
  lost: MdComment[];
}

/**
 * Opens again, on `disk`, the comments that a newer version of the file has
 * resolved or taken out although the reader changed them since an agent was
 * last given them (#531): the agent finished what it was given, and may never
 * have read the rest. Null when there are none.
 *
 * Whether it did read them can't be told, so one it handled may open again too.
 * Once is all: finished again after that, the new words were there to be read
 * (`HandedOffRecord.settled`, which `recordOpenedAgain` adds to).
 *
 * `mine` is the page's text and `base` the last version it knew to be on disk.
 * `waits` says a comment still waits to be told to the agent (`waitsInReview`).
 */
export function keepUnheardWords(
  { base, mine, disk }: { base: string; mine: string; disk: string },
  record: HandedOffRecord | undefined,
  waits: (c: MdComment) => boolean = () => false,
): KeptWords | null {
  if (!record) return null;
  const { comments, cleanMarkdown: page } = parseComments(mine);
  const changed = comments.filter((c) => isOpen(c) && changedSinceGiven(record, c));
  if (changed.length === 0) return null;

  const there = new Map<string, MdComment[]>();
  for (const c of parseComments(disk).comments) there.set(c.id, [...(there.get(c.id) ?? []), c]);
  // Finished or opened once, it counts only if it was open on disk: until then nobody
  // but this page can have finished it, or seen it open again.
  const before = base === mine ? comments : parseComments(base).comments;
  const wasOpen = new Set(before.filter(isOpen).map(wordsKey));
  const isSettled = (c: MdComment) => {
    const how = record.settled?.[wordsKey(c)];
    return how === 'replaced' || (how !== undefined && wasOpen.has(wordsKey(c)));
  };
  const kept = changed.filter((c) => {
    const copies = there.get(c.id);
    if (copies?.some(isOpen)) return false;
    if (isSettled(c)) return false;
    // The agent is told to read it again, so it has to read there as it does here.
    return !copies?.some((x) => wordsKey(x) === wordsKey(c)) || !waits(c);
  });
  if (kept.length === 0) return null;

  const resolved = new Map(kept.filter((c) => there.has(c.id)).map((c) => [c.id, c]));
  const lost: MdComment[] = [];
  let text = disk;
  if (resolved.size > 0) {
    const had = new Set(before.flatMap((c) => c.replies ?? []).map((r) => r.id));
    const given = givenReplyIds(record);
    text = transformCommentMarkers(disk, (c) => {
      const own = c && resolved.get(c.id);
      if (!own) return { type: 'keep' };
      // Words on record that are not the reader's last: a copy from before those.
      const isOld = wordsKey(c) !== wordsKey(own) && record.settled?.[wordsKey(c)] !== undefined;
      const isDeleted = (reply: CommentReply) =>
        had.has(reply.id) ||
        (isOld && isReaders(reply, own)) ||
        // Theirs, from before replies said so: coming in, it is taken for an agent's.
        (reply.agent !== false && given.has(reply.id));
      return { type: 'replace', comment: reopened(c, own, isDeleted) };
    });
  }
  const opened = new Set(resolved.keys());
  for (const c of kept) {
    if (resolved.has(c.id)) continue;
    const next = putBack(text, page, c);
    if (next === null) lost.push(c);
    else {
      text = next;
      opened.add(c.id);
    }
  }
  return { text, opened: parseComments(text).comments.filter((c) => opened.has(c.id)), lost };
}

/**
 * Whether `c`, as it stands, is in a batch that waits for its agent to come back,
 * and that tells it to look at the comment again although it finished it: then there
 * is no need to open it.
 */
export function waitsInReview(
  c: MdComment,
  path: string,
  sessions: ReadonlyArray<{
    filePaths: readonly string[];
    sentCommentIds: readonly string[];
    sentReplyIds?: readonly string[];
    queuedRevisitIds?: readonly string[];
  }>,
  record: HandedOffRecord | undefined,
): boolean {
  const queued = sessions.filter(
    (s) => s.queuedRevisitIds?.includes(c.id) && s.filePaths.includes(path),
  );
  const standing = standingKeys([c], path, (x) => revisitKey(record, x));
  return isCommentSent(c.id, queued.map(sentInSession), standing);
}

/**
 * `theirs`, resolved, open again as the reader left it (`mine`), with every answer of
 * the agent's in either. `isDeleted` says whether one that is not in `mine` was.
 */
function reopened(
  theirs: MdComment,
  mine: MdComment,
  isDeleted: (reply: CommentReply) => boolean,
): MdComment {
  // Theirs can be written over from a copy read before the last change to it.
  const left = new Map(mine.replies?.map((r) => [r.id, r]));
  const replies = (theirs.replies ?? [])
    .filter((r) => left.has(r.id) || !isDeleted(r))
    .map((r) => {
      const here = left.get(r.id);
      left.delete(r.id);
      return here && isReaders(here, mine) ? here : r;
    });
  replies.push(...left.values());
  return {
    ...theirs,
    text: mine.text,
    replies: replies.length > 0 ? replies : undefined,
    resolved: false,
    status: 'open',
  };
}

const isReaders = (r: CommentReply, c: MdComment) => !isAgentReply(r, c.author);

/** What the reader wrote on `c`, their replies included. */
export const readersWords = (c: MdComment): string =>
  wordsOf({ ...c, replies: c.replies?.filter((r) => isReaders(r, c)) });

/**
 * `raw` with comment `c` of `page` (a text without comments) put back: where it
 * was, else at what its line became, else at the end, for the reader to place.
 */
function putBack(raw: string, page: string, c: MdComment): string | null {
  const { cleanMarkdown: newPage } = parseComments(raw);
  const at = carriedOffset(page, newPage, c);
  const inPlace = at === null ? null : placeAt(raw, c, at);
  if (inPlace !== null) return inPlace;

  const { plain, toPlainOffset } = stripInlineFormatting(newPage);
  for (const line of linesNow(page, newPage, c.wordsAt ?? c.cleanOffset ?? 0)) {
    const from = toPlainOffset(line.start);
    const text = plain.slice(from, toPlainOffset(line.end));
    const own = c.anchor === '' ? -1 : text.indexOf(c.anchor);
    // A table row's first cell: its cells are not one text on the page.
    const [body] = text.replace(LEADING_SCAFFOLDING, '').split('|');
    const words = own === -1 ? body.trim().slice(0, 80).trim() : c.anchor;
    if (!/[\p{L}\p{N}]/u.test(words)) continue;
    const hint = from + (own === -1 ? text.indexOf(words) : own);
    const next = holding(
      insertComment(raw, words, c.text, c.author, undefined, undefined, hint, c.id),
      c,
    );
    if (next !== null) return next;
  }
  // On the last line, which adds no line break of its own to the text, unless a
  // marker there could change what the line is: a table's row, HTML, a definition.
  const newline = newPage.includes('\r\n') ? '\r\n' : '\n';
  const last = newPage.slice(newPage.lastIndexOf('\n') + 1);
  const fits = last === '' || (/[\p{L}\p{N}]/u.test(last) && !/^\s*[|<[]/.test(last));
  for (const join of fits ? ['', newline] : [newline]) {
    if (takesMarkerAtEnd(newPage + join)) return holding(raw + join + serializeComment(c), c);
  }
  // The last block runs on to the end of the file: above it.
  const words = plain.split('\n').findLast((line) => /[\p{L}\p{N}]/u.test(line));
  if (words === undefined) return null;
  const hint = plain.lastIndexOf(words);
  return holding(
    insertComment(raw, words.trim(), c.text, c.author, undefined, undefined, hint, c.id),
    c,
  );
}

/** `raw` with its marker for `c` written as `c`, or null when it has none. */
function holding(raw: string, c: MdComment): string | null {
  const next = transformCommentMarkers(raw, (x) =>
    x?.id === c.id ? { type: 'replace', comment: c } : { type: 'keep' },
  );
  return parseComments(next).comments.some((x) => x.id === c.id) ? next : null;
}

/** The lines of `newPage` that stand where the line of `page` at `offset` was, the likeliest first. */
function linesNow(page: string, newPage: string, offset: number) {
  const was = page.slice(0, offset).split('\n').length;
  const diff = computeDiff(page, newPage);
  const at = diff.findIndex((d) => d.oldLineNo === was);
  if (at === -1) return [];
  let numbers = [diff[at].newLineNo];
  if (diff[at].type !== 'same') {
    let [from, to] = [at, at + 1];
    while (from > 0 && diff[from - 1].type !== 'same') from--;
    while (to < diff.length && diff[to].type !== 'same') to++;
    const run = diff.slice(from, to);
    const nth = run.filter((d) => d.type === 'removed').findIndex((d) => d.oldLineNo === was);
    const added = run.filter((d) => d.type === 'added').map((d) => d.newLineNo);
    // As many lines in as it was, then the ones after, then before.
    numbers = [...added.slice(nth), ...added.slice(0, nth).reverse()];
  }
  const starts = [0];
  for (const line of newPage.split('\n')) starts.push(starts[starts.length - 1] + line.length + 1);
  return numbers.map((n) => ({ start: starts[n! - 1], end: starts[n!] - 1 }));
}

/** The toast for comments that `keepUnheardWords` opened again. */
export function keptWordsMessage(count: number): string {
  return count === 1
    ? "The agent finished a comment before you sent your change to it. It's open again."
    : `The agent finished ${count} comments before you sent your changes to them. They're open again.`;
}
