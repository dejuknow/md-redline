import { readFile, rename } from 'fs/promises';
import { randomBytes } from 'crypto';
import { join } from 'path';
import { atomicWriteFile, retryTransient } from './fs-retry';
import { acquireFileLock } from '../bin/file-lock.js';
import { mkdirIfNeeded } from './session-persistence';

/**
 * Favorites: the reader's own list of documents to keep at hand, shown
 * above Recent in the file opener and on the no-file-open page. Kept in
 * `~/.md-redline/favorite-files.json`, not in the preferences file, because an
 * older server sharing the same home rewrites preferences without the keys it
 * does not know and would drop the favorites on its next save.
 *
 * Every change is one operation (add, remove, rename, drop) applied under the
 * file lock to the list on disk, so windows and server processes never write a
 * whole list over each other's changes.
 */

const FAVORITES_DIRNAME = '.md-redline';
const FAVORITES_FILENAME = 'favorite-files.json';

/** More than anyone keeps by hand; bounds the file a bad client could grow. */
export const MAX_FAVORITE_FILES = 100;
/** Longer than any real path on the platforms the app runs on. */
export const MAX_FAVORITE_PATH_LENGTH = 4096;

interface FavoritesFile {
  version: 1;
  /** Absolute paths, newest favorite first. */
  paths: string[];
}

export function favoriteFilesPath(homeDir: string): string {
  return join(homeDir, FAVORITES_DIRNAME, FAVORITES_FILENAME);
}

/** A path fit to keep: a non-empty string of sane length with no NUL. */
export function isStorableFavoritePath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_FAVORITE_PATH_LENGTH &&
    !value.includes('\0')
  );
}

function sanitize(parsed: unknown): FavoritesFile | null {
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const { version, paths } = parsed as Record<string, unknown>;
  if (version !== 1 || !Array.isArray(paths)) return null;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of paths) {
    if (!isStorableFavoritePath(p) || seen.has(p)) continue;
    seen.add(p);
    out.push(p);
    if (out.length >= MAX_FAVORITE_FILES) break;
  }
  return { version: 1, paths: out };
}

async function quarantine(filePath: string, reason: string): Promise<void> {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const target = `${filePath}.corrupt-${stamp}-${randomBytes(3).toString('hex')}`;
  try {
    await retryTransient(() => rename(filePath, target));
    console.error(`Favorites at ${filePath} were ${reason}. Moved the file to ${target}.`);
  } catch (err) {
    console.error(`Favorites at ${filePath} were ${reason} and could not be moved aside:`, err);
  }
}

/** The list on disk; an unreadable or malformed file reads as empty. */
export async function listFavoriteFiles(homeDir: string): Promise<string[]> {
  let raw: string;
  try {
    raw = await retryTransient(() => readFile(favoriteFilesPath(homeDir), 'utf-8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  try {
    return sanitize(JSON.parse(raw))?.paths ?? [];
  } catch {
    return [];
  }
}

/** Read for a write: a corrupt file is moved aside first. Caller holds the lock. */
async function readForWrite(filePath: string): Promise<FavoritesFile> {
  let raw: string;
  try {
    raw = await retryTransient(() => readFile(filePath, 'utf-8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, paths: [] };
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    await quarantine(filePath, 'not valid JSON');
    return { version: 1, paths: [] };
  }
  const file = sanitize(parsed);
  if (!file) {
    await quarantine(filePath, 'not a favorites list');
    return { version: 1, paths: [] };
  }
  return file;
}

// In-process chain, so one process does not spin on its own file lock. The
// cross-process file lock is what serializes separate processes.
let writeChain: Promise<void> = Promise.resolve();

/**
 * Apply `change` to the list on disk under the lock and write the result when
 * it differs. Answers the list as it now stands.
 */
function update(
  homeDir: string,
  change: (paths: string[]) => string[] | Promise<string[]>,
): Promise<string[]> {
  return new Promise<string[]>((resolve, reject) => {
    writeChain = writeChain.then(async () => {
      try {
        const filePath = favoriteFilesPath(homeDir);
        await mkdirIfNeeded(join(homeDir, FAVORITES_DIRNAME));
        const release = await acquireFileLock(filePath);
        try {
          const file = await readForWrite(filePath);
          const next = (await change(file.paths)).slice(0, MAX_FAVORITE_FILES);
          const same =
            next.length === file.paths.length && next.every((p, i) => p === file.paths[i]);
          if (!same) {
            await atomicWriteFile(
              filePath,
              JSON.stringify({ version: 1, paths: next } satisfies FavoritesFile, null, 2) + '\n',
            );
          }
          resolve(next);
        } finally {
          await release();
        }
      } catch (err) {
        reject(err);
      }
    });
  });
}

/** Thrown by `addFavorite` when the list is full and the path is not in it. */
export class FavoritesFullError extends Error {
  constructor() {
    super(`You can have up to ${MAX_FAVORITE_FILES} favorites. Remove one first.`);
    this.name = 'FavoritesFullError';
  }
}

/** Thrown by `addFavorite` when its `stillThere` check fails under the lock. */
export class FavoriteTargetGoneError extends Error {
  constructor() {
    super('File not found');
    this.name = 'FavoriteTargetGoneError';
  }
}

/** A list after a change, and whether the change added or removed the path. */
export interface FavoritesChange {
  paths: string[];
  /** False when the path was already in (add) or already out (remove). */
  changed: boolean;
  /** For a remove that changed the list: the entry it took out. */
  removed?: string;
}

/**
 * Add `path` to Favorites, or move it to the front when it is already there. `stillThere`
 * runs under the lock, just before the write: a rename or trash in another
 * window updates the list under the same lock, so a file it moved away after
 * the caller checked it is refused here rather than added under a dead path.
 */
export async function addFavorite(
  homeDir: string,
  path: string,
  stillThere?: () => Promise<boolean>,
): Promise<FavoritesChange> {
  let refused: Error | null = null;
  let changed = false;
  const paths = await update(homeDir, async (paths) => {
    // Full: refused rather than drop the oldest favorite without a word.
    if (!paths.includes(path) && paths.length >= MAX_FAVORITE_FILES) {
      refused = new FavoritesFullError();
      return paths;
    }
    if (stillThere && !(await stillThere())) {
      refused = new FavoriteTargetGoneError();
      return paths;
    }
    changed = !paths.includes(path);
    return [path, ...paths.filter((p) => p !== path)];
  });
  if (refused) throw refused;
  return { paths, changed };
}

/**
 * Remove the first of `candidates` that is a favorite (the path as the reader
 * sent it, then its canonical form), in one write. Only one goes, so a path
 * that now leads to another favorite never removes that one too.
 */
export async function removeFirstFavoriteOf(
  homeDir: string,
  candidates: string[],
): Promise<FavoritesChange> {
  let removed: string | undefined;
  const paths = await update(homeDir, (paths) => {
    removed = candidates.find((c) => paths.includes(c));
    return removed === undefined ? paths : paths.filter((p) => p !== removed);
  });
  return removed === undefined ? { paths, changed: false } : { paths, changed: true, removed };
}

/** Remove `path` from Favorites; nothing changes when it is not a favorite. */
export function removeFavorite(homeDir: string, path: string): Promise<string[]> {
  return update(homeDir, (paths) => paths.filter((p) => p !== path));
}

/**
 * The file at `from` was renamed to `to`: its favorite keeps its place under the
 * new path. An older favorite already under `to` is dropped, so the path is listed
 * once. Nothing changes when `from` is not a favorite.
 */
export function renameFavoriteFile(homeDir: string, from: string, to: string): Promise<string[]> {
  return update(homeDir, (paths) =>
    from !== to && paths.includes(from)
      ? paths.filter((p) => p !== to).map((p) => (p === from ? to : p))
      : paths,
  );
}
