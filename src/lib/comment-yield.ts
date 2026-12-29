import {
  moveComment,
  parseComments,
  removeComment,
  serializeComment,
  transformCommentMarkers,
} from './comment-parser';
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
  /** Comments the reader added that the new version does not have. */
  added: MdComment[];
  stranded: StrandedText[];
  /** Comments the reader deleted that someone has changed since: they stay. */
  keptDeletes: number;
  /** Changes that could not be made again, and carry no words of the reader's. */
  dropped: number;
}

/** Set by the parser on every read, never written to the file. */
const COMPUTED: ReadonlySet<string> = new Set(['cleanOffset', 'anchorStale', 'recoveredAnchor']);
/** Merged on their own below. The context belongs to the anchor. */
const HANDLED: ReadonlySet<string> = new Set([
  'id',
  'text',
  'replies',
  'status',
  'resolved',
  'anchor',
  'contextBefore',
  'contextAfter',
]);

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

const said = (r: CommentReply) => [r.text, r.verdict];

function byId(raw: string): Map<string, MdComment> {
  return new Map(parseComments(raw).comments.map((c) => [c.id, c]));
}

/**
 * Makes the reader's unsaved comment work (`base` to `local`) again on `disk`,
 * a newer version of the file: replies, edits, resolves and deletes go onto
 * the comment as it is there now, beside whatever someone else did to it.
 *
 * Nothing the reader typed is dropped without a word: a reply or an edit whose
 * comment is gone, or was reworded by someone else too, comes back in
 * `stranded`. New comments are only handed back (`added`): their place in the
 * new text is the draft's to find.
 */
export function carryCommentWork(base: string, local: string, disk: string): CarriedCommentWork {
  const was = byId(base);
  const now = byId(local);
  const there = byId(disk);
  const out: CarriedCommentWork = {
    text: disk,
    added: [],
    stranded: [],
    keptDeletes: 0,
    dropped: 0,
  };

  const merged = new Map<string, MdComment>();
  const moved: MdComment[] = [];
  for (const [id, mine] of now) {
    const before = was.get(id);
    const theirs = there.get(id);
    if (!before) {
      if (!theirs) out.added.push(mine);
      continue;
    }
    if (serializeComment(before) === serializeComment(mine)) continue;
    const next = mergeComment(before, mine, theirs, out);
    if (!next || !theirs) continue;
    if (serializeComment(next) !== serializeComment(theirs)) merged.set(id, next);
    if (mine.anchor !== before.anchor && mine.anchor !== theirs.anchor) moved.push(mine);
  }
  if (merged.size > 0) {
    out.text = transformCommentMarkers(out.text, (c) => {
      const next = c && merged.get(c.id);
      return next ? { type: 'replace', comment: next } : { type: 'keep' };
    });
  }
  for (const c of moved) {
    // Only where the words can mean one place: this has no selection to go by.
    const clean = parseComments(out.text).cleanMarkdown;
    const at = clean.indexOf(c.anchor);
    const once = at !== -1 && clean.indexOf(c.anchor, at + 1) === -1;
    const next = once ? moveComment(out.text, c.id, c.anchor) : out.text;
    if (next === out.text) out.dropped++;
    out.text = next;
  }
  for (const [id, before] of was) {
    if (now.has(id)) continue;
    const theirs = there.get(id);
    if (!theirs) continue;
    if (serializeComment(theirs) === serializeComment(before)) {
      out.text = removeComment(out.text, id);
    } else out.keptDeletes++;
  }
  return out;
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
  const next: MdComment = { ...(theirs ?? mine) };

  if (mine.text !== before.text && mine.text !== theirs?.text) {
    if (theirs && theirs.text === before.text) next.text = mine.text;
    else strand({ mode: 'comment-edit', commentId }, mine.text, before.text);
  }

  const replies = [...(theirs?.replies ?? [])];
  const had = new Map((before.replies ?? []).map((r) => [r.id, r]));
  const kept = new Set((mine.replies ?? []).map((r) => r.id));
  (mine.replies ?? []).forEach((reply, i) => {
    const old = had.get(reply.id);
    if (old && same(old, reply)) return;
    const at = replies.findIndex((r) => r.id === reply.id);
    // Only its time was put right (backfillReplyTimestamps).
    const saysTheSame = old !== undefined && same(said(old), said(reply));
    if (!theirs || (old && at === -1)) {
      if (!saysTheSame) strandReply(reply, old);
      return;
    }
    if (at === -1) {
      replies.push(reply);
    } else if (same(replies[at], old)) {
      replies[at] = reply;
      // A changed answer goes below the replies after it (setVerdict).
      const wasLast = before.replies?.[before.replies.length - 1]?.id === reply.id;
      const isLast = i === (mine.replies?.length ?? 0) - 1;
      if (isLast && !wasLast) replies.push(...replies.splice(at, 1));
    } else if (!same(replies[at], reply)) {
      if (saysTheSame || same(said(replies[at]), said(reply))) return;
      if (replies[at].text !== reply.text) strandReply(reply, old);
      else out.dropped++;
    }
  });
  // The rest is moot on a comment that is gone.
  if (!theirs) return null;
  for (const [id, old] of had) {
    if (kept.has(id)) continue;
    const at = replies.findIndex((r) => r.id === id);
    if (at === -1) continue;
    if (same(replies[at], old)) replies.splice(at, 1);
    else out.dropped++;
  }
  setReplies(next, replies);

  if (getEffectiveStatus(mine) !== getEffectiveStatus(before)) {
    next.status = mine.status;
    next.resolved = mine.resolved;
    if (next.status === undefined) delete next.status;
    if (next.resolved === undefined) delete next.resolved;
  }

  // What else an answer or a sent decision changes: expectsReply, decided...
  const rest = (c: MdComment) => c as unknown as Record<string, unknown>;
  for (const key of new Set([...Object.keys(before), ...Object.keys(mine)])) {
    if (HANDLED.has(key) || COMPUTED.has(key)) continue;
    const [a, b, c] = [rest(before)[key], rest(mine)[key], rest(theirs)[key]];
    if (same(a, b) || same(b, c)) continue;
    if (!same(a, c)) out.dropped++;
    else if (b === undefined) delete rest(next)[key];
    else rest(next)[key] = b;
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
