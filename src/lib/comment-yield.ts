import {
  insertComment,
  moveComment,
  parseComments,
  removeComment,
  serializeComment,
  stripInlineFormatting,
  transformCommentMarkers,
} from './comment-parser';
import { remapSelection } from './selection-remap';
import { SELECTION_CONTEXT_LENGTH } from './selection-resolver';
import type { CardEditorTarget } from '../hooks/useCardDrafts';
import { getEffectiveStatus, type CommentReply, type MdComment } from '../types';

/**
 * Whether everything the reader changed between `base` (the disk version the
 * tab was built on) and `local` (the tab's text) sits inside comment markers:
 * a comment added, replied to, edited, resolved or deleted, and no prose.
 *
 * Such a change never needs to go over a newer version of the file. It is made
 * again on top of the new version instead (`carryCommentWork`), so the prose
 * someone else wrote is never written over with an older copy.
 */
export function isCommentOnlyChange(base: string, local: string): boolean {
  if (base === local) return false;
  try {
    return parseComments(base).cleanMarkdown === parseComments(local).cleanMarkdown;
  } catch {
    return false;
  }
}

/** Words the reader typed into a comment that has no place in the new version. */
export interface StrandedText {
  /** The card field they were typed in. */
  target: CardEditorTarget;
  text: string;
  /** What an edit was made to; empty for a new reply. */
  base: string;
}

export interface CarriedCommentWork {
  /** `disk` with the reader's comment work made again on it. */
  text: string;
  /** Comments the reader added, for their drafts to bring back. */
  added: MdComment[];
  stranded: StrandedText[];
  /** Comments the reader deleted that someone has changed since: they stay. */
  keptDeletes: number;
  /** Changes that could not be made again, and carry no words of the reader's. */
  dropped: number;
}

/** Set by the parser on every read, never written to the file. */
const COMPUTED: ReadonlySet<string> = new Set([
  'cleanOffset',
  'wordsAt',
  'anchorStale',
  'anchorElsewhere',
  'recoveredAnchor',
]);
/** Where a comment sits: its move is made again apart (`placeAt`). */
const PLACE: ReadonlySet<string> = new Set(['anchor', 'contextBefore', 'contextAfter']);
/** Not merged field by field. */
const HANDLED: ReadonlySet<string> = new Set([
  ...COMPUTED,
  ...PLACE,
  'id',
  'replies',
  'status',
  'resolved',
]);
/** Put right by the app when a reply arrives (backfillReplyTimestamps). */
const REPLY_STAMPS: ReadonlySet<string> = new Set(['id', 'timestamp', 'agent']);

/**
 * Everything the reader wrote on a comment of their own that has not saved:
 * its text as it reads now, then any replies, for its draft to hold.
 */
export function wordsOf(c: MdComment): string {
  return [c.text, ...(c.replies ?? []).map((r) => r.text)]
    .filter((text) => text.trim() !== '')
    .join('\n\n');
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** A reply without its time and agent mark, which the app puts right by itself. */
const said = (r: CommentReply) => [r.id, r.text, r.verdict];

/** What makes a comment one someone has changed: not a time put right. */
const gist = (c: MdComment) =>
  JSON.stringify(
    Object.entries({
      ...c,
      resolved: undefined,
      status: getEffectiveStatus(c),
      replies: (c.replies ?? []).map(said),
    })
      .filter(([key, v]) => v !== undefined && !COMPUTED.has(key))
      .sort(([a], [b]) => (a < b ? -1 : 1)),
  );

/**
 * `theirs` with every field the reader changed (`before` to `mine`) set as they
 * left it, and the fields someone else changed another way, which stay theirs.
 */
function mergeFields<T extends object>(
  before: T,
  mine: T,
  theirs: T,
  skip: ReadonlySet<string>,
): { next: T; clashes: string[] } {
  const field = (o: T, key: string) => (o as Record<string, unknown>)[key];
  const next = { ...theirs };
  const clashes: string[] = [];
  for (const key of new Set([...Object.keys(before), ...Object.keys(mine)])) {
    if (skip.has(key)) continue;
    const [a, b, c] = [field(before, key), field(mine, key), field(theirs, key)];
    if (same(a, b) || same(b, c)) continue;
    if (!same(a, c)) clashes.push(key);
    else if (b === undefined) delete (next as Record<string, unknown>)[key];
    else (next as Record<string, unknown>)[key] = b;
  }
  return { next, clashes };
}

/** Where a comment was put. Moving it, or typing in its words, writes all of this anew. */
const place = (c: MdComment) => [c.anchor, c.contextBefore, c.contextAfter];

const byId = (raw: string) => new Map(parseComments(raw).comments.map((c) => [c.id, c]));

/**
 * The version of the file the reader's work beside `disk` is built on. That is
 * `base`, unless one of `unheard`, the writes sent over it whose answers never
 * came, landed after all: then what is in it is on disk, and only what the
 * reader did since is left to make again.
 */
export function builtOn(base: string, unheard: readonly string[], disk: string): string {
  const sent = unheard
    .filter((text) => isCommentOnlyChange(base, text))
    .map((text) => ({
      text,
      comments: byId(text),
    }));
  if (sent.length === 0) return base;
  const was = byId(base);
  const there = byId(disk);
  const idsOf = (comments: Map<string, MdComment>) =>
    new Set([...comments.values()].flatMap((c) => [c.id, ...(c.replies ?? []).map((r) => r.id)]));
  const [known, onDisk] = [idsOf(was), idsOf(there)];
  const ids = new Map(sent.map((s) => [s, idsOf(s.comments)]));
  // Made here and on disk, so the write that landed had every one of these.
  const traces = [...ids.values()].flatMap((own) =>
    [...own].filter((id) => !known.has(id) && onDisk.has(id)),
  );
  const candidates = sent.filter((s) => traces.every((id) => ids.get(s)!.has(id)));
  /** On disk as it was sent, beside what others may have added to it. */
  const arrived = (c: MdComment, before: MdComment | undefined) => {
    const t = there.get(c.id);
    if (!t) return false;
    const own = new Set([...(c.replies ?? []), ...(before?.replies ?? [])].map((r) => r.id));
    const replies = t.replies?.filter((r) => own.has(r.id));
    const reopened = before && getEffectiveStatus(before) !== 'open';
    const resolvedSince = getEffectiveStatus(c) === 'open' && !reopened;
    return (
      gist({ ...t, replies, ...(resolvedSince && { status: undefined, resolved: undefined }) }) ===
      gist(c)
    );
  };
  const landed = candidates.findLast(
    ({ comments }) =>
      [...was.keys()].every((id) => comments.has(id) || !there.has(id)) &&
      [...comments.values()].every((c) => {
        const before = was.get(c.id);
        return (before && gist(before) === gist(c)) || arrived(c, before);
      }),
  );
  // Someone can have changed what it sent since: then the first it can be.
  return (landed ?? (traces.length > 0 ? candidates[0] : undefined))?.text ?? base;
}

/**
 * Makes the reader's unsaved comment work (`base` to `local`) again on `disk`,
 * a newer version of the file: replies, edits, resolves, moves and deletes go
 * onto the comment as it is there now, beside whatever someone else did to it.
 *
 * Nothing the reader typed is dropped without a word: a reply or an edit whose
 * comment is gone, or was reworded by someone else too, comes back in
 * `stranded`. New comments with a draft (`hasDraft`) are only handed back
 * (`added`): their place in the new text is the draft's to find.
 */
export function carryCommentWork(
  base: string,
  local: string,
  disk: string,
  hasDraft: (id: string) => boolean = () => true,
): CarriedCommentWork {
  const was = byId(base);
  const { comments: mineNow, cleanMarkdown: page } = parseComments(local);
  const now = new Map(mineNow.map((c) => [c.id, c]));
  const { comments: onDisk, cleanMarkdown: newPage } = parseComments(disk);
  // More than one of an id where someone copied words with their marker.
  const there = new Map<string, MdComment[]>();
  for (const c of onDisk) there.set(c.id, [...(there.get(c.id) ?? []), c]);
  const out: CarriedCommentWork = {
    text: disk,
    added: [],
    stranded: [],
    keptDeletes: 0,
    dropped: 0,
  };
  const offsetNow = (c: MdComment) => carriedOffset(page, newPage, c);
  const unmoved = (before: MdComment, theirs: MdComment) => {
    if (!same(place(theirs), place(before))) return false;
    // One whose words are gone has a guess for an offset, unless they are still
    // there in another copy.
    const at = before.anchorStale && !before.anchorElsewhere ? null : offsetNow(before);
    return at === null || at === theirs.cleanOffset;
  };

  /** What each changed comment was made from. */
  const changed = new Map<string, MdComment>();
  /** Moved, or put back by an undo: to go where the reader's text has them. */
  const toPlace: MdComment[] = [];
  for (const [id, mine] of now) {
    const copies = there.get(id);
    if (!was.has(id) && !copies) {
      if (hasDraft(id)) out.added.push(mine);
      else toPlace.push(mine);
      continue;
    }
    // On disk with nothing to say how it came there: words that differ are
    // kept aside, and all else stays the disk's.
    const before = was.get(id) ?? { ...mine, text: '', replies: [] };
    // To another copy of the same words, only the offset differs.
    const moved = mine.anchor !== before.anchor || mine.cleanOffset !== before.cleanOffset;
    if (moved && copies) {
      const [theirs, copy] = copies;
      if (!copy && unmoved(before, theirs)) toPlace.push(mine);
      else if (
        copy ||
        !same(place(theirs), place(mine)) ||
        offsetNow(mine) !== theirs.cleanOffset
      ) {
        out.dropped++;
      }
    }
    if (serializeComment(before) === serializeComment(mine)) continue;
    if (copies) changed.set(id, before);
    else mergeComment(before, mine, undefined, out);
  }
  if (changed.size > 0) {
    const told = new Set<string>();
    out.text = transformCommentMarkers(disk, (c) => {
      const before = c && changed.get(c.id);
      if (!before) return { type: 'keep' };
      // Each copy keeps its own thread, and what cannot go back is told once.
      const tally = told.has(c.id) ? { ...out, stranded: [] } : out;
      told.add(c.id);
      const next = mergeComment(before, now.get(c.id)!, c, tally);
      return next && serializeComment(next) !== serializeComment(c)
        ? { type: 'replace', comment: next }
        : { type: 'keep' };
    });
  }
  for (const c of toPlace) {
    const at = offsetNow(c);
    const next = at === null ? null : placeAt(out.text, c, at);
    if (next === null) out.dropped++;
    else out.text = next;
  }
  for (const [id, before] of was) {
    const copies = there.get(id);
    if (now.has(id) || !copies) continue;
    if (copies.every((c) => gist(c) === gist(before) && unmoved(before, c))) {
      out.text = removeComment(out.text, id);
    } else out.keptDeletes++;
  }
  return out;
}

/**
 * Where comment `c` of `page` (a text without comments) sits on `newPage`, or
 * null when that place may have changed: nothing is guessed from the words,
 * which can be there twice.
 */
export function carriedOffset(page: string, newPage: string, c: MdComment): number | null {
  const from = c.cleanOffset;
  if (from === undefined) return null;
  if (page === newPage) return from;
  const end = from + c.anchor.length;
  const carried = remapSelection(
    {
      text: page.slice(from, end),
      offset: from,
      contextBefore: page.slice(Math.max(0, from - SELECTION_CONTEXT_LENGTH), from),
      contextAfter: page.slice(end, end + SELECTION_CONTEXT_LENGTH),
    },
    page,
    newPage,
  );
  return carried?.offset ?? null;
}

/** `raw` with comment `c` at `at` of its text without comments, moved there if
 *  `raw` holds it elsewhere, or null when it would not land there. */
export function placeAt(raw: string, c: MdComment, at: number): string | null {
  const { cleanMarkdown, comments } = parseComments(raw);
  const isThere = (list: MdComment[]) =>
    list.some((x) => x.id === c.id && x.anchor === c.anchor && x.cleanOffset === at);
  if (isThere(comments)) return raw;
  const hint = stripInlineFormatting(cleanMarkdown).toPlainOffset(at);
  const next = comments.some((x) => x.id === c.id)
    ? moveComment(raw, c.id, c.anchor, hint)
    : transformCommentMarkers(
        insertComment(raw, c.anchor, c.text, c.author, undefined, undefined, hint, c.id),
        (x) => (x?.id === c.id ? { type: 'replace', comment: c } : { type: 'keep' }),
      );
  return isThere(parseComments(next).comments) ? next : null;
}

/** `theirs` with what the reader changed on the comment (`before` to `mine`). */
function mergeComment(
  before: MdComment,
  mine: MdComment,
  theirs: MdComment | undefined,
  out: CarriedCommentWork,
): MdComment | null {
  const commentId = mine.id;
  const strand = (target: CardEditorTarget, text: string, base: string) => {
    if (text.trim() !== '') out.stranded.push({ target, text, base });
    else out.dropped++;
  };
  const strandReply = (reply: CommentReply, old: CommentReply | undefined) =>
    old
      ? strand({ mode: 'reply-edit', commentId, replyId: reply.id }, reply.text, old.text)
      : strand({ mode: 'reply-compose', commentId }, reply.text, '');

  if (mine.text !== before.text && (!theirs || ![before.text, mine.text].includes(theirs.text))) {
    strand({ mode: 'comment-edit', commentId }, mine.text, before.text);
  }

  const replies = [...(theirs?.replies ?? [])];
  const had = new Map((before.replies ?? []).map((r) => [r.id, r]));
  const kept = new Set((mine.replies ?? []).map((r) => r.id));
  // Deletes first: an answer taken back is not in the way of a new one.
  for (const [id, old] of had) {
    if (kept.has(id)) continue;
    const at = replies.findIndex((r) => r.id === id);
    if (at === -1) continue;
    if (same(said(replies[at]), said(old))) replies.splice(at, 1);
    else out.dropped++;
  }
  (mine.replies ?? []).forEach((reply, i) => {
    const old = had.get(reply.id);
    if (old && same(old, reply)) return;
    const at = replies.findIndex((r) => r.id === reply.id);
    if (at === -1) {
      if (old ? !same(said(old), said(reply)) : !theirs) strandReply(reply, old);
      if (old || !theirs) return;
      if (reply.verdict === undefined || !replies.some((r) => r.verdict !== undefined)) {
        replies.push(reply);
        return;
      }
      // A question holds one answer, and someone gave it meanwhile: theirs
      // stands, and what the reader wrote with their own is a reply below it.
      out.dropped++;
      const words = { ...reply };
      delete words.verdict;
      if (words.text.trim() !== '') replies.push(words);
      return;
    }
    const was = old ?? { ...reply, text: '' };
    // An answer and the words with it are one: a mix of two people's would be
    // an answer nobody gave. (A sent one reads "Decided: ..." in its text.)
    if (reply.verdict !== undefined || was.verdict !== undefined) {
      const [a, b, c] = [said(was), said(reply), said(replies[at])];
      if (!same(a, b) && !same(a, c) && !same(b, c)) {
        const reworded = reply.text !== was.text;
        const words = reply.text.trim() !== '';
        if (reworded && words) strandReply(reply, old);
        if (!same(reply.verdict, replies[at].verdict) || (reworded && !words)) out.dropped++;
        return;
      }
    }
    const { next, clashes } = mergeFields(was, reply, replies[at], REPLY_STAMPS);
    if (clashes.includes('text')) strandReply(reply, old);
    else if (clashes.length > 0) out.dropped++;
    if (same(next, replies[at])) return;
    // The time belongs to the words: an answer given again has a new one.
    if (old && reply.timestamp !== old.timestamp) next.timestamp = reply.timestamp;
    replies[at] = next;
    // A changed answer goes below the replies after it (setVerdict).
    const wasLast = before.replies?.[before.replies.length - 1]?.id === reply.id;
    const isLast = i === (mine.replies?.length ?? 0) - 1;
    if (isLast && !wasLast) replies.push(...replies.splice(at, 1));
  });
  // The rest is moot on a comment that is gone.
  if (!theirs) return null;

  // The text's clash is stranded above. What else an answer or a sent decision
  // changes comes along here too: expectsReply, decided...
  const { next, clashes } = mergeFields(before, mine, theirs, HANDLED);
  out.dropped += clashes.filter((key) => key !== 'text').length;
  setReplies(next, replies);
  if (getEffectiveStatus(mine) !== getEffectiveStatus(before)) {
    next.status = mine.status;
    next.resolved = mine.resolved;
    if (next.status === undefined) delete next.status;
    if (next.resolved === undefined) delete next.resolved;
  }
  return next;
}

function setReplies(c: MdComment, replies: CommentReply[]): void {
  if (replies.length > 0) c.replies = replies;
  else delete c.replies;
}

/**
 * What the toast says once a newer version of the file has taken the place of
 * the reader's comment work, or null when all of it was made again on it.
 */
export function commentYieldMessage(left: {
  /** The reader had nothing of their own in the text after all. */
  unchanged: boolean;
  /** New comments that came back as drafts. */
  drafts: number;
  stranded: readonly StrandedText[];
  keptDeletes: number;
  dropped: number;
}): string | null {
  const { drafts, keptDeletes, dropped } = left;
  const aside = left.stranded.length;
  if (left.unchanged) return 'The file changed on disk. Showing the new version.';
  const parts: string[] = [];
  const rest = aside + keptDeletes + dropped;
  if (drafts > 0 && rest === 0) {
    return drafts === 1
      ? "The file changed on disk before your comment saved. It's back as a draft."
      : "The file changed on disk before your comments saved. They're back as drafts.";
  }
  if (drafts > 0) {
    parts.push(
      drafts === 1
        ? 'Your new comment is back as a draft.'
        : 'Your new comments are back as drafts.',
    );
  }
  if (aside > 0) {
    // CardDraftNotice, at the top of the page, says why and offers a copy.
    const what =
      aside > 1
        ? 'What you wrote'
        : left.stranded[0].target.mode === 'reply-compose'
          ? 'Your reply'
          : 'Your edit';
    parts.push(`${what} is kept aside at the top of the page.`);
  }
  if (keptDeletes > 0) {
    parts.push(
      keptDeletes === 1
        ? 'A comment you deleted has changed since, so it was kept.'
        : `${keptDeletes} comments you deleted have changed since, so they were kept.`,
    );
  }
  if (dropped > 0) {
    parts.push(
      parts.length > 0
        ? 'Make the rest again.'
        : `Make ${dropped === 1 ? 'it' : 'them'} again on the new version.`,
    );
  }
  if (parts.length === 0) return null;
  const one = drafts + rest === 1;
  return `The file changed on disk before your ${one ? 'change' : 'changes'} saved. ${parts.join(' ')}`;
}
