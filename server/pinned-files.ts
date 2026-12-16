import { readFile, rename } from 'fs/promises';
import { randomBytes } from 'crypto';
import { join } from 'path';
import { atomicWriteFile, retryTransient } from './fs-retry';
import { acquireFileLock } from '../bin/file-lock.js';
import { mkdirIfNeeded } from './session-persistence';

/**
 * Pinned files: the reader's own list of documents to keep at hand, shown
 * above Recent in the file opener and on the no-file-open page. Kept in
 * `~/.md-redline/pinned-files.json`, not in the preferences file, because an
 * older server sharing the same home rewrites preferences without the keys it
 * does not know and would drop the pins on its next save.
 *
 * Every change is one operation (pin, unpin, rename, drop) applied under the
 * file lock to the list on disk, so windows and server processes never write a
 * whole list over each other's changes.
 */

const PINS_DIRNAME = '.md-redline';
const PINS_FILENAME = 'pinned-files.json';

/** More than anyone pins by hand; bounds the file a bad client could grow. */
export const MAX_PINNED_FILES = 100;
/** Longer than any real path on the platforms the app runs on. */
export const MAX_PINNED_PATH_LENGTH = 4096;

interface PinsFile {
  version: 1;
  /** Absolute paths, newest pin first. */
  paths: string[];
}

export function pinnedFilesPath(homeDir: string): string {
  return join(homeDir, PINS_DIRNAME, PINS_FILENAME);
}

/** A path fit to keep: a non-empty string of sane length with no NUL. */
export function isStorablePinPath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_PINNED_PATH_LENGTH &&
    !value.includes('\0')
  );
}

function sanitize(parsed: unknown): PinsFile | null {
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const { version, paths } = parsed as Record<string, unknown>;
  if (version !== 1 || !Array.isArray(paths)) return null;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of paths) {
    if (!isStorablePinPath(p) || seen.has(p)) continue;
    seen.add(p);
    out.push(p);
    if (out.length >= MAX_PINNED_FILES) break;
  }
  return { version: 1, paths: out };
}

async function quarantine(filePath: string, reason: string): Promise<void> {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const target = `${filePath}.corrupt-${stamp}-${randomBytes(3).toString('hex')}`;
  try {
    await retryTransient(() => rename(filePath, target));
    console.error(`Pinned files at ${filePath} were ${reason}. Moved the file to ${target}.`);
  } catch (err) {
    console.error(`Pinned files at ${filePath} were ${reason} and could not be moved aside:`, err);
  }
}

/** The list on disk; an unreadable or malformed file reads as empty. */
export async function listPinnedFiles(homeDir: string): Promise<string[]> {
  let raw: string;
  try {
    raw = await retryTransient(() => readFile(pinnedFilesPath(homeDir), 'utf-8'));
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
async function readForWrite(filePath: string): Promise<PinsFile> {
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
    await quarantine(filePath, 'not a pinned files list');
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
        const filePath = pinnedFilesPath(homeDir);
        await mkdirIfNeeded(join(homeDir, PINS_DIRNAME));
        const release = await acquireFileLock(filePath);
        try {
          const file = await readForWrite(filePath);
          const next = (await change(file.paths)).slice(0, MAX_PINNED_FILES);
          const same =
            next.length === file.paths.length && next.every((p, i) => p === file.paths[i]);
          if (!same) {
            await atomicWriteFile(
              filePath,
              JSON.stringify({ version: 1, paths: next } satisfies PinsFile, null, 2) + '\n',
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

/** Thrown by `pinFile` when the list is full and the path is not in it. */
export class PinsFullError extends Error {
  constructor() {
    super(`You can pin up to ${MAX_PINNED_FILES} files. Unpin one first.`);
    this.name = 'PinsFullError';
  }
}

/** Thrown by `pinFile` when its `stillThere` check fails under the lock. */
export class PinTargetGoneError extends Error {
  constructor() {
    super('File not found');
    this.name = 'PinTargetGoneError';
  }
}

/**
 * Pin `path`, or move it to the front when it is already pinned. `stillThere`
 * runs under the lock, just before the write: a rename or trash in another
 * window updates the list under the same lock, so a file it moved away after
 * the caller checked it is refused here rather than pinned under a dead path.
 */
export async function pinFile(
  homeDir: string,
  path: string,
  stillThere?: () => Promise<boolean>,
): Promise<string[]> {
  let refused: Error | null = null;
  const paths = await update(homeDir, async (paths) => {
    // Full: refused rather than drop the oldest pin without a word.
    if (!paths.includes(path) && paths.length >= MAX_PINNED_FILES) {
      refused = new PinsFullError();
      return paths;
    }
    if (stillThere && !(await stillThere())) {
      refused = new PinTargetGoneError();
      return paths;
    }
    return [path, ...paths.filter((p) => p !== path)];
  });
  if (refused) throw refused;
  return paths;
}

/**
 * Unpin the first of `candidates` that is pinned (the path as the reader
 * sent it, then its canonical form), in one write. Only one goes, so a path
 * that now leads to another pinned file never unpins that one too.
 */
export function unpinFirstOf(homeDir: string, candidates: string[]): Promise<string[]> {
  return update(homeDir, (paths) => {
    const hit = candidates.find((c) => paths.includes(c));
    return hit === undefined ? paths : paths.filter((p) => p !== hit);
  });
}

/** Unpin `path`; nothing changes when it is not pinned. */
export function unpinFile(homeDir: string, path: string): Promise<string[]> {
  return update(homeDir, (paths) => paths.filter((p) => p !== path));
}

/**
 * The file at `from` was renamed to `to`: its pin keeps its place under the
 * new path. An older pin already under `to` is dropped, so the path is listed
 * once. Nothing changes when `from` is not pinned.
 */
export function renamePinnedFile(homeDir: string, from: string, to: string): Promise<string[]> {
  return update(homeDir, (paths) =>
    from !== to && paths.includes(from)
      ? paths.filter((p) => p !== to).map((p) => (p === from ? to : p))
      : paths,
  );
}
