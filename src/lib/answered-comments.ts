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

const TEXT_KEY = /^text~[0-9a-z]+~/;
const AGAIN_KEY = /^again~[0-9a-z]+~/;

/** Identifies a comment by its id and its wording, so a reworded one is new. */
const textKey = (c: MdComment): string => `text~${hashText(c.text)}~${c.id}`;

/**
 * Identifies the reader's wish to have a comment looked at again after the
 * agent's answer `answerKey` (`replyKey`), which is still the last word on it.
 */
export const againKey = (id: string, answerKey: string): string =>
  `again~${hashText(answerKey)}~${id}`;

/** The comments among `keys` that the agent has to look at again (`againKey`). */
export function revisitedIds(keys: Iterable<string>): string[] {
  const ids = [...keys].filter((k) => AGAIN_KEY.test(k)).map((k) => k.replace(AGAIN_KEY, ''));
  return [...new Set(ids)];
}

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
 * The keys that say how each comment stands: its wording, and the reviewer's
 * last word on its thread (a reply, or, with `revisit`, an `againKey`). A send
 * hands them over with the comment, and a sent comment is offered again once
 * one of them is new.
 */
export function standingKeys(
  comments: readonly MdComment[],
  revisit?: (c: MdComment) => string | null,
): Map<string, string[]> {
  const repliedLast = computeUserRepliedLast(comments);
  return new Map(
    comments.map((c) => {
      const last =
        repliedLast.get(c.id) ?? (getEffectiveStatus(c) === 'resolved' ? null : revisit?.(c));
      return [c.id, last ? [textKey(c), last] : [textKey(c)]];
    }),
  );
}

/** What one review has sent, by the session's record or this tab's: comment
 *  ids, and the keys that went with them (`standingKeys`), oldest first. */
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

/** The wording each comment last went out with, by id. */
const textsSent = new WeakMap<ReadonlySet<string>, ReadonlyMap<string, string>>();
function lastTextSent(keys: ReadonlySet<string>, id: string): string | undefined {
  let texts = textsSent.get(keys);
  if (!texts) {
    const all = [...keys].filter((k) => TEXT_KEY.test(k));
    texts = new Map(all.map((k) => [k.replace(TEXT_KEY, ''), k]));
    textsSent.set(keys, texts);
  }
  return texts.get(id);
}

/**
 * Whether a comment has gone to the agent as it stands now (`standing`, see
 * `standingKeys`), in any of these. A sent comment that is reworded, replied
 * on, or marked to be looked at again counts as unsent until that goes out too,
 * which is what keeps the banner's Send and the card's "Sent" badge in
 * agreement. One sent before wordings were recorded is judged without it.
 */
export function isCommentSent(
  id: string,
  sent: readonly Sent[],
  standing: ReadonlyMap<string, readonly string[]>,
): boolean {
  return sent.some(
    ({ commentIds, keys }) =>
      commentIds.has(id) &&
      (standing.get(id) ?? []).every((key) =>
        TEXT_KEY.test(key) ? (lastTextSent(keys, id) ?? key) === key : keys.has(key),
      ),
  );
}

/**
 * The ids the cards and highlights show as "Sent": every id a session recorded
 * or this tab just sent, minus those that have changed since (`isCommentSent`).
 * In the order they are listed.
 */
export function effectiveSentCommentIds(
  sent: readonly Sent[],
  standing: ReadonlyMap<string, readonly string[]>,
): string[] {
  const ids = new Set(sent.flatMap(({ commentIds }) => [...commentIds]));
  return [...ids].filter((id) => isCommentSent(id, sent, standing));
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
