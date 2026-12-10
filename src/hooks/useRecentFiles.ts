import { useState, useCallback, useEffect, useRef } from 'react';
import { getPathBasename } from '../lib/path-utils';
import { fetchPreferences, savePreferencesToDisk } from '../lib/preferences-client';

const MAX_RECENT = 10;

export interface RecentFile {
  path: string;
  name: string;
  openedAt: string; // ISO-8601
}

export function useRecentFiles() {
  const [recentFiles, setRecentFiles] = useState<RecentFile[]>([]);
  // The live list. Every change is computed from it and writes it at once,
  // so changes in the same tick build on each other and clear hands its Undo
  // exactly what it removed.
  const listRef = useRef<RecentFile[]>([]);
  // One save in flight at a time, and only the newest waiting list after it:
  // saves sent side by side could reach the server out of order and leave an
  // older list on disk (a fast Clear then Undo, or a few quick removes).
  const savingRef = useRef(false);
  const queuedRef = useRef<RecentFile[] | null>(null);

  const persist = useCallback((list: RecentFile[]) => {
    queuedRef.current = list;
    if (savingRef.current) return;
    const drain = () => {
      const next = queuedRef.current;
      queuedRef.current = null;
      savingRef.current = next !== null;
      if (next) void savePreferencesToDisk({ recentFiles: next }).finally(drain);
    };
    drain();
  }, []);

  // Until the list on disk has loaded, changes show at once but wait to be
  // saved: a file opened at startup (`mdr foo.md`) would otherwise save a
  // one-file list over the saved history. Once it loads they are replayed
  // over it, in order, and saved.
  const hydratedRef = useRef(false);
  const earlyUpdatesRef = useRef<((prev: RecentFile[]) => RecentFile[])[]>([]);

  const commit = useCallback(
    (update: (prev: RecentFile[]) => RecentFile[]) => {
      const prev = listRef.current;
      const next = update(prev);
      if (next === prev) return;
      listRef.current = next;
      setRecentFiles(next);
      if (hydratedRef.current) persist(next);
      else earlyUpdatesRef.current.push(update);
    },
    [persist],
  );

  // Hydrate from disk on mount. Disk is the source of truth.
  useEffect(() => {
    let cancelled = false;
    fetchPreferences().then((prefs) => {
      if (cancelled) return;
      hydratedRef.current = true;
      const disk = Array.isArray(prefs.recentFiles) ? (prefs.recentFiles as RecentFile[]) : [];
      const early = earlyUpdatesRef.current;
      earlyUpdatesRef.current = [];
      const next = early.reduce((list, update) => update(list), disk);
      listRef.current = next;
      setRecentFiles(next);
      if (early.length > 0) persist(next);
    });
    return () => {
      cancelled = true;
    };
  }, [persist]);

  // Several at once (a drop of files on the desktop app) in one update and
  // one save, the first one newest.
  const addRecentFiles = useCallback(
    (paths: string[]) => {
      const fresh = [...new Set(paths)];
      if (fresh.length === 0) return;
      commit((prev) => {
        const openedAt = new Date().toISOString();
        const added = fresh.map((path) => ({
          path,
          name: getPathBasename(path) || path,
          openedAt,
        }));
        return [...added, ...prev.filter((f) => !fresh.includes(f.path))].slice(0, MAX_RECENT);
      });
    },
    [commit],
  );

  const addRecentFile = useCallback((path: string) => addRecentFiles([path]), [addRecentFiles]);

  const removeRecentFile = useCallback(
    (path: string) =>
      commit((prev) =>
        prev.some((f) => f.path === path) ? prev.filter((f) => f.path !== path) : prev,
      ),
    [commit],
  );

  /**
   * A file was renamed: same place in the list, new path and name. An older
   * entry already under the new path (a file there once, since gone) is
   * dropped, so the path is listed once.
   */
  const renameRecentFile = useCallback(
    (from: string, to: string) =>
      commit((prev) =>
        from !== to && prev.some((f) => f.path === from)
          ? prev
              .filter((f) => f.path !== to)
              .map((f) =>
                f.path === from ? { ...f, path: to, name: getPathBasename(to) || to } : f,
              )
          : prev,
      ),
    [commit],
  );

  /** Empties the list and returns what it held, for an Undo. */
  const clearRecentFiles = useCallback((): RecentFile[] => {
    const removed = listRef.current;
    commit((prev) => (prev.length === 0 ? prev : []));
    return removed;
  }, [commit]);

  /**
   * Undoes a clear: puts `removed` back behind anything opened since, so a
   * file opened after the clear stays newest.
   */
  const restoreRecentFiles = useCallback(
    (removed: RecentFile[]) => {
      if (removed.length === 0) return;
      commit((prev) => {
        const kept = new Set(prev.map((f) => f.path));
        return [...prev, ...removed.filter((f) => !kept.has(f.path))].slice(0, MAX_RECENT);
      });
    },
    [commit],
  );

  return {
    recentFiles,
    addRecentFile,
    addRecentFiles,
    removeRecentFile,
    renameRecentFile,
    clearRecentFiles,
    restoreRecentFiles,
  };
}
