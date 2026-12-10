import { describe, it, expect } from 'vitest';
import { mkdtemp, writeFile, readdir, rm, lstat } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { trashFile, TrashError, TrashUnavailableError, type TrashDeps } from './trash';

interface Call {
  file: string;
  args: string[];
  options: unknown;
}

function makeDeps(opts: {
  platformName: NodeJS.Platform;
  error?: Error | null;
  existsMap?: Record<string, boolean>;
  existsAfter?: boolean;
}) {
  const calls: Call[] = [];
  let spawned = false;
  const execFileImpl = ((file: string, args: string[], options: unknown, cb: unknown) => {
    spawned = true;
    calls.push({ file, args, options });
    (cb as (err: Error | null) => void)(opts.error ?? null);
    return {} as never;
  }) as unknown as TrashDeps['execFileImpl'];
  const deps: TrashDeps = {
    execFileImpl,
    platformName: opts.platformName,
    exists: async (p) => {
      if (opts.existsMap && p in opts.existsMap) return opts.existsMap[p];
      // The target path: still there only if the test says so, after the spawn.
      return spawned ? (opts.existsAfter ?? false) : true;
    },
  };
  return { deps, calls };
}

describe('trashFile', () => {
  it('uses /usr/bin/trash -s on macOS when it exists', async () => {
    const { deps, calls } = makeDeps({
      platformName: 'darwin',
      existsMap: { '/usr/bin/trash': true },
    });
    await trashFile('/x/a.md', deps);
    expect(calls).toHaveLength(1);
    expect(calls[0].file).toBe('/usr/bin/trash');
    expect(calls[0].args).toEqual(['-s', '/x/a.md']);
  });

  it('falls back to osascript JXA on macOS without /usr/bin/trash', async () => {
    const { deps, calls } = makeDeps({
      platformName: 'darwin',
      existsMap: { '/usr/bin/trash': false },
    });
    await trashFile('/x/a.md', deps);
    expect(calls[0].file).toBe('osascript');
    expect(calls[0].args.slice(0, 3)).toEqual(['-l', 'JavaScript', '-e']);
    expect(calls[0].args[calls[0].args.length - 1]).toBe('/x/a.md');
    expect(calls[0].args[3]).not.toContain('/x/a.md');
  });

  it('refuses on win32 without spawning', async () => {
    const { deps, calls } = makeDeps({ platformName: 'win32' });
    const err = await trashFile('C:\\a.md', deps).catch((e) => e);
    expect(err).toBeInstanceOf(TrashUnavailableError);
    expect(err).toBeInstanceOf(TrashError);
    expect(calls).toHaveLength(0);
  });

  it('refuses on other platforms without spawning', async () => {
    const { deps, calls } = makeDeps({ platformName: 'freebsd' });
    await expect(trashFile('/x/a.md', deps)).rejects.toBeInstanceOf(TrashUnavailableError);
    expect(calls).toHaveLength(0);
  });

  it('uses gio trash on linux, never --force', async () => {
    const { deps, calls } = makeDeps({ platformName: 'linux' });
    await trashFile('/x/a.md', deps);
    expect(calls[0].file).toBe('gio');
    expect(calls[0].args).toEqual(['trash', '/x/a.md']);
    expect(calls[0].args).not.toContain('--force');
  });

  it('rejects TrashError when the command fails', async () => {
    const { deps } = makeDeps({ platformName: 'linux', error: new Error('boom') });
    await expect(trashFile('/x/a.md', deps)).rejects.toBeInstanceOf(TrashError);
  });

  it('rejects TrashError when the file is still there after success', async () => {
    const { deps } = makeDeps({ platformName: 'linux', existsAfter: true });
    await expect(trashFile('/x/a.md', deps)).rejects.toBeInstanceOf(TrashError);
  });

  describe('testTrashDir', () => {
    it('renames into the folder with a numeric suffix when the name is taken, on any platform', async () => {
      const root = await mkdtemp(join(tmpdir(), 'mdr-trash-'));
      try {
        const bin = join(root, 'bin');
        const { mkdir } = await import('fs/promises');
        await mkdir(bin);
        await writeFile(join(bin, 'a.md'), 'old');
        await writeFile(join(bin, 'a 2.md'), 'old2');
        const src = join(root, 'a.md');
        await writeFile(src, 'new');
        const { deps, calls } = makeDeps({ platformName: 'win32' });
        deps.testTrashDir = bin;
        deps.exists = async (p) =>
          lstat(p).then(
            () => true,
            () => false,
          );
        await trashFile(src, deps);
        expect(calls).toHaveLength(0);
        expect((await readdir(bin)).sort()).toEqual(['a 2.md', 'a 3.md', 'a.md']);
        expect(await deps.exists(src)).toBe(false);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    it('never lets two trashes of the same name overwrite each other', async () => {
      const root = await mkdtemp(join(tmpdir(), 'mdr-trash-'));
      try {
        const { mkdir, readFile } = await import('fs/promises');
        const bin = join(root, 'bin');
        await mkdir(bin);
        const sources: string[] = [];
        for (let i = 0; i < 6; i++) {
          const dir = join(root, `d${i}`);
          await mkdir(dir);
          const src = join(dir, 'a.md');
          await writeFile(src, `content ${i}`);
          sources.push(src);
        }
        const { deps } = makeDeps({ platformName: 'win32' });
        deps.testTrashDir = bin;
        await Promise.all(sources.map((src) => trashFile(src, deps)));
        const names = await readdir(bin);
        expect(names).toHaveLength(6);
        const contents = await Promise.all(names.map((n) => readFile(join(bin, n), 'utf8')));
        expect(contents.sort()).toEqual(sources.map((_, i) => `content ${i}`).sort());
        for (const src of sources) {
          await expect(lstat(src)).rejects.toThrow();
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  });
});
