import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'fs';
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { basename, join } from 'path';

// What a drive without hard links does that no temp folder here will: Windows
// ignores a rename that only changes capitals, one fails, or goes through and
// still answers with an error, and a stick pulled out fails the close of the
// claimed name. The rest of the file system is real.
const drive = vi.hoisted(() => ({
  rename: 'works' as 'works' | 'is ignored' | 'fails' | 'goes through and fails',
  failsClose: false,
}));
vi.mock('fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs/promises')>();
  const eio = () => Object.assign(new Error('EIO: simulated'), { code: 'EIO' });
  return {
    ...real,
    rename: async (from: string, to: string) => {
      const ours = basename(from) === 'plan.md';
      if (!ours || !/ignored|^fails/.test(drive.rename)) await real.rename(from, to);
      if (ours && /fails/.test(drive.rename)) throw eio();
    },
    open: async (...args: Parameters<typeof real.open>) => {
      const fh = await real.open(...args);
      if (!drive.failsClose || basename(String(args[0])) !== 'new.md') return fh;
      return {
        close: async () => {
          await fh.close();
          throw eio();
        },
      };
    },
  };
});

const { createAppFull } = await import('./index');

describe('renaming on a drive without hard links', () => {
  let root: string;
  let home: string;

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'mdr-no-links-')));
    home = await realpath(await mkdtemp(join(tmpdir(), 'mdr-no-links-home-')));
    await writeFile(
      join(home, '.md-redline.json'),
      JSON.stringify({ settings: { enableEditMode: true } }),
    );
    await writeFile(join(root, 'plan.md'), 'keep me');
  });

  afterEach(async () => {
    drive.rename = 'works';
    drive.failsClose = false;
    for (const dir of [root, home]) await rm(dir, { recursive: true, force: true });
  });

  async function renamePlan(name: string) {
    const { app } = createAppFull({
      cwd: root,
      homeDir: home,
      platformName: 'linux',
      fileActionSeams: {
        trash: async () => undefined,
        linkImpl: async () => {
          throw Object.assign(new Error('EISDIR: simulated'), { code: 'EISDIR' });
        },
      },
    });
    const res = await app.request('http://localhost/api/files/rename', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: join(root, 'plan.md'), name }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  it('says so when the drive will not change only the capitals', async (ctx) => {
    // Needs a temp folder that ignores case, as Linux's does not.
    if (!existsSync(join(root, 'PLAN.md'))) ctx.skip();
    drive.rename = 'is ignored';
    expect(await renamePlan('Plan')).toEqual({
      status: 400,
      body: {
        error:
          "This drive can't change only the capitals or accents of a name. Rename the file to something else first.",
        code: 'BAD_NAME',
      },
    });
    expect(await readdir(root)).toEqual(['plan.md']);
    expect(await readFile(join(root, 'plan.md'), 'utf8')).toBe('keep me');
  });

  it('gives the new name up when claiming it fails half way', async () => {
    drive.failsClose = true;
    expect((await renamePlan('new')).status).toBe(503);
    expect(await readdir(root)).toEqual(['plan.md']);
  });

  it('gives the new name up when the rename fails', async () => {
    drive.rename = 'fails';
    expect((await renamePlan('new')).status).toBe(503);
    expect(await readdir(root)).toEqual(['plan.md']);
    expect(await readFile(join(root, 'plan.md'), 'utf8')).toBe('keep me');
  });

  it('never deletes a document that did move, not even an empty one', async () => {
    await writeFile(join(root, 'plan.md'), '');
    drive.rename = 'goes through and fails';
    // Not a refusal: the page then looks at the folder to see what happened.
    expect((await renamePlan('new')).status).toBe(503);
    expect(await readdir(root)).toEqual(['new.md']);
  });
});
