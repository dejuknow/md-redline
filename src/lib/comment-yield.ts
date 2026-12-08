import { parseComments, serializeComment } from './comment-parser';

/**
 * Whether everything the reader changed between `base` (the disk version the
 * tab was built on) and `local` (the tab's text) sits inside comment markers:
 * a comment added, replied to, edited, resolved or deleted, and no prose.
 *
 * Such a change never needs to go over a newer version of the file. Its
 * comments can come back on top of the new version instead, so the prose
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

export interface CommentLoss {
  /** Comments the reader added that the new version does not have. */
  newIds: string[];
  /** Other comment changes of the reader's (replies, edits, resolves, deletes). */
  otherChanges: number;
}

/**
 * What of the reader's comment work taking `disk` in place of `local` drops.
 * New comments come back as drafts; the rest is counted for the notice.
 */
export function commentLoss(base: string, local: string, disk: string): CommentLoss {
  const byId = (raw: string) => {
    const map = new Map<string, string>();
    for (const c of parseComments(raw).comments) map.set(c.id, serializeComment(c));
    return map;
  };
  const was = byId(base);
  const now = byId(local);
  const onDisk = byId(disk);
  const newIds: string[] = [];
  let otherChanges = 0;
  for (const [id, marker] of now) {
    const before = was.get(id);
    if (before === undefined) {
      if (!onDisk.has(id)) newIds.push(id);
    } else if (before !== marker && onDisk.get(id) !== marker) {
      otherChanges++;
    }
  }
  for (const id of was.keys()) {
    if (!now.has(id) && onDisk.has(id)) otherChanges++;
  }
  return { newIds, otherChanges };
}
