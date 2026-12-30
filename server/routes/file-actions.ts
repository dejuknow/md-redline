import type { Context, Hono } from 'hono';
import { constants as fsConstants } from 'fs';
import { copyFile, link, lstat, open, readFile, readdir, rename, stat, unlink } from 'fs/promises';
import type { FileHandle } from 'fs/promises';
import type { Stats } from 'fs';
import { basename, dirname, extname, join, resolve } from 'path';
import { isMarkdownExtension } from '../../src/lib/markdown-path';
import type { BaselineStore } from '../baselines';
import { dropDrafts, moveDrafts } from '../comment-drafts';
import { renameFavoriteFile, removeFavorite } from '../favorite-files';
import { PathMissingError } from '../path-missing';
import {
  NoRecycleBinError,
  TrashChangedError,
  TrashStrayError,
  TrashUnavailableError,
} from '../trash';

/**
 * New, Duplicate, Rename and Move to Trash for Markdown files, behind the
 * "Editing (beta)" setting. Every route is a POST with a JSON body, so the
 * app-wide Host, Sec-Fetch-Site, CORS and content-type guards cover it.
 *
 * Rules shared by all four: trusted folders only, Markdown only, never
 * overwrite an existing name, never delete for good, and a rename never
 * leaves its folder.
 */

export type FileActionCode =
  | 'EDITING_OFF'
  | 'EXISTS'
  | 'IN_REVIEW'
  | 'CHANGED'
  | 'BAD_NAME'
  | 'NOT_MARKDOWN'
  | 'SYMLINK'
  | 'TRASH_FAILED'
  | 'TRASH_UNAVAILABLE';

export type FileActionWarning = 'drafts' | 'baseline' | 'favorites';

/**
 * What review admission needs to know about file actions: which paths an
 * action is working on now, and when an action last started on a path. A
 * review checks a path, awaits other work, then writes its session; an
 * action that started and even finished in that gap is caught by the
 * generation, which only ever grows.
 */
export class FileActionTracker {
  private readonly busy = new Map<string, number>();
  private readonly startedAt = new Map<string, number>();
  private started = 0;

  /**
   * `key` maps a path to the key its marks are kept under: the server's
   * fileLockKey, so a spelling alias of a busy name on a volume that ignores
   * case reads as busy too.
   */
  private readonly key: (p: string) => string;

  constructor(key: (p: string) => string = (p) => p) {
    this.key = key;
  }

  /** Marks `paths` busy until the returned function is called. */
  begin(paths: readonly string[]): () => void {
    const unique = [...new Set(paths.map(this.key))];
    this.started += 1;
    for (const p of unique) {
      this.busy.set(p, (this.busy.get(p) ?? 0) + 1);
      this.startedAt.set(p, this.started);
    }
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      for (const p of unique) {
        const n = (this.busy.get(p) ?? 1) - 1;
        if (n <= 0) this.busy.delete(p);
        else this.busy.set(p, n);
      }
    };
  }

  isBusy(p: string): boolean {
    return this.busy.has(this.key(p));
  }

  /** How many actions have started so far. */
  clock(): number {
    return this.started;
  }

  /** The clock value when an action last started on `p`, 0 for never. */
  generation(p: string): number {
    return this.startedAt.get(this.key(p)) ?? 0;
  }
}

export interface FileActionDeps {
  resolveAndValidate: (p: string) => Promise<string>;
  /** Throws 'Access denied' for a real path in no trusted folder. Called right before
   *  each change on disk: the folder can be removed while an action waits (#412). */
  assertAllowed: (realPath: string) => void;
  /** expandHomePath + resolve(cwd, ...): the path as given, before realpath. */
  rawPath: (p: string) => string;
  withFileLock: <T>(resolved: string, fn: () => Promise<T>) => Promise<T>;
  /** The key withFileLock stores a path's lock under (fileLockKey). */
  lockKey: (resolved: string) => string;
  isEditingEnabled: () => Promise<boolean>;
  isInOpenReview: (resolved: string) => boolean;
  /** Shared with review admission: the paths each action works on are marked for its length. */
  tracker: FileActionTracker;
  baselines: BaselineStore;
  homeDir: string;
  trash: (resolved: string) => Promise<void>;
  /** Test seam; defaults to fs.promises.link. */
  linkImpl?: (src: string, dst: string) => Promise<void>;
  /** What this system calls its Trash. */
  trashName?: string;
}

const MAX_NAME_BYTES = 255;
const MAX_COPIES = 1000;
/** True when the name holds a C0 control character (U+0000 to U+001F), NUL included. */
function hasControlChar(name: string): boolean {
  for (let i = 0; i < name.length; i++) {
    if (name.charCodeAt(i) < 0x20) return true;
  }
  return false;
}
const MARKDOWN_SUFFIX = /\.(md|markdown)$/i;
// Separators, plus the characters Windows reserves, refused on every platform
// so a name means the same file everywhere. On NTFS `spec.md:x` would write
// an alternate data stream inside an existing spec.md.
const FORBIDDEN_NAME_CHARS = /[/\\<>:"|?*]/;
// Finder's rule: "spec copy" and "spec copy 3" both duplicate as copies of "spec".
const COPY_SUFFIX = / copy(?: \d+)?$/;
// Errors from `link` that mean the volume has no hard links: fall back to a copy.
const NO_HARD_LINKS = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'EMLINK', 'ENOSYS']);

const COPY = {
  editingOff: 'Editing is off. Turn on "Editing (beta)" in md-redline settings.',
  exists: (name: string) => `A file named ${name} already exists.`,
  inReview: (name: string) => `${name} is in a review. End the review first.`,
  badName: "That name can't be used for a file.",
  notMarkdown: 'Only Markdown files (.md, .markdown) are supported.',
  symlink: (name: string) => `${name} is a link. Rename or delete it in your file manager.`,
  notAFile: (name: string) => `${name} is not a file.`,
  trashFailed: (name: string, bin: string) =>
    `Couldn't move ${name} to the ${bin}. The file was not deleted.`,
  trashUnavailable: "Moving to the Trash isn't available on this system. The file was not deleted.",
  noRecycleBin: (name: string) =>
    `The Recycle Bin can't take ${name}: its drive has none, or it is turned off or too small. The file was not deleted.`,
  trashStray: (name: string, bin: string, now: string | null) =>
    now === null
      ? `Couldn't move ${name} to the ${bin}, and it is not in its folder any more.`
      : `Couldn't move ${name} to the ${bin}. Its text is in ${now}, in the same folder.`,
  changed: (name: string, doing: string) =>
    `${name} changed while it was being ${doing}. Try again.`,
};

/**
 * A name typed for a new or renamed file, trimmed and given `.md` unless it
 * already ends in a Markdown extension. Refuses anything that is not one plain
 * file name: empty, `.` or `..`, a separator, a character Windows reserves
 * (`< > : " | ? *`), NUL or another control character, or more than 255 UTF-8
 * bytes once the extension is on.
 */
export function normalizeNewName(input: string): { ok: true; name: string } | { ok: false } {
  const trimmed = input.trim();
  if (trimmed === '' || trimmed === '.' || trimmed === '..') return { ok: false };
  if (FORBIDDEN_NAME_CHARS.test(trimmed) || hasControlChar(trimmed)) return { ok: false };
  const name = MARKDOWN_SUFFIX.test(trimmed) ? trimmed : `${trimmed}.md`;
  if (Buffer.byteLength(name, 'utf8') > MAX_NAME_BYTES) return { ok: false };
  return { ok: true, name };
}

/**
 * The name of the nth copy of a file: `spec copy.md`, then `spec copy 2.md`.
 * A trailing ` copy` or ` copy N` on the stem is dropped first, so copying
 * `spec copy.md` gives `spec copy 2.md`, not `spec copy copy.md`. The
 * extension is kept as written.
 */
export function copyName(fileName: string, n: number): string {
  const ext = extname(fileName);
  const stem = (ext ? fileName.slice(0, -ext.length) : fileName).replace(COPY_SUFFIX, '');
  return n <= 1 ? `${stem} copy${ext}` : `${stem} copy ${n}${ext}`;
}

/**
 * Whether two real paths are one folder. The top of a Windows network share is
 * written `\\host\share` by realpath and `\\host\share\` by dirname.
 */
export function sameFolder(a: string, b: string, resolvePath = resolve): boolean {
  return resolvePath(a) === resolvePath(b);
}

/** Two spellings of one name on a volume that ignores case or Unicode normalization. */
export function isSpellingAlias(a: string, b: string): boolean {
  return a.normalize('NFC').toLowerCase() === b.normalize('NFC').toLowerCase();
}

type Fail = { error: string; code?: FileActionCode; status: 400 | 403 | 404 | 409 | 500 | 501 };

class ActionFailure extends Error {
  readonly fail: Fail;
  constructor(failure: Fail) {
    super(failure.error);
    this.fail = failure;
  }
}

function fail(status: Fail['status'], error: string, code?: FileActionCode): never {
  throw new ActionFailure({ status, error, code });
}

function errnoOf(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | undefined)?.code;
}

/** Errors the filesystem gives for a name it will not take. */
function isBadNameError(err: unknown): boolean {
  const code = errnoOf(err);
  if (code === 'EINVAL' || code === 'ENAMETOOLONG') return true;
  // Windows answers EPERM for reserved device names (CON, NUL, ...).
  return code === 'EPERM' && process.platform === 'win32';
}

function sameInode(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

async function lstatOrNull(p: string): Promise<Stats | null> {
  try {
    return await lstat(p);
  } catch (err) {
    if (errnoOf(err) === 'ENOENT' || errnoOf(err) === 'ENOTDIR') return null;
    throw err;
  }
}

/**
 * Remove `dst` only while it is still the inode this action put there. A save
 * that replaced `dst` in the meantime is someone else's file and stays.
 */
async function unlinkIfStill(dst: string, ours: Stats): Promise<void> {
  try {
    const now = await lstatOrNull(dst);
    if (now && sameInode(now, ours)) await unlink(dst);
  } catch (err) {
    console.warn(`[file-actions] could not roll back ${dst}:`, err);
  }
}

export function registerFileActionRoutes(app: Hono, deps: FileActionDeps): void {
  const linkImpl = deps.linkImpl ?? ((src: string, dst: string) => link(src, dst));
  const trashName = deps.trashName ?? 'Trash';

  async function readJson(c: Context): Promise<Record<string, unknown>> {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      fail(400, 'Invalid JSON body');
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      fail(400, 'Invalid JSON body');
    }
    return body as Record<string, unknown>;
  }

  function requireString(body: Record<string, unknown>, key: string): string {
    const value = body[key];
    if (typeof value !== 'string' || value.length === 0) fail(400, `${key} is required`);
    return value;
  }

  function requireName(body: Record<string, unknown>): string {
    const value = body.name;
    if (typeof value !== 'string') fail(400, COPY.badName, 'BAD_NAME');
    const normalized = normalizeNewName(value);
    if (!normalized.ok) fail(400, COPY.badName, 'BAD_NAME');
    return normalized.name;
  }

  async function validate(p: string): Promise<string> {
    try {
      return await deps.resolveAndValidate(p);
    } catch (err) {
      if (err instanceof PathMissingError) fail(404, 'Folder not found');
      if (err instanceof Error && err.message.startsWith('Access denied')) fail(403, err.message);
      throw err;
    }
  }

  /** The real path of an existing regular Markdown file named by the request. */
  async function resolveSource(input: string): Promise<string> {
    const resolved = await validate(input);
    if (!isMarkdownExtension(extname(resolved))) fail(400, COPY.notMarkdown, 'NOT_MARKDOWN');
    // As given, before realpath: resolveAndValidate follows a link to its
    // target, which can sit in another folder.
    const raw = deps.rawPath(input);
    const st = await lstatOrNull(raw);
    if (!st) fail(404, 'File not found');
    if (st.isSymbolicLink()) fail(400, COPY.symlink(basename(raw)), 'SYMLINK');
    if (!st.isFile()) fail(400, COPY.notAFile(basename(raw)), 'SYMLINK');
    return resolved;
  }

  /** Inside the lock: the source must still be a regular file. */
  async function recheckSource(resolved: string): Promise<Stats> {
    const st = await lstatOrNull(resolved);
    if (!st) fail(404, 'File not found');
    if (st.isSymbolicLink()) fail(400, COPY.symlink(basename(resolved)), 'SYMLINK');
    if (!st.isFile()) fail(400, COPY.notAFile(basename(resolved)), 'SYMLINK');
    return st;
  }

  /** `name` in `folder`, which must be its parent: no traversal, no moves. */
  function destIn(folder: string, name: string): string {
    const dest = join(folder, name);
    if (!sameFolder(dirname(dest), folder) || basename(dest) !== name)
      fail(400, COPY.badName, 'BAD_NAME');
    if (!isMarkdownExtension(extname(dest))) fail(400, COPY.notMarkdown, 'NOT_MARKDOWN');
    return dest;
  }

  /**
   * Hold the lock of every path in `paths` and mark them busy for review
   * admission. The locks are taken in sorted order of their lock keys, so two
   * actions that need the same two paths (a rename one way, another back)
   * never wait on each other; paths that share a key (one named twice, or a
   * case-only rename on a volume that ignores case) take one lock.
   */
  function holding<T>(paths: readonly string[], fn: () => Promise<T>): Promise<T> {
    const byKey = new Map<string, string>();
    for (const p of paths) {
      const key = deps.lockKey(p);
      if (!byKey.has(key)) byKey.set(key, p);
    }
    const sorted = [...byKey.keys()].sort().map((key) => byKey.get(key)!);
    const inner = async (): Promise<T> => {
      const end = deps.tracker.begin(paths);
      try {
        return await fn();
      } finally {
        end();
      }
    };
    return sorted.reduceRight<() => Promise<T>>(
      (next, p) => () => deps.withFileLock(p, next),
      inner,
    )();
  }

  /**
   * Inside the lock: the path as requested must still resolve, inside the
   * roots, to the file validated before the lock, through the same folder.
   * A folder swapped for a link meanwhile is refused rather than followed.
   */
  async function recheckPath(input: string, resolved: string, doing: string): Promise<void> {
    const changed = () => fail(409, COPY.changed(basename(resolved), doing), 'CHANGED');
    if ((await validate(input)) !== resolved) changed();
    const folder = await validate(dirname(deps.rawPath(input)));
    if (!sameFolder(folder, dirname(resolved))) changed();
  }

  function refuseIfInReview(resolved: string): void {
    if (deps.isInOpenReview(resolved)) {
      fail(409, COPY.inReview(basename(resolved)), 'IN_REVIEW');
    }
  }

  async function handle(c: Context, work: () => Promise<object>, label: string): Promise<Response> {
    try {
      if (!(await deps.isEditingEnabled())) fail(403, COPY.editingOff, 'EDITING_OFF');
      return c.json(await work());
    } catch (err) {
      if (err instanceof ActionFailure) {
        const { status, error, code } = err.fail;
        return c.json(code ? { error, code } : { error }, status);
      }
      // Its folder was removed from the trusted ones while this waited its turn.
      if (err instanceof Error && err.message.startsWith('Access denied')) {
        return c.json({ error: err.message }, 403);
      }
      console.error(`POST /api/files/${label} failed:`, err);
      return c.json({ error: 'The file action failed.' }, 500);
    }
  }

  app.post('/api/files/create', (c) =>
    handle(
      c,
      async () => {
        const body = await readJson(c);
        const dirInput = requireString(body, 'dir');
        const name = requireName(body);
        const dir = await validate(dirInput);
        let dirStat: Stats;
        try {
          dirStat = await stat(dir);
        } catch (err) {
          if (errnoOf(err) === 'ENOENT' || errnoOf(err) === 'ENOTDIR')
            fail(404, 'Folder not found');
          throw err;
        }
        if (!dirStat.isDirectory()) fail(400, 'Not a folder');
        const dest = destIn(dir, name);
        deps.assertAllowed(dest);
        try {
          // O_EXCL: fails on any existing name, a link included.
          const fd = await open(dest, 'wx');
          await fd.close();
        } catch (err) {
          if (errnoOf(err) === 'EEXIST') fail(409, COPY.exists(name), 'EXISTS');
          if (isBadNameError(err)) fail(400, COPY.badName, 'BAD_NAME');
          throw err;
        }
        return { path: dest };
      },
      'create',
    ),
  );

  app.post('/api/files/duplicate', (c) =>
    handle(
      c,
      async () => {
        const body = await readJson(c);
        const pathInput = requireString(body, 'path');
        const src = await resolveSource(pathInput);
        const folder = dirname(src);
        const srcName = basename(src);
        return deps.withFileLock(src, async () => {
          await recheckPath(pathInput, src, 'duplicated');
          await recheckSource(src);
          for (let n = 1; n <= MAX_COPIES; n++) {
            const candidate = copyName(srcName, n);
            if (candidate === srcName) continue;
            const dest = destIn(folder, candidate);
            deps.assertAllowed(dest);
            try {
              await copyFile(src, dest, fsConstants.COPYFILE_EXCL);
              return { path: dest };
            } catch (err) {
              if (errnoOf(err) === 'EEXIST') continue;
              if (isBadNameError(err)) fail(400, COPY.badName, 'BAD_NAME');
              throw err;
            }
          }
          return fail(409, COPY.exists(copyName(srcName, MAX_COPIES)), 'EXISTS');
        });
      },
      'duplicate',
    ),
  );

  /**
   * `dst` already exists. It is the same file under another spelling only
   * when it is the same inode, the names differ only by case or Unicode
   * normalization, and the folder lists just one of the two spellings (two
   * entries are two hard links on a case-sensitive volume). Then a plain
   * rename changes the spelling. Anything else is a taken name.
   */
  async function renameAlias(src: string, dst: string): Promise<void> {
    const folder = dirname(src);
    const srcName = basename(src);
    const dstName = basename(dst);
    const taken: () => never = () => fail(409, COPY.exists(dstName), 'EXISTS');
    if (!isSpellingAlias(srcName, dstName)) taken();
    const [s, d] = await Promise.all([lstatOrNull(src), lstatOrNull(dst)]);
    if (!s || !d || !sameInode(s, d)) taken();
    const before = await readdir(folder);
    if (before.filter((e) => e === srcName || e === dstName).length !== 1) taken();
    deps.assertAllowed(src);
    await rename(src, dst);
    const after = await readdir(folder);
    if (!after.includes(dstName) || after.includes(srcName)) {
      throw new Error(`renaming ${srcName} to ${dstName} did not change the listing`);
    }
  }

  /**
   * Move `src` to `dst` without ever replacing an existing `dst`. A hard link
   * claims the new name atomically; the source goes only once it is known to
   * still be the file that was linked.
   */
  async function moveNoReplace(src: string, dst: string, srcStat: Stats): Promise<void> {
    const srcName = basename(src);
    deps.assertAllowed(src);
    try {
      await linkImpl(src, dst);
    } catch (err) {
      const code = errnoOf(err);
      if (code === 'EEXIST') return renameAlias(src, dst);
      if (code && NO_HARD_LINKS.has(code)) return copyThenUnlink(src, dst, srcStat);
      if (isBadNameError(err)) fail(400, COPY.badName, 'BAD_NAME');
      throw err;
    }
    // `srcStat` is the file as the lock found it, so the rollback never
    // removes a `dst` that someone else's save put there after the link.
    const [s, d] = await Promise.all([lstatOrNull(src), lstatOrNull(dst)]);
    if (!s || !d || !sameInode(s, d)) {
      await unlinkIfStill(dst, srcStat);
      fail(409, COPY.changed(srcName, 'renamed'), 'CHANGED');
    }
    try {
      deps.assertAllowed(src);
      await unlink(src);
    } catch (err) {
      await unlinkIfStill(dst, srcStat);
      throw err;
    }
  }

  /**
   * For a volume without hard links: an exclusive copy, checked, then the
   * unlink. The copy is written through the handle that created `dst`, so the
   * action knows exactly which inode is its own, and a rollback never removes
   * a `dst` that someone else's save put there. The copy keeps the source's
   * permission bits and times (best effort); extended attributes and
   * ownership are not carried.
   */
  async function copyThenUnlink(src: string, dst: string, srcStat: Stats): Promise<void> {
    const srcName = basename(src);
    const bytes = await readFile(src);
    const mode = srcStat.mode & 0o7777;
    deps.assertAllowed(src);
    let fh: FileHandle;
    try {
      // O_EXCL: fails on any existing name, a link included.
      fh = await open(dst, 'wx', mode);
    } catch (err) {
      if (errnoOf(err) === 'EEXIST') return renameAlias(src, dst);
      if (isBadNameError(err)) fail(400, COPY.badName, 'BAD_NAME');
      throw err;
    }
    let ours: Stats;
    try {
      ours = await fh.stat();
    } catch (err) {
      // Without the identity there is no safe rollback: leave the empty file.
      await fh.close().catch(() => undefined);
      throw err;
    }
    try {
      await fh.writeFile(bytes);
    } catch (err) {
      await fh.close().catch(() => undefined);
      await unlinkIfStill(dst, ours);
      throw err;
    }
    // The umask may have stripped bits from the mode `open` was given, and
    // the write set the times to now. Neither is worth failing the rename.
    try {
      await fh.chmod(mode);
    } catch (err) {
      console.warn(`[file-actions] could not keep the mode of ${src} on ${dst}:`, err);
    }
    try {
      await fh.utimes(srcStat.atime, srcStat.mtime);
    } catch (err) {
      console.warn(`[file-actions] could not keep the times of ${src} on ${dst}:`, err);
    }
    try {
      await fh.close();
    } catch (err) {
      await unlinkIfStill(dst, ours);
      throw err;
    }
    // The source must still hold the bytes written, and `dst` must still be
    // the file written; otherwise back out and keep the source.
    let same = false;
    try {
      same = (await readFile(src)).equals(bytes);
    } catch {
      same = false;
    }
    const now = same ? await lstatOrNull(dst) : null;
    if (!now || !sameInode(now, ours)) {
      await unlinkIfStill(dst, ours);
      fail(409, COPY.changed(srcName, 'renamed'), 'CHANGED');
    }
    try {
      deps.assertAllowed(src);
      await unlink(src);
    } catch (err) {
      await unlinkIfStill(dst, ours);
      throw err;
    }
  }

  app.post('/api/files/rename', (c) =>
    handle(
      c,
      async () => {
        const body = await readJson(c);
        const pathInput = requireString(body, 'path');
        const name = requireName(body);
        const src = await resolveSource(pathInput);
        const dst = destIn(dirname(src), name);
        if (dst === src) return { path: src };
        // Both names: a save to the new name waits until the rename has
        // committed or rolled back, so a rollback never meets it.
        return holding([src, dst], async () => {
          await recheckPath(pathInput, src, 'renamed');
          const srcStat = await recheckSource(src);
          refuseIfInReview(src);
          await moveNoReplace(src, dst, srcStat);
          // The file has moved: from here on the answer is success, and the
          // stores that follow it are best effort.
          const warnings: FileActionWarning[] = [];
          try {
            await moveDrafts(deps.homeDir, src, dst);
          } catch (err) {
            console.warn(`[file-actions] drafts did not follow ${src} -> ${dst}:`, err);
            warnings.push('drafts');
          }
          try {
            deps.baselines.move(src, dst);
          } catch (err) {
            console.warn(`[file-actions] baseline did not follow ${src} -> ${dst}:`, err);
            warnings.push('baseline');
          }
          try {
            await renameFavoriteFile(deps.homeDir, src, dst);
          } catch (err) {
            console.warn(`[file-actions] favorite did not follow ${src} -> ${dst}:`, err);
            warnings.push('favorites');
          }
          return warnings.length > 0 ? { path: dst, warnings } : { path: dst };
        });
      },
      'rename',
    ),
  );

  app.post('/api/files/trash', (c) =>
    handle(
      c,
      async () => {
        const body = await readJson(c);
        const pathInput = requireString(body, 'path');
        const src = await resolveSource(pathInput);
        const name = basename(src);
        return holding([src], async () => {
          const moving = `moved to the ${trashName}`;
          await recheckPath(pathInput, src, moving);
          await recheckSource(src);
          refuseIfInReview(src);
          deps.assertAllowed(src);
          try {
            await deps.trash(src);
          } catch (err) {
            if (err instanceof TrashUnavailableError) {
              fail(501, COPY.trashUnavailable, 'TRASH_UNAVAILABLE');
            }
            if (err instanceof NoRecycleBinError) {
              fail(501, COPY.noRecycleBin(name), 'TRASH_UNAVAILABLE');
            }
            if (err instanceof TrashChangedError) {
              fail(409, COPY.changed(name, moving), 'CHANGED');
            }
            console.warn(`[file-actions] trash failed for ${src}:`, err);
            if (err instanceof TrashStrayError) {
              const now = err.at && basename(err.at);
              fail(500, COPY.trashStray(name, trashName, now), 'TRASH_FAILED');
            }
            fail(500, COPY.trashFailed(name, trashName), 'TRASH_FAILED');
          }
          // A reported success with the file still there is a failure.
          if (await lstatOrNull(src)) {
            fail(500, COPY.trashFailed(name, trashName), 'TRASH_FAILED');
          }
          const warnings: FileActionWarning[] = [];
          try {
            await dropDrafts(deps.homeDir, src);
          } catch (err) {
            console.warn(`[file-actions] drafts of ${src} were not dropped:`, err);
            warnings.push('drafts');
          }
          try {
            deps.baselines.delete(src);
          } catch (err) {
            console.warn(`[file-actions] baseline of ${src} was not dropped:`, err);
            warnings.push('baseline');
          }
          try {
            await removeFavorite(deps.homeDir, src);
          } catch (err) {
            console.warn(`[file-actions] favorite of ${src} was not dropped:`, err);
            warnings.push('favorites');
          }
          return warnings.length > 0 ? { ok: true, warnings } : { ok: true };
        });
      },
      'trash',
    ),
  );
}
