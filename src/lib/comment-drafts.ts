import { randomId } from './random-id';

export const DRAFT_ID_PREFIX = 'draft:';

export interface DraftSelection {
  text: string;
  contextBefore: string;
  contextAfter: string;
  offset: number;
}

/** Whether both name the same words at the same place. */
export function samePassage(a: DraftSelection, b: DraftSelection): boolean {
  return (
    a.text === b.text &&
    a.offset === b.offset &&
    a.contextBefore === b.contextBefore &&
    a.contextAfter === b.contextAfter
  );
}

export interface StoredDraft {
  id: string;
  /**
   * The comment id this draft posts as. It names this very text: the store
   * gives a reworded draft a new one, so a comment with this id in the file
   * means that these words were posted, whichever window did it.
   */
  commentId: string;
  file: string;
  author: string;
  text: string;
  prefillPristine: boolean;
  failed: boolean;
  selection: DraftSelection;
  underDiff: boolean;
  docHash: string;
  rev: number;
  createdAt: number;
  updatedAt: number;
}

export type DraftStaleReason = 'changed' | 'diff';
export type DraftPostBlocker = DraftStaleReason | 'empty' | 'too-long' | 'failed';

export function isDraftId(id: string): boolean {
  return id.startsWith(DRAFT_ID_PREFIX);
}

export function newDraftIds(): { id: string; commentId: string } {
  return { id: `${DRAFT_ID_PREFIX}${randomId()}`, commentId: randomId() };
}

/** cyrb53 string hash, rendered as hex. Deterministic and not cryptographic. */
export function hashDocKey(key: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < key.length; i++) {
    const ch = key.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16);
}

export function isMeaningfulDraftText(text: string, prefillPristine: boolean): boolean {
  return text.trim() !== '' && !prefillPristine;
}

export function draftStaleReason(
  d: StoredDraft,
  now: { docHash: string; underDiff: boolean },
): DraftStaleReason | null {
  if (d.docHash !== now.docHash) return 'changed';
  if (d.underDiff && !now.underDiff) return 'diff';
  return null;
}

/** Drops drafts whose comment already made it into the file. */
export function liveDrafts(
  drafts: readonly StoredDraft[],
  commentIds: ReadonlySet<string>,
): StoredDraft[] {
  return drafts.filter((d) => !commentIds.has(d.commentId));
}

/**
 * Drafts whose comment is not in the file's content, for Hand off's
 * `N drafts not included` note. One whose comment is there was posted and is
 * only waiting on a save, so its comment is handed off with the rest.
 */
export function countUnpostedDrafts(
  drafts: readonly StoredDraft[],
  contentCommentIds: readonly string[] | undefined,
): number {
  if (!contentCommentIds || contentCommentIds.length === 0) return drafts.length;
  const posted = new Set(contentCommentIds);
  return drafts.filter((d) => !posted.has(d.commentId)).length;
}

export function draftPostBlocker(
  d: StoredDraft,
  now: { docHash: string; underDiff: boolean; maxLength: number },
): DraftPostBlocker | null {
  const stale = draftStaleReason(d, now);
  if (stale) return stale;
  if (d.failed) return 'failed';
  if (!isMeaningfulDraftText(d.text, d.prefillPristine)) return 'empty';
  if (d.text.length > now.maxLength) return 'too-long';
  return null;
}
