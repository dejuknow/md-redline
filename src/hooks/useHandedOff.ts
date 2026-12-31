import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  isCommentSent,
  isWordingKnown,
  sentInSession,
  standingKeys,
  wentOut,
} from '../lib/answered-comments';
import { hashDocKey } from '../lib/comment-drafts';
import {
  isSendNews,
  lastReaderReply,
  parseRecord,
  recordEditTold,
  recordGiven,
  recordNotSent,
  recordOpenedAgain,
  recordReopened,
  recordReworded,
  recordSending,
  recordUndone,
  recordWrite,
  revisitKey,
  wasOlderCopy,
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

const versionKey = (path: string, raw: string) => `${path}\n${hashDocKey(raw)}`;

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
  /** Straight from storage: another window's change can be there before word of it is here. */
  readStored: (path: string) => HandedOffRecord | undefined;
  /** Comments, and any edits on record, reached an agent. */
  give: (given: readonly Given[]) => void;
  /** Reviews told their agents of the reader's edits, newest first. */
  tellEdits: (told: ReadonlyArray<ToldEdit & { path: string }>) => void;
  /** A save of the reader's is about to go out, over `before`. Call the answer if it did not land. */
  noteSending: (path: string, before: string, after: string) => () => void;
  /** A save of the reader's landed: `before` is the text it replaced, null for a file that was gone. */
  noteWrite: (path: string, before: string | null, after: string) => void;
  /** The reader reopened a resolved comment. */
  noteReopened: (path: string, comment: MdComment) => void;
  /** The reader reworded a comment. */
  noteReworded: (path: string, comment: MdComment) => void;
  /** The page opened comments again for them (`keepUnheardWords`). */
  noteOpenedAgain: (path: string, comments: readonly MdComment[]) => void;
  /** Someone else's save undid what the reader did on comments, and meant to. */
  noteUndone: (path: string, before: string, after: string) => void;
  /** Whether this window put `raw` right twice already, as an older copy of the file. */
  isPutRightTwice: (path: string, raw: string) => boolean;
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
  // The last write did not reach storage, so what is there is behind.
  const unstoredRef = useRef(false);
  // The save last noted for a file (`noteSending`), unless it was taken back.
  const notedRef = useRef(new Map<string, { before: string; after: string }>());
  // How often a save of this window's went over an older copy, by file and version: two
  // browsers could go on for ever putting each other's right.
  const wentOverRef = useRef(new Map<string, number>());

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
      readStored: (path: string) =>
        ((unstoredRef.current ? null : load()) ?? latestRef.current).get(path),
      give: (given: readonly Given[]) => {
        const at = Date.now();
        update((map) => {
          for (const g of given) change(map, g.path, (r) => recordGiven(r, g, at));
          return given.length > 0;
        });
      },
      tellEdits: (told: ReadonlyArray<ToldEdit & { path: string }>) =>
        update((map) =>
          told.reduce((any, t) => change(map, t.path, (r) => recordEditTold(r, t)) || any, false),
        ),
      noteSending: (path: string, before: string, after: string) => {
        let was: HandedOffRecord | undefined;
        let noted: HandedOffRecord | undefined;
        update((map) =>
          change(map, path, (r) => {
            was = r;
            return (noted = recordSending(r, before, after));
          }),
        );
        const save = { before, after };
        notedRef.current.set(path, save);
        const overCopy = noted && wasOlderCopy(noted, before) ? versionKey(path, before) : null;
        const count = (by: number) => {
          if (overCopy === null) return;
          wentOverRef.current.set(overCopy, (wentOverRef.current.get(overCopy) ?? 0) + by);
        };
        count(1);
        return () => {
          count(-1);
          if (notedRef.current.get(path) === save) notedRef.current.delete(path);
          update((map) => change(map, path, (r) => recordNotSent(r, was, noted)));
        };
      },
      noteWrite: (path: string, before: string | null, after: string) => {
        // Noted once: by the time its answer is here, someone may have undone it on disk.
        // One taken back whose text turned out to be there is noted again.
        const noted = notedRef.current.get(path);
        const isNoted = noted?.before === before && noted.after === after;
        notedRef.current.delete(path);
        update((map) =>
          change(map, path, (r) => {
            const sent = before === null || isNoted ? r : recordSending(r, before, after);
            return recordWrite(sent, before, after);
          }),
        );
      },
      noteReopened: (path: string, comment: MdComment) =>
        update((map) => change(map, path, (r) => recordReopened(r, comment, Date.now()))),
      noteReworded: (path: string, comment: MdComment) =>
        update((map) => change(map, path, (r) => recordReworded(r, comment, Date.now()))),
      noteOpenedAgain: (path: string, comments: readonly MdComment[]) =>
        update((map) => change(map, path, (r) => recordOpenedAgain(r, comments, Date.now()))),
      noteUndone: (path: string, before: string, after: string) =>
        update((map) => change(map, path, (r) => recordUndone(r, before, after))),
      isPutRightTwice: (path: string, raw: string) =>
        (wentOverRef.current.get(versionKey(path, raw)) ?? 0) >= 2,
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
  { read, give, tellEdits }: Pick<HandedOff, 'read' | 'give' | 'tellEdits'>,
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
        const lists = delivered
          .filter((s) => s.filePaths.includes(path))
          .map(sentInSession)
          .filter(({ commentIds, keys }) => commentIds.size > 0 || keys.size > 0);
        if (lists.length === 0) continue;
        const record = read(path);
        const standing = standingKeys(comments, path, (c) => revisitKey(record, c));
        // What one review sent says nothing about the wording another did.
        const sent = comments.filter((c) =>
          lists.some((list) => {
            const went = (key: string) => wentOut(list, path, key);
            return c.agentInitiated
              ? went(lastReaderReply(c) ?? '') && isSendNews(record, c, went)
              : isCommentSent(c.id, [list], standing) &&
                  isSendNews(record, c, went, isWordingKnown(list, standing.get(c.id)));
          }),
        );
        if (sent.length === 0) continue;
        given.push({
          path,
          comments: sent,
          inFile: comments,
          byReview: true,
          wentOut: (reply) => lists.some((list) => wentOut(list, path, reply)),
        });
      }
      if (given.length > 0) give(given);
    },
    [commentsByFile, read, give, tellEdits],
  );
  useEffect(() => remember(sessions), [remember, sessions]);
  return useCallback((ended: ReviewSession) => remember([ended]), [remember]);
}
