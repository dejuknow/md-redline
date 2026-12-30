import { execFile } from 'child_process';
import { existsSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'fs';
import { chmod, link, mkdir, mkdtemp, rename, rm, unlink, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { promisify } from 'util';
import { basename, dirname, join, resolve } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  NoRecycleBinError,
  TrashChangedError,
  TrashError,
  TrashStrayError,
  trashFile,
  type TrashDeps,
} from './trash';
import { recycleFile } from './recycle-bin';

let root: string;
let bin: string;
let file: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'mdr-recycle-'));
  bin = join(root, 'bin');
  await mkdir(bin);
  await mkdir(join(root, 'docs'));
  file = join(root, 'docs', "it's $5 [a].md");
  await writeFile(file, 'keep me');
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const exists = async (path: string) => existsSync(path);
const docs = () => readdirSync(join(root, 'docs')).sort();

interface Call {
  file: string;
  args: string[];
  options: { env: Record<string, string>; windowsHide?: boolean; timeout?: number };
}

/** A Windows that does `act` when asked to recycle, and says what it returns. */
function windows(act: (path: string) => Promise<string>, error: Error | null = null) {
  const calls: Call[] = [];
  const execFileImpl = ((name: string, args: string[], options: Call['options'], cb: unknown) => {
    calls.push({ file: name, args, options });
    void act(options.env.MDR_RECYCLE_PATH).then((said) =>
      (cb as (err: Error | null, stdout: string) => void)(error, said),
    );
    return {} as never;
  }) as unknown as TrashDeps['execFileImpl'];
  const deps: TrashDeps = { execFileImpl, platformName: 'win32', exists };
  return { calls, deps };
}

const inBin = () => join(bin, '$RABC123.md');
/** What the bin writes beside a file it took: where it was, and when. */
function record(from: string, version = 2n) {
  const head = Buffer.alloc(version === 1n ? 24 : 28);
  head.writeBigUInt64LE(version, 0);
  if (version === 1n) return Buffer.concat([head, Buffer.from(from.padEnd(260, '\0'), 'utf16le')]);
  head.writeUInt32LE(from.length + 1, 24);
  return Buffer.concat([head, Buffer.from(`${from}\0`, 'utf16le')]);
}
const itsRecord = () => join(bin, '$IABC123.md');
const recycles = async (path: string) => {
  await rename(path, inBin());
  await writeFile(itsRecord(), record(path));
  return `mdr-recycle recycled ${inBin()}\r\n`;
};

describe('the Recycle Bin', () => {
  it('takes the file, and leaves nothing beside it', async () => {
    const { deps, calls } = windows(recycles);
    await trashFile(file, deps);
    expect(docs()).toEqual([]);
    expect(readFileSync(inBin(), 'utf8')).toBe('keep me');
    expect(calls).toHaveLength(1);
    // By its full path: a bare name is looked for in the current folder first.
    expect(calls[0].file).toMatch(/^[A-Z]:\\.*\\System32\\.*\\powershell\.exe$/i);
    // No window flashes up, and the path is never part of the script.
    expect(calls[0].options.windowsHide).toBe(true);
    expect(calls[0].options.env.MDR_RECYCLE_PATH).toBe(file);
    expect(calls[0].args.join(' ')).not.toContain(basename(file));
    expect(calls[0].args.join(' ')).not.toContain('.mdr-recycle-');
  });

  it('is told which file only while a second name for it exists', async () => {
    let beside: string[] = [];
    const { deps } = windows(async (path) => {
      beside = readdirSync(dirname(path)).filter((name) => name !== basename(path));
      return recycles(path);
    });
    await trashFile(file, deps);
    expect(beside).toHaveLength(1);
    // Hidden, and not Markdown: no listing here shows it.
    expect(beside[0]).toMatch(/^\.mdr-recycle-[0-9a-f]{12}\.tmp$/);
  });

  // What Windows does with a file bigger than the bin's limit.
  it('puts the file back when Windows deleted it for good', async () => {
    for (const said of [
      'mdr-recycle failed perform 0x00000000\r\n',
      `mdr-recycle recycled ${inBin()}\r\n`,
      '',
    ]) {
      const { deps } = windows(async (path) => {
        await unlink(path);
        return said;
      });
      await expect(trashFile(file, deps)).rejects.toBeInstanceOf(TrashError);
      expect(docs()).toEqual([basename(file)]);
      expect(readFileSync(file, 'utf8')).toBe('keep me');
    }
  });

  it('takes the older kind of record, and one that spells the path another way', async () => {
    for (const [from, version] of [
      [file.toUpperCase(), 1n],
      ['C:\\DOCS\\ITS~1.MD', 2n],
    ] as const) {
      await writeFile(file, 'keep me');
      const { deps } = windows(async (path) => {
        await rename(path, inBin());
        await writeFile(itsRecord(), record(from, version));
        return `mdr-recycle recycled ${inBin()}\r\n`;
      });
      await trashFile(file, deps);
      expect(docs()).toEqual([]);
    }
  });

  // Explorer restores a file by its record, so without one it is not in the bin.
  it('puts the file back when the bin has no whole record of it', async () => {
    // A path cut short, one that never ends, and an older record without its whole field.
    const short = record(file).subarray(0, 40);
    const endless = record(file).fill('x', record(file).length - 2);
    const older = record(file, 1n).subarray(0, 24 + 2 * (file.length + 1));
    for (const kept of [null, Buffer.alloc(0), Buffer.alloc(600), short, endless, older]) {
      const { deps } = windows(async (path) => {
        await rename(path, inBin());
        await rm(itsRecord(), { force: true });
        if (kept) await writeFile(itsRecord(), kept);
        return `mdr-recycle recycled ${inBin()}\r\n`;
      });
      await expect(trashFile(file, deps)).rejects.toBeInstanceOf(TrashError);
      expect(readFileSync(file, 'utf8')).toBe('keep me');
      expect(docs()).toEqual([basename(file)]);
    }
  });

  it('does not take another file in the bin for this one', async () => {
    await writeFile(inBin(), 'keep me');
    await writeFile(itsRecord(), record('/elsewhere/other.md'));
    const { deps } = windows(async (path) => {
      await unlink(path);
      return `mdr-recycle recycled ${inBin()}\r\n`;
    });
    await expect(trashFile(file, deps)).rejects.toBeInstanceOf(TrashError);
    expect(readFileSync(file, 'utf8')).toBe('keep me');
  });

  it('does not take a folder in the bin for the file', async () => {
    await mkdir(inBin());
    await writeFile(itsRecord(), record(file));
    const { deps } = windows(async (path) => {
      await unlink(path);
      return `mdr-recycle recycled ${inBin()}\r\n`;
    });
    await expect(trashFile(file, deps)).rejects.toBeInstanceOf(TrashError);
    expect(readFileSync(file, 'utf8')).toBe('keep me');
  });

  it('goes by the record the bin keeps, when another version went into it', async () => {
    const { deps } = windows(async (path) => {
      // Saved in the last instant: Windows took that one.
      await writeFile(inBin(), 'newer');
      await unlink(path);
      await writeFile(itsRecord(), record(path));
      return `mdr-recycle recycled ${inBin()}\r\n`;
    });
    await trashFile(file, deps);
    expect(docs()).toEqual([]);
    expect(readFileSync(inBin(), 'utf8')).toBe('newer');
  });

  it('starts PowerShell without the module folders of another one', async () => {
    const before = process.env.PSModulePath;
    process.env.PSModulePath = 'C:\\Program Files\\PowerShell\\7\\Modules';
    try {
      const { calls, deps } = windows(recycles);
      await trashFile(file, deps);
      const names = Object.keys(calls[0].options.env).map((name) => name.toLowerCase());
      expect(names).toContain('path');
      expect(names).not.toContain('psmodulepath');
    } finally {
      if (before === undefined) delete process.env.PSModulePath;
      else process.env.PSModulePath = before;
    }
  });

  it('leaves the file alone on a drive with no bin', async () => {
    // Asked whether to delete for good, the script says so and ends itself.
    for (const [said, error] of [
      ['refused', null],
      ['asked', new Error('Command failed')],
    ] as const) {
      const { deps } = windows(async () => `mdr-recycle ${said}\r\n`, error);
      await expect(trashFile(file, deps)).rejects.toBeInstanceOf(NoRecycleBinError);
      expect(docs()).toEqual([basename(file)]);
    }
  });

  it('leaves the file alone when the script fails or does not answer', async () => {
    const { deps } = windows(async () => '', new Error('Command failed: powershell\nlong script'));
    const err = await trashFile(file, deps).catch((e: Error) => e);
    expect(err).toBeInstanceOf(TrashError);
    expect(err).not.toBeInstanceOf(NoRecycleBinError);
    expect((err as Error).message).not.toContain('long script');
    expect(docs()).toEqual([basename(file)]);
  });

  it('puts the file beside one that took its name meanwhile', async () => {
    const { deps } = windows(async (path) => {
      await unlink(path);
      await writeFile(path, 'someone else');
      return 'mdr-recycle failed perform 0x00000000\r\n';
    });
    const err = await trashFile(file, deps).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TrashStrayError);
    expect((err as TrashStrayError).at).toBe(join(root, 'docs', "it's $5 [a] 2.md"));
    expect(docs()).toEqual(["it's $5 [a] 2.md", "it's $5 [a].md"]);
    expect(readFileSync(file, 'utf8')).toBe('someone else');
    expect(readFileSync(join(root, 'docs', "it's $5 [a] 2.md"), 'utf8')).toBe('keep me');
  });

  it('keeps the text when it can not tell what a script that ended itself did', async () => {
    // Moved, ended before it could say so, and something took the old path since.
    const { deps } = windows(async (path) => {
      await rename(path, inBin());
      await writeFile(path, 'someone else');
      return 'mdr-recycle asked\r\n';
    }, new Error('Command failed'));
    const err = await trashFile(file, deps).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TrashStrayError);
    expect(readFileSync(file, 'utf8')).toBe('someone else');
    expect(readFileSync((err as TrashStrayError).at!, 'utf8')).toBe('keep me');
  });

  it('leaves a version saved meanwhile alone, and keeps no older one beside it', async () => {
    const { deps } = windows(async (path) => {
      // As an editor saves: a new file over the old one.
      await writeFile(`${path}.new`, 'newer');
      await rename(`${path}.new`, path);
      return 'mdr-recycle changed\r\n';
    });
    await expect(trashFile(file, deps)).rejects.toBeInstanceOf(TrashChangedError);
    expect(docs()).toEqual([basename(file)]);
    expect(readFileSync(file, 'utf8')).toBe('newer');
  });

  it('does not bring back a file renamed meanwhile', async () => {
    const renamed = join(root, 'docs', 'renamed.md');
    const { deps } = windows(async (path) => {
      await rename(path, renamed);
      return 'mdr-recycle failed item 0x80070002\r\n';
    });
    const err = await trashFile(file, deps).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TrashStrayError);
    expect((err as TrashStrayError).at).toBeNull();
    expect(docs()).toEqual(['renamed.md']);
  });

  it('leaves a read-only file read-only', async () => {
    await chmod(file, 0o444);
    // As Node 20 does on Windows: taking one name away makes the file writable.
    const { deps } = windows(async (path) => {
      await chmod(path, 0o644);
      return 'mdr-recycle refused\r\n';
    });
    await expect(trashFile(file, deps)).rejects.toBeInstanceOf(NoRecycleBinError);
    expect(statSync(file).mode & 0o200).toBe(0);
    await chmod(file, 0o644);
  });

  it('puts the file back when it is gone, whatever Windows said', async () => {
    for (const said of ['refused', 'asked', 'changed', 'failed delete 0x80070005']) {
      const { deps } = windows(async (path) => {
        await unlink(path);
        return `mdr-recycle ${said}\r\n`;
      });
      const err = await trashFile(file, deps).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(TrashError);
      expect(err).not.toBeInstanceOf(NoRecycleBinError);
      expect(docs()).toEqual([basename(file)]);
      expect(readFileSync(file, 'utf8')).toBe('keep me');
    }
  });

  // Windows does not refuse new names in a folder this way.
  it.skipIf(process.platform === 'win32')(
    'says where the file is when it can not be put back',
    async () => {
      const { deps } = windows(async (path) => {
        await rm(path);
        // Nothing can be made here any more: every name is refused.
        await chmod(dirname(path), 0o555);
        return 'mdr-recycle failed perform 0x00000000\r\n';
      });
      const err = await trashFile(file, deps).catch((e: unknown) => e);
      await chmod(dirname(file), 0o755);
      expect(err).toBeInstanceOf(TrashStrayError);
      const at = (err as TrashStrayError).at!;
      expect(docs()).toEqual([basename(at)]);
      expect(readFileSync(at, 'utf8')).toBe('keep me');
    },
  );

  it('says so when even the second name is gone', async () => {
    const { deps } = windows(async (path) => {
      for (const name of readdirSync(dirname(path))) await unlink(join(dirname(path), name));
      return '';
    });
    const err = await trashFile(file, deps).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TrashStrayError);
    expect((err as TrashStrayError).at).toBeNull();
  });

  it('never touches a file that already has the second name', async () => {
    const taken: string[] = [];
    let fail = 2;
    const { deps } = windows(recycles);
    const linkImpl: typeof link = async (from, to) => {
      if (fail-- > 0) {
        taken.push(String(to));
        await writeFile(to, 'the only copy of something');
      }
      return link(from, to);
    };
    expect(await recycleFile(file, { execFileImpl: deps.execFileImpl, linkImpl })).toMatchObject({
      status: 'recycled',
    });
    expect(docs()).toEqual(taken.map((name) => basename(name)).sort());
    for (const name of taken) expect(readFileSync(name, 'utf8')).toBe('the only copy of something');
  });

  // exFAT and FAT32: Node calls it EISDIR on Windows.
  it('keeps a copy where the drive has no hard links', async () => {
    const linkImpl = async () => {
      throw Object.assign(new Error('EISDIR'), { code: 'EISDIR' });
    };
    const lost = windows(async (path) => {
      await unlink(path);
      return 'mdr-recycle failed perform 0x00000000\r\n';
    });
    expect(
      await recycleFile(file, { execFileImpl: lost.deps.execFileImpl, linkImpl }),
    ).toMatchObject({ status: 'failed', path: file });
    expect(readFileSync(file, 'utf8')).toBe('keep me');
    expect(docs()).toEqual([basename(file)]);

    const kept = windows(recycles);
    expect(await recycleFile(file, { execFileImpl: kept.deps.execFileImpl, linkImpl })).toEqual({
      status: 'recycled',
      where: inBin(),
    });
    expect(docs()).toEqual([]);
  });

  it('asks nothing of Windows when no second name can be made', async () => {
    const { deps, calls } = windows(recycles);
    // It was there a moment ago, so it is said to be gone, not to be still there.
    const err = await trashFile(join(root, 'docs', 'absent.md'), deps).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TrashStrayError);
    expect((err as TrashStrayError).at).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('quotes its script safely', async () => {
    const { deps, calls } = windows(recycles);
    await trashFile(file, deps);
    const type = /-TypeDefinition '([\s\S]*?)'; /.exec(calls[0].args.at(-1)!)![1];
    expect(type).toContain('public static string Run(string path, string kept, string hash)');
    expect(type).not.toContain("'");
  });
});

// The real thing. Removes from the bin only what it put there.
describe.runIf(process.platform === 'win32')('the Recycle Bin on Windows', () => {
  it('has the file afterwards, under any name', { timeout: 60_000 }, async () => {
    for (const name of ['plain.md', "it's $5 [a] %TEMP% & é 日本.md"]) {
      const path = join(root, 'docs', name);
      await writeFile(path, 'keep me');
      const outcome = await recycleFile(path, { execFileImpl: execFile });
      expect(outcome.status).toBe('recycled');
      if (outcome.status !== 'recycled') return;
      expect(existsSync(path)).toBe(false);
      expect(readFileSync(outcome.where, 'utf8')).toBe('keep me');
      await rm(outcome.where);
      await rm(join(dirname(outcome.where), basename(outcome.where).replace(/^\$R/, '$I')));
    }
    expect(docs()).toEqual([basename(file)]);
  });

  it('leaves a version saved meanwhile alone', { timeout: 60_000 }, async () => {
    const saves = {
      'over the file': () => {
        writeFileSync(`${file}.new`, 'newer');
        renameSync(`${file}.new`, file);
      },
      'into the file': () => writeFileSync(file, 'newer'),
    };
    for (const [how, save] of Object.entries(saves)) {
      await writeFile(file, 'keep me');
      const execFileImpl = ((...args: Parameters<typeof execFile>) => {
        save();
        return execFile(...args);
      }) as typeof execFile;
      expect(await recycleFile(file, { execFileImpl }), how).toEqual({ status: 'changed' });
      expect(readFileSync(file, 'utf8'), how).toBe('newer');
      expect(docs(), how).toEqual([basename(file)]);
    }
  });

  // What a server started from PowerShell 7 has: that one's own modules first,
  // which Windows PowerShell can not load.
  it('works under PowerShell 7', { timeout: 60_000 }, async () => {
    const utility = join(root, 'modules', 'Microsoft.PowerShell.Utility');
    await mkdir(utility, { recursive: true });
    await writeFile(
      join(utility, 'Microsoft.PowerShell.Utility.psd1'),
      "@{ ModuleVersion = '7.0.0.0'; PowerShellVersion = '7.0'; CompatiblePSEditions = @('Core'); " +
        "CmdletsToExport = @('Add-Type', 'Write-Output') }",
    );
    const before = process.env.PSModulePath;
    process.env.PSModulePath = `${join(root, 'modules')};${before ?? ''}`;
    try {
      const outcome = await recycleFile(file, { execFileImpl: execFile });
      expect(outcome.status).toBe('recycled');
      if (outcome.status !== 'recycled') return;
      await rm(outcome.where);
      await rm(join(dirname(outcome.where), basename(outcome.where).replace(/^\$R/, '$I')));
    } finally {
      if (before === undefined) delete process.env.PSModulePath;
      else process.env.PSModulePath = before;
    }
  });

  // Windows says it recycles such a file and then deletes it for good, unless it is
  // made to ask. This changes the drive's own setting while it runs, so on CI only.
  it.runIf(process.env.CI)(
    'refuses a file the bin is too small for, and leaves it',
    { timeout: 60_000 },
    async () => {
      const run = promisify(execFile);
      const drive = resolve(root).slice(0, 2);
      const volume = /\{[0-9a-f-]+\}/i.exec((await run('mountvol', [drive, '/L'])).stdout)![0];
      const key = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\BitBucket\\Volume\\${volume}`;
      const value = ['/v', 'MaxCapacity'];
      const had = await run('reg', ['query', key, ...value]).then(
        ({ stdout }) => /0x[0-9a-f]+/i.exec(stdout)?.[0],
        () => undefined,
      );
      const set = (mb: string) =>
        run('reg', ['add', key, ...value, '/t', 'REG_DWORD', '/d', mb, '/f']);
      await set('1');
      try {
        const text = 'x'.repeat(3 * 1024 * 1024);
        await writeFile(file, text);
        expect(await recycleFile(file, { execFileImpl: execFile })).toEqual({ status: 'no-bin' });
        expect(readFileSync(file, 'utf8') === text).toBe(true);
        expect(docs()).toEqual([basename(file)]);
      } finally {
        if (had) await set(had);
        else await run('reg', ['delete', key, ...value, '/f']);
      }
    },
  );

  it('refuses a file on a network path, and leaves it', { timeout: 60_000 }, async (context) => {
    // The machine's own admin share: a network drive as far as Windows knows.
    const share = resolve(file).replace(/^([A-Za-z]):\\/, '\\\\localhost\\$1$\\');
    if (!existsSync(share)) context.skip();
    expect(await recycleFile(share, { execFileImpl: execFile })).toEqual({
      status: 'no-bin',
    });
    expect(readFileSync(file, 'utf8')).toBe('keep me');
    expect(docs()).toEqual([basename(file)]);
  });
});
