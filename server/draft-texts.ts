/**
 * What becomes of a draft write when more than one window has the draft open.
 * Pure functions over the drafts file: `comment-drafts.ts` calls them inside
 * its lock.
 */

/**
 * Server mirror of `StoredDraft` in src/lib/comment-drafts.ts. The server does
 * not import from `src/` for this module, so the fields are repeated, and
 * `parseStoredDraft` (comment-drafts.ts) checks each one.
 */
export interface DraftSelection {
  text: string;
  contextBefore: string;
  contextAfter: string;
  offset: number;
}

export interface StoredDraft {
  id: string;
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
  /**
   * The texts this one took the place of, by comment id, oldest first. A
   * comment id names one text (the page gives a reworded draft a new one), so
   * a late write of an older text is told from a new one.
   */
  seen?: string[];
}

export interface Tombstone {
  rev: number;
  at: number;
  /** The texts that were deleted here or replaced before that, by comment id. */
  seen?: string[];
}

export interface DraftsFile {
  version: 1;
  drafts: Record<string, StoredDraft>;
  tombstones: Record<string, Tombstone>;
}

/**
 * How many replaced texts are remembered. Typing stores one every 2 seconds at
 * most, so this is over half an hour of it without a break in one comment: well
 * past the last time another window can have read the draft.
 */
export const SEEN_LIMIT = 1000;

/** The latest SEEN_LIMIT distinct ids of `lists`, oldest first, without `except`. */
export function remember(lists: (readonly string[] | undefined)[], except?: string): string[] {
  const all = new Set<string>();
  for (const id of lists.flatMap((l) => l ?? [])) {
    all.delete(id);
    all.add(id);
  }
  if (except !== undefined) all.delete(except);
  return [...all].slice(-SEEN_LIMIT);
}

/** Takes a record out and leaves a tombstone that knows its text, and `also`. */
export function bury(
  data: DraftsFile,
  d: StoredDraft,
  rev: number,
  now: number,
  also: string[] = [],
) {
  const prior = data.tombstones[d.id];
  delete data.drafts[d.id];
  data.tombstones[d.id] = {
    rev: Math.max(rev, d.rev, prior?.rev ?? 0),
    at: now,
    seen: remember([prior?.seen, d.seen, [d.commentId], also]),
  };
}

/**
 * The record at `id`, or else one that went on from a text in `basedOn`: what
 * became of the draft a page still knows by an older text.
 */
function successor(data: DraftsFile, id: string, basedOn: readonly string[]) {
  return (
    data.drafts[id] ??
    Object.values(data.drafts).find((d) => d.seen?.some((t) => basedOn.includes(t))) ??
    null
  );
}

/** Every record a write could change or answer with: at `id`, or knowing one of `texts`. */
export function reached(data: DraftsFile, id: string, texts: readonly string[]): StoredDraft[] {
  const wanted = new Set(texts);
  return Object.values(data.drafts).filter(
    (d) => d.id === id || wanted.has(d.commentId) || d.seen?.some((t) => wanted.has(t)),
  );
}

export interface PutResult {
  /** The text is stored now. */
  applied: boolean;
  /** The record holding the text or, when not applied, the one that went on from it. */
  current: StoredDraft | null;
  /** The text went into a record of its own beside this one, another window's. */
  other?: StoredDraft;
}

/**
 * Stores a draft whose page said which texts it was made from (`basedOn`, by
 * comment id). Two windows can hold the same draft, writes can arrive late,
 * twice or out of order, and a page can be gone before it hears the answer, so
 * it is all settled here, by text rather than by draft id or `rev`:
 *
 * - the text is here already: only its place and flags are taken, if changed
 *   later (`updatedAt`: the windows share a clock, but not a count);
 * - something newer came of it, or it was deleted: nothing to do;
 * - a text it was made from is here: it takes that one's place, whatever id
 *   the page knows it by;
 * - otherwise another window changed, posted or discarded the draft meanwhile,
 *   or it is new: it gets a record of its own.
 */
export function putText(data: DraftsFile, draft: StoredDraft, basedOn: string[]): PutResult {
  const text = draft.commentId;
  const all = Object.values(data.drafts);

  const same = all.find((d) => d.commentId === text);
  if (same) {
    if (draft.updatedAt <= same.updatedAt) return { applied: true, current: same };
    const current = { ...draft, id: same.id, file: same.file, seen: same.seen };
    data.drafts[same.id] = current;
    return { applied: true, current };
  }

  const newer = all.find((d) => d.seen?.includes(text));
  if (newer) return { applied: false, current: newer };
  if (Object.values(data.tombstones).some((t) => t.seen?.includes(text))) {
    return { applied: false, current: null };
  }

  const own = data.drafts[draft.id];
  const before =
    own && basedOn.includes(own.commentId) ? own : all.find((d) => basedOn.includes(d.commentId));
  if (before) {
    const seen = remember([before.seen, basedOn, [before.commentId]], text);
    // Its file too: the draft follows its file when that is renamed, and a
    // page that has not heard still names the old one.
    const current = { ...draft, id: before.id, file: before.file, seen };
    data.drafts[before.id] = current;
    return { applied: true, current };
  }

  const beside = successor(data, draft.id, basedOn);
  let id = draft.id;
  for (let n = 0; data.drafts[id] || data.tombstones[id]; n++) id = `draft:${text}${n || ''}`;
  const current = {
    ...draft,
    id,
    file: beside?.file ?? draft.file,
    seen: remember([basedOn], text),
  };
  data.drafts[id] = current;
  return { applied: true, current, ...(beside && { other: beside }) };
}

/**
 * Deletes a draft by the texts its page knew it by. Text another window has
 * put in its place stays and is returned as `other`. Either way none of
 * `basedOn` can come back with a write still on its way.
 */
export function deleteTexts(
  data: DraftsFile,
  id: string,
  rev: number,
  basedOn: string[],
  now: number,
): { rev: number; other: StoredDraft | null } {
  const held = Object.values(data.drafts).filter((d) => basedOn.includes(d.commentId));
  for (const d of held) bury(data, d, rev, now, basedOn);
  const other = successor(data, id, basedOn);
  if (held.length === 0) {
    if (other) {
      other.seen = remember([other.seen, basedOn], other.commentId);
    } else {
      const prior = data.tombstones[id];
      data.tombstones[id] = {
        rev: Math.max(rev, prior?.rev ?? 0),
        at: now,
        seen: remember([prior?.seen, basedOn]),
      };
    }
  }
  return { rev: Math.max(rev, data.tombstones[id]?.rev ?? 0), other };
}
