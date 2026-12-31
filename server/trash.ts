import type { execFile } from 'child_process';
import { link, open, rename, unlink } from 'fs/promises';
import type { FileHandle } from 'fs/promises';
import { basename, extname, join } from 'path';
import { recycleFile } from './recycle-bin';

export class TrashError extends Error {}
export class TrashUnavailableError extends TrashError {}
/** The file's drive keeps no Recycle Bin (a network drive), or it is off or too small. */
export class NoRecycleBinError extends TrashError {}
/** Another program saved the file while it was on its way. */
export class TrashChangedError extends TrashError {}
/** The file is not in the Trash, and not at its old path either. */
export class TrashStrayError extends TrashError {
  /** Where it is, or null when it is gone. */
  readonly at: string | null;
  constructor(message: string, at: string | null) {
    super(message);
    this.at = at;
  }
}

export interface TrashDeps {
  execFileImpl: typeof execFile;
  platformName: NodeJS.Platform;
  /** lstat-based existence check; injectable for tests. */
  exists: (path: string) => Promise<boolean>;
  /** Test hook (e2e): when set, the file is renamed into this folder instead of the OS Trash. */
  testTrashDir?: string;
}

const MAC_TRASH_TOOL = '/usr/bin/trash';

// The path arrives as argv[0], never interpolated into the script. Do not
// dereference the error Ref: that crashed osascript in a spike.
const JXA_TRASH_SCRIPT =
  'ObjC.import("Foundation"); function run(argv){ const e = Ref(); ' +
  'const ok = $.NSFileManager.defaultManager.trashItemAtURLResultingItemURLError(' +
  '$.NSURL.fileURLWithPath(argv[0]), null, e); ' +
  'if (!ok) throw new Error("trash failed"); return "ok"; }';

function run(deps: TrashDeps, file: string, args: string[]): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    deps.execFileImpl(file, args, { timeout: 30000 }, (err) => {
      if (err) return reject(new TrashError('Moving to the Trash failed'));
      resolve();
    });
  });
}

function errnoOf(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | undefined)?.code;
}

/**
 * Errors from `link` that mean the volume has no hard links: claim with an
 * exclusive create instead. EISDIR is what Node makes of the answer Windows
 * gives on exFAT and FAT32 (#557).
 */
export const NO_HARD_LINKS: ReadonlySet<string> = new Set([
  'EPERM',
  'ENOTSUP',
  'EOPNOTSUPP',
  'EXDEV',
  'EMLINK',
  'ENOSYS',
  'EISDIR',
]);
const MAX_TEST_TRASH_NAMES = 10000;

/**
 * Moves `path` to `candidate` only if no file has that name: false when one
 * does. The name is claimed atomically (a hard link, or an exclusive create
 * where links are not available), so two moves of files with the same name
 * never overwrite each other.
 */
async function claimAndMove(path: string, candidate: string): Promise<boolean> {
  try {
    await link(path, candidate);
  } catch (err) {
    const code = errnoOf(err);
    if (code === 'EEXIST') return false;
    if (!code || !NO_HARD_LINKS.has(code)) throw err;
    let fh: FileHandle;
    try {
      fh = await open(candidate, 'wx');
    } catch (claimErr) {
      if (errnoOf(claimErr) === 'EEXIST') return false;
      throw claimErr;
    }
    // The empty file is ours from here, so replacing it loses nothing, and
    // any failure (closing it included) removes it again.
    try {
      await fh.close();
      await rename(path, candidate);
    } catch (moveErr) {
      await unlink(candidate).catch(() => undefined);
      throw moveErr;
    }
    return true;
  }
  try {
    await unlink(path);
  } catch (err) {
    await unlink(candidate).catch(() => undefined);
    throw err;
  }
  return true;
}

async function moveIntoTestDir(path: string, dir: string): Promise<void> {
  const name = basename(path);
  const ext = extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  try {
    for (let n = 1; n <= MAX_TEST_TRASH_NAMES; n++) {
      const candidate = join(dir, n === 1 ? name : `${stem} ${n}${ext}`);
      if (await claimAndMove(path, candidate)) return;
    }
  } catch {
    throw new TrashError('Moving to the Trash failed');
  }
  throw new TrashError('Moving to the Trash failed');
}

/** Moves a file to the OS Trash. Never deletes for good. Throws TrashError. */
export async function trashFile(path: string, deps: TrashDeps): Promise<void> {
  if (deps.testTrashDir) {
    await moveIntoTestDir(path, deps.testTrashDir);
    return;
  }
  if (deps.platformName === 'darwin') {
    if (await deps.exists(MAC_TRASH_TOOL)) {
      await run(deps, MAC_TRASH_TOOL, ['-s', path]);
    } else {
      await run(deps, 'osascript', ['-l', 'JavaScript', '-e', JXA_TRASH_SCRIPT, path]);
    }
  } else if (deps.platformName === 'linux') {
    await run(deps, 'gio', ['trash', path]);
  } else if (deps.platformName === 'win32') {
    const outcome = await recycleFile(path, deps);
    if (outcome.status === 'no-bin') throw new NoRecycleBinError('This drive has no Recycle Bin');
    if (outcome.status === 'changed') throw new TrashChangedError('The file changed meanwhile');
    if (outcome.status === 'failed') {
      if (outcome.path === path) throw new TrashError(outcome.reason);
      throw new TrashStrayError(outcome.reason, outcome.path);
    }
  } else {
    throw new TrashUnavailableError('Moving to the Trash is not available on this platform');
  }
  if (await deps.exists(path)) {
    throw new TrashError('The file is still there after moving it to the Trash');
  }
}
