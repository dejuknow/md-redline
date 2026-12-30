// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const save = vi.fn<(patch: unknown) => Promise<boolean>>(() => Promise.resolve(true));
// What the preferences read resolves to. Each test sets it before mounting.
let readPrefs: () => Promise<{ recentFiles?: unknown }> = () => Promise.resolve({});
vi.mock('../lib/preferences-client', () => ({
  fetchPreferences: () => readPrefs(),
  savePreferencesToDisk: (patch: unknown) => save(patch),
}));

import { useRecentFiles, type RecentFile } from './useRecentFiles';

describe('useRecentFiles', () => {
  beforeEach(() => {
    save.mockReset();
    save.mockImplementation(() => Promise.resolve(true));
    readPrefs = () => Promise.resolve({});
  });

  /** Lets the read land and each finished save hand over to the next. */
  const settle = () => act(async () => {});

  /** Mounts the hook with the saved list already read. */
  async function mount() {
    const hook = renderHook(() => useRecentFiles());
    await settle();
    return hook;
  }

  it('adds a batch in one update and one save, the first one newest', async () => {
    const { result } = await mount();
    act(() => result.current.addRecentFile('/docs/c.md'));
    await settle();
    save.mockClear();
    act(() => result.current.addRecentFiles(['/docs/a.md', '/docs/b.md', '/docs/c.md']));
    expect(result.current.recentFiles.map((f) => f.path)).toEqual([
      '/docs/a.md',
      '/docs/b.md',
      '/docs/c.md',
    ]);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith({ recentFiles: result.current.recentFiles });
  });

  it('ignores an empty batch', async () => {
    const { result } = await mount();
    act(() => result.current.addRecentFiles([]));
    expect(result.current.recentFiles).toEqual([]);
    expect(save).not.toHaveBeenCalled();
  });

  it('removes one file and saves the rest', async () => {
    const { result } = await mount();
    act(() => result.current.addRecentFiles(['/docs/a.md', '/docs/b.md', '/docs/c.md']));
    await settle();
    save.mockClear();
    act(() => result.current.removeRecentFile('/docs/b.md'));
    expect(result.current.recentFiles.map((f) => f.path)).toEqual(['/docs/a.md', '/docs/c.md']);
    expect(save).toHaveBeenCalledWith({ recentFiles: result.current.recentFiles });
  });

  it('puts a removed file back in its place', async () => {
    const { result } = await mount();
    const paths = () => result.current.recentFiles.map((f) => f.path);
    act(() => result.current.addRecentFiles(['/docs/a.md', '/docs/b.md', '/docs/c.md']));
    for (const path of ['/docs/a.md', '/docs/b.md', '/docs/c.md']) {
      let before: RecentFile[] | null = null;
      act(() => {
        before = result.current.removeRecentFile(path);
      });
      expect(paths()).not.toContain(path);
      act(() => result.current.restoreRecentFile(path, before!));
      expect(paths()).toEqual(['/docs/a.md', '/docs/b.md', '/docs/c.md']);
    }
    await settle();
    expect(save).toHaveBeenLastCalledWith({ recentFiles: result.current.recentFiles });
  });

  it('puts it back under what was opened since, and leaves one opened again on top', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { result } = await mount();
      const paths = () => result.current.recentFiles.map((f) => f.path);
      act(() => result.current.addRecentFiles(['/docs/a.md', '/docs/b.md', '/docs/c.md']));
      let before: RecentFile[] | null = null;
      act(() => {
        before = result.current.removeRecentFile('/docs/b.md');
      });
      // The file it was under goes to the top, which says nothing of b's place.
      vi.setSystemTime(Date.now() + 1000);
      act(() => result.current.addRecentFile('/docs/a.md'));
      act(() => result.current.addRecentFile('/docs/new.md'));
      act(() => result.current.restoreRecentFile('/docs/b.md', before!));
      expect(paths()).toEqual(['/docs/new.md', '/docs/a.md', '/docs/b.md', '/docs/c.md']);

      act(() => {
        before = result.current.removeRecentFile('/docs/c.md');
      });
      act(() => result.current.addRecentFile('/docs/c.md'));
      act(() => result.current.restoreRecentFile('/docs/c.md', before!));
      expect(paths()).toEqual(['/docs/c.md', '/docs/new.md', '/docs/a.md', '/docs/b.md']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores removing a file that is not in the list', async () => {
    const { result } = await mount();
    act(() => result.current.addRecentFile('/docs/a.md'));
    save.mockClear();
    act(() => {
      expect(result.current.removeRecentFile('/docs/zzz.md')).toBeNull();
    });
    expect(result.current.recentFiles.map((f) => f.path)).toEqual(['/docs/a.md']);
    expect(save).not.toHaveBeenCalled();
  });

  it('clear hands back what it removed, and restore puts it back', async () => {
    const { result } = await mount();
    act(() => result.current.addRecentFiles(['/docs/a.md', '/docs/b.md']));
    await settle();
    const before = result.current.recentFiles;
    let removed: typeof before = [];
    act(() => {
      removed = result.current.clearRecentFiles();
    });
    expect(removed).toEqual(before);
    expect(result.current.recentFiles).toEqual([]);
    await settle();
    expect(save).toHaveBeenLastCalledWith({ recentFiles: [] });

    act(() => result.current.restoreRecentFiles(removed));
    await settle();
    expect(result.current.recentFiles).toEqual(before);
    expect(save).toHaveBeenLastCalledWith({ recentFiles: before });
  });

  it('restore keeps files opened since the clear, newest first', async () => {
    const { result } = await mount();
    act(() => result.current.addRecentFiles(['/docs/a.md', '/docs/b.md']));
    let removed: ReturnType<typeof result.current.clearRecentFiles> = [];
    act(() => {
      removed = result.current.clearRecentFiles();
    });
    act(() => result.current.addRecentFile('/docs/b.md'));
    act(() => result.current.restoreRecentFiles(removed));
    expect(result.current.recentFiles.map((f) => f.path)).toEqual(['/docs/b.md', '/docs/a.md']);
  });

  it('a clear in the same tick as an add hands Undo the added file too', async () => {
    const { result } = await mount();
    let removed: ReturnType<typeof result.current.clearRecentFiles> = [];
    act(() => {
      result.current.addRecentFile('/docs/a.md');
      removed = result.current.clearRecentFiles();
    });
    expect(removed.map((f) => f.path)).toEqual(['/docs/a.md']);
  });

  it('sends one save at a time, and the newest list last', async () => {
    let finishFirst: (ok: boolean) => void = () => {};
    save.mockImplementationOnce(() => new Promise((r) => (finishFirst = r)));
    const { result } = await mount();
    act(() => result.current.addRecentFiles(['/docs/a.md', '/docs/b.md']));
    act(() => result.current.removeRecentFile('/docs/a.md'));
    act(() => result.current.removeRecentFile('/docs/b.md'));
    // The first save is still open, so nothing else went out yet.
    expect(save).toHaveBeenCalledTimes(1);
    await act(async () => finishFirst(true));
    // Only the newest waiting list follows; the one in between is skipped.
    expect(save).toHaveBeenCalledTimes(2);
    expect(save).toHaveBeenLastCalledWith({ recentFiles: [] });
  });

  it('replays a file opened before the saved list loads over that list', async () => {
    let finishRead: (prefs: { recentFiles?: unknown }) => void = () => {};
    readPrefs = () => new Promise((r) => (finishRead = r));
    const { result } = renderHook(() => useRecentFiles());
    act(() => result.current.addRecentFile('/docs/c.md'));
    // Shown at once, but nothing is saved over the list on disk yet.
    expect(result.current.recentFiles.map((f) => f.path)).toEqual(['/docs/c.md']);
    expect(save).not.toHaveBeenCalled();

    const saved = ['/docs/a.md', '/docs/b.md'].map((path) => ({
      path,
      name: path.slice(6),
      openedAt: '2026-11-01T00:00:00.000Z',
    }));
    await act(async () => finishRead({ recentFiles: saved }));
    expect(result.current.recentFiles.map((f) => f.path)).toEqual([
      '/docs/c.md',
      '/docs/a.md',
      '/docs/b.md',
    ]);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith({ recentFiles: result.current.recentFiles });
  });

  it('saves nothing when the list loads with no changes made before it', async () => {
    readPrefs = () =>
      Promise.resolve({
        recentFiles: [{ path: '/docs/a.md', name: 'a.md', openedAt: '2026-11-01T00:00:00.000Z' }],
      });
    const { result } = await mount();
    expect(result.current.recentFiles.map((f) => f.path)).toEqual(['/docs/a.md']);
    expect(save).not.toHaveBeenCalled();
  });

  it('renames a recent file in place, keeping its position and time', async () => {
    const saved = ['/docs/a.md', '/docs/b.md', '/docs/c.md'].map((path, i) => ({
      path,
      name: path.slice(6),
      openedAt: `2026-11-0${i + 1}T00:00:00.000Z`,
    }));
    readPrefs = () => Promise.resolve({ recentFiles: saved });
    const { result } = await mount();
    act(() => result.current.renameRecentFile('/docs/b.md', '/docs/renamed.md'));
    expect(result.current.recentFiles).toEqual([
      saved[0],
      { path: '/docs/renamed.md', name: 'renamed.md', openedAt: saved[1].openedAt },
      saved[2],
    ]);
    expect(save).toHaveBeenCalledWith({ recentFiles: result.current.recentFiles });
  });

  it('drops a stale entry already under the new name, keeping the renamed one in place', async () => {
    const saved = ['/docs/a.md', '/docs/b.md', '/docs/c.md'].map((path, i) => ({
      path,
      name: path.slice(6),
      openedAt: `2026-11-0${i + 1}T00:00:00.000Z`,
    }));
    readPrefs = () => Promise.resolve({ recentFiles: saved });
    const { result } = await mount();
    act(() => result.current.renameRecentFile('/docs/c.md', '/docs/a.md'));
    expect(result.current.recentFiles).toEqual([
      saved[1],
      { path: '/docs/a.md', name: 'a.md', openedAt: saved[2].openedAt },
    ]);
  });

  it('ignores a rename of a file that is not in the list', async () => {
    const { result } = await mount();
    act(() => result.current.addRecentFile('/docs/a.md'));
    await settle();
    save.mockClear();
    act(() => result.current.renameRecentFile('/docs/zzz.md', '/docs/y.md'));
    expect(result.current.recentFiles.map((f) => f.path)).toEqual(['/docs/a.md']);
    expect(save).not.toHaveBeenCalled();
  });

  describe('trimming', () => {
    const entries = (n: number, prefix: string) =>
      Array.from({ length: n }, (_, i) => ({
        path: `/docs/${prefix}${i}.md`,
        name: `${prefix}${i}.md`,
        openedAt: '2026-11-01T00:00:00.000Z',
      }));

    it('without isFavorite keeps the newest 10', async () => {
      const { result } = await mount();
      act(() => result.current.addRecentFiles(entries(15, 'f').map((f) => f.path)));
      expect(result.current.recentFiles).toHaveLength(10);
      expect(result.current.recentFiles[0].path).toBe('/docs/f0.md');
    });

    it('adding many favorites never evicts the 10 newest non-favorite entries', async () => {
      const favoritePaths = entries(15, 'fav').map((f) => f.path);
      const favorited = new Set(favoritePaths);
      const nonFavoritePaths = entries(10, 'u').map((f) => f.path);
      const { result } = renderHook(() => useRecentFiles({ isFavorite: (p) => favorited.has(p) }));
      await settle();
      act(() => result.current.addRecentFiles(nonFavoritePaths));
      for (const p of favoritePaths) act(() => result.current.addRecentFile(p));
      const paths = result.current.recentFiles.map((f) => f.path);
      for (const p of nonFavoritePaths) expect(paths).toContain(p);
      for (const p of favoritePaths) expect(paths).toContain(p);
      expect(paths).toHaveLength(25);
    });

    it('caps the non-favorite entries at 10 shown plus 5 spare when some are favorited', async () => {
      const favorited = new Set(['/docs/f3.md']);
      const { result } = renderHook(() => useRecentFiles({ isFavorite: (p) => favorited.has(p) }));
      await settle();
      act(() => result.current.addRecentFiles(entries(25, 'f').map((f) => f.path)));
      const paths = result.current.recentFiles.map((f) => f.path);
      expect(paths.filter((p) => !favorited.has(p))).toHaveLength(15);
      expect(paths).toContain('/docs/f3.md');
    });

    it('favoritesLoaded=false keeps up to 115 entries and drops none below that', async () => {
      const { result } = renderHook(() =>
        useRecentFiles({ isFavorite: () => false, favoritesLoaded: false }),
      );
      await settle();
      act(() => result.current.addRecentFiles(entries(30, 'f').map((f) => f.path)));
      expect(result.current.recentFiles).toHaveLength(30);
      act(() => result.current.addRecentFiles(entries(150, 'g').map((f) => f.path)));
      expect(result.current.recentFiles).toHaveLength(115);
      expect(result.current.recentFiles[0].path).toBe('/docs/g0.md');
    });

    it('once favorites are loaded the same list trims to the non-favorite cap', async () => {
      let loaded = false;
      const { result, rerender } = renderHook(() =>
        useRecentFiles({ isFavorite: () => false, favoritesLoaded: loaded }),
      );
      await settle();
      act(() => result.current.addRecentFiles(entries(30, 'f').map((f) => f.path)));
      expect(result.current.recentFiles).toHaveLength(30);
      loaded = true;
      rerender();
      act(() => result.current.addRecentFile('/docs/new.md'));
      expect(result.current.recentFiles).toHaveLength(15);
    });
  });

  describe('clear with favorites', () => {
    it('keeps favorite entries and returns only the non-favorite ones', async () => {
      const favorited = new Set(['/docs/b.md']);
      const { result } = renderHook(() => useRecentFiles({ isFavorite: (p) => favorited.has(p) }));
      await settle();
      act(() => result.current.addRecentFiles(['/docs/a.md', '/docs/b.md', '/docs/c.md']));
      let removed: { path: string }[] = [];
      act(() => {
        removed = result.current.clearRecentFiles();
      });
      expect(removed.map((f) => f.path)).toEqual(['/docs/a.md', '/docs/c.md']);
      expect(result.current.recentFiles.map((f) => f.path)).toEqual(['/docs/b.md']);
    });

    it('clears everything while favorites are not loaded', async () => {
      const { result } = renderHook(() =>
        useRecentFiles({ isFavorite: () => true, favoritesLoaded: false }),
      );
      await settle();
      act(() => result.current.addRecentFiles(['/docs/a.md', '/docs/b.md']));
      let removed: { path: string }[] = [];
      act(() => {
        removed = result.current.clearRecentFiles();
      });
      expect(removed).toHaveLength(2);
      expect(result.current.recentFiles).toEqual([]);
    });
  });

  describe('bringRecentToFront', () => {
    it('moves an existing entry to the front keeping its openedAt', async () => {
      const old = '2026-11-01T00:00:00.000Z';
      readPrefs = () =>
        Promise.resolve({
          recentFiles: [
            { path: '/docs/a.md', name: 'a.md', openedAt: '2026-12-01T00:00:00.000Z' },
            { path: '/docs/b.md', name: 'b.md', openedAt: old },
          ],
        });
      const { result } = await mount();
      act(() => result.current.bringRecentToFront('/docs/b.md'));
      expect(result.current.recentFiles.map((f) => f.path)).toEqual(['/docs/b.md', '/docs/a.md']);
      expect(result.current.recentFiles[0].openedAt).toBe(old);
    });

    it('adds a new entry with openedAt now when absent', async () => {
      const { result } = await mount();
      act(() => result.current.addRecentFile('/docs/a.md'));
      const before = Date.now();
      act(() => result.current.bringRecentToFront('/docs/z.md'));
      const [first, second] = result.current.recentFiles;
      expect(first).toMatchObject({ path: '/docs/z.md', name: 'z.md' });
      expect(Date.parse(first.openedAt)).toBeGreaterThanOrEqual(before);
      expect(second.path).toBe('/docs/a.md');
    });
  });
});
