import type { execFile } from 'child_process';
import { constants } from 'fs';
import { chmod, copyFile, link, lstat, readFile, unlink } from 'fs/promises';
import { createHash, randomBytes } from 'crypto';
import { basename, dirname, extname, join } from 'path';
import { retryTransient } from './fs-retry';
import { windowsPowerShell, windowsPowerShellEnv } from './windows-programs';

/**
 * Moves a file to the Windows Recycle Bin, or leaves it where it is (#372).
 *
 * Windows has no delete that promises the bin. `IFileOperation` says before it
 * deletes whether the item is to be recycled, so the script refuses when it is
 * not: a network or `subst` drive, a bin that is turned off. That answer is not
 * enough: a file bigger than the bin's own limit is announced as recycled and then
 * deleted for good (measured on Windows 11, 2026-12). FOF_WANTNUKEWARNING makes
 * Windows ask first, as Explorer does; the script never answers, it ends
 * (`StopWhenAsked`), and the file stays.
 *
 * Windows deletes whatever has the path by then, so the last call it makes before
 * looks whether that is still the text the reader asked to delete, and leaves a
 * version another program saved meanwhile alone. A second name for the file is kept
 * beside it until the file is seen in the bin: it is what the file is put back from
 * if it is not there after all.
 */

/** Runs in Windows PowerShell. No single quotes: it sits in a quoted string. */
const RECYCLE_TYPE = String.raw`
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;
public static class MdrRecycle {
  [ComImport, Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IShellItem {
    [PreserveSig] int BindToHandler(IntPtr b, ref Guid h, ref Guid r, out IntPtr v);
    [PreserveSig] int GetParent(out IShellItem p);
    [PreserveSig] int GetDisplayName(uint kind, out IntPtr name);
  }
  [ComImport, Guid("04b0f1a7-9490-44bc-96e1-4296a31252e2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface ISink {
    [PreserveSig] int StartOperations();
    [PreserveSig] int FinishOperations(int hr);
    [PreserveSig] int PreRenameItem(uint f, IntPtr i, IntPtr n);
    [PreserveSig] int PostRenameItem(uint f, IntPtr i, IntPtr n, int hr, IntPtr c);
    [PreserveSig] int PreMoveItem(uint f, IntPtr i, IntPtr d, IntPtr n);
    [PreserveSig] int PostMoveItem(uint f, IntPtr i, IntPtr d, IntPtr n, int hr, IntPtr c);
    [PreserveSig] int PreCopyItem(uint f, IntPtr i, IntPtr d, IntPtr n);
    [PreserveSig] int PostCopyItem(uint f, IntPtr i, IntPtr d, IntPtr n, int hr, IntPtr c);
    [PreserveSig] int PreDeleteItem(uint f, IntPtr i);
    [PreserveSig] int PostDeleteItem(uint f, IntPtr i, int hr, IntPtr c);
    [PreserveSig] int PreNewItem(uint f, IntPtr d, IntPtr n);
    [PreserveSig] int PostNewItem(uint f, IntPtr d, IntPtr n, IntPtr t, uint a, int hr, IntPtr c);
    [PreserveSig] int UpdateProgress(uint t, uint d);
    [PreserveSig] int ResetTimer();
    [PreserveSig] int PauseTimer();
    [PreserveSig] int ResumeTimer();
  }
  [ComImport, Guid("947aab5f-0a5c-4c13-b4d6-4bf7836fc9f8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IFileOperation {
    [PreserveSig] int Advise(ISink s, out uint cookie);
    [PreserveSig] int Unadvise(uint cookie);
    [PreserveSig] int SetOperationFlags(uint flags);
    [PreserveSig] int SetProgressMessage(IntPtr m);
    [PreserveSig] int SetProgressDialog(IntPtr d);
    [PreserveSig] int SetProperties(IntPtr p);
    [PreserveSig] int SetOwnerWindow(IntPtr h);
    [PreserveSig] int ApplyPropertiesToItem(IShellItem i);
    [PreserveSig] int ApplyPropertiesToItems(IntPtr i);
    [PreserveSig] int RenameItem(IShellItem i, IntPtr n, ISink s);
    [PreserveSig] int RenameItems(IntPtr i, IntPtr n);
    [PreserveSig] int MoveItem(IShellItem i, IShellItem d, IntPtr n, ISink s);
    [PreserveSig] int MoveItems(IntPtr i, IShellItem d);
    [PreserveSig] int CopyItem(IShellItem i, IShellItem d, IntPtr n, ISink s);
    [PreserveSig] int CopyItems(IntPtr i, IShellItem d);
    [PreserveSig] int DeleteItem(IShellItem i, ISink s);
    [PreserveSig] int DeleteItems(IntPtr i);
    [PreserveSig] int NewItem(IShellItem d, uint a, IntPtr n, IntPtr t, ISink s);
    [PreserveSig] int PerformOperations();
    [PreserveSig] int GetAnyOperationsAborted([MarshalAs(UnmanagedType.Bool)] out bool a);
  }
  [ComImport, Guid("3ad05575-8857-4850-9277-11b85bdb8e09")] class FileOperation { }
  [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
  static extern int SHCreateItemFromParsingName(string p, IntPtr b, [In] ref Guid riid, out IShellItem i);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern SafeFileHandle CreateFileW(string p, uint access, uint share, IntPtr s, uint how, uint flags, IntPtr t);

  const int E_ABORT = unchecked((int)0x80004004);
  const uint DELETE_RECYCLE_IF_POSSIBLE = 0x80;
  const uint FILE_SYSTEM_PATH = 0x80058000;
  // SILENT, NOCONFIRMATION, NOCONFIRMMKDIR, NOERRORUI: Windows asks nothing, but for
  // WANTNUKEWARNING: before it deletes a file for good.
  // RECYCLEONDELETE, EARLYFAILURE, ADDUNDORECORD.
  const uint FLAGS = 0x4 | 0x10 | 0x200 | 0x400 | 0x4000 | 0x00080000 | 0x00100000 | 0x20000000;

  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateDesktopW(string name, IntPtr d, IntPtr m, uint flags, uint access, IntPtr s);
  [DllImport("user32.dll", SetLastError = true)]
  static extern bool SetThreadDesktop(IntPtr desktop);
  delegate bool OnWindow(IntPtr h, IntPtr l);
  [DllImport("user32.dll")]
  static extern bool EnumThreadWindows(uint thread, OnWindow each, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  static extern int GetClassNameW(IntPtr h, StringBuilder name, int length);
  [DllImport("kernel32.dll")]
  static extern uint GetCurrentThreadId();

  // The only question left is whether to delete for good, and Windows deletes nothing
  // while it waits. So when a dialog comes up this process ends, which can not be taken
  // for a yes. The server looks for itself what became of the file.
  static void StopWhenAsked() {
    uint thread = GetCurrentThreadId();
    Thread watch = new Thread(delegate() {
      for (;;) {
        bool asked = false;
        EnumThreadWindows(thread, delegate(IntPtr h, IntPtr l) {
          StringBuilder name = new StringBuilder(64);
          GetClassNameW(h, name, 64);
          asked = asked || name.ToString() == "#32770";
          return true;
        }, IntPtr.Zero);
        if (asked) {
          Console.Out.WriteLine("mdr-recycle asked");
          Console.Out.Flush();
          Process.GetCurrentProcess().Kill();
        }
        Thread.Sleep(20);
      }
    });
    watch.IsBackground = true;
    watch.Start();
  }

  // The only form of a path that may be longer than 260 characters.
  static string Long(string p) {
    return p.StartsWith(@"\\") ? @"\\?\UNC" + p.Substring(1) : @"\\?\" + p;
  }
  static string Hash(string p) {
    using (SafeFileHandle h = CreateFileW(Long(p), 0x80000000, 7, IntPtr.Zero, 3, 0, IntPtr.Zero)) {
      if (h.IsInvalid) throw new IOException();
      using (FileStream s = new FileStream(h, FileAccess.Read))
      using (SHA256 sha = SHA256.Create())
        return BitConverter.ToString(sha.ComputeHash(s)).Replace("-", "").ToLowerInvariant();
    }
  }
  // Null when Windows may go on. The path is looked at last, right before it does.
  static string Check(string path, string kept, string hash) {
    try { return Hash(kept) == hash && Hash(path) == hash ? null : "changed"; }
    catch (Exception) { return "failed check"; }
  }

  class Sink : ISink {
    public string Path; public string Kept; public string Hash; public string Stopped; public string Where;
    public int PreDeleteItem(uint f, IntPtr i) {
      Stopped = (f & DELETE_RECYCLE_IF_POSSIBLE) == 0 ? "refused" : Check(Path, Kept, Hash);
      return Stopped == null ? 0 : E_ABORT;
    }
    public int PostDeleteItem(uint f, IntPtr i, int hr, IntPtr c) {
      if (hr < 0 || c == IntPtr.Zero) return 0;
      IntPtr name;
      if (((IShellItem)Marshal.GetObjectForIUnknown(c)).GetDisplayName(FILE_SYSTEM_PATH, out name) >= 0) {
        Where = Marshal.PtrToStringUni(name);
        Marshal.FreeCoTaskMem(name);
      }
      return 0;
    }
    public int StartOperations() { return 0; }
    public int FinishOperations(int hr) { return 0; }
    public int PreRenameItem(uint f, IntPtr i, IntPtr n) { return E_ABORT; }
    public int PostRenameItem(uint f, IntPtr i, IntPtr n, int hr, IntPtr c) { return 0; }
    public int PreMoveItem(uint f, IntPtr i, IntPtr d, IntPtr n) { return E_ABORT; }
    public int PostMoveItem(uint f, IntPtr i, IntPtr d, IntPtr n, int hr, IntPtr c) { return 0; }
    public int PreCopyItem(uint f, IntPtr i, IntPtr d, IntPtr n) { return E_ABORT; }
    public int PostCopyItem(uint f, IntPtr i, IntPtr d, IntPtr n, int hr, IntPtr c) { return 0; }
    public int PreNewItem(uint f, IntPtr d, IntPtr n) { return E_ABORT; }
    public int PostNewItem(uint f, IntPtr d, IntPtr n, IntPtr t, uint a, int hr, IntPtr c) { return 0; }
    public int UpdateProgress(uint t, uint d) { return 0; }
    public int ResetTimer() { return 0; }
    public int PauseTimer() { return 0; }
    public int ResumeTimer() { return 0; }
  }

  static string Failed(string step, int hr) { return "failed " + step + " 0x" + hr.ToString("x8"); }

  // On a desktop of its own, where no key and no click of the reader ends up.
  public static string Run(string path, string kept, string hash) {
    string said = "failed thread";
    Thread work = new Thread(delegate() {
      try {
        IntPtr desktop = CreateDesktopW("mdr-recycle-" + Process.GetCurrentProcess().Id,
          IntPtr.Zero, IntPtr.Zero, 0, 0x10000000, IntPtr.Zero);
        said = desktop != IntPtr.Zero && SetThreadDesktop(desktop)
          ? Recycle(path, kept, hash)
          : Failed("desktop", Marshal.GetHRForLastWin32Error());
      } catch (Exception e) { said = "failed " + e.GetType().Name; }
    });
    work.SetApartmentState(ApartmentState.STA);
    work.Start();
    work.Join();
    return said;
  }

  static string Recycle(string path, string kept, string hash) {
    Guid iid = typeof(IShellItem).GUID;
    IShellItem item;
    int hr = SHCreateItemFromParsingName(path, IntPtr.Zero, ref iid, out item);
    if (hr < 0) return Failed("item", hr);
    IFileOperation op = (IFileOperation)new FileOperation();
    Sink sink = new Sink();
    sink.Path = path;
    sink.Kept = kept;
    sink.Hash = hash;
    uint cookie;
    if ((hr = op.SetOperationFlags(FLAGS)) < 0) return Failed("flags", hr);
    // No sink, nothing to refuse with: then nothing is deleted.
    if ((hr = op.Advise(sink, out cookie)) < 0) return Failed("advise", hr);
    bool aborted = false;
    try {
      if ((hr = op.DeleteItem(item, null)) < 0) return Failed("delete", hr);
      StopWhenAsked();
      hr = op.PerformOperations();
      if (op.GetAnyOperationsAborted(out aborted) < 0) aborted = true;
    } finally { op.Unadvise(cookie); }
    if (sink.Stopped != null) return sink.Stopped;
    return hr >= 0 && !aborted && sink.Where != null ? "recycled " + sink.Where : Failed("perform", hr);
  }
}
`;

const RECYCLE_SCRIPT =
  'try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}; ' +
  `$ErrorActionPreference = 'Stop'; Add-Type -TypeDefinition '${RECYCLE_TYPE}'; ` +
  "Write-Output ('mdr-recycle ' + " +
  '[MdrRecycle]::Run($env:MDR_RECYCLE_PATH, $env:MDR_RECYCLE_KEPT, $env:MDR_RECYCLE_HASH))';

const TIMEOUT_MS = 30_000;
const PUT_BACK_MS = 2_000;
const MAX_NAMES = 10_000;

export type RecycleOutcome =
  /** `where` is its path in the bin. */
  | { status: 'recycled'; where: string }
  /** The drive has no bin, or it is turned off or too small. The file was not touched. */
  | { status: 'no-bin' }
  /** Another program saved the file meanwhile. That version was not touched. */
  | { status: 'changed' }
  /**
   * `path` is where the file is now: its old path, a free name beside it when
   * something took that meanwhile, or the second name when it could not be put
   * back. Null when even that is gone.
   */
  | { status: 'failed'; reason: string; path: string | null };

interface RecycleDeps {
  execFileImpl: typeof execFile;
  /** Test seam. */
  linkImpl?: typeof link;
}

interface SecondName {
  kept: string;
  /** Whether it is a hard link. */
  linked: boolean;
  /** Of the text the file had. */
  hash: string;
  mode: number;
  /** How many names the file had, with this one. */
  names: number;
}

/** What Windows said when asked to recycle `path`. Never trusted on its own. */
function runScript(
  path: string,
  { kept, hash }: SecondName,
  execFileImpl: typeof execFile,
): Promise<string> {
  return new Promise((done) => {
    execFileImpl(
      windowsPowerShell(),
      ['-NoProfile', '-NonInteractive', '-STA', '-Command', RECYCLE_SCRIPT],
      {
        timeout: TIMEOUT_MS,
        windowsHide: true,
        // The paths travel in the environment, so no quote can break out of them.
        env: windowsPowerShellEnv({
          MDR_RECYCLE_PATH: path,
          MDR_RECYCLE_KEPT: kept,
          MDR_RECYCLE_HASH: hash,
        }),
      },
      (err, stdout, stderr) => {
        const said = /^mdr-recycle (.*?)\r?$/m.exec(String(stdout ?? ''))?.[1];
        if (said) return done(said);
        // Not err.message: it holds the whole script.
        const why = err ? (err.killed ? 'timed out' : `ended with ${err.code}`) : 'said nothing';
        const detail = String(stderr ?? '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 300);
        done(`failed script ${why}${detail && `: ${detail}`}`);
      },
    );
  });
}

function errnoOf(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | undefined)?.code;
}

async function isMissing(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return false;
  } catch (err) {
    return errnoOf(err) === 'ENOENT';
  }
}

/** Null when there is no file there. */
async function identity(path: string) {
  try {
    const stat = await lstat(path, { bigint: true });
    return stat.isFile() ? { dev: stat.dev, ino: stat.ino, size: stat.size } : null;
  } catch {
    return null;
  }
}

async function nameCount(path: string): Promise<number | null> {
  return lstat(path).then(
    (stat) => stat.nlink,
    () => null,
  );
}

/** Whether the two are one file or, where that can not be told, hold the same bytes. */
async function sameFile(a: string, b: string, linked: boolean): Promise<boolean> {
  const [x, y] = await Promise.all([identity(a), identity(b)]);
  if (!x || !y || x.size !== y.size) return false;
  // Zero is how a volume says it has no id to give.
  if (linked && x.ino !== 0n && y.ino !== 0n) return x.dev === y.dev && x.ino === y.ino;
  try {
    const read = (path: string) => retryTransient(() => readFile(path));
    return (await read(a)).equals(await read(b));
  } catch {
    return false;
  }
}

/**
 * Where the bin's own record says `where` came from, or null without one: then
 * Explorer has nothing to restore it by. The bin keeps a file as `$R<id>` and its
 * record as `$I<id>`: a version, two more numbers, then the path up to a zero, in a
 * field of 260 characters or, from Windows 10 on, of the length in front of it.
 */
async function binnedFrom(where: string): Promise<string | null> {
  const name = basename(where);
  if (!name.startsWith('$R')) return null;
  try {
    const record = await retryTransient(() => readFile(join(dirname(where), `$I${name.slice(2)}`)));
    const version = record.readBigUInt64LE(0);
    if (version !== 1n && version !== 2n) return null;
    const at = version === 1n ? 24 : 28;
    const end = at + 2 * (version === 1n ? 260 : record.readUInt32LE(24));
    if (end > record.length) return null;
    const field = record.toString('utf16le', at, end);
    const length = field.indexOf('\0');
    return length > 0 ? field.slice(0, length) : null;
  } catch {
    return null;
  }
}

/** Whether the file that had `path` is now `where`, and can be restored from there. */
async function isInBin(where: string, path: string, { kept, linked }: SecondName) {
  const from = await binnedFrom(where);
  if (from === null || !(await identity(where))) return false;
  // By its record it may be a version saved in the last instant: that one is in
  // the bin then. The record can spell the path another way.
  return from.toLowerCase() === path.toLowerCase() || sameFile(where, kept, linked);
}

/** Gives the file a second name beside it: a hard link, or a copy where there are none. */
async function keepSecondName(path: string, linkImpl: typeof link): Promise<SecondName> {
  const hash = createHash('sha256')
    .update(await readFile(path))
    .digest('hex');
  for (let attempt = 1; ; attempt++) {
    // A dot name that is not Markdown, so no listing here shows it. Short, since
    // the file's own name may already be as long as a name can be.
    const kept = join(dirname(path), `.mdr-recycle-${randomBytes(6).toString('hex')}.tmp`);
    try {
      const linked = await linkImpl(path, kept).then(
        () => true,
        async (err) => {
          if (errnoOf(err) === 'EEXIST') throw err;
          // A copy that fails halfway removes what it wrote.
          await copyFile(path, kept, constants.COPYFILE_EXCL);
          return false;
        },
      );
      const { mode, nlink } = await lstat(kept);
      return { kept, linked, hash, mode, names: nlink };
    } catch (err) {
      if (errnoOf(err) !== 'EEXIST' || attempt === 5) throw err;
    }
  }
}

/** `at` is where the file is by its other name, if it is known. */
async function dropSecondName({ kept, linked, mode }: SecondName, at?: string): Promise<void> {
  await retryTransient(() => unlink(kept)).catch((err) => {
    console.warn(`[recycle-bin] ${kept} was left behind:`, err);
  });
  // Node 20 on Windows makes a read-only file writable to unlink it, and that goes
  // for all its names.
  if (at && linked && !(mode & 0o200)) await chmod(at, mode).catch(() => {});
}

/**
 * Gives the kept file its old path again or, when something else has that by now,
 * `name 2`, `name 3`. The name is always taken in one step that fails if it is in
 * use, so nothing is written over. Answers with where the file is.
 */
async function putBack(
  second: SecondName,
  path: string,
  linkImpl: typeof link,
): Promise<string | null> {
  const { kept } = second;
  const ext = extname(path);
  const stem = path.slice(0, path.length - ext.length);
  const until = Date.now() + PUT_BACK_MS;
  for (let n = 1; n <= MAX_NAMES; ) {
    const candidate = n === 1 ? path : `${stem} ${n}${ext}`;
    try {
      await linkImpl(kept, candidate).catch((err) => {
        if (errnoOf(err) === 'EEXIST') throw err;
        return copyFile(kept, candidate, constants.COPYFILE_EXCL);
      });
      await dropSecondName(second, candidate);
      return candidate;
    } catch (err) {
      if (errnoOf(err) === 'EEXIST') {
        n++;
        continue;
      }
      if (await isMissing(kept)) return null;
      if (Date.now() > until) {
        console.error(`[recycle-bin] ${kept} could not be put back as ${candidate}:`, err);
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  return kept;
}

export async function recycleFile(path: string, deps: RecycleDeps): Promise<RecycleOutcome> {
  const linkImpl = deps.linkImpl ?? link;
  let second: SecondName;
  try {
    second = await keepSecondName(path, linkImpl);
  } catch (err) {
    const here = (await isMissing(path)) ? null : path;
    return { status: 'failed', reason: `no safety copy: ${String(err)}`, path: here };
  }
  const { kept, linked, names } = second;

  const said = await runScript(path, second, deps.execFileImpl);
  const where = /^recycled (.+)$/.exec(said)?.[1];
  if (where && (await isInBin(where, path, second))) {
    await dropSecondName(second, where);
    return { status: 'recycled', where };
  }
  // The script stopped before Windows deleted anything: what has the path now is
  // the file, or a newer one another program saved.
  // Not so when it ended at a dialog (`asked`): then the file itself has to tell.
  const stopped = /^(refused$|changed$|failed (desktop|item|flags|advise|delete|check)\b)/.test(
    said,
  );
  if ((await identity(path)) && (stopped || (await sameFile(path, kept, linked)))) {
    await dropSecondName(second, path);
    if (said === 'refused' || said === 'asked') return { status: 'no-bin' };
    if (said === 'changed') return { status: 'changed' };
    return { status: 'failed', reason: said, path };
  }
  // Nor when the path is empty and the file has as many names as before: another
  // program renamed or moved it, and back under this name it would be there twice.
  if (stopped && linked && names > 1 && (await nameCount(kept)) === names) {
    await dropSecondName(second);
    return { status: 'failed', reason: `renamed meanwhile (${said})`, path: null };
  }
  const back = await putBack(second, path, linkImpl);
  return { status: 'failed', reason: `not in the bin (${said}), put back`, path: back };
}
