import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  MAX_FAVORITE_FILES,
  FavoriteTargetGoneError,
  FavoritesFullError,
  isStorableFavoritePath,
  listFavoriteFiles,
  addFavorite,
  favoriteFilesPath,
  renameFavoriteFile,
  removeFavorite,
  removeFirstFavoriteOf,
} from './favorite-files';

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'md-redline-favorites-'));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe('favorites store', () => {
  it('lists empty when the file is missing', async () => {
    expect(await listFavoriteFiles(home)).toEqual([]);
  });

  it('adds newest first and moves an existing favorite to the front', async () => {
    await addFavorite(home, '/docs/a.md');
    await addFavorite(home, '/docs/b.md');
    expect(await listFavoriteFiles(home)).toEqual(['/docs/b.md', '/docs/a.md']);
    expect((await addFavorite(home, '/docs/a.md')).paths).toEqual(['/docs/a.md', '/docs/b.md']);
    expect(await listFavoriteFiles(home)).toEqual(['/docs/a.md', '/docs/b.md']);
  });

  it('reports whether an add changed membership', async () => {
    expect((await addFavorite(home, '/d/a.md')).changed).toBe(true);
    await addFavorite(home, '/d/b.md');
    expect((await addFavorite(home, '/d/a.md')).changed).toBe(false);
    expect((await removeFirstFavoriteOf(home, ['/d/x.md'])).changed).toBe(false);
    expect(await removeFirstFavoriteOf(home, ['/d/x.md', '/d/a.md'])).toEqual({
      paths: ['/d/b.md'],
      changed: true,
      removed: '/d/a.md',
    });
  });

  it('remove drops the path and is a no-op when absent', async () => {
    await addFavorite(home, '/docs/a.md');
    await addFavorite(home, '/docs/b.md');
    expect(await removeFavorite(home, '/docs/a.md')).toEqual(['/docs/b.md']);
    expect(await removeFavorite(home, '/docs/missing.md')).toEqual(['/docs/b.md']);
    expect(await listFavoriteFiles(home)).toEqual(['/docs/b.md']);
  });

  it('remove on a missing file does not create it', async () => {
    await removeFavorite(home, '/docs/a.md');
    await expect(stat(favoriteFilesPath(home))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  describe('renameFavoriteFile', () => {
    it('keeps the favorite position under the new path', async () => {
      for (const p of ['/d/a.md', '/d/b.md', '/d/c.md']) await addFavorite(home, p);
      // order: c, b, a
      expect(await renameFavoriteFile(home, '/d/b.md', '/d/z.md')).toEqual([
        '/d/c.md',
        '/d/z.md',
        '/d/a.md',
      ]);
      expect(await listFavoriteFiles(home)).toEqual(['/d/c.md', '/d/z.md', '/d/a.md']);
    });

    it('drops an older entry already at the destination', async () => {
      for (const p of ['/d/a.md', '/d/b.md', '/d/c.md']) await addFavorite(home, p);
      // order: c, b, a; rename c -> a: a's old entry goes, c's slot becomes a
      expect(await renameFavoriteFile(home, '/d/c.md', '/d/a.md')).toEqual(['/d/a.md', '/d/b.md']);
    });

    it('is a no-op when from is not a favorite', async () => {
      await addFavorite(home, '/d/a.md');
      expect(await renameFavoriteFile(home, '/d/nope.md', '/d/a.md')).toEqual(['/d/a.md']);
      expect(await listFavoriteFiles(home)).toEqual(['/d/a.md']);
    });
  });

  it('refuses a new favorite when the list is full, and keeps every favorite', async () => {
    const file = favoriteFilesPath(home);
    await mkdir(join(home, '.md-redline'), { recursive: true });
    const seeded = Array.from({ length: MAX_FAVORITE_FILES }, (_, i) => `/d/${i}.md`);
    await writeFile(file, JSON.stringify({ version: 1, paths: seeded }));
    await expect(addFavorite(home, '/d/new.md')).rejects.toBeInstanceOf(FavoritesFullError);
    expect(await listFavoriteFiles(home)).toEqual(seeded);
    // Adding one already in the full list still moves it to the front.
    const out = (await addFavorite(home, '/d/5.md')).paths;
    expect(out[0]).toBe('/d/5.md');
    expect(out).toHaveLength(MAX_FAVORITE_FILES);
  });

  it('reads empty for a malformed file and leaves it in place', async () => {
    await mkdir(join(home, '.md-redline'), { recursive: true });
    await writeFile(favoriteFilesPath(home), '{not json');
    expect(await listFavoriteFiles(home)).toEqual([]);
    expect(await readFile(favoriteFilesPath(home), 'utf-8')).toBe('{not json');
    await writeFile(favoriteFilesPath(home), JSON.stringify({ version: 2, paths: ['/a.md'] }));
    expect(await listFavoriteFiles(home)).toEqual([]);
  });

  it('quarantines a corrupt file on write and starts from empty', async () => {
    await mkdir(join(home, '.md-redline'), { recursive: true });
    await writeFile(favoriteFilesPath(home), '{not json');
    expect((await addFavorite(home, '/d/a.md')).paths).toEqual(['/d/a.md']);
    const names = await readdir(join(home, '.md-redline'));
    const corrupt = names.filter((n) => n.startsWith('favorite-files.json.corrupt-'));
    expect(corrupt).toHaveLength(1);
    expect(await readFile(join(home, '.md-redline', corrupt[0]), 'utf-8')).toBe('{not json');
    expect(await listFavoriteFiles(home)).toEqual(['/d/a.md']);
  });

  it('refuses a favorite whose file is gone by the time the lock is held', async () => {
    await addFavorite(home, '/d/a.md');
    await expect(addFavorite(home, '/d/b.md', async () => false)).rejects.toBeInstanceOf(
      FavoriteTargetGoneError,
    );
    expect(await listFavoriteFiles(home)).toEqual(['/d/a.md']);
  });

  it('adds when the under-lock check passes', async () => {
    expect((await addFavorite(home, '/d/a.md', async () => true)).paths).toEqual(['/d/a.md']);
  });

  it('removeFirstFavoriteOf removes only the first candidate that is a favorite', async () => {
    await addFavorite(home, '/d/b.md');
    await addFavorite(home, '/d/a.md');
    // a.md now leads to b.md: removing a.md must leave b.md a favorite.
    expect((await removeFirstFavoriteOf(home, ['/d/a.md', '/d/b.md'])).paths).toEqual(['/d/b.md']);
    // A spelling that is not stored falls back to the canonical one.
    expect((await removeFirstFavoriteOf(home, ['/alias/b.md', '/d/b.md'])).paths).toEqual([]);
    // No favorites among the candidates: no change.
    await addFavorite(home, '/d/c.md');
    expect((await removeFirstFavoriteOf(home, ['/x.md', '/y.md'])).paths).toEqual(['/d/c.md']);
  });

  it('keeps every favorite from concurrent calls', async () => {
    const paths = Array.from({ length: 10 }, (_, i) => `/d/${i}.md`);
    await Promise.all(paths.map((p) => addFavorite(home, p)));
    expect([...(await listFavoriteFiles(home))].sort()).toEqual([...paths].sort());
  });

  it('does not touch the preferences file', async () => {
    const prefs = join(home, '.md-redline.json');
    await addFavorite(home, '/d/a.md');
    await expect(stat(prefs)).rejects.toMatchObject({ code: 'ENOENT' });
    await writeFile(prefs, '{"settings":{}}');
    await addFavorite(home, '/d/b.md');
    await removeFavorite(home, '/d/a.md');
    expect(await readFile(prefs, 'utf-8')).toBe('{"settings":{}}');
  });
});

describe('isStorableFavoritePath', () => {
  it('accepts sane paths and refuses the rest', () => {
    expect(isStorableFavoritePath('/a.md')).toBe(true);
    expect(isStorableFavoritePath('')).toBe(false);
    expect(isStorableFavoritePath('/a\0.md')).toBe(false);
    expect(isStorableFavoritePath('/' + 'a'.repeat(4096))).toBe(false);
    expect(isStorableFavoritePath(5)).toBe(false);
  });
});
