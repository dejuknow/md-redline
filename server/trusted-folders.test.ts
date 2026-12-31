import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { realpath, rename, symlink } from 'fs/promises';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createTrustedFolders,
  isFullPath,
  isPathInsideRoot,
  type TrustedFoldersOptions,
} from './trusted-folders';

const fault = vi.hoisted(() => ({ writes: null as null | 'early' | 'late', reads: false }));

vi.mock('./preferences', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./preferences')>();
  return {
    ...actual,
    // 'late': the list is read, and only writing it back fails.
    writePreferences: async (...args: Parameters<typeof actual.writePreferences>) => {
      if (fault.writes === 'late' && typeof args[1] === 'function') {
        args[1](await actual.readPreferences(args[0]));
      }
      if (fault.writes) throw new Error('ENOSPC: simulated');
      return actual.writePreferences(...args);
    },
    readPreferencesResult: async (homeDir: string) =>
      fault.reads ? { prefs: {}, unreadable: true } : actual.readPreferencesResult(homeDir),
  };
});

describe('isPathInsideRoot', () => {
  it('accepts nested POSIX paths', () => {
    expect(isPathInsideRoot('/repo/docs/spec.md', '/repo')).toBe(true);
  });

  it('rejects sibling POSIX paths', () => {
    expect(isPathInsideRoot('/repo-other/spec.md', '/repo')).toBe(false);
  });

  it('handles Windows separators and case-insensitive matching', () => {
    expect(isPathInsideRoot('C:\\Work\\Docs\\Spec.md', 'c:\\work', true, true)).toBe(true);
    expect(isPathInsideRoot('D:\\Work\\Docs\\Spec.md', 'c:\\work', true, true)).toBe(false);
  });

  it('on POSIX, a backslash is part of a name, not a separator', () => {
    // `docs\archive` is a sibling folder of `docs` there, not inside it.
    expect(isPathInsideRoot('/work/docs\\archive/spec.md', '/work/docs', false, false)).toBe(false);
    expect(isPathInsideRoot('/work/docs/archive/spec.md', '/work/docs', false, false)).toBe(true);
  });

  it('accepts all paths when root is /', () => {
    expect(isPathInsideRoot('/etc/foo', '/')).toBe(true);
    expect(isPathInsideRoot('/home/user/file.md', '/')).toBe(true);
  });
});

it('knows a full path from one that depends on where md-redline runs', () => {
  for (const path of ['', 'docs', './docs', '~/docs']) {
    expect(isFullPath(path, false), path).toBe(false);
    expect(isFullPath(path, true), path).toBe(false);
  }
  expect(isFullPath('/', false)).toBe(true);
  expect(isFullPath('/docs', false)).toBe(true);
  for (const path of ['C:', 'C:docs', '\\docs', '/docs', '\\\\', '\\\\host', '\\\\host\\']) {
    expect(isFullPath(path, true), path).toBe(false);
  }
  for (const path of ['C:\\', 'c:/docs', '\\\\host\\share']) {
    expect(isFullPath(path, true), path).toBe(true);
  }
});

describe('the trusted folders', () => {
  let base: string;
  let home: string;
  let prefs: string;
  const made: string[] = [];

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'mdr-trusted-')));
    home = join(base, 'home');
    mkdirSync(home);
    prefs = join(home, '.md-redline.json');
    made.push(base);
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    fault.writes = null;
    fault.reads = false;
    vi.restoreAllMocks();
    for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  const folder = (name: string) => {
    const path = join(base, name);
    mkdirSync(path, { recursive: true });
    return path;
  };
  const save = (trustedRoots: string[] | undefined) =>
    writeFileSync(prefs, JSON.stringify({ author: 'Sam', trustedRoots }));
  const onDisk = () =>
    (JSON.parse(readFileSync(prefs, 'utf8')) as { trustedRoots?: string[] }).trustedRoots;
  const open = (options: Partial<TrustedFoldersOptions> = {}) =>
    createTrustedFolders({
      homeDir: home,
      startFolders: [],
      trustHome: false,
      caseInsensitive: false,
      ...options,
    });

  it('allows the start folders and the saved ones, and nothing that is not a full path', () => {
    const [start, docs] = [folder('start'), folder('docs')];
    // An empty entry would read as the whole disk.
    save([docs, '', 'relative', '.']);
    const folders = open({ startFolders: [start, join(start, 'inner')] });
    expect(folders.isAllowed(join(start, 'a.md'))).toBe(true);
    expect(folders.isAllowed(join(docs, 'deep', 'a.md'))).toBe(true);
    expect(folders.isAllowed(join(base, 'a.md'))).toBe(false);
    expect(folders.isAllowed('/etc/hosts')).toBe(false);
  });

  it('looks up no saved folder to start or to allow', () => {
    const gone = resolve('/Volumes/gone');
    save([folder('docs'), gone]);
    const realpathImpl = vi.fn(() => new Promise<string>(() => {}));
    const folders = open({ realpathImpl });
    expect(folders.isAllowed(join(gone, 'a.md'))).toBe(true);
    expect(realpathImpl).not.toHaveBeenCalled();
  });

  it('lists the saved folders with what the reader should know of each', async () => {
    const [docs, away, elsewhere] = [folder('docs'), join(base, 'away'), folder('elsewhere')];
    const moved = join(base, 'moved');
    await symlink(elsewhere, moved);
    save([home, docs, away, moved, '', docs]);
    expect(await open().list()).toEqual([
      { path: home, state: 'ok', home: true },
      { path: docs, state: 'ok' },
      { path: away, state: 'unreachable' },
      { path: moved, state: 'moved' },
      { path: '', state: 'invalid' },
    ]);
  });

  it('answers in time when a drive does not, and asks it once', async () => {
    const docs = folder('docs');
    const hung = ['/net/a', '/net/b', '/net/c'].map((path) => resolve(path));
    save([...hung, docs]);
    const asked: string[] = [];
    const folders = open({
      realpathImpl: (path) => {
        asked.push(path);
        return hung.includes(path) ? new Promise(() => {}) : realpath(path);
      },
    });
    for (let i = 0; i < 2; i++) {
      const before = Date.now();
      const listed = await folders.list();
      expect(Date.now() - before).toBeLessThan(2000);
      expect(listed.map((f) => f.state)).toEqual([
        'unreachable',
        'unreachable',
        // Two at once are as many threads as this may hold.
        'unknown',
        'unknown',
      ]);
    }
    expect(asked.filter((path) => hung.includes(path))).toEqual(hung.slice(0, 2));
  });

  it('looks at all of many folders', async () => {
    const many = Array.from({ length: 30 }, (_, i) => folder(`many/${i}`));
    save(many);
    const folders = open();
    const [one, other] = await Promise.all([folders.list(), folders.list()]);
    expect(one.every((f) => f.state === 'ok')).toBe(true);
    expect(other).toEqual(one);
  });

  it('stops allowing a removed folder at once, and says that access changed', async () => {
    const [docs, notes] = [folder('docs'), folder('notes')];
    save([docs, notes]);
    const onChange = vi.fn();
    const folders = open({ onChange });
    const key = folders.accessKey();
    await folders.remove(docs);
    expect(folders.isAllowed(join(docs, 'a.md'))).toBe(false);
    expect(folders.isAllowed(join(notes, 'a.md'))).toBe(true);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(folders.accessKey()).not.toBe(key);
    expect(onDisk()).toEqual([notes]);
    expect(JSON.parse(readFileSync(prefs, 'utf8')).author).toBe('Sam');
    // One in and one out is another set of folders, though as many.
    const before = folders.accessKey();
    await folders.remove(notes);
    await folders.grant(docs);
    expect(folders.accessKey()).not.toBe(before);
  });

  it('removes only the exact folder, and says what still opens it', async () => {
    const work = folder('work');
    const specs = folder('work/specs');
    save([work, specs]);
    const folders = open({ startFolders: [work] });
    expect((await folders.list()).map((f) => f.stillOpen)).toEqual([
      { by: 'start', path: work },
      { by: 'folder', path: work },
    ]);
    await folders.remove(work);
    expect(onDisk()).toEqual([specs]);
    // The start folder lasts until md-redline stops.
    expect(folders.isAllowed(join(work, 'a.md'))).toBe(true);
    await folders.remove(`${specs}/`);
    expect(onDisk()).toEqual([specs]);
  });

  it('says which folders inside one stay open without it', async () => {
    const [work, specs, project] = [folder('work'), folder('work/specs'), folder('work/project')];
    save([work, specs, `${work}-old`]);
    const folders = open({ startFolders: [project] });
    expect((await folders.list()).map((f) => f.keeps)).toEqual([
      [specs, project],
      undefined,
      undefined,
    ]);
  });

  it('a folder kept only for now is one of the saved ones once its parent is', async () => {
    const [docs, inner] = [folder('docs'), folder('docs/inner')];
    save([]);
    const folders = open();
    fault.writes = 'early';
    expect(await folders.grant(inner)).toBe('unsaved');
    fault.writes = null;
    expect(await folders.grant(docs)).toBe('saved');
    expect(await folders.list()).toEqual([{ path: docs, state: 'ok' }]);
  });

  it('follows what another server does to the list', async () => {
    const docs = folder('docs');
    save([docs]);
    let changes = 0;
    const folders = open({ onChange: () => changes++ });
    const stop = folders.follow(20);
    try {
      const other = open();
      await other.remove(docs);
      await vi.waitFor(() => expect(folders.isAllowed(docs)).toBe(false), { timeout: 5000 });
      await other.grant(docs);
      await vi.waitFor(() => expect(folders.isAllowed(docs)).toBe(true), { timeout: 5000 });
      expect(changes).toBe(2);
      // Unreadable for a moment, or gone: nothing is taken for removed.
      writeFileSync(prefs, '{ half');
      await new Promise((r) => setTimeout(r, 100));
      rmSync(prefs);
      await new Promise((r) => setTimeout(r, 100));
      expect(folders.isAllowed(docs)).toBe(true);
    } finally {
      stop();
    }
  });

  it('follows a change made before it first looked', async () => {
    const docs = folder('docs');
    save([docs]);
    const folders = open();
    save([]);
    const stop = folders.follow(20);
    try {
      await vi.waitFor(() => expect(folders.isAllowed(docs)).toBe(false), { timeout: 5000 });
    } finally {
      stop();
    }
  });

  it('changes nothing when a removal can not be saved', async () => {
    const docs = folder('docs');
    save([docs]);
    const folders = open();
    fault.writes = 'early';
    await expect(folders.remove(docs)).rejects.toThrow();
    fault.writes = null;
    fault.reads = true;
    await expect(folders.remove(docs)).rejects.toThrow();
    expect(folders.isAllowed(join(docs, 'a.md'))).toBe(true);
    expect(onDisk()).toEqual([docs]);
  });

  it('allows a folder it could not save until it stops, and can remove it again', async () => {
    const docs = folder('docs');
    save([]);
    const folders = open();
    fault.writes = 'early';
    expect(await folders.grant(docs)).toBe('unsaved');
    expect(folders.isAllowed(join(docs, 'a.md'))).toBe(true);
    // One inside it is no better off, and is not listed twice.
    expect(await folders.grant(folder('docs/inner'))).toBe('unsaved');
    expect(await folders.list()).toEqual([{ path: docs, state: 'ok', unsaved: true }]);
    await folders.remove(docs);
    expect(folders.isAllowed(join(docs, 'a.md'))).toBe(false);

    await folders.grant(docs);
    fault.writes = null;
    expect(await folders.grant(docs)).toBe('saved');
    expect(await folders.list()).toEqual([{ path: docs, state: 'ok' }]);
  });

  it('has nothing to say of a failed save for a folder a saved one covers', async () => {
    const docs = folder('docs');
    save([docs]);
    const folders = open();
    for (const when of ['early', 'late'] as const) {
      fault.writes = when;
      expect(await folders.grant(folder('docs/inner')), when).toBe('saved');
    }
    expect(await folders.list()).toEqual([{ path: docs, state: 'ok' }]);
  });

  it('says a save failed when only a start folder covers the folder', async () => {
    const start = folder('start');
    save([]);
    const folders = open({ startFolders: [start] });
    fault.writes = 'early';
    const inner = folder('start/inner');
    expect(await folders.grant(inner)).toBe('unsaved');
    expect(await folders.list()).toMatchObject([{ path: inner, unsaved: true }]);
  });

  it('says a save failed when another server has removed the folder that covered it', async () => {
    const docs = folder('docs');
    save([docs]);
    const folders = open();
    save([]);
    fault.writes = 'late';
    const inner = folder('docs/inner');
    expect(await folders.grant(inner)).toBe('unsaved');
    expect(await folders.list()).toEqual([{ path: inner, state: 'ok', unsaved: true }]);
    expect(folders.isAllowed(join(docs, 'a.md'))).toBe(false);
  });

  it('refuses a folder there is no room for, also when the disk is full', async () => {
    const roots = Array.from({ length: 50 }, (_, i) => join(base, `r${i}`));
    save(roots);
    const start = folder('start');
    const folders = open({ startFolders: [start] });
    const docs = folder('docs');
    expect(await folders.grant(docs)).toBe('full');
    fault.writes = 'late';
    expect(await folders.grant(docs)).toBe('full');
    expect(await folders.grant(join(roots[3], 'inner'))).toBe('saved');
    fault.writes = null;
    expect(folders.isAllowed(join(docs, 'a.md'))).toBe(false);
    expect(await folders.grant(folder('start/inner'))).toBe('saved');
    await folders.remove(roots[0]);
    expect(await folders.grant(docs)).toBe('saved');
    expect(onDisk()).toEqual([...roots.slice(1), docs]);
  });

  it('an entry that opens nothing does not count as covering a new folder', async () => {
    save(['']);
    const docs = folder('docs');
    const folders = open();
    expect(await folders.grant(docs)).toBe('saved');
    expect(onDisk()).toEqual(['', docs]);
    await folders.remove('');
    expect(onDisk()).toEqual([docs]);
  });

  it('goes by what another server saved, both ways', async () => {
    const [docs, notes] = [folder('docs'), folder('notes')];
    save([docs]);
    const onChange = vi.fn();
    const folders = open({ onChange });
    save([notes]);
    expect((await folders.list()).map((f) => f.path)).toEqual([notes]);
    expect(folders.isAllowed(join(docs, 'a.md'))).toBe(false);
    expect(folders.isAllowed(join(notes, 'a.md'))).toBe(true);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('keeps its list while the preferences can not be read', async () => {
    const docs = folder('docs');
    save([docs]);
    const folders = open();
    fault.reads = true;
    expect((await folders.list()).map((f) => f.path)).toEqual([docs]);
    fault.reads = false;
    // Gone altogether, as after a corrupt file was moved away.
    rmSync(prefs);
    expect((await folders.list()).map((f) => f.path)).toEqual([docs]);
    await folders.grant(folder('notes'));
    await folders.remove(join(base, 'notes'));
    expect(folders.isAllowed(join(docs, 'a.md'))).toBe(true);
  });

  it('gives the last place to one of two', async () => {
    const roots = Array.from({ length: 49 }, (_, i) => join(base, `r${i}`));
    save(roots);
    const [one, other] = [open(), open()];
    const outcomes = await Promise.all([one.grant(folder('a')), other.grant(folder('b'))]);
    expect(outcomes.sort()).toEqual(['full', 'saved']);
    expect(onDisk()).toHaveLength(50);
  });

  it('takes additions and removals in the order they were made', async () => {
    const docs = folder('docs');
    save([]);
    const folders = open();
    const listed = folders.list();
    await Promise.all([folders.grant(docs), folders.remove(docs), listed]);
    expect(folders.isAllowed(join(docs, 'a.md'))).toBe(false);
    await Promise.all([
      folders.grant(docs),
      folders.list(),
      folders.remove(docs),
      folders.grant(docs),
    ]);
    expect(folders.isAllowed(join(docs, 'a.md'))).toBe(true);
    expect(onDisk()).toEqual([docs]);
  });

  it('opens a folder that is back after being away', async () => {
    const [docs, away] = [folder('docs'), join(base, 'away')];
    save([docs]);
    const folders = open();
    await rename(docs, away);
    expect((await folders.list())[0].state).toBe('unreachable');
    await rename(away, docs);
    expect((await folders.list())[0].state).toBe('ok');
    expect(onDisk()).toEqual([docs]);
  });
});
