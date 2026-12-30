import { useState, useCallback, useEffect, useRef } from 'react';
import { getPathBasename } from '../lib/path-utils';
import { fetchPreferences, savePreferencesToDisk } from '../lib/preferences-client';
import { MAX_FAVORITES } from './useFavoriteFiles';

/** How many non-favorite files Recent shows. Favorites are kept on top of these. */
export const MAX_RECENT = 10;
/**
 * Non-favorite entries kept beyond what Recent shows. A file opened under another
 * spelling of its path (a symlink, `~/`) is added under that spelling and only
 * renamed to the path it loads under once it loads; if that turns out to be a
 * favorite, the entry it pushed past the tenth is still here to show.
 */
const RECENT_SPARE = 5;

export interface RecentFile {
  path: string;
  name: string;
  openedAt: string; // ISO-8601
}

/**
 * Keeps the newest MAX_RECENT (+ RECENT_SPARE) non-favorite files, and every favorite. Favorite
 * files are not shown under Recent, so they must not push out the files that
 * are.
 */
function trimRecent(
  list: RecentFile[],
  isFavorite: (path: string) => boolean,
  keep: number,
): RecentFile[] {
  let nonFavorites = 0;
  return list.filter((f) => isFavorite(f.path) || ++nonFavorites <= keep);
}

interface Options {
  /** Whether a file is a favorite, for trimming (see trimRecent) and Clear. */
  isFavorite?: (path: string) => boolean;
  /**
   * False until the favorites list has been read. Until then no file is known to
   * be a favorite, so a trim keeps room for every favorite rather than drop entries
   * that may turn out to be favorites.
   */
  favoritesLoaded?: boolean;
}

export function useRecentFiles({ isFavorite, favoritesLoaded = true }: Options = {}) {
  const isFavoriteRef = useRef(isFavorite);
  isFavoriteRef.current = isFavorite;
  const favoritesLoadedRef = useRef(favoritesLoaded);
  favoritesLoadedRef.current = favoritesLoaded;
  const trim = useCallback((list: RecentFile[]) => {
    const isFavoriteNow = isFavoriteRef.current;
    if (!isFavoriteNow) return trimRecent(list, () => false, MAX_RECENT);
    if (!favoritesLoadedRef.current)
      return list.slice(0, MAX_RECENT + RECENT_SPARE + MAX_FAVORITES);
    return trimRecent(list, isFavoriteNow, MAX_RECENT + RECENT_SPARE);
  }, []);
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
        return trim([...added, ...prev.filter((f) => !fresh.includes(f.path))]);
      });
    },
    [commit, trim],
  );

  const addRecentFile = useCallback((path: string) => addRecentFiles([path]), [addRecentFiles]);

  /** Returns the list as it stood, for `restoreRecentFile`, or null if the file was not in it. */
  const removeRecentFile = useCallback(
    (path: string): RecentFile[] | null => {
      const before = listRef.current;
      if (!before.some((f) => f.path === path)) return null;
      commit((prev) => prev.filter((f) => f.path !== path));
      return before;
    },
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

  /**
   * Empties the list and returns what it held, for an Undo. Favorites keep
   * their entries: they are not shown under Recent, and removing a favorite brings them
   * back there.
   */
  const clearRecentFiles = useCallback((): RecentFile[] => {
    const isFavoriteNow = favoritesLoadedRef.current ? isFavoriteRef.current : undefined;
    const keep = (f: RecentFile) => (isFavoriteNow ? isFavoriteNow(f.path) : false);
    const removed = listRef.current.filter((f) => !keep(f));
    commit((prev) => {
      const kept = prev.filter(keep);
      return kept.length === prev.length ? prev : kept;
    });
    return removed;
  }, [commit]);

  /**
   * A non-favorite file goes back to the top of Recent, keeping when it was last
   * opened, so it lands where the reader just saw it go.
   */
  const bringRecentToFront = useCallback(
    (path: string) =>
      commit((prev) => {
        const entry = prev.find((f) => f.path === path) ?? {
          path,
          name: getPathBasename(path) || path,
          openedAt: new Date().toISOString(),
        };
        if (prev[0]?.path === path) return prev;
        return trim([entry, ...prev.filter((f) => f.path !== path)]);
      }),
    [commit, trim],
  );

  /**
   * Undoes a clear: puts `removed` back behind anything opened since, so a
   * file opened after the clear stays newest.
   */
  const restoreRecentFiles = useCallback(
    (removed: RecentFile[]) => {
      if (removed.length === 0) return;
      commit((prev) => {
        const kept = new Set(prev.map((f) => f.path));
        return trim([...prev, ...removed.filter((f) => !kept.has(f.path))]);
      });
    },
    [commit, trim],
  );

  /**
   * Undoes one removal: `path` goes back to its place in `before`, below the
   * nearest file it was under that has not been opened again since. One opened
   * again meanwhile stays where that put it.
   */
  const restoreRecentFile = useCallback(
    (path: string, before: readonly RecentFile[]) =>
      commit((prev) => {
        const at = before.findIndex((f) => f.path === path);
        if (at < 0 || prev.some((f) => f.path === path)) return prev;
        const same = (a: RecentFile) => (b: RecentFile) =>
          b.path === a.path && b.openedAt === a.openedAt;
        const above = before.slice(0, at).findLast((f) => prev.some(same(f)));
        // First in the list, or nothing above it is left: over what was below it.
        const below = before.slice(at + 1).find((f) => prev.some(same(f)));
        const index = above
          ? prev.findIndex(same(above)) + 1
          : below
            ? prev.findIndex(same(below))
            : prev.length;
        return trim([...prev.slice(0, index), before[at], ...prev.slice(index)]);
      }),
    [commit, trim],
  );

  return {
    recentFiles,
    addRecentFile,
    addRecentFiles,
    removeRecentFile,
    renameRecentFile,
    clearRecentFiles,
    restoreRecentFiles,
    restoreRecentFile,
    bringRecentToFront,
  };
}
