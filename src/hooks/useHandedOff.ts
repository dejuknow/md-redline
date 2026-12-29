import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { computeUserRepliedLast, isCommentSent } from '../lib/answered-comments';
import {
  isUnrecorded,
  lastReaderReply,
  parseRecord,
  recordEditTold,
  recordGiven,
  recordReopened,
  recordWrite,
  type Given,
  type HandedOffRecord,
} from '../lib/handed-off';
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
  /** A review told its agent of the reader's edits, up to the text named `text` (`textKeyOf`). */
  tellEdits: (told: ReadonlyArray<{ path: string; text: string }>) => void;
  /** A save of the reader's landed: `before` is the text it replaced, null for a file that was gone. */
  noteWrite: (path: string, before: string | null, after: string) => void;
  /** The reader reopened a resolved comment. */
  noteReopened: (path: string, comment: MdComment) => void;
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
        update((map) => {
          for (const g of given) change(map, g.path, (r) => recordGiven(r, g, at));
          return given.length > 0;
        });
      },
      tellEdits: (told: ReadonlyArray<{ path: string; text: string }>) =>
        update((map) =>
          told.reduce(
            (any, t) => change(map, t.path, (r) => recordEditTold(r, t.text)) || any,
            false,
          ),
        ),
      noteWrite: (path: string, before: string | null, after: string) =>
        update((map) => change(map, path, (r) => recordWrite(r, before, after))),
      noteReopened: (path: string, comment: MdComment) =>
        update((map) => change(map, path, (r) => recordReopened(r, comment))),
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
  // A session keeps listing what it told: each is taken once, so it cannot
  // stand in for something the reader changed later.
  const toldRef = useRef(new Map<string, string>());
  const remember = useCallback(
    (from: readonly ReviewSession[]) => {
      const told = from.flatMap((s) =>
        Object.entries(s.toldEdits ?? {}).flatMap(([path, text]) => {
          const key = `${s.id}\0${path}`;
          if (toldRef.current.get(key) === text) return [];
          toldRef.current.set(key, text);
          return [{ path, text }];
        }),
      );
      if (told.length > 0) tellEdits(told);

      const given: Given[] = [];
      for (const [path, comments] of commentsByFile) {
        const covering = from.filter((s) => s.filePaths.includes(path));
        const ids = new Set(covering.flatMap((s) => s.sentCommentIds));
        const keys = new Set(covering.flatMap((s) => s.sentReplyIds ?? []));
        if (ids.size === 0 && keys.size === 0) continue;
        const record = read(path);
        const repliedLast = computeUserRepliedLast(comments);
        const sent = comments.filter(
          (c) =>
            isUnrecorded(record, c) &&
            (c.agentInitiated
              ? keys.has(lastReaderReply(c) ?? '')
              : isCommentSent(c.id, ids, keys, repliedLast)),
        );
        if (sent.length > 0) given.push({ path, comments: sent, inFile: comments });
      }
      if (given.length > 0) give(given);
    },
    [commentsByFile, read, give, tellEdits],
  );
  useEffect(() => remember(sessions), [remember, sessions]);
  return useCallback((ended: ReviewSession) => remember([ended]), [remember]);
}
