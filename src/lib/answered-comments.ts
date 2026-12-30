import type { MdComment } from '../types';
import { getEffectiveStatus } from '../types';

/**
 * Ids of comments whose thread carries a reply from someone other than
 * whoever raised it.
 *
 * This is remove mode's only durable progress signal. It keeps no resolved
 * status, and a question's marker now survives the round that answered it, so
 * without this an answered question looks exactly like one the agent never
 * reached.
 *
 * Each reply's own `agent` stamp decides when it has one (#102). For replies
 * written before the stamp existed, the rest of this note applies: both names
 * are read out of the file, deliberately. An earlier version
 * compared each reply against the reader's live display name, which rewrote
 * history on every rename: changing yourself from "Dennis" to "Dennis J" made
 * every comment you had self-replied to flip to answered at once, because the
 * stored reply author stopped matching you. Marker authors do not move.
 *
 * An unattributed reply counts as unanswered. A false negative costs a glance
 * at a card; a false positive hides a question that never got an answer.
 */
export function computeAnsweredCommentIds(comments: readonly MdComment[]): Set<string> {
  return new Set(
    comments.filter((c) => c.replies?.some((r) => isAgentReply(r, c.author))).map((c) => c.id),
  );
}

/**
 * Identifies a reply by its id and its text. `editReply` keeps the id, so the
 * id alone would call a corrected reply already sent and the correction would
 * never reach the agent. The hash is only there to tell two texts apart, not to
 * protect anything, so a small string hash (djb2) is enough.
 */
export function replyKey(reply: NonNullable<MdComment['replies']>[number]): string {
  return `${reply.id}~${hashText(reply.text)}`;
}

function hashText(text: unknown): string {
  // A render path again: a hand-edited marker can lack the text.
  const s = typeof text === 'string' ? text : '';
  let hash = 5381;
  for (let i = 0; i < s.length; i++) {
    hash = (Math.imul(hash, 33) + s.charCodeAt(i)) >>> 0;
  }
  return hash.toString(36);
}

const FILE_TAG = /^in~[0-9a-z]+~/;
const TEXT_KEY = /^text~[0-9a-z]+~/;
const AGAIN_KEY = /^again~[0-9a-z]+~/;

/** Which file a key is about: a copy of one holds the same comment and reply ids. */
const fileTag = (file: string): string => `in~${hashText(file)}~`;
const untagged = (key: string): string => key.replace(FILE_TAG, '');

/** What a key is about: a comment's wording, its being looked at again, or one reply. */
export function subjectOf(key: string): string {
  const bare = untagged(key);
  const tag = key.slice(0, key.length - bare.length);
  return TEXT_KEY.test(bare) || AGAIN_KEY.test(bare)
    ? tag + bare.replace(/~[0-9a-z]+~/, '~~')
    : tag + bare.slice(0, bare.lastIndexOf('~'));
}

/** Identifies a comment by its id and its wording, so a reworded one is new. */
const textKey = (c: MdComment): string => `text~${hashText(c.text)}~${c.id}`;

/**
 * Identifies one wish of the reader's (`wish`) to have a comment looked at
 * again after the agent's answer, which is still the last word on it.
 */
export const againKey = (id: string, wish: string): string => `again~${hashText(wish)}~${id}`;

/** The `againKey`s among `keys`, which are all about one file, by comment id. */
export function againKeysById(keys: readonly string[]): Map<string, string> {
  const again = keys.map(untagged).filter((key) => AGAIN_KEY.test(key));
  return new Map(again.map((key) => [key.replace(AGAIN_KEY, ''), key]));
}

/** Whether `keys` hold a wording of comment `id`, in any file. */
export const nameWording = (keys: readonly string[], id: string): boolean =>
  keys.map(untagged).some((key) => TEXT_KEY.test(key) && key.replace(TEXT_KEY, '') === id);

/**
 * Open comments whose last reply is not an agent's, mapped to that reply's key
 * (`replyKey`): the reviewer answered after the agent's last reply, so the
 * thread needs the agent again even when it was sent in an earlier batch.
 * Without this a reply on a sent thread never enables Send and never reaches
 * the agent.
 *
 * The key is what separates "this reply already went out" from "a newer one is
 * waiting": a sent thread counts as unsent again only for a reply the session
 * has not recorded as sent, and an edited reply is a new key. A resolved thread
 * is left out in either mode: a closing "thanks" must not send it back, and no
 * card offers a reply field on a resolved thread to begin with (#159).
 */
export function computeUserRepliedLast(comments: readonly MdComment[]): Map<string, string> {
  const lastReplyKeys = new Map<string, string>();
  for (const c of comments) {
    const last = c.replies?.[c.replies.length - 1];
    if (
      last !== undefined &&
      !isAgentReply(last, c.author) &&
      getEffectiveStatus(c) !== 'resolved'
    ) {
      lastReplyKeys.set(c.id, replyKey(last));
    }
  }
  return lastReplyKeys;
}

/**
 * The keys that say how each comment in `file` stands: its wording, and the
 * reviewer's last word on its thread (a reply, or, with `revisit`, an
 * `againKey`). A send hands them over with the comment, and a sent comment is
 * offered again once one of them is new.
 */
export function standingKeys(
  comments: readonly MdComment[],
  file: string,
  revisit?: (c: MdComment) => string | null,
): Map<string, string[]> {
  const repliedLast = computeUserRepliedLast(comments);
  const tag = fileTag(file);
  return new Map(
    comments.map((c) => {
      const last =
        repliedLast.get(c.id) ?? (getEffectiveStatus(c) === 'resolved' ? null : revisit?.(c));
      return [c.id, [textKey(c), ...(last ? [last] : [])].map((key) => tag + key)];
    }),
  );
}

/** What one review has sent: comment ids, and the keys that went with them
 *  (`standingKeys`), oldest first. */
export interface Sent {
  commentIds: ReadonlySet<string>;
  keys: ReadonlySet<string>;
}

export function sentInSession(s: {
  sentCommentIds: readonly string[];
  sentReplyIds?: readonly string[];
}): Sent {
  return { commentIds: new Set(s.sentCommentIds), keys: new Set(s.sentReplyIds) };
}

interface Newest {
  /** The key that went out last about each thing (`subjectOf`). */
  last: ReadonlyMap<string, string>;
  /** The things some file is on record for, without the file. */
  filed: ReadonlySet<string>;
}

const newestIn = new WeakMap<ReadonlySet<string>, Newest>();
function newestSent(keys: ReadonlySet<string>): Newest {
  let newest = newestIn.get(keys);
  if (!newest) {
    const all = [...keys];
    newest = {
      last: new Map(all.map((k) => [subjectOf(k), k])),
      filed: new Set(all.filter((k) => FILE_TAG.test(k)).map((k) => subjectOf(untagged(k)))),
    };
    newestIn.set(keys, newest);
  }
  return newest;
}

/**
 * Whether `key` says something other than what last went out. A reply that
 * answered a question is on record with no file.
 */
export function isNewKey(sent: ReadonlySet<string>, key: string): boolean {
  const { last } = newestSent(sent);
  const bare = untagged(key);
  const before = last.get(subjectOf(key)) ?? last.get(subjectOf(bare));
  return before === undefined || untagged(before) !== bare;
}

/**
 * The comments of a batch the agent has to look at although an answer of its
 * own may be the last word in the thread: the ones among `keys` the reader
 * reworded or reopened after it (`againKey`), and the ones that changed since
 * it was sent them `before` from the same file, as an answer to what they said
 * then can still land after the send. One that stands as it last went out is
 * left alone: a window that had not heard of that send sent it again. `keys`
 * holds each comment's together, its wording first (`standingKeys`).
 */
export function toRevisit(ids: readonly string[], keys: readonly string[], before: Sent): string[] {
  const { last, filed } = newestSent(before.keys);
  const revisit = new Set<string>();
  // Each comment by its wording, in each file of the batch that has it.
  const worded = new Map<string, { key: string; changed: boolean }[]>();
  let current: { key: string; changed: boolean } | undefined;
  for (const key of keys) {
    const bare = untagged(key);
    const changed = isNewKey(before.keys, key);
    if (TEXT_KEY.test(bare)) {
      const id = bare.replace(TEXT_KEY, '');
      current = { key, changed };
      worded.set(id, [...(worded.get(id) ?? []), current]);
    } else if (changed) {
      if (current) current.changed = true;
      if (AGAIN_KEY.test(bare)) revisit.add(bare.replace(AGAIN_KEY, ''));
    }
  }
  for (const id of ids) {
    if (!before.commentIds.has(id)) continue;
    const texts = worded.get(id);
    // By its id alone when the batch or the record names no wording, and so no file.
    const byId = !texts?.some(({ key }) => filed.has(subjectOf(untagged(key))));
    if (byId || texts?.some((t) => t.changed && last.has(subjectOf(t.key)))) revisit.add(id);
  }
  return [...revisit];
}

/** Whether a review sent `key` from `file`. An answer to a question names no file. */
export const wentOut = (sent: Sent, file: string, key: string): boolean =>
  sent.keys.has(key) || sent.keys.has(fileTag(file) + key);

/** Whether a review recorded a wording for the comment that stands so (`standingKeys`). */
export const isWordingKnown = (sent: Sent, standing: readonly string[] = []): boolean =>
  standing.some((k) => TEXT_KEY.test(untagged(k)) && newestSent(sent.keys).last.has(subjectOf(k)));

/**
 * Whether a comment has gone to the agent as it stands now (`standing`, see
 * `standingKeys`), in any of these. A sent comment that is reworded, replied
 * on, or marked to be looked at again counts as unsent until that goes out too,
 * which is what keeps the banner's Send and the card's "Sent" badge in
 * agreement. A wording or a reply has to be the last one that went out: put
 * back as it once was, it is news again.
 */
export function isCommentSent(
  id: string,
  sent: readonly Sent[],
  standing: ReadonlyMap<string, readonly string[]>,
): boolean {
  return sent.some(({ commentIds, keys }) => {
    const { last, filed } = newestSent(keys);
    return (
      commentIds.has(id) &&
      (standing.get(id) ?? []).every((key) => {
        const sentLast = last.get(subjectOf(key));
        if (sentLast !== undefined) return sentLast === key;
        const bare = untagged(key);
        // It went out from a copy of this file, which says nothing of this one.
        if (filed.has(subjectOf(bare))) return false;
        // Recorded by an earlier version, which named no file and no wording.
        const older = last.get(subjectOf(bare));
        return older === undefined ? TEXT_KEY.test(bare) : older === bare;
      })
    );
  });
}

/**
 * A reply's own stamp when it has one (#102): comparing names mistook a
 * colleague's reply, or the reader's own after a rename, for an agent's.
 * Replies written before the stamp existed fall back to that comparison.
 */
export function isAgentReply(
  reply: NonNullable<MdComment['replies']>[number],
  commentAuthor: string,
): boolean {
  // Only a real boolean: a hand-edited "true" or 1 is not mdr's stamp, and
  // falls back like an unstamped reply rather than reading as a person's.
  if (typeof reply.agent === 'boolean') return reply.agent;
  return Boolean(reply.author) && reply.author !== commentAuthor;
}
