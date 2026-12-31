import { useMemo, useRef } from 'react';
import { commentsIn } from '../lib/handed-off';
import { parseRemoved, putRemovedBack, withRemoved, type Removed } from '../lib/removed-comments';
import type { MdComment } from '../types';
import { changeRecord, renameRecord, useStoredRecords, type Records } from './useStoredRecords';

export const REMOVED_COMMENTS_STORAGE_KEY = 'md-redline-removed-comments';

export interface RemovedComments {
  /** The comments taken out, by file path, oldest first. Some can be back in the tab's text. */
  records: Records<readonly Removed[]>;
  read: (path: string) => readonly Removed[];
  /** `comments` of `page`, the text without comments they were on, were taken out of the file. */
  note: (path: string, comments: readonly MdComment[], page: string) => void;
  /** `raw` is on disk: what is in it is no longer removed. */
  noteOnDisk: (path: string, raw: string) => void;
  /** `raw` with the one with this id in it again, or null when there is no place or no such one. */
  putBack: (path: string, id: string, raw: string) => string | null;
  rename: (from: string, to: string) => void;
  forget: (path: string) => void;
}

const keyOf = (path: string, id: string) => `${path}\n${id}`;

/**
 * Remembers, per file, the comments that someone else's save took out of it before they
 * were handed off (`Removed`), in localStorage: a reader who comes back to a reloaded page
 * can still put them back. One stays until it is on disk again, so what a put-back that
 * did not get there brought is not lost with it.
 */
export function useRemovedComments(): RemovedComments {
  const { records, read, update } = useStoredRecords(REMOVED_COMMENTS_STORAGE_KEY, parseRemoved);
  // The texts they were on, for this window only: too large to store.
  const pagesRef = useRef(new Map<string, string>());

  const actions = useMemo(
    () => ({
      read: (path: string) => read(path) ?? [],
      note: (path: string, comments: readonly MdComment[], page: string) => {
        if (comments.length === 0) return;
        for (const c of comments) pagesRef.current.set(keyOf(path, c.id), page);
        const at = Date.now();
        update((map) =>
          changeRecord(map, path, (list) => withRemoved(list ?? [], comments, page, at)),
        );
      },
      noteOnDisk: (path: string, raw: string) => {
        // Read as it stands here first: this is asked at every save.
        if (!read(path)) return;
        const there = new Set(commentsIn(raw).map((c) => c.id));
        for (const id of there) pagesRef.current.delete(keyOf(path, id));
        update((map) =>
          changeRecord(map, path, (list) => {
            const left = list?.filter((r) => !there.has(r.comment.id));
            if (left?.length === list?.length) return list;
            return left?.length ? left : undefined;
          }),
        );
      },
      putBack: (path: string, id: string, raw: string) => {
        const removed = read(path)?.find((r) => r.comment.id === id);
        return removed ? putRemovedBack(raw, removed, pagesRef.current.get(keyOf(path, id))) : null;
      },
      rename: (from: string, to: string) => update((map) => renameRecord(map, from, to)),
      forget: (path: string) => update((map) => map.delete(path)),
    }),
    [read, update],
  );
  return useMemo(() => ({ records, ...actions }), [records, actions]);
}
