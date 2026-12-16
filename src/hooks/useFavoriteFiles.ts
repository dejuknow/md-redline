import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getPathBasename } from '../lib/path-utils';
import { getApiErrorMessage, readJsonResponse, type ApiErrorPayload } from '../lib/http';

export interface FavoriteFile {
  path: string;
  name: string;
}

/** What the server did with one add or remove, once it has answered. */
export interface FavoriteChangeResult {
  op: 'add' | 'remove';
  /** The path as stored (canonical for an add). */
  path: string;
  /** False when the path was already in (add) or already out (remove). */
  changed: boolean;
}

type FavoriteOp = {
  op: 'add' | 'remove';
  path: string;
  onDone?: (result: FavoriteChangeResult) => void;
};
type FavoritesResponse = { paths?: unknown; path?: unknown; changed?: unknown } & ApiErrorPayload;

/** The server keeps at most this many (MAX_FAVORITE_FILES in server/favorite-files.ts). */
export const MAX_FAVORITES = 100;

/**
 * Ceiling on one request. The server answers from a small local file, so a
 * request near this is one that will never come back (a dropped socket, a
 * suspended laptop); without it one hung change would hold every later one.
 */
const REQUEST_TIMEOUT_MS = 10_000;

function sameList(a: string[] | null, b: string[]): boolean {
  return a !== null && a.length === b.length && a.every((p, i) => p === b[i]);
}

function pathsOf(data: FavoritesResponse | null): string[] | null {
  return data && Array.isArray(data.paths)
    ? data.paths.filter((p): p is string => typeof p === 'string')
    : null;
}

/** What the list will be once `ops` land, in order, on `paths`. */
export function applyFavoriteOps(paths: string[], ops: FavoriteOp[]): string[] {
  let out = paths;
  for (const { op, path } of ops) {
    out = out.filter((p) => p !== path);
    if (op === 'add') out = [path, ...out];
  }
  return out;
}

interface Options {
  /** An add or remove the server refused or never answered. */
  onError?: (message: string) => void;
  /**
   * An add landed under another spelling of its path (the server keeps the
   * canonical one: symlinks followed, `~` expanded), so other lists holding
   * the spelling it was added by can switch to the stored one.
   */
  onCanonicalPath?: (given: string, canonical: string) => void;
}

/**
 * The reader's favorites, newest first, kept on disk by the server
 * (`/api/favorite-files`). Each change is one add or remove, sent one at a time
 * so they reach the server in the order they were made; the list shown is the
 * last list the server answered with the changes still on their way applied
 * over it. The list is read again when the window comes back to the front,
 * which picks up favorites made in another window, and (through `refresh`) after a
 * rename or a trash, which the server applies to the list itself.
 */
export function useFavoriteFiles({ onError, onCanonicalPath }: Options = {}) {
  // The server's list, null until the first read lands.
  const [confirmed, setConfirmed] = useState<string[] | null>(null);
  // True once the first read has finished, whether or not it succeeded.
  const [settled, setSettled] = useState(false);
  const [pending, setPending] = useState<FavoriteOp[]>([]);
  const pendingRef = useRef<FavoriteOp[]>([]);
  const sendingRef = useRef(false);
  // Every request takes the next number when it is sent; an answer is applied
  // only when no later-sent request has been applied already, so a read that
  // started before a change cannot put the old list back.
  const seqRef = useRef(0);
  const appliedSeqRef = useRef(0);
  const refreshWantedRef = useRef(false);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const onCanonicalPathRef = useRef(onCanonicalPath);
  onCanonicalPathRef.current = onCanonicalPath;
  const mountedRef = useRef(true);
  useEffect(() => {
    // Set here too: StrictMode runs the cleanup and then this effect again.
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const accept = useCallback((seq: number, paths: string[]) => {
    if (!mountedRef.current || seq < appliedSeqRef.current) return;
    appliedSeqRef.current = seq;
    // The same list again (a read on every focus) changes nothing.
    setConfirmed((prev) => (sameList(prev, paths) ? prev : paths));
  }, []);

  const read = useCallback(async () => {
    const seq = ++seqRef.current;
    try {
      const res = await fetch('/api/favorite-files', {
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const paths = pathsOf(await readJsonResponse<FavoritesResponse>(res));
      if (res.ok && paths) accept(seq, paths);
    } catch {
      // Unreachable server: keep what is shown; the next focus reads again.
    }
    if (mountedRef.current) setSettled(true);
  }, [accept]);

  /** Read the list now, or once the changes on their way have landed. */
  const refresh = useCallback(() => {
    if (sendingRef.current) refreshWantedRef.current = true;
    else void read();
  }, [read]);

  const drain = useCallback(async () => {
    if (sendingRef.current) return;
    sendingRef.current = true;
    try {
      while (pendingRef.current.length > 0) {
        const next = pendingRef.current[0];
        const seq = ++seqRef.current;
        let failed: string | null = null;
        try {
          const res = await fetch('/api/favorite-files', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ op: next.op, path: next.path }),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          });
          const data = await readJsonResponse<FavoritesResponse>(res);
          const paths = pathsOf(data);
          if (res.ok && paths) {
            accept(seq, paths);
            const canonical = typeof data?.path === 'string' ? data.path : null;
            if (next.op === 'add' && canonical && canonical !== next.path && mountedRef.current) {
              onCanonicalPathRef.current?.(next.path, canonical);
            }
            if (mountedRef.current) {
              next.onDone?.({
                op: next.op,
                path: canonical ?? next.path,
                changed: data?.changed === true,
              });
            }
          } else {
            failed = getApiErrorMessage(res, data, 'Could not save favorites');
          }
        } catch {
          failed = 'Could not reach md-redline to save favorites';
        }
        pendingRef.current = pendingRef.current.slice(1);
        if (mountedRef.current) setPending(pendingRef.current);
        if (failed !== null) {
          refreshWantedRef.current = true;
          const name = getPathBasename(next.path) || next.path;
          onErrorRef.current?.(
            `${next.op === 'add' ? `Could not add ${name} to Favorites` : `Could not remove ${name} from Favorites`}: ${failed}`,
          );
        }
      }
    } finally {
      sendingRef.current = false;
    }
    if (refreshWantedRef.current) {
      refreshWantedRef.current = false;
      void read();
    }
  }, [accept, read]);

  const enqueue = useCallback(
    (op: FavoriteOp) => {
      pendingRef.current = [...pendingRef.current, op];
      setPending(pendingRef.current);
      void drain();
    },
    [drain],
  );

  useEffect(() => {
    void read();
    const onFront = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    window.addEventListener('focus', onFront);
    document.addEventListener('visibilitychange', onFront);
    return () => {
      window.removeEventListener('focus', onFront);
      document.removeEventListener('visibilitychange', onFront);
    };
  }, [read, refresh]);

  const paths = useMemo(() => applyFavoriteOps(confirmed ?? [], pending), [confirmed, pending]);
  const favoriteSet = useMemo(() => new Set(paths), [paths]);
  const favoriteFiles = useMemo<FavoriteFile[]>(
    () => paths.map((path) => ({ path, name: getPathBasename(path) || path })),
    [paths],
  );
  const isFavorite = useCallback((path: string) => favoriteSet.has(path), [favoriteSet]);

  /** Add when not a favorite, else remove; `onDone` runs once the server has answered. */
  const toggleFavorite = useCallback(
    (path: string, onDone?: (result: FavoriteChangeResult) => void) =>
      enqueue({ op: favoriteSet.has(path) ? 'remove' : 'add', path, onDone }),
    [enqueue, favoriteSet],
  );

  /** One explicit add or remove, whatever the list shows (an Undo sends the inverse). */
  const changeFavorite = useCallback(
    (op: 'add' | 'remove', path: string) => enqueue({ op, path }),
    [enqueue],
  );

  /** Whether the list has been read from the server yet. */
  const loaded = confirmed !== null;

  return { favoriteFiles, isFavorite, toggleFavorite, changeFavorite, refresh, loaded, settled };
}
