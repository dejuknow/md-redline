import { useMemo, useRef } from 'react';
import type { MdComment } from '../types';
import { commentsIn, isOpen } from '../lib/handed-off';
import {
  hasWords,
  parseRemoved,
  putRemovedBack,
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
   * file, however it reads by now, or that the reader reworded or finished there.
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
  const { records, read, update } = useStoredRecords(REMOVED_COMMENTS_STORAGE_KEY, parseRemoved);
  // The texts they were on, by file path and comment id. For this window only: too large to store.
  const pagesRef = useRef(new Map<string, Map<string, string>>());

  const actions = useMemo(() => {
    const byId = (raw: string) => new Map(commentsIn(raw).map((c) => [c.id, c]));
    /** Drops those that are back. */
    const drop = (path: string, isBack: (removed: MdComment) => boolean) => {
      update((map) =>
        changeRecord(map, path, (list) => {
          const left = list?.filter((r) => !isBack(r.comment));
          if (left?.length === list?.length) return list;
          return left?.length ? left : undefined;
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
        // Read as it stands here first: this is asked at every version.
        if (!read(path)) return;
        const there = byId(raw);
        drop(path, (c) => hasWords(there.get(c.id), c));
      },
      noteSaved: (path: string, before: string, after: string) => {
        if (!read(path)) return;
        const [was, is] = [byId(before), byId(after)];
        drop(path, (c) => {
          const [then, now] = [was.get(c.id), is.get(c.id)];
          if (!then || hasWords(now, c)) return now !== undefined;
          return !now || now.text !== then.text || !isOpen(now);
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
