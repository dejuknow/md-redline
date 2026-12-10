import { describe, it, expect, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

// A volume without hard links whose close of the claimed file fails: the
// claim must not be left behind. Only `link` and `open` are replaced, so the
// rest of the file system is real.
vi.mock('fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs/promises')>();
  const fail = (code: string) => Object.assign(new Error(`${code}: simulated`), { code });
  return {
    ...real,
    link: async () => {
      throw fail('EXDEV');
    },
    open: async (...args: Parameters<typeof real.open>) => {
      const fh = await real.open(...args);
      return {
        close: async () => {
          await fh.close();
          throw fail('EIO');
        },
      };
    },
  };
});

const { trashFile, TrashError } = await import('./trash');

describe('test trash claim on a volume without hard links', () => {
  it('removes the claimed name when closing it fails', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mdr-trash-claim-'));
    try {
      const bin = join(root, 'bin');
      await mkdir(bin);
      const src = join(root, 'a.md');
      await writeFile(src, 'keep me');
      await expect(
        trashFile(src, {
          execFileImpl: (() => {
            throw new Error('never spawned');
          }) as never,
          platformName: 'linux',
          exists: async () => true,
          testTrashDir: bin,
        }),
      ).rejects.toBeInstanceOf(TrashError);
      expect(await readdir(bin)).toEqual([]);
      expect(await readFile(src, 'utf8')).toBe('keep me');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
