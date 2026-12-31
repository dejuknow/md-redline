import { getEffectiveStatus, type CommentReply, type MdComment } from '../types';
import { isCommentSent, sentInSession, standingKeys } from './answered-comments';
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
  finishedBy,
  givenReplyIds,
  isGiven,
  isOldWords,
  isOnRecord,
  isOpen,
  isReaderReply,
  isReplaced,
  isUndone,
  revisitKey,
  wasOlderCopy,
  wasVersion,
  wentOn,
  wordsKey,
  type HandedOffRecord,
} from './handed-off';

export interface KeptWords {
  /** `disk` with the reader's words and what they finished back in it. */
  text: string;
  /** The comments open again, as they are in it. */
  opened: MdComment[];
  /** Taken out of the file, with no place found to put them back. */
  lost: MdComment[];
  /** How many others read as the reader left them again. */
  restored: number;
  /** How many do not, where that was meant. */
  undone: number;
}

export interface Texts {
  base: string;
  mine: string;
  disk: string;
  /** Someone keeps saving `disk` the same way, whatever is put right in it. */
  isMeant?: boolean;
}

/**
 * Puts back, on a newer version of the file (`disk`), what the reader did on its
 * comments that whoever wrote it had not seen. Null when there is nothing to do.
 *
 * It opens the comments again that it has resolved or taken out although the reader
 * changed them since an agent was last given them (#531): the agent finished what it
 * was given, and may never have read the rest. Whether it did read them can't be told,
 * so one it handled may open again too. Once is all: finished again after that, the new
 * words were there to be read (`HandedOffRecord.settled`, which `recordOpenedAgain`
 * adds to).
 *
 * A comment that reads as it did before the reader's last change comes from an older
 * copy of the file (#561), and is made to read as they left it, given to an agent or
 * not. Unless that was meant, which is only counted: the whole file is as it once was
 * (`HandedOffRecord.versions`), put back by git, say, or nothing else in it is new, as
 * when another app of the reader's reopened the comment. Or because it has been put right
 * often enough (`isMeant`).
 *
 * `mine` is the page's text and `base` the last version it knew to be on disk. `waits`
 * says a comment still waits to be told to the agent (`waitsInReview`).
 */
export function keepUnheardWords(
  { base, mine, disk, isMeant = false }: Texts,
  record: HandedOffRecord | undefined,
  waits: (c: MdComment) => boolean = () => false,
): KeptWords | null {
  if (!record || wentOn(record, base, disk)) return null;
  const { comments, cleanMarkdown: page } = parseComments(mine);
  const there = new Map<string, MdComment[]>();
  for (const c of parseComments(disk).comments) there.set(c.id, [...(there.get(c.id) ?? []), c]);
  // Finished or opened once, it counts only if it was open on disk: until then nobody
  // but this page can have finished it, or seen it open again.
  const before = base === mine ? comments : parseComments(base).comments;
  const wasOpen = new Set(before.filter(isOpen).map(wordsKey));
  const isSettled = (c: MdComment) => {
    const how = record.settled?.[wordsKey(c)];
    if (how === undefined || isUndone(how)) return false;
    return isReplaced(how) || wasOpen.has(wordsKey(c));
  };
  const kept = comments.filter((c) => {
    if (!isOpen(c) || !changedSinceGiven(record, c) || isSettled(c)) return false;
    const copies = there.get(c.id);
    if (copies?.some(isOpen)) return false;
    // The agent is told to read it again, so it has to read there as it does here.
    return !copies?.some((x) => wordsKey(asKnown(x, [c])) === wordsKey(c)) || !waits(c);
  });

  const unread = new Map(kept.map((c) => [c.id, c]));
  const known = { comments, before, record };
  let { text, opened, restored } = putRight(disk, known, unread);
  const lost: MdComment[] = [];
  let undone = 0;
  const gone = kept.filter((c) => !there.has(c.id));
  const isPutBack = wasVersion(record, disk) && !isOnlyWithout(base, gone, disk);
  if (isPutBack) {
    undone = opened.size + restored.size + gone.length;
    ({ text, opened, restored } = putRight(disk, known, undefined, false));
  } else if (isMeant || (restored.size > 0 && isAlone(base, disk, known))) {
    undone = opened.size + restored.size;
    ({ text, opened, restored } = putRight(disk, known, unread, false));
    undone -= opened.size + restored.size;
  }
  for (const c of isPutBack ? [] : gone) {
    const next = putBack(text, page, c);
    if (next === null) lost.push(c);
    else {
      text = next;
      opened.add(c.id);
    }
  }
  if (opened.size + restored.size + undone + lost.length === 0) return null;
  return {
    text,
    opened: parseComments(text).comments.filter((c) => opened.has(c.id)),
    lost,
    restored: restored.size,
    undone,
  };
}

/**
 * Whether taking `gone` out of `base` makes it `disk`: an agent that finished them does
 * that too, and can leave the file as it was before they were added.
 */
function isOnlyWithout(base: string, gone: readonly MdComment[], disk: string): boolean {
  const ids = new Set(gone.map((c) => c.id));
  const isGone = (c: MdComment | null) => c !== null && ids.has(c.id);
  return (
    ids.size > 0 &&
    disk === transformCommentMarkers(base, (c) => ({ type: isGone(c) ? 'remove' : 'keep' }))
  );
}

/** What `leftSince` goes by. */
interface Known {
  comments: readonly MdComment[];
  before: readonly MdComment[];
  record: HandedOffRecord;
}

/**
 * `disk` with the comments in `unread` open again, and with `older` the ones that read as
 * they did before the reader's last change made to read as they left them.
 */
function putRight(
  disk: string,
  known: Known,
  unread: ReadonlyMap<string, MdComment> = new Map(),
  older = true,
) {
  const { before, record } = known;
  const [opened, restored] = [new Set<string>(), new Set<string>()];
  const had = new Set(before.flatMap((c) => c.replies ?? []).map((r) => r.id));
  const given = givenReplyIds(record);
  const text = transformCommentMarkers(disk, (c) => {
    const own = c && (unread.get(c.id) ?? (older ? leftSince(c, known) : undefined));
    if (own === undefined || !c) return { type: 'keep' };
    if (own === null) {
      restored.add(c.id);
      return { type: 'remove' };
    }
    // What the agent finished in an older copy it finished without the newest words,
    // unless it was given those.
    const open = unread.has(c.id) || (isOpen(own) && (isOpen(c) || !isGiven(record, own)));
    (open && !isOpen(c) ? opened : restored).add(c.id);
    const read = asRead(c, known);
    const hasOldWords = isOlder(read, own, record);
    const isOld = hasOldWords || !unread.has(c.id);
    const isDeleted = (reply: CommentReply) =>
      had.has(reply.id) ||
      (hasOldWords && read.replies!.some((r) => r.id === reply.id && isReaders(r, own))) ||
      // Theirs, from before replies said so: coming in, it is taken for an agent's.
      (reply.agent !== false && given.has(reply.id));
    return { type: 'replace', comment: asLeft(c, own, { isOld, isDeleted, open }) };
  });
  return { text, opened, restored };
}

/** Whether `disk` differs from `base` in nothing but what `putRight` would undo. */
function isAlone(base: string, disk: string, known: Known): boolean {
  // The same older copy, saved once more.
  if (wasOlderCopy(known.record, disk)) return false;
  const { text, opened } = putRight(disk, { ...known, comments: known.before });
  const plain = (raw: string) =>
    transformCommentMarkers(raw, (c) =>
      c
        ? {
            type: 'replace',
            comment: { ...c, resolved: undefined, status: getEffectiveStatus(c) },
          }
        : { type: 'keep' },
    );
  return opened.size === 0 && plain(text) === plain(base);
}

/** Whether `theirs` has words on record that are not the reader's last (`mine`): a copy from before those. */
const isOlder = (theirs: MdComment, mine: MdComment, record: HandedOffRecord) =>
  wordsKey(theirs) !== wordsKey(mine) && isOldWords(record.settled?.[wordsKey(theirs)]);

/**
 * For `c` in a newer version of the file, when it is as it was before the reader's last
 * change to it: the comment as they left it, or null when they deleted it.
 */
function leftSince(c: MdComment, from: Known): MdComment | null | undefined {
  const { comments, before, record } = from;
  const { settled = {} } = record;
  const known = before.filter((x) => x.id === c.id);
  const mine = comments.find((x) => x.id === c.id) ?? known[0];
  const isKnown = (x: MdComment) =>
    known.some((k) => wordsKey(k) === wordsKey(x) && isOpen(k) === isOpen(x));
  const read = asRead(c, from);
  if (!mine) return finishedBy(record, read) === 'deleted' ? null : undefined;
  // As the last version had it: what the reader did since is not saved yet.
  if (isKnown(read)) return undefined;
  if (wordsKey(read) === wordsKey(mine)) {
    // Anything new on it, as a question that opens it again, is no older copy.
    const isStale = isOpen(c) && !isOpen(mine) && finishedBy(record, read) === 'resolved';
    return isStale ? mine : undefined;
  }
  if (!isOlder(read, mine, record)) return undefined;
  // Changed again or deleted in another window, which this one has not heard of: left to
  // that one.
  if (isReplaced(settled[wordsKey(mine)])) return undefined;
  const has = new Set(mine.replies?.map((r) => r.id));
  const news = (read.replies ?? []).filter((r) => !isReaders(r, c) && !has.has(r.id));
  const answered = { ...mine, replies: [...(mine.replies ?? []), ...news] };
  const how = isKnown(mine) ? finishedBy(record, answered, { stands: true }) : undefined;
  if (how === 'deleted') return undefined;
  if (how === 'resolved') return { ...mine, resolved: true, status: 'resolved' };
  // An answer they have not seen opens it again, as with the same words.
  return news.length > 0 && isOpen(c) ? { ...mine, resolved: false, status: 'open' } : mine;
}

/**
 * `c` with word of whose its replies are, which an agent can leave out, or sign as a
 * person: as in the copies in `known`. Any other from `at` on is an agent's.
 */
function asKnown(c: MdComment, known: readonly MdComment[], at = 0): MdComment {
  const copies = new Map(known.flatMap((x) => (x.replies ?? []).map((r) => [r.id, r])));
  const replies = c.replies?.map((r, i) => {
    if (!isReaders(r, c)) return r;
    const copy = copies.get(r.id);
    const agent = copy ? (r.agent ?? copy.agent) : i >= at ? true : r.agent;
    return agent === r.agent ? r : { ...r, agent };
  });
  return { ...c, replies };
}

/**
 * `c` as the record has it, when it does, else as `asKnown`. What an agent said since is
 * last there: a reply of the reader's before that is one they have deleted.
 */
function asRead(c: MdComment, { comments, before, record }: Known): MdComment {
  if (isOnRecord(record, c)) return c;
  const copies = [...comments, ...before].filter((x) => x.id === c.id);
  for (let at = c.replies?.length ?? 0; at > 0; at--) {
    const read = asKnown(c, copies, at);
    if (isOnRecord(record, read)) return read;
  }
  return asKnown(c, copies);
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
 * `theirs` as the reader left it (`mine`), with every answer of the agent's in either.
 * `isDeleted` says whether one that is not in `mine` was.
 */
function asLeft(
  theirs: MdComment,
  mine: MdComment,
  as: { isOld: boolean; isDeleted: (reply: CommentReply) => boolean; open: boolean },
): MdComment {
  // Theirs can be written over from a copy read before the last change to it.
  const left = new Map(mine.replies?.map((r) => [r.id, r]));
  const replies = (theirs.replies ?? [])
    .filter((r) => left.has(r.id) || !as.isDeleted(r))
    .map((r) => {
      const here = left.get(r.id);
      if (here && isReaders(here, mine)) return here;
      return here?.agent !== undefined && r.agent === undefined ? { ...r, agent: here.agent } : r;
    });
  // Ones that are missing go before the next one that is there, else last: what is new
  // was said without them.
  let at = replies.length;
  for (const r of [...left.values()].reverse()) {
    const there = replies.findIndex((x) => x.id === r.id);
    if (there === -1) replies.splice(at, 0, r);
    else at = there;
  }
  // From an older copy only its place is theirs: they can have rewritten the text there.
  const { anchor, contextBefore, contextAfter } = theirs;
  const next: MdComment = {
    ...(as.isOld ? { ...mine, anchor, contextBefore, contextAfter } : theirs),
    text: mine.text,
    replies: replies.length > 0 ? replies : undefined,
    resolved: theirs.resolved,
    status: theirs.status,
  };
  if (isOpen(theirs) === as.open) return next;
  return { ...next, resolved: !as.open, status: as.open ? 'open' : 'resolved' };
}

const isReaders = (r: CommentReply, c: MdComment) => isReaderReply(c, r);

/** What the reader wrote on `c`, their replies included. */
export const readersWords = (c: MdComment): string =>
  wordsOf({ ...c, replies: c.replies?.filter((r) => isReaders(r, c)) });

/**
 * `raw` with comment `c` of `page` (a text without comments) put back: where it
 * was, else at what its line became, else at the end, for the reader to place.
 */
export function putBack(raw: string, page: string, c: MdComment): string | null {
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
export function holding(raw: string, c: MdComment): string | null {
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

/** What the toast says of what `keepUnheardWords` did, a sentence or two for each. */
export function keptWordsMessages(
  kept: (Pick<KeptWords, 'restored' | 'undone'> & { opened: { length: number } }) | null,
): string[] {
  if (!kept) return [];
  const { opened, restored, undone } = kept;
  const changes = (n: number) =>
    n === 1 ? 'your change to a comment' : `your changes to ${n} comments`;
  const messages: string[] = [];
  if (opened.length === 1) {
    messages.push(
      "The agent finished a comment before you sent your change to it. It's open again.",
    );
  } else if (opened.length > 1) {
    messages.push(
      `The agent finished ${opened.length} comments before you sent your changes to them. They're open again.`,
    );
  }
  if (restored > 0) {
    const back = restored === 1 ? 'Your change is back.' : 'Your changes are back.';
    messages.push(`An older copy of this file was saved over ${changes(restored)}. ${back}`);
  }
  if (undone > 0) {
    const were = undone === 1 ? 'was' : 'were';
    messages.push(`${changes(undone).replace('y', 'Y')} ${were} undone in the file.`);
  }
  return messages;
}
