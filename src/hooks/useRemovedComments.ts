import { useMemo, useRef } from 'react';
import type { MdComment } from '../types';
import { commentsIn, isOpen } from '../lib/handed-off';
import {
  hasWords,
  parseRemoved,
  putRemovedBack,
  withChanges,
  withRemoved,
  type Loss,
  type Removed,
} from '../lib/removed-comments';
import { changeRecord, renameRecord, useStoredRecords, type Records } from './useStoredRecords';

export const REMOVED_COMMENTS_STORAGE_KEY = 'md-redline-removed-comments';

export interface RemovedComments {
  /** The comments taken out, by file path, oldest first. Some can be back in the tab's text. */
  records: Records<readonly Removed[]>;
  read: (path: string) => readonly Removed[];
  note: (path: string, loss: Loss) => void;
  /** `raw` is on disk: a comment that is in it with all its words is no longer removed. */
  noteOnDisk: (path: string, raw: string) => void;
  /**
   * The reader's text replaced `before` on disk. Nor is one removed that this put in the
   * file, however it reads by now, or that the reader finished there. What they changed in
   * a copy that is without some of its words is changed in the one kept here as well.
   */
  noteSaved: (path: string, before: string, after: string) => void;
  /** `raw` with the one with this id in it again, or null when there is no place or no such one. */
  putBack: (path: string, id: string, raw: string) => string | null;
  rename: (from: string, to: string) => void;
  forget: (path: string) => void;
}

/**
 * Remembers, per file, the comments that someone else's save took out of it before they
 * were handed off (`Removed`), in localStorage: a reader who comes back to a reloaded page
 * can still put them back. One stays until it is on disk again, so what a put-back that
 * did not get there brought is not lost with it.
 */
export function useRemovedComments(): RemovedComments {
  // Always read from storage, for the words another window has just added to one.
  const {
    records,
    readStored: read,
    update,
  } = useStoredRecords(REMOVED_COMMENTS_STORAGE_KEY, parseRemoved);
  // The texts they were on, by file path and comment id. For this window only: too large to store.
  const pagesRef = useRef(new Map<string, Map<string, string>>());

  const actions = useMemo(() => {
    const byId = (raw: string) => new Map(commentsIn(raw).map((c) => [c.id, c]));
    /** Each as `to` has it by now, without those that are back (null). */
    const change = (path: string, to: (removed: MdComment) => MdComment | null) => {
      update((map) =>
        changeRecord(map, path, (list) => {
          const next = list?.flatMap((r) => {
            const comment = to(r.comment);
            return comment ? [comment === r.comment ? r : { ...r, comment }] : [];
          });
          if (next?.length === list?.length && next?.every((r, i) => r === list?.[i])) return list;
          return next?.length ? next : undefined;
        }),
      );
    };
    return {
      read: (path: string) => read(path) ?? [],
      note: (path: string, loss: Loss) => {
        const { comments, page } = loss;
        if (comments.length === 0) return;
        const pages = pagesRef.current.get(path) ?? new Map<string, string>();
        for (const c of comments) pages.set(c.id, page);
        pagesRef.current.set(path, pages);
        const at = Date.now();
        update((map) => changeRecord(map, path, (list) => withRemoved(list ?? [], loss, at)));
      },
      noteOnDisk: (path: string, raw: string) => {
        // Asked at every version, and mostly there is none.
        if (!read(path)) return;
        const there = byId(raw);
        change(path, (c) => (hasWords(there.get(c.id), c) ? null : c));
      },
      noteSaved: (path: string, before: string, after: string) => {
        if (!read(path)) return;
        const [was, is] = [byId(before), byId(after)];
        change(path, (c) => {
          const [then, now] = [was.get(c.id), is.get(c.id)];
          if (!then) return now ? null : c;
          if (!now || !isOpen(now)) return null;
          const changed = withChanges(c, then, now);
          return hasWords(now, changed) ? null : changed;
        });
      },
      putBack: (path: string, id: string, raw: string) => {
        const removed = read(path)?.find((r) => r.comment.id === id);
        return removed ? putRemovedBack(raw, removed, pagesRef.current.get(path)?.get(id)) : null;
      },
      rename: (from: string, to: string) => {
        renameRecord(pagesRef.current, from, to);
        update((map) => renameRecord(map, from, to));
      },
      forget: (path: string) => {
        pagesRef.current.delete(path);
        update((map) => map.delete(path));
      },
    };
  }, [read, update]);
  return useMemo(() => ({ records, ...actions }), [records, actions]);
}
