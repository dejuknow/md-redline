import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { computeUserRepliedLast, isCommentSent } from '../lib/answered-comments';
import {
  isGiven,
  isUnrecorded,
  lastReaderReply,
  parseRecord,
  recordEditTold,
  recordGiven,
  recordReopened,
  recordReworded,
  recordWrite,
  type Given,
  type HandedOffRecord,
} from '../lib/handed-off';
import type { ToldEdit } from '../lib/reader-edits';
import type { MdComment } from '../types';
import type { ReviewSession } from './useReviewSession';

export const HANDED_OFF_STORAGE_KEY = 'md-redline-handed-off';

/** Files kept; the ones untouched longest go first. */
const MAX_FILES = 200;

type Records = ReadonlyMap<string, HandedOffRecord>;

/** What is stored, or null when storage cannot be read. */
function load(): Records | null {
  try {
    const records = new Map<string, HandedOffRecord>();
    const stored: unknown = JSON.parse(localStorage.getItem(HANDED_OFF_STORAGE_KEY) ?? '{}');
    if (typeof stored !== 'object' || stored === null) return records;
    for (const [path, value] of Object.entries(stored)) {
      const record = parseRecord(value);
      if (record) records.set(path, record);
    }
    return records;
  } catch {
    return null;
  }
}

function store(records: Records): boolean {
  try {
    localStorage.setItem(HANDED_OFF_STORAGE_KEY, JSON.stringify(Object.fromEntries(records)));
    return true;
  } catch {
    return false;
  }
}

export interface HandedOff {
  /** What has been handed off, by file path. */
  records: Records;
  /** The same for one file as of now, for callers outside a render. */
  read: (path: string) => HandedOffRecord | undefined;
  /** Comments, and any edits on record, reached an agent. */
  give: (given: readonly Given[]) => void;
  /**
   * Comments sent by a way that says only later that they went out (a critique's
   * Send, a batch queued behind a busy agent), kept as they read at the click.
   */
  hold: (comments: readonly MdComment[]) => void;
  /** What a held comment said, until it is given. */
  held: (id: string) => string | undefined;
  /** Reviews told their agents of the reader's edits, newest first. */
  tellEdits: (told: ReadonlyArray<ToldEdit & { path: string }>) => void;
  /** A save of the reader's landed: `before` is the text it replaced, null for a file that was gone. */
  noteWrite: (path: string, before: string | null, after: string) => void;
  /** The reader reopened a resolved comment. */
  noteReopened: (path: string, comment: MdComment) => void;
  /** The reader reworded a comment. */
  noteReworded: (path: string, comment: MdComment) => void;
  rename: (from: string, to: string) => void;
  forget: (path: string) => void;
}

/**
 * Remembers, per file, what the agent has been given and what the reader has
 * changed since (`HandedOffRecord`), in localStorage: a handoff is still a
 * handoff after a reload, and in another window on the same file.
 */
export function useHandedOff(): HandedOff {
  const [records, setRecords] = useState<Records>(() => load() ?? new Map());
  // The newest records, for reads and writes between renders.
  const latestRef = useRef(records);
  const heldRef = useRef(new Map<string, string>());
  // The last write did not reach storage, so what is there is behind.
  const unstoredRef = useRef(false);

  const update = useCallback((change: (records: Map<string, HandedOffRecord>) => boolean) => {
    // From storage, where another window may have written since this one did.
    const next = new Map((unstoredRef.current ? null : load()) ?? latestRef.current);
    if (!change(next)) return;
    while (next.size > MAX_FILES) next.delete(next.keys().next().value!);
    unstoredRef.current = !store(next);
    latestRef.current = next;
    setRecords(next);
  }, []);

  useEffect(() => {
    // Fires only for other windows' writes (a null key is a clear).
    const onStorage = (e: StorageEvent) => {
      if (e.key !== null && e.key !== HANDED_OFF_STORAGE_KEY) return;
      const stored = load();
      if (!stored) return;
      latestRef.current = stored;
      setRecords(stored);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const actions = useMemo(() => {
    /** Changes one file's record, moving it to the end as the newest touched. */
    const change = (
      map: Map<string, HandedOffRecord>,
      path: string,
      to: (record: HandedOffRecord | undefined) => HandedOffRecord | undefined,
    ): boolean => {
      const before = map.get(path);
      const after = to(before);
      if (after === before) return false;
      map.delete(path);
      if (after) map.set(path, after);
      return true;
    };
    return {
      read: (path: string) => latestRef.current.get(path),
      give: (given: readonly Given[]) => {
        const at = Date.now();
        for (const g of given) for (const c of g.comments) heldRef.current.delete(c.id);
        update((map) => {
          for (const g of given) change(map, g.path, (r) => recordGiven(r, g, at));
          return given.length > 0;
        });
      },
      hold: (comments: readonly MdComment[]) => {
        for (const c of comments) heldRef.current.set(c.id, c.text);
      },
      held: (id: string) => heldRef.current.get(id),
      tellEdits: (told: ReadonlyArray<ToldEdit & { path: string }>) =>
        update((map) =>
          told.reduce((any, t) => change(map, t.path, (r) => recordEditTold(r, t)) || any, false),
        ),
      noteWrite: (path: string, before: string | null, after: string) =>
        update((map) => change(map, path, (r) => recordWrite(r, before, after))),
      noteReopened: (path: string, comment: MdComment) =>
        update((map) => change(map, path, (r) => recordReopened(r, comment))),
      noteReworded: (path: string, comment: MdComment) =>
        update((map) => change(map, path, (r) => recordReworded(r, comment))),
      rename: (from: string, to: string) =>
        update((map) => {
          const moved = map.get(from);
          const replaced = map.delete(to);
          if (!moved) return replaced;
          map.delete(from);
          map.set(to, moved);
          return true;
        }),
      forget: (path: string) => update((map) => map.delete(path)),
    };
  }, [update]);

  return useMemo(() => ({ records, ...actions }), [records, actions]);
}

/**
 * Remembers what reviews say they delivered, however it went out: the comments
 * a critique's Send carried and the answers in it, an answered question, a
 * Send from another window, and the reader's edits the agent was told of. Open
 * sessions are read as they change. An ended one has left the list, so its end
 * hands it to the returned callback.
 */
export function useSentToHandedOff(
  sessions: readonly ReviewSession[],
  commentsByFile: ReadonlyMap<string, readonly MdComment[]>,
  { read, give, held, tellEdits }: Pick<HandedOff, 'read' | 'give' | 'held' | 'tellEdits'>,
): (ended: ReviewSession) => void {
  const remember = useCallback(
    (from: readonly ReviewSession[]) => {
      const told = from
        .flatMap((s) =>
          Object.entries(s.toldEdits ?? {}).map(([path, edit]) => ({ path, ...edit })),
        )
        .filter(({ path, at }) => at > (read(path)?.heard ?? 0));
      // Newest first: what an older one said has been overtaken.
      if (told.length > 0) tellEdits(told.sort((a, b) => b.at - a.at));

      // What a review lists as sent while a batch is queued has not all gone
      // out: the agent cancelling would drop it. It is read once the queue is empty.
      const delivered = from.filter((s) => !s.hasQueuedBatch);
      const given: Given[] = [];
      for (const [path, comments] of commentsByFile) {
        const covering = delivered.filter((s) => s.filePaths.includes(path));
        const ids = new Set(covering.flatMap((s) => s.sentCommentIds));
        const keys = new Set(covering.flatMap((s) => s.sentReplyIds ?? []));
        if (ids.size === 0 && keys.size === 0) continue;
        const record = read(path);
        const repliedLast = computeUserRepliedLast(comments);
        const sent = comments.filter(
          (c) =>
            // One Hand off had copied before is on record, but not as sent.
            (isUnrecorded(record, c) || (isGiven(record, c) && !record?.sent?.includes(c.id))) &&
            (c.agentInitiated
              ? keys.has(lastReaderReply(c) ?? '')
              : isCommentSent(c.id, ids, keys, repliedLast)),
        );
        // Only the wording is as held: the replies that went are in the lists,
        // and a critique's Send rewrites its own.
        if (sent.length > 0)
          given.push({
            path,
            comments: sent.map((c) => ({ ...c, text: held(c.id) ?? c.text })),
            inFile: comments,
            byReview: true,
          });
      }
      if (given.length > 0) give(given);
    },
    [commentsByFile, read, give, held, tellEdits],
  );
  useEffect(() => remember(sessions), [remember, sessions]);
  return useCallback((ended: ReviewSession) => remember([ended]), [remember]);
}
