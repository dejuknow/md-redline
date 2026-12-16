import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  MAX_PINNED_FILES,
  PinTargetGoneError,
  PinsFullError,
  isStorablePinPath,
  listPinnedFiles,
  pinFile,
  pinnedFilesPath,
  renamePinnedFile,
  unpinFile,
  unpinFirstOf,
} from './pinned-files';

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'md-redline-pins-'));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe('pinned files store', () => {
  it('lists empty when the file is missing', async () => {
    expect(await listPinnedFiles(home)).toEqual([]);
  });

  it('pins newest first and moves an existing pin to the front', async () => {
    await pinFile(home, '/docs/a.md');
    await pinFile(home, '/docs/b.md');
    expect(await listPinnedFiles(home)).toEqual(['/docs/b.md', '/docs/a.md']);
    expect(await pinFile(home, '/docs/a.md')).toEqual(['/docs/a.md', '/docs/b.md']);
    expect(await listPinnedFiles(home)).toEqual(['/docs/a.md', '/docs/b.md']);
  });

  it('unpin removes the path and is a no-op when absent', async () => {
    await pinFile(home, '/docs/a.md');
    await pinFile(home, '/docs/b.md');
    expect(await unpinFile(home, '/docs/a.md')).toEqual(['/docs/b.md']);
    expect(await unpinFile(home, '/docs/missing.md')).toEqual(['/docs/b.md']);
    expect(await listPinnedFiles(home)).toEqual(['/docs/b.md']);
  });

  it('unpin on a missing file does not create it', async () => {
    await unpinFile(home, '/docs/a.md');
    await expect(stat(pinnedFilesPath(home))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  describe('renamePinnedFile', () => {
    it('keeps the pin position under the new path', async () => {
      for (const p of ['/d/a.md', '/d/b.md', '/d/c.md']) await pinFile(home, p);
      // order: c, b, a
      expect(await renamePinnedFile(home, '/d/b.md', '/d/z.md')).toEqual([
        '/d/c.md',
        '/d/z.md',
        '/d/a.md',
      ]);
      expect(await listPinnedFiles(home)).toEqual(['/d/c.md', '/d/z.md', '/d/a.md']);
    });

    it('drops an older entry already at the destination', async () => {
      for (const p of ['/d/a.md', '/d/b.md', '/d/c.md']) await pinFile(home, p);
      // order: c, b, a; rename c -> a: a's old entry goes, c's slot becomes a
      expect(await renamePinnedFile(home, '/d/c.md', '/d/a.md')).toEqual(['/d/a.md', '/d/b.md']);
    });

    it('is a no-op when from is not pinned', async () => {
      await pinFile(home, '/d/a.md');
      expect(await renamePinnedFile(home, '/d/nope.md', '/d/a.md')).toEqual(['/d/a.md']);
      expect(await listPinnedFiles(home)).toEqual(['/d/a.md']);
    });
  });

  it('refuses a new pin when the list is full, and keeps every pin', async () => {
    const file = pinnedFilesPath(home);
    await mkdir(join(home, '.md-redline'), { recursive: true });
    const seeded = Array.from({ length: MAX_PINNED_FILES }, (_, i) => `/d/${i}.md`);
    await writeFile(file, JSON.stringify({ version: 1, paths: seeded }));
    await expect(pinFile(home, '/d/new.md')).rejects.toBeInstanceOf(PinsFullError);
    expect(await listPinnedFiles(home)).toEqual(seeded);
    // Re-pinning one already in the full list still moves it to the front.
    const out = await pinFile(home, '/d/5.md');
    expect(out[0]).toBe('/d/5.md');
    expect(out).toHaveLength(MAX_PINNED_FILES);
  });

  it('reads empty for a malformed file and leaves it in place', async () => {
    await mkdir(join(home, '.md-redline'), { recursive: true });
    await writeFile(pinnedFilesPath(home), '{not json');
    expect(await listPinnedFiles(home)).toEqual([]);
    expect(await readFile(pinnedFilesPath(home), 'utf-8')).toBe('{not json');
    await writeFile(pinnedFilesPath(home), JSON.stringify({ version: 2, paths: ['/a.md'] }));
    expect(await listPinnedFiles(home)).toEqual([]);
  });

  it('quarantines a corrupt file on write and starts from empty', async () => {
    await mkdir(join(home, '.md-redline'), { recursive: true });
    await writeFile(pinnedFilesPath(home), '{not json');
    expect(await pinFile(home, '/d/a.md')).toEqual(['/d/a.md']);
    const names = await readdir(join(home, '.md-redline'));
    const corrupt = names.filter((n) => n.startsWith('pinned-files.json.corrupt-'));
    expect(corrupt).toHaveLength(1);
    expect(await readFile(join(home, '.md-redline', corrupt[0]), 'utf-8')).toBe('{not json');
    expect(await listPinnedFiles(home)).toEqual(['/d/a.md']);
  });

  it('refuses a pin whose file is gone by the time the lock is held', async () => {
    await pinFile(home, '/d/a.md');
    await expect(pinFile(home, '/d/b.md', async () => false)).rejects.toBeInstanceOf(
      PinTargetGoneError,
    );
    expect(await listPinnedFiles(home)).toEqual(['/d/a.md']);
  });

  it('pins when the under-lock check passes', async () => {
    expect(await pinFile(home, '/d/a.md', async () => true)).toEqual(['/d/a.md']);
  });

  it('unpinFirstOf removes only the first candidate that is pinned', async () => {
    await pinFile(home, '/d/b.md');
    await pinFile(home, '/d/a.md');
    // a.md now leads to b.md: unpinning a.md must leave b.md pinned.
    expect(await unpinFirstOf(home, ['/d/a.md', '/d/b.md'])).toEqual(['/d/b.md']);
    // A spelling that is not stored falls back to the canonical one.
    expect(await unpinFirstOf(home, ['/alias/b.md', '/d/b.md'])).toEqual([]);
    // Nothing pinned among the candidates: no change.
    await pinFile(home, '/d/c.md');
    expect(await unpinFirstOf(home, ['/x.md', '/y.md'])).toEqual(['/d/c.md']);
  });

  it('keeps every pin from concurrent calls', async () => {
    const paths = Array.from({ length: 10 }, (_, i) => `/d/${i}.md`);
    await Promise.all(paths.map((p) => pinFile(home, p)));
    expect([...(await listPinnedFiles(home))].sort()).toEqual([...paths].sort());
  });

  it('does not touch the preferences file', async () => {
    const prefs = join(home, '.md-redline.json');
    await pinFile(home, '/d/a.md');
    await expect(stat(prefs)).rejects.toMatchObject({ code: 'ENOENT' });
    await writeFile(prefs, '{"settings":{}}');
    await pinFile(home, '/d/b.md');
    await unpinFile(home, '/d/a.md');
    expect(await readFile(prefs, 'utf-8')).toBe('{"settings":{}}');
  });
});

describe('isStorablePinPath', () => {
  it('accepts sane paths and refuses the rest', () => {
    expect(isStorablePinPath('/a.md')).toBe(true);
    expect(isStorablePinPath('')).toBe(false);
    expect(isStorablePinPath('/a\0.md')).toBe(false);
    expect(isStorablePinPath('/' + 'a'.repeat(4096))).toBe(false);
    expect(isStorablePinPath(5)).toBe(false);
  });
});
