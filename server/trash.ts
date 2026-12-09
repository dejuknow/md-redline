import type { execFile } from 'child_process';
import { lstat, rename } from 'fs/promises';
import { basename, extname, join } from 'path';

export class TrashError extends Error {}
export class TrashUnavailableError extends TrashError {}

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

async function lstatExists(p: string): Promise<boolean> {
  try {
    await lstat(p);
    return true;
  } catch {
    return false;
  }
}

async function moveIntoTestDir(path: string, dir: string): Promise<void> {
  const name = basename(path);
  const ext = extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  let candidate = join(dir, name);
  for (let n = 2; await lstatExists(candidate); n++) {
    candidate = join(dir, `${stem} ${n}${ext}`);
  }
  try {
    await rename(path, candidate);
  } catch {
    throw new TrashError('Moving to the Trash failed');
  }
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
  } else {
    // Windows recycle APIs can delete for good, so it is refused.
    throw new TrashUnavailableError('Moving to the Trash is not available on this platform');
  }
  if (await deps.exists(path)) {
    throw new TrashError('The file is still there after moving it to the Trash');
  }
}
