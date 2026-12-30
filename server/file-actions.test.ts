import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'fs/promises';
import { existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'fs';
import { basename, join, posix, win32 } from 'path';
import { tmpdir } from 'os';
import { Hono } from 'hono';
import { createAppFull, type CreateAppOptions } from './index';
import {
  FileActionTracker,
  copyName,
  isSpellingAlias,
  sameFolder,
  normalizeNewName,
} from './routes/file-actions';
import { registerReviewSessionRoutes } from './routes/review-sessions';
import { ReviewSessionStore } from './review-sessions';
import { listDrafts, upsertDraft } from './comment-drafts';
import type { StoredDraft } from './draft-texts';
import { listFavoriteFiles, addFavorite } from './favorite-files';
import {
  NoRecycleBinError,
  TrashChangedError,
  TrashError,
  TrashStrayError,
  TrashUnavailableError,
} from './trash';

// Volume probes for the spelling-alias cases: the default macOS volume
// ignores case, a Linux one does not.
const probeDir = mkdtempSync(join(tmpdir(), 'mdr-case-probe-'));
writeFileSync(join(probeDir, 'probe.md'), '');
const caseInsensitive = existsSync(join(probeDir, 'PROBE.md'));
rmSync(probeDir, { recursive: true, force: true });

type Seams = NonNullable<CreateAppOptions['fileActionSeams']>;

let root: string;
let home: string;
let outside: string;
let trashBin: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'mdr-file-actions-')));
  home = await realpath(await mkdtemp(join(tmpdir(), 'mdr-file-actions-home-')));
  outside = await realpath(await mkdtemp(join(tmpdir(), 'mdr-file-actions-out-')));
  trashBin = await realpath(await mkdtemp(join(tmpdir(), 'mdr-file-actions-bin-')));
  await setEditing(true);
});

afterEach(async () => {
  for (const dir of [root, home, outside, trashBin]) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function setEditing(on: boolean): Promise<void> {
  await writeFile(
    join(home, '.md-redline.json'),
    JSON.stringify({ settings: { enableEditMode: on } }),
  );
}

/** A trash that moves the file aside, so no test touches the real Trash. */
const fakeTrash: Seams['trash'] = async (p) => {
  await rename(p, join(trashBin, basename(p)));
};

function makeApp(seams: Seams = {}, platformName: NodeJS.Platform = 'linux') {
  return createAppFull({
    cwd: root,
    homeDir: home,
    platformName,
    fileActionSeams: { trash: fakeTrash, ...seams },
  });
}

type App = ReturnType<typeof makeApp>['app'];

async function post(app: App, route: string, body: unknown, headers: Record<string, string> = {}) {
  const response = await app.request(`http://localhost${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

function errnoError(code: string): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(`${code}: simulated`);
  err.code = code;
  return err;
}

/** Replace `target` atomically with new bytes, the way an editor saves. */
async function replaceFile(target: string, content: string): Promise<void> {
  const tmp = join(outside, `save-${Math.random().toString(36).slice(2)}`);
  await writeFile(tmp, content);
  await rename(tmp, target);
}

function draft(file: string, id = 'draft:a'): StoredDraft {
  return {
    id,
    commentId: `c-${id}`,
    file,
    author: 'Dennis',
    text: 'hello',
    prefillPristine: false,
    failed: false,
    selection: { text: 'word', contextBefore: 'b', contextAfter: 'a', offset: 3 },
    underDiff: false,
    docHash: 'h1',
    rev: 1,
    createdAt: 1,
    updatedAt: 1,
  };
}

describe('normalizeNewName', () => {
  it.each([
    ['notes', 'notes.md'],
    ['NOTES.MD', 'NOTES.MD'],
    ['v1.2', 'v1.2.md'],
    ['a.markdown', 'a.markdown'],
    ['  x  ', 'x.md'],
  ])('%j becomes %j', (input, name) => {
    expect(normalizeNewName(input)).toEqual({ ok: true, name });
  });

  it.each(['', '   ', '.', '..', 'a/b', 'a\\b', 'a\u0000b', 'a\u001fb', 'a'.repeat(300)])(
    'refuses %j',
    (input) => {
      expect(normalizeNewName(input)).toEqual({ ok: false });
    },
  );

  // Windows reserved characters, refused everywhere: on NTFS `spec.md:x`
  // would write an alternate data stream inside an existing spec.md.
  it.each(['spec.md:x', 'a<b', 'a>b', 'a"b', 'a|b', 'a?b', 'a*b', ':', 'notes:'])(
    'refuses the Windows reserved character in %j',
    (input) => {
      expect(normalizeNewName(input)).toEqual({ ok: false });
    },
  );
});

describe('copyName', () => {
  it('follows Finder', () => {
    expect(copyName('spec.md', 1)).toBe('spec copy.md');
    expect(copyName('spec.md', 2)).toBe('spec copy 2.md');
    expect(copyName('spec copy.md', 1)).toBe('spec copy.md');
    expect(copyName('spec copy.md', 2)).toBe('spec copy 2.md');
    expect(copyName('spec copy 7.md', 3)).toBe('spec copy 3.md');
    expect(copyName('spec.MARKDOWN', 1)).toBe('spec copy.MARKDOWN');
  });
});

describe('sameFolder', () => {
  it('takes the two spellings of the top of a network share for one folder', () => {
    const share = '\\\\nas\\specs';
    expect(win32.dirname(`${share}\\a.md`)).toBe(`${share}\\`);
    expect(sameFolder(share, `${share}\\`, win32.resolve)).toBe(true);
    expect(sameFolder(`${share}\\q3`, `${share}\\q4`, win32.resolve)).toBe(false);
    expect(sameFolder('/docs', '/docs/sub', posix.resolve)).toBe(false);
  });
});

describe('isSpellingAlias', () => {
  it('matches case and normalization variants only', () => {
    expect(isSpellingAlias('spec.md', 'Spec.MD')).toBe(true);
    expect(isSpellingAlias('café.md', 'café.md')).toBe(true);
    expect(isSpellingAlias('x.md', 'y.md')).toBe(false);
  });
});

describe('setting gate', () => {
  it('refuses every action while editing is off, and writes nothing', async () => {
    await setEditing(false);
    const src = join(root, 'a.md');
    await writeFile(src, 'A');
    const { app } = makeApp();
    const before = (await readdir(root)).sort();
    for (const [route, body] of [
      ['/api/files/create', { dir: root, name: 'new' }],
      ['/api/files/duplicate', { path: src }],
      ['/api/files/rename', { path: src, name: 'b' }],
      ['/api/files/trash', { path: src }],
    ] as const) {
      const res = await post(app, route, body);
      expect(res.status, route).toBe(403);
      expect(res.body, route).toEqual({
        error: 'Editing is off. Turn on "Editing (beta)" in md-redline settings.',
        code: 'EDITING_OFF',
      });
    }
    expect((await readdir(root)).sort()).toEqual(before);
    expect(await readFile(src, 'utf8')).toBe('A');
  });
});

describe('POST /api/files/create', () => {
  it('creates an empty file, and never overwrites one', async () => {
    const { app } = makeApp();
    const res = await post(app, '/api/files/create', { dir: root, name: 'notes' });
    expect(res).toEqual({ status: 200, body: { path: join(root, 'notes.md') } });
    expect(await readFile(join(root, 'notes.md'), 'utf8')).toBe('');

    await writeFile(join(root, 'notes.md'), 'keep me');
    const again = await post(app, '/api/files/create', { dir: root, name: 'notes' });
    expect(again.status).toBe(409);
    expect(again.body).toEqual({
      error: 'A file named notes.md already exists.',
      code: 'EXISTS',
    });
    expect(await readFile(join(root, 'notes.md'), 'utf8')).toBe('keep me');
  });

  it('refuses a name that is not one plain file name', async () => {
    const { app } = makeApp();
    const res = await post(app, '/api/files/create', { dir: root, name: '../x' });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "That name can't be used for a file.", code: 'BAD_NAME' });
    expect(existsSync(join(root, '..', 'x.md'))).toBe(false);
  });

  it('refuses a folder outside the trusted roots', async () => {
    const { app } = makeApp();
    const res = await post(app, '/api/files/create', { dir: outside, name: 'x' });
    expect(res.status).toBe(403);
    expect(await readdir(outside)).toEqual([]);
  });

  it('refuses a dir that is a file', async () => {
    await writeFile(join(root, 'plain.md'), '');
    const { app } = makeApp();
    const res = await post(app, '/api/files/create', { dir: join(root, 'plain.md'), name: 'x' });
    expect(res.status).toBe(400);
  });

  it('adds .md to any other extension', async () => {
    const { app } = makeApp();
    const res = await post(app, '/api/files/create', { dir: root, name: 'a.txt' });
    expect(res).toEqual({ status: 200, body: { path: join(root, 'a.txt.md') } });
  });
});

describe('POST /api/files/duplicate', () => {
  it('numbers copies the way Finder does, byte for byte', async () => {
    const src = join(root, 'spec.md');
    await writeFile(src, '# Spec\n\n<!-- @comment{"id":"c1"} -->\n');
    const { app } = makeApp();
    const first = await post(app, '/api/files/duplicate', { path: src });
    expect(first).toEqual({ status: 200, body: { path: join(root, 'spec copy.md') } });
    const second = await post(app, '/api/files/duplicate', { path: src });
    expect(second).toEqual({ status: 200, body: { path: join(root, 'spec copy 2.md') } });
    const bytes = await readFile(src);
    expect((await readFile(join(root, 'spec copy.md'))).equals(bytes)).toBe(true);
    expect((await readFile(join(root, 'spec copy 2.md'))).equals(bytes)).toBe(true);
  });

  it('duplicates a copy as the next number, never over an existing copy', async () => {
    await writeFile(join(root, 'spec copy.md'), 'the copy');
    const { app } = makeApp();
    const res = await post(app, '/api/files/duplicate', { path: join(root, 'spec copy.md') });
    expect(res).toEqual({ status: 200, body: { path: join(root, 'spec copy 2.md') } });
    expect(await readFile(join(root, 'spec copy.md'), 'utf8')).toBe('the copy');
  });

  it('never overwrites an existing copy of another file', async () => {
    await writeFile(join(root, 'spec.md'), 'source');
    await writeFile(join(root, 'spec copy.md'), 'older copy');
    const { app } = makeApp();
    const res = await post(app, '/api/files/duplicate', { path: join(root, 'spec.md') });
    expect(res.body).toEqual({ path: join(root, 'spec copy 2.md') });
    expect(await readFile(join(root, 'spec copy.md'), 'utf8')).toBe('older copy');
  });

  it('refuses a link and a folder', async () => {
    await writeFile(join(root, 'spec.md'), 'source');
    await symlink(join(root, 'spec.md'), join(root, 'link.md'));
    await mkdir(join(root, 'x.md'));
    const { app } = makeApp();
    const linked = await post(app, '/api/files/duplicate', { path: join(root, 'link.md') });
    expect(linked.status).toBe(400);
    expect(linked.body).toEqual({
      error: 'link.md is a link. Rename or delete it in your file manager.',
      code: 'SYMLINK',
    });
    const folder = await post(app, '/api/files/duplicate', { path: join(root, 'x.md') });
    expect(folder.status).toBe(400);
    expect((await readdir(root)).sort()).toEqual(['link.md', 'spec.md', 'x.md']);
  });
});

describe('POST /api/files/rename', () => {
  it('renames in place and keeps the bytes', async () => {
    const src = join(root, 'a.md');
    await writeFile(src, '# A\n');
    const { app } = makeApp();
    const res = await post(app, '/api/files/rename', { path: src, name: 'b' });
    expect(res).toEqual({ status: 200, body: { path: join(root, 'b.md') } });
    expect(existsSync(src)).toBe(false);
    expect(await readFile(join(root, 'b.md'), 'utf8')).toBe('# A\n');
  });

  it('refuses a taken name and leaves both files alone', async () => {
    await writeFile(join(root, 'a.md'), 'A');
    await writeFile(join(root, 'c.md'), 'C');
    const { app } = makeApp();
    const res = await post(app, '/api/files/rename', { path: join(root, 'a.md'), name: 'c' });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: 'A file named c.md already exists.', code: 'EXISTS' });
    expect(await readFile(join(root, 'a.md'), 'utf8')).toBe('A');
    expect(await readFile(join(root, 'c.md'), 'utf8')).toBe('C');
  });

  it('refuses a move out of the folder, a non-Markdown source, a link and a folder', async () => {
    await writeFile(join(root, 'a.md'), 'A');
    await writeFile(join(root, 'notes.txt'), 'T');
    await symlink(join(root, 'a.md'), join(root, 'link.md'));
    await mkdir(join(root, 'x.md'));
    await mkdir(join(root, 'sub'));
    const { app } = makeApp();

    const moved = await post(app, '/api/files/rename', { path: join(root, 'a.md'), name: 'sub/x' });
    expect(moved.status).toBe(400);
    expect(moved.body.code).toBe('BAD_NAME');

    const txt = await post(app, '/api/files/rename', { path: join(root, 'notes.txt'), name: 'n' });
    expect(txt.status).toBe(400);
    expect(txt.body).toEqual({
      error: 'Only Markdown files (.md, .markdown) are supported.',
      code: 'NOT_MARKDOWN',
    });

    const linked = await post(app, '/api/files/rename', { path: join(root, 'link.md'), name: 'l' });
    expect(linked.status).toBe(400);
    expect(linked.body.code).toBe('SYMLINK');

    const folder = await post(app, '/api/files/rename', { path: join(root, 'x.md'), name: 'y' });
    expect(folder.status).toBe(400);

    expect((await readdir(root)).sort()).toEqual(['a.md', 'link.md', 'notes.txt', 'sub', 'x.md']);
    expect(await readdir(join(root, 'sub'))).toEqual([]);
  });

  it('refuses a file in an open review', async () => {
    const src = join(root, 'a.md');
    await writeFile(src, 'A');
    const { app, reviewSessions } = makeApp();
    reviewSessions.createSession({ filePaths: [src], enableResolve: true });
    const res = await post(app, '/api/files/rename', { path: src, name: 'b' });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      error: 'a.md is in a review. End the review first.',
      code: 'IN_REVIEW',
    });
    expect(await readFile(src, 'utf8')).toBe('A');
    expect(existsSync(join(root, 'b.md'))).toBe(false);
  });

  it('moves the drafts and the baseline with the file', async () => {
    const src = join(root, 'a.md');
    const dst = join(root, 'b.md');
    await writeFile(src, 'A');
    await upsertDraft(home, draft(src));
    const { app, baselines } = makeApp();
    baselines.set({ path: src, content: 'before' });
    const res = await post(app, '/api/files/rename', { path: src, name: 'b' });
    expect(res).toEqual({ status: 200, body: { path: dst } });
    expect(await listDrafts(home, [src])).toEqual([]);
    expect((await listDrafts(home, [dst]))?.map((d) => d.id)).toEqual(['draft:a']);
    expect(baselines.has(src)).toBe(false);
    expect(baselines.get(dst)?.content).toBe('before');
  });

  it('moves the favorite to the new path in the same position', async () => {
    const src = join(root, 'a.md');
    const dst = join(root, 'b.md');
    const other = join(root, 'other.md');
    await writeFile(src, 'A');
    await addFavorite(home, src);
    await addFavorite(home, other);
    const { app } = makeApp();
    const res = await post(app, '/api/files/rename', { path: src, name: 'b' });
    expect(res).toEqual({ status: 200, body: { path: dst } });
    expect(await listFavoriteFiles(home)).toEqual([other, dst]);
  });

  it('leaves the favorites alone when a non-favorite file is renamed', async () => {
    const src = join(root, 'a.md');
    const other = join(root, 'other.md');
    await writeFile(src, 'A');
    await addFavorite(home, other);
    const { app } = makeApp();
    await post(app, '/api/files/rename', { path: src, name: 'b' });
    expect(await listFavoriteFiles(home)).toEqual([other]);
  });

  it.skipIf(!caseInsensitive)(
    'changes only the letter case on a case-insensitive volume',
    async () => {
      const src = join(root, 'a.md');
      await writeFile(src, 'A');
      const { app } = makeApp();
      const res = await post(app, '/api/files/rename', { path: src, name: 'A.md' });
      expect(res).toEqual({ status: 200, body: { path: join(root, 'A.md') } });
      expect(await readdir(root)).toEqual(['A.md']);
      expect(await readFile(join(root, 'A.md'), 'utf8')).toBe('A');
    },
  );

  it('refuses a name held by another hard link to the same file', async () => {
    await writeFile(join(root, 'x.md'), 'X');
    await link(join(root, 'x.md'), join(root, 'y.md'));
    const { app } = makeApp();
    const res = await post(app, '/api/files/rename', { path: join(root, 'x.md'), name: 'y' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('EXISTS');
    expect((await readdir(root)).sort()).toEqual(['x.md', 'y.md']);
  });

  it.skipIf(caseInsensitive)(
    'refuses a case variant that is a second hard link on a case-sensitive volume',
    async () => {
      await writeFile(join(root, 'x.md'), 'X');
      await link(join(root, 'x.md'), join(root, 'X.md'));
      const { app } = makeApp();
      const res = await post(app, '/api/files/rename', { path: join(root, 'x.md'), name: 'X' });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('EXISTS');
      expect((await readdir(root)).sort()).toEqual(['X.md', 'x.md']);
    },
  );

  it('never removes a destination that a save replaced during the rename', async () => {
    const src = join(root, 'a.md');
    const dst = join(root, 'b.md');
    await writeFile(src, 'original');
    const { app } = makeApp({
      linkImpl: async (from, to) => {
        await link(from, to);
        await replaceFile(from, 'new source');
        await replaceFile(to, 'saved to the new name');
      },
    });
    const res = await post(app, '/api/files/rename', { path: src, name: 'b' });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      error: 'a.md changed while it was being renamed. Try again.',
      code: 'CHANGED',
    });
    expect(await readFile(dst, 'utf8')).toBe('saved to the new name');
    expect(await readFile(src, 'utf8')).toBe('new source');
  });

  it('backs out when the source is replaced after the link', async () => {
    const src = join(root, 'a.md');
    await writeFile(src, 'original');
    const { app } = makeApp({
      linkImpl: async (from, to) => {
        await link(from, to);
        await replaceFile(from, 'new source');
      },
    });
    const res = await post(app, '/api/files/rename', { path: src, name: 'b' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('CHANGED');
    expect(await readFile(src, 'utf8')).toBe('new source');
    expect(existsSync(join(root, 'b.md'))).toBe(false);
  });

  it('copies then unlinks on a volume without hard links', async () => {
    const src = join(root, 'a.md');
    await writeFile(src, 'A bytes');
    const { app } = makeApp({
      linkImpl: async () => {
        throw errnoError('EPERM');
      },
    });
    const res = await post(app, '/api/files/rename', { path: src, name: 'b' });
    expect(res).toEqual({ status: 200, body: { path: join(root, 'b.md') } });
    expect(existsSync(src)).toBe(false);
    expect(await readFile(join(root, 'b.md'), 'utf8')).toBe('A bytes');

    await writeFile(join(root, 'c.md'), 'C');
    const taken = await post(app, '/api/files/rename', { path: join(root, 'b.md'), name: 'c' });
    expect(taken.status).toBe(409);
    expect(taken.body.code).toBe('EXISTS');
    expect(await readFile(join(root, 'b.md'), 'utf8')).toBe('A bytes');
    expect(await readFile(join(root, 'c.md'), 'utf8')).toBe('C');
  });

  it.skipIf(process.platform === 'win32')(
    'keeps the mode and the modified time through the copy fallback',
    async () => {
      const src = join(root, 'a.md');
      await writeFile(src, 'A bytes');
      await chmod(src, 0o600);
      const mtime = new Date('2024-03-01T12:00:00Z');
      await utimes(src, mtime, mtime);
      const { app } = makeApp({
        linkImpl: async () => {
          throw errnoError('EPERM');
        },
      });
      const res = await post(app, '/api/files/rename', { path: src, name: 'b' });
      expect(res.status).toBe(200);
      const after = await stat(join(root, 'b.md'));
      expect(after.mode & 0o7777).toBe(0o600);
      expect(after.mtime.getTime()).toBe(mtime.getTime());
    },
  );

  // Not on Windows: there an outside save cannot replace b.md while the copy
  // still holds it open (the rename is refused with EPERM), so the race these
  // two tests stage cannot happen.
  it.skipIf(process.platform === 'win32')(
    'never removes a destination that a save replaced during the copy fallback',
    async () => {
      const src = join(root, 'a.md');
      const dst = join(root, 'b.md');
      await writeFile(src, 'A bytes');
      // The moment the copy creates b.md, an outside save replaces it (and the
      // source changes too, so the byte check fails and the rollback runs).
      // Sync calls, so the swap lands between two of the route's awaits.
      let stop = false;
      let swapped = false;
      const watch = () => {
        if (stop) return;
        if (existsSync(dst)) {
          const tmp = join(outside, 'outside-save');
          writeFileSync(tmp, 'saved by someone else');
          renameSync(tmp, dst);
          const tmpSrc = join(outside, 'outside-src');
          writeFileSync(tmpSrc, 'new source');
          renameSync(tmpSrc, src);
          swapped = true;
          return;
        }
        setImmediate(watch);
      };
      const { app } = makeApp({
        linkImpl: async () => {
          setImmediate(watch);
          throw errnoError('EPERM');
        },
      });
      const res = await post(app, '/api/files/rename', { path: src, name: 'b' });
      stop = true;
      expect(swapped).toBe(true);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('CHANGED');
      expect(await readFile(dst, 'utf8')).toBe('saved by someone else');
      expect(await readFile(src, 'utf8')).toBe('new source');
    },
  );

  // Not on Windows: there an outside save cannot replace b.md while the copy
  // still holds it open (the rename is refused with EPERM), so the race these
  // two tests stage cannot happen.
  it.skipIf(process.platform === 'win32')(
    'never unlinks the source when the copy fallback lost the new name',
    async () => {
      const src = join(root, 'a.md');
      const dst = join(root, 'b.md');
      await writeFile(src, 'A bytes');
      // Only the destination is replaced: the bytes still match, but b.md is no
      // longer the copy, so the source must stay.
      let stop = false;
      const watch = () => {
        if (stop) return;
        if (existsSync(dst)) {
          const tmp = join(outside, 'outside-save');
          writeFileSync(tmp, 'saved by someone else');
          renameSync(tmp, dst);
          return;
        }
        setImmediate(watch);
      };
      const { app } = makeApp({
        linkImpl: async () => {
          setImmediate(watch);
          throw errnoError('EPERM');
        },
      });
      const res = await post(app, '/api/files/rename', { path: src, name: 'b' });
      stop = true;
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('CHANGED');
      expect(await readFile(dst, 'utf8')).toBe('saved by someone else');
      expect(await readFile(src, 'utf8')).toBe('A bytes');
    },
  );

  it('answers success with a warning when the drafts cannot follow', async () => {
    const src = join(root, 'a.md');
    await writeFile(src, 'A');
    // A folder where the drafts file belongs: every draft write fails.
    await mkdir(join(home, '.md-redline', 'drafts.json'), { recursive: true });
    const { app } = makeApp();
    const res = await post(app, '/api/files/rename', { path: src, name: 'b' });
    expect(res).toEqual({ status: 200, body: { path: join(root, 'b.md'), warnings: ['drafts'] } });
    expect(existsSync(src)).toBe(false);
    expect(await readFile(join(root, 'b.md'), 'utf8')).toBe('A');
  });

  it('turns a save to the old path into a gone conflict', async () => {
    const src = join(root, 'a.md');
    await writeFile(src, 'A');
    const { app } = makeApp();
    const read = await app.request(`http://localhost/api/file?path=${encodeURIComponent(src)}`);
    const { rev } = (await read.json()) as { rev: string };
    expect((await post(app, '/api/files/rename', { path: src, name: 'b' })).status).toBe(200);
    const response = await app.request('http://localhost/api/file', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: src, content: 'late save', expectedRev: rev }),
    });
    expect(response.status).toBe(409);
    expect(((await response.json()) as { gone?: boolean }).gone).toBe(true);
    expect(existsSync(src)).toBe(false);
  });

  it('makes a save to the new name wait for the rename, and never rolls it back', async () => {
    const src = join(root, 'a.md');
    const dst = join(root, 'b.md');
    await writeFile(src, 'original');
    let entered!: () => void;
    const inside = new Promise<void>((r) => (entered = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { app } = makeApp({
      linkImpl: async (from, to) => {
        await link(from, to);
        entered();
        await gate;
        // The source changed after the link: the rename backs out.
        await replaceFile(from, 'new source');
      },
    });
    const renaming = post(app, '/api/files/rename', { path: src, name: 'b' });
    await inside;
    let saved = false;
    const saving = Promise.resolve(
      app.request('http://localhost/api/file', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: dst, content: 'saved to the new name' }),
      }),
    ).then((r) => {
      saved = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(saved).toBe(false);
    release();
    const res = await renaming;
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('CHANGED');
    expect((await saving).status).toBe(200);
    expect(await readFile(dst, 'utf8')).toBe('saved to the new name');
    expect(await readFile(src, 'utf8')).toBe('new source');
  });

  it('makes a save to another spelling of a missing new name wait for the rename on macOS', async () => {
    // The app is told it runs on macOS, so its lock keys fold case whatever
    // this volume does: `b.md` (still missing, so it keeps its spelling)
    // must share `B.md`'s lock.
    const src = join(root, 'a.md');
    await writeFile(src, 'original');
    let entered!: () => void;
    const inside = new Promise<void>((r) => (entered = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { app } = makeApp(
      {
        linkImpl: async (from, to) => {
          entered();
          await gate;
          await link(from, to);
        },
      },
      'darwin',
    );
    const renaming = post(app, '/api/files/rename', { path: src, name: 'B' });
    await inside;
    let saved = false;
    const saving = Promise.resolve(
      app.request('http://localhost/api/file', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: join(root, 'b.md'), content: 'saved' }),
      }),
    ).then((r) => {
      saved = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(saved).toBe(false);
    release();
    expect((await renaming).body).toEqual({ path: join(root, 'B.md') });
    expect((await saving).status).toBe(200);
  });

  it('answers two renames that swap names in opposite directions', async () => {
    await writeFile(join(root, 'a.md'), 'A');
    await writeFile(join(root, 'b.md'), 'B');
    const { app } = makeApp();
    const results = await Promise.all([
      post(app, '/api/files/rename', { path: join(root, 'a.md'), name: 'b' }),
      post(app, '/api/files/rename', { path: join(root, 'b.md'), name: 'a' }),
    ]);
    expect(results.map((r) => r.body.code)).toEqual(['EXISTS', 'EXISTS']);
  });

  it('renames a file whose name changes only by case', async () => {
    const src = join(root, 'a.md');
    await writeFile(src, 'A');
    const { app } = makeApp();
    const res = await post(app, '/api/files/rename', { path: src, name: 'A' });
    expect(res.status).toBe(200);
    expect(res.body.path).toBe(join(root, 'A.md'));
    expect(await readdir(root)).toEqual(['A.md']);
  });
});

describe('a file action rechecks its path under the lock', () => {
  /**
   * Holds the lock on `src` with a rename that then fails without moving
   * anything, while `swap` changes what the path names.
   */
  async function raceUnderLock(
    src: string,
    swap: () => Promise<void>,
    later: (app: App) => Promise<{ status: number; body: Record<string, unknown> }>,
  ) {
    let entered!: () => void;
    const inside = new Promise<void>((r) => (entered = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { app } = makeApp({
      linkImpl: async () => {
        entered();
        await gate;
        throw errnoError('EINVAL');
      },
    });
    const holder = post(app, '/api/files/rename', { path: src, name: 'held' });
    await inside;
    const second = later(app);
    // Long enough for the second request to validate and queue on the lock.
    await new Promise((r) => setTimeout(r, 100));
    await swap();
    release();
    expect((await holder).body.code).toBe('BAD_NAME');
    return second;
  }

  it('refuses when the folder now resolves outside the trusted roots', async () => {
    const sub = join(root, 'sub');
    await mkdir(sub);
    await writeFile(join(sub, 'a.md'), 'inside');
    await mkdir(join(outside, 'sub'));
    await writeFile(join(outside, 'sub', 'a.md'), 'outside');
    const src = join(sub, 'a.md');
    const res = await raceUnderLock(
      src,
      async () => {
        await rename(sub, join(root, 'sub-old'));
        await symlink(join(outside, 'sub'), sub);
      },
      (app) => post(app, '/api/files/trash', { path: src }),
    );
    expect(res.status).toBe(403);
    expect(await readFile(join(outside, 'sub', 'a.md'), 'utf8')).toBe('outside');
    expect(await readdir(trashBin)).toEqual([]);
  });

  it('refuses a rename when the path now names another file in the roots', async () => {
    const sub = join(root, 'sub');
    const other = join(root, 'other');
    await mkdir(sub);
    await mkdir(other);
    await writeFile(join(sub, 'a.md'), 'sub');
    await writeFile(join(other, 'a.md'), 'other');
    const src = join(sub, 'a.md');
    const res = await raceUnderLock(
      src,
      async () => {
        await rename(sub, join(root, 'sub-old'));
        await symlink(other, sub);
      },
      (app) => post(app, '/api/files/rename', { path: src, name: 'c' }),
    );
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('CHANGED');
    expect(await readdir(other)).toEqual(['a.md']);
    expect(await readdir(join(root, 'sub-old'))).toEqual(['a.md']);
  });
});

describe('POST /api/files/trash', () => {
  it('moves the file away and drops its drafts and baseline', async () => {
    const src = join(root, 'a.md');
    await writeFile(src, 'A');
    await upsertDraft(home, draft(src));
    const { app, baselines } = makeApp();
    baselines.set({ path: src, content: 'before' });
    const res = await post(app, '/api/files/trash', { path: src });
    expect(res).toEqual({ status: 200, body: { ok: true } });
    expect(existsSync(src)).toBe(false);
    expect(await readFile(join(trashBin, 'a.md'), 'utf8')).toBe('A');
    expect(await listDrafts(home, [src])).toEqual([]);
    expect(baselines.has(src)).toBe(false);
  });

  it('removes a trashed file from Favorites and keeps the other favorites', async () => {
    const src = join(root, 'a.md');
    const other = join(root, 'other.md');
    await writeFile(src, 'A');
    await addFavorite(home, src);
    await addFavorite(home, other);
    const { app } = makeApp();
    const res = await post(app, '/api/files/trash', { path: src });
    expect(res).toEqual({ status: 200, body: { ok: true } });
    expect(await listFavoriteFiles(home)).toEqual([other]);
  });

  it('keeps the file and its drafts when the trash fails', async () => {
    const src = join(root, 'a.md');
    await writeFile(src, 'A');
    await upsertDraft(home, draft(src));
    const { app } = makeApp({
      trash: async () => {
        throw new TrashError('nope');
      },
    });
    const res = await post(app, '/api/files/trash', { path: src });
    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      error: "Couldn't move a.md to the Trash. The file was not deleted.",
      code: 'TRASH_FAILED',
    });
    expect(await readFile(src, 'utf8')).toBe('A');
    expect(await listDrafts(home, [src])).toHaveLength(1);
  });

  it('fails when the trash reports success but the file is still there', async () => {
    const src = join(root, 'a.md');
    await writeFile(src, 'A');
    const { app } = makeApp({ trash: async () => {} });
    const res = await post(app, '/api/files/trash', { path: src });
    expect(res.status).toBe(500);
    expect(res.body.code).toBe('TRASH_FAILED');
  });

  it('answers 501 where no trash is available', async () => {
    const src = join(root, 'a.md');
    await writeFile(src, 'A');
    const { app } = makeApp({
      trash: async () => {
        throw new TrashUnavailableError('freebsd');
      },
    });
    const res = await post(app, '/api/files/trash', { path: src });
    expect(res.status).toBe(501);
    expect(res.body).toEqual({
      error: "Moving to the Trash isn't available on this system. The file was not deleted.",
      code: 'TRASH_UNAVAILABLE',
    });
    expect(existsSync(src)).toBe(true);
  });

  it('says so when the drive has no Recycle Bin', async () => {
    const src = join(root, 'a.md');
    await writeFile(src, 'A');
    const { app } = makeApp({
      trash: async () => {
        throw new NoRecycleBinError('network drive');
      },
    });
    const res = await post(app, '/api/files/trash', { path: src });
    expect(res.status).toBe(501);
    expect(res.body).toEqual({
      error:
        "The Recycle Bin can't take a.md: its drive has none, or it is turned off or too small. The file was not deleted.",
      code: 'TRASH_UNAVAILABLE',
    });
  });

  it('says so when the file changed on its way, or is somewhere else now', async () => {
    const src = join(root, 'a.md');
    await writeFile(src, 'A');
    const answers: [TrashError, number, string, string][] = [
      [
        new TrashChangedError('saved'),
        409,
        'CHANGED',
        'a.md changed while it was being moved to the Trash. Try again.',
      ],
      [
        new TrashStrayError('lost', join(root, 'a 2.md')),
        500,
        'TRASH_FAILED',
        "Couldn't move a.md to the Trash. Its text is in a 2.md, in the same folder.",
      ],
      [
        new TrashStrayError('lost', null),
        500,
        'TRASH_FAILED',
        "Couldn't move a.md to the Trash, and it is not in its folder any more.",
      ],
    ];
    for (const [thrown, status, code, error] of answers) {
      const { app } = makeApp({
        trash: async () => {
          throw thrown;
        },
      });
      const res = await post(app, '/api/files/trash', { path: src });
      expect(res).toEqual({ status, body: { error, code } });
    }
  });

  it('refuses a file in review, a link and a folder', async () => {
    const src = join(root, 'a.md');
    await writeFile(src, 'A');
    await symlink(src, join(root, 'link.md'));
    await mkdir(join(root, 'x.md'));
    const { app, reviewSessions } = makeApp();
    reviewSessions.createSession({ filePaths: [src], enableResolve: false });
    expect((await post(app, '/api/files/trash', { path: src })).body.code).toBe('IN_REVIEW');
    const linked = await post(app, '/api/files/trash', { path: join(root, 'link.md') });
    expect(linked.status).toBe(400);
    expect(linked.body.code).toBe('SYMLINK');
    expect((await post(app, '/api/files/trash', { path: join(root, 'x.md') })).status).toBe(400);
    expect((await readdir(root)).sort()).toEqual(['a.md', 'link.md', 'x.md']);
    expect(await readdir(trashBin)).toEqual([]);
  });
});

describe('review admission during a file action', () => {
  it('refuses a review on a file mid-rename, then admits the new path', async () => {
    const src = join(root, 'a.md');
    const dst = join(root, 'b.md');
    await writeFile(src, 'A');
    let entered!: () => void;
    const inside = new Promise<void>((r) => (entered = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { app } = makeApp({
      linkImpl: async (from, to) => {
        entered();
        await gate;
        await link(from, to);
      },
    });
    const renaming = post(app, '/api/files/rename', { path: src, name: 'b' });
    await inside;
    const busy = await post(app, '/api/review-sessions', { filePaths: [src] });
    expect(busy.status).toBe(400);
    expect(busy.body.error).toBe(`${src} is being renamed or moved to the Trash.`);
    const busyDst = await post(app, '/api/review-sessions', { filePaths: [dst] });
    expect(busyDst.status).toBe(400);
    expect(busyDst.body.error).toBe(`${dst} is being renamed or moved to the Trash.`);
    release();
    expect((await renaming).body).toEqual({ path: dst });
    const admitted = await post(app, '/api/review-sessions', { filePaths: [dst] });
    expect(admitted.status).toBe(201);
  });

  it('refuses a review on another spelling of a missing new name on macOS', async () => {
    const src = join(root, 'a.md');
    await writeFile(src, 'A');
    let entered!: () => void;
    const inside = new Promise<void>((r) => (entered = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { app } = makeApp(
      {
        linkImpl: async (from, to) => {
          entered();
          await gate;
          await link(from, to);
        },
      },
      'darwin',
    );
    const renaming = post(app, '/api/files/rename', { path: src, name: 'B' });
    await inside;
    const alias = join(root, 'b.md');
    const busy = await post(app, '/api/review-sessions', { filePaths: [alias] });
    expect(busy.status).toBe(400);
    expect(busy.body.error).toBe(`${alias} is being renamed or moved to the Trash.`);
    release();
    expect((await renaming).status).toBe(200);
  });

  it('refuses a review, or adding the file to one, mid-trash', async () => {
    const src = join(root, 'a.md');
    const other = join(root, 'other.md');
    await writeFile(src, 'A');
    await writeFile(other, 'O');
    let entered!: () => void;
    const inside = new Promise<void>((r) => (entered = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { app, reviewSessions } = makeApp({
      trash: async (p) => {
        entered();
        await gate;
        await fakeTrash(p);
      },
    });
    const session = reviewSessions.createSession({ filePaths: [other], enableResolve: true });
    const trashing = post(app, '/api/files/trash', { path: src });
    await inside;
    const busy = await post(app, '/api/review-sessions', { filePaths: [src] });
    expect(busy.status).toBe(400);
    expect(busy.body.error).toBe(`${src} is being renamed or moved to the Trash.`);
    const added = await post(app, `/api/review-sessions/${session.id}/files`, {
      filePaths: [src],
    });
    expect(added.status).toBe(400);
    expect(reviewSessions.getSession(session.id)?.filePaths).toEqual([other]);
    release();
    expect((await trashing).status).toBe(200);
  });
});

describe('review admission across the awaits before the session write', () => {
  const busyCopy = (p: string) => `${p} is being renamed or moved to the Trash.`;

  function deferred() {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const inside = new Promise<void>((r) => (entered = r));
    return { gate, release, inside, entered };
  }

  /** The review routes alone, with the seams these races need. */
  function reviewApp(opts: {
    resolveAndValidate?: (p: string) => Promise<string>;
    getDefaultEnableResolve?: () => Promise<boolean>;
  }) {
    const app = new Hono();
    const store = new ReviewSessionStore();
    const pending = new Set<string>();
    const tracker = new FileActionTracker();
    registerReviewSessionRoutes(app, store, {
      resolveAndValidate: opts.resolveAndValidate ?? (async (p) => p),
      isFileActionPending: (p) => pending.has(p) || tracker.isBusy(p),
      fileActionClock: () => tracker.clock(),
      fileActionGeneration: (p) => tracker.generation(p),
      openElsewhere: async () => new Set<string>(),
      getDefaultEnableResolve: opts.getDefaultEnableResolve ?? (async () => true),
      readFileText: async () => '',
      writeFileText: async () => undefined,
      transformFile: async () => ({ original: '', updated: null }),
      notifyFileChanged: () => undefined,
    });
    return { app: app as unknown as App, store, pending, tracker };
  }

  it('refuses a create when the action starts while the resolve mode is read', async () => {
    const hold = deferred();
    const { app, store, pending } = reviewApp({
      getDefaultEnableResolve: async () => {
        hold.entered();
        await hold.gate;
        return true;
      },
    });
    const creating = post(app, '/api/review-sessions', { filePaths: ['/docs/a.md'] });
    await hold.inside;
    pending.add('/docs/a.md');
    hold.release();
    const res = await creating;
    expect(res).toEqual({ status: 400, body: { error: busyCopy('/docs/a.md') } });
    expect(store.listOpenSessions()).toEqual([]);
  });

  it('refuses a create when the action starts while a later path is checked', async () => {
    const hold = deferred();
    const { app, store, pending } = reviewApp({
      resolveAndValidate: async (p) => {
        if (p === '/docs/b.md') {
          hold.entered();
          await hold.gate;
        }
        return p;
      },
    });
    const creating = post(app, '/api/review-sessions', {
      filePaths: ['/docs/a.md', '/docs/b.md'],
      enableResolve: true,
    });
    await hold.inside;
    pending.add('/docs/a.md');
    hold.release();
    const res = await creating;
    expect(res).toEqual({ status: 400, body: { error: busyCopy('/docs/a.md') } });
    expect(store.listOpenSessions()).toEqual([]);
  });

  it('refuses a create when a rename starts and finishes while a later path is checked', async () => {
    const hold = deferred();
    const { app, store, tracker } = reviewApp({
      resolveAndValidate: async (p) => {
        if (p === '/docs/b.md') {
          hold.entered();
          await hold.gate;
        }
        return p;
      },
    });
    const creating = post(app, '/api/review-sessions', {
      filePaths: ['/docs/a.md', '/docs/b.md'],
      enableResolve: true,
    });
    await hold.inside;
    const done = tracker.begin(['/docs/a.md', '/docs/c.md']);
    done();
    expect(tracker.isBusy('/docs/a.md')).toBe(false);
    hold.release();
    const res = await creating;
    expect(res).toEqual({ status: 400, body: { error: busyCopy('/docs/a.md') } });
    expect(store.listOpenSessions()).toEqual([]);
  });

  it('refuses adding files when a rename starts and finishes while a later path is checked', async () => {
    const hold = deferred();
    const { app, store, tracker } = reviewApp({
      resolveAndValidate: async (p) => {
        if (p === '/docs/b.md') {
          hold.entered();
          await hold.gate;
        }
        return p;
      },
    });
    const session = store.createSession({ filePaths: ['/docs/other.md'], enableResolve: true });
    const adding = post(app, `/api/review-sessions/${session.id}/files`, {
      filePaths: ['/docs/a.md', '/docs/b.md'],
    });
    await hold.inside;
    tracker.begin(['/docs/a.md'])();
    hold.release();
    const res = await adding;
    expect(res).toEqual({ status: 400, body: { error: busyCopy('/docs/a.md') } });
    expect(store.getSession(session.id)?.filePaths).toEqual(['/docs/other.md']);
  });

  it('refuses a create when a rename starts and finishes while that same path is checked', async () => {
    const hold = deferred();
    const { app, store, tracker } = reviewApp({
      resolveAndValidate: async (p) => {
        hold.entered();
        await hold.gate;
        return p;
      },
    });
    const creating = post(app, '/api/review-sessions', {
      filePaths: ['/docs/a.md'],
      enableResolve: true,
    });
    await hold.inside;
    tracker.begin(['/docs/a.md'])();
    hold.release();
    const res = await creating;
    expect(res).toEqual({ status: 400, body: { error: busyCopy('/docs/a.md') } });
    expect(store.listOpenSessions()).toEqual([]);
  });

  it('admits a path whose last action ended before it was checked', async () => {
    const { app, store, tracker } = reviewApp({});
    tracker.begin(['/docs/a.md'])();
    const res = await post(app, '/api/review-sessions', {
      filePaths: ['/docs/a.md'],
      enableResolve: true,
    });
    expect(res.status).toBe(201);
    expect(store.listOpenSessions()).toHaveLength(1);
  });

  it('refuses adding files when the action starts while a later path is checked', async () => {
    const hold = deferred();
    const { app, store, pending } = reviewApp({
      resolveAndValidate: async (p) => {
        if (p === '/docs/b.md') {
          hold.entered();
          await hold.gate;
        }
        return p;
      },
    });
    const session = store.createSession({ filePaths: ['/docs/other.md'], enableResolve: true });
    const adding = post(app, `/api/review-sessions/${session.id}/files`, {
      filePaths: ['/docs/a.md', '/docs/b.md'],
    });
    await hold.inside;
    pending.add('/docs/a.md');
    hold.release();
    const res = await adding;
    expect(res).toEqual({ status: 400, body: { error: busyCopy('/docs/a.md') } });
    expect(store.getSession(session.id)?.filePaths).toEqual(['/docs/other.md']);
  });
});

describe('request guards', () => {
  const routes = ['create', 'duplicate', 'rename', 'trash'];

  it('refuses a cross-site request on every route', async () => {
    await writeFile(join(root, 'a.md'), 'A');
    const { app } = makeApp();
    for (const route of routes) {
      const res = await post(
        app,
        `/api/files/${route}`,
        { dir: root, path: join(root, 'a.md'), name: 'b' },
        { 'sec-fetch-site': 'cross-site' },
      );
      expect(res.status, route).toBe(403);
    }
    expect(await readdir(root)).toEqual(['a.md']);
  });

  it('refuses a body that is not JSON on every route', async () => {
    await writeFile(join(root, 'a.md'), 'A');
    const { app } = makeApp();
    for (const route of routes) {
      const response = await app.request(`http://localhost/api/files/${route}`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: JSON.stringify({ dir: root, path: join(root, 'a.md'), name: 'b' }),
      });
      expect(response.status, route).toBe(415);
    }
    expect(await readdir(root)).toEqual(['a.md']);
  });
});

describe('GET /api/platform', () => {
  it('says whether the trash is available', async () => {
    const mac = createAppFull({ cwd: root, homeDir: home, platformName: 'darwin' }).app;
    expect(await (await mac.request('http://localhost/api/platform')).json()).toEqual({
      platform: 'darwin',
      canTrash: true,
    });
    const win = createAppFull({ cwd: root, homeDir: home, platformName: 'win32' }).app;
    expect(await (await win.request('http://localhost/api/platform')).json()).toEqual({
      platform: 'win32',
      canTrash: true,
    });
    const other = createAppFull({ cwd: root, homeDir: home, platformName: 'freebsd' }).app;
    expect(await (await other.request('http://localhost/api/platform')).json()).toEqual({
      platform: 'freebsd',
      canTrash: false,
    });
    const test = createAppFull({
      cwd: root,
      homeDir: home,
      platformName: 'freebsd',
      testTrashDir: trashBin,
    }).app;
    expect(await (await test.request('http://localhost/api/platform')).json()).toEqual({
      platform: 'freebsd',
      canTrash: true,
      testTrash: true,
    });
  });

  it('moves into the test trash folder when one is set', async () => {
    const src = join(root, 'a.md');
    await writeFile(src, 'A');
    const { app } = createAppFull({
      cwd: root,
      homeDir: home,
      platformName: 'win32',
      testTrashDir: trashBin,
    });
    const res = await post(app, '/api/files/trash', { path: src });
    expect(res).toEqual({ status: 200, body: { ok: true } });
    expect(await readdir(trashBin)).toEqual(['a.md']);
  });
});
