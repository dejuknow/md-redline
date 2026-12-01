import { watch as fsWatch, statSync } from 'fs';

/** One line of the watch diagnostics ring. Never carries file content. */
export interface WatchLogEntry {
  t: number;
  path: string;
  kind: string;
  detail?: string;
}

export interface FollowFileDeps {
  /** fs.watch, or a fake in tests. */
  watch?: (
    path: string,
    listener: (eventType: string) => void,
  ) => { close(): void; on(event: 'error', cb: () => void): unknown };
  /** The inode the path names now, or null when it names nothing. */
  inodeOf?: (path: string) => number | null;
  debounceMs?: number;
  log?: (entry: WatchLogEntry) => void;
}

export interface FollowedFile {
  /**
   * Reattach when the path now names a different file than the one being
   * watched, so later changes reach the watcher. It does not settle: the
   * caller is reading the file and catches up from that. Returns whether it
   * had to.
   */
  ensureCurrent(): boolean;
  /** The inode the watcher is bound to, for diagnostics. */
  watchedInode(): number | null;
  close(): void;
}

function defaultInodeOf(path: string): number | null {
  try {
    return statSync(path).ino;
  } catch {
    return null;
  }
}

/**
 * Watches one file by path rather than by the file it named at attach time.
 *
 * fs.watch on macOS binds to the inode (kqueue), and every atomic save, the
 * server's own included, replaces the inode. The watcher used to reattach
 * only when the last event of a debounce window was a `rename`, so a later
 * event in the same window left it on the replaced file, deaf to every write
 * after. Now any rename in the window counts, and so does finding that the
 * path names a different inode than the one watched, which needs no event
 * names at all. `ensureCurrent` runs the same check on demand, for a caller
 * that has reason to look (a client reading the file).
 *
 * `onSettled` runs once per debounce window (it reads and broadcasts);
 * `onGone` runs when the file can no longer be watched.
 */
export function followFile(
  path: string,
  { onSettled, onGone }: { onSettled: () => Promise<void>; onGone: () => void },
  deps: FollowFileDeps = {},
): FollowedFile {
  const watch = deps.watch ?? ((p, l) => fsWatch(p, l));
  const inodeOf = deps.inodeOf ?? defaultInodeOf;
  const debounceMs = deps.debounceMs ?? 150;
  const log = (kind: string, detail?: string) =>
    deps.log?.({ t: Date.now(), path, kind, ...(detail ? { detail } : {}) });

  let closed = false;
  let debounce: ReturnType<typeof setTimeout> | null = null;
  let sawRename = false;
  let watchedInode: number | null = null;
  let watcher: ReturnType<NonNullable<FollowFileDeps['watch']>>;

  const fail = () => {
    if (closed) return;
    log('gone');
    onGone();
  };

  // The inode is read before attaching. If the file is replaced in between,
  // the record is the older one, so the next check finds a mismatch and
  // reattaches once more: an extra reattach, never a missed one.
  const attach = () => {
    watchedInode = inodeOf(path);
    watcher = watch(path, onEvent);
    watcher.on('error', fail);
  };

  const reattach = (): boolean => {
    watcher.close();
    try {
      attach();
      return true;
    } catch {
      fail();
      return false;
    }
  };

  const schedule = () => {
    if (debounce) clearTimeout(debounce);
    debounce = setTimeout(async () => {
      debounce = null;
      // Taken before the settle: a rename that lands while it runs belongs
      // to the next window, which its own event schedules.
      const renamed = sawRename;
      sawRename = false;
      try {
        await onSettled();
      } catch (err) {
        // Still check the file below: skipping it would leave the watcher on
        // a replaced inode, the failure this module exists to prevent.
        log('settle-failed', err instanceof Error ? err.message : String(err));
      }
      if (closed) return;
      const now = inodeOf(path);
      if (renamed || (now !== null && now !== watchedInode)) {
        if (!reattach()) return;
        log('reattach', `inode ${watchedInode}`);
        // A write that landed after the settle read the file but before the
        // reattach reached only the closed watcher. Read once more: the
        // broadcast is skipped when nothing changed.
        schedule();
      }
    }, debounceMs);
  };

  function onEvent(eventType: string) {
    if (closed) return;
    log('fs-event', eventType);
    if (eventType === 'rename') sawRename = true;
    schedule();
  }

  attach();
  log('attach', `inode ${watchedInode}`);

  return {
    ensureCurrent() {
      if (closed) return false;
      const now = inodeOf(path);
      if (now === null || now === watchedInode) return false;
      const was = watchedInode;
      if (!reattach()) return true;
      log('stale-repaired', `inode ${was} -> ${now}`);
      return true;
    },
    watchedInode: () => watchedInode,
    close() {
      if (closed) return;
      closed = true;
      if (debounce) clearTimeout(debounce);
      debounce = null;
      watcher.close();
    },
  };
}
