import { getEffectiveStatus, type CommentReply, type MdComment } from '../types';
import { againKey, isAgentReply, replyKey, subjectOf } from './answered-comments';
import { hashDocKey } from './comment-drafts';
import { transformCommentMarkers } from './comment-parser';
import { mergeReaderEdit, textKeyOf, type ReaderEdit, type ToldEdit } from './reader-edits';

/**
 * What the reader has given an agent from one file, by Hand off or by a
 * review's Send, and what they have changed in its text since. Hand off counts
 * only what is not in here. The comments themselves keep no trace of it: a
 * marker says nothing about whether anyone was handed it.
 */
export interface HandedOffRecord {
  /** When comments or edits last went out, epoch ms. */
  at?: number;
  /**
   * Each comment given, by id, with its text's hash: an edited comment is new
   * again. `REOPENED` for a thread the reader reopened after it was given.
   */
  comments: Record<string, string>;
  /** The reader's replies given, by `replyKey`, oldest first. */
  replies: string[];
  /** The comments whose last way out was a review's Send, not a copy, by id. */
  sent?: string[];
  /** The reader's edits to the text that no agent has been told of. */
  edit?: ReaderEdit;
  /**
   * The text whose edits went out last. While the file still holds it, copying
   * again tells of them again.
   */
  told?: string;
  /**
   * The `at` of the last telling taken from a review (`ToldEdit`). A review
   * keeps listing it, and it must not clear what the reader changes later.
   */
  heard?: number;
  /**
   * Threads the agent answered that the reader has reworded or reopened since:
   * the comment's id with the key of that answer and when they did (`wishFor`).
   * While that answer is the last word, the prompt has to say that it does not
   * settle the comment.
   */
  again?: Record<string, string>;
  /**
   * What the reader did about comments, by how those read then. By `wordsKey`, the
   * ones that stay finished once a newer version of the file finishes them, sent or
   * not: the reader resolved or deleted them ('finished'), or has written something
   * else there since ('replaced', also how an older copy is known), or they were
   * opened again once already ('opened', by `keepUnheardWords`; 'opened-replaced' once
   * they wrote something else). Other words are another key. And every one they
   * 'resolved' or 'deleted' by hand, given to an agent or not, with the ids of the answers
   * it had (`finishedBy`): open again as it was, it comes from an older copy. With
   * `UNDONE` in front, what someone else undid on purpose since (`recordUndone`): it can
   * come back (`git stash pop`), and is what older copies are known by once it has.
   */
  settled?: Record<string, string>;
  /**
   * The versions of the file with comments in them that the reader's saves went over
   * (`hashDocKey`), oldest first. One of these on disk again was put back by something
   * that knew it, such as git: an older copy an agent saves has its own changes in it.
   * With a `!`, one of those older copies, so not one of these.
   */
  versions?: string[];
}

/** What Hand off has to offer for a file. */
export interface HandoffState {
  /** The reader's comments no agent has been given: the button's count. */
  fresh: number;
  /** The reader changed the text since an agent was last told. */
  edited: boolean;
  /** Nothing new, but there is something to copy again: when it last went out. */
  givenAt: number | null;
}

/** One file's share of something that just reached the agent. */
export interface Given {
  path: string;
  comments: readonly MdComment[];
  /** The edit on record when the agent was told of it. */
  edit?: ReaderEdit;
  /** Every comment in the file, when `comments` is not all there is. */
  inFile?: readonly MdComment[];
  /** A review sent them, rather than Hand off copying them. */
  byReview?: boolean;
  /**
   * Whether a reply (`replyKey`) went out, when some in `comments` may be newer
   * than that. Left out, all of them did.
   */
  wentOut?: (reply: string) => boolean;
}

/** How a card says its comment has gone out. */
export type GivenMark = 'sent' | 'handed-off';

/** In place of a hash: given, then resolved, then reopened, so it is new again. */
const REOPENED = '';

/** In front of a `settled` entry, see there. */
const UNDONE = 'undone-';

/** Comment ids and reply keys kept per file, past those still in it; the oldest go first. */
const MAX_PER_FILE = 500;
const MAX_VERSIONS = 100;

const textHash = (c: MdComment) => hashDocKey(String(c.text));

/**
 * The reader's last word on a thread, or null when it is the agent's or there
 * is no reply. A thread the agent opened is only asked about once the reader
 * replied last (`handoffComments`).
 */
export function lastReaderReply(c: MdComment): string | null {
  const last = c.replies?.[c.replies.length - 1];
  if (last === undefined) return null;
  return c.agentInitiated || !isAgentReply(last, c.author) ? replyKey(last) : null;
}

export const isReaderReply = (c: MdComment, r: CommentReply): boolean =>
  c.agentInitiated ? r.agent !== true : !isAgentReply(r, c.author);

/** Every reply of the reader's on a thread, by key, oldest first. */
const readerReplies = (c: MdComment): string[] =>
  (c.replies ?? []).filter((r) => isReaderReply(c, r)).map(replyKey);

/** The ids of the reader's replies that an agent was given. */
export const givenReplyIds = (record: HandedOffRecord): Set<string> =>
  new Set(record.replies.map(subjectOf));

/** The agent's last word on a thread, or null when it is the reader's or there is no reply. */
function lastAnswer(c: MdComment): string | null {
  const last = c.replies?.[c.replies.length - 1];
  return last !== undefined && isAgentReply(last, c.author) ? replyKey(last) : null;
}

/** Each wish is its own: one reopened again on the same answer has to go out again. */
const wishFor = (answer: string, at: number) => `${answer}\n${at}`;

/**
 * The `againKey` of a comment the agent has to look at again although it has
 * the last word on it; null for any other.
 */
export function revisitKey(record: HandedOffRecord | undefined, c: MdComment): string | null {
  const answer = lastAnswer(c);
  const wish = record?.again?.[c.id];
  if (answer === null || wish === undefined) return null;
  // The bare answer is how the first builds noted it.
  return wish === answer || wish.startsWith(`${answer}\n`) ? againKey(c.id, wish) : null;
}

/** Whether `reply` is how the reader's reply last went out: put back as it once was, it is new. */
const isLastGiven = (replies: readonly string[], reply: string): boolean =>
  replies.findLast((k) => subjectOf(k) === subjectOf(reply)) === reply;

/** Whether an agent has been given the comment as it stands, last reply included. */
export function isGiven(record: HandedOffRecord | undefined, c: MdComment): boolean {
  if (!record || record.comments[c.id] === REOPENED) return false;
  const reply = lastReaderReply(c);
  if (reply !== null && !isLastGiven(record.replies, reply)) return false;
  return c.agentInitiated ? reply !== null : record.comments[c.id] === textHash(c);
}

/**
 * Whether the reader reworded, reopened or replied on a comment of theirs since an
 * agent was given it, and no agent has been given that. What the agent said since
 * is no sign that it read it.
 */
export function changedSinceGiven(record: HandedOffRecord, c: MdComment): boolean {
  const given = record.comments[c.id];
  if (c.agentInitiated || given === undefined) return false;
  if (given !== textHash(c)) return true;
  // A send notes only the newest reply, so the ones before it went out with it.
  const replies = readerReplies(c);
  const known = givenReplyIds(record);
  const wasGiven = (key: string) => known.has(subjectOf(key));
  const last = replies.findLastIndex(wasGiven);
  return replies.some((key, i) => (wasGiven(key) ? !isLastGiven(record.replies, key) : i > last));
}

/** An answer to a decision counts with the words given with it, which can stay the same. */
const wordsHash = (c: MdComment) => {
  const answers = (c.replies ?? []).filter((r) => r.verdict !== undefined && isReaderReply(c, r));
  const verdicts = answers.length > 0 ? [answers.map((r) => [r.id, r.verdict])] : [];
  return hashDocKey(JSON.stringify([c.text, ...readerReplies(c), ...verdicts]));
};

/** A comment as the reader left it: its id, its text and their replies. */
export const wordsKey = (c: MdComment): string => `${c.id}~${wordsHash(c)}`;

/** The same, where the record says how they finished it. */
const finishKey = (c: MdComment): string => `${c.id}~t${wordsHash(c)}`;

/** Whether the record has the comment as it reads, or how the reader finished it. */
export const isOnRecord = ({ settled = {} }: HandedOffRecord, c: MdComment): boolean =>
  settled[wordsKey(c)] !== undefined || settled[finishKey(c)] !== undefined;

const answerIds = (c: MdComment): string[] =>
  (c.replies ?? []).filter((r) => !isReaderReply(c, r)).map((r) => r.id);

/** What a `finishKey` entry says: how, and the ids of the answers the comment had. */
const readFinish = (entry: string | undefined): [how: string | undefined, had: string[]] => {
  const [how, ...had] = entry?.split('\n') ?? [];
  return [how, had];
};
const isDelete = (entry: string) => readFinish(entry)[0]?.endsWith('deleted') ?? false;

/**
 * How the reader finished `c` as it reads, or read before a change of theirs, by hand and
 * in any window. Undefined when it has an answer they did not have on it: that is news.
 * `stands` leaves out what was undone since.
 */
export function finishedBy(
  { settled = {} }: HandedOffRecord,
  c: MdComment,
  { stands = false } = {},
): 'resolved' | 'deleted' | undefined {
  const counts = (entry: string | undefined) => !(stands && isUndone(entry));
  const [how, had] = readFinish(settled[finishKey(c)]);
  const isNew = (known: readonly string[]) => answerIds(c).some((id) => !known.includes(id));
  if (how === undefined && settled[wordsKey(c)] === undefined) return undefined;
  const deletes = Object.entries(settled).filter(
    ([key, entry]) => isAbout(key, c.id) && isDelete(entry) && counts(entry),
  );
  if (deletes.length > 0) {
    return isNew(deletes.flatMap(([, entry]) => readFinish(entry)[1])) ? undefined : 'deleted';
  }
  return how?.endsWith('resolved') && counts(how) && !isNew(had) ? 'resolved' : undefined;
}

/** Whether the file once was `raw` as a whole, before a save of the reader's. */
export const wasVersion = (record: HandedOffRecord | undefined, raw: string): boolean =>
  record?.versions?.includes(hashDocKey(raw)) ?? false;

/** Whether the file went on from `before` to a version it had later (`git stash pop`). */
export function wentOn(record: HandedOffRecord, before: string, raw: string): boolean {
  const [from, to] = [before, raw].map((x) => record.versions?.indexOf(hashDocKey(x)) ?? -1);
  return from !== -1 && to > from;
}

/** Whether `raw` was an older copy that a save of the reader's went over. */
export const wasOlderCopy = (record: HandedOffRecord, raw: string): boolean =>
  record.versions?.includes(`!${hashDocKey(raw)}`) ?? false;

/** Whether the reader has written something else since a comment read as this entry's key. */
export const isReplaced = (how: string | undefined): boolean =>
  how === 'replaced' || how === 'opened-replaced';

/** The same, or did before someone else undid that: what an older copy is known by. */
export const isOldWords = (how: string | undefined): boolean =>
  isReplaced(isUndone(how) ? how!.slice(UNDONE.length) : how);

/** Whether what a `settled` entry says was undone since, by someone else. */
export const isUndone = (how: string | undefined): boolean => how?.startsWith(UNDONE) ?? false;

export const isOpen = (c: MdComment): boolean => getEffectiveStatus(c) !== 'resolved';

/** The mark for a comment an agent has as it stands; null for one it does not have. */
export function givenMark(record: HandedOffRecord | undefined, c: MdComment): GivenMark | null {
  if (!isGiven(record, c)) return null;
  return record?.sent?.includes(c.id) ? 'sent' : 'handed-off';
}

/**
 * What each comment's card says went out. Open reviews know first
 * (`sentInReview`), and the record keeps it once they end. While a review that
 * can send this file's comments is open (`onOffer`), what went out before it is
 * offered again, so only its own sends count.
 */
export function givenMarks(
  comments: readonly MdComment[],
  record: HandedOffRecord | undefined,
  sentInReview: ReadonlySet<string>,
  onOffer: boolean,
): Map<string, GivenMark> {
  const marks = new Map<string, GivenMark>();
  for (const c of comments) {
    const mark = sentInReview.has(c.id)
      ? 'sent'
      : onOffer && !c.agentInitiated
        ? null
        : givenMark(record, c);
    if (mark) marks.set(c.id, mark);
  }
  return marks;
}

/**
 * Whether the record has yet to hear that a review sent the comment as it
 * stands. One the reader reopened is news once the reopening went out, or a
 * reply of theirs since (`wentOut`, by key): the agent may have answered that
 * already. A reply that did not go out, as the reader's last on a thread they
 * then resolved, is none. Without the wording a review sent (`wordingKnown`),
 * one on record with another is known too.
 */
export function isSendNews(
  record: HandedOffRecord | undefined,
  c: MdComment,
  wentOut: (key: string) => boolean,
  wordingKnown = true,
): boolean {
  // One Hand off had copied before is on record, but not as sent.
  if (isGiven(record, c)) return !record?.sent?.includes(c.id);
  const given = record?.comments[c.id];
  const replied = readerReplies(c).some(
    (reply) => wentOut(reply) && !isLastGiven(record?.replies ?? [], reply),
  );
  if (record && given === REOPENED) {
    const wish = record.again?.[c.id];
    return replied || (wish !== undefined && wentOut(againKey(c.id, wish)));
  }
  if (record && given === textHash(c)) return replied || !record.sent?.includes(c.id);
  return wordingKnown || given === undefined;
}

/** Whether a handoff of the file's text `raw` should say the reader edited it. */
export function hasEditsToTell(record: HandedOffRecord | undefined, raw: string): boolean {
  if (record?.edit) return true;
  return record?.told !== undefined && record.told === textKeyOf(raw);
}

/** `comments` is everything Hand off would copy (`handoffComments`), `raw` the file's text. */
export function handoffState(
  record: HandedOffRecord | undefined,
  comments: readonly MdComment[],
  raw: string,
): HandoffState {
  const fresh = comments.filter((c) => !isGiven(record, c)).length;
  const edited = record?.edit !== undefined;
  const again =
    fresh === 0 && !edited && (comments.length > 0 || hasEditsToTell(record, raw))
      ? (record?.at ?? null)
      : null;
  return { fresh, edited, givenAt: again };
}

/** Whether Hand off has anything to copy for the file. */
export function canHandOff(state: HandoffState | undefined): boolean {
  return !!state && (state.fresh > 0 || state.edited || state.givenAt !== null);
}

/**
 * `record` once the agent has heard that the reader left the text named `told`:
 * only what they changed after it stays.
 */
function withEditTold(record: HandedOffRecord, told: string | undefined): HandedOffRecord {
  if (told === undefined || !record.edit) return record;
  const { edit: current, ...rest } = record;
  return current.after === told ? rest : { ...rest, edit: { before: told, after: current.after } };
}

/** `keys`, oldest first, cut to the cap without losing any in `keep`. */
function capped(keys: readonly string[], keep: ReadonlySet<string>): string[] {
  let over = keys.length - MAX_PER_FILE;
  return over <= 0 ? [...keys] : keys.filter((k) => keep.has(k) || over-- <= 0);
}

type Settled = NonNullable<HandedOffRecord['settled']>;

/** `record` with its `settled` entries as `turn` has them (null: gone), and `added`. */
function withSettled<T extends HandedOffRecord>(
  record: T,
  turn: (key: string, how: string) => string | null,
  added: Settled = {},
): T {
  const { settled = {}, ...rest } = record;
  const left = Object.entries(settled).flatMap(([key, was]) => {
    const how = turn(key, was);
    return how === null ? [] : [[key, how]];
  });
  const all = Object.entries({ ...Object.fromEntries(left), ...added }).slice(-MAX_PER_FILE);
  if (JSON.stringify(all) === JSON.stringify(Object.entries(settled))) return record;
  return (all.length > 0 ? { ...rest, settled: Object.fromEntries(all) } : rest) as T;
}

/** Whether a `settled` key is one of comment `id`. */
const isAbout = (key: string, id: string) => key.slice(0, key.lastIndexOf('~')) === id;
const isAnyOf = (key: string, comments: readonly MdComment[]) =>
  comments.some((c) => isAbout(key, c.id));

/** What a `settled` entry comes to once `c`, as it reads now, is an agent's to handle again. */
function onceAnew(c: MdComment, key: string, how: string): string | null {
  if (!isAbout(key, c.id) || how === 'replaced') return how;
  // Opened again for other words, or gone back to and left since: those are only old now.
  const isWords = how === 'opened' || isOldWords(how);
  return isWords && key !== wordsKey(c) ? 'replaced' : null;
}

/** What a comment says, whoever says it: an agent's reply can be marked as one later. */
const said = (c: MdComment) =>
  JSON.stringify([c.text, ...(c.replies ?? []).map((r) => [r.id, r.text, r.verdict])]);

/** The comments in `raw`, without working out where they are. */
export function commentsIn(raw: string): MdComment[] {
  const found: MdComment[] = [];
  transformCommentMarkers(raw, (c) => {
    if (c) found.push(c);
    return { type: 'keep' };
  });
  return found;
}

/**
 * `record` when a save of the reader's is about to take the file from `before` to
 * `after`, which another window must know by the time it sees the file change: what
 * is open in the one and not in the other they finished themselves, and what reads
 * otherwise in it they replaced. What is open again (an undo) they did not finish.
 */
export function recordSending(
  record: HandedOffRecord | undefined,
  before: string,
  after: string,
): HandedOffRecord | undefined {
  if (before === after) return record;
  const [was, is] = [before, after].map(commentsIn);
  // One without comments has nothing older in it.
  let next = record;
  if (was.length > 0) {
    next ??= { comments: {}, replies: [] };
    const { settled = {} } = next;
    const isOld = was.some(
      (c) =>
        isOldWords(settled[wordsKey(c)]) ||
        (isOpen(c) && finishedBy(next!, c, { stands: true }) !== undefined),
    );
    next = withVersion(next, before, isOld ? '!' : '');
  }
  if (!next) return record;
  // The reader's own now, whoever saved the same before.
  next = withoutOlderCopy(next, after);
  const added: Settled = {};
  for (const c of was) {
    // More than one where someone copied words with their marker.
    const now = is.filter((x) => x.id === c.id);
    const key = wordsKey(c);
    // One opened again stays so noted: put back as it reads now, it was opened once.
    const wasOpened = record?.settled?.[key]?.startsWith('opened');
    const finished = isOpen(c) && !now.some(isOpen);
    if (now.length === 0 || finished) {
      const [, had] = readFinish(record?.settled?.[finishKey(c)]);
      const answers = new Set([...had, ...[c, ...now].flatMap(answerIds)]);
      added[finishKey(c)] = [now.length > 0 ? 'resolved' : 'deleted', ...answers].join('\n');
    }
    if (now.length > 0 && !now.some((x) => wordsKey(x) === key || said(x) === said(c))) {
      added[key] = wasOpened ? 'opened-replaced' : 'replaced';
    } else if (finished && record && changedSinceGiven(record, c)) {
      // Only what an agent was given is opened again for what it had not read.
      added[key] = wasOpened ? 'opened' : 'finished';
    }
  }
  return withSettled(next, newlyIn(was, is), added);
}

/**
 * For `withSettled`: what is noted once comments that read as `was` read as `is`. Only
 * what that brings back counts: a window that has not heard of a finish yet sends the
 * comment open as it was.
 */
function newlyIn(was: readonly MdComment[], is: readonly MdComment[]) {
  const reads = (c: MdComment) => `${wordsKey(c)} ${isOpen(c)}`;
  const touched = is.filter((c) => !was.some((x) => reads(x) === reads(c)));
  const open = is.filter((c) => isOpen(c) && !was.some((x) => x.id === c.id && isOpen(x)));
  const current = new Set(is.map(wordsKey).filter((key) => !was.some((c) => wordsKey(c) === key)));
  return (key: string, how: string): string | null => {
    if (how === 'opened') return how;
    if (current.has(key)) return how.endsWith('opened-replaced') ? 'opened' : null;
    if (isOldWords(how)) return how;
    return isAnyOf(key, isDelete(how) ? touched : open) ? null : how;
  };
}

/** `record` with the text `raw` as the last of its `versions`, or as the older copy it was. */
function withVersion(record: HandedOffRecord, raw: string, mark = ''): HandedOffRecord {
  const key = hashDocKey(raw);
  const { versions = [] } = record;
  if (versions.at(-1) === key || versions.includes(`!${key}`)) return record;
  const isKnown = versions.includes(key);
  const others = isKnown ? versions.filter((v) => v !== key) : versions;
  return { ...record, versions: [...others, isKnown ? key : mark + key].slice(-MAX_VERSIONS) };
}

function withoutOlderCopy(record: HandedOffRecord, raw: string): HandedOffRecord {
  if (!wasOlderCopy(record, raw)) return record;
  const old = `!${hashDocKey(raw)}`;
  return { ...record, versions: record.versions!.filter((v) => v !== old) };
}

/**
 * `record` once the file went from `before` to `after` by someone who meant to undo what
 * the reader did on its comments: as it reads now is how they are, until that comes back.
 */
export function recordUndone(
  record: HandedOffRecord | undefined,
  before: string,
  after: string,
): HandedOffRecord | undefined {
  // Gone back to and forward again, it is all noted, and can be gone back to once more.
  if (!record || before === after || wentOn(record, before, after)) return record;
  const [was, is] = [before, after].map(commentsIn);
  const turn = newlyIn(was, is);
  // The words that were the newest, so they are known as such when they come back.
  const left = was.map(wordsKey).filter((key) => !is.some((c) => wordsKey(c) === key));
  const known = left.filter((key) => record.settled?.[key] === undefined);
  const undone = withSettled(
    record,
    (key, how) => {
      const next = turn(key, how);
      if (next === how || how === 'finished') return next;
      return isUndone(how) ? how : UNDONE + how;
    },
    Object.fromEntries(known.map((key) => [key, `${UNDONE}newest`])),
  );
  // In this order: from the one it goes on to the other again (`wentOn`).
  const back = withoutOlderCopy(undone, after);
  return withVersion(wasVersion(back, after) ? back : withVersion(back, after), before);
}

/** `record` when the save that took it there from `before` did not land. */
export function recordNotSent(
  record: HandedOffRecord | undefined,
  before: HandedOffRecord | undefined,
  after: HandedOffRecord | undefined,
): HandedOffRecord | undefined {
  // Only what that save changed there: another one can have finished the same comment.
  const [was, noted] = [before?.settled ?? {}, after?.settled ?? {}];
  const undone = [...Object.keys(was), ...Object.keys(noted)].filter(
    (key) => was[key] !== noted[key] && record?.settled?.[key] === noted[key],
  );
  const back = undone.filter((key) => key in was).map((key) => [key, was[key]]);
  const turn = (key: string, how: string) => (undone.includes(key) ? null : how);
  if (!record) return record;
  const left = withSettled(record, turn, Object.fromEntries(back));
  // One another save has added to since stays: what is there more was on disk.
  if (before?.versions === after?.versions || !isSame(left.versions, after?.versions)) return left;
  return { ...left, versions: before?.versions };
}

const isSame = (a: readonly string[] = [], b: readonly string[] = []): boolean =>
  a.length === b.length && a.every((v, i) => v === b[i]);

/** `record` after comments, edits or both went to an agent at `at`. */
export function recordGiven(
  record: HandedOffRecord | undefined,
  { comments, edit, inFile = comments, byReview = false, wentOut }: Omit<Given, 'path'>,
  at: number,
): HandedOffRecord {
  const base = withEditTold(record ?? { comments: {}, replies: [] }, edit?.after);
  const ids = { ...base.comments };
  for (const c of comments) {
    // Again at the end, so the cap drops the longest unseen.
    delete ids[c.id];
    // An agent's thread is known by the reader's reply on it.
    if (!c.agentInitiated) ids[c.id] = textHash(c);
  }
  const known = givenReplyIds(base);
  const given = new Set(
    comments.flatMap((c) => {
      const replies = readerReplies(c);
      if (!wentOut) return replies;
      // A send names the newest only, and the ones before it went out with it. One
      // corrected since it was last given may have been corrected after the send.
      return replies
        .slice(0, replies.findLastIndex(wentOut) + 1)
        .filter((k) => wentOut(k) || !known.has(subjectOf(k)));
    }),
  );
  const replies = [...base.replies.filter((k) => !given.has(k)), ...given];
  const sent = new Set(base.sent);
  for (const c of comments) {
    sent.delete(c.id);
    if (byReview) sent.add(c.id);
  }
  const present = new Set(inFile.flatMap((c) => [c.id, ...readerReplies(c)]));
  return {
    // One they finished before word of it going out came stays finished.
    ...withSettled(base, (key, how) => {
      const c = comments.find((x) => isAbout(key, x.id));
      return c && isOpen(c) ? onceAnew(c, key, how) : how;
    }),
    at,
    ...(sent.size > 0 || base.sent ? { sent: capped([...sent], present) } : {}),
    comments: Object.fromEntries(capped(Object.keys(ids), present).map((id) => [id, ids[id]])),
    replies: capped(replies, present),
    // It covers whatever a review told before it, which the page may hear of only now.
    ...(edit ? { told: edit.after, heard: Math.max(base.heard ?? 0, at) } : {}),
  };
}

/** `record` after a review told its agent of the reader's edits. Taken once. */
export function recordEditTold(
  record: HandedOffRecord | undefined,
  { text, at }: ToldEdit,
): HandedOffRecord | undefined {
  if (at <= (record?.heard ?? 0)) return record;
  const heard = { ...(record ?? { comments: {}, replies: [] }), heard: at };
  if (!heard.edit) return heard;
  return { ...withEditTold(heard, text), at: Math.max(heard.at ?? 0, at), told: text };
}

/** `record` after the reader's save took the file from `before` (null: it was gone) to `after`. */
export function recordWrite(
  record: HandedOffRecord | undefined,
  before: string | null,
  after: string,
): HandedOffRecord | undefined {
  const previous = before === null ? null : textKeyOf(before);
  const next = textKeyOf(after);
  if (previous === next) return record;
  const { edit, ...rest } = record ?? { comments: {}, replies: [] };
  const merged = mergeReaderEdit(edit, previous, next);
  if (merged) return { ...rest, edit: merged };
  // The reader undid it, on a file with nothing else to remember.
  const { at, heard, again, settled, versions } = rest;
  return (at ?? heard ?? again ?? settled ?? versions) === undefined ? undefined : rest;
}

/** `record` once the reader reworded a comment (`c` as it was) at `at`. */
export function recordReworded(
  record: HandedOffRecord | undefined,
  c: MdComment,
  at: number,
): HandedOffRecord | undefined {
  const answer = lastAnswer(c);
  if (answer === null) return record;
  const { again, ...rest } = record ?? { comments: {}, replies: [] };
  const all = Object.entries({ ...again, [c.id]: wishFor(answer, at) });
  return { ...rest, again: Object.fromEntries(all.slice(-MAX_PER_FILE)) };
}

/** `record` once the reader reopened a comment at `at`: they want it looked at again. */
export function recordReopened(
  record: HandedOffRecord | undefined,
  c: MdComment,
  at: number,
): HandedOffRecord | undefined {
  const noted = recordReworded(record, c, at);
  if (!noted) return noted;
  const open = withSettled(noted, (key, how) => onceAnew(c, key, how));
  if (!isGiven(open, c)) return open;
  return { ...open, comments: { ...open.comments, [c.id]: REOPENED } };
}

/**
 * `record` once the page opened `comments` again for the reader at `at`: as good as
 * reopened by them, so they still have to go out. Once is all, for these words.
 */
export function recordOpenedAgain(
  record: HandedOffRecord | undefined,
  comments: readonly MdComment[],
  at: number,
): HandedOffRecord | undefined {
  const open = comments.reduce((r, c) => recordReopened(r, c, at), record);
  if (!open) return open;
  return withSettled(
    open,
    (_, how) => how,
    Object.fromEntries(comments.map((c) => [wordsKey(c), 'opened'])),
  );
}

const isStringMap = (v: unknown): v is Record<string, string> =>
  typeof v === 'object' &&
  v !== null &&
  !Array.isArray(v) &&
  Object.values(v).every((x) => typeof x === 'string');

const isStringList = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === 'string');

/** A stored record, or undefined for one this version cannot read. */
export function parseRecord(value: unknown): HandedOffRecord | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { at, comments, replies, sent, edit, told, heard, again, settled, versions } =
    value as Record<string, unknown>;
  if (!isStringMap(comments) || !isStringList(replies)) return undefined;
  const e = edit as Partial<ReaderEdit> | null | undefined;
  const readable =
    typeof e?.after === 'string' && (e.before === null || typeof e.before === 'string');
  return {
    comments,
    replies,
    ...(typeof at === 'number' ? { at } : {}),
    ...(isStringList(sent) ? { sent } : {}),
    ...(readable ? { edit: { before: e.before ?? null, after: e.after! } } : {}),
    ...(typeof told === 'string' ? { told } : {}),
    ...(typeof heard === 'number' ? { heard } : {}),
    ...(isStringMap(again) ? { again } : {}),
    ...(isStringMap(settled) ? { settled } : {}),
    ...(isStringList(versions) ? { versions } : {}),
  };
}

/** "at 2:14 PM" today, "Dec 27 at 2:14 PM" on another day. */
export function formatGivenAt(at: number, now: number = Date.now()): string {
  const when = new Date(at);
  const time = when.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (when.toDateString() === new Date(now).toDateString()) return `at ${time}`;
  return `${when.toLocaleDateString([], { month: 'short', day: 'numeric' })} at ${time}`;
}

/** The toast once Hand off has copied: what went, and what to do with it. */
export function copiedMessage({
  comments,
  files,
  edits,
}: {
  comments: number;
  files: number;
  edits: boolean;
}): string {
  const where = files > 1 ? ` in ${files} files` : '';
  const what =
    comments > 0
      ? `${comments} comment${comments === 1 ? '' : 's'}${where}${edits ? ' and your edits' : ''}`
      : 'a note about your edits';
  return `Copied ${what}. Now paste into your agent.`;
}
