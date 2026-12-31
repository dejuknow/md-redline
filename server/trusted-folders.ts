import { createHash } from 'crypto';
import { realpathSync } from 'fs';
import { realpath } from 'fs/promises';
import { dirname } from 'path';
import { readPreferencesResult, readPreferencesSyncResult, writePreferences } from './preferences';

/**
 * The folders md-redline may open files in (#412): the ones it was started with,
 * which last until it stops, and the ones the reader allowed, kept in the
 * preferences and removable in Settings.
 *
 * A saved folder is compared as the text it was saved as, which is its real path.
 * Nothing looks it up on disk to allow it, so a drive that is not there is not
 * forgotten and does not hold up a start (#419), and a folder replaced by a link
 * does not hand over what the link leads to: a request is resolved first, and so
 * lands outside every saved folder.
 */

/** The most folders saved. Start folders are not saved and take no slot. */
export const MAX_TRUSTED_FOLDERS = 50;

const LIST_WAIT_MS = 300;
const FOLLOW_MS = 2_000;
// A lookup on a share that stopped answering can not be called off, and holds one
// of the four threads all file access shares.
const MAX_LOOKUPS = 2;

export type TrustedFolderState =
  | 'ok'
  /** Gone, or on a drive that is not there or does not answer. */
  | 'unreachable'
  /** Another folder answers to this path now, so nothing opens through it. */
  | 'moved'
  /** Not a full path (a hand-edited preferences file): it opens nothing. */
  | 'invalid'
  /** Not looked at in time. */
  | 'unknown';

export interface TrustedFolder {
  path: string;
  state: TrustedFolderState;
  /** The reader's home folder. */
  home?: true;
  /** Allowed, but it could not be saved: forgotten when md-redline stops. */
  unsaved?: true;
  /** What would still let md-redline open it once it is removed: another folder in
   * the list, or one md-redline was started with. */
  stillOpen?: { by: 'folder' | 'start'; path: string };
  /** Folders inside this one that md-redline could still open once it is removed. */
  keeps?: string[];
}

/** 'unsaved': allowed until md-redline stops. 'full': not allowed, no room to save it. */
export type GrantOutcome = 'saved' | 'unsaved' | 'full';

// A backslash separates folders only on Windows. On macOS and Linux it is an
// ordinary character in a name, so `/work/docs\archive` is a sibling of
// `/work/docs`, not inside it.
function normalizePathForComparison(
  path: string,
  caseInsensitive: boolean,
  windowsSeparators: boolean,
): string {
  const normalized = path.replace(windowsSeparators ? /[\\/]+/g : /\/+/g, '/').replace(/\/+$/, '');
  const comparable = normalized || '/';
  return caseInsensitive ? comparable.toLowerCase() : comparable;
}

export function isPathInsideRoot(
  path: string,
  root: string,
  caseInsensitive = false,
  windowsSeparators = process.platform === 'win32',
): boolean {
  const normalizedPath = normalizePathForComparison(path, caseInsensitive, windowsSeparators);
  const normalizedRoot = normalizePathForComparison(root, caseInsensitive, windowsSeparators);
  if (normalizedRoot === '/') return true;
  return normalizedPath === normalizedRoot || normalizedPath.startsWith(`${normalizedRoot}/`);
}

/**
 * Whether a saved entry names a folder at all. An empty one would read as `/`, the
 * whole disk, `C:` or `\docs` as wherever the current drive is, and `\\server` as
 * every share on it.
 */
export function isFullPath(path: string, windows = process.platform === 'win32'): boolean {
  return windows ? /^([a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/]+[^\\/])/i.test(path) : path.startsWith('/');
}

export interface TrustedFoldersOptions {
  homeDir: string;
  /** Real paths of the start folder and the file or folder named at the start. */
  startFolders: readonly string[];
  /** Trust the home folder when no list was ever saved. */
  trustHome: boolean;
  caseInsensitive: boolean;
  /** Called when the folders md-redline may open changed. */
  onChange?: () => void;
  /** Test seam. */
  realpathImpl?: (path: string) => Promise<string>;
}

export function createTrustedFolders({
  homeDir,
  startFolders,
  trustHome,
  caseInsensitive,
  onChange,
  realpathImpl = realpath,
}: TrustedFoldersOptions) {
  const inside = (path: string, root: string) => isPathInsideRoot(path, root, caseInsensitive);
  const same = (a: string, b: string) => inside(a, b) && inside(b, a);

  const start: string[] = [];
  for (const folder of startFolders) {
    if (!start.some((root) => inside(folder, root))) start.push(folder);
  }
  /** The list in the preferences, as last read or written here. */
  let saved: string[] = [];
  /** Allowed by the reader, but the save failed. */
  let unsaved: string[] = [];
  let roots: string[] = [];
  let key = '';

  function settle(next: { saved?: string[]; unsaved?: string[] }): void {
    saved = next.saved ?? saved;
    unsaved = (next.unsaved ?? unsaved).filter(
      (path) => !saved.some((root) => isFullPath(root) && inside(path, root)),
    );
    roots = [...new Set([...start, ...saved.filter((path) => isFullPath(path)), ...unsaved])];
    const before = key;
    key = createHash('sha256')
      .update(JSON.stringify([...roots].sort()))
      .digest('hex')
      .slice(0, 16);
    if (before && before !== key) onChange?.();
  }

  // Reading, adding and removing run one at a time, so a list read before a
  // removal is never taken for the one after it.
  let queue: Promise<unknown> = Promise.resolve();
  function inTurn<T>(work: () => Promise<T>): Promise<T> {
    const turn = queue.then(work);
    queue = turn.catch(() => {});
    return turn;
  }

  restore();

  function restore(): void {
    const { prefs, unreadable } = readPreferencesSyncResult(homeDir);
    if (prefs.trustedRoots) return settle({ saved: prefs.trustedRoots });

    // Never saved (the field, not just the file): the home folder, so the app works
    // like any editor, and the folders of the files opened before the list existed.
    // Once it is written, even as [], this does not happen again.
    const first: string[] = [];
    const add = (path: string) => {
      if (!first.includes(path)) first.push(path);
    };
    if (trustHome) {
      try {
        add(realpathSync.native(homeDir));
      } catch {
        add(homeDir);
      }
    }
    for (const recent of prefs.recentFiles ?? []) {
      try {
        add(realpathSync.native(dirname(recent.path)));
      } catch {
        // Its folder is gone.
      }
    }
    settle({ saved: first });
    if (first.length === 0) return;
    // An unreadable file looks exactly like one where the list was never written:
    // saving this over it would replace every folder the reader had allowed. It
    // holds for this session only.
    if (unreadable) {
      console.error('Not persisting derived trustedRoots: preferences were unreadable at startup.');
      return;
    }
    void inTurn(async () => {
      // Another server may have written the first list since (`mdr --restrict`
      // writes an empty one).
      const { trustedRoots } = await writePreferences(homeDir, (now) =>
        now.trustedRoots === undefined ? { trustedRoots: first } : {},
      );
      settle({ saved: trustedRoots ?? first });
    }).catch((err) => {
      console.error('Failed to persist trustedRoots:', err);
    });
  }

  /** Whether `path`, a real path, is in a folder md-redline may open. */
  function isAllowed(path: string): boolean {
    return roots.some((root) => inside(path, root));
  }

  /**
   * Allows `folder` (a real path) and saves it, unless a saved folder covers it.
   * With no room left to save it, it is not allowed: a restart would take that
   * away. When the save itself fails it is allowed until md-redline stops, and the
   * answer says so (#420).
   */
  function grant(folder: string): Promise<GrantOutcome> {
    const covers = (root: string) => isFullPath(root) && inside(folder, root);
    return inTurn(async () => {
      let list = saved;
      /** The list in the preferences now. */
      let read: string[] | undefined;
      let outcome: 'added' | 'covered' | 'full' | undefined;
      try {
        // Decided under the write lock, on the list as it is then: two servers can
        // not both take the last place.
        await writePreferences(homeDir, (now) => {
          list = read = now.trustedRoots ?? saved;
          outcome = list.some(covers)
            ? 'covered'
            : list.length >= MAX_TRUSTED_FOLDERS
              ? 'full'
              : 'added';
          if (outcome === 'added') list = [...list, folder];
          return { trustedRoots: list };
        });
      } catch (err) {
        // With nothing new to save, the answer stands.
        if (outcome !== 'covered' && outcome !== 'full') {
          console.error('Failed to persist new trustedRoot:', err);
          // The list could not be read either: go by the last one known.
          if (read === undefined && saved.some(covers)) return 'saved';
          // A start folder may cover it, but not once md-redline stops.
          settle({
            saved: read,
            unsaved: unsaved.some(covers) ? unsaved : [...unsaved, folder],
          });
          return 'unsaved';
        }
      }
      settle({ saved: list });
      if (outcome !== 'full' || start.some(covers)) return 'saved';
      return unsaved.some(covers) ? 'unsaved' : 'full';
    });
  }

  /**
   * Stops allowing the folder saved as exactly `path`, from now on. Rejects when
   * the preferences could not be read or written, with nothing changed.
   */
  function remove(path: string): Promise<void> {
    return inTurn(async () => {
      const without = (list: string[]) => list.filter((folder) => folder !== path);
      const { prefs, unreadable } = await readPreferencesResult(homeDir);
      // One that could not be saved is only here, and what kept it from being saved
      // may still be so.
      const onlyHere = unsaved.includes(path) && !saved.includes(path);
      if (unreadable && !onlyHere) throw new Error('The preferences could not be read');
      let list = prefs.trustedRoots;
      if (!unreadable && (list ?? saved).includes(path)) {
        ({ trustedRoots: list } = await writePreferences(homeDir, (now) => ({
          trustedRoots: without(now.trustedRoots ?? saved),
        })));
      }
      settle({ saved: list, unsaved: without(unsaved) });
    });
  }

  let home: Promise<string> | undefined;
  const lookups = new Map<string, Promise<TrustedFolderState>>();

  function lookUp(path: string): Promise<TrustedFolderState> {
    const lookup = realpathImpl(path)
      .then<TrustedFolderState>((real) => (same(real, path) ? 'ok' : 'moved'))
      .catch((): TrustedFolderState => 'unreachable')
      .finally(() => lookups.delete(path));
    lookups.set(path, lookup);
    return lookup;
  }

  async function statesOf(paths: string[]): Promise<Map<string, TrustedFolderState>> {
    const states = new Map<string, TrustedFolderState>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let over = false;
    const enough = new Promise<'over'>((done) => {
      timer = setTimeout(() => {
        over = true;
        done('over');
      }, LIST_WAIT_MS);
    });
    await Promise.all(
      paths.map(async (path) => {
        while (!lookups.has(path) && lookups.size >= MAX_LOOKUPS && !over) {
          await Promise.race([...lookups.values(), enough]);
        }
        if (over) return;
        const state = await Promise.race([lookups.get(path) ?? lookUp(path), enough]);
        // No answer in this time is how a drive that is gone looks.
        states.set(path, state === 'over' ? 'unreachable' : state);
      }),
    );
    clearTimeout(timer);
    return states;
  }

  /**
   * Goes by the list in the preferences as it is now: another md-redline on this
   * machine may have added or removed a folder.
   */
  const reread = () =>
    inTurn(async () => {
      const { prefs, unreadable } = await readPreferencesResult(homeDir);
      if (!unreadable && prefs.trustedRoots) settle({ saved: prefs.trustedRoots });
    });

  /**
   * Does so every so often. The list itself, not whether the file changed: a change
   * between the read at the start and the first look would go unseen for good.
   */
  function follow(everyMs = FOLLOW_MS): () => void {
    let reading = false;
    const timer = setInterval(() => {
      if (reading) return;
      reading = true;
      void reread()
        .catch(() => {})
        .finally(() => (reading = false));
    }, everyMs);
    timer.unref();
    return () => clearInterval(timer);
  }

  /** The folders the reader allowed. */
  async function list(): Promise<TrustedFolder[]> {
    await reread();
    const listed = [...new Set([...saved, ...unsaved])];
    const notSaved = new Set(unsaved);
    home ??= realpathImpl(homeDir).catch(() => homeDir);
    const [states, realHome] = await Promise.all([
      statesOf(listed.filter((path) => isFullPath(path))),
      home,
    ]);
    return listed.map((path): TrustedFolder => {
      if (!isFullPath(path)) return { path, state: 'invalid' };
      const covers = (root: string) => root !== path && isFullPath(root) && inside(path, root);
      const other = listed.find(covers);
      const started = other === undefined ? start.find((root) => inside(path, root)) : undefined;
      const by = other ?? started;
      const within = [...listed.filter((root) => isFullPath(root)), ...start].filter(
        (root) => root !== path && inside(root, path),
      );
      return {
        path,
        state: states.get(path) ?? 'unknown',
        ...(same(path, realHome) || same(path, homeDir) ? { home: true as const } : {}),
        ...(notSaved.has(path) ? { unsaved: true as const } : {}),
        ...(by === undefined
          ? within.length > 0 && { keeps: [...new Set(within)] }
          : { stillOpen: { by: other === undefined ? 'start' : 'folder', path: by } as const }),
      };
    });
  }

  return {
    isAllowed,
    /** Another string whenever the folders md-redline may open are others. */
    accessKey: () => key,
    grant,
    remove,
    list,
    follow,
  };
}
