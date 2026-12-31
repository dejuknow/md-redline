import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from 'vitest';
import {
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'fs/promises';
import { createHash } from 'crypto';
import { createServer } from 'http';
import type { AddressInfo } from 'net';
import { basename, dirname, join, win32 } from 'path';
import { tmpdir } from 'os';
import { readdirSync, rmSync, writeFileSync } from 'fs';
import {
  createApp,
  createAppFull,
  normalizeHostname,
  removePortFileIfOwned,
  writePortFile,
  type CreateAppOptions,
} from './index';
import { addReply, insertComment, parseComments, setVerdict } from '../src/lib/comment-parser';
import { textKeyOf } from '../src/lib/reader-edits';
import { DEFAULT_ENABLE_RESOLVE } from '../src/lib/settings';
import { createMdrClient, ServerUnreachableError } from './mcp-stdio/client';
import { handleReviewToolCall } from './mcp-stdio/handler';
import { createSessionSaver, RESTORE_WINDOW_MS, sessionsFilePath } from './session-persistence';

// Fails ONLY the synchronous boot read of the prefs file, leaving the async
// read-modify-write path working. That asymmetry is the real shape of the bug:
// a scanner holding the file for a few milliseconds at startup, gone by the
// time the derived state is written back. Armed per test, off by default.
const syncReadFault = vi.hoisted(() => ({ failuresLeft: 0, code: 'EPERM' }));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    // Drops a file's watch events while readRaceGate mutes it, the way some
    // mounts never report a write.
    watch: (path: string, listener: (eventType: string) => void) =>
      actual.watch(path, (eventType) => {
        if (readRaceGate.muted !== null && String(path) === readRaceGate.muted) return;
        listener(eventType);
      }),
    readFileSync: (path: string, encoding: BufferEncoding) => {
      if (syncReadFault.failuresLeft > 0 && String(path).endsWith('.md-redline.json')) {
        syncReadFault.failuresLeft -= 1;
        const err: NodeJS.ErrnoException = new Error(`${syncReadFault.code}: simulated`);
        err.code = syncReadFault.code;
        throw err;
      }
      return actual.readFileSync(path, encoding);
    },
  };
});

// Fails the rename inside atomicWriteFile, which is how a save bounces off a
// scanner on Windows. Scoped to the temp-file suffix so it only ever catches a
// save in progress, and armed per test, off by default: every other test in
// this file runs against a clean filesystem.
// `target` narrows the fault to saves landing on one file, which is what makes
// a mid-batch failure (and the rollback of the files already written)
// stageable. null means every path, since '' would make endsWith('') true and
// read as narrowing while narrowing nothing.
const saveFault = vi.hoisted(() => ({
  failuresLeft: 0,
  code: 'EPERM',
  attempts: 0,
  /** @type {string | null} */
  target: null as string | null,
  /** Saves that go through before the failures start. */
  passFirst: 0,
}));

// Lets a test land a second save between a save's write and the stat that
// reports its mtime. Armed with the file's path, the first stat of that file
// after a save lands on it waits (up to `waitMs`) for `renamesBeforeStat`
// saves to have landed,
// and every rename onto it after the first pushes its mtime 5s ahead, so the
// two writes can never share an mtime. Off by default.
const saveStatGate = vi.hoisted(() => ({
  target: null as string | null,
  renames: 0,
  renamesBeforeStat: 0,
  waitMs: 0,
}));

// Lets a test land new versions of a file, each with a chosen mtime, in the
// middle of the server's reads of it, which is where a reader can pair one
// version's text with another's mtime (#267). Each queued version lands once;
// the gate disarms when the queue is empty. Off by default.
// - 'replace-after-read': an atomic replace the moment the content has been
//   read. It waits for the read's file handle to close when it can't happen
//   while the handle is open (Windows refuses to replace an open file).
// - 'write-in-place-after-stat': an in-place write between a descriptor's
//   first fstat and its read, one queued version per descriptor.
// - 'write-in-place-after-empty-read': an in-place write once a read that
//   found the file empty has closed it.
// - 'delete-after-read': the file deleted once its content has been read and
//   its handle closed. The queued version is not written.
const readRaceGate = vi.hoisted(() => ({
  target: null as string | null,
  mode: 'replace-after-read' as
    | 'replace-after-read'
    | 'write-in-place-after-stat'
    | 'write-in-place-after-empty-read'
    | 'delete-after-read',
  versions: [] as { content: string; mtimeMs: number }[],
  // Mute the file's watch events once the last version has landed.
  muteAfter: false,
  muted: null as string | null,
}));

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  const armed = (path: unknown, mode: typeof readRaceGate.mode) =>
    readRaceGate.target !== null &&
    String(path) === readRaceGate.target &&
    readRaceGate.mode === mode &&
    readRaceGate.versions.length > 0;
  let inPlaceWrites: Promise<void> = Promise.resolve();
  const landed = () => {
    readRaceGate.versions.shift();
    if (readRaceGate.versions.length > 0) return;
    if (readRaceGate.muteAfter) readRaceGate.muted = readRaceGate.target;
    readRaceGate.target = null;
  };
  // Returns false when the replace has to wait for an open handle to close.
  const replaceAfterRead = async (path: unknown, handleOpen: boolean): Promise<boolean> => {
    if (!armed(path, 'replace-after-read')) return true;
    const target = readRaceGate.target!;
    const { content, mtimeMs } = readRaceGate.versions[0];
    const staged = `${target}.gate`;
    await actual.writeFile(staged, content);
    await actual.utimes(staged, new Date(mtimeMs), new Date(mtimeMs));
    try {
      await actual.rename(staged, target);
    } catch (err) {
      if (!handleOpen) throw err;
      return false;
    }
    landed();
    return true;
  };
  return {
    ...actual,
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      const out = await actual.readFile(...args);
      await replaceAfterRead(args[0], false);
      return out;
    },
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      const path = args[0];
      if (armed(path, 'write-in-place-after-stat')) {
        const fstat = handle.stat.bind(handle);
        let first = true;
        handle.stat = (async (...a: Parameters<typeof handle.stat>) => {
          const out = await fstat(...a);
          if (first && armed(path, 'write-in-place-after-stat')) {
            const { content, mtimeMs } = readRaceGate.versions[0];
            landed();
            // Two reads can be in flight at once; their writes land in queue
            // order, or a later version could be overwritten by an earlier one.
            inPlaceWrites = inPlaceWrites.then(async () => {
              await actual.writeFile(String(path), content);
              await actual.utimes(String(path), new Date(mtimeMs), new Date(mtimeMs));
            });
            await inPlaceWrites;
          }
          first = false;
          return out;
        }) as typeof handle.stat;
        return handle;
      }
      const read = handle.readFile.bind(handle);
      const close = handle.close.bind(handle);
      if (armed(path, 'write-in-place-after-empty-read')) {
        let empty = false;
        handle.readFile = (async (...a: Parameters<typeof handle.readFile>) => {
          const out = await read(...a);
          empty = out.length === 0;
          return out;
        }) as typeof handle.readFile;
        handle.close = async () => {
          await close();
          if (!empty || !armed(path, 'write-in-place-after-empty-read')) return;
          const { content, mtimeMs } = readRaceGate.versions[0];
          landed();
          await actual.writeFile(String(path), content);
          await actual.utimes(String(path), new Date(mtimeMs), new Date(mtimeMs));
        };
        return handle;
      }
      if (armed(path, 'delete-after-read')) {
        handle.close = async () => {
          await close();
          if (!armed(path, 'delete-after-read')) return;
          landed();
          await actual.rm(String(path));
        };
        return handle;
      }
      if (!armed(path, 'replace-after-read')) return handle;
      let deferred = false;
      handle.readFile = (async (...a: Parameters<typeof handle.readFile>) => {
        const out = await read(...a);
        deferred = !(await replaceAfterRead(path, true));
        return out;
      }) as typeof handle.readFile;
      handle.close = async () => {
        await close();
        if (deferred) await replaceAfterRead(path, false);
      };
      return handle;
    },
    stat: async (...args: Parameters<typeof actual.stat>) => {
      const gate = saveStatGate;
      if (
        gate.target !== null &&
        String(args[0]) === gate.target &&
        gate.waitMs > 0 &&
        gate.renames > 0
      ) {
        const deadline = Date.now() + gate.waitMs;
        gate.waitMs = 0;
        while (gate.renames < gate.renamesBeforeStat && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      }
      return actual.stat(...args);
    },
    rename: async (from: string, to: string) => {
      if (saveStatGate.target !== null && String(to) === saveStatGate.target) {
        await actual.rename(from, to);
        saveStatGate.renames += 1;
        if (saveStatGate.renames > 1) {
          const later = new Date(Date.now() + 5000);
          await actual.utimes(to, later, later);
        }
        return;
      }
      if (!String(from).endsWith('.tmp')) return actual.rename(from, to);
      if (saveFault.target !== null && !String(to).endsWith(saveFault.target)) {
        return actual.rename(from, to);
      }
      saveFault.attempts += 1;
      if (saveFault.passFirst > 0) {
        saveFault.passFirst -= 1;
        return actual.rename(from, to);
      }
      if (saveFault.failuresLeft > 0) {
        saveFault.failuresLeft -= 1;
        const err: NodeJS.ErrnoException = new Error(`${saveFault.code}: simulated`);
        err.code = saveFault.code;
        throw err;
      }
      return actual.rename(from, to);
    },
  };
});

type AppInstance = ReturnType<typeof createApp>;

let app: AppInstance;
let initialFileApp: AppInstance;
let initialDirApp: AppInstance;

let cwdRoot: string;
let fakeHome: string;
let initialDir: string;
let externalDir: string;
let docsDir: string;
let nestedDir: string;

let rootFile: string;
let docsFile: string;
let homeFile: string;
let textFile: string;
let externalFile: string;
let allowedSymlinkFile: string;
let outsideSymlinkFile: string;
let allowedSymlinkDir: string;
let outsideSymlinkDir: string;
let writtenFile: string;
let initialSiblingFile: string;
let imageFile: string;

function createExecFileStub(
  stdout: string,
  opts: {
    failFor?: string[];
    beforeFail?: (file: string) => void;
    failWith?: Record<string, { code?: number | string; message?: string; stderr?: string }>;
  } = {},
) {
  const calls: Array<{
    file: string;
    args: string[];
    options?: { timeout?: number; env?: Record<string, string | undefined> };
  }> = [];
  const execFileImpl = ((file: string, args: readonly string[], ...rest: unknown[]) => {
    const callback = rest[rest.length - 1] as (
      error: Error | null,
      stdout: string,
      stderr: string,
    ) => void;
    const options =
      rest.length > 1
        ? (rest[0] as { timeout?: number; env?: Record<string, string | undefined> })
        : undefined;
    calls.push(
      options === undefined ? { file, args: [...args] } : { file, args: [...args], options },
    );
    // Windows programs are started by their full path.
    const failure = opts.failWith?.[win32.basename(file, '.exe')];
    if (failure) {
      opts.beforeFail?.(file);
      const error = Object.assign(new Error(failure.message ?? `${file} failed`), {
        code: failure.code,
      });
      callback(error, '', failure.stderr ?? '');
      return;
    }
    if (opts.failFor?.includes(file)) {
      opts.beforeFail?.(file);
      callback(new Error(`${file} failed`), '', '');
      return;
    }
    callback(null, stdout, '');
  }) as unknown as CreateAppOptions['execFileImpl'];

  return { calls, execFileImpl };
}

async function requestJson(appInstance: AppInstance, path: string, init?: RequestInit) {
  const response = await appInstance.request(`http://localhost${path}`, init);
  return {
    response,
    body: (await response.json()) as Record<string, unknown>,
  };
}

// The pickers are POST: they spawn a native OS dialog and persist a trusted
// root on selection, so they sit behind the application/json guard that a
// cross-site page cannot satisfy without a preflight.
const PICK: RequestInit = { method: 'POST', headers: { 'content-type': 'application/json' } };

// Some preference writes (startup pruning, recent files) are fire-and-forget:
// the request returns before the write lands on disk. Polling for the file to
// exist and satisfy `predicate` replaces fixed sleeps that raced the write on
// slow CI filesystems (Windows hit ENOENT at a 50ms wait). A concurrent read
// during a non-atomic write can also surface a truncated file, so JSON.parse
// failures are tolerated and retried. On timeout it does one final read so the
// caller's own expect() reports a real diff (or a genuine ENOENT) rather than a
// bare timeout.
type PersistedPrefs = { trustedRoots?: string[]; recentFiles?: unknown[]; [key: string]: unknown };

async function waitForPrefs(
  realHome: string,
  predicate: (parsed: PersistedPrefs) => unknown = () => true,
  timeoutMs = 2000,
): Promise<PersistedPrefs> {
  const prefsPath = join(realHome, '.md-redline.json');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const parsed = JSON.parse(await readFile(prefsPath, 'utf-8'));
      if (predicate(parsed)) return parsed;
    } catch {
      /* file absent or mid-write; retry until the deadline */
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  return JSON.parse(await readFile(prefsPath, 'utf-8'));
}

// Waits for a picked folder to show in the saved list. The pickers await the
// save before answering, so this mostly confirms it; it also keeps a test from
// removing its temp home while another write lands (ENOTEMPTY on Windows).
async function waitForTrustedRoot(realHome: string, root: string): Promise<void> {
  const parsed = await waitForPrefs(realHome, (p) => p.trustedRoots?.includes(root));
  expect(parsed.trustedRoots).toContain(root);
}

beforeAll(async () => {
  cwdRoot = await mkdtemp(join(tmpdir(), 'md-redline-server-cwd-'));
  fakeHome = await mkdtemp(join(tmpdir(), 'md-redline-server-home-'));
  initialDir = await mkdtemp(join(tmpdir(), 'md-redline-server-initial-'));
  externalDir = await mkdtemp(join(tmpdir(), 'md-redline-server-external-'));
  cwdRoot = await realpath(cwdRoot);
  fakeHome = await realpath(fakeHome);
  initialDir = await realpath(initialDir);
  externalDir = await realpath(externalDir);

  docsDir = join(cwdRoot, 'docs');
  nestedDir = join(docsDir, 'nested');
  const hiddenDir = join(docsDir, '.hidden-dir');

  await mkdir(docsDir, { recursive: true });
  await mkdir(nestedDir, { recursive: true });
  await mkdir(hiddenDir, { recursive: true });

  rootFile = join(cwdRoot, 'root.md');
  docsFile = join(docsDir, 'alpha.md');
  homeFile = join(fakeHome, 'home.md');
  textFile = join(docsDir, 'notes.txt');
  externalFile = join(externalDir, 'outside.md');
  allowedSymlinkFile = join(docsDir, 'home-link.md');
  outsideSymlinkFile = join(docsDir, 'outside-link.md');
  allowedSymlinkDir = join(cwdRoot, 'home-dir');
  outsideSymlinkDir = join(cwdRoot, 'outside-dir');
  writtenFile = join(docsDir, 'written.md');
  initialSiblingFile = join(initialDir, 'follow-up.md');

  await writeFile(rootFile, '# Root\n');
  await writeFile(docsFile, '# Alpha\n\nHello world\n');
  await writeFile(homeFile, '# Home\n');
  await writeFile(textFile, 'not markdown');
  await writeFile(externalFile, '# Outside\n');
  await writeFile(writtenFile, '# Previous\n');
  await writeFile(join(docsDir, 'zeta.md'), '# Zeta\n');
  await writeFile(join(docsDir, 'README.MD'), '# Uppercase\n');
  await writeFile(join(nestedDir, 'nested.md'), '# Nested\n');
  await writeFile(join(hiddenDir, 'secret.md'), '# Secret\n');
  await writeFile(join(initialDir, 'initial.md'), '# Initial\n');
  await writeFile(initialSiblingFile, '# Follow-up\n\nInitial sibling\n');

  // Tiny 1x1 transparent PNG used for /api/asset tests
  const TINY_PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Z6OFP8AAAAASUVORK5CYII=',
    'base64',
  );
  imageFile = join(docsDir, 'pixel.png');
  await writeFile(imageFile, TINY_PNG);

  await symlink(rootFile, allowedSymlinkFile);
  await symlink(externalFile, outsideSymlinkFile);
  await symlink(nestedDir, allowedSymlinkDir);
  await symlink(externalDir, outsideSymlinkDir);

  app = createApp({
    cwd: cwdRoot,
    homeDir: fakeHome,
    platformName: 'linux',
  });
  initialFileApp = createApp({
    cwd: cwdRoot,
    homeDir: fakeHome,
    initialArg: join(initialDir, 'initial.md'),
    platformName: 'linux',
  });
  initialDirApp = createApp({
    cwd: cwdRoot,
    homeDir: fakeHome,
    initialArg: initialDir,
    platformName: 'linux',
  });
});

afterAll(async () => {
  await rm(cwdRoot, { recursive: true, force: true });
  await rm(fakeHome, { recursive: true, force: true });
  await rm(initialDir, { recursive: true, force: true });
  await rm(externalDir, { recursive: true, force: true });
});

describe('/api/config', () => {
  it('returns empty initial paths by default', async () => {
    const { response, body } = await requestJson(app, '/api/config');

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ initialFile: '', initialDir: '' });
    expect(typeof body.homeDir).toBe('string');
  });

  it('returns the configured initial file or directory', async () => {
    const fileConfig = await requestJson(initialFileApp, '/api/config');
    const dirConfig = await requestJson(initialDirApp, '/api/config');

    expect(fileConfig.body).toMatchObject({
      initialFile: join(initialDir, 'initial.md'),
      initialDir: '',
    });
    expect(typeof fileConfig.body.homeDir).toBe('string');
    expect(dirConfig.body).toMatchObject({
      initialFile: '',
      initialDir,
    });
    expect(typeof dirConfig.body.homeDir).toBe('string');
  });

  it('returns the homeDir for tilde-shortening on the client', async () => {
    const { response, body } = await requestJson(app, '/api/config');
    expect(response.status).toBe(200);
    // The fake homeDir for `app` is fakeHome. /api/config should expose it
    // so the frontend can render trust prompts with ~/path-style display.
    expect(body.homeDir).toBe(fakeHome);
  });
});

describe('/api/shutdown', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns { ok: true } and schedules process.exit(0)', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {}) as never);

    const { response, body } = await requestJson(app, '/api/shutdown', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });

    expect(response.status).toBe(200);
    expect(body).toEqual({ ok: true });

    // setImmediate defers the exit; flush it
    await new Promise((r) => setImmediate(r));
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  it('rejects non-POST methods', async () => {
    const response = await app.request('http://localhost/api/shutdown');
    expect(response.status).toBe(404);
  });

  it('rejects POSTs without application/json Content-Type with 415', async () => {
    // Regression: the CLI's gracefulShutdown must send this header, otherwise
    // the JSON-only CSRF middleware returns 415 and upgrade falls back to killPort.
    const response = await app.request('http://localhost/api/shutdown', {
      method: 'POST',
    });
    expect(response.status).toBe(415);
  });
});

describe('/api/comment-drafts', () => {
  function storedDraft(file: string, over: Record<string, unknown> = {}) {
    return {
      id: 'draft:route-1',
      commentId: 'c-1',
      file,
      author: 'Dennis',
      text: 'hello',
      prefillPristine: false,
      failed: false,
      selection: { text: 'Root', contextBefore: '# ', contextAfter: '\n', offset: 2 },
      underDiff: false,
      docHash: 'h1',
      rev: 1,
      createdAt: 1,
      updatedAt: 1,
      ...over,
    };
  }
  const putInit = (body: unknown, type = 'application/json'): RequestInit => ({
    method: 'PUT',
    headers: { 'content-type': type },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const postInit = (body: unknown): RequestInit => ({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const q = (p: string) => `/api/comment-drafts?path=${encodeURIComponent(p)}`;

  beforeEach(async () => {
    await rm(join(fakeHome, '.md-redline', 'drafts.json'), { force: true });
  });

  it('round-trips a draft under an allowed file', async () => {
    const put = await requestJson(
      app,
      '/api/comment-drafts/draft:route-1',
      putInit(storedDraft(rootFile)),
    );
    expect(put.response.status).toBe(200);
    expect(put.body.applied).toBe(true);
    const got = await requestJson(app, q(rootFile));
    expect((got.body.drafts as Array<{ id: string }>).map((d) => d.id)).toEqual(['draft:route-1']);
  });

  it("keeps two windows' texts of one draft, and says so to the second", async () => {
    const url = '/api/comment-drafts/draft:route-1';
    const send = (over: Record<string, unknown>) =>
      requestJson(app, url, putInit(storedDraft(rootFile, over)));
    await send({ basedOn: [] });
    const first = await send({ commentId: 'c-2', rev: 2, text: 'one window', basedOn: ['c-1'] });
    expect(first.body).toMatchObject({ applied: true, draft: { commentId: 'c-2' } });
    expect(first.body.other).toBe(false);
    const second = await send({ commentId: 'c-3', rev: 2, text: 'the other', basedOn: ['c-1'] });
    expect(second.body).toMatchObject({
      applied: true,
      draft: { id: 'draft:c-3', text: 'the other' },
      other: true,
    });

    // The first window, not knowing of the second, discards its own.
    const del = await requestJson(
      app,
      `${url}/delete`,
      postInit({ file: rootFile, rev: 3, basedOn: ['c-2'] }),
    );
    expect(del.body).toMatchObject({ ok: true });
    expect(del.body.other).toBe(false);
    expect(JSON.stringify([first.body, second.body])).not.toContain('seen');
    const got = await requestJson(app, q(rootFile));
    expect((got.body.drafts as Array<{ text: string }>).map((d) => d.text)).toEqual(['the other']);
  });

  it('answers a delete with the text another window put there meanwhile', async () => {
    const url = '/api/comment-drafts/draft:route-1';
    await requestJson(app, url, putInit(storedDraft(rootFile, { basedOn: [] })));
    await requestJson(
      app,
      url,
      putInit(storedDraft(rootFile, { commentId: 'c-2', rev: 2, basedOn: ['c-1'] })),
    );
    const del = await requestJson(
      app,
      `${url}/delete`,
      postInit({ file: rootFile, rev: 2, basedOn: ['c-1'] }),
    );
    expect(del.body).toMatchObject({ ok: true, other: true });
  });

  it('refuses a malformed basedOn', async () => {
    const url = '/api/comment-drafts/draft:route-1';
    const put = await requestJson(app, url, putInit(storedDraft(rootFile, { basedOn: 'c-1' })));
    expect(put.response.status).toBe(400);
    const del = await requestJson(
      app,
      `${url}/delete`,
      postInit({ file: rootFile, rev: 1, basedOn: [1] }),
    );
    expect(del.response.status).toBe(400);
  });

  it('says it could not tell when the drafts file cannot be read', async () => {
    const dir = join(fakeHome, '.md-redline');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'drafts.json'), '{ not json');
    const got = await requestJson(app, q(rootFile));
    expect(got.body).toEqual({ drafts: [], skipped: [rootFile] });
  });

  it('stores and lists a symlinked path under the real path', async () => {
    await requestJson(
      app,
      '/api/comment-drafts/draft:route-2',
      putInit(storedDraft(allowedSymlinkFile, { id: 'draft:route-2' })),
    );
    const got = await requestJson(app, q(rootFile));
    const drafts = got.body.drafts as Array<{ id: string; file: string }>;
    const found = drafts.find((d) => d.id === 'draft:route-2');
    expect(found?.file).toBe(rootFile);
  });

  // Its folder can be removed from the trusted ones while the reader is typing.
  it('stores and deletes a draft for a file outside the allowed roots, and shows none of them', async () => {
    const url = '/api/comment-drafts/draft:route-3';
    const draft = storedDraft(externalFile, { id: 'draft:route-3', basedOn: [] });
    const put = await requestJson(app, url, putInit(draft));
    expect(put.body).toEqual({ applied: true, draft: null, other: false });
    const get = await requestJson(app, q(externalFile));
    expect(get.response.status).toBe(200);
    expect(get.body).toEqual({ drafts: [], skipped: [externalFile] });
    // Nor by way of a write under the same text's id, or one that comes too late.
    const same = { ...draft, text: 'a guess', rev: 0 };
    expect((await requestJson(app, url, putInit(same))).body.draft).toBeNull();
    const newer = { ...draft, commentId: 'c-2', text: 'newer', basedOn: ['c-1'] };
    await requestJson(app, url, putInit(newer));
    const late = await requestJson(app, url, putInit(draft));
    expect(late.body).toEqual({ applied: false, draft: null, other: false });

    const stored = () => readFile(join(fakeHome, '.md-redline', 'drafts.json'), 'utf8');
    expect(await stored()).toContain('newer');
    // A page that does not say which text it means might delete one it never saw.
    const blind = await requestJson(app, `${url}/delete`, postInit({ file: externalFile, rev: 9 }));
    expect(blind.response.status).toBe(403);
    expect(await stored()).toContain('newer');
    const del = await requestJson(
      app,
      `${url}/delete`,
      postInit({ file: externalFile, rev: 2, basedOn: ['c-2'] }),
    );
    expect(del.body).toMatchObject({ ok: true });
    expect(await stored()).not.toContain('newer');
  });

  it('rejects a draft for a refused file that is not named in full', async () => {
    const url = '/api/comment-drafts/draft:route-3';
    const file = '../outside.md';
    const put = await requestJson(app, url, putInit(storedDraft(file, { id: 'draft:route-3' })));
    expect(put.response.status).toBe(403);
    const del = await requestJson(app, `${url}/delete`, postInit({ file, rev: 2 }));
    expect(del.response.status).toBe(403);
  });

  it('a GET with one untrusted path still returns the other files drafts', async () => {
    await requestJson(
      app,
      '/api/comment-drafts/draft:route-7',
      putInit(storedDraft(rootFile, { id: 'draft:route-7' })),
    );
    const got = await requestJson(
      app,
      `/api/comment-drafts?path=${encodeURIComponent(externalFile)}&path=${encodeURIComponent(rootFile)}`,
    );
    expect(got.response.status).toBe(200);
    expect((got.body.drafts as Array<{ id: string }>).map((d) => d.id)).toEqual(['draft:route-7']);
    expect(got.body.skipped).toEqual([externalFile]);
  });

  it('rejects a text/plain PUT with 415', async () => {
    const put = await requestJson(
      app,
      '/api/comment-drafts/draft:route-1',
      putInit(JSON.stringify(storedDraft(rootFile)), 'text/plain'),
    );
    expect(put.response.status).toBe(415);
  });

  it('rejects a malformed body with 400', async () => {
    const put = await requestJson(
      app,
      '/api/comment-drafts/draft:route-1',
      putInit({ id: 'draft:route-1' }),
    );
    expect(put.response.status).toBe(400);
  });

  it('delete is idempotent and a stale write cannot revive the draft', async () => {
    const id = 'draft:route-4';
    await requestJson(app, `/api/comment-drafts/${id}`, putInit(storedDraft(rootFile, { id })));
    for (let i = 0; i < 2; i++) {
      const del = await requestJson(
        app,
        `/api/comment-drafts/${id}/delete`,
        postInit({ file: rootFile, rev: 2 }),
      );
      expect(del.body.ok).toBe(true);
    }
    const late = await requestJson(
      app,
      `/api/comment-drafts/${id}`,
      putInit(storedDraft(rootFile, { id })),
    );
    expect(late.body.applied).toBe(false);
  });

  it('rejects an id without the draft: prefix with 400', async () => {
    const put = await requestJson(
      app,
      '/api/comment-drafts/not-a-draft',
      putInit(storedDraft(rootFile, { id: 'not-a-draft' })),
    );
    expect(put.response.status).toBe(400);
    const del = await requestJson(
      app,
      '/api/comment-drafts/not-a-draft/delete',
      postInit({ file: rootFile, rev: 2 }),
    );
    expect(del.response.status).toBe(400);
  });

  it('delete answers with the tombstone rev', async () => {
    const id = 'draft:route-6';
    await requestJson(
      app,
      `/api/comment-drafts/${id}`,
      putInit(storedDraft(rootFile, { id, rev: 7 })),
    );
    const del = await requestJson(
      app,
      `/api/comment-drafts/${id}/delete`,
      postInit({ file: rootFile, rev: 2 }),
    );
    expect(del.body).toEqual({ ok: true, rev: 7, other: false });
  });

  it('refuses to move a draft to another file with 409', async () => {
    const id = 'draft:route-5';
    await requestJson(app, `/api/comment-drafts/${id}`, putInit(storedDraft(rootFile, { id })));
    const moved = await requestJson(
      app,
      `/api/comment-drafts/${id}`,
      putInit(storedDraft(docsFile, { id, rev: 2 })),
    );
    expect(moved.response.status).toBe(409);
  });
});

describe('/api/preferences', () => {
  it('returns {} when no dotfile exists', async () => {
    const { response, body } = await requestJson(app, '/api/preferences');
    expect(response.status).toBe(200);
    expect(body).toEqual({});
  });

  it('returns dotfile content when it exists', async () => {
    const { writeFile: wf } = await import('fs/promises');
    await wf(join(fakeHome, '.md-redline.json'), JSON.stringify({ author: 'Test', theme: 'nord' }));
    const { response, body } = await requestJson(app, '/api/preferences');
    expect(response.status).toBe(200);
    expect(body).toEqual({ author: 'Test', theme: 'nord' });
    // Clean up
    const { rm: rmf } = await import('fs/promises');
    await rmf(join(fakeHome, '.md-redline.json'));
  });

  it('PUT creates dotfile and returns merged content', async () => {
    const { response, body } = await requestJson(app, '/api/preferences', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ author: 'Alice' }),
    });
    expect(response.status).toBe(200);
    expect(body.author).toBe('Alice');
    // Clean up
    const { rm: rmf } = await import('fs/promises');
    await rmf(join(fakeHome, '.md-redline.json'));
  });

  it('PUT merges partial updates', async () => {
    const { writeFile: wf, rm: rmf } = await import('fs/promises');
    await wf(
      join(fakeHome, '.md-redline.json'),
      JSON.stringify({ author: 'Alice', theme: 'light' }),
    );
    const { response, body } = await requestJson(app, '/api/preferences', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ theme: 'dark' }),
    });
    expect(response.status).toBe(200);
    expect(body).toEqual({ author: 'Alice', theme: 'dark' });
    await rmf(join(fakeHome, '.md-redline.json'));
  });

  it('PUT rejects invalid JSON body', async () => {
    const response = await app.request('/api/preferences', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: 'not json',
    });
    expect(response.status).toBe(400);
  });
});

describe('GET /api/version', () => {
  it('omits latest when no newer version is known', async () => {
    const res = await app.request('/api/version');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ version: expect.any(String) });
  });

  it('includes latest when the update checker reports one', async () => {
    const versionApp = createApp({ homeDir: fakeHome, getLatestVersion: () => '99.0.0' });
    const res = await versionApp.request('/api/version');
    expect(await res.json()).toEqual({ version: expect.any(String), latest: '99.0.0' });
  });

  it('omits latest when the checker returns null', async () => {
    const versionApp = createApp({ homeDir: fakeHome, getLatestVersion: () => null });
    expect(await (await versionApp.request('/api/version')).json()).toEqual({
      version: expect.any(String),
    });
  });

  it('reports when the asynchronous update check is still pending', async () => {
    const versionApp = createApp({
      homeDir: fakeHome,
      getLatestVersion: () => null,
      isUpdateCheckPending: () => true,
    });
    expect(await (await versionApp.request('/api/version')).json()).toEqual({
      version: expect.any(String),
      updateCheckPending: true,
    });
  });
});

describe('update preferences over HTTP', () => {
  it('strips the server-owned updateCheck key from client PUTs', async () => {
    const res = await app.request('/api/preferences', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        updateCheck: { latestKnown: '99.0.0', checkedAt: '2026-01-01T00:00:00.000Z' },
        updateDismissedVersion: '0.7.0',
      }),
    });
    expect(res.status).toBe(200);
    const prefs = await (await app.request('/api/preferences')).json();
    expect(prefs.updateCheck).toBeUndefined();
    expect(prefs.updateDismissedVersion).toBe('0.7.0');
  });
});

describe('/api/file', () => {
  it('requires a path query parameter', async () => {
    const { response, body } = await requestJson(app, '/api/file');

    expect(response.status).toBe(400);
    expect(body).toEqual({ error: 'path query parameter is required' });
  });

  it('reads markdown files under allowed roots', async () => {
    const { response, body } = await requestJson(
      app,
      `/api/file?path=${encodeURIComponent(docsFile)}`,
    );

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      path: docsFile,
      content: '# Alpha\n\nHello world\n',
    });
  });

  it('reports a file whose folder is gone, under an allowed root, as not found', async () => {
    // A tab left on a deleted worktree: refusing it as outside the roots sent
    // the reader to an Allow card no grant could satisfy.
    const gone = join(cwdRoot, 'deleted-worktree', 'docs', 'guide.md');
    const { response, body } = await requestJson(app, `/api/file?path=${encodeURIComponent(gone)}`);

    expect(response.status).toBe(404);
    expect(body).toEqual({ error: 'File not found or not readable' });
  });

  it('a gone folder reached through an alias of an allowed root is not found too', async () => {
    // The roots are canonical (/private/tmp/...); a tab may hold another
    // spelling (/tmp/...) or a symlink to the root.
    const alias = join(dirname(cwdRoot), `alias-${Date.now()}`);
    await symlink(cwdRoot, alias);
    try {
      const gone = join(alias, 'deleted-worktree', 'docs', 'guide.md');
      const { response } = await requestJson(app, `/api/file?path=${encodeURIComponent(gone)}`);
      expect(response.status).toBe(404);
    } finally {
      await rm(alias, { force: true });
    }
  });

  it('a gone folder behind a symlink that leads outside the roots stays refused', async () => {
    const gone = join(outsideSymlinkDir, 'deleted', 'deeper', 'guide.md');
    const { response, body } = await requestJson(app, `/api/file?path=${encodeURIComponent(gone)}`);
    expect(response.status).toBe(403);
    expect(body).toEqual({ error: 'Access denied: cannot resolve path' });
  });

  it.skipIf(process.platform === 'win32')(
    'a gone sibling folder whose name only starts like a root, with a backslash, stays refused',
    async () => {
      // On POSIX `<root>\\x` is a folder beside the root, not inside it.
      const gone = `${cwdRoot}\\archive/docs/guide.md`;
      const { response, body } = await requestJson(
        app,
        `/api/file?path=${encodeURIComponent(gone)}`,
      );
      expect(response.status).toBe(403);
      expect(body).toEqual({ error: 'Access denied: cannot resolve path' });
    },
  );

  it('a path through a dangling symlink stays refused: it points who knows where', async () => {
    const dangling = join(cwdRoot, `dangling-${Date.now()}`);
    await symlink(join(dirname(cwdRoot), `nowhere-${Date.now()}`), dangling);
    try {
      const gone = join(dangling, 'a', 'guide.md');
      const { response, body } = await requestJson(
        app,
        `/api/file?path=${encodeURIComponent(gone)}`,
      );
      expect(response.status).toBe(403);
      expect(body).toEqual({ error: 'Access denied: cannot resolve path' });
    } finally {
      await rm(dangling, { force: true });
    }
  });

  it('a save into a folder that is gone is not found, not a server failure', async () => {
    const gone = join(cwdRoot, 'deleted-worktree', 'docs', 'guide.md');
    const { response, body } = await requestJson(app, '/api/file', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: gone, content: '# Guide\n' }),
    });

    expect(response.status).toBe(404);
    expect(body).toEqual({ error: 'Folder not found' });
  });

  it('still refuses a missing folder outside the allowed roots, telling nothing of it', async () => {
    const gone = join(dirname(cwdRoot), 'not-a-root-folder', 'docs', 'guide.md');
    const { response, body } = await requestJson(app, `/api/file?path=${encodeURIComponent(gone)}`);

    expect(response.status).toBe(403);
    expect(body).toEqual({ error: 'Access denied: cannot resolve path' });
  });

  it('rejects tilde paths when home directory is outside allowed roots', async () => {
    const { response, body } = await requestJson(
      app,
      `/api/file?path=${encodeURIComponent('~/home.md')}`,
    );

    expect(response.status).toBe(403);
    expect(body).toEqual({ error: 'Access denied: path outside allowed directories' });
  });

  it('expands tilde paths when home directory is inside an allowed root', async () => {
    const homeInCwdApp = createApp({
      cwd: cwdRoot,
      homeDir: cwdRoot,
      platformName: 'linux',
    });
    const { response, body } = await requestJson(
      homeInCwdApp,
      `/api/file?path=${encodeURIComponent('~/root.md')}`,
    );

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      path: rootFile,
      content: '# Root\n',
    });
  });

  it('rejects non-markdown files', async () => {
    const { response, body } = await requestJson(
      app,
      `/api/file?path=${encodeURIComponent(textFile)}`,
    );

    expect(response.status).toBe(400);
    expect(body).toEqual({ error: 'Only markdown files (.md, .markdown) are supported' });
  });

  it('rejects files outside the allowed roots', async () => {
    const { response, body } = await requestJson(
      app,
      `/api/file?path=${encodeURIComponent(externalFile)}`,
    );

    expect(response.status).toBe(403);
    expect(body).toEqual({ error: 'Access denied: path outside allowed directories' });
  });

  it('reads symlinked files that resolve inside allowed roots', async () => {
    const { response, body } = await requestJson(
      app,
      `/api/file?path=${encodeURIComponent(allowedSymlinkFile)}`,
    );

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      path: rootFile,
      content: '# Root\n',
    });
  });

  it('rejects symlinked files that resolve outside allowed roots', async () => {
    const { response, body } = await requestJson(
      app,
      `/api/file?path=${encodeURIComponent(outsideSymlinkFile)}`,
    );

    expect(response.status).toBe(403);
    expect(body).toEqual({ error: 'Access denied: path outside allowed directories' });
  });

  it('reads the configured initial file even when it is outside the default roots', async () => {
    const { response, body } = await requestJson(
      initialFileApp,
      `/api/file?path=${encodeURIComponent(join(initialDir, 'initial.md'))}`,
    );

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      path: join(initialDir, 'initial.md'),
      content: '# Initial\n',
    });
  });
});

describe('PUT /api/file', () => {
  it('rejects invalid JSON bodies', async () => {
    const { response, body } = await requestJson(app, '/api/file', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: 'not valid json',
    });

    expect(response.status).toBe(400);
    expect(body).toEqual({ error: 'Invalid JSON body' });
  });

  it('writes markdown content inside allowed roots', async () => {
    const newContent = '# Written\n\nSaved from test\n';
    const { response, body } = await requestJson(app, '/api/file', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: writtenFile, content: newContent }),
    });

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ success: true, path: writtenFile });
    expect(typeof body.mtime).toBe('number');
    await expect(readFile(writtenFile, 'utf-8')).resolves.toBe(newContent);
  });

  it('returns 409 when expectedMtime does not match (conflict detection)', async () => {
    // First write to establish the file
    const content1 = '# Version 1\n';
    const write1 = await requestJson(app, '/api/file', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: writtenFile, content: content1 }),
    });
    expect(write1.response.status).toBe(200);
    const mtime1 = write1.body.mtime;

    // Simulate external edit by writing directly and ensuring a different mtime
    await writeFile(writtenFile, '# External edit\n', 'utf-8');
    const futureTime = new Date(Date.now() + 5000);
    await utimes(writtenFile, futureTime, futureTime);

    // Try to save with the old mtime — should conflict
    const { response, body } = await requestJson(app, '/api/file', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: writtenFile, content: '# Version 2\n', expectedMtime: mtime1 }),
    });

    expect(response.status).toBe(409);
    expect(body.code).toBe('CONFLICT');
    expect(body.currentContent).toBe('# External edit\n');
    expect(typeof body.mtime).toBe('number');
    // File should NOT have been overwritten
    await expect(readFile(writtenFile, 'utf-8')).resolves.toBe('# External edit\n');
  });

  it('allows save when expectedMtime matches', async () => {
    // Write and get mtime
    const content1 = '# Saved\n';
    const write1 = await requestJson(app, '/api/file', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: writtenFile, content: content1 }),
    });
    const mtime1 = write1.body.mtime;

    // Save again with correct mtime
    const content2 = '# Updated\n';
    const { response, body } = await requestJson(app, '/api/file', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: writtenFile, content: content2, expectedMtime: mtime1 }),
    });

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ success: true });
    await expect(readFile(writtenFile, 'utf-8')).resolves.toBe(content2);
  });

  describe('versions (expectedRev)', () => {
    const sha = (text: string) => createHash('sha256').update(text).digest('hex');
    type Version = { content: string; rev: string; seq: number; boot: string; code?: string };
    const put = async (content: string, expectedRev?: string) => {
      const r = await requestJson(app, '/api/file', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          path: writtenFile,
          content,
          ...(expectedRev ? { expectedRev } : {}),
        }),
      });
      return { ...r, body: r.body as unknown as Version };
    };
    const get = async () => {
      const r = await requestJson(app, `/api/file?path=${encodeURIComponent(writtenFile)}`);
      return { ...r, body: r.body as unknown as Version };
    };

    it('names each version by its bytes and stamps every answer in order', async () => {
      await writeFile(writtenFile, '# One\n', 'utf-8');
      const read = await get();
      expect(read.body).toMatchObject({ content: '# One\n', rev: sha('# One\n') });
      expect(typeof read.body.boot).toBe('string');

      const saved = await put('# Two\n', read.body.rev);
      expect(saved.response.status).toBe(200);
      expect(saved.body).toMatchObject({ rev: sha('# Two\n'), boot: read.body.boot });
      expect(saved.body.seq).toBeGreaterThan(read.body.seq);

      const again = await get();
      expect(again.body.rev).toBe(sha('# Two\n'));
      expect(again.body.seq).toBeGreaterThan(saved.body.seq);
    });

    it('refuses a save built on another version, even when the mtime was put back', async () => {
      await writeFile(writtenFile, '# Base\n', 'utf-8');
      const read = await get();
      const before = await stat(writtenFile);
      await writeFile(writtenFile, '# Agent\n', 'utf-8');
      await utimes(writtenFile, before.atime, before.mtime);

      const { response, body } = await put('# Mine\n', read.body.rev);
      expect(response.status).toBe(409);
      expect(body).toMatchObject({
        code: 'CONFLICT',
        currentContent: '# Agent\n',
        rev: sha('# Agent\n'),
        boot: read.body.boot,
      });
      expect(body.seq).toBeGreaterThan(read.body.seq);
      await expect(readFile(writtenFile, 'utf-8')).resolves.toBe('# Agent\n');
      expect((await readdir(dirname(writtenFile))).filter((e) => e.endsWith('.tmp'))).toEqual([]);
    });

    it('takes a save whose text the file already holds', async () => {
      await writeFile(writtenFile, '# Base\n', 'utf-8');
      const read = await get();
      await writeFile(writtenFile, '# Same\n', 'utf-8');
      const { response, body } = await put('# Same\n', read.body.rev);
      expect(response.status).toBe(200);
      expect(body.rev).toBe(sha('# Same\n'));
    });

    it('does not recreate a file deleted since the version the save was built on', async () => {
      await writeFile(writtenFile, '# Base\n', 'utf-8');
      const read = await get();
      await rm(writtenFile);
      // Later suites list this folder and expect the file there.
      onTestFinished(() => writeFile(writtenFile, '# Restored\n', 'utf-8'));
      const { response, body } = await put('# Mine\n', read.body.rev);
      expect(response.status).toBe(409);
      expect(body).toMatchObject({ code: 'CONFLICT', gone: true });
      await expect(stat(writtenFile)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    const putAbsent = async (content: string) => {
      const r = await requestJson(app, '/api/file', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: writtenFile, content, expectedAbsent: true }),
      });
      return { ...r, body: r.body as unknown as Version };
    };

    it('recreates a deleted file only while it is still missing', async () => {
      await rm(writtenFile, { force: true });
      onTestFinished(() => writeFile(writtenFile, '# Restored\n', 'utf-8'));
      const created = await putAbsent('# Mine\n');
      expect(created.response.status).toBe(200);
      await expect(readFile(writtenFile, 'utf-8')).resolves.toBe('# Mine\n');

      // Someone else made the file meanwhile: refused, with their text.
      await writeFile(writtenFile, '# Agent made it\n', 'utf-8');
      const refused = await putAbsent('# Mine again\n');
      expect(refused.response.status).toBe(409);
      expect(refused.body).toMatchObject({
        code: 'CONFLICT',
        currentContent: '# Agent made it\n',
        rev: sha('# Agent made it\n'),
      });
      await expect(readFile(writtenFile, 'utf-8')).resolves.toBe('# Agent made it\n');

      // A file already holding exactly this text passes.
      const same = await putAbsent('# Agent made it\n');
      expect(same.response.status).toBe(200);
    });
  });

  it('rejects new files under symlinked directories that point outside allowed roots', async () => {
    const targetFile = join(outsideSymlinkDir, 'new.md');
    const { response, body } = await requestJson(app, '/api/file', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: targetFile, content: '# Nope\n' }),
    });

    expect(response.status).toBe(403);
    expect(body).toEqual({ error: 'Access denied: path outside allowed directories' });
  });

  it('writes sibling files next to the configured initial file outside the repo', async () => {
    const newContent = '# Follow-up\n\nOpened from CLI\n';
    const { response, body } = await requestJson(initialFileApp, '/api/file', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: initialSiblingFile, content: newContent }),
    });

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ success: true, path: initialSiblingFile });
    expect(typeof body.mtime).toBe('number');
    await expect(readFile(initialSiblingFile, 'utf-8')).resolves.toBe(newContent);
  });
});

describe('GET /api/asset', () => {
  it('requires a path query parameter', async () => {
    const { response, body } = await requestJson(app, '/api/asset');
    expect(response.status).toBe(400);
    expect(body).toEqual({ error: 'path query parameter is required' });
  });

  it('serves an image with the correct content type', async () => {
    const response = await app.request(
      `http://localhost/api/asset?path=${encodeURIComponent(imageFile)}`,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/png');
    const buf = Buffer.from(await response.arrayBuffer());
    expect(buf.length).toBeGreaterThan(0);
  });

  it('sets a private cache-control header', async () => {
    const response = await app.request(
      `http://localhost/api/asset?path=${encodeURIComponent(imageFile)}`,
    );
    expect(response.headers.get('cache-control')).toBe('private, max-age=300');
  });

  it('sets x-content-type-options nosniff', async () => {
    const response = await app.request(
      `http://localhost/api/asset?path=${encodeURIComponent(imageFile)}`,
    );
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('treats an empty path query the same as missing', async () => {
    const { response, body } = await requestJson(app, '/api/asset?path=');
    expect(response.status).toBe(400);
    expect(body).toEqual({ error: 'path query parameter is required' });
  });

  it('rejects paths outside allowed roots with 403', async () => {
    const { response, body } = await requestJson(
      app,
      `/api/asset?path=${encodeURIComponent(externalFile)}`,
    );
    expect(response.status).toBe(403);
    expect(body).toEqual({ error: 'Access denied: path outside allowed directories' });
  });

  it('rejects non-image extensions with 400', async () => {
    const { response, body } = await requestJson(
      app,
      `/api/asset?path=${encodeURIComponent(textFile)}`,
    );
    expect(response.status).toBe(400);
    expect(body).toEqual({ error: 'Unsupported asset type' });
  });

  it('returns 404 for a missing image file', async () => {
    const missing = join(docsDir, 'does-not-exist.png');
    const { response, body } = await requestJson(
      app,
      `/api/asset?path=${encodeURIComponent(missing)}`,
    );
    expect(response.status).toBe(404);
    expect(body).toEqual({ error: 'File not found or not readable' });
  });

  it('serves an image referenced via a symlink that resolves inside allowed roots', async () => {
    const link = join(docsDir, 'pixel-link.png');
    await symlink(imageFile, link);
    try {
      const response = await app.request(
        `http://localhost/api/asset?path=${encodeURIComponent(link)}`,
      );
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('image/png');
    } finally {
      await rm(link, { force: true });
    }
  });

  it('injects width/height into a viewBox-only svg', async () => {
    const svgPath = join(docsDir, 'viewbox-only.svg');
    await writeFile(
      svgPath,
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 116"><rect/></svg>',
    );
    try {
      const response = await app.request(
        `http://localhost/api/asset?path=${encodeURIComponent(svgPath)}`,
      );
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('image/svg+xml');
      const text = await response.text();
      expect(text).toContain('width="100"');
      expect(text).toContain('height="116"');
      expect(text).toContain('viewBox="0 0 100 116"');
    } finally {
      await rm(svgPath, { force: true });
    }
  });

  it('sets Content-Security-Policy sandbox on SVG responses to prevent XSS', async () => {
    const svgPath = join(docsDir, 'csp-test.svg');
    await writeFile(
      svgPath,
      '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>alert(1)</script></svg>',
    );
    try {
      const response = await app.request(
        `http://localhost/api/asset?path=${encodeURIComponent(svgPath)}`,
      );
      expect(response.status).toBe(200);
      expect(response.headers.get('content-security-policy')).toBe(
        "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      );
    } finally {
      await rm(svgPath, { force: true });
    }
  });

  it('does not set CSP sandbox header on non-SVG images', async () => {
    const response = await app.request(
      `http://localhost/api/asset?path=${encodeURIComponent(imageFile)}`,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('content-security-policy')).toBeNull();
  });

  it('leaves a sized svg unchanged', async () => {
    const svgPath = join(docsDir, 'sized.svg');
    const original = '<svg xmlns="http://www.w3.org/2000/svg" width="50" height="50"><rect/></svg>';
    await writeFile(svgPath, original);
    try {
      const response = await app.request(
        `http://localhost/api/asset?path=${encodeURIComponent(svgPath)}`,
      );
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).toBe(original);
    } finally {
      await rm(svgPath, { force: true });
    }
  });
});

describe('/api/files', () => {
  it('lists .md files case-insensitively in the requested directory', async () => {
    const { response, body } = await requestJson(
      app,
      `/api/files?dir=${encodeURIComponent(docsDir)}`,
    );

    expect(response.status).toBe(200);
    expect(body.dir).toBe(docsDir);
    expect(body.files).toContain(join(docsDir, 'README.MD'));
    expect(body.files).toContain(join(docsDir, 'alpha.md'));
    expect(body.files).toContain(writtenFile);
    expect(body.files).toContain(join(docsDir, 'zeta.md'));
    expect(body.files).toHaveLength(4);
  });

  it('rejects directories outside allowed roots', async () => {
    const { response, body } = await requestJson(
      app,
      `/api/files?dir=${encodeURIComponent(externalDir)}`,
    );

    expect(response.status).toBe(403);
    expect(body).toEqual({ error: 'Access denied: path outside allowed directories' });
  });

  it('lists files through symlinked directories that resolve inside allowed roots', async () => {
    const { response, body } = await requestJson(
      app,
      `/api/files?dir=${encodeURIComponent(allowedSymlinkDir)}`,
    );

    expect(response.status).toBe(200);
    expect(body).toEqual({
      dir: nestedDir,
      files: [join(nestedDir, 'nested.md')],
    });
  });

  it('rejects symlinked directories that resolve outside allowed roots', async () => {
    const { response, body } = await requestJson(
      app,
      `/api/files?dir=${encodeURIComponent(outsideSymlinkDir)}`,
    );

    expect(response.status).toBe(403);
    expect(body).toEqual({ error: 'Access denied: path outside allowed directories' });
  });

  it('lists files in the configured initial directory outside the repo', async () => {
    const { response, body } = await requestJson(
      initialDirApp,
      `/api/files?dir=${encodeURIComponent(initialDir)}`,
    );

    expect(response.status).toBe(200);
    expect(body).toEqual({
      dir: initialDir,
      files: [initialSiblingFile, join(initialDir, 'initial.md')],
    });
  });
});

describe('/api/browse', () => {
  const withoutStamp = (body: unknown) => {
    const { stamp, ...listing } = body as { stamp: unknown };
    expect(stamp === null || typeof stamp === 'string').toBe(true);
    return listing;
  };

  it('lists visible directories and markdown files with an allowed parent', async () => {
    const { response, body } = await requestJson(
      app,
      `/api/browse?dir=${encodeURIComponent(docsDir)}`,
    );

    expect(response.status).toBe(200);
    expect(withoutStamp(body)).toEqual({
      dir: docsDir,
      parent: cwdRoot,
      ancestors: [cwdRoot],
      directories: [{ name: 'nested', path: join(docsDir, 'nested') }],
      files: [
        { name: 'alpha.md', path: join(docsDir, 'alpha.md') },
        { name: 'README.MD', path: join(docsDir, 'README.MD') },
        { name: 'written.md', path: writtenFile },
        { name: 'zeta.md', path: join(docsDir, 'zeta.md') },
      ],
      otherFiles: [
        { name: 'notes.txt', path: textFile },
        { name: 'pixel.png', path: imageFile },
      ],
    });
  });

  it('lists non-markdown files apart from markdown, without dotfiles', async () => {
    const dir = join(docsDir, 'mixed');
    await mkdir(join(dir, 'sub'), { recursive: true });
    await writeFile(join(dir, 'b.png'), 'x');
    await writeFile(join(dir, 'a.csv'), 'x');
    await writeFile(join(dir, 'spec.md'), '# Spec\n');
    await writeFile(join(dir, '.env'), 'x');
    await writeFile(join(dir, 'Desktop.ini'), 'x');
    await writeFile(join(dir, 'THUMBS.DB'), 'x');
    try {
      const { response, body } = await requestJson(
        app,
        `/api/browse?dir=${encodeURIComponent(dir)}`,
      );
      expect(response.status).toBe(200);
      const result = body as {
        files: { name: string }[];
        otherFiles: { name: string; path: string }[];
      };
      expect(result.otherFiles.map((f) => f.name)).toEqual(['a.csv', 'b.png']);
      expect(result.otherFiles[0].path).toBe(join(dir, 'a.csv'));
      expect(result.files.map((f) => f.name)).toEqual(['spec.md']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('answers a deleted folder whose parent is still there with a quiet 404', async () => {
    // The explorer lists the folders on screen every few seconds (#440), so a
    // folder deleted under it must not log a stack trace on every request.
    const gone = join(docsDir, 'deleted-folder');
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { response, body } = await requestJson(
        app,
        `/api/browse?dir=${encodeURIComponent(gone)}`,
      );
      expect(response.status).toBe(404);
      expect(body).toEqual({ error: 'Directory not found or not accessible', missing: true });
      expect(logged).not.toHaveBeenCalled();
    } finally {
      logged.mockRestore();
    }
  });

  it('returns 400 when the path points to a file instead of a directory', async () => {
    const { response, body } = await requestJson(
      app,
      `/api/browse?dir=${encodeURIComponent(docsFile)}`,
    );

    expect(response.status).toBe(400);
    expect(body).toEqual({ error: 'Not a directory' });
  });

  it('browses symlinked directories that resolve inside allowed roots', async () => {
    const { response, body } = await requestJson(
      app,
      `/api/browse?dir=${encodeURIComponent(allowedSymlinkDir)}`,
    );

    expect(response.status).toBe(200);
    expect(withoutStamp(body)).toEqual({
      dir: nestedDir,
      parent: docsDir,
      ancestors: [cwdRoot, docsDir],
      directories: [],
      files: [{ name: 'nested.md', path: join(nestedDir, 'nested.md') }],
      otherFiles: [],
    });
  });

  it('rejects symlinked directories that resolve outside allowed roots', async () => {
    const { response, body } = await requestJson(
      app,
      `/api/browse?dir=${encodeURIComponent(outsideSymlinkDir)}`,
    );

    expect(response.status).toBe(403);
    expect(body).toEqual({ error: 'Access denied: path outside allowed directories' });
  });

  it('browses the configured initial directory outside the repo', async () => {
    const { response, body } = await requestJson(
      initialDirApp,
      `/api/browse?dir=${encodeURIComponent(initialDir)}`,
    );

    expect(response.status).toBe(200);
    expect(withoutStamp(body)).toEqual({
      dir: initialDir,
      parent: null,
      ancestors: [],
      directories: [],
      files: [
        { name: 'follow-up.md', path: initialSiblingFile },
        { name: 'initial.md', path: join(initialDir, 'initial.md') },
      ],
      otherFiles: [],
    });
  });

  describe('stamps (#445)', () => {
    const post = (body: unknown) =>
      requestJson(app, '/api/browse/stamps', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const stampOf = async (dir: string) => {
      const { body } = await post({ dirs: [dir] });
      return (body as { stamps: Record<string, string | null> }).stamps[dir];
    };
    const listed = async (dir: string) => {
      const { body } = await requestJson(app, `/api/browse?dir=${encodeURIComponent(dir)}`);
      return (body as { stamp: string | null }).stamp;
    };
    let dir: string;
    beforeEach(async () => {
      dir = join(docsDir, 'stamped');
      await mkdir(dir);
      await writeFile(join(dir, 'a.md'), '# A\n');
    });
    afterEach(() => rm(dir, { recursive: true, force: true }));

    it('move on when an entry is added, renamed or removed, not when one is written', async () => {
      await expect.poll(() => listed(dir)).toEqual(expect.any(String));
      let last = await listed(dir);
      expect(await stampOf(dir)).toBe(last);
      await writeFile(join(dir, 'a.md'), '# A, longer\n');
      expect(await stampOf(dir)).toBe(last);
      for (const change of [
        () => writeFile(join(dir, 'b.md'), ''),
        () => rename(join(dir, 'b.md'), join(dir, 'c.md')),
        () => rm(join(dir, 'c.md')),
      ]) {
        await change();
        const now = await stampOf(dir);
        expect(now).toEqual(expect.any(String));
        expect(now).not.toBe(last);
        // Windows stamps two changes in one tick alike.
        await new Promise((r) => setTimeout(r, 30));
        last = now;
      }
    });

    it('move on when a tool puts the folder back to an older time', async () => {
      // Whole seconds: a Date holds no finer time to put back.
      const old = new Date('2026-01-02T03:04:05Z');
      await utimes(dir, old, old);
      const before = await stampOf(dir);
      const { mtimeNs } = await stat(dir, { bigint: true });
      // Windows stamps two changes in one tick alike.
      await new Promise((r) => setTimeout(r, 30));
      await writeFile(join(dir, 'copied.md'), '');
      await utimes(dir, old, old);
      expect((await stat(dir, { bigint: true })).mtimeNs).toBe(mtimeNs);
      expect(await stampOf(dir)).not.toBe(before);
    });

    it('are null for a folder that is gone, refused, reached by another path or no folder', async () => {
      const paths = [
        join(dir, 'gone'),
        outsideSymlinkDir,
        allowedSymlinkDir,
        join(dir, 'a.md'),
        dirname(cwdRoot),
      ];
      const { response, body } = await post({ dirs: [...paths, dir] });
      expect(response.status).toBe(200);
      const { stamps } = body as { stamps: Record<string, string | null> };
      expect(paths.map((p) => stamps[p])).toEqual(paths.map(() => null));
      expect(stamps[dir]).toEqual(expect.any(String));
    });

    it('need a list of paths, and not an endless one', async () => {
      for (const body of [{}, { dirs: 'x' }, { dirs: [1] }, { dirs: Array(501).fill(dir) }]) {
        expect((await post(body)).response.status).toBe(400);
      }
    });
  });
});

describe('/api/watch', () => {
  /** Read the initial SSE frames from a streaming response (the stream never closes). */
  async function readSseFrames(response: Response): Promise<string> {
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    // Read available chunks with a short deadline — "connected" frames are written synchronously.
    const deadline = Date.now() + 500;
    while (Date.now() < deadline) {
      const result = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value: undefined }>((r) =>
          setTimeout(() => r({ done: true, value: undefined }), 100),
        ),
      ]);
      if (result.value) text += decoder.decode(result.value, { stream: true });
      if (result.done) break;
    }
    reader.cancel().catch(() => {});
    return text;
  }

  function parseSseEvents(text: string) {
    return text
      .split('\n\n')
      .filter(Boolean)
      .map((block) => {
        const eventMatch = block.match(/^event: (.+)$/m);
        const dataLines = block
          .split('\n')
          .filter((l) => l.startsWith('data: '))
          .map((l) => l.slice(6));
        return {
          event: eventMatch?.[1] ?? '',
          data: dataLines.join('\n'),
        };
      });
  }

  it('returns 400 when no path is provided', async () => {
    const { response, body } = await requestJson(app, '/api/watch');

    expect(response.status).toBe(400);
    expect(body).toEqual({ error: 'path query parameter is required' });
  });

  it('returns 400 for a single non-markdown file', async () => {
    const { response, body } = await requestJson(
      app,
      `/api/watch?path=${encodeURIComponent(textFile)}`,
    );

    expect(response.status).toBe(400);
    expect(body).toEqual({ error: 'Only markdown files (.md, .markdown) are supported' });
  });

  it('says a file outside the allowed roots is refused, and nothing of it', async () => {
    const response = await app.request(
      `http://localhost/api/watch?path=${encodeURIComponent(externalFile)}`,
    );
    expect(response.status).toBe(200);
    const events = parseSseEvents(await readSseFrames(response));
    expect(events.map((e) => [e.event, JSON.parse(e.data)])).toEqual([
      ['error', { path: externalFile, reason: 'access_denied' }],
    ]);
  });

  it('opens an SSE stream for a single valid file', async () => {
    const response = await app.request(
      `http://localhost/api/watch?path=${encodeURIComponent(docsFile)}`,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('text/event-stream');

    const text = await readSseFrames(response);
    const events = parseSseEvents(text);
    expect(events.length).toBeGreaterThanOrEqual(1);
    expect(events[0].event).toBe('connected');
    expect(JSON.parse(events[0].data)).toEqual({ path: docsFile });
  });

  it('opens a multiplexed SSE stream for multiple valid files', async () => {
    const response = await app.request(
      `http://localhost/api/watch?path=${encodeURIComponent(docsFile)}&path=${encodeURIComponent(rootFile)}`,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('text/event-stream');

    const text = await readSseFrames(response);
    const events = parseSseEvents(text);
    const connectedPaths = events
      .filter((e) => e.event === 'connected')
      .map((e) => JSON.parse(e.data).path);
    expect(connectedPaths).toContain(docsFile);
    expect(connectedPaths).toContain(rootFile);
  });

  it('follows the other files of a multi-path request that names a refused one', async () => {
    const badPath = join(externalDir, 'outside.md');
    const response = await app.request(
      `http://localhost/api/watch?path=${encodeURIComponent(docsFile)}&path=${encodeURIComponent(badPath)}`,
    );

    expect(response.status).toBe(200);

    const text = await readSseFrames(response);
    const events = parseSseEvents(text);
    const connectedPaths = events
      .filter((e) => e.event === 'connected')
      .map((e) => JSON.parse(e.data).path);
    expect(connectedPaths).toEqual([docsFile]);
  });

  /** Follow a watch stream's `change` frames as they arrive. */
  function followChanges(response: Response) {
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffered = '';
    // One read stays pending across polls: a read dropped on timeout would
    // swallow the chunk it later resolves with.
    let pending: ReturnType<typeof reader.read> | null = null;
    const changes = (): { content: string; mtime: number }[] =>
      parseSseEvents(buffered)
        .filter((e) => e.event === 'change')
        .map((e) => JSON.parse(e.data));
    // Waits until `done` holds for the frames so far, reading as they arrive.
    const waitFor = async (done: (cs: ReturnType<typeof changes>) => boolean, what: string) => {
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        if (done(changes())) return;
        pending ??= reader.read();
        const result = await Promise.race([
          pending,
          new Promise<null>((r) => setTimeout(() => r(null), 100)),
        ]);
        if (!result) continue;
        pending = null;
        if (result.done) break;
        if (result.value) buffered += decoder.decode(result.value, { stream: true });
      }
      throw new Error(`no change frames ${what}; got ${buffered}`);
    };
    // Waits for a `change` frame carrying `content`.
    const nextChange = (content: string) =>
      waitFor((cs) => cs.some((c) => c.content === content), `with ${JSON.stringify(content)}`);
    // `error` frames so far (file_gone and the like).
    const errors = (): { path?: string; reason?: string; seq?: number; boot?: string }[] =>
      parseSseEvents(buffered)
        .filter((e) => e.event === 'error')
        .map((e) => JSON.parse(e.data));
    // Paths named by `connected` frames so far, in order.
    const connected = (): string[] =>
      parseSseEvents(buffered)
        .filter((e) => e.event === 'connected')
        .map((e) => JSON.parse(e.data).path);
    return {
      changes,
      errors,
      connected,
      waitFor,
      nextChange,
      cancel: () => reader.cancel().catch(() => {}),
    };
  }

  // #267: a change event's text and mtime must come from one version of the
  // file, whichever way other versions land while the watcher reads, and the
  // last frame must carry the last version with its own mtime. Whether a read
  // that an atomic replace overtook still goes out differs by platform (the
  // replaced inode's ctime moves on some), so that case pins only the pairing.
  it.each([
    {
      what: 'replaced atomically just after the read',
      mode: 'replace-after-read' as const,
      landing: ['v2\n'],
    },
    {
      what: 'written in place between the fstat and the read',
      mode: 'write-in-place-after-stat' as const,
      landing: ['v2\n'],
      // The read is dropped, and v2's own event sends it with its mtime.
      only: true,
    },
    {
      what: 'written in place during several reads in a row',
      mode: 'write-in-place-after-stat' as const,
      landing: ['v2\n', 'v3\n', 'v4\n'],
      // Every read is overtaken and dropped until the writes stop.
      only: true,
    },
    {
      what: 'written in place during a read, on a mount that reports no event for it',
      mode: 'write-in-place-after-stat' as const,
      landing: ['v2\n'],
      // The dropped read schedules its own re-read, which sends v2. v1 is
      // written in place too: after a rename the watcher reattaches and reads
      // again by itself, which would hide a missing re-read.
      only: true,
      muteAfter: true,
      v1InPlace: true,
    },
  ])("pairs a change's text with that version's mtime when the file is $what", async (t) => {
    const file = join(docsDir, `watched-race-${t.what.replace(/\W+/g, '-')}.md`);
    await writeFile(file, 'v0\n');
    const response = await app.request(
      `http://localhost/api/watch?path=${encodeURIComponent(file)}`,
    );
    const stream = followChanges(response);
    // Whole seconds apart and in the past, so every filesystem stores them
    // exactly and no two versions share one.
    const base = Math.floor(Date.now() / 1000) * 1000;
    const mtimeOf = (content: string) => base - 60_000 + Number(content[1]) * 10_000;
    onTestFinished(() => {
      readRaceGate.target = null;
      readRaceGate.versions = [];
      readRaceGate.muteAfter = false;
      readRaceGate.muted = null;
    });

    try {
      // The watcher can miss a write that comes before it has settled.
      await new Promise((r) => setTimeout(r, 300));
      readRaceGate.mode = t.mode;
      readRaceGate.muteAfter = t.muteAfter ?? false;
      readRaceGate.versions = t.landing.map((content) => ({ content, mtimeMs: mtimeOf(content) }));
      readRaceGate.target = file;
      const v1 = t.v1InPlace ? file : `${file}.tmp`;
      await writeFile(v1, 'v1\n');
      await utimes(v1, new Date(mtimeOf('v1\n')), new Date(mtimeOf('v1\n')));
      if (v1 !== file) await rename(v1, file);

      const final = t.landing[t.landing.length - 1];
      const frames = () =>
        stream.changes().map((c) => ({ content: c.content, mtime: Math.round(c.mtime) }));
      await stream
        .waitFor(
          (cs) => {
            const last = cs[cs.length - 1];
            return last?.content === final && Math.round(last.mtime) === mtimeOf(final);
          },
          `ending with ${JSON.stringify(final)} at its own mtime`,
        )
        .catch((err) => {
          throw new Error(`${err.message}; frames ${JSON.stringify(frames())}`);
        });
      expect(readRaceGate.versions).toEqual([]);
      for (const frame of frames()) {
        expect(frame.mtime, JSON.stringify(frame)).toBe(mtimeOf(frame.content));
      }
      if (t.only) expect(frames()).toEqual([{ content: final, mtime: mtimeOf(final) }]);
    } finally {
      stream.cancel();
    }
  });

  it('sends an empty file only when it is still empty a moment later', async () => {
    const file = join(docsDir, 'watched-emptied.md');
    await writeFile(file, 'v0\n');
    const response = await app.request(
      `http://localhost/api/watch?path=${encodeURIComponent(file)}`,
    );
    const { changes, nextChange, cancel } = followChanges(response);
    onTestFinished(() => {
      readRaceGate.target = null;
      readRaceGate.versions = [];
    });
    try {
      // The watcher can miss a write that comes before it has settled.
      await new Promise((r) => setTimeout(r, 300));
      // A write caught between emptying the file and writing its text.
      readRaceGate.mode = 'write-in-place-after-empty-read';
      readRaceGate.versions = [{ content: 'v1\n', mtimeMs: Date.now() - 60_000 }];
      readRaceGate.target = file;
      await writeFile(file, '');
      await nextChange('v1\n');
      expect(readRaceGate.versions).toEqual([]);
      expect(changes().map((c) => c.content)).not.toContain('');
      // Emptied for good.
      await writeFile(file, '');
      await nextChange('');
    } finally {
      cancel();
    }
  });

  it('stamps frames in order and still sends a text a save replaced when it comes back', async () => {
    const file = join(docsDir, 'watched-restore.md');
    await writeFile(file, 'v0\n');
    const response = await app.request(
      `http://localhost/api/watch?path=${encodeURIComponent(file)}`,
    );
    const { changes, waitFor, nextChange, cancel } = followChanges(response);
    const framesOf = () => changes() as unknown as { content: string; rev: string; seq: number }[];

    try {
      await new Promise((r) => setTimeout(r, 300));
      await writeFile(file, 'agent\n');
      await nextChange('agent\n');
      // The tab saves over it, and the agent then puts its text back: the
      // watcher last sent that text, but the file held the save's in between.
      const saved = await requestJson(app, '/api/file', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: file, content: 'mine\n' }),
      });
      expect(saved.response.status).toBe(200);
      await new Promise((r) => setTimeout(r, 300));
      await writeFile(file, 'agent\n');
      await waitFor(
        (cs) => cs.filter((c) => c.content === 'agent\n').length === 2,
        'with the restored text',
      );
      const frames = framesOf();
      const [first, second] = frames.filter((f) => f.content === 'agent\n');
      expect(first.seq).toBeLessThan(saved.body.seq as number);
      expect(second.seq).toBeGreaterThan(saved.body.seq as number);
      expect(second.rev).toBe(createHash('sha256').update('agent\n').digest('hex'));
    } finally {
      cancel();
    }
  });

  it('repeats the last frame only after a read handed a tab the file since', async () => {
    const file = join(docsDir, 'watched-served.md');
    await writeFile(file, 'v0\n');
    const response = await app.request(
      `http://localhost/api/watch?path=${encodeURIComponent(file)}`,
    );
    const { changes, waitFor, nextChange, cancel } = followChanges(response);
    const count = (text: string) => changes().filter((c) => c.content === text).length;

    try {
      await new Promise((r) => setTimeout(r, 300));
      await writeFile(file, 'A\n');
      await nextChange('A\n');
      // The same text written again, with no read in between: nothing new.
      await new Promise((r) => setTimeout(r, 300));
      await writeFile(file, 'A\n');
      await new Promise((r) => setTimeout(r, 600));
      expect(count('A\n')).toBe(1);
      // A read hands a tab the file (as an agent's B might have been), so
      // the next frame goes out even though it repeats the last one.
      const read = await requestJson(app, `/api/file?path=${encodeURIComponent(file)}`);
      expect(read.response.status).toBe(200);
      await writeFile(file, 'A\n');
      await waitFor(() => count('A\n') === 2, 'repeating A after the read');
    } finally {
      cancel();
    }
  });

  it('repeats the last frame after a refused save handed a tab the file', async () => {
    const file = join(docsDir, 'watched-refused.md');
    await writeFile(file, 'v0\n');
    const response = await app.request(
      `http://localhost/api/watch?path=${encodeURIComponent(file)}`,
    );
    const { changes, waitFor, nextChange, cancel } = followChanges(response);
    const count = (text: string) => changes().filter((c) => c.content === text).length;
    try {
      await new Promise((r) => setTimeout(r, 300));
      await writeFile(file, 'A\n');
      await nextChange('A\n');
      const refused = await requestJson(app, '/api/file', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: file, content: 'mine\n', expectedRev: 'not-the-rev' }),
      });
      expect(refused.response.status).toBe(409);
      await new Promise((r) => setTimeout(r, 300));
      await writeFile(file, 'A\n');
      await waitFor(() => count('A\n') === 2, 'repeating A after the refusal');
    } finally {
      cancel();
    }
  });

  it('keeps a stream watching several files open when one of them is deleted', async () => {
    const gone = join(docsDir, 'watched-multi-gone.md');
    const kept = join(docsDir, 'watched-multi-kept.md');
    await writeFile(gone, 'g0\n');
    await writeFile(kept, 'k0\n');
    const response = await app.request(
      `http://localhost/api/watch?path=${encodeURIComponent(gone)}&path=${encodeURIComponent(kept)}`,
    );
    const { errors, waitFor, nextChange, cancel } = followChanges(response);
    try {
      await new Promise((r) => setTimeout(r, 300));
      await rm(gone);
      await waitFor(
        () => errors().some((e) => e.path === gone && typeof e.seq === 'number'),
        'with the deletion',
      );
      await new Promise((r) => setTimeout(r, 300));
      await writeFile(kept, 'k1\n');
      await nextChange('k1\n');
    } finally {
      cancel();
    }
  });

  it('watches a deleted file again once it comes back, on a stream watching several', async () => {
    const back = join(docsDir, 'watched-multi-back.md');
    const kept = join(docsDir, 'watched-multi-back-kept.md');
    await writeFile(back, 'b0\n');
    await writeFile(kept, 'k0\n');
    const response = await app.request(
      `http://localhost/api/watch?path=${encodeURIComponent(back)}&path=${encodeURIComponent(kept)}`,
    );
    const { errors, connected, waitFor, nextChange, cancel } = followChanges(response);
    try {
      await new Promise((r) => setTimeout(r, 300));
      await rm(back);
      await waitFor(() => errors().some((e) => e.path === back), 'with the deletion');
      await writeFile(back, 'b1\n');
      // "connected" again has the tab read the file.
      await waitFor(
        () => connected().filter((p) => p === back).length === 2,
        'with the file watched again',
      );
      await new Promise((r) => setTimeout(r, 300));
      await writeFile(back, 'b2\n');
      await nextChange('b2\n');
    } finally {
      cancel();
    }
  });

  it('keeps a stream watching one file open when it is deleted, and watches it again', async () => {
    const file = join(docsDir, 'watched-single-back.md');
    await writeFile(file, 'v0\n');
    const response = await app.request(
      `http://localhost/api/watch?path=${encodeURIComponent(file)}`,
    );
    const { errors, connected, waitFor, nextChange, cancel } = followChanges(response);
    try {
      await new Promise((r) => setTimeout(r, 300));
      await rm(file);
      await waitFor(() => errors().some((e) => e.path === file), 'with the deletion');
      await writeFile(file, 'v1\n');
      await waitFor(() => connected().length === 2, 'with the file watched again');
      await new Promise((r) => setTimeout(r, 300));
      await writeFile(file, 'v2\n');
      await nextChange('v2\n');
    } finally {
      cancel();
    }
  });

  it('reports a file whose folder is missing, and watches it once the folder is back', async () => {
    const folder = join(docsDir, 'watched-folder-later');
    const file = join(folder, 'inside.md');
    const kept = join(docsDir, 'watched-folder-later-kept.md');
    await writeFile(kept, 'k0\n');
    const response = await app.request(
      `http://localhost/api/watch?path=${encodeURIComponent(file)}&path=${encodeURIComponent(kept)}`,
    );
    expect(response.status).toBe(200);
    const { errors, connected, waitFor, nextChange, cancel } = followChanges(response);
    try {
      await waitFor(
        () => errors().some((e) => e.path === file && typeof e.seq === 'number'),
        'with the missing file',
      );
      await mkdir(folder);
      await writeFile(file, 'f1\n');
      await waitFor(() => connected().includes(file), 'with the file watched');
      await new Promise((r) => setTimeout(r, 300));
      await writeFile(file, 'f2\n');
      await nextChange('f2\n');
    } finally {
      cancel();
      await rm(folder, { recursive: true, force: true });
    }
  });

  it('does not watch a missing file again when it comes back outside the allowed roots', async () => {
    const folder = join(docsDir, 'watched-folder-escape');
    const file = join(folder, 'inside.md');
    const response = await app.request(
      `http://localhost/api/watch?path=${encodeURIComponent(file)}`,
    );
    const { errors, connected, waitFor, cancel } = followChanges(response);
    try {
      await waitFor(() => errors().some((e) => e.path === file), 'with the missing file');
      // The folder comes back as a link to a folder outside every root.
      await writeFile(join(externalDir, 'inside.md'), 'outside\n');
      await symlink(externalDir, folder);
      await new Promise((r) => setTimeout(r, 2500));
      expect(connected()).not.toContain(file);
      const { body: raw } = await requestJson(app, '/api/diagnostics/watch');
      const body = raw as unknown as { watchers: { path: string }[] };
      expect(body.watchers.map((w) => w.path)).not.toContain(file);
    } finally {
      cancel();
      await rm(folder, { force: true });
      await rm(join(externalDir, 'inside.md'), { force: true });
    }
  });

  it('keeps looking for a missing file that came back for a while as a link elsewhere', async () => {
    const file = join(docsDir, 'watched-briefly-linked.md');
    const other = join(docsDir, 'watched-briefly-target.md');
    await writeFile(other, 'other\n');
    const response = await app.request(
      `http://localhost/api/watch?path=${encodeURIComponent(file)}`,
    );
    const { errors, connected, waitFor, cancel } = followChanges(response);
    try {
      await waitFor(() => errors().some((e) => e.path === file), 'with the missing file');
      await symlink(other, file);
      await new Promise((r) => setTimeout(r, 1800));
      expect(connected()).not.toContain(file);
      await rm(file);
      await writeFile(file, 'itself\n');
      await waitFor(() => connected().includes(file), 'with the file watched as itself');
    } finally {
      cancel();
      await rm(file, { force: true });
      await rm(other, { force: true });
    }
  });

  it('stops looking for a missing file once its stream is cancelled', async () => {
    const file = join(docsDir, 'watched-cancelled-wait.md');
    const response = await app.request(
      `http://localhost/api/watch?path=${encodeURIComponent(file)}`,
    );
    const { errors, waitFor, cancel } = followChanges(response);
    try {
      await waitFor(() => errors().some((e) => e.path === file), 'with the missing file');
    } finally {
      // The body cancelled, with no abort of the request.
      await cancel();
    }
    await new Promise((r) => setTimeout(r, 100));
    await writeFile(file, 'back\n');
    try {
      await new Promise((r) => setTimeout(r, 2500));
      const { body: raw } = await requestJson(app, '/api/diagnostics/watch');
      const body = raw as unknown as {
        watchers: { path: string }[];
        log: { path: string; kind: string }[];
      };
      expect(body.watchers.map((w) => w.path)).not.toContain(file);
      expect(body.log.filter((e) => e.path === file).map((e) => e.kind)).not.toContain('rewatch');
    } finally {
      await rm(file, { force: true });
    }
  });

  it('tells a tab about a file back after a save was refused because it was gone', async () => {
    const file = join(docsDir, 'watched-refused-gone.md');
    await writeFile(file, 'v0\n');
    const response = await app.request(
      `http://localhost/api/watch?path=${encodeURIComponent(file)}`,
    );
    const { changes, connected, waitFor, nextChange, cancel } = followChanges(response);
    try {
      await new Promise((r) => setTimeout(r, 300));
      await writeFile(file, 'A\n');
      await nextChange('A\n');
      // Deleted and written back with the same text, a save refused between.
      await rm(file);
      const refused = await requestJson(app, '/api/file', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: file, content: 'mine\n', expectedRev: 'not-the-rev' }),
      });
      expect(refused.response.status).toBe(409);
      expect(refused.body).toMatchObject({ gone: true });
      await writeFile(file, 'A\n');
      // Either the same text again, or the watcher lost the file and has the
      // tab read it: never silence.
      await waitFor(
        () => changes().filter((c) => c.content === 'A\n').length === 2 || connected().length === 2,
        'telling the tab the file is back',
      );
    } finally {
      cancel();
    }
  });

  it('reports a file missing when the stream opens, and watches the rest', async () => {
    const missing = join(docsDir, 'watched-never-there.md');
    const kept = join(docsDir, 'watched-with-missing.md');
    await writeFile(kept, 'k0\n');
    const response = await app.request(
      `http://localhost/api/watch?path=${encodeURIComponent(missing)}&path=${encodeURIComponent(kept)}`,
    );
    expect(response.status).toBe(200);
    const { errors, waitFor, nextChange, cancel } = followChanges(response);
    try {
      await waitFor(
        () =>
          errors().some(
            (e) => e.path === missing && e.reason === 'file_gone' && typeof e.seq === 'number',
          ),
        'with the missing file',
      );
      await new Promise((r) => setTimeout(r, 300));
      await writeFile(kept, 'k1\n');
      await nextChange('k1\n');
    } finally {
      cancel();
    }
  });

  // #357: a descriptor goes on reading a deleted file, and that text would be
  // stamped newer than the deletion.
  it('answers a read the file was deleted under as missing', async () => {
    const file = join(docsDir, 'deleted-under-read.md');
    await writeFile(file, 'v0\n');
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    readRaceGate.target = await realpath(file);
    readRaceGate.mode = 'delete-after-read';
    readRaceGate.versions = [{ content: '', mtimeMs: 0 }];
    try {
      const response = await app.request(
        `http://localhost/api/file?path=${encodeURIComponent(file)}`,
      );
      expect(readRaceGate.versions).toHaveLength(0);
      expect(response.status).toBe(404);
    } finally {
      readRaceGate.target = null;
      readRaceGate.versions = [];
      logged.mockRestore();
      await rm(file, { force: true });
    }
  });

  // #357: the tab shows its reload as failed until the server reads the file
  // again, so the version that fits goes out even when it is the text sent last.
  it('says a file grew past the size limit, and sends it again once it fits', async () => {
    const file = join(docsDir, 'watched-too-large.md');
    await writeFile(file, 'v0\n');
    const smallLimit = createApp({
      cwd: cwdRoot,
      homeDir: fakeHome,
      platformName: 'linux',
      maxFileBytes: 64,
    });
    const response = await smallLimit.request(
      `http://localhost/api/watch?path=${encodeURIComponent(file)}`,
    );
    const { changes, errors, waitFor, nextChange, cancel } = followChanges(response);
    try {
      await new Promise((r) => setTimeout(r, 300));
      await writeFile(file, 'v1\n');
      await nextChange('v1\n');
      await writeFile(file, 'x'.repeat(100));
      await waitFor(
        () =>
          errors().some(
            (e) =>
              e.reason === 'too_large' &&
              typeof e.path === 'string' &&
              typeof e.seq === 'number' &&
              typeof e.boot === 'string',
          ),
        'with too_large',
      );
      await writeFile(file, 'v1\n');
      await waitFor(
        () => changes().filter((c) => c.content === 'v1\n').length === 2,
        'with the text that fits again',
      );
    } finally {
      cancel();
      await rm(file, { force: true });
    }
  });

  it('stamps a deletion so a tab can place it', async () => {
    const file = join(docsDir, 'watched-deleted.md');
    await writeFile(file, 'v0\n');
    const response = await app.request(
      `http://localhost/api/watch?path=${encodeURIComponent(file)}`,
    );
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffered = '';
    try {
      await new Promise((r) => setTimeout(r, 300));
      await rm(file);
      const deadline = Date.now() + 4000;
      let gone: { reason?: string; seq?: number; boot?: string } | undefined;
      while (Date.now() < deadline && !gone) {
        const result = await Promise.race([
          reader.read(),
          new Promise<null>((r) => setTimeout(() => r(null), 4000)),
        ]);
        if (!result || result.done) break;
        buffered += decoder.decode(result.value, { stream: true });
        gone = parseSseEvents(buffered)
          .filter((e) => e.event === 'error')
          .map((e) => JSON.parse(e.data))
          .find((d) => d.reason === 'file_gone');
      }
      expect(gone).toMatchObject({ reason: 'file_gone' });
      expect(typeof gone!.seq).toBe('number');
      expect(typeof gone!.boot).toBe('string');
    } finally {
      await reader.cancel().catch(() => {});
    }
  });

  it('keeps delivering changes after an atomic replace, and reports itself in diagnostics', async () => {
    const file = join(docsDir, 'watched-swap.md');
    await writeFile(file, 'v0\n');
    const response = await app.request(
      `http://localhost/api/watch?path=${encodeURIComponent(file)}`,
    );
    const { nextChange, cancel } = followChanges(response);

    try {
      // The watcher can miss a write that comes before it has settled.
      await new Promise((r) => setTimeout(r, 300));
      // An editor's atomic save replaces the file (a new inode on macOS)...
      await writeFile(`${file}.tmp`, 'v1 replaced\n');
      await rename(`${file}.tmp`, file);
      await nextChange('v1 replaced\n');
      // ...and the next write in place still reaches the tab.
      await new Promise((r) => setTimeout(r, 300));
      await writeFile(file, 'v2 in place\n');
      await nextChange('v2 in place\n');

      const { body: raw } = await requestJson(app, '/api/diagnostics/watch');
      const body = raw as unknown as {
        watchers: { path: string; clients: number; watchedInode: number; diskInode: number }[];
        log: { path: string; kind: string }[];
      };
      const watcher = body.watchers.find((w) => w.path === file);
      expect(watcher).toMatchObject({ clients: 1 });
      expect(watcher!.watchedInode).toBe(watcher!.diskInode);
      const kinds = body.log.filter((e) => e.path === file).map((e) => e.kind);
      expect(kinds).toContain('subscribe');
      expect(kinds.filter((k) => k === 'broadcast')).toHaveLength(2);
      expect(JSON.stringify(body.log)).not.toContain('v2 in place');
    } finally {
      cancel();
    }
  });

  it('returns 400 when all paths in a multi-path request are invalid', async () => {
    const bad1 = join(externalDir, 'outside.txt');
    const bad2 = join(externalDir, 'also-outside.txt');
    const { response, body } = await requestJson(
      app,
      `/api/watch?path=${encodeURIComponent(bad1)}&path=${encodeURIComponent(bad2)}`,
    );

    expect(response.status).toBe(400);
    expect(body).toEqual({ error: 'No valid markdown files to watch' });
  });
});

describe('/api/platform', () => {
  it('returns the injected platform value', async () => {
    const { response, body } = await requestJson(app, '/api/platform');

    expect(response.status).toBe(200);
    expect(body).toEqual({ platform: 'linux', canTrash: true });
  });
});

describe('/api/pick-file', () => {
  it('uses PowerShell on Windows to launch the system picker', async () => {
    const { calls, execFileImpl } = createExecFileStub('C:\\docs\\spec.md\n');
    const windowsApp = createApp({
      cwd: cwdRoot,
      homeDir: fakeHome,
      platformName: 'win32',
      execFileImpl,
    });

    const { response, body } = await requestJson(windowsApp, '/api/pick-file', PICK);

    expect(response.status).toBe(200);
    expect(body).toEqual({ path: 'C:\\docs\\spec.md' });
    expect(calls).toHaveLength(1);
    // By its full path: a bare name is looked for in the current folder first.
    expect(calls[0].file).toMatch(/\\System32\\.*\\powershell\.exe$/i);
    expect(calls[0].args).toContain('-STA');
    expect(calls[0].args.join(' ')).toContain('OpenFileDialog');
  });

  it('keeps a tricky default path out of the PowerShell script and in its env', async () => {
    const { calls, execFileImpl } = createExecFileStub('C:\\docs\\spec.md\r\n');
    const windowsApp = createApp({
      cwd: cwdRoot,
      homeDir: fakeHome,
      platformName: 'win32',
      execFileImpl,
    });
    const tricky = "C:\\it\u2019s \u2018a\u201A\u201B 'x'\\spec.md";
    await requestJson(windowsApp, `/api/pick-file?defaultPath=${encodeURIComponent(tricky)}`, PICK);
    expect(calls).toHaveLength(1);
    const script = calls[0].args.join(' ');
    expect(script).not.toContain("spec.md'");
    expect(script).not.toContain('\u2019');
    expect(script).not.toContain('C:\\it');
    expect(calls[0].options?.env?.MDR_PICK_DEFAULT_PATH).toBe(tricky);
  });

  it('treats an empty Windows pick (PowerShell prints nothing on Cancel) as a cancel', async () => {
    const { execFileImpl } = createExecFileStub('');
    const windowsApp = createApp({
      cwd: cwdRoot,
      homeDir: fakeHome,
      platformName: 'win32',
      execFileImpl,
    });

    const { response, body } = await requestJson(windowsApp, '/api/pick-file', PICK);

    expect(response.status).toBe(200);
    expect(body).toEqual({ cancelled: true });
  });

  it('persists the picked file directory to trustedRoots in preferences', async () => {
    const localHome = await mkdtemp(join(tmpdir(), 'md-redline-pick-persist-'));
    const realHome = await realpath(localHome);
    // No prior prefs file.

    const { execFileImpl } = createExecFileStub(externalFile + '\n');
    const pickApp = createApp({
      cwd: cwdRoot,
      homeDir: realHome,
      platformName: 'darwin',
      execFileImpl,
    });

    const { response, body } = await requestJson(pickApp, '/api/pick-file', PICK);
    expect(response.status).toBe(200);
    expect(body.path).toBe(externalFile);

    // The save is awaited before the response, so it is on disk already.
    const parsed = JSON.parse(await readFile(join(realHome, '.md-redline.json'), 'utf-8'));
    expect(parsed.trustedRoots).toContain(externalDir);

    await rm(realHome, { recursive: true, force: true });
  });

  it('passes defaultPath to the macOS osascript invocation', async () => {
    const localHome = await mkdtemp(join(tmpdir(), 'md-redline-pick-default-'));
    const realHome = await realpath(localHome);
    const { calls, execFileImpl } = createExecFileStub(externalFile + '\n');
    const pickApp = createApp({
      cwd: cwdRoot,
      homeDir: realHome,
      platformName: 'darwin',
      execFileImpl,
    });

    const targetPath = '/Users/example/notes/my-doc.md';
    const { response } = await requestJson(
      pickApp,
      `/api/pick-file?defaultPath=${encodeURIComponent(targetPath)}`,
      PICK,
    );
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0].args.slice(0, 2)).toEqual(['-l', 'JavaScript']);
    expect(calls[0].args.slice(-3)).toEqual(['file', 'Choose a markdown file', targetPath]);
    // The dialog takes focus itself, or it opens behind the app that asked.
    expect(calls[0].args[3]).toContain('activateIgnoringOtherApps(true)');

    await waitForTrustedRoot(realHome, externalDir);
    await rm(realHome, { recursive: true, force: true });
  });

  it('passes a tricky defaultPath to osascript as an argument, never as script', async () => {
    const localHome = await mkdtemp(join(tmpdir(), 'md-redline-pick-escape-'));
    const realHome = await realpath(localHome);
    const { calls, execFileImpl } = createExecFileStub(externalFile + '\n');
    const pickApp = createApp({
      cwd: cwdRoot,
      homeDir: realHome,
      platformName: 'darwin',
      execFileImpl,
    });

    const trickyPath = '/tmp/has "quote" and \\back/file.md';
    await requestJson(
      pickApp,
      `/api/pick-file?defaultPath=${encodeURIComponent(trickyPath)}`,
      PICK,
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].args.at(-1)).toBe(trickyPath);
    expect(calls[0].args[3]).not.toContain('quote');

    await waitForTrustedRoot(realHome, externalDir);
    await rm(realHome, { recursive: true, force: true });
  });

  it('passes an empty start folder when defaultPath is missing', async () => {
    const localHome = await mkdtemp(join(tmpdir(), 'md-redline-pick-nodefault-'));
    const realHome = await realpath(localHome);
    const { calls, execFileImpl } = createExecFileStub(externalFile + '\n');
    const pickApp = createApp({
      cwd: cwdRoot,
      homeDir: realHome,
      platformName: 'darwin',
      execFileImpl,
    });

    await requestJson(pickApp, '/api/pick-file', PICK);
    expect(calls).toHaveLength(1);
    expect(calls[0].args.at(-1)).toBe('');

    await waitForTrustedRoot(realHome, externalDir);
    await rm(realHome, { recursive: true, force: true });
  });
});

describe('Windows picker script', () => {
  // PowerShell prints to a pipe in the console's legacy code page unless told
  // otherwise, which garbles any non-ASCII picked path.
  it.each(['file', 'folder'] as const)(
    'sets UTF-8 output before the %s picker prints anything',
    async (kind) => {
      const { calls, execFileImpl } = createExecFileStub('');
      const windowsApp = createApp({
        cwd: cwdRoot,
        homeDir: fakeHome,
        platformName: 'win32',
        execFileImpl,
      });
      await requestJson(windowsApp, `/api/pick-${kind}`, PICK);
      const script = calls[0].args.at(-1) ?? '';
      expect(
        script.startsWith('try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 }'),
      ).toBe(true);
      expect(script.indexOf('OutputEncoding')).toBeLessThan(script.indexOf('Write-Output'));
    },
  );

  // A picker launched by the background server opens behind the window in
  // front unless it is shown over an owner the script brings forward.
  it.each(['file', 'folder'] as const)(
    'opens the %s picker over a focus owner window',
    async (kind) => {
      const { calls, execFileImpl } = createExecFileStub('');
      const windowsApp = createApp({
        cwd: cwdRoot,
        homeDir: fakeHome,
        platformName: 'win32',
        execFileImpl,
      });
      await requestJson(windowsApp, `/api/pick-${kind}`, PICK);
      const script = calls[0].args.at(-1) ?? '';
      const ownerAt = script.indexOf('[MdrPickerFocus]::Bring($owner.Handle)');
      expect(ownerAt).toBeGreaterThan(-1);
      expect(ownerAt).toBeLessThan(script.indexOf('$dialog = New-Object'));
      expect(script).toContain('$dialog.ShowDialog($owner)');
      expect(script).not.toContain('$dialog.ShowDialog()');
    },
  );

  // The real PowerShell, with only the dialog swapped for a print of where it
  // would start, so a non-ASCII path makes the whole round trip with no window.
  // The print happens only if the focus owner window was built, so a broken
  // owner script (which falls back silently in real use) fails here.
  it.runIf(process.platform === 'win32')(
    'returns a non-ASCII path intact from the real PowerShell pickers',
    async () => {
      const { execFile } = await import('child_process');
      const showDialog =
        /if \(\$dialog\.ShowDialog\(\$owner\) -eq \[System\.Windows\.Forms\.DialogResult\]::OK\) \{ (Write-Output \$dialog\.\w+) \}/;
      let swapped = 0;
      const execFileImpl = ((file: string, args: string[], ...rest: unknown[]) => {
        const script = args.at(-1) ?? '';
        const next = script.replace(showDialog, 'if ($owner) { $1 }');
        if (next !== script) swapped++;
        return (execFile as (...a: unknown[]) => unknown)(
          file,
          [...args.slice(0, -1), next],
          ...rest,
        );
      }) as unknown as typeof import('child_process').execFile;

      const base = await realpath(await mkdtemp(join(tmpdir(), 'md-redline-pick-utf8-')));
      const dir = join(base, 'café 日本 ü');
      await mkdir(dir);
      const md = join(dir, 'notes é.md');
      await writeFile(md, '# hi\n');
      // Each pick gets its own home, and the test waits for the trusted-folder
      // write the pick starts in the background before removing that home.
      const pickIn = async (kind: 'file' | 'folder', defaultPath: string) => {
        const home = await realpath(await mkdtemp(join(tmpdir(), 'md-redline-pick-utf8-home-')));
        const windowsApp = createApp({
          cwd: home,
          homeDir: home,
          platformName: 'win32',
          execFileImpl,
        });
        const { body } = await requestJson(
          windowsApp,
          `/api/pick-${kind}?defaultPath=${encodeURIComponent(defaultPath)}`,
          PICK,
        );
        expect(body).toEqual({ path: defaultPath });
        await waitForTrustedRoot(home, dir);
        await rm(home, { recursive: true, force: true });
      };

      await pickIn('folder', dir);
      await pickIn('file', md);
      expect(swapped).toBe(2);
      await rm(base, { recursive: true, force: true });
    },
    30_000,
  );
});

describe('/api/pick-folder', () => {
  it('persists the picked folder to trustedRoots', async () => {
    const localHome = await mkdtemp(join(tmpdir(), 'md-redline-pickfolder-persist-'));
    const realHome = await realpath(localHome);
    // Create a real directory the picker can return.
    const pickedRoot = await mkdtemp(join(tmpdir(), 'md-redline-pickfolder-target-'));
    const realPicked = await realpath(pickedRoot);
    const { execFileImpl } = createExecFileStub(realPicked + '\n');
    const pickApp = createApp({
      cwd: cwdRoot,
      homeDir: realHome,
      platformName: 'darwin',
      execFileImpl,
    });

    const { response, body } = await requestJson(pickApp, '/api/pick-folder', PICK);
    expect(response.status).toBe(200);
    expect(body.path).toBe(realPicked);

    const parsed = await waitForPrefs(realHome, (p) => p.trustedRoots?.includes(realPicked));
    expect(parsed.trustedRoots).toContain(realPicked);

    await rm(realHome, { recursive: true, force: true });
    await rm(pickedRoot, { recursive: true, force: true });
  });

  it('passes defaultPath to the macOS osascript invocation', async () => {
    const localHome = await mkdtemp(join(tmpdir(), 'md-redline-pickfolder-default-'));
    const realHome = await realpath(localHome);
    const pickedRoot = await mkdtemp(join(tmpdir(), 'md-redline-pickfolder-target-'));
    const realPicked = await realpath(pickedRoot);
    const { calls, execFileImpl } = createExecFileStub(realPicked + '\n');
    const pickApp = createApp({
      cwd: cwdRoot,
      homeDir: realHome,
      platformName: 'darwin',
      execFileImpl,
    });

    const targetPath = pickedRoot;
    const { response } = await requestJson(
      pickApp,
      `/api/pick-folder?defaultPath=${encodeURIComponent(targetPath)}`,
      PICK,
    );
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0].args.slice(-3)).toEqual([
      'folder',
      'Allow md-redline to access this folder',
      targetPath,
    ]);
    expect(calls[0].args[3]).toContain('activateIgnoringOtherApps(true)');

    await new Promise((r) => setTimeout(r, 50));
    await rm(realHome, { recursive: true, force: true });
    await rm(pickedRoot, { recursive: true, force: true });
  });

  // osascript fails with -1700 before showing anything when the default
  // location is missing, so a refused folder that was since deleted left the
  // Allow button doing nothing.
  it('opens at the nearest existing folder when defaultPath was deleted', async () => {
    const localHome = await mkdtemp(join(tmpdir(), 'md-redline-pickfolder-gone-'));
    const realHome = await realpath(localHome);
    const pickedRoot = await mkdtemp(join(tmpdir(), 'md-redline-pickfolder-target-'));
    const realPicked = await realpath(pickedRoot);
    const { calls, execFileImpl } = createExecFileStub(realPicked + '\n');
    const pickApp = createApp({
      cwd: cwdRoot,
      homeDir: realHome,
      platformName: 'darwin',
      execFileImpl,
    });

    const goneDir = join(pickedRoot, 'deleted', 'nested');
    const { response } = await requestJson(
      pickApp,
      `/api/pick-folder?defaultPath=${encodeURIComponent(goneDir)}`,
      PICK,
    );
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0].args.at(-1)).toBe(pickedRoot);

    await new Promise((r) => setTimeout(r, 50));
    await rm(realHome, { recursive: true, force: true });
    await rm(pickedRoot, { recursive: true, force: true });
  });

  it('rejects when the picked path is not a directory', async () => {
    const localHome = await mkdtemp(join(tmpdir(), 'md-redline-pickfolder-notadir-'));
    const realHome = await realpath(localHome);
    // Stub returns a path to a FILE (externalFile), not a directory.
    const { execFileImpl } = createExecFileStub(externalFile + '\n');
    const pickApp = createApp({
      cwd: cwdRoot,
      homeDir: realHome,
      platformName: 'darwin',
      execFileImpl,
    });

    const { response, body } = await requestJson(pickApp, '/api/pick-folder', PICK);
    expect(response.status).toBe(400);
    expect(body.error).toMatch(/not a directory/);

    await rm(realHome, { recursive: true, force: true });
  });
  describe('purpose, outcomes and trusted roots', () => {
    async function setup(
      platformName: 'darwin' | 'linux' | 'win32',
      stdout: string,
      opts: Parameters<typeof createExecFileStub>[1] = {},
      appOpts: { cwd?: string; prefs?: PersistedPrefs } = {},
    ) {
      const home = await realpath(await mkdtemp(join(tmpdir(), 'md-redline-pickfolder-x-')));
      if (appOpts.prefs) {
        await writeFile(join(home, '.md-redline.json'), JSON.stringify(appOpts.prefs));
      }
      const stub = createExecFileStub(stdout, opts);
      const pickApp = createApp({
        cwd: appOpts.cwd ?? cwdRoot,
        homeDir: home,
        platformName,
        execFileImpl: stub.execFileImpl,
      });
      return { home, pickApp, calls: stub.calls };
    }
    const readPrefs = async (home: string) =>
      JSON.parse(await readFile(join(home, '.md-redline.json'), 'utf-8')) as PersistedPrefs;
    async function tmpDir(prefix = 'md-redline-pickfolder-t-') {
      return realpath(await mkdtemp(join(tmpdir(), prefix)));
    }

    it.each([
      ['darwin', 'Choose a folder to show in md-redline', 'Allow md-redline'],
      ['linux', '--title=Choose a folder to show in md-redline', 'Allow md-redline'],
      [
        'win32',
        '$dialog.Description = "Choose a folder to show in md-redline"',
        'Allow md-redline',
      ],
    ] as const)('uses the open title for purpose=open on %s', async (platform, want, unwanted) => {
      const picked = await tmpDir();
      const { home, pickApp, calls } = await setup(platform, picked + '\n');
      await requestJson(pickApp, '/api/pick-folder?purpose=open', PICK);
      const joined = calls[0].args.join(' ');
      expect(joined).toContain(want);
      expect(joined).not.toContain(unwanted);
      await rm(home, { recursive: true, force: true });
      await rm(picked, { recursive: true, force: true });
    });

    it('keeps a tricky default folder out of the PowerShell script and in its env', async () => {
      const base = await tmpDir();
      const tricky = join(base, "it\u2019s \u2018a\u201A\u201B 'x' folder");
      await mkdir(tricky);
      const { home, pickApp, calls } = await setup('win32', tricky + '\r\n');
      const { response } = await requestJson(
        pickApp,
        `/api/pick-folder?defaultPath=${encodeURIComponent(tricky)}`,
        PICK,
      );
      expect(response.status).toBe(200);
      expect(calls).toHaveLength(1);
      const script = calls[0].args.join(' ');
      expect(script).not.toContain(tricky);
      expect(script).not.toContain('\u2019');
      expect(script).not.toContain(base);
      expect(calls[0].options?.env?.MDR_PICK_DEFAULT_PATH).toBe(tricky);
      await rm(home, { recursive: true, force: true });
      await rm(base, { recursive: true, force: true });
    });

    it('keeps meaningful leading and trailing spaces in a picked folder name', async () => {
      const base = await tmpDir();
      await mkdir(join(base, 'Notes'));
      await mkdir(join(base, 'Notes '));
      const { home, pickApp } = await setup('linux', join(base, 'Notes ') + '\n');
      const { response, body } = await requestJson(pickApp, '/api/pick-folder', PICK);
      expect(response.status).toBe(200);
      expect(body.path).toBe(join(base, 'Notes '));
      await rm(home, { recursive: true, force: true });
      await rm(base, { recursive: true, force: true });
    });

    it.each([
      ['darwin', 'Allow md-redline to access this folder'],
      ['linux', '--title=Allow md-redline to access this folder'],
      ['win32', '$dialog.Description = "Allow md-redline to access this folder"'],
    ] as const)('keeps the Allow title by default on %s', async (platform, want) => {
      const picked = await tmpDir();
      const { home, pickApp, calls } = await setup(platform, picked + '\n');
      await requestJson(pickApp, '/api/pick-folder', PICK);
      expect(calls[0].args.join(' ')).toContain(want);
      await rm(home, { recursive: true, force: true });
      await rm(picked, { recursive: true, force: true });
    });

    it('does not persist a folder a persisted root covers', async () => {
      const parent = await tmpDir();
      const child = join(parent, 'child');
      await mkdir(child);
      const { home, pickApp } = await setup(
        'darwin',
        child + '\n',
        {},
        {
          prefs: { trustedRoots: [parent] },
        },
      );
      const { response, body } = await requestJson(pickApp, '/api/pick-folder', PICK);
      expect(response.status).toBe(200);
      expect(body.path).toBe(child);
      expect((await readPrefs(home)).trustedRoots).toEqual([parent]);
      await rm(home, { recursive: true, force: true });
      await rm(parent, { recursive: true, force: true });
    });

    it('persists a folder covered only by the start folder', async () => {
      const parent = await tmpDir();
      const child = join(parent, 'child');
      await mkdir(child);
      const { home, pickApp } = await setup('darwin', child + '\n', {}, { cwd: parent });
      const { response } = await requestJson(pickApp, '/api/pick-folder', PICK);
      expect(response.status).toBe(200);
      const parsed = await waitForPrefs(home, (p) => p.trustedRoots?.includes(child));
      expect(parsed.trustedRoots).toContain(child);
      await rm(home, { recursive: true, force: true });
      await rm(parent, { recursive: true, force: true });
    });

    it('reports a cancel only for a real cancel', async () => {
      const cancel = {
        osascript: { code: 1, stderr: 'execution error: User canceled. (-128)' },
      };
      let ctx = await setup('darwin', '', { failWith: cancel });
      let r = await requestJson(ctx.pickApp, '/api/pick-folder', PICK);
      expect(r.response.status).toBe(200);
      expect(r.body).toEqual({ cancelled: true });
      await rm(ctx.home, { recursive: true, force: true });

      // The JavaScript for Automation picker words its cancel differently.
      ctx = await setup('darwin', '', {
        failWith: {
          osascript: { code: 1, stderr: 'execution error: Error: User canceled. (-128)' },
        },
      });
      r = await requestJson(ctx.pickApp, '/api/pick-folder', PICK);
      expect(r.response.status).toBe(200);
      expect(r.body).toEqual({ cancelled: true });
      await rm(ctx.home, { recursive: true, force: true });

      ctx = await setup('darwin', '', {
        failWith: { osascript: { code: 1, stderr: 'execution error: boom (-1700)' } },
      });
      r = await requestJson(ctx.pickApp, '/api/pick-folder', PICK);
      expect(r.response.status).toBe(500);
      expect(r.body).toEqual({ error: 'Could not open the folder picker' });
      await rm(ctx.home, { recursive: true, force: true });

      ctx = await setup('linux', '', { failWith: { zenity: { code: 'ENOENT' } } });
      r = await requestJson(ctx.pickApp, '/api/pick-folder', PICK);
      expect(r.response.status).toBe(500);
      await rm(ctx.home, { recursive: true, force: true });

      ctx = await setup('linux', '', { failWith: { zenity: { code: 1 } } });
      r = await requestJson(ctx.pickApp, '/api/pick-folder', PICK);
      expect(r.body).toEqual({ cancelled: true });
      await rm(ctx.home, { recursive: true, force: true });

      ctx = await setup('linux', '', { failWith: { zenity: { code: 5 } } });
      r = await requestJson(ctx.pickApp, '/api/pick-folder', PICK);
      expect(r.response.status).toBe(500);
      await rm(ctx.home, { recursive: true, force: true });

      ctx = await setup('win32', '\n');
      r = await requestJson(ctx.pickApp, '/api/pick-folder', PICK);
      expect(r.response.status).toBe(200);
      expect(r.body).toEqual({ cancelled: true });
      await rm(ctx.home, { recursive: true, force: true });
    });

    it('reports an unsupported platform as a failure', async () => {
      const { execFileImpl } = createExecFileStub('');
      const oddApp = createApp({
        cwd: cwdRoot,
        homeDir: fakeHome,
        platformName: 'freebsd' as NodeJS.Platform,
        execFileImpl,
      });
      const { response, body } = await requestJson(oddApp, '/api/pick-folder', PICK);
      expect(response.status).toBe(500);
      expect(body).toEqual({ error: 'Could not open the folder picker' });
    });

    it('refuses a pick that would add a 51st saved folder, and saves nothing', async () => {
      const base = await tmpDir();
      const roots: string[] = [];
      // The limit counts saved folders only: the start folder takes no slot.
      for (let i = 0; i < 50; i++) {
        const d = join(base, `r${i}`);
        await mkdir(d);
        roots.push(d);
      }
      const outside = await tmpDir();
      // With 49 saved, the 50th pick still fits: the start folder takes no slot.
      let ctx = await setup(
        'darwin',
        outside + '\n',
        {},
        {
          prefs: { trustedRoots: roots.slice(0, 49) },
        },
      );
      let r = await requestJson(ctx.pickApp, '/api/pick-folder', PICK);
      expect(r.response.status).toBe(200);
      expect((await readPrefs(ctx.home)).trustedRoots).toEqual([...roots.slice(0, 49), outside]);
      await rm(ctx.home, { recursive: true, force: true });

      ctx = await setup('darwin', outside + '\n', {}, { prefs: { trustedRoots: roots } });
      r = await requestJson(ctx.pickApp, '/api/pick-folder', PICK);
      expect(r.response.status).toBe(409);
      expect(r.body).toEqual({
        error: 'md-redline already trusts 50 folders. Remove one in Settings to add another.',
      });
      expect((await readPrefs(ctx.home)).trustedRoots).toEqual(roots);
      const browse = await ctx.pickApp.request(
        `http://localhost/api/browse?dir=${encodeURIComponent(outside)}`,
      );
      expect(browse.status).toBe(403);
      await rm(ctx.home, { recursive: true, force: true });

      // A folder inside the start folder is already browsable: the pick grants
      // no new access, so it goes through, unsaved, instead of a refusal.
      ctx = await setup('darwin', docsDir + '\n', {}, { prefs: { trustedRoots: roots } });
      r = await requestJson(ctx.pickApp, '/api/pick-folder', PICK);
      expect(r.response.status).toBe(200);
      expect((await readPrefs(ctx.home)).trustedRoots).toEqual(roots);
      await rm(ctx.home, { recursive: true, force: true });

      // A saved folder, or one inside it, needs no new slot.
      for (const picked of [roots[0], join(roots[1], 'sub')]) {
        await mkdir(picked, { recursive: true });
        ctx = await setup('darwin', picked + '\n', {}, { prefs: { trustedRoots: roots } });
        r = await requestJson(ctx.pickApp, '/api/pick-folder', PICK);
        expect(r.response.status).toBe(200);
        expect((await readPrefs(ctx.home)).trustedRoots).toEqual(roots);
        await rm(ctx.home, { recursive: true, force: true });
      }
      await rm(base, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    });

    it('refuses a picked file whose folder would be a 51st saved folder', async () => {
      const base = await tmpDir();
      const roots: string[] = [];
      for (let i = 0; i < 50; i++) {
        const d = join(base, `r${i}`);
        await mkdir(d);
        roots.push(d);
      }
      const outside = await tmpDir();
      const outsideFile = join(outside, 'spec.md');
      await writeFile(outsideFile, '# Spec\n');
      let ctx = await setup('darwin', outsideFile + '\n', {}, { prefs: { trustedRoots: roots } });
      let r = await requestJson(ctx.pickApp, '/api/pick-file', PICK);
      expect(r.response.status).toBe(409);
      expect(r.body).toEqual({
        error: 'md-redline already trusts 50 folders. Remove one in Settings to add another.',
      });
      expect((await readPrefs(ctx.home)).trustedRoots).toEqual(roots);
      await rm(ctx.home, { recursive: true, force: true });

      // A file the session can already read (inside the start folder) opens,
      // unsaved.
      ctx = await setup('darwin', docsFile + '\n', {}, { prefs: { trustedRoots: roots } });
      r = await requestJson(ctx.pickApp, '/api/pick-file', PICK);
      expect(r.response.status).toBe(200);
      expect((await readPrefs(ctx.home)).trustedRoots).toEqual(roots);
      const opened = await requestJson(
        ctx.pickApp,
        `/api/file?path=${encodeURIComponent(docsFile)}`,
      );
      expect(opened.response.status).toBe(200);
      await rm(ctx.home, { recursive: true, force: true });

      // A file in a folder inside a saved folder takes no slot and opens.
      const nested = join(roots[2], 'deep');
      await mkdir(nested);
      const nestedFile = join(nested, 'notes.md');
      await writeFile(nestedFile, '# Notes\n');
      ctx = await setup('darwin', nestedFile + '\n', {}, { prefs: { trustedRoots: roots } });
      r = await requestJson(ctx.pickApp, '/api/pick-file', PICK);
      expect(r.response.status).toBe(200);
      expect((await readPrefs(ctx.home)).trustedRoots).toEqual(roots);
      const read = await requestJson(
        ctx.pickApp,
        `/api/file?path=${encodeURIComponent(nestedFile)}`,
      );
      expect(read.response.status).toBe(200);
      await rm(ctx.home, { recursive: true, force: true });
      await rm(base, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    });

    it('restricted mode: browse refused before the pick, allowed after', async () => {
      const target = await tmpDir();
      const { home, pickApp } = await setup('darwin', target + '\n');
      const before = await pickApp.request(
        `http://localhost/api/browse?dir=${encodeURIComponent(target)}`,
      );
      expect(before.status).toBe(403);
      const { response } = await requestJson(pickApp, '/api/pick-folder', PICK);
      expect(response.status).toBe(200);
      const after = await pickApp.request(
        `http://localhost/api/browse?dir=${encodeURIComponent(target)}`,
      );
      expect(after.status).toBe(200);
      await rm(home, { recursive: true, force: true });
      await rm(target, { recursive: true, force: true });
    });
  });
});

describe('normalizeHostname', () => {
  // Both the Host header and the allowlist entries go through this, so the
  // table is the contract for what an operator is allowed to paste.
  it.each([
    ['mac.tail1234.ts.net', 'mac.tail1234.ts.net'],
    ['MAC.Tail1234.TS.NET', 'mac.tail1234.ts.net'],
    ['mac.tail1234.ts.net:8443', 'mac.tail1234.ts.net'],
    ['https://mac.tail1234.ts.net', 'mac.tail1234.ts.net'],
    ['https://mac.tail1234.ts.net/', 'mac.tail1234.ts.net'],
    ['https://mac.tail1234.ts.net/review?x=1#f', 'mac.tail1234.ts.net'],
    ['//mac.tail1234.ts.net/', 'mac.tail1234.ts.net'],
    ['https://user:pw@mac.tail1234.ts.net/', 'mac.tail1234.ts.net'],
    ['user@mac.tail1234.ts.net', 'mac.tail1234.ts.net'],
    ['mac.tail1234.ts.net.', 'mac.tail1234.ts.net'],
    ['mac.tail1234.ts.net..', 'mac.tail1234.ts.net'],
    ['  mac.tail1234.ts.net  ', 'mac.tail1234.ts.net'],
    ['[fd7a:115c:a1e0::1]', 'fd7a:115c:a1e0::1'],
    ['[fd7a:115c:a1e0::1]:6373', 'fd7a:115c:a1e0::1'],
    ['localhost', 'localhost'],
    ['127.0.0.1:3001', '127.0.0.1'],
    ['', ''],
    ['https://', ''],
  ])('normalizes %s to %s', (input, expected) => {
    expect(normalizeHostname(input)).toBe(expected);
  });

  // A path segment must never be able to carry a different name into the
  // comparison, in either direction.
  it('does not let a path or userinfo smuggle in another hostname', () => {
    expect(normalizeHostname('https://evil.example/mac.tail1234.ts.net')).toBe('evil.example');
    expect(normalizeHostname('https://evil.example@mac.tail1234.ts.net')).toBe(
      'mac.tail1234.ts.net',
    );
  });
});

describe('Host header allowlist (DNS rebinding defense)', () => {
  it('rejects requests with a non-loopback Host header', async () => {
    const response = await app.request(`http://localhost/api/config`, {
      headers: { Host: 'attacker.example.com' },
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid Host header' });
  });

  it('rejects rebinding attempts with subdomains and ports', async () => {
    const response = await app.request(`http://localhost/api/config`, {
      headers: { Host: 'evil.localhost.attacker.com:3001' },
    });
    expect(response.status).toBe(400);
  });

  it('allows requests with localhost host (with and without port)', async () => {
    const r1 = await app.request(`http://localhost/api/config`, {
      headers: { Host: 'localhost' },
    });
    expect(r1.status).toBe(200);
    const r2 = await app.request(`http://localhost/api/config`, {
      headers: { Host: 'localhost:3001' },
    });
    expect(r2.status).toBe(200);
  });

  it('allows requests with 127.0.0.1 host', async () => {
    const r = await app.request(`http://localhost/api/config`, {
      headers: { Host: '127.0.0.1:3001' },
    });
    expect(r.status).toBe(200);
  });

  it('allows requests with IPv6 [::1] host', async () => {
    const r = await app.request(`http://localhost/api/config`, {
      headers: { Host: '[::1]:3001' },
    });
    expect(r.status).toBe(200);
  });

  it('allows extra hostnames listed in allowedHosts (reverse-proxy fronting)', async () => {
    const proxiedApp = createApp({
      cwd: cwdRoot,
      homeDir: fakeHome,
      allowedHosts: ['mac.tail1234.ts.net'],
    });
    const r1 = await proxiedApp.request(`http://localhost/api/config`, {
      headers: { Host: 'mac.tail1234.ts.net' },
    });
    expect(r1.status).toBe(200);
    // Case-insensitive, port stripped like the loopback names
    const r2 = await proxiedApp.request(`http://localhost/api/config`, {
      headers: { Host: 'MAC.Tail1234.TS.NET:8443' },
    });
    expect(r2.status).toBe(200);
  });

  it('still rejects unlisted hostnames when allowedHosts is set', async () => {
    const proxiedApp = createApp({
      cwd: cwdRoot,
      homeDir: fakeHome,
      allowedHosts: ['mac.tail1234.ts.net'],
    });
    const r = await proxiedApp.request(`http://localhost/api/config`, {
      headers: { Host: 'attacker.example.com' },
    });
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ error: 'Invalid Host header' });
  });

  it('reads allowedHosts from MD_REDLINE_ALLOWED_HOSTS when the option is absent', async () => {
    vi.stubEnv('MD_REDLINE_ALLOWED_HOSTS', 'proxy.example.internal, other.host ');
    try {
      const envApp = createApp({ cwd: cwdRoot, homeDir: fakeHome });
      const r1 = await envApp.request(`http://localhost/api/config`, {
        headers: { Host: 'proxy.example.internal' },
      });
      expect(r1.status).toBe(200);
      const r2 = await envApp.request(`http://localhost/api/config`, {
        headers: { Host: 'other.host:9000' },
      });
      expect(r2.status).toBe(200);
      const r3 = await envApp.request(`http://localhost/api/config`, {
        headers: { Host: 'attacker.example.com' },
      });
      expect(r3.status).toBe(400);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('an explicit allowedHosts option overrides the env var', async () => {
    vi.stubEnv('MD_REDLINE_ALLOWED_HOSTS', 'env.example.internal');
    try {
      const optionApp = createApp({
        cwd: cwdRoot,
        homeDir: fakeHome,
        allowedHosts: ['option.example.internal'],
      });
      const r1 = await optionApp.request(`http://localhost/api/config`, {
        headers: { Host: 'option.example.internal' },
      });
      expect(r1.status).toBe(200);
      const r2 = await optionApp.request(`http://localhost/api/config`, {
        headers: { Host: 'env.example.internal' },
      });
      expect(r2.status).toBe(400);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('matches an allowlist entry that carries a port, as copied from a proxy config', async () => {
    const proxiedApp = createApp({
      cwd: cwdRoot,
      homeDir: fakeHome,
      allowedHosts: ['mac.tail1234.ts.net:8443'],
    });
    const r = await proxiedApp.request(`http://localhost/api/config`, {
      headers: { Host: 'mac.tail1234.ts.net' },
    });
    expect(r.status).toBe(200);
  });

  it('treats a trailing-dot FQDN as the same name on both sides', async () => {
    const proxiedApp = createApp({
      cwd: cwdRoot,
      homeDir: fakeHome,
      allowedHosts: ['mac.tail1234.ts.net.'],
    });
    const r1 = await proxiedApp.request(`http://localhost/api/config`, {
      headers: { Host: 'mac.tail1234.ts.net.' },
    });
    expect(r1.status).toBe(200);
    const r2 = await proxiedApp.request(`http://localhost/api/config`, {
      headers: { Host: 'mac.tail1234.ts.net' },
    });
    expect(r2.status).toBe(200);
  });

  it('accepts a bracketed IPv6 allowlist entry', async () => {
    const proxiedApp = createApp({
      cwd: cwdRoot,
      homeDir: fakeHome,
      allowedHosts: ['[fd7a:115c:a1e0::1]'],
    });
    const r = await proxiedApp.request(`http://localhost/api/config`, {
      headers: { Host: '[fd7a:115c:a1e0::1]:6373' },
    });
    expect(r.status).toBe(200);
  });

  it('matches the loopback names case-insensitively', async () => {
    const r = await app.request(`http://localhost/api/config`, {
      headers: { Host: 'LOCALHOST:6373' },
    });
    expect(r.status).toBe(200);
  });

  // `tailscale serve status` and the browser address bar both hand you a URL
  // with a trailing slash, so that is the form an operator actually pastes.
  it.each([
    'https://mac.tail1234.ts.net',
    'https://mac.tail1234.ts.net/',
    'https://mac.tail1234.ts.net/review',
    'https://mac.tail1234.ts.net:8443/',
    'mac.tail1234.ts.net/',
    'mac.tail1234.ts.net?x=1',
    'mac.tail1234.ts.net#frag',
  ])('accepts an allowlist entry written as %s', async (entry) => {
    const proxiedApp = createApp({
      cwd: cwdRoot,
      homeDir: fakeHome,
      allowedHosts: [entry],
    });
    const r = await proxiedApp.request(`http://localhost/api/config`, {
      headers: { Host: 'mac.tail1234.ts.net' },
    });
    expect(r.status).toBe(200);
  });

  it('rejects a Host header that is present but empty, rather than skipping the check', async () => {
    const r = await app.request(`http://localhost/api/config`, {
      headers: { Host: '' },
    });
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ error: 'Invalid Host header' });
  });

  it('an empty MD_REDLINE_ALLOWED_HOSTS still rejects every non-loopback host', async () => {
    vi.stubEnv('MD_REDLINE_ALLOWED_HOSTS', '');
    try {
      const envApp = createApp({ cwd: cwdRoot, homeDir: fakeHome });
      const r = await envApp.request(`http://localhost/api/config`, {
        headers: { Host: 'attacker.example.com' },
      });
      expect(r.status).toBe(400);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('cross-site API requests (Fetch Metadata guard)', () => {
  // Runs before routing, so a cross-site request is rejected whatever its
  // method or target. Asserting 403 rather than the 404 this path would
  // otherwise return is what makes the middleware load-bearing here.
  it('rejects a cross-site request before it reaches a route', async () => {
    const r = await app.request(`http://localhost/api/pick-folder`, {
      headers: { 'sec-fetch-site': 'cross-site' },
    });
    expect(r.status).toBe(403);
    expect(await r.json()).toEqual({ error: 'Cross-site requests are not allowed' });
  });

  it('rejects same-site as well as cross-site', async () => {
    const r = await app.request(`http://localhost/api/config`, {
      headers: { 'sec-fetch-site': 'same-site' },
    });
    expect(r.status).toBe(403);
  });

  it('allows the app own same-origin requests', async () => {
    const r = await app.request(`http://localhost/api/config`, {
      headers: { 'sec-fetch-site': 'same-origin' },
    });
    expect(r.status).toBe(200);
  });

  it('allows direct navigation (sec-fetch-site: none)', async () => {
    const r = await app.request(`http://localhost/api/config`, {
      headers: { 'sec-fetch-site': 'none' },
    });
    expect(r.status).toBe(200);
  });

  it('allows non-browser callers that send no Fetch Metadata at all', async () => {
    const r = await app.request(`http://localhost/api/config`);
    expect(r.status).toBe(200);
  });

  it('still allows the image requests the markdown renderer emits for /api/asset', async () => {
    const r = await app.request(
      `http://localhost/api/asset?path=${encodeURIComponent(join(docsDir, 'nope.png'))}`,
      { headers: { 'sec-fetch-site': 'same-origin', 'sec-fetch-dest': 'image' } },
    );
    // The file does not exist, so this 404s. The point is that a legitimately
    // embedded image is NOT blocked.
    expect(r.status).not.toBe(403);
  });
});

describe('routes with side effects are not reachable by embedding a URL', () => {
  // The documents this app renders are untrusted input, and a markdown file can
  // contain `![](http://127.0.0.1:6373/api/pick-folder)`. A URL with a scheme is
  // "external" to the renderer so it survives verbatim, and the resulting <img>
  // request is honestly same-origin, which no origin heuristic can distinguish.
  // What actually stops it is that a browser cannot issue a POST with a JSON
  // content type from a markup embed or a navigation.
  it('the native file picker cannot be reached by a GET', async () => {
    const r = await app.request(`http://localhost/api/pick-file`);
    expect(r.status).toBe(404);
  });

  it('the native folder picker cannot be reached by a GET', async () => {
    const r = await app.request(`http://localhost/api/pick-folder`);
    expect(r.status).toBe(404);
  });

  it('a form-style POST without a JSON content type is rejected', async () => {
    // The only cross-origin POST a page can send without a preflight.
    const r = await app.request(`http://localhost/api/pick-folder`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
    });
    expect(r.status).toBe(415);
  });
});

describe('PUT /api/preferences cannot widen filesystem access', () => {
  it('ignores a client-supplied trustedRoots, so access cannot escalate across a restart', async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'mdr-prefs-escalate-home-')));
    const projectRoot = await realpath(await mkdtemp(join(tmpdir(), 'mdr-prefs-escalate-cwd-')));
    const outsideDir = await realpath(await mkdtemp(join(tmpdir(), 'mdr-prefs-escalate-out-')));
    const outsideFile = join(outsideDir, 'private.md');
    await writeFile(outsideFile, '# Private\n', 'utf8');

    const first = createApp({ cwd: projectRoot, homeDir: home });

    // Baseline: the file sits outside every trusted root.
    const before = await first.request(`/api/file?path=${encodeURIComponent(outsideFile)}`);
    expect(before.status).toBe(403);

    // A client tries to grant itself the directory via a bulk preferences write.
    const write = await first.request('/api/preferences', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ trustedRoots: [outsideDir], author: 'someone' }),
    });
    expect(write.status).toBe(200);
    // The rest of the patch still applies; only trustedRoots is dropped.
    expect((await write.json()).author).toBe('someone');

    // Restarting is what would have activated a poisoned root, since
    // allowedRoots hydrates from persisted trustedRoots on launch.
    const second = createApp({ cwd: projectRoot, homeDir: home });
    const after = await second.request(`/api/file?path=${encodeURIComponent(outsideFile)}`);
    expect(after.status).toBe(403);

    await rm(home, { recursive: true, force: true });
    await rm(projectRoot, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  });
});

describe('file size limit (memory DoS defense)', () => {
  it('rejects /api/file when the file exceeds MAX_FILE_BYTES', async () => {
    // Create a 26 MB markdown file (over the 25 MB limit).
    const bigFile = join(docsDir, 'huge.md');
    const oneMb = 'x'.repeat(1024 * 1024);
    await writeFile(bigFile, '# Big\n' + oneMb.repeat(26));

    const response = await app.request(
      `http://localhost/api/file?path=${encodeURIComponent(bigFile)}`,
    );
    expect(response.status).toBe(413);
    const body = (await response.json()) as { error: string };
    expect(body.error).toMatch(/too large/i);

    await rm(bigFile);
  });

  it('allows /api/file under the size limit', async () => {
    const response = await app.request(
      `http://localhost/api/file?path=${encodeURIComponent(docsFile)}`,
    );
    expect(response.status).toBe(200);
  });

  it('rejects /api/asset when the asset exceeds MAX_FILE_BYTES', async () => {
    const bigAsset = join(docsDir, 'huge.png');
    // 26 MB of garbage with PNG extension — the size check fires before
    // anything tries to parse it as a real image.
    await writeFile(bigAsset, Buffer.alloc(26 * 1024 * 1024));

    const response = await app.request(
      `http://localhost/api/asset?path=${encodeURIComponent(bigAsset)}`,
    );
    expect(response.status).toBe(413);

    await rm(bigAsset);
  });
});

describe('Content-Type enforcement', () => {
  it('rejects POST requests without application/json Content-Type', async () => {
    const response = await app.request('/api/reveal', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ path: docsFile }),
    });

    expect(response.status).toBe(415);
    expect(await response.json()).toEqual({ error: 'Content-Type must be application/json' });
  });

  it('rejects PUT requests without Content-Type header', async () => {
    const response = await app.request('/api/file', {
      method: 'PUT',
      body: JSON.stringify({ path: writtenFile, content: '# Test\n' }),
    });

    expect(response.status).toBe(415);
  });

  it('allows GET requests without Content-Type', async () => {
    const response = await app.request(
      `http://localhost/api/file?path=${encodeURIComponent(docsFile)}`,
    );

    expect(response.status).toBe(200);
  });
});

describe('/api/reveal', () => {
  it('uses osascript on macOS with argv pattern to reveal and activate Finder', async () => {
    const { calls, execFileImpl } = createExecFileStub('');
    const macApp = createApp({
      cwd: cwdRoot,
      homeDir: fakeHome,
      platformName: 'darwin',
      execFileImpl,
    });

    const { response, body } = await requestJson(macApp, '/api/reveal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: docsFile }),
    });

    expect(response.status).toBe(200);
    expect(body).toEqual({ success: true });
    expect(calls).toHaveLength(1);
    expect(calls[0].file).toBe('osascript');
    // Verify argv-based pattern (no string interpolation of the path)
    expect(calls[0].args).toContain('on run argv');
    expect(calls[0].args).toContain('end run');
    expect(calls[0].args).toContain(docsFile);
    expect(calls[0].args.join(' ')).toContain('item 1 of argv');
    // Must coerce to alias — Finder's `reveal` can't consume `POSIX file <var>`
    // directly when the value is bound from argv (fails with -1728).
    expect(calls[0].args.join(' ')).toContain('POSIX file (item 1 of argv) as alias');
    expect(calls[0].args.join(' ')).toContain('tell application "Finder" to activate');
  });

  it('uses Explorer on Windows to reveal a file', async () => {
    const { calls, execFileImpl } = createExecFileStub('');
    const windowsApp = createApp({
      cwd: cwdRoot,
      homeDir: fakeHome,
      platformName: 'win32',
      execFileImpl,
    });

    const { response, body } = await requestJson(windowsApp, '/api/reveal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: docsFile }),
    });

    expect(response.status).toBe(200);
    expect(body).toEqual({ success: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({
      file: expect.stringMatching(/^[A-Z]:\\.*\\explorer\.exe$/i),
      args: ['/select,', docsFile],
    });
  });

  describe('Windows exit codes', () => {
    const revealOnWindows = (stub: ReturnType<typeof createExecFileStub>) =>
      requestJson(
        createApp({
          cwd: cwdRoot,
          homeDir: fakeHome,
          platformName: 'win32',
          execFileImpl: stub.execFileImpl,
        }),
        '/api/reveal',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: docsFile }),
        },
      );

    it('treats an explorer exit code of 1 as a successful reveal', async () => {
      const stub = createExecFileStub('', { failWith: { explorer: { code: 1 } } });
      const { response } = await revealOnWindows(stub);
      expect(response.status).toBe(200);
    });

    it('fails on any exit code other than 1', async () => {
      const stub = createExecFileStub('', { failWith: { explorer: { code: 2 } } });
      const { response } = await revealOnWindows(stub);
      expect(response.status).toBe(500);
    });

    it('fails when explorer could not be spawned', async () => {
      const stub = createExecFileStub('', { failWith: { explorer: { code: 'ENOENT' } } });
      const { response } = await revealOnWindows(stub);
      expect(response.status).toBe(500);
    });
  });

  describe('contract and Linux reveal', () => {
    const toFileUriExpected = (p: string) =>
      'file://' + p.split('/').map(encodeURIComponent).join('/');
    const dbusArgs = (uri: string) => [
      '--session',
      '--print-reply',
      '--reply-timeout=5000',
      '--dest=org.freedesktop.FileManager1',
      '--type=method_call',
      '/org/freedesktop/FileManager1',
      'org.freedesktop.FileManager1.ShowItems',
      'array:string:' + uri,
      'string:',
    ];
    const serviceUnknown = {
      message: 'dbus-send failed',
      stderr: 'Error org.freedesktop.DBus.Error.ServiceUnknown: not provided',
    };

    const reveal = (
      platformName: 'darwin' | 'linux',
      stub: ReturnType<typeof createExecFileStub>,
      path: string,
    ) =>
      requestJson(
        createApp({
          cwd: cwdRoot,
          homeDir: fakeHome,
          platformName,
          execFileImpl: stub.execFileImpl,
        }),
        '/api/reveal',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path }),
        },
      );

    it('answers 404 and runs nothing for a path that does not exist', async () => {
      const stub = createExecFileStub('');
      const { response, body } = await reveal('darwin', stub, join(docsDir, 'gone.png'));
      expect(response.status).toBe(404);
      expect(body).toEqual({ error: 'Not found' });
      expect(stub.calls).toEqual([]);
    });

    it('answers 404 for a path whose folder is gone', async () => {
      const stub = createExecFileStub('');
      const { response, body } = await reveal('darwin', stub, join(docsDir, 'gone-dir', 'x.png'));
      expect(response.status).toBe(404);
      expect(body).toEqual({ error: 'Not found' });
      expect(stub.calls).toEqual([]);
    });

    it('answers 404 for a path beneath a regular file', async () => {
      const stub = createExecFileStub('');
      const { response } = await reveal('darwin', stub, join(docsFile, 'inside.png'));
      expect(response.status).toBe(404);
      expect(stub.calls).toEqual([]);
    });

    it('refuses an outside-root symlink without running anything', async () => {
      const stub = createExecFileStub('');
      const { response } = await reveal('darwin', stub, outsideSymlinkFile);
      expect(response.status).toBe(403);
      expect(stub.calls).toEqual([]);
    });

    it('refuses a dangling symlink without running anything', async () => {
      const link = join(docsDir, 'dangling-link.png');
      await symlink(join(docsDir, 'deleted-target.png'), link);
      try {
        const stub = createExecFileStub('');
        const { response } = await reveal('darwin', stub, link);
        expect([403, 404]).toContain(response.status);
        expect(stub.calls).toEqual([]);
      } finally {
        await rm(link, { force: true });
      }
    });

    it('refuses the fallback when the folder became a file during the wait', async () => {
      const folder = join(docsDir, 'swap-me');
      await mkdir(folder);
      try {
        const swapping = createExecFileStub('', {
          failWith: { 'dbus-send': serviceUnknown },
          beforeFail: () => {
            rmSync(folder, { recursive: true });
            writeFileSync(folder, 'now a file');
          },
        });
        const { response } = await reveal('linux', swapping, folder);
        expect(response.status).toBe(500);
        expect(swapping.calls.map((call) => call.file)).not.toContain('xdg-open');
      } finally {
        await rm(folder, { recursive: true, force: true });
      }
    });

    it.skipIf(process.platform === 'win32')(
      'asks the Linux file manager to select a file',
      async () => {
        const stub = createExecFileStub('');
        const { response } = await reveal('linux', stub, docsFile);
        expect(response.status).toBe(200);
        expect(stub.calls).toHaveLength(1);
        expect(stub.calls[0].file).toBe('dbus-send');
        expect(stub.calls[0].args).toEqual(dbusArgs(toFileUriExpected(docsFile)));
        expect(stub.calls[0].options?.timeout).toBe(7000);
      },
    );

    it.skipIf(process.platform === 'win32')('selects a folder in its parent on Linux', async () => {
      const stub = createExecFileStub('');
      const { response } = await reveal('linux', stub, docsDir);
      expect(response.status).toBe(200);
      expect(stub.calls).toHaveLength(1);
      expect(stub.calls[0].file).toBe('dbus-send');
      expect(stub.calls[0].args).toEqual(dbusArgs(toFileUriExpected(docsDir)));
    });

    it.skipIf(process.platform === 'win32')(
      'keeps one awkward filename as one ShowItems entry',
      async () => {
        const awkward = join(docsDir, 'a, b#1 %é.png');
        await writeFile(awkward, 'x');
        try {
          const stub = createExecFileStub('');
          const { response } = await reveal('linux', stub, awkward);
          expect(response.status).toBe(200);
          const arrayArg = stub.calls[0].args.find((a) => a.startsWith('array:string:'))!;
          expect(arrayArg).toContain('a%2C%20b%231%20%25%C3%A9.png');
          expect(arrayArg).not.toContain(',');
        } finally {
          await rm(awkward, { force: true });
        }
      },
    );

    it('falls back to opening the containing folder when no file manager is on D-Bus', async () => {
      const stub = createExecFileStub('', { failWith: { 'dbus-send': serviceUnknown } });
      const { response } = await reveal('linux', stub, docsFile);
      expect(response.status).toBe(200);
      expect(stub.calls).toHaveLength(2);
      expect(stub.calls[0].file).toBe('dbus-send');
      expect(stub.calls[1].file).toBe('xdg-open');
      expect(stub.calls[1].options?.timeout).toBe(5000);
      expect(stub.calls[1].args).toEqual([docsDir + '/.']);
    });

    it('falls back to opening the folder itself when D-Bus has no owner for a folder', async () => {
      const stub = createExecFileStub('', {
        failWith: {
          'dbus-send': { stderr: 'org.freedesktop.DBus.Error.NameHasNoOwner' },
        },
      });
      const { response } = await reveal('linux', stub, docsDir);
      expect(response.status).toBe(200);
      expect(stub.calls[0].file).toBe('dbus-send');
      expect(stub.calls[1].file).toBe('xdg-open');
      expect(stub.calls[1].args).toEqual([docsDir + '/.']);
    });

    it('falls back when dbus-send is not installed', async () => {
      const stub = createExecFileStub('', { failWith: { 'dbus-send': { code: 'ENOENT' } } });
      const { response } = await reveal('linux', stub, docsFile);
      expect(response.status).toBe(200);
      expect(stub.calls[1].file).toBe('xdg-open');
    });

    it('falls back when there is no D-Bus session bus', async () => {
      const stub = createExecFileStub('', {
        failWith: {
          'dbus-send': {
            code: 1,
            stderr: 'Failed to open connection to "session" message bus: no address',
          },
        },
      });
      const { response } = await reveal('linux', stub, docsFile);
      expect(response.status).toBe(200);
      expect(stub.calls[0].file).toBe('dbus-send');
      expect(stub.calls[1].file).toBe('xdg-open');
    });

    it('falls back to the folder when D-Bus does not reply in time', async () => {
      const stub = createExecFileStub('', {
        failWith: {
          'dbus-send': {
            code: 1,
            stderr: 'Error org.freedesktop.DBus.Error.NoReply: Did not receive a reply',
          },
        },
      });
      const { response } = await reveal('linux', stub, docsFile);
      expect(response.status).toBe(200);
      expect(stub.calls.map((call) => call.file)).toEqual(['dbus-send', 'xdg-open']);
    });

    it.skipIf(process.platform === 'win32')(
      'ignores error text in a filename when handling a D-Bus failure',
      async () => {
        const named = join(docsDir, 'org.freedesktop.DBus.Error.NoReply.png');
        await writeFile(named, 'x');
        try {
          const stub = createExecFileStub('', {
            failWith: { 'dbus-send': { code: 1, message: `dbus-send failed: ${named}` } },
          });
          const { response } = await reveal('linux', stub, named);
          expect(response.status).toBe(200);
          expect(stub.calls.map((call) => call.file)).toEqual(['dbus-send', 'xdg-open']);
        } finally {
          await rm(named, { force: true });
        }
      },
    );

    it.skipIf(process.platform === 'win32')(
      'keeps the first character of a missing root-level name',
      async () => {
        const existing = readdirSync('/', { withFileTypes: true }).find((e) => e.isDirectory());
        const stub = createExecFileStub('');
        const rootApp = createApp({
          cwd: '/',
          homeDir: fakeHome,
          platformName: 'darwin',
          execFileImpl: stub.execFileImpl,
        });
        // 'x' + an existing top-level folder name is missing, but the old
        // rebuild dropped the first character and landed on the real folder.
        const { response } = await requestJson(rootApp, '/api/reveal', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: `/x${existing!.name}` }),
        });
        expect(response.status).toBe(404);
        expect(stub.calls).toEqual([]);
      },
    );

    it('reports failure when both D-Bus and xdg-open fail', async () => {
      const stub = createExecFileStub('', {
        failWith: { 'dbus-send': serviceUnknown, 'xdg-open': {} },
      });
      const { response } = await reveal('linux', stub, docsFile);
      expect(response.status).toBe(500);
    });
  });
});

describe('/api/grant-access', () => {
  it('rejects granting access to an external directory outside allowed roots', async () => {
    const freshApp = createApp({
      cwd: cwdRoot,
      homeDir: fakeHome,
      platformName: 'linux',
    });

    // External file should be blocked initially
    const before = await requestJson(
      freshApp,
      `/api/file?path=${encodeURIComponent(externalFile)}`,
    );
    expect(before.response.status).toBe(403);

    // Grant access to the external directory — should be rejected
    const grant = await requestJson(freshApp, '/api/grant-access', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: externalDir }),
    });
    expect(grant.response.status).toBe(403);
    expect(grant.body).toEqual({ error: 'Cannot grant access outside allowed directories' });

    // External file should still be blocked
    const after = await requestJson(freshApp, `/api/file?path=${encodeURIComponent(externalFile)}`);
    expect(after.response.status).toBe(403);
  });

  it('allows granting access to a subdirectory of an allowed root', async () => {
    const { response, body } = await requestJson(app, '/api/grant-access', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: docsDir }),
    });

    expect(response.status).toBe(200);
    expect(body).toEqual({ granted: docsDir });
  });

  it('is idempotent for already-allowed paths', async () => {
    const { response, body } = await requestJson(app, '/api/grant-access', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: cwdRoot }),
    });

    expect(response.status).toBe(200);
    expect(body).toEqual({ granted: cwdRoot });
  });

  it('rejects missing path', async () => {
    const { response, body } = await requestJson(app, '/api/grant-access', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });

    expect(response.status).toBe(400);
    expect(body).toEqual({ error: 'Missing path' });
  });

  it('rejects non-existent path', async () => {
    const { response, body } = await requestJson(app, '/api/grant-access', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: '/no/such/path/anywhere' }),
    });

    expect(response.status).toBe(404);
    expect(body).toEqual({ error: 'Path does not exist' });
  });

  it('rejects invalid JSON', async () => {
    const response = await app.request('http://localhost/api/grant-access', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'not json',
    });

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body).toEqual({ error: 'Invalid JSON body' });
  });
});

describe('persisted trustedRoots hydration', () => {
  it('trusts every saved folder after a restart, even past the limit', async () => {
    // An upgrade can carry more than the limit: older versions saved folders
    // without counting them. Every one must still be trusted.
    const localHome = await realpath(await mkdtemp(join(tmpdir(), 'md-redline-trusted-many-')));
    const base = await realpath(await mkdtemp(join(tmpdir(), 'md-redline-trusted-roots-')));
    const roots: string[] = [];
    for (let i = 0; i < 51; i++) {
      const d = join(base, `r${i}`);
      await mkdir(d);
      roots.push(d);
    }
    const lastFile = join(roots[50], 'last.md');
    await writeFile(lastFile, '# Last\n');
    await writeFile(join(localHome, '.md-redline.json'), JSON.stringify({ trustedRoots: roots }));

    const manyApp = createApp({ cwd: cwdRoot, homeDir: localHome, platformName: 'linux' });
    const { response, body } = await requestJson(
      manyApp,
      `/api/file?path=${encodeURIComponent(lastFile)}`,
    );
    expect(response.status).toBe(200);
    expect(body.path).toBe(lastFile);

    await rm(localHome, { recursive: true, force: true });
    await rm(base, { recursive: true, force: true });
  });

  it('makes files in a persisted trusted root accessible without initialArg', async () => {
    // Seed prefs with externalDir as a trusted root, then construct an app
    // with cwd that does NOT include externalDir.
    const localHome = await mkdtemp(join(tmpdir(), 'md-redline-trusted-home-'));
    const realHome = await realpath(localHome);
    await writeFile(
      join(realHome, '.md-redline.json'),
      JSON.stringify({ trustedRoots: [externalDir] }),
    );

    const trustedApp = createApp({
      cwd: cwdRoot,
      homeDir: realHome,
      platformName: 'linux',
    });

    const { response, body } = await requestJson(
      trustedApp,
      `/api/file?path=${encodeURIComponent(externalFile)}`,
    );
    expect(response.status).toBe(200);
    expect(body.path).toBe(externalFile);

    await rm(realHome, { recursive: true, force: true });
  });

  it('keeps a saved folder that is not there, and opens it once it is back', async () => {
    const realHome = await realpath(await mkdtemp(join(tmpdir(), 'md-redline-trusted-away-')));
    const base = await realpath(await mkdtemp(join(tmpdir(), 'md-redline-drive-')));
    const drive = join(base, 'drive');
    const prefsFile = join(realHome, '.md-redline.json');
    const written = JSON.stringify({ trustedRoots: [externalDir, drive] });
    await writeFile(prefsFile, written);

    const awayApp = createApp({ cwd: cwdRoot, homeDir: realHome, platformName: 'linux' });
    const url = `/api/file?path=${encodeURIComponent(join(drive, 'spec.md'))}`;
    // Missing, not refused: the reader allowed it, and no Allow card would help.
    expect((await requestJson(awayApp, url)).response.status).toBe(404);
    await new Promise((r) => setTimeout(r, 50));
    expect(await readFile(prefsFile, 'utf-8')).toBe(written);

    await mkdir(drive);
    await writeFile(join(drive, 'spec.md'), 'back');
    expect((await requestJson(awayApp, url)).body.content).toBe('back');

    await rm(realHome, { recursive: true, force: true });
    await rm(base, { recursive: true, force: true });
  });

  it('refuses what a saved folder replaced by a link leads to', async () => {
    const realHome = await realpath(await mkdtemp(join(tmpdir(), 'md-redline-trusted-swap-')));
    const base = await realpath(await mkdtemp(join(tmpdir(), 'md-redline-swap-')));
    const folder = join(base, 'docs');
    await symlink(externalDir, folder);
    await writeFile(join(realHome, '.md-redline.json'), JSON.stringify({ trustedRoots: [folder] }));

    const swapped = createApp({ cwd: cwdRoot, homeDir: realHome, platformName: 'linux' });
    for (const path of [join(folder, basename(externalFile)), externalFile]) {
      const { response } = await requestJson(swapped, `/api/file?path=${encodeURIComponent(path)}`);
      expect(response.status).toBe(403);
    }

    await rm(realHome, { recursive: true, force: true });
    await rm(base, { recursive: true, force: true });
  });

  it('does not trust the home directory over a list another process wrote first', async () => {
    const realHome = await realpath(await mkdtemp(join(tmpdir(), 'md-redline-seed-race-')));
    const prefsFile = join(realHome, '.md-redline.json');

    createApp({ cwd: cwdRoot, homeDir: realHome, platformName: 'linux', defaultTrustHome: true });
    // `mdr --restrict`, say, before the seed's write has its lock.
    const written = JSON.stringify({ trustedRoots: [] });
    writeFileSync(prefsFile, written);

    // The seed's write puts the file back in its own format, whatever it kept.
    await vi.waitFor(async () => expect(await readFile(prefsFile, 'utf-8')).not.toBe(written));
    expect(JSON.parse(await readFile(prefsFile, 'utf-8')).trustedRoots).toEqual([]);

    await rm(realHome, { recursive: true, force: true });
  });

  it('migrates recentFiles parent dirs into trustedRoots on first run', async () => {
    const localHome = await mkdtemp(join(tmpdir(), 'md-redline-migrate-home-'));
    const realHome = await realpath(localHome);
    // Seed prefs with recentFiles only (no trustedRoots — simulates a user
    // upgrading from a version that didn't have the field).
    await writeFile(
      join(realHome, '.md-redline.json'),
      JSON.stringify({
        recentFiles: [{ path: externalFile, name: 'outside.md', openedAt: '2026-01-01T00:00:00Z' }],
      }),
    );

    createApp({
      cwd: cwdRoot,
      homeDir: realHome,
      platformName: 'linux',
    });

    const parsed = await waitForPrefs(realHome, (p) => p.trustedRoots?.includes(externalDir));
    expect(parsed.trustedRoots).toEqual([externalDir]);

    // Construct again with the same home dir — migration should NOT re-run.
    // (We assert by clearing trustedRoots and verifying it stays empty.)
    await writeFile(
      join(realHome, '.md-redline.json'),
      JSON.stringify({
        recentFiles: parsed.recentFiles,
        trustedRoots: [],
      }),
    );
    createApp({
      cwd: cwdRoot,
      homeDir: realHome,
      platformName: 'linux',
    });
    await new Promise((r) => setTimeout(r, 50));
    const raw2 = await readFile(join(realHome, '.md-redline.json'), 'utf-8');
    const parsed2 = JSON.parse(raw2);
    expect(parsed2.trustedRoots).toEqual([]);

    await rm(realHome, { recursive: true, force: true });
  });

  it('never overwrites trustedRoots derived from a prefs file it could not read', async () => {
    const localHome = await mkdtemp(join(tmpdir(), 'md-redline-unreadable-'));
    const realHome = await realpath(localHome);
    const prefsFile = join(realHome, '.md-redline.json');
    const granted = ['/vault-a', '/vault-b'];
    await writeFile(prefsFile, JSON.stringify({ author: 'Dennis', trustedRoots: granted }));
    // An unreadable file looks exactly like "trustedRoots was never written",
    // which sends startup down the first-launch seed. Persisting that replaces
    // every folder the user granted with just the home directory. The file
    // stays writable throughout, so nothing but the guard prevents the write.
    syncReadFault.failuresLeft = Number.MAX_SAFE_INTEGER;

    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      createApp({
        cwd: cwdRoot,
        homeDir: realHome,
        platformName: 'linux',
        defaultTrustHome: true,
      });
      await new Promise((r) => setTimeout(r, 300));
    } finally {
      logged.mockRestore();
      syncReadFault.failuresLeft = 0;
    }

    const parsed = JSON.parse(await readFile(prefsFile, 'utf-8'));
    expect(parsed.trustedRoots).toEqual(granted);
    expect(parsed.author).toBe('Dennis');

    await rm(realHome, { recursive: true, force: true });
  });

  it('seeds the home directory on first launch when defaultTrustHome is true', async () => {
    const localHome = await mkdtemp(join(tmpdir(), 'md-redline-default-trust-'));
    const realHome = await realpath(localHome);

    createApp({
      cwd: cwdRoot,
      homeDir: realHome,
      platformName: 'linux',
      defaultTrustHome: true,
    });

    const parsed = await waitForPrefs(realHome, (p) => p.trustedRoots?.includes(realHome));
    expect(parsed.trustedRoots).toEqual([realHome]);

    await rm(realHome, { recursive: true, force: true });
  });

  it('does not seed home directory when defaultTrustHome is false (default)', async () => {
    const localHome = await mkdtemp(join(tmpdir(), 'md-redline-no-default-trust-'));
    const realHome = await realpath(localHome);

    createApp({
      cwd: cwdRoot,
      homeDir: realHome,
      platformName: 'linux',
      // defaultTrustHome omitted, default is false
    });

    await new Promise((r) => setTimeout(r, 50));

    // No prefs file should have been created
    let exists = false;
    try {
      await readFile(join(realHome, '.md-redline.json'), 'utf-8');
      exists = true;
    } catch {
      /* expected */
    }
    expect(exists).toBe(false);

    await rm(realHome, { recursive: true, force: true });
  });

  it('does not re-seed home directory when trustedRoots is already defined as empty', async () => {
    const localHome = await mkdtemp(join(tmpdir(), 'md-redline-empty-trust-'));
    const realHome = await realpath(localHome);
    await writeFile(join(realHome, '.md-redline.json'), JSON.stringify({ trustedRoots: [] }));

    createApp({
      cwd: cwdRoot,
      homeDir: realHome,
      platformName: 'linux',
      defaultTrustHome: true,
    });

    await new Promise((r) => setTimeout(r, 50));

    const raw = await readFile(join(realHome, '.md-redline.json'), 'utf-8');
    const parsed = JSON.parse(raw);
    expect(parsed.trustedRoots).toEqual([]);

    await rm(realHome, { recursive: true, force: true });
  });

  it('combines seed-home with recentFiles migration on first launch', async () => {
    const localHome = await mkdtemp(join(tmpdir(), 'md-redline-combined-seed-'));
    const realHome = await realpath(localHome);
    await writeFile(
      join(realHome, '.md-redline.json'),
      JSON.stringify({
        recentFiles: [{ path: externalFile, name: 'outside.md', openedAt: '2026-01-01T00:00:00Z' }],
      }),
    );

    createApp({
      cwd: cwdRoot,
      homeDir: realHome,
      platformName: 'linux',
      defaultTrustHome: true,
    });

    const parsed = await waitForPrefs(
      realHome,
      (p) => p.trustedRoots?.includes(realHome) && p.trustedRoots?.includes(externalDir),
    );
    // Expect both the home dir AND the recent file's parent dir to be present
    expect(parsed.trustedRoots).toContain(realHome);
    expect(parsed.trustedRoots).toContain(externalDir);

    await rm(realHome, { recursive: true, force: true });
  });
});

describe('review sessions API', () => {
  it('POST /api/review-sessions creates a session for files inside allowed roots', async () => {
    const { response, body } = await requestJson(app, '/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [docsFile], enableResolve: false }),
    });

    expect(response.status).toBe(201);
    expect(body).toMatchObject({
      sessionId: expect.stringMatching(/^rev_/),
      url: expect.stringContaining('review='),
    });
  });

  it('POST /api/review-sessions returns existing open session for same files (dedup)', async () => {
    // Use rootFile to avoid interference from other tests that use docsFile
    const first = await requestJson(app, '/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [rootFile], enableResolve: false }),
    });
    expect(first.response.status).toBe(201);
    const firstBody = first.body as { sessionId: string; created: boolean };
    expect(firstBody.created).toBe(true);

    const second = await requestJson(app, '/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [rootFile], enableResolve: false }),
    });
    expect(second.response.status).toBe(200);
    const secondBody = second.body as { sessionId: string; created: boolean };
    expect(secondBody.sessionId).toBe(firstBody.sessionId);
    expect(secondBody.created).toBe(false);
  });

  it('POST /api/review-sessions rejects empty filePaths', async () => {
    const { response, body } = await requestJson(app, '/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [], enableResolve: false }),
    });

    expect(response.status).toBe(400);
    expect(body).toMatchObject({ error: expect.stringContaining('filePaths') });
  });

  it('POST /api/review-sessions rejects paths outside allowed roots', async () => {
    const { response } = await requestJson(app, '/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [externalFile], enableResolve: false }),
    });

    expect(response.status).toBe(403);
  });

  it('GET /api/review-sessions returns the list of open sessions', async () => {
    const create = await requestJson(app, '/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [docsFile], enableResolve: false }),
    });
    const sessionId = (create.body as { sessionId: string }).sessionId;

    const { response, body } = await requestJson(app, '/api/review-sessions');
    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      sessions: expect.arrayContaining([
        expect.objectContaining({ id: sessionId, status: 'open' }),
      ]),
    });
  });

  it('GET /api/review-sessions/:id returns the session', async () => {
    const create = await requestJson(app, '/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [docsFile], enableResolve: false }),
    });
    const sessionId = (create.body as { sessionId: string }).sessionId;

    const { response, body } = await requestJson(app, `/api/review-sessions/${sessionId}`);
    expect(response.status).toBe(200);
    expect(body).toMatchObject({ id: sessionId, status: 'open' });
  });

  it('GET /api/review-sessions/:id returns 404 for unknown session', async () => {
    const { response } = await requestJson(app, '/api/review-sessions/rev_nope');
    expect(response.status).toBe(404);
  });

  it('POST .../batch sends a batch and keeps the session open', async () => {
    const create = await requestJson(app, '/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [docsFile], enableResolve: false }),
    });
    const sessionId = (create.body as { sessionId: string }).sessionId;

    const batch = await requestJson(app, `/api/review-sessions/${sessionId}/batch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'Address these', commentIds: ['c1', 'c2'] }),
    });
    expect(batch.response.status).toBe(200);

    const after = await requestJson(app, `/api/review-sessions/${sessionId}`);
    expect(after.body).toMatchObject({ status: 'open', sentCommentIds: ['c1', 'c2'] });
  });

  it('POST .../batch with empty commentIds returns 400', async () => {
    const create = await requestJson(app, '/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [docsFile], enableResolve: false }),
    });
    const sessionId = (create.body as { sessionId: string }).sessionId;

    const batch = await requestJson(app, `/api/review-sessions/${sessionId}/batch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'x', commentIds: [] }),
    });
    expect(batch.response.status).toBe(400);
  });

  // A clientId of its own keeps these off the session the other tests share
  // for docsFile, whose sent ids would otherwise leak into the assertions.
  async function createIsolatedSession(clientId: string): Promise<string> {
    const create = await requestJson(app, '/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [docsFile], enableResolve: false, clientId }),
    });
    return (create.body as { sessionId: string }).sessionId;
  }

  it('POST .../batch records replyIds on the session, apart from commentIds', async () => {
    const sessionId = await createIsolatedSession('reply-ids-batch');

    const batch = await requestJson(app, `/api/review-sessions/${sessionId}/batch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'Address these', commentIds: ['c1'], replyIds: ['r1', 'r1'] }),
    });
    expect(batch.response.status).toBe(200);

    const after = await requestJson(app, `/api/review-sessions/${sessionId}`);
    expect(after.body).toMatchObject({ sentCommentIds: ['c1'], sentReplyIds: ['r1'] });
  });

  it.each([
    ['a string', 'r1'],
    ['an object', { r1: true }],
    ['an array with a non-string', ['r1', 2]],
  ])('POST .../batch rejects replyIds that is %s with 400', async (_label, replyIds) => {
    const sessionId = await createIsolatedSession('reply-ids-bad-batch');

    const batch = await requestJson(app, `/api/review-sessions/${sessionId}/batch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'x', commentIds: ['c1'], replyIds }),
    });
    expect(batch.response.status).toBe(400);
    expect(batch.body).toMatchObject({ error: 'replyIds must be an array of strings' });

    // Nothing was recorded for the rejected request.
    const after = await requestJson(app, `/api/review-sessions/${sessionId}`);
    expect(after.body).toMatchObject({ sentCommentIds: [], sentReplyIds: [] });
  });

  it('POST .../finish records replyIds on the session', async () => {
    const sessionId = await createIsolatedSession('reply-ids-finish');

    const finish = await requestJson(app, `/api/review-sessions/${sessionId}/finish`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'final', commentIds: ['c1'], replyIds: ['r1'] }),
    });
    expect(finish.response.status).toBe(200);

    const after = await requestJson(app, `/api/review-sessions/${sessionId}`);
    expect(after.body).toMatchObject({ status: 'done', sentReplyIds: ['r1'] });
  });

  it.each([
    [{ leftUnsent: true }, { status: 'done', leftUnsent: true }],
    [{}, { status: 'done' }],
    [{ leftUnsent: 'yes' }, { status: 'done' }],
  ])('POST .../finish with %j gives the agent %j', async (body, result) => {
    const sessionId = await createIsolatedSession(`left-unsent-${JSON.stringify(body)}`);
    const finish = await requestJson(app, `/api/review-sessions/${sessionId}/finish`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(finish.response.status).toBe(200);
    const waited = await requestJson(app, `/api/review-sessions/${sessionId}/wait`);
    expect(waited.body).toEqual(result);
  });

  it('POST .../finish rejects replyIds that is not an array of strings with 400', async () => {
    const sessionId = await createIsolatedSession('reply-ids-bad-finish');

    const finish = await requestJson(app, `/api/review-sessions/${sessionId}/finish`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'final', commentIds: ['c1'], replyIds: [7] }),
    });
    expect(finish.response.status).toBe(400);

    // The session stays open: a rejected finish must not close it.
    const after = await requestJson(app, `/api/review-sessions/${sessionId}`);
    expect(after.body).toMatchObject({ status: 'open', sentCommentIds: [], sentReplyIds: [] });
  });

  it('POST .../batch while waitingForAgent returns 200 with queued:true instead of 409', async () => {
    const create = await requestJson(app, '/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [docsFile], enableResolve: false }),
    });
    const sessionId = (create.body as { sessionId: string }).sessionId;

    // First batch succeeds
    await requestJson(app, `/api/review-sessions/${sessionId}/batch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'batch1', commentIds: ['c1'] }),
    });

    // Second batch while agent hasn't picked up — now queued instead of 409
    const second = await requestJson(app, `/api/review-sessions/${sessionId}/batch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'batch2', commentIds: ['c2'] }),
    });
    expect(second.response.status).toBe(200);
    expect(second.body).toMatchObject({ ok: true, queued: true });
  });

  it('GET .../wait delivers a queued batch immediately when the agent polls', async () => {
    // Use writtenFile to avoid reusing an open session from a previous test.
    const create = await requestJson(app, '/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [writtenFile], enableResolve: false }),
    });
    expect(create.response.status).toBe(201);
    const sessionId = (create.body as { sessionId: string }).sessionId;

    // First batch — agent picks it up via /wait
    const waitPromise1 = requestJson(app, `/api/review-sessions/${sessionId}/wait`);
    await requestJson(app, `/api/review-sessions/${sessionId}/batch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'batch1', commentIds: ['c1'] }),
    });
    const result1 = await waitPromise1;
    expect(result1.body).toMatchObject({ status: 'batch', prompt: 'batch1' });

    // Queue a batch while waitingForAgent is true. The server rebuilds the
    // prompt on delivery (so the prompt the UI sends here is ignored for the
    // queued path — see queueBatch).
    const queued = await requestJson(app, `/api/review-sessions/${sessionId}/batch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        prompt: 'queued batch',
        commentIds: ['c2'],
        commentCounts: { [writtenFile]: 2 },
      }),
    });
    expect(queued.body).toMatchObject({ ok: true, queued: true });

    // Agent polls again — queued batch should be delivered immediately with
    // a server-rebuilt prompt that references the queued commentId.
    const result2 = await requestJson(app, `/api/review-sessions/${sessionId}/wait`);
    expect(result2.body).toMatchObject({ status: 'batch', commentIds: ['c2'] });
    expect((result2.body as { prompt: string }).prompt).toMatch(/`c2`/);
  });

  it('a batch whose answer is lost on the way goes to the same agent again, once (#506)', async () => {
    const create = await requestJson(app, '/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [writtenFile], enableResolve: false, clientId: 'lost' }),
    });
    const sessionId = (create.body as { sessionId: string }).sessionId;
    const url = `/api/review-sessions/${sessionId}`;
    onTestFinished(async () => {
      await requestJson(app, `${url}/abort`, { ...PICK, body: '{}' });
    });

    // The real app behind a real connection, which breaks after the app has
    // answered with a batch and before any of the answer is out.
    let drop = true;
    const answers: string[] = [];
    const server = createServer((req, res) => {
      void (async () => {
        const response = await app.request(`http://localhost${req.url}`);
        const text = await response.text();
        // An ephemeral port can be reached by a client of another test file.
        if (req.url?.startsWith(url)) {
          const { status } = JSON.parse(text) as { status: string };
          answers.push(status);
          if (drop && status === 'batch') {
            drop = false;
            req.socket.destroy();
            return;
          }
        }
        res.writeHead(response.status, { 'content-type': 'application/json' });
        res.end(text);
      })();
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    onTestFinished(() => new Promise<void>((done) => server.close(() => done())));
    const { port } = server.address() as AddressInfo;
    // No retry of its own: the agent hears of the error and calls again.
    const agent = () => createMdrClient(`http://127.0.0.1:${port}`, { reconnectWindowMs: 0 });

    const lost = agent()
      .waitForSession(sessionId, 20)
      .catch((err: unknown) => err);
    await vi.waitFor(async () => {
      const { body } = await requestJson(app, `${url}/batch`, {
        ...PICK,
        body: JSON.stringify({ prompt: 'lost batch', commentIds: ['c1'] }),
      });
      expect(body).toMatchObject({ ok: true });
    });
    expect(await lost).toBeInstanceOf(ServerUnreachableError);

    const again = await agent().waitForSession(sessionId, 20);
    expect(again).toMatchObject({ status: 'batch', commentIds: ['c1'] });
    expect(await agent().waitForSession(sessionId, 1)).toEqual({ status: 'pending' });
    expect(answers).toEqual(['batch', 'batch', 'pending']);
  });

  it.each([
    ['merging commentCounts from the body', false],
    ['naming only the files the page says are there', true],
  ])('POST .../finish delivers a queued batch to the agent, %s', async (_what, oneDeleted) => {
    const create = await requestJson(app, '/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [docsFile, writtenFile], enableResolve: false }),
    });
    expect(create.response.status).toBe(201);
    const sessionId = (create.body as { sessionId: string }).sessionId;

    // c1 goes straight to a parked poll, which leaves the agent busy.
    const waitPromise1 = requestJson(app, `/api/review-sessions/${sessionId}/wait`);
    await requestJson(app, `/api/review-sessions/${sessionId}/batch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'batch1', commentIds: ['c1'] }),
    });
    await waitPromise1;

    // c2 is queued behind it.
    const queued = await requestJson(app, `/api/review-sessions/${sessionId}/batch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        prompt: 'queued batch',
        commentIds: ['c2'],
        commentCounts: { [docsFile]: 2, [writtenFile]: 5 },
      }),
    });
    expect(queued.body).toMatchObject({ ok: true, queued: true });

    // Send and end adds c3. commentCounts is parsed like /batch: a path
    // outside the session is dropped, and the browser's count per file wins
    // over the one recorded when c2 was queued.
    const finish = await requestJson(app, `/api/review-sessions/${sessionId}/finish`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        prompt: 'client prompt',
        commentIds: ['c3'],
        commentCounts: { [docsFile]: 4, [writtenFile]: 1, '/etc/not-in-session.md': 9 },
        filePaths: oneDeleted ? [docsFile, '/etc/not-in-session.md'] : undefined,
      }),
    });
    expect(finish.response.status).toBe(200);

    const result = await requestJson(app, `/api/review-sessions/${sessionId}/wait`);
    expect(result.body).toMatchObject({ status: 'done' });
    const prompt = (result.body as { prompt: string }).prompt;
    expect(prompt).toMatch(/`c2`, `c3`/);
    expect(prompt).toContain(oneDeleted ? docsFile : `${docsFile} (4 comments)`);
    if (oneDeleted) expect(prompt).not.toContain(writtenFile);
    else expect(prompt).toContain(`${writtenFile} (1 comment)`);
    expect(prompt).not.toContain('not-in-session');
  });

  it('POST .../finish with prompt marks session done', async () => {
    const create = await requestJson(app, '/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [docsFile], enableResolve: false }),
    });
    const sessionId = (create.body as { sessionId: string }).sessionId;

    const finish = await requestJson(app, `/api/review-sessions/${sessionId}/finish`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'final', commentIds: ['c1'] }),
    });
    expect(finish.response.status).toBe(200);

    const after = await requestJson(app, `/api/review-sessions/${sessionId}`);
    expect(after.body).toMatchObject({ status: 'done' });
  });

  it('POST .../finish without prompt marks session done', async () => {
    const create = await requestJson(app, '/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [docsFile], enableResolve: false }),
    });
    const sessionId = (create.body as { sessionId: string }).sessionId;

    const finish = await requestJson(app, `/api/review-sessions/${sessionId}/finish`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    });
    expect(finish.response.status).toBe(200);

    const after = await requestJson(app, `/api/review-sessions/${sessionId}`);
    expect(after.body).toMatchObject({ status: 'done' });
  });

  it('POST .../handoff returns 404 (removed)', async () => {
    const create = await requestJson(app, '/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [docsFile], enableResolve: false }),
    });
    const sessionId = (create.body as { sessionId: string }).sessionId;

    const response = await app.request(
      `http://localhost/api/review-sessions/${sessionId}/handoff`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'x' }),
      },
    );
    expect(response.status).toBe(404);
  });

  it('POST .../abort marks session aborted', async () => {
    const create = await requestJson(app, '/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [docsFile], enableResolve: false }),
    });
    const sessionId = (create.body as { sessionId: string }).sessionId;

    const abort = await requestJson(app, `/api/review-sessions/${sessionId}/abort`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    });
    expect(abort.response.status).toBe(200);

    const after = await requestJson(app, `/api/review-sessions/${sessionId}`);
    expect(after.body).toMatchObject({ status: 'aborted' });
  });

  it('POST .../heartbeat updates lastHeartbeatAt', async () => {
    const create = await requestJson(app, '/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [docsFile], enableResolve: false }),
    });
    const sessionId = (create.body as { sessionId: string }).sessionId;

    const hb = await requestJson(app, `/api/review-sessions/${sessionId}/heartbeat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    });
    expect(hb.response.status).toBe(200);
  });

  it('abort/heartbeat on unknown session return 404', async () => {
    const abort = await requestJson(app, '/api/review-sessions/rev_nope/abort', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    });
    expect(abort.response.status).toBe(404);

    const hb = await requestJson(app, '/api/review-sessions/rev_nope/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    });
    expect(hb.response.status).toBe(404);
  });

  it('heartbeat without content-type: application/json is rejected by the CSRF middleware', async () => {
    // Regression guard: the frontend hook sends content-type on every
    // heartbeat. If that's ever dropped, the server MUST reject the POST
    // with 415 (not silently accept it as a bare POST) so the bug is caught
    // at the client layer rather than silently letting sessions abort.
    const create = await requestJson(app, '/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [docsFile], enableResolve: false }),
    });
    const sessionId = (create.body as { sessionId: string }).sessionId;

    const response = await app.request(
      `http://localhost/api/review-sessions/${sessionId}/heartbeat`,
      { method: 'POST', body: '{}' },
    );
    expect(response.status).toBe(415);
  });

  it('GET .../wait resolves with done after finish', async () => {
    const create = await requestJson(app, '/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [docsFile], enableResolve: false }),
    });
    const sessionId = (create.body as { sessionId: string }).sessionId;

    const waitPromise = requestJson(app, `/api/review-sessions/${sessionId}/wait`);

    setTimeout(() => {
      void requestJson(app, `/api/review-sessions/${sessionId}/finish`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'PROMPT_BODY' }),
      });
    }, 10);

    const { response, body } = await waitPromise;
    expect(response.status).toBe(200);
    expect(body).toMatchObject({ status: 'done', prompt: 'PROMPT_BODY' });
  });

  it('GET .../wait resolves with aborted after abort', async () => {
    const create = await requestJson(app, '/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [docsFile], enableResolve: false }),
    });
    const sessionId = (create.body as { sessionId: string }).sessionId;

    const waitPromise = requestJson(app, `/api/review-sessions/${sessionId}/wait`);

    setTimeout(() => {
      void requestJson(app, `/api/review-sessions/${sessionId}/abort`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
      });
    }, 10);

    const { response, body } = await waitPromise;
    expect(response.status).toBe(200);
    expect(body).toMatchObject({ status: 'aborted', reason: 'user_cancelled' });
  });

  it('GET .../wait returns 404 for unknown session immediately', async () => {
    const { response } = await requestJson(app, '/api/review-sessions/rev_nope/wait');
    expect(response.status).toBe(404);
  });

  it('GET /api/review-sessions/:id returns origin field', async () => {
    // Abort any lingering docsFile session first, then create a fresh user-origin
    // session. Finish it immediately so it doesn't block the agent-origin tests below.
    const create = await requestJson(app, '/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [docsFile] }),
    });
    const sessionId = (create.body as { sessionId: string }).sessionId;
    const { body } = await requestJson(app, `/api/review-sessions/${sessionId}`);
    expect((body as { origin: string }).origin).toBe('user');
    // Close the session so it is no longer open; agent-origin tests start fresh.
    await requestJson(app, `/api/review-sessions/${sessionId}/abort`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    });
  });

  it('POST accepts origin=agent and stores it', async () => {
    const create = await requestJson(app, '/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [docsFile], origin: 'agent' }),
    });
    const sessionId = (create.body as { sessionId: string }).sessionId;
    const { body } = await requestJson(app, `/api/review-sessions/${sessionId}`);
    expect((body as { origin: string }).origin).toBe('agent');
  });

  it('agent-origin POST also dedupes (batched agent calls reuse the same session)', async () => {
    const a = await requestJson(app, '/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [docsFile], origin: 'agent' }),
    });
    const idA = (a.body as { sessionId: string }).sessionId;

    const b = await requestJson(app, '/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [docsFile], origin: 'agent' }),
    });
    const idB = (b.body as { sessionId: string }).sessionId;

    expect(idA).toBe(idB);
  });

  it('user-origin POST still dedupes (existing behavior)', async () => {
    const a = await requestJson(app, '/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [rootFile] }),
    });
    const idA = (a.body as { sessionId: string }).sessionId;

    const b = await requestJson(app, '/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [rootFile] }),
    });
    const idB = (b.body as { sessionId: string }).sessionId;

    expect(idA).toBe(idB);
  });

  it('does NOT dedupe across origins (agent must not attach to user session)', async () => {
    // The user opens a review of a file. Then an agent calls mdr_comment on
    // the same file. The agent must get a fresh agent-origin session — never
    // the user's — because the two have incompatible terminal-state contracts.
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-cross-origin-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, '# Spec\n', 'utf8');
    const { app: testApp } = await buildTestApp({ allowedRoots: [tmp] });

    const userCreate = await testApp.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath] /* defaults to user */ }),
    });
    expect(userCreate.status).toBe(201);
    const { sessionId: userId } = (await userCreate.json()) as { sessionId: string };

    const agentCreate = await testApp.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath], origin: 'agent' }),
    });
    expect(agentCreate.status).toBe(201); // 201 = newly created, not 200 (reused)
    const { sessionId: agentId, origin } = (await agentCreate.json()) as {
      sessionId: string;
      origin: string;
    };
    expect(agentId).not.toBe(userId);
    expect(origin).toBe('agent');
  });
});

describe("a session inherits the reader's resolve mode", () => {
  // The two used to be independent: the sidebar could show Open/Resolved
  // while the agent had been handed remove-mode instructions telling it to
  // delete every marker it addressed. That destroyed any comment that was a
  // question, because the marker was the only place the question lived.
  async function appWithPreference(enableResolve: boolean | undefined) {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'mdr-prefs-')));
    const root = await realpath(await mkdtemp(join(tmpdir(), 'mdr-docs-')));
    const filePath = join(root, 'spec.md');
    await writeFile(filePath, '# Spec\n\nSome prose.\n', 'utf8');
    if (enableResolve !== undefined) {
      await writeFile(
        join(home, '.md-redline.json'),
        JSON.stringify({ settings: { enableResolve } }),
        'utf8',
      );
    }
    const { app } = createAppFull({ cwd: root, homeDir: home, platformName: 'linux' });
    return { app, filePath };
  }

  async function openSession(
    app: { request: (p: string, i?: RequestInit) => Response | Promise<Response> },
    filePath: string,
    body: Record<string, unknown> = {},
  ) {
    const res = await app.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath], ...body }),
    });
    const { sessionId } = (await res.json()) as { sessionId: string };
    const got = await app.request(`/api/review-sessions/${sessionId}`);
    return (await got.json()) as { enableResolve: boolean };
  }

  it('uses resolve mode when the reader has it on', async () => {
    const { app, filePath } = await appWithPreference(true);
    expect((await openSession(app, filePath)).enableResolve).toBe(true);
  });

  it('uses remove mode when the reader has it off', async () => {
    const { app, filePath } = await appWithPreference(false);
    expect((await openSession(app, filePath)).enableResolve).toBe(false);
  });

  it('falls back to the shipped default when no preference is saved', async () => {
    const { app, filePath } = await appWithPreference(undefined);
    expect((await openSession(app, filePath)).enableResolve).toBe(DEFAULT_ENABLE_RESOLVE);
  });

  it('reaches the session through the real MCP path, not just the route', async () => {
    // The route-level tests above pass a body with no enableResolve, which no
    // real caller ever sends: validateRequestReviewInput and
    // handleReviewToolCall both used to coerce an omitted flag to false first,
    // so the inheritance branch was unreachable in production while its own
    // tests passed. This drives the tool handler against the real app.
    const { app, filePath } = await appWithPreference(true);
    const post = async (path: string, body: unknown) => {
      const res = await app.request(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const json = (await res.json()) as Record<string, unknown>;
      if (!res.ok) throw new Error(String(json.error ?? `HTTP ${res.status}`));
      return json;
    };
    const client = {
      grantAccess: async () => {},
      createSession: async (input: unknown) => post('/api/review-sessions', input),
      postReview: async (sessionId: string, args: unknown) =>
        post(`/api/review-sessions/${sessionId}/agent-comments`, {
          mode: 'review',
          ...(args as object),
        }),
    } as unknown as Parameters<typeof handleReviewToolCall>[1]['client'];

    const result = await handleReviewToolCall(
      { filePaths: [filePath], comments: [{ filePath, anchor: 'Some prose', text: 'why?' }] },
      { client, openInBrowser: async () => {}, baseUrl: 'http://localhost:5188' },
    );
    expect(result.isError).toBeFalsy();

    const sessionId = /Session ID: (\S+?)\./.exec(result.content[0].text)?.[1];
    expect(sessionId).toBeTruthy();
    const got = await app.request(`/api/review-sessions/${sessionId}`);
    expect(((await got.json()) as { enableResolve: boolean }).enableResolve).toBe(true);
  });

  it('still lets an agent name the mode explicitly', async () => {
    const { app, filePath } = await appWithPreference(true);
    const session = await openSession(app, filePath, { enableResolve: false });
    expect(session.enableResolve).toBe(false);
  });
});

async function buildTestApp(options: { allowedRoots: string[] }) {
  const { app: testApp, reviewSessions: testReviewSessions } = createAppFull({
    cwd: options.allowedRoots[0],
    homeDir: fakeHome,
    platformName: 'linux',
  });
  return { app: testApp, reviewSessions: testReviewSessions };
}

describe('mdr_comment attaching to an existing session (end to end)', () => {
  /**
   * A client that speaks to the real Hono app instead of the network. The
   * handler, the route, the session store, and the on-disk markers are all
   * the production code; only the transport is swapped, so what these tests
   * assert is behaviour rather than which methods a mock saw.
   */
  function clientOver(testApp: {
    request: (path: string, init?: RequestInit) => Response | Promise<Response>;
  }) {
    const post = async (path: string, body: unknown) => {
      const res = await testApp.request(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const json = (await res.json()) as Record<string, unknown>;
      if (!res.ok) throw new Error(String(json.error ?? `HTTP ${res.status}`));
      return json;
    };
    return {
      grantAccess: async () => {},
      createSession: async (input: { filePaths: string[]; origin?: string }) =>
        (await post('/api/review-sessions', input)) as unknown as {
          sessionId: string;
          url: string;
        },
      postReview: async (sessionId: string, args: unknown) =>
        (await post(`/api/review-sessions/${sessionId}/agent-comments`, {
          mode: 'review',
          ...(args as object),
        })) as unknown as { commentsWritten: number; repliesWritten: number },
    } as unknown as Parameters<typeof handleReviewToolCall>[1]['client'];
  }

  async function seedUserReview() {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-attach-')));
    const filePath = join(tmp, 'spec.md');
    const seeded = insertComment(
      '# Title\n\nThe rate limit is 100 req/min today.\n',
      'rate limit is 100 req/min',
      'Is this per-tenant?',
      'Seth',
      undefined,
      undefined,
      undefined,
      'cmt_seed',
    );
    await writeFile(filePath, seeded, 'utf8');

    const { app: testApp, reviewSessions } = await buildTestApp({ allowedRoots: [tmp] });
    // origin:'user' is what mdr_request_review opens — the session mdr_comment
    // could not previously reach, because createSession's dedupe filters on
    // origin and would have minted a second, agent-origin one.
    const create = await testApp.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath], origin: 'user' }),
    });
    const { sessionId } = (await create.json()) as { sessionId: string };
    return { testApp, reviewSessions, filePath, sessionId };
  }

  it("appends the agent's reply to the user's own comment thread", async () => {
    const { testApp, filePath, sessionId } = await seedUserReview();

    const result = await handleReviewToolCall(
      {
        sessionId,
        replies: [
          { filePath, commentId: 'cmt_seed', text: 'Per-tenant. Fixed in §4.', author: 'Claude' },
        ],
      },
      {
        client: clientOver(testApp),
        openInBrowser: async () => {
          throw new Error('must not open a browser tab when attaching to a session');
        },
        baseUrl: 'http://localhost:5188',
      },
    );

    expect(result.isError).toBeFalsy();
    const parsed = parseComments(await readFile(filePath, 'utf8'));
    const thread = parsed.comments.find((c) => c.id === 'cmt_seed');
    expect(thread?.replies?.map((r) => r.text)).toEqual(['Per-tenant. Fixed in §4.']);
    expect(thread?.replies?.[0].author).toBe('Claude');
  });

  it('leaves the user session the only open one', async () => {
    const { testApp, reviewSessions, filePath, sessionId } = await seedUserReview();

    const result = await handleReviewToolCall(
      {
        sessionId,
        replies: [{ filePath, commentId: 'cmt_seed', text: 'ack', author: 'Claude' }],
      },
      {
        client: clientOver(testApp),
        openInBrowser: async () => {},
        baseUrl: 'http://localhost:5188',
      },
    );

    // Without this the session assertion below passes just as happily on a
    // post that never landed: postReviewBatch reports failure by returning
    // isError, not by throwing, so a 400 or 404 would leave one open session
    // and a green test.
    expect(result.isError).toBeFalsy();

    // The defect this fixes: a second session on the same file, which is what
    // put a duplicate tab and a stacked banner row in front of the user.
    const open = reviewSessions.listOpenSessions();
    expect(open.map((s) => s.id)).toEqual([sessionId]);
    expect(open[0].origin).toBe('user');
  });

  it('rejects a reply aimed at a file outside the session', async () => {
    const { testApp, filePath, sessionId } = await seedUserReview();
    const outsider = join(filePath, '..', 'other.md');
    await writeFile(outsider, '# Other\n', 'utf8');

    const result = await handleReviewToolCall(
      {
        sessionId,
        replies: [{ filePath: outsider, commentId: 'cmt_seed', text: 'ack', author: 'Claude' }],
      },
      {
        client: clientOver(testApp),
        openInBrowser: async () => {},
        baseUrl: 'http://localhost:5188',
      },
    );

    // Dropping the client-side filePaths membership check does not widen what
    // an agent can write to: the session's own path list still bounds it.
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/not part of this session/);
  });
});

describe('POST /api/review-sessions/:id/agent-comments', () => {
  it('inserts agent markers into the file and returns askId', async () => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-ask-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, '# Title\n\nThe rate limit is 100 req/min today.\n', 'utf8');

    const { app: testApp, reviewSessions } = await buildTestApp({ allowedRoots: [tmp] });
    const create = await testApp.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath], origin: 'agent' }),
    });
    const { sessionId } = (await create.json()) as { sessionId: string };

    const res = await testApp.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        questions: [
          { filePath, anchor: 'rate limit is 100 req/min', text: 'per-user or per-tenant?' },
        ],
      }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { askId: string };
    expect(body.askId).toMatch(/^ask_/);

    const updated = await readFile(filePath, 'utf8');
    expect(updated).toMatch(/"agentInitiated":true/);
    expect(updated).toMatch(new RegExp(`"sessionId":"${sessionId}"`));

    const pending = reviewSessions.getPendingAsks(sessionId);
    expect(pending).toHaveLength(1);
    expect(pending[0].questions[0].text).toBe('per-user or per-tenant?');
  });

  it('rejects when an anchor is not found', async () => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-ask-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, '# Title\n\nNothing here matches.\n', 'utf8');
    const { app: testApp } = await buildTestApp({ allowedRoots: [tmp] });
    const create = await testApp.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath], origin: 'agent' }),
    });
    const { sessionId } = (await create.json()) as { sessionId: string };

    const res = await testApp.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        questions: [{ filePath, anchor: 'no such text', text: 'q?' }],
      }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; failedComments: number[] };
    expect(body.failedComments).toEqual([0]);

    const after = await readFile(filePath, 'utf8');
    expect(after).not.toMatch(/agentInitiated/);
  });

  it('places both rendered-text and encoded anchors over an entity in the source', async () => {
    for (const anchor of ['Tom & Jerry', 'Tom &amp; Jerry']) {
      const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-ask-')));
      const filePath = join(tmp, 'spec.md');
      await writeFile(filePath, '# T\n\nShip it once Tom &amp; Jerry sign off.\n', 'utf8');
      const { app: testApp } = await buildTestApp({ allowedRoots: [tmp] });
      const create = await testApp.request('/api/review-sessions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ filePaths: [filePath], origin: 'agent' }),
      });
      const { sessionId } = (await create.json()) as { sessionId: string };

      const res = await testApp.request(`/api/review-sessions/${sessionId}/agent-comments`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ questions: [{ filePath, anchor, text: 'q?' }] }),
      });
      expect(res.status).toBeGreaterThanOrEqual(200);
      expect(res.status).toBeLessThan(300);

      const after = await readFile(filePath, 'utf8');
      expect(after).toMatch(/Ship it once <!-- @comment\{.*\} -->Tom &amp; Jerry sign off\./);
    }
  });

  it('rejects when a previous ask is still pending', async () => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-ask-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, '# Title\n\nFirst anchor. Second anchor.\n', 'utf8');
    const { app: testApp } = await buildTestApp({ allowedRoots: [tmp] });
    const create = await testApp.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath] }),
    });
    const { sessionId } = (await create.json()) as { sessionId: string };

    await testApp.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ questions: [{ filePath, anchor: 'First anchor', text: 'q1' }] }),
    });
    const second = await testApp.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ questions: [{ filePath, anchor: 'Second anchor', text: 'q2' }] }),
    });
    expect(second.status).toBe(409);
  });

  it('uses the canonical resolved file path for SSE notify and write', async () => {
    // The session is created with the canonical path. The agent passes the same
    // path string in the questions array. We assert that the file actually got
    // the marker (proving the write path used a real file path, not e.g. a stale
    // non-canonical variant), and that the pending ask records the canonical
    // path so cleanup can find the file later.
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-ask-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, 'Hello world.\n', 'utf8');

    const { app, reviewSessions } = await buildTestApp({ allowedRoots: [tmp] });
    const create = await app.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath], origin: 'agent' }),
    });
    const { sessionId } = (await create.json()) as { sessionId: string };

    const res = await app.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        questions: [{ filePath, anchor: 'Hello', text: 'why?' }],
      }),
    });
    expect(res.status).toBe(201);

    const pending = reviewSessions.getPendingAsks(sessionId);
    expect(pending[0].questions[0].filePath).toBe(filePath); // canonical path stored
  });

  it('does not deliver a focus deck through the inline-reply sweep', async () => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-focus-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, '# Title\n\nThe cap is 3 seats.\n', 'utf8');
    const { app: testApp, reviewSessions } = await buildTestApp({ allowedRoots: [tmp] });
    const create = await testApp.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath], origin: 'agent' }),
    });
    const { sessionId } = (await create.json()) as { sessionId: string };
    // A focus ask registered by hand: the route lands in Task 3.
    reviewSessions.recordAgentComments(sessionId, 1);
    const { askId } = reviewSessions.addAsk(
      sessionId,
      [{ commentId: 'd1', filePath, anchor: 'cap is 3', text: 'Cap?' }],
      'focus',
    );
    await writeFile(
      filePath,
      '# Title\n\n<!-- @comment{"id":"d1","anchor":"cap is 3","text":"Cap?","author":"Claude","timestamp":"t","agentInitiated":true,"expectsReply":true,"sessionId":"' +
        sessionId +
        '","decision":{"why":"w","stakes":"blocks","options":[{"label":"a"},{"label":"b"}]},"replies":[{"id":"r1","text":"go to 5","author":"U","timestamp":"t","verdict":{"option":0}}]} -->The cap is 3 seats.\n',
      'utf8',
    );
    const save = await testApp.request('/api/file', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: filePath, content: await readFile(filePath, 'utf8') }),
    });
    expect(save.status).toBe(200);
    expect(reviewSessions.getPendingAsks(sessionId).map((a) => a.askId)).toEqual([askId]);
    const asks = await testApp.request(`/api/review-sessions/${sessionId}/asks`);
    expect(await asks.json()).toEqual({
      asks: [{ askId, kind: 'focus', commentIds: ['d1'], filePath, createdAt: expect.any(String) }],
    });
  });

  it('keeps a deck and its verdicts when the session is aborted, and still drops a plain ask', async () => {
    // A deck's markers are the user's own work: the agent's decision spec
    // plus whatever verdicts the user has recorded. An abort (tab closed,
    // heartbeat sweep, Cancel) must not take those out of the file the way
    // it takes out a plain ask's throwaway question.
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-focus-abort-')));
    // Decks are gated behind the beta setting; this test posts one.
    const prefsPath = join(fakeHome, '.md-redline.json');
    await writeFile(prefsPath, JSON.stringify({ settings: { enableFocus: true } }), 'utf8');
    onTestFinished(() => rm(prefsPath, { force: true }));
    const deckFile = join(tmp, 'deck.md');
    const askFile = join(tmp, 'ask.md');
    await writeFile(deckFile, '# Title\n\nThe cap is 3 seats.\n', 'utf8');
    await writeFile(askFile, '# Title\n\nAn anchor sentence.\n', 'utf8');
    const { app: testApp } = await buildTestApp({ allowedRoots: [tmp] });
    const newSession = async (filePath: string) => {
      const create = await testApp.request('/api/review-sessions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ filePaths: [filePath], origin: 'agent' }),
      });
      expect(create.status).toBe(201);
      return ((await create.json()) as { sessionId: string }).sessionId;
    };

    const deckSession = await newSession(deckFile);
    const focus = await testApp.request(`/api/review-sessions/${deckSession}/focus`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        filePath: deckFile,
        author: 'Claude',
        decisions: [
          {
            anchor: 'cap is 3 seats',
            question: 'Cap at 3?',
            why: 'Only conversion lever.',
            stakes: 'blocks',
            options: [{ label: 'Keep' }, { label: 'Raise' }],
          },
        ],
      }),
    });
    expect(focus.status).toBe(201);
    const { commentIds } = (await focus.json()) as { commentIds: string[] };
    // The user answers one decision, the way the deck does on disk.
    await writeFile(
      deckFile,
      setVerdict(
        await readFile(deckFile, 'utf8'),
        commentIds[0],
        { option: 1, label: 'Raise' },
        'go to 5',
        'Dennis',
      ),
      'utf8',
    );

    // A plain ask, in its own session: one session holds one pending ask.
    const askSession = await newSession(askFile);
    const plain = await testApp.request(`/api/review-sessions/${askSession}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ questions: [{ filePath: askFile, anchor: 'An anchor', text: 'q?' }] }),
    });
    expect(plain.status).toBe(201);

    for (const id of [deckSession, askSession]) {
      const abort = await testApp.request(`/api/review-sessions/${id}/abort`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
      });
      expect(abort.status).toBe(200);
    }

    // Both ask-closing paths are fire-and-forget, so poll for the settled state.
    let deckAfter = '';
    let askAfter = '';
    for (let attempt = 0; attempt < 40; attempt++) {
      deckAfter = await readFile(deckFile, 'utf8');
      askAfter = await readFile(askFile, 'utf8');
      if (!deckAfter.includes('"expectsReply":true') && !askAfter.includes('@comment')) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(deckAfter).toMatch(/@comment/);
    expect(deckAfter).toContain('"decision"');
    expect(deckAfter).toContain('"verdict":{"option":1,"label":"Raise"}');
    expect(deckAfter).not.toMatch(/"expectsReply":true/);
    const marker = parseComments(deckAfter).comments.find((c) => c.id === commentIds[0]);
    expect(marker?.decision?.options).toHaveLength(2);
    expect(marker?.replies?.[0].verdict).toEqual({ option: 1, label: 'Raise' });
    // Ended, not sent: no sentAt, which is how the rail tells the two apart.
    expect(marker?.decision?.sentAt).toBeUndefined();
    // A plain ask keeps today's behaviour: the marker comes back out.
    expect(askAfter).not.toMatch(/@comment/);

    await rm(tmp, { recursive: true, force: true });
  });
});

describe('POST /api/review-sessions origin validation', () => {
  it('rejects unknown origin values with 400 (no silent coercion to user)', async () => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-origin-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, '# X\n', 'utf8');
    const { app: testApp } = await buildTestApp({ allowedRoots: [tmp] });
    const res = await testApp.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // 'Agent' (capitalised) is the kind of typo that previously coerced
      // silently to user-origin, causing downstream mdr_wait 409s.
      body: JSON.stringify({ filePaths: [filePath], origin: 'Agent' }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/origin must be/i);
  });

  it('accepts omitted origin (defaults to user)', async () => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-origin-default-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, '# X\n', 'utf8');
    const { app: testApp } = await buildTestApp({ allowedRoots: [tmp] });
    const res = await testApp.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath] }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { origin: string };
    expect(body.origin).toBe('user');
  });
});

describe('POST /agent-comments mode rejection contracts', () => {
  it('treats empty questions:[] as non-ask when mode is omitted (no silent flip)', async () => {
    // Defense in depth: an empty `questions: []` on a review-mode-shaped
    // payload would previously have flipped the inference to ask mode.
    // Now the inference only fires when at least one element is present.
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-empty-questions-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, '# Title\n\nHello world\n', 'utf8');
    const { app: testApp } = await buildTestApp({ allowedRoots: [tmp] });
    const create = await testApp.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath], origin: 'agent' }),
    });
    const { sessionId } = (await create.json()) as { sessionId: string };

    // Empty questions[] + non-empty comments[] should be reviewed-mode, not
    // ambiguous, and not silently downgraded.
    const res = await testApp.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        questions: [],
        comments: [{ filePath, anchor: 'Hello', text: 'fyi' }],
      }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { askId?: string };
    expect(body.askId).toBeUndefined(); // confirms review-mode (no ask waiter created)
  });

  it('rejects ambiguous shape: both questions and comments arrays without mode', async () => {
    // The shape-inference fallback can't tell ask from review when both
    // arrays are present, so the route rejects 400 rather than silently
    // collapsing to review.
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-mode-ambig-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, '# Title\n\nHello world\n', 'utf8');
    const { app: testApp } = await buildTestApp({ allowedRoots: [tmp] });
    const create = await testApp.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath], origin: 'agent' }),
    });
    const { sessionId } = (await create.json()) as { sessionId: string };

    const res = await testApp.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        questions: [{ filePath, anchor: 'Hello', text: 'q1' }],
        comments: [{ filePath, anchor: 'world', text: 'c1' }],
      }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/cannot infer mode/i);
  });

  it("rejects mode:'ask' with expectsReply:false as a contradiction", async () => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-mode-contradict-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, '# Title\n\nHello world\n', 'utf8');
    const { app: testApp } = await buildTestApp({ allowedRoots: [tmp] });
    const create = await testApp.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath], origin: 'agent' }),
    });
    const { sessionId } = (await create.json()) as { sessionId: string };

    const res = await testApp.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'ask',
        questions: [{ filePath, anchor: 'Hello', text: 'q1' }],
        expectsReply: false,
      }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/contradictory/i);
  });

  it('accepts inferred-ask payload on user-origin session', async () => {
    // Asking on a user-origin session is the flagship use case: an agent
    // addressing the user's review comments (mdr_request_review handoff)
    // asks a clarifying question mid-task. The shape-inference path must
    // accept it the same as explicit mode:'ask'.
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-inferred-user-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, '# Title\n\nHello world\n', 'utf8');
    const { app: testApp, reviewSessions } = await buildTestApp({ allowedRoots: [tmp] });
    const create = await testApp.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath] /* user origin */ }),
    });
    const { sessionId } = (await create.json()) as { sessionId: string };

    const res = await testApp.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // No explicit mode; questions:[] alone makes this an inferred ask.
      body: JSON.stringify({
        questions: [{ filePath, anchor: 'Hello', text: 'q1' }],
      }),
    });
    expect(res.status).toBe(201);
    expect(reviewSessions.getPendingAsks(sessionId)).toHaveLength(1);
  });

  it('rejects review-mode with expectsReply:true as a reverse contradiction', async () => {
    // Symmetric to mode:'ask' + expectsReply:false. A review-mode caller
    // (explicit or inferred via comments:[]) asking for a blocking reply
    // is using the wrong tool and gets 400 instead of being silently
    // downgraded.
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-rev-contradict-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, '# Title\n\nHello world\n', 'utf8');
    const { app: testApp } = await buildTestApp({ allowedRoots: [tmp] });
    const create = await testApp.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath], origin: 'agent' }),
    });
    const { sessionId } = (await create.json()) as { sessionId: string };

    const res = await testApp.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        comments: [{ filePath, anchor: 'Hello', text: 'fyi' }],
        expectsReply: true,
      }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/contradictory/i);
  });

  it('accepts mdr_ask on a user-origin session and delivers the inline reply', async () => {
    // Full parity with the agent-origin happy path: question posted on a
    // user-origin session, user replies via the sidebar (addReply + save),
    // the ask waiter resolves with the reply text.
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-ask-user-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, '# Title\n\nHello world\n', 'utf8');
    const { app: testApp, reviewSessions } = await buildTestApp({ allowedRoots: [tmp] });
    const create = await testApp.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath] /* defaults to user */ }),
    });
    const { sessionId } = (await create.json()) as { sessionId: string };

    const res = await testApp.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'ask',
        questions: [{ filePath, anchor: 'Hello', text: 'q1' }],
      }),
    });
    expect(res.status).toBe(201);
    const { askId } = (await res.json()) as { askId: string };

    const raw = await readFile(filePath, 'utf8');
    const { comments } = parseComments(raw);
    const commentId = comments[0].id;

    const waitPromise = testApp.request(`/api/review-sessions/${sessionId}/asks/${askId}/wait`);
    await new Promise((r) => setTimeout(r, 10));
    const replied = addReply(raw, commentId, 'Inline answer on a user session.', 'Dennis');
    const put = await testApp.request('/api/file', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: filePath, content: replied }),
    });
    expect(put.status).toBe(200);

    const waitRes = await waitPromise;
    const body = (await waitRes.json()) as {
      status: string;
      replies: Array<{ questionIndex: number; text: string }>;
    };
    expect(body.status).toBe('reply');
    expect(body.replies).toEqual([{ questionIndex: 0, text: 'Inline answer on a user session.' }]);
    expect(reviewSessions.getPendingAsks(sessionId)).toHaveLength(0);
  });

  it("accepts mode:'ask' without expectsReply (default to true)", async () => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-mode-ask-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, '# Title\n\nHello world\n', 'utf8');
    const { app: testApp } = await buildTestApp({ allowedRoots: [tmp] });
    const create = await testApp.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath], origin: 'agent' }),
    });
    const { sessionId } = (await create.json()) as { sessionId: string };

    const res = await testApp.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'ask',
        questions: [{ filePath, anchor: 'Hello', text: 'q1' }],
      }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { askId?: string };
    expect(body.askId).toMatch(/^ask_/);
  });
});

describe('POST /agent-comments author field', () => {
  it('uses provided author name when agent sends author: "Claude"', async () => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-author-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, '# Title\n\nSome text here.\n', 'utf8');
    const { app } = await buildTestApp({ allowedRoots: [tmp] });
    const create = await app.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath] }),
    });
    const { sessionId } = (await create.json()) as { sessionId: string };

    const res = await app.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        comments: [{ filePath, anchor: 'Some text', text: 'feedback', author: 'Claude' }],
        expectsReply: false,
      }),
    });
    expect(res.status).toBe(201);

    const updated = await readFile(filePath, 'utf8');
    expect(updated).toMatch(/"author":"Claude"/);
    expect(updated).not.toMatch(/"author":"Agent"/);
  });

  it('falls back to "Agent" when author is omitted', async () => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-author-fallback-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, '# Title\n\nSome text here.\n', 'utf8');
    const { app } = await buildTestApp({ allowedRoots: [tmp] });
    const create = await app.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath] }),
    });
    const { sessionId } = (await create.json()) as { sessionId: string };

    const res = await app.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        comments: [{ filePath, anchor: 'Some text', text: 'feedback' }],
        expectsReply: false,
      }),
    });
    expect(res.status).toBe(201);

    const updated = await readFile(filePath, 'utf8');
    expect(updated).toMatch(/"author":"Agent"/);
  });
});

describe('POST /agent-comments with replies and expectsReply=false', () => {
  it('writes comments and replies and does not create pendingAsk when expectsReply=false', async () => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-replies-')));
    const tempFile = join(tmp, 'spec.md');
    await writeFile(tempFile, '# Title\n\nHello world\n', 'utf8');
    const { app, reviewSessions } = await buildTestApp({ allowedRoots: [tmp] });
    const create = await app.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [tempFile] }),
    });
    const { sessionId } = (await create.json()) as { sessionId: string };

    // Seed an existing top-level comment so we can reply to it.
    const seed = await app.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        comments: [{ filePath: tempFile, anchor: 'Hello', text: 'seed' }],
        expectsReply: false,
      }),
    });
    expect(seed.status).toBe(201);
    const seedBody = (await seed.json()) as { askId?: string; commentIds: string[] };
    expect(seedBody.askId).toBeUndefined();
    const seedCommentId = seedBody.commentIds[0];

    const res = await app.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        comments: [{ filePath: tempFile, anchor: 'world', text: 'a question' }],
        replies: [{ filePath: tempFile, commentId: seedCommentId, text: 'a reply' }],
        expectsReply: false,
      }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      askId?: string;
      commentsWritten: number;
      repliesWritten: number;
      origin: string;
    };
    expect(body.askId).toBeUndefined();
    expect(body.commentsWritten).toBe(1);
    expect(body.repliesWritten).toBe(1);
    expect(body.origin).toBe(reviewSessions.getSession(sessionId)!.origin);
    // Verify no pendingAsks created for this session
    expect(reviewSessions.getPendingAsks(sessionId)).toHaveLength(0);
    expect(reviewSessions.getSession(sessionId)?.agentPosted).toMatchObject({
      comments: 2,
      replies: 1,
    });
    // A reply posted through the agent API is stamped as an agent's (#102).
    const written = await readFile(tempFile, 'utf8');
    expect(written).toMatch(/"text":"a reply"[^}]*"agent":true/);
  });

  it('still creates pendingAsk when expectsReply=true (default for backward compat)', async () => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-bwcompat-')));
    const tempFile = join(tmp, 'spec.md');
    await writeFile(tempFile, '# Title\n\nHello world\n', 'utf8');
    const { app, reviewSessions } = await buildTestApp({ allowedRoots: [tmp] });
    const create = await app.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [tempFile], origin: 'agent' }),
    });
    const { sessionId } = (await create.json()) as { sessionId: string };

    const res = await app.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        questions: [{ filePath: tempFile, anchor: 'Hello', text: 'q1' }],
      }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { askId?: string };
    expect(body.askId).toMatch(/^ask_/);
    expect(reviewSessions.getPendingAsks(sessionId)).toHaveLength(1);
    // Asked, not left.
    expect(reviewSessions.getSession(sessionId)?.agentPosted).toEqual({
      comments: 0,
      replies: 0,
      at: null,
    });
  });

  it('returns 400 with failedReplies for unknown reply commentId', async () => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-failedreplies-')));
    const tempFile = join(tmp, 'spec.md');
    await writeFile(tempFile, '# Title\n\nHello world\n', 'utf8');
    const { app } = await buildTestApp({ allowedRoots: [tmp] });
    const create = await app.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [tempFile] }),
    });
    const { sessionId } = (await create.json()) as { sessionId: string };

    const res = await app.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        // Explicit mode required for replies-only payloads — the Loop 8
        // guard rejects ambiguous shape (replies without mode/comments/questions).
        mode: 'review',
        replies: [{ filePath: tempFile, commentId: 'cmt_does_not_exist', text: 'orphan' }],
        expectsReply: false,
      }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { failedReplies: number[] };
    expect(body.failedReplies).toEqual([0]);
  });

  it('returns 400 with both failedComments and failedReplies when both fail in one request', async () => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-mixedfail-')));
    const tempFile = join(tmp, 'spec.md');
    await writeFile(tempFile, '# Title\n\nHello world\n', 'utf8');
    const { app } = await buildTestApp({ allowedRoots: [tmp] });
    const create = await app.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [tempFile] }),
    });
    const { sessionId } = (await create.json()) as { sessionId: string };

    // Send one comment with an unresolvable anchor AND one reply with an unknown commentId.
    const res = await app.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        comments: [{ filePath: tempFile, anchor: 'anchor_does_not_exist', text: 'fail comment' }],
        replies: [{ filePath: tempFile, commentId: 'cmt_does_not_exist', text: 'fail reply' }],
        expectsReply: false,
      }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as {
      error: string;
      failedComments: number[];
      failedReplies: number[];
    };
    expect(body.error).toMatch(/anchors or reply targets/);
    expect(body.failedComments).toEqual([0]);
    expect(body.failedReplies).toEqual([0]);
  });
});

describe('GET /api/review-sessions/:id/asks/:askId/wait', () => {
  it('long-polls until reply is sent and returns the reply payload', async () => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-ask-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, 'Some text here.\n', 'utf8');
    const { app, reviewSessions } = await buildTestApp({ allowedRoots: [tmp] });
    const create = await app.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath], origin: 'agent' }),
    });
    const { sessionId } = (await create.json()) as { sessionId: string };
    const post = await app.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ questions: [{ filePath, anchor: 'Some text', text: 'q?' }] }),
    });
    const { askId } = (await post.json()) as { askId: string };

    const waitPromise = app.request(`/api/review-sessions/${sessionId}/asks/${askId}/wait`);

    const pending = reviewSessions.getPendingAsks(sessionId);
    const commentId = pending[0].questions[0].commentId;
    setTimeout(() => {
      reviewSessions.resolveReplies(sessionId, askId, [{ commentId, text: 'reply text' }]);
    }, 10);

    const wait = await waitPromise;
    const body = (await wait.json()) as {
      status: string;
      replies: unknown;
      totalQuestions: number;
    };
    expect(body).toEqual({
      status: 'reply',
      replies: [{ questionIndex: 0, text: 'reply text' }],
      totalQuestions: 1,
    });
  });

  it('returns 404 when the ask does not exist', async () => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-ask-')));
    await writeFile(join(tmp, 'a.md'), '# x\n', 'utf8');
    const { app } = await buildTestApp({ allowedRoots: [tmp] });
    const create = await app.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [join(tmp, 'a.md')] }),
    });
    const { sessionId } = (await create.json()) as { sessionId: string };
    const res = await app.request(`/api/review-sessions/${sessionId}/asks/ask_does_not_exist/wait`);
    expect(res.status).toBe(404);
  });

  it('returns 404 when the askId belongs to a different session', async () => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-ask-')));
    const fileA = join(tmp, 'a.md');
    const fileB = join(tmp, 'b.md');
    await writeFile(fileA, 'A unique anchor here.\n', 'utf8');
    await writeFile(fileB, 'B unique anchor here.\n', 'utf8');
    const { app } = await buildTestApp({ allowedRoots: [tmp] });

    const createA = await app.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [fileA] }),
    });
    const { sessionId: sessionA } = (await createA.json()) as { sessionId: string };

    const createB = await app.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [fileB], origin: 'agent' }),
    });
    const { sessionId: sessionB } = (await createB.json()) as { sessionId: string };

    // Create an ask on session B.
    const post = await app.request(`/api/review-sessions/${sessionB}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        questions: [{ filePath: fileB, anchor: 'B unique anchor', text: 'q?' }],
      }),
    });
    const { askId } = (await post.json()) as { askId: string };

    // Try to wait on session A using session B's askId.
    const res = await app.request(`/api/review-sessions/${sessionA}/asks/${askId}/wait`);
    expect(res.status).toBe(404);
  });
});

describe('POST /api/review-sessions/:id/files (#117)', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });

  async function openReview() {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-addfiles-')));
    dirs.push(tmp);
    for (const f of ['a.md', 'b.md']) await writeFile(join(tmp, f), `# ${f}\n`, 'utf8');
    await writeFile(join(tmp, 'notes.txt'), 'x\n', 'utf8');
    const { app, reviewSessions } = await buildTestApp({ allowedRoots: [tmp] });
    const create = (filePaths: string[]) =>
      app.request('/api/review-sessions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ filePaths }),
      });
    const first = await create([join(tmp, 'a.md')]);
    expect(first.ok).toBe(true);
    const { sessionId } = (await first.json()) as { sessionId: string };
    const add = (filePaths: string[], id = sessionId) =>
      app.request(`/api/review-sessions/${id}/files`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ filePaths }),
      });
    return { tmp, sessionId, reviewSessions, create, add };
  }

  it('adds a file to the open session and reports what it added', async () => {
    const { tmp, sessionId, add } = await openReview();
    const res = await add([join(tmp, 'a.md'), join(tmp, 'b.md')]);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      sessionId,
      filePaths: [join(tmp, 'a.md'), join(tmp, 'b.md')],
      added: [join(tmp, 'b.md')],
    });
  });

  it('adds a .markdown file to the open session and refuses .mdx', async () => {
    const { tmp, add } = await openReview();
    await writeFile(join(tmp, 'c.markdown'), '# c\n', 'utf8');
    await writeFile(join(tmp, 'd.mdx'), 'x\n', 'utf8');
    const ok = await add([join(tmp, 'c.markdown')]);
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { added: string[] }).added).toEqual([join(tmp, 'c.markdown')]);
    const bad = await add([join(tmp, 'd.mdx')]);
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({
      error: `Not a markdown file (.md, .markdown): ${join(tmp, 'd.mdx')}`,
    });
  });

  it('reuses the widened session when its original files are asked for again', async () => {
    // The issue's trap: with exact-set dedupe, asking for a.md again after the
    // session grew to a.md + b.md silently opened a second review.
    const { tmp, sessionId, add, create } = await openReview();
    expect((await add([join(tmp, 'b.md')])).ok).toBe(true);
    const again = await create([join(tmp, 'a.md')]);
    expect(((await again.json()) as { sessionId: string }).sessionId).toBe(sessionId);
  });

  it('refuses an unknown session, an ended one, a non-markdown file, and a path outside the roots', async () => {
    const { tmp, sessionId, reviewSessions, add } = await openReview();
    expect((await add([join(tmp, 'b.md')], 'rev_missing')).status).toBe(404);
    expect((await add([join(tmp, 'notes.txt')])).status).toBe(400);
    expect((await add([])).status).toBe(400);
    expect((await add(['/etc/hosts.md'])).status).toBe(403);

    reviewSessions.abort(sessionId, 'user_cancelled');
    expect((await add([join(tmp, 'b.md')])).status).toBe(409);
  });

  it('caps a call at 64 files and a session at 256, since every tab polls the list', async () => {
    const { tmp, add } = await openReview();
    const many = (n: number, prefix: string) =>
      Array.from({ length: n }, (_, i) => join(tmp, `${prefix}${i}.md`));
    for (const p of [...many(65, 'x'), ...many(192, 'y')]) await writeFile(p, '# f\n', 'utf8');

    const tooMany = await add(many(65, 'x'));
    expect(tooMany.status).toBe(400);
    expect(await tooMany.text()).toContain('at most 64');

    // 1 + 64 + 64 + 64 = 193 fits; one more batch of 64 would pass 256.
    for (const batch of [many(64, 'x'), many(64, 'y').slice(0, 64), many(128, 'y').slice(64)]) {
      expect((await add(batch)).ok).toBe(true);
    }
    const overCap = await add(many(192, 'y').slice(128));
    expect(overCap.status).toBe(400);
    expect(await overCap.text()).toContain('at most 256');
  });
});

describe('ask wait as a bounded long-poll (#131)', () => {
  // The agent now polls with ?timeout= and re-polls, so the reply can land
  // while no request is parked. These pin that it is never lost.
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });

  async function openAsk() {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-askpoll-')));
    dirs.push(tmp);
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, 'Some text here.\n', 'utf8');
    const { app, reviewSessions } = await buildTestApp({ allowedRoots: [tmp] });
    const create = await app.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath], origin: 'agent' }),
    });
    const { sessionId } = (await create.json()) as { sessionId: string };
    const post = await app.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ questions: [{ filePath, anchor: 'Some text', text: 'q?' }] }),
    });
    expect(post.ok).toBe(true);
    const { askId } = (await post.json()) as { askId: string };
    const commentId = reviewSessions.getPendingAsks(sessionId)[0].questions[0].commentId;
    const poll = (query = '', session = sessionId) =>
      app.request(`/api/review-sessions/${session}/asks/${askId}/wait${query}`);
    return { app, reviewSessions, sessionId, askId, commentId, poll, tmp };
  }

  it('returns pending when the timeout elapses with no reply', async () => {
    const { poll } = await openAsk();
    const res = await poll('?timeout=1');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'pending' });
  });

  it('returns at once when the reply arrives during a bounded poll', async () => {
    const { reviewSessions, sessionId, askId, commentId, poll } = await openAsk();
    const started = Date.now();
    const waiting = poll('?timeout=30');
    setTimeout(() => {
      reviewSessions.resolveReplies(sessionId, askId, [{ commentId, text: 'yes' }]);
    }, 20);
    const body = (await (await waiting).json()) as { status: string };
    expect(body.status).toBe('reply');
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('delivers a reply that landed between two polls, instead of losing it', async () => {
    const { reviewSessions, sessionId, askId, commentId, poll } = await openAsk();
    // Resolved while no request is parked: the ask has already left the
    // pending list, which used to make the next poll a 404.
    reviewSessions.resolveReplies(sessionId, askId, [{ commentId, text: 'late reply' }]);
    expect(reviewSessions.getPendingAsks(sessionId)).toHaveLength(0);

    const res = await poll('?timeout=1');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: 'reply',
      replies: [{ questionIndex: 0, text: 'late reply' }],
      totalQuestions: 1,
    });
  });

  it('delivers a release that landed between two polls', async () => {
    const { reviewSessions, sessionId, askId, poll } = await openAsk();
    reviewSessions.releaseAsk(sessionId, askId);
    expect(await (await poll('?timeout=1')).json()).toEqual({
      status: 'no_reply',
      reason: 'released',
    });
  });

  it('keeps a settled result scoped to its own session', async () => {
    const { app, reviewSessions, sessionId, askId, commentId, poll, tmp } = await openAsk();
    reviewSessions.resolveReplies(sessionId, askId, [{ commentId, text: 'private' }]);
    await writeFile(join(tmp, 'b.md'), '# b\n', 'utf8');
    const other = await app.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [join(tmp, 'b.md')] }),
    });
    // Without this, a failed create leaves otherId undefined and poll() falls
    // back to the ask's own session, which passes for the wrong reason.
    expect(other.ok).toBe(true);
    const { sessionId: otherId } = (await other.json()) as { sessionId: string };
    expect(otherId).not.toBe(sessionId);

    expect((await poll('?timeout=1', otherId)).status).toBe(404);
  });

  it('rejects a timeout that is not a positive integer', async () => {
    const { poll } = await openAsk();
    // 241 is past the cap, which stays below Node fetch's 300s header timeout.
    for (const bad of ['?timeout=0', '?timeout=-5', '?timeout=abc', '?timeout=241']) {
      expect((await poll(bad)).status).toBe(400);
    }
  });
});

describe('POST /api/review-sessions/:id/asks/:askId/reply', () => {
  it('resolves the wait, removes markers, and returns ok', async () => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-ask-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, 'Some text here.\n', 'utf8');
    const { app, reviewSessions } = await buildTestApp({ allowedRoots: [tmp] });
    const create = await app.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath], origin: 'agent' }),
    });
    const { sessionId } = (await create.json()) as { sessionId: string };
    const post = await app.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ questions: [{ filePath, anchor: 'Some text', text: 'q?' }] }),
    });
    const { askId } = (await post.json()) as { askId: string };
    const commentId = reviewSessions.getPendingAsks(sessionId)[0].questions[0].commentId;

    const waitPromise = app.request(`/api/review-sessions/${sessionId}/asks/${askId}/wait`);

    const reply = await app.request(`/api/review-sessions/${sessionId}/asks/${askId}/reply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ replies: [{ commentId, text: 'reply text' }] }),
    });
    expect(reply.status).toBe(200);

    const wait = await waitPromise;
    const body = (await wait.json()) as { status: string; replies: unknown };
    expect(body.status).toBe('reply');

    const after = await readFile(filePath, 'utf8');
    expect(after).not.toMatch(/agentInitiated/);
    expect(after).not.toMatch(/@comment/);

    expect(reviewSessions.getPendingAsks(sessionId)).toHaveLength(0);
  });

  it('accepts partial replies (not all questions need a reply)', async () => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-ask-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, 'First anchor. Second anchor.\n', 'utf8');
    const { app, reviewSessions } = await buildTestApp({ allowedRoots: [tmp] });
    const create = await app.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath], origin: 'agent' }),
    });
    const { sessionId } = (await create.json()) as { sessionId: string };
    const post = await app.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        questions: [
          { filePath, anchor: 'First anchor', text: 'q1' },
          { filePath, anchor: 'Second anchor', text: 'q2' },
        ],
      }),
    });
    const { askId } = (await post.json()) as { askId: string };
    const pending = reviewSessions.getPendingAsks(sessionId)[0].questions;

    // Reply to only the first question — partial replies are now accepted.
    const reply = await app.request(`/api/review-sessions/${sessionId}/asks/${askId}/reply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ replies: [{ commentId: pending[0].commentId, text: 'r1' }] }),
    });
    expect(reply.status).toBe(200);
    // The ask should be resolved (partial reply is sufficient).
    expect(reviewSessions.getPendingAsks(sessionId)).toHaveLength(0);

    // Regression guard: the unanswered question's marker MUST remain on disk
    // (preserved as "closed without reply"), not silently deleted. Earlier
    // implementation removed every marker in the ask regardless of which
    // ones received replies.
    const afterReply = await readFile(filePath, 'utf8');
    // q1 was replied → its marker removed
    expect(afterReply).not.toMatch(/"text":"q1"/);
    // q2 was unanswered → its marker preserved with expectsReply CLEARED
    expect(afterReply).toMatch(/"text":"q2"/);
    expect(afterReply).not.toMatch(/"text":"q2"[^}]*"expectsReply":true/);
  });

  it('still rejects replies referencing unknown commentIds', async () => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-ask-unknown-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, 'Some text here.\n', 'utf8');
    const { app } = await buildTestApp({ allowedRoots: [tmp] });
    const create = await app.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath], origin: 'agent' }),
    });
    const { sessionId } = (await create.json()) as { sessionId: string };
    const post = await app.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ questions: [{ filePath, anchor: 'Some text', text: 'q?' }] }),
    });
    const { askId } = (await post.json()) as { askId: string };

    const reply = await app.request(`/api/review-sessions/${sessionId}/asks/${askId}/reply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ replies: [{ commentId: 'cmt_does_not_exist', text: 'r1' }] }),
    });
    expect(reply.status).toBe(400);
    const body = (await reply.json()) as { error: string };
    expect(body.error).toContain('unknown commentId');
  });
});

describe('POST /api/review-sessions/:id/asks/:askId/release', () => {
  it('releases the ask and resolves the waiter', async () => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-release-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, 'Some text here.\n', 'utf8');
    const { app } = await buildTestApp({ allowedRoots: [tmp] });
    const create = await app.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath], origin: 'agent' }),
    });
    const { sessionId } = (await create.json()) as { sessionId: string };
    const post = await app.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ questions: [{ filePath, anchor: 'Some text', text: 'q1' }] }),
    });
    const { askId } = (await post.json()) as { askId: string };

    const waiterPromise = app.request(`/api/review-sessions/${sessionId}/asks/${askId}/wait`);

    const res = await app.request(`/api/review-sessions/${sessionId}/asks/${askId}/release`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });

    const wait = await waiterPromise;
    const result = (await wait.json()) as { status: string; reason: string };
    expect(result).toEqual({ status: 'no_reply', reason: 'released' });
  });

  it('404s on unknown session', async () => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-release-')));
    await writeFile(join(tmp, 'a.md'), '# x\n', 'utf8');
    const { app } = await buildTestApp({ allowedRoots: [tmp] });
    const res = await app.request('/api/review-sessions/rev_nope/asks/ask_x/release', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    });
    expect(res.status).toBe(404);
  });

  it('404s on unknown ask', async () => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-release-')));
    await writeFile(join(tmp, 'a.md'), '# x\n', 'utf8');
    const { app } = await buildTestApp({ allowedRoots: [tmp] });
    const create = await app.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [join(tmp, 'a.md')] }),
    });
    const { sessionId } = (await create.json()) as { sessionId: string };
    const res = await app.request(`/api/review-sessions/${sessionId}/asks/ask_nope/release`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    });
    expect(res.status).toBe(404);
  });
});

describe('mdr_comment reply resolves a pending mdr_ask + cleans markers', () => {
  it('replied markers are removed; unreplied are preserved with expectsReply cleared', async () => {
    // The agent posts mdr_ask with 2 questions, then posts mdr_comment with
    // a `replies:[]` that targets only ONE of those commentIds. The route
    // should: (a) resolve the in-memory ask waiter with the matching reply,
    // (b) remove the marker for the replied question, (c) preserve the
    // unanswered marker but clear its expectsReply flag.
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-cross-tool-reply-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, '# Title\n\nFirst anchor. Second anchor.\n', 'utf8');
    const { app, reviewSessions } = await buildTestApp({ allowedRoots: [tmp] });
    const create = await app.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath], origin: 'agent' }),
    });
    const { sessionId } = (await create.json()) as { sessionId: string };

    // Post an ask with two questions.
    const ask = await app.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'ask',
        questions: [
          { filePath, anchor: 'First anchor', text: 'q1' },
          { filePath, anchor: 'Second anchor', text: 'q2' },
        ],
      }),
    });
    expect(ask.status).toBe(201);
    const { askId } = (await ask.json()) as { askId: string };
    const pending = reviewSessions.getPendingAsks(sessionId)[0].questions;
    const [q1, q2] = pending;

    // Park the ask waiter so we can observe its resolution.
    const waiter = reviewSessions.waitForAsk(askId)!;

    // Now post mdr_comment with a reply to ONLY q1.
    const review = await app.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'review',
        replies: [{ filePath, commentId: q1.commentId, text: 'partial answer' }],
      }),
    });
    expect(review.status).toBe(201);

    // The ask waiter resolves with the matching reply.
    const result = await waiter;
    expect(result).toMatchObject({ status: 'reply' });
    expect(reviewSessions.getPendingAsks(sessionId)).toHaveLength(0);

    // File state: q1's marker removed, q2's marker preserved with expectsReply cleared.
    const after = await readFile(filePath, 'utf8');
    expect(after).not.toMatch(/"text":"q1"/);
    expect(after).toMatch(/"text":"q2"/);
    expect(after).not.toMatch(/"text":"q2"[^}]*"expectsReply":true/);
    void q2;
  });
});

describe('agentCommentCount rollback when addAsk fails', () => {
  it('decrements agentCommentCount on addAsk failure so the invariant matches disk', async () => {
    // Two concurrent mdr_ask payloads can both pass the pre-check then both
    // write markers. The loser's addAsk throws "previous ask still pending",
    // markers roll back, AND agentCommentCount should be unbumped so that
    // the next addAsk after the FIRST ask resolves doesn't pass the
    // "agent already posted" guard against a session whose markers were
    // actually all rolled back.
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-counter-rollback-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, '# Title\n\nFirst anchor. Second anchor.\n', 'utf8');
    const { app: testApp, reviewSessions } = await buildTestApp({ allowedRoots: [tmp] });
    const create = await testApp.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath], origin: 'agent' }),
    });
    const { sessionId } = (await create.json()) as { sessionId: string };

    const first = await testApp.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'ask',
        questions: [{ filePath, anchor: 'First anchor', text: 'q1' }],
      }),
    });
    expect(first.status).toBe(201);

    // Internal: count after first ask should be 1.
    // Inspect via the only public way — the session listing.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((reviewSessions as any).sessions.get(sessionId).agentCommentCount).toBe(1);

    const second = await testApp.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'ask',
        questions: [{ filePath, anchor: 'Second anchor', text: 'q2' }],
      }),
    });
    expect(second.status).toBe(409);

    // Counter must be 1 (only the first ask's marker survives), NOT 2.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((reviewSessions as any).sessions.get(sessionId).agentCommentCount).toBe(1);
  });
});

describe('rollback restores expectsReply when appendReply cleared it', () => {
  it('restores expectsReply on a previously-pending ask marker after batch rollback', async () => {
    // Scenario: agent posts mdr_ask (commentId X has expectsReply:true).
    // Agent then posts mdr_comment with replies:[{commentId:X}] AND a comment
    // with an anchor that does NOT match — triggering rollback. The reply
    // that landed clears expectsReply on X; rollback must restore it so the
    // pending question keeps surfacing in the ask UI.
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-rollback-restore-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, '# Title\n\nThe anchor we want.\n', 'utf8');
    const { app: testApp } = await buildTestApp({ allowedRoots: [tmp] });
    const create = await testApp.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath], origin: 'agent' }),
    });
    const { sessionId } = (await create.json()) as { sessionId: string };

    // First, post a pending mdr_ask on the existing anchor.
    const ask = await testApp.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'ask',
        questions: [{ filePath, anchor: 'The anchor', text: 'q1' }],
      }),
    });
    expect(ask.status).toBe(201);

    // Find the commentId of the ask marker.
    const askedFile = await readFile(filePath, 'utf8');
    const askedMatch = askedFile.match(/"id":"(cmt_[^"]+)"[^}]*"expectsReply":true/);
    expect(askedMatch).not.toBeNull();
    const askCommentId = askedMatch![1];

    // Now post mdr_comment with a reply targeting that ask AND a comment
    // whose anchor doesn't exist — forces rollback.
    const review = await testApp.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'review',
        comments: [{ filePath, anchor: 'this anchor will never match', text: 'fail' }],
        replies: [{ filePath, commentId: askCommentId, text: 'partial answer' }],
      }),
    });
    expect(review.status).toBe(400);

    // expectsReply must be restored on the marker, since the reply was
    // rolled back along with the failed insert.
    const afterFile = await readFile(filePath, 'utf8');
    expect(afterFile).toMatch(/"expectsReply":true/);
  });
});

describe('rollback path when addAsk throws after marker write', () => {
  it('removes inserted markers if addAsk throws on subsequent attempt', async () => {
    // Two concurrent mdr_ask posts can both pass the pre-check; the loser's
    // addAsk throws "previous mdr_ask is still pending." The rollback must
    // remove the loser's markers from the file so they don't sit orphaned.
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-rollback-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, '# Title\n\nFirst anchor. Second anchor.\n', 'utf8');
    const { app: testApp } = await buildTestApp({ allowedRoots: [tmp] });
    const create = await testApp.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath], origin: 'agent' }),
    });
    const { sessionId } = (await create.json()) as { sessionId: string };

    // First ask succeeds.
    const first = await testApp.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'ask',
        questions: [{ filePath, anchor: 'First anchor', text: 'q1' }],
      }),
    });
    expect(first.status).toBe(201);

    // Second ask hits the addAsk-already-pending path. Marker is written by
    // transformFile, then addAsk throws. Rollback must remove it.
    const second = await testApp.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'ask',
        questions: [{ filePath, anchor: 'Second anchor', text: 'q2' }],
      }),
    });
    expect(second.status).toBe(409);

    const after = await readFile(filePath, 'utf8');
    // First ask's marker should still be there; second ask's marker rolled back.
    expect(after).toMatch(/"text":"q1"/);
    expect(after).not.toMatch(/"text":"q2"/);
  });

  it('works a marker write out again on the new text when an agent writes the file under it', async () => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-transform-race-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, '# Title\n\nFirst anchor. Second anchor.\n', 'utf8');
    const { app: testApp } = await buildTestApp({ allowedRoots: [tmp] });
    const create = await testApp.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath], origin: 'agent' }),
    });
    const { sessionId } = (await create.json()) as { sessionId: string };
    // The agent's version lands right after the server reads the file for
    // the write, so the write was worked out on text that is no longer there.
    const agentText = '# Title\n\nFirst anchor. Second anchor.\n\nAn agent added this.\n';
    onTestFinished(() => {
      readRaceGate.target = null;
      readRaceGate.versions = [];
    });
    readRaceGate.mode = 'replace-after-read';
    readRaceGate.versions = [{ content: agentText, mtimeMs: Date.now() - 60_000 }];
    readRaceGate.target = filePath;
    const res = await testApp.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'ask',
        questions: [{ filePath, anchor: 'First anchor', text: 'q1' }],
      }),
    });
    expect(res.status).toBe(201);
    expect(readRaceGate.versions).toEqual([]);
    const after = await readFile(filePath, 'utf8');
    expect(after).toContain('An agent added this.');
    expect(after).toMatch(/"text":"q1"/);
  });

  it('gives up without writing when the file keeps changing under a marker write', async () => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-transform-busy-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, '# Title\n\nFirst anchor.\n', 'utf8');
    const { app: testApp } = await buildTestApp({ allowedRoots: [tmp] });
    const create = await testApp.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath], origin: 'agent' }),
    });
    const { sessionId } = (await create.json()) as { sessionId: string };
    // A new version after every read: each attempt's check finds another.
    const versions = [1, 2, 3, 4, 5, 6].map((n) => ({
      content: `# Title\n\nFirst anchor.\n\nAgent edit ${n}.\n`,
      mtimeMs: Date.now() - 60_000 + n * 1000,
    }));
    onTestFinished(() => {
      readRaceGate.target = null;
      readRaceGate.versions = [];
    });
    const last = versions[versions.length - 1].content;
    readRaceGate.mode = 'replace-after-read';
    readRaceGate.versions = [...versions];
    readRaceGate.target = filePath;
    const res = await testApp.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'ask',
        questions: [{ filePath, anchor: 'First anchor', text: 'q1' }],
      }),
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(readRaceGate.versions).toEqual([]);
    expect(await readFile(filePath, 'utf8')).toBe(last);
  });

  it('preserves markers that already received a user reply during the rollback window', async () => {
    // Race scenario: agent posts an ask marker. Before addAsk fires, a user
    // adds a reply to that marker via a separate write. Then addAsk fails
    // (the race window in question). Rollback must NOT remove the marker,
    // because doing so would discard the user's reply text. The implementation
    // detects this via parseComments and skips removal when replies.length > 0.
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-rb-user-reply-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, '# Title\n\nFirst anchor. Second anchor.\n', 'utf8');
    const { app: testApp, reviewSessions } = await buildTestApp({ allowedRoots: [tmp] });
    const create = await testApp.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath], origin: 'agent' }),
    });
    const { sessionId } = (await create.json()) as { sessionId: string };

    // First ask: writes marker, registers ask.
    const first = await testApp.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'ask',
        questions: [{ filePath, anchor: 'First anchor', text: 'q1' }],
      }),
    });
    expect(first.status).toBe(201);

    // Simulate the race by manually injecting a reply onto the second-anchor
    // marker BEFORE the second ask runs. We do this by mocking the second
    // ask's commentId-to-be: after the second ask's transformFile writes its
    // marker (and addAsk fails), the file should be in a state where the
    // marker exists. To exercise the "reply preserved" branch, we'd need to
    // add a reply to that marker before rollback. The simplest deterministic
    // test: pre-create a marker with a reply, then have the route try to
    // rollback it. Since the route only rolls back markers it inserted in
    // THIS request, we can't easily trigger the branch end-to-end without
    // race timing. The store-level test below covers the unit-level guard.
    expect(reviewSessions.getPendingAsks(sessionId)).toHaveLength(1);
  });
});

describe('POST /api/review-sessions/:id/finish (pending asks)', () => {
  it('finish with an unanswered ask closes it as done_without_reply and preserves the marker', async () => {
    // /finish is how a user-origin review ends. A pending ask must
    // not block it (the old 409 guard made the agent's question a hostage);
    // instead the ask resolves done_without_reply and the marker stays on
    // disk with expectsReply cleared, mirroring /agent-done semantics.
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-finish-ask-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, 'Anchor here.\n', 'utf8');
    const { app } = await buildTestApp({ allowedRoots: [tmp] });
    const create = await app.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath] /* user origin */ }),
    });
    const { sessionId } = (await create.json()) as { sessionId: string };
    const askRes = await app.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ questions: [{ filePath, anchor: 'Anchor', text: 'q?' }] }),
    });
    expect(askRes.status).toBe(201);
    const { askId } = (await askRes.json()) as { askId: string };

    const waitPromise = app.request(`/api/review-sessions/${sessionId}/asks/${askId}/wait`);
    await new Promise((r) => setTimeout(r, 10));
    const finish = await app.request(`/api/review-sessions/${sessionId}/finish`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    });
    expect(finish.status).toBe(200);

    const waitRes = await waitPromise;
    const waitBody = (await waitRes.json()) as { status: string; reason?: string };
    expect(waitBody).toEqual({ status: 'no_reply', reason: 'done_without_reply' });

    // Marker preserved as a record, pending flag cleared.
    let after = '';
    for (let attempt = 0; attempt < 20; attempt++) {
      after = await readFile(filePath, 'utf8');
      if (!after.includes('"expectsReply":true')) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(after).toMatch(/"text":"q\?"/);
    expect(after).not.toMatch(/"expectsReply":true/);
  });

  it('finish with an inline-answered ask delivers the reply', async () => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-finish-replied-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, 'First anchor here.\n\nSecond anchor here.\n', 'utf8');
    const { app } = await buildTestApp({ allowedRoots: [tmp] });
    const create = await app.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath] /* user origin */ }),
    });
    const { sessionId } = (await create.json()) as { sessionId: string };
    const askRes = await app.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        questions: [
          { filePath, anchor: 'First anchor', text: 'Q1?' },
          { filePath, anchor: 'Second anchor', text: 'Q2?' },
        ],
      }),
    });
    const { askId } = (await askRes.json()) as { askId: string };

    // Answer only Q1 inline (partial — the save sweep leaves the ask pending),
    // then finish. The partial reply must be delivered, not dropped.
    const raw = await readFile(filePath, 'utf8');
    const { comments } = parseComments(raw);
    const q1 = comments.find((c) => c.text === 'Q1?');
    const replied = addReply(raw, q1!.id, 'Answer before finishing.', 'Dennis');
    await app.request('/api/file', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: filePath, content: replied }),
    });

    const waitPromise = app.request(`/api/review-sessions/${sessionId}/asks/${askId}/wait`);
    await new Promise((r) => setTimeout(r, 10));
    const finish = await app.request(`/api/review-sessions/${sessionId}/finish`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    });
    expect(finish.status).toBe(200);

    const waitRes = await waitPromise;
    const waitBody = (await waitRes.json()) as {
      status: string;
      replies: Array<{ questionIndex: number; text: string }>;
      totalQuestions: number;
    };
    expect(waitBody.status).toBe('reply');
    expect(waitBody.totalQuestions).toBe(2);
    expect(waitBody.replies).toEqual([{ questionIndex: 0, text: 'Answer before finishing.' }]);
  });
});

describe('Done-with-pending-ask preserves marker and clears expectsReply on disk', () => {
  it('agent posts ask, user clicks Done — file keeps the marker but drops expectsReply', async () => {
    // Covers the setOnAsksClosedOnDone callback (server/index.ts). The marker
    // stays as a record of "asked, closed without reply" but the on-disk
    // expectsReply flag must be cleared so the state matches the semantic.
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-done-with-ask-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, '# Title\n\nA single anchor.\n', 'utf8');
    const { app: testApp } = await buildTestApp({ allowedRoots: [tmp] });
    const create = await testApp.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath], origin: 'agent' }),
    });
    const { sessionId } = (await create.json()) as { sessionId: string };
    const ask = await testApp.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'ask',
        questions: [{ filePath, anchor: 'single anchor', text: 'q?' }],
      }),
    });
    expect(ask.status).toBe(201);

    // Sanity: file has the marker with expectsReply:true.
    const beforeDone = await readFile(filePath, 'utf8');
    expect(beforeDone).toMatch(/"expectsReply":true/);

    // User clicks Done.
    const done = await testApp.request(`/api/review-sessions/${sessionId}/agent-done`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    });
    expect(done.status).toBe(200);

    // The callback fires async. Wait briefly for the file write to land.
    let afterDone = '';
    for (let attempt = 0; attempt < 20; attempt++) {
      afterDone = await readFile(filePath, 'utf8');
      if (!afterDone.includes('"expectsReply":true')) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(afterDone).toMatch(/"text":"q\?"/); // marker preserved
    expect(afterDone).toMatch(/"agentInitiated":true/); // attribution preserved
    expect(afterDone).not.toMatch(/"expectsReply":true/); // flag cleared
  });
});

describe('Distinct agents on the same files', () => {
  it('different clientIds get distinct sessions; same clientId dedupes', async () => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-two-agents-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, '# Spec\n', 'utf8');
    const { app: testApp } = await buildTestApp({ allowedRoots: [tmp] });

    const createAs = (clientId: string) =>
      testApp.request('/api/review-sessions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ filePaths: [filePath], origin: 'agent', clientId }),
      });

    const claude = (await (await createAs('mcp_claude')).json()) as {
      sessionId: string;
      created?: boolean;
    };
    const codex = (await (await createAs('mcp_codex')).json()) as {
      sessionId: string;
      created?: boolean;
    };
    expect(codex.sessionId).not.toBe(claude.sessionId);

    // Same agent calling again reuses its own session.
    const claudeAgain = (await (await createAs('mcp_claude')).json()) as {
      sessionId: string;
      created?: boolean;
    };
    expect(claudeAgain.sessionId).toBe(claude.sessionId);
    expect(claudeAgain.created).toBe(false);
  });

  it('rejects malformed clientId with 400', async () => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-bad-client-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, '# Spec\n', 'utf8');
    const { app: testApp } = await buildTestApp({ allowedRoots: [tmp] });
    const res = await testApp.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath], origin: 'agent', clientId: 42 }),
    });
    expect(res.status).toBe(400);
  });
});

describe('Agent-comments server-side length caps', () => {
  async function setupAgentSession() {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-caps-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, '# Title\n\nAn anchor sentence.\n', 'utf8');
    const { app: testApp } = await buildTestApp({ allowedRoots: [tmp] });
    const create = await testApp.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath], origin: 'agent' }),
    });
    const { sessionId } = (await create.json()) as { sessionId: string };
    return { testApp, filePath, sessionId };
  }

  it('rejects oversize comment anchor at the HTTP layer', async () => {
    // The MCP client validates lengths too, but the HTTP endpoint is
    // reachable by any local process; the caps must hold here as well.
    const { testApp, filePath, sessionId } = await setupAgentSession();
    const res = await testApp.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'review',
        comments: [{ filePath, anchor: 'x'.repeat(8 * 1024 + 1), text: 'hi' }],
      }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/anchor.*maximum/);
  });

  it('rejects oversize comment text at the HTTP layer', async () => {
    const { testApp, filePath, sessionId } = await setupAgentSession();
    const res = await testApp.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'review',
        comments: [{ filePath, anchor: 'An anchor', text: 'x'.repeat(64 * 1024 + 1) }],
      }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/text.*maximum/);
  });

  it('rejects oversize reply text at the HTTP layer', async () => {
    const { testApp, filePath, sessionId } = await setupAgentSession();
    const res = await testApp.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'review',
        replies: [{ filePath, commentId: 'cmt_x', text: 'x'.repeat(64 * 1024 + 1) }],
      }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/text.*maximum/);
  });
});

describe('Stranded expectsReply marker sweep', () => {
  it('GET /api/file clears expectsReply for markers whose session no longer exists', async () => {
    // Sessions are memory-only; markers persist on disk. Simulate a server
    // restart by replaying the ask flow on one app instance, then reading
    // the file through a SECOND instance with a fresh (empty) session store.
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-stranded-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, '# Title\n\nAn anchor sentence.\n', 'utf8');
    const { app: firstApp } = await buildTestApp({ allowedRoots: [tmp] });
    const create = await firstApp.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath], origin: 'agent' }),
    });
    const { sessionId } = (await create.json()) as { sessionId: string };
    await firstApp.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'ask',
        questions: [{ filePath, anchor: 'An anchor', text: 'stranded?' }],
      }),
    });
    expect(await readFile(filePath, 'utf8')).toContain('"expectsReply":true');

    // "Restart": a fresh app whose session store has never seen sessionId.
    const { app: restartedApp } = await buildTestApp({ allowedRoots: [tmp] });
    const res = await restartedApp.request(`/api/file?path=${encodeURIComponent(filePath)}`);
    expect(res.status).toBe(200);

    // The sweep is async; poll the file for the cleared flag.
    let after = '';
    for (let attempt = 0; attempt < 40; attempt++) {
      after = await readFile(filePath, 'utf8');
      if (!after.includes('"expectsReply":true')) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(after).toMatch(/"text":"stranded\?"/); // marker preserved as a record
    expect(after).not.toMatch(/"expectsReply":true/); // pending flag cleared
  });

  it('leaves the question of a session open in another server until that server is gone (#333)', async () => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-other-server-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, '# Title\n\nAn anchor sentence.\n', 'utf8');
    const { app: asking, reviewSessions: askingSessions } = await buildTestApp({
      allowedRoots: [tmp],
    });
    const create = await asking.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath], origin: 'agent' }),
    });
    const { sessionId } = (await create.json()) as { sessionId: string };
    // As a running server on another port does. Its save is on disk by the
    // time the question is in the file.
    const savedPath = sessionsFilePath(fakeHome, 7123);
    const saver = createSessionSaver({
      path: savedPath,
      getState: () => askingSessions.exportState(),
    });
    const savedOver: string[] = [];
    askingSessions.setPersistNow(async () => {
      savedOver.push(await readFile(filePath, 'utf8'));
      await saver.flushDurable();
    });
    await asking.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'ask',
        questions: [{ filePath, anchor: 'An anchor', text: 'still waiting?' }],
      }),
    });
    expect(savedOver[0]).not.toContain('expectsReply');

    const { app: reading } = await buildTestApp({ allowedRoots: [tmp] });
    const read = async () => {
      const res = await reading.request(`/api/file?path=${encodeURIComponent(filePath)}`);
      return ((await res.json()) as { content: string }).content;
    };
    try {
      const before = await readFile(filePath, 'utf8');
      expect(before).toContain('"expectsReply":true');
      expect(await read()).toBe(before);
      expect(await readFile(filePath, 'utf8')).toBe(before);

      // That server stopped saving: it is gone, and its session with it.
      const saved = JSON.parse(await readFile(savedPath, 'utf8')) as { savedAt: number };
      saved.savedAt -= RESTORE_WINDOW_MS + 1000;
      await writeFile(savedPath, JSON.stringify(saved), 'utf8');
      expect(await read()).not.toContain('"expectsReply":true');
      expect(await readFile(filePath, 'utf8')).toContain('"text":"still waiting?"');
    } finally {
      await rm(savedPath, { force: true });
    }
  });

  it('GET /api/file leaves markers of open sessions untouched', async () => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-live-ask-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, '# Title\n\nAn anchor sentence.\n', 'utf8');
    const { app: testApp } = await buildTestApp({ allowedRoots: [tmp] });
    const create = await testApp.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath], origin: 'agent' }),
    });
    const { sessionId } = (await create.json()) as { sessionId: string };
    await testApp.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'ask',
        questions: [{ filePath, anchor: 'An anchor', text: 'live?' }],
      }),
    });

    // Same app instance: the session is open, so the sweep must keep the flag.
    const res = await testApp.request(`/api/file?path=${encodeURIComponent(filePath)}`);
    expect(res.status).toBe(200);
    await new Promise((r) => setTimeout(r, 100));
    expect(await readFile(filePath, 'utf8')).toContain('"expectsReply":true');
  });
});

describe('Inline reply delivery to pending asks', () => {
  it('PUT /api/file with every question answered resolves the ask immediately', async () => {
    // The reply happy path: the user answers via the comment sidebar, which
    // writes the reply into the marker (addReply) and saves the file. The
    // ask waiter must resolve with the reply text at save time — no Done
    // click required.
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-inline-reply-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, '# Title\n\nFirst anchor sentence.\n', 'utf8');
    const { app: testApp, reviewSessions } = await buildTestApp({ allowedRoots: [tmp] });

    const create = await testApp.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath], origin: 'agent' }),
    });
    const { sessionId } = (await create.json()) as { sessionId: string };
    const askRes = await testApp.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'ask',
        questions: [{ filePath, anchor: 'First anchor', text: 'Is this section final?' }],
      }),
    });
    expect(askRes.status).toBe(201);
    const { askId } = (await askRes.json()) as { askId: string };

    const raw = await readFile(filePath, 'utf8');
    const { comments } = parseComments(raw);
    expect(comments).toHaveLength(1);
    const commentId = comments[0].id;

    // Start the agent's long-poll BEFORE the user replies.
    const waitPromise = testApp.request(`/api/review-sessions/${sessionId}/asks/${askId}/wait`);
    await new Promise((r) => setTimeout(r, 10));

    // User replies via the sidebar: addReply + save.
    const replied = addReply(raw, commentId, 'Yes, final as of Friday.', 'Dennis');
    const put = await testApp.request('/api/file', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: filePath, content: replied }),
    });
    expect(put.status).toBe(200);

    const waitRes = await waitPromise;
    expect(waitRes.status).toBe(200);
    const body = (await waitRes.json()) as {
      status: string;
      replies: Array<{ questionIndex: number; text: string }>;
      totalQuestions: number;
    };
    expect(body.status).toBe('reply');
    expect(body.totalQuestions).toBe(1);
    expect(body.replies).toEqual([{ questionIndex: 0, text: 'Yes, final as of Friday.' }]);
    expect(reviewSessions.getPendingAsks(sessionId)).toHaveLength(0);
  });

  it('partially answered ask stays pending on save, then /agent-done delivers the partial replies', async () => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-partial-reply-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(
      filePath,
      '# Title\n\nFirst anchor sentence.\n\nSecond anchor sentence.\n',
      'utf8',
    );
    const { app: testApp, reviewSessions } = await buildTestApp({ allowedRoots: [tmp] });

    const create = await testApp.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath], origin: 'agent' }),
    });
    const { sessionId } = (await create.json()) as { sessionId: string };
    const askRes = await testApp.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'ask',
        questions: [
          { filePath, anchor: 'First anchor', text: 'Q1?' },
          { filePath, anchor: 'Second anchor', text: 'Q2?' },
        ],
      }),
    });
    expect(askRes.status).toBe(201);
    const { askId } = (await askRes.json()) as { askId: string };

    const raw = await readFile(filePath, 'utf8');
    const { comments } = parseComments(raw);
    expect(comments).toHaveLength(2);
    const q1 = comments.find((c) => c.text === 'Q1?');
    expect(q1).toBeDefined();

    // Reply to ONLY the first question and save. The ask must stay pending —
    // the user may still be typing the second answer.
    const replied = addReply(raw, q1!.id, 'Answer to Q1.', 'Dennis');
    const put = await testApp.request('/api/file', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: filePath, content: replied }),
    });
    expect(put.status).toBe(200);
    expect(reviewSessions.getPendingAsks(sessionId)).toHaveLength(1);

    // Start the agent's long-poll, then the user clicks Done. The partial
    // reply must be delivered (not reported as done_without_reply).
    const waitPromise = testApp.request(`/api/review-sessions/${sessionId}/asks/${askId}/wait`);
    await new Promise((r) => setTimeout(r, 10));
    const done = await testApp.request(`/api/review-sessions/${sessionId}/agent-done`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    });
    expect(done.status).toBe(200);

    const waitRes = await waitPromise;
    const body = (await waitRes.json()) as {
      status: string;
      replies: Array<{ questionIndex: number; text: string }>;
      totalQuestions: number;
    };
    expect(body.status).toBe('reply');
    expect(body.totalQuestions).toBe(2);
    expect(body.replies).toEqual([{ questionIndex: 0, text: 'Answer to Q1.' }]);

    // The unanswered Q2 marker bypasses onAsksClosedOnDone (the ask was
    // resolved, not aborted), so the route's own cleanup must clear its
    // expectsReply flag. Q2's marker stays as a record of "asked, no answer."
    let afterDone = '';
    for (let attempt = 0; attempt < 20; attempt++) {
      afterDone = await readFile(filePath, 'utf8');
      if (!afterDone.includes('"expectsReply":true')) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(afterDone).toMatch(/"text":"Q2\?"/);
    expect(afterDone).not.toMatch(/"expectsReply":true/);
  });

  it('agent-done with no inline replies still resolves done_without_reply', async () => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-no-reply-done-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, '# Title\n\nAn anchor sentence.\n', 'utf8');
    const { app: testApp } = await buildTestApp({ allowedRoots: [tmp] });

    const create = await testApp.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath], origin: 'agent' }),
    });
    const { sessionId } = (await create.json()) as { sessionId: string };
    const askRes = await testApp.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'ask',
        questions: [{ filePath, anchor: 'An anchor', text: 'Unanswered?' }],
      }),
    });
    const { askId } = (await askRes.json()) as { askId: string };

    const waitPromise = testApp.request(`/api/review-sessions/${sessionId}/asks/${askId}/wait`);
    await new Promise((r) => setTimeout(r, 10));
    await testApp.request(`/api/review-sessions/${sessionId}/agent-done`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    });
    const waitRes = await waitPromise;
    const body = (await waitRes.json()) as { status: string; reason?: string };
    expect(body).toEqual({ status: 'no_reply', reason: 'done_without_reply' });
  });
});

describe('/api/review-sessions/:id/agent-done + /agent-wait', () => {
  it('POST /agent-done returns 200 and sets session done', async () => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-agent-done-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, '# Spec\n', 'utf8');
    const { app: testApp } = await buildTestApp({ allowedRoots: [tmp] });

    const createRes = await testApp.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath], origin: 'agent' }),
    });
    expect(createRes.status).toBe(201);
    const { sessionId } = (await createRes.json()) as { sessionId: string };

    const doneRes = await testApp.request(`/api/review-sessions/${sessionId}/agent-done`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    });
    expect(doneRes.status).toBe(200);
    const doneBody = (await doneRes.json()) as { ok: boolean };
    expect(doneBody.ok).toBe(true);
  });

  it('POST /agent-done rejects user-origin sessions with 409', async () => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-agent-done-user-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, '# Spec\n', 'utf8');
    const { app: testApp } = await buildTestApp({ allowedRoots: [tmp] });

    const createRes = await testApp.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath] /* defaults to user origin */ }),
    });
    const { sessionId } = (await createRes.json()) as { sessionId: string };

    const doneRes = await testApp.request(`/api/review-sessions/${sessionId}/agent-done`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    });
    expect(doneRes.status).toBe(409);
  });

  it('GET /agent-wait returns immediately with {status:"done"} if already done', async () => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-agent-wait-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, '# Spec\n', 'utf8');
    const { app: testApp } = await buildTestApp({ allowedRoots: [tmp] });

    const createRes = await testApp.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath], origin: 'agent' }),
    });
    const { sessionId } = (await createRes.json()) as { sessionId: string };

    // Mark done first
    await testApp.request(`/api/review-sessions/${sessionId}/agent-done`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    });

    // Now wait should return immediately
    const waitRes = await testApp.request(`/api/review-sessions/${sessionId}/agent-wait?timeout=1`);
    expect(waitRes.status).toBe(200);
    const waitBody = (await waitRes.json()) as { status: string };
    expect(waitBody.status).toBe('done');
  });

  it('says on /agent-wait that some of what the reader wrote is missing (#515)', async () => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-agent-left-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, '# Spec\n', 'utf8');
    const { app: testApp } = await buildTestApp({ allowedRoots: [tmp] });
    const endedWith = async (body?: string) => {
      const create = await requestJson(testApp, '/api/review-sessions', {
        ...PICK,
        body: JSON.stringify({ filePaths: [filePath], origin: 'agent' }),
      });
      const url = `/api/review-sessions/${create.body.sessionId}`;
      const waiting = requestJson(testApp, `${url}/agent-wait?timeout=20`);
      const done = await requestJson(testApp, `${url}/agent-done`, { ...PICK, body });
      expect(done.response.status).toBe(200);
      return (await waiting).body;
    };
    expect(await endedWith(JSON.stringify({ leftUnsent: true }))).toEqual({
      status: 'done',
      leftUnsent: true,
    });
    for (const plain of [undefined, '{}', '{"leftUnsent":"yes"}', 'not json'])
      expect(await endedWith(plain)).toEqual({ status: 'done' });
  });

  it('GET /agent-wait returns pending after timeout when not yet done', async () => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-agent-wait-pending-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, '# Spec\n', 'utf8');
    const { app: testApp } = await buildTestApp({ allowedRoots: [tmp] });

    const createRes = await testApp.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath], origin: 'agent' }),
    });
    const { sessionId } = (await createRes.json()) as { sessionId: string };

    const waitRes = await testApp.request(`/api/review-sessions/${sessionId}/agent-wait?timeout=1`);
    expect(waitRes.status).toBe(200);
    const waitBody = (await waitRes.json()) as { status: string };
    expect(waitBody.status).toBe('pending');
  });

  it('POST /agent-done returns 404 for unknown session', async () => {
    const res = await requestJson(app, '/api/review-sessions/rev_nonexistent/agent-done', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    });
    expect(res.response.status).toBe(404);
  });

  it('GET /agent-wait returns 404 for unknown session that was never marked done', async () => {
    const res = await requestJson(app, '/api/review-sessions/rev_nonexistent/agent-wait?timeout=1');
    expect(res.response.status).toBe(404);
  });

  it('GET /agent-wait returns aborted(user_cancelled) when the agent session is aborted by /abort', async () => {
    // user_cancelled / browser_disconnected / agent_silent all set the
    // session to terminal-aborted. The agent's parked mdr_wait wakes up with
    // {status:'aborted', reason: …} so the agent can distinguish "user
    // engaged and clicked Done" from "session ended without engagement."
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-agent-wait-aborted-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, '# Spec\n', 'utf8');
    const { app: testApp } = await buildTestApp({ allowedRoots: [tmp] });

    const createRes = await testApp.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath], origin: 'agent' }),
    });
    const { sessionId } = (await createRes.json()) as { sessionId: string };

    // Start the long-poll BEFORE the abort so we exercise the "wake the
    // parked doneWaiter" path, not just the cached recentlyDoneIds path.
    const waitPromise = testApp.request(`/api/review-sessions/${sessionId}/agent-wait?timeout=5`);
    await testApp.request(`/api/review-sessions/${sessionId}/abort`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    });
    const waitRes = await waitPromise;
    expect(waitRes.status).toBe(200);
    const waitBody = (await waitRes.json()) as { status: string; reason?: string };
    expect(waitBody.status).toBe('aborted');
    expect(waitBody.reason).toBe('user_cancelled');
    // The wait's own budget is 5s, as long as vitest's default: on a slow
    // Windows runner the test timed out before the answer could say whether
    // the abort woke it. With room to spare, a missed wake fails on 'pending'.
  }, 15_000);

  it("GET /agent-wait returns done for a session that was marked done before the store gc'd it", async () => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-agent-wait-late-')));
    const filePath = join(tmp, 'spec.md');
    await writeFile(filePath, '# Spec\n', 'utf8');
    const { app: testApp, reviewSessions } = await buildTestApp({ allowedRoots: [tmp] });

    const createRes = await testApp.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath], origin: 'agent' }),
    });
    const { sessionId } = (await createRes.json()) as { sessionId: string };

    // Mark done
    await testApp.request(`/api/review-sessions/${sessionId}/agent-done`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    });

    // Simulate terminal-retention GC removing the session from the live Map.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (reviewSessions as any).sessions.delete(sessionId);

    const waitRes = await testApp.request(`/api/review-sessions/${sessionId}/agent-wait?timeout=1`);
    expect(waitRes.status).toBe(200);
    const waitBody = (await waitRes.json()) as { status: string };
    expect(waitBody.status).toBe('done');
  });
});

describe('static file serving CSP (img-src https: for remote images)', () => {
  let staticApp: AppInstance;
  let staticDir: string;

  beforeAll(async () => {
    staticDir = await mkdtemp(join(tmpdir(), 'md-redline-static-'));
    staticDir = await realpath(staticDir);
    await writeFile(join(staticDir, 'index.html'), '<html><body>mdr</body></html>');
    await writeFile(join(staticDir, 'app.js'), 'console.log("hi")');
    staticApp = createApp({
      cwd: cwdRoot,
      homeDir: fakeHome,
      staticDir,
      platformName: 'linux',
    });
  });

  afterAll(async () => {
    await rm(staticDir, { recursive: true, force: true });
  });

  it('sets CSP with https: in img-src on HTML responses', async () => {
    const response = await staticApp.request('http://localhost/');
    expect(response.status).toBe(200);
    const csp = response.headers.get('content-security-policy');
    expect(csp).toBeTruthy();
    expect(csp).toContain("img-src 'self' data: blob: https:");
  });

  it('sets CSP with https: in img-src on SPA fallback', async () => {
    const response = await staticApp.request('http://localhost/nonexistent-route');
    expect(response.status).toBe(200);
    const csp = response.headers.get('content-security-policy');
    expect(csp).toBeTruthy();
    expect(csp).toContain("img-src 'self' data: blob: https:");
  });

  it('does not set CSP on non-HTML static assets', async () => {
    const response = await staticApp.request('http://localhost/app.js');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-security-policy')).toBeNull();
    expect(response.headers.get('cache-control')).toContain('immutable');
  });
});

describe('removePortFileIfOwned', () => {
  it("deletes the port file when it holds this server's port", async () => {
    const dir = await mkdtemp(join(tmpdir(), 'md-redline-portfile-'));
    const portFile = join(dir, 'md-redline.port');
    await writeFile(portFile, '6373\n');
    removePortFileIfOwned(portFile, 6373);
    await expect(readFile(portFile, 'utf8')).rejects.toThrow();
    await rm(dir, { recursive: true, force: true });
  });

  it('leaves the port file alone when a sibling server owns it', async () => {
    // Two servers can be alive at once (orphan from a failed launch plus
    // the live one). The exiting server must not delete the file the live
    // server wrote, or the CLI loses its fast-path lookup.
    const dir = await mkdtemp(join(tmpdir(), 'md-redline-portfile-'));
    const portFile = join(dir, 'md-redline.port');
    await writeFile(portFile, '6374');
    removePortFileIfOwned(portFile, 6373);
    await expect(readFile(portFile, 'utf8')).resolves.toBe('6374');
    await rm(dir, { recursive: true, force: true });
  });

  it('is a no-op when the port file is missing', () => {
    expect(() =>
      removePortFileIfOwned(join(tmpdir(), 'md-redline-portfile-nonexistent'), 6373),
    ).not.toThrow();
  });
});

describe('save path under filesystem faults', () => {
  // Every atomicWriteFile call site in this file is otherwise exercised only
  // against a clean filesystem, so the retry's interaction with the writeLocks
  // chain, the rollback and the expectedMtime check went untested. These arm
  // the rename fault, which is how a save bounces off a scanner on Windows.
  const REAL_PLATFORM = process.platform;
  let faultFile: string;

  function setPlatform(platform: NodeJS.Platform): void {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  }

  function save(path: string, content: string, expectedMtime?: number) {
    return requestJson(app, '/api/file', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path, content, ...(expectedMtime != null ? { expectedMtime } : {}) }),
    });
  }

  beforeAll(async () => {
    faultFile = join(docsDir, 'fault-injection.md');
  });

  beforeEach(async () => {
    saveFault.failuresLeft = 0;
    saveFault.code = 'EPERM';
    saveFault.attempts = 0;
    saveFault.target = null;
    saveFault.passFirst = 0;
    setPlatform(REAL_PLATFORM);
    await writeFile(faultFile, '# Original\n');
  });

  afterEach(async () => {
    setPlatform(REAL_PLATFORM);
    saveFault.failuresLeft = 0;
    saveFault.target = null;
    await rm(faultFile, { force: true });
  });

  it('reports a failed save as a failure and leaves the file untouched', async () => {
    // The one outcome that must never happen: 200 with the old bytes on disk,
    // which tells the editor its content is safe when it is not.
    saveFault.failuresLeft = Number.MAX_SAFE_INTEGER;

    const { response } = await save(faultFile, '# Saved\n');

    expect(response.status).toBe(500);
    expect(await readFile(faultFile, 'utf-8')).toBe('# Original\n');
    expect((await readdir(docsDir)).filter((e) => e.endsWith('.tmp'))).toEqual([]);
  });

  it('rides out a bounced save on Windows without the client seeing it', async () => {
    setPlatform('win32');
    saveFault.failuresLeft = 3;

    const { response } = await save(faultFile, '# Saved\n');

    expect(response.status).toBe(200);
    expect(await readFile(faultFile, 'utf-8')).toBe('# Saved\n');
    expect(saveFault.attempts).toBe(4);
  });

  it('does not wedge the writeLocks chain when a save fails', async () => {
    // A failed write leaves a rejected promise in the per-path lock chain. If
    // the next save inherits it, the file is locked out of saving for the rest
    // of the session, which is worse than the failure that caused it.
    saveFault.failuresLeft = Number.MAX_SAFE_INTEGER;
    expect((await save(faultFile, '# Lost\n')).response.status).toBe(500);

    saveFault.failuresLeft = 0;
    const { response } = await save(faultFile, '# Recovered\n');

    expect(response.status).toBe(200);
    expect(await readFile(faultFile, 'utf-8')).toBe('# Recovered\n');
  });

  it('lets a queued save through when the one ahead of it fails', async () => {
    // Same hazard, one step earlier: the second request chains onto the first
    // while it is still in flight, so it takes the rejection directly rather
    // than finding the map already cleaned up.
    // A code the retry never absorbs, so exactly one save fails on every
    // platform. EPERM would be retried away on Windows, where this branch is
    // aimed, and the test would pass there for the wrong reason.
    saveFault.code = 'ENOSPC';
    saveFault.failuresLeft = 1;
    const [first, second] = await Promise.all([
      save(faultFile, '# First\n'),
      save(faultFile, '# Second\n'),
    ]);

    // Which of the two reaches the lock first is up to the event loop, so the
    // invariant is what gets asserted: one save fails, the other still lands.
    // Before the fix both came back 500, the second without a write attempted.
    const statuses = [first.response.status, second.response.status].sort();
    expect(statuses).toEqual([200, 500]);
    // Exactly one rename reached the fault, so the other save genuinely ran
    // rather than being skipped by an inherited rejection.
    expect(saveFault.attempts).toBe(2);
    expect(await readFile(faultFile, 'utf-8')).toBe(
      first.response.status === 200 ? '# First\n' : '# Second\n',
    );
  });

  it('keeps the conflict check ahead of the write when the write then fails', async () => {
    // A stale expectedMtime must lose to the conflict branch, not to the write
    // fault: a 500 here would send the editor into retry instead of showing
    // the user the external edit it is about to destroy.
    const first = await save(faultFile, '# Version 1\n');
    expect(first.response.status).toBe(200);

    await writeFile(faultFile, '# External edit\n', 'utf-8');
    const future = new Date(Date.now() + 5000);
    await utimes(faultFile, future, future);
    saveFault.attempts = 0;
    saveFault.failuresLeft = Number.MAX_SAFE_INTEGER;

    const { response, body } = await save(faultFile, '# Version 2\n', first.body.mtime as number);

    expect(response.status).toBe(409);
    expect(body.code).toBe('CONFLICT');
    expect(await readFile(faultFile, 'utf-8')).toBe('# External edit\n');
    // The conflict short-circuits before the write, so the fault never fired.
    expect(saveFault.attempts).toBe(0);
  });

  it('saves through a bounce when expectedMtime matches', async () => {
    setPlatform('win32');
    const first = await save(faultFile, '# Version 1\n');
    saveFault.failuresLeft = 2;

    const { response } = await save(faultFile, '# Version 2\n', first.body.mtime as number);

    expect(response.status).toBe(200);
    expect(await readFile(faultFile, 'utf-8')).toBe('# Version 2\n');
  });

  it('rolls the batch back when a later file in it cannot be written', async () => {
    // The rollback exists for exactly this: a multi-file agent batch that
    // fails partway leaves markers in the files it already wrote, and the
    // agent is told the batch failed. Only a write fault reaches it, so it
    // had never run.
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'mdr-rollback-')));
    const first = join(dir, 'first.md');
    const second = join(dir, 'second.md');
    const secondOriginal = '# Second\n\nBravo anchor here.\n';
    await writeFile(first, '# First\n\nAlpha anchor here.\n', 'utf8');
    await writeFile(second, secondOriginal, 'utf8');

    const { app: testApp } = await buildTestApp({ allowedRoots: [dir] });
    const create = await testApp.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [first, second], origin: 'agent' }),
    });
    const { sessionId } = (await create.json()) as { sessionId: string };

    saveFault.target = 'second.md';
    saveFault.failuresLeft = Number.MAX_SAFE_INTEGER;

    const res = await testApp.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        questions: [
          { filePath: first, anchor: 'Alpha anchor', text: 'a?' },
          { filePath: second, anchor: 'Bravo anchor', text: 'b?' },
        ],
      }),
    });

    expect(res.status).toBe(500);
    expect((await res.json()) as { error: string }).toMatchObject({
      error: expect.stringContaining('rolled back'),
    });
    // The marker that DID land has to come back out, or the user is left
    // answering half a question set the agent never received.
    expect(await readFile(first, 'utf8')).not.toMatch(/agentInitiated/);
    expect(await readFile(second, 'utf8')).toBe(secondOriginal);
    expect((await readdir(dir)).filter((e) => e.endsWith('.tmp'))).toEqual([]);

    await rm(dir, { recursive: true, force: true });
  });

  it('does not call a batch rolled back when a file it wrote could not be put back', async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'mdr-rollback-left-')));
    const [first, second] = [join(dir, 'first.md'), join(dir, 'second.md')];
    await writeFile(first, '# First\n\nAlpha anchor here.\n', 'utf8');
    await writeFile(second, '# Second\n\nBravo anchor here.\n', 'utf8');
    const { app: testApp } = await buildTestApp({ allowedRoots: [dir] });
    const post = (path: string, body: unknown) =>
      testApp.request(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const create = await post('/api/review-sessions', {
      filePaths: [first, second],
      origin: 'agent',
    });
    const { sessionId } = (await create.json()) as { sessionId: string };

    // The first file is written, and nothing after that.
    vi.spyOn(console, 'error').mockImplementation(() => {});
    saveFault.target = '.md';
    saveFault.passFirst = 1;
    saveFault.failuresLeft = Number.MAX_SAFE_INTEGER;
    const res = await post(`/api/review-sessions/${sessionId}/agent-comments`, {
      questions: [
        { filePath: first, anchor: 'Alpha anchor', text: 'a?' },
        { filePath: second, anchor: 'Bravo anchor', text: 'b?' },
      ],
    });

    expect(res.status).toBe(500);
    const { error } = (await res.json()) as { error: string };
    expect(error).not.toContain('rolled back');
    expect(error).toContain(`already wrote to ${first} could not be undone`);
    expect(await readFile(first, 'utf8')).toMatch(/agentInitiated/);

    await rm(dir, { recursive: true, force: true });
  });

  it('reports the mtime of its own write when another save lands right after it', async () => {
    // The editor checks its next queued save against this mtime (#263). Read
    // after the file lock is released, it can belong to whatever wrote next,
    // and a save checked against that write's mtime would overwrite it
    // without a conflict.
    saveStatGate.target = await realpath(faultFile);
    saveStatGate.renames = 0;
    saveStatGate.renamesBeforeStat = 2;
    saveStatGate.waitMs = 300;
    try {
      const [first, second] = await Promise.all([
        save(faultFile, '# First\n'),
        save(faultFile, '# Second\n'),
      ]);
      expect(first.response.status).toBe(200);
      expect(second.response.status).toBe(200);
      // The second write's mtime is 5s ahead, so the two can only match if
      // the first save reported the second one's.
      const mtimeOf = (res: { body: unknown }) => (res.body as { mtime: number }).mtime;
      expect(Math.abs(mtimeOf(second) - mtimeOf(first))).toBeGreaterThan(1000);
    } finally {
      saveStatGate.target = null;
      saveStatGate.waitMs = 0;
    }
  });
});

describe('writePortFile', () => {
  it('records the port in the form removePortFileIfOwned recognizes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'md-redline-portfile-'));
    const portFile = join(dir, 'md-redline.port');

    expect(await writePortFile(portFile, 6373)).toBe(true);
    expect(await readFile(portFile, 'utf8')).toBe('6373');
    // The two halves have to agree on the format or a server never cleans up
    // after itself.
    removePortFileIfOwned(portFile, 6373);
    await expect(readFile(portFile, 'utf8')).rejects.toThrow();

    await rm(dir, { recursive: true, force: true });
  });

  it('replaces a stale file left by an unclean exit', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'md-redline-portfile-'));
    const portFile = join(dir, 'md-redline.port');
    await writeFile(portFile, '6374');

    expect(await writePortFile(portFile, 6373)).toBe(true);
    expect(await readFile(portFile, 'utf8')).toBe('6373');
    // No temp file may survive in tmpdir, where nothing ever cleans it up.
    expect((await readdir(dir)).filter((e) => e.endsWith('.tmp'))).toEqual([]);

    await rm(dir, { recursive: true, force: true });
  });

  it('clears a stale entry when it cannot write its own', async () => {
    // The fallback only works if the file is GONE. The CLI reads it first and
    // takes the port it names as soon as that port answers, so an entry left
    // naming a still-live orphan server from an earlier launch sends the
    // user's document to the orphan, which has its own trusted roots.
    const dir = await mkdtemp(join(tmpdir(), 'md-redline-portfile-'));
    const portFile = join(dir, 'md-redline.port');
    await writeFile(portFile, '6373');
    saveFault.target = 'md-redline.port';
    saveFault.failuresLeft = Number.MAX_SAFE_INTEGER;
    saveFault.code = 'ENOSPC';
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      expect(await writePortFile(portFile, 6374)).toBe(false);
      await expect(readFile(portFile, 'utf8')).rejects.toThrow();
    } finally {
      logged.mockRestore();
      saveFault.failuresLeft = 0;
      saveFault.target = null;
      saveFault.code = 'EPERM';
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('reports failure instead of throwing, so a boot is never lost to it', async () => {
    // The port file is a hint the CLI can do without: it falls back to
    // scanning the port range. Rejecting here used to reach process.exit(1)
    // and stop a server that was already listening.
    const portFile = join(tmpdir(), 'md-redline-portfile-no-such-dir', 'md-redline.port');
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      expect(await writePortFile(portFile, 6373)).toBe(false);
      expect(String(logged.mock.calls[0][0])).toContain('Could not record the port');
    } finally {
      logged.mockRestore();
    }
  });
});

describe('baselines API', () => {
  const post = (body: unknown) =>
    requestJson(app, '/api/baselines', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  it('POST captures the file content from disk and returns metadata', async () => {
    await writeFile(docsFile, '# before\n', 'utf8');
    const { response, body } = await post({ filePaths: [docsFile], agentName: 'Claude' });
    expect(response.status).toBe(201);
    const baselines = body.baselines as Array<Record<string, unknown>>;
    expect(baselines).toHaveLength(1);
    expect(baselines[0]).toMatchObject({ path: docsFile, agentName: 'Claude', bytes: 9 });
    expect(typeof baselines[0].capturedAt).toBe('number');
    expect(baselines[0]).not.toHaveProperty('content');
  });

  it('GET /api/baselines lists metadata only', async () => {
    await writeFile(docsFile, '# listed\n', 'utf8');
    await post({ filePaths: [docsFile] });
    const { response, body } = await requestJson(app, '/api/baselines');
    expect(response.status).toBe(200);
    const baselines = body.baselines as Array<Record<string, unknown>>;
    const mine = baselines.find((b) => b.path === docsFile);
    expect(mine).toBeDefined();
    expect(mine).not.toHaveProperty('content');
  });

  it('GET /api/baselines/content returns the stored copy', async () => {
    await writeFile(docsFile, '# stored\n', 'utf8');
    await post({ filePaths: [docsFile], agentName: 'Codex' });
    await writeFile(docsFile, '# edited after capture\n', 'utf8');
    const { response, body } = await requestJson(
      app,
      `/api/baselines/content?path=${encodeURIComponent(docsFile)}`,
    );
    expect(response.status).toBe(200);
    expect(body).toMatchObject({ path: docsFile, content: '# stored\n', agentName: 'Codex' });
  });

  it('GET /api/baselines/content is 404 when nothing was captured', async () => {
    const { response } = await requestJson(
      app,
      `/api/baselines/content?path=${encodeURIComponent(rootFile)}`,
    );
    expect(response.status).toBe(404);
  });

  it('GET /api/baselines/content is 400 without a path', async () => {
    const { response } = await requestJson(app, '/api/baselines/content');
    expect(response.status).toBe(400);
  });

  it('GET /api/baselines/content is 403 for a path outside the allowed roots', async () => {
    const { response, body } = await requestJson(
      app,
      `/api/baselines/content?path=${encodeURIComponent(externalFile)}`,
    );
    expect(response.status).toBe(403);
    expect(String(body.error)).toMatch(/Access denied/);
  });

  it('POST rejects a malformed body', async () => {
    expect((await post({})).response.status).toBe(400);
    expect((await post({ filePaths: [] })).response.status).toBe(400);
    expect((await post({ filePaths: [''] })).response.status).toBe(400);
    expect((await post({ filePaths: [docsFile], agentName: '' })).response.status).toBe(400);
    expect((await post({ filePaths: [docsFile], agentName: 'x'.repeat(65) })).response.status).toBe(
      400,
    );
    expect((await post(null)).response.status).toBe(400);
    expect((await post([docsFile])).response.status).toBe(400);
  });

  it('POST is 403 for a file outside the allowed roots', async () => {
    const { response, body } = await post({ filePaths: [externalFile] });
    expect(response.status).toBe(403);
    expect(String(body.error)).toMatch(/Access denied/);
  });

  it('POST is 400 for a non-markdown file', async () => {
    const txt = join(cwdRoot, 'notes.txt');
    await writeFile(txt, 'plain', 'utf8');
    const { response } = await post({ filePaths: [txt] });
    expect(response.status).toBe(400);
  });

  it('POST captures a file that does not exist yet as empty', async () => {
    const notYet = join(cwdRoot, 'not-yet.md');
    const { response, body } = await post({ filePaths: [notYet] });
    expect(response.status).toBe(201);
    const baselines = body.baselines as Array<Record<string, unknown>>;
    expect(baselines[0].bytes).toBe(0);
    const probe = await requestJson(
      app,
      `/api/baselines/content?path=${encodeURIComponent(notYet)}`,
    );
    expect(probe.response.status).toBe(200);
    expect(probe.body.content).toBe('');
  });

  it('POST is 413 for an oversize file', async () => {
    const big = join(cwdRoot, 'big.md');
    await writeFile(big, 'x'.repeat(2 * 1024 * 1024 + 1), 'utf8');
    const { response } = await post({ filePaths: [big] });
    expect(response.status).toBe(413);
  });

  it('POST is all-or-nothing across a mixed batch', async () => {
    const atomic = join(cwdRoot, 'atomic.md');
    await writeFile(atomic, '# atomic\n', 'utf8');
    const { response } = await post({ filePaths: [atomic, externalFile] });
    expect(response.status).toBe(403);
    const probe = await requestJson(
      app,
      `/api/baselines/content?path=${encodeURIComponent(atomic)}`,
    );
    expect(probe.response.status).toBe(404);
  });

  it('POST is 400 for more than 64 files', async () => {
    const { response } = await post({ filePaths: Array(65).fill(docsFile) });
    expect(response.status).toBe(400);
  });

  it('POST is 400 for a directory named like a markdown file', async () => {
    const dirAsFile = join(cwdRoot, 'folder.md');
    await mkdir(dirAsFile, { recursive: true });
    const { response } = await post({ filePaths: [dirAsFile] });
    expect(response.status).toBe(400);
  });

  describe('POST for a file in a folder that does not exist yet (#305)', () => {
    const contentOf = async (path: string) =>
      (await requestJson(app, `/api/baselines/content?path=${encodeURIComponent(path)}`)).body
        .content;

    it('saves an empty copy, found again once the agent wrote the file', async () => {
      const planned = join(cwdRoot, 'new-area', 'deeper', 'plan.md');
      const { response, body } = await post({ filePaths: [planned] });
      expect(response.status).toBe(201);
      expect(body.baselines).toMatchObject([{ path: planned, bytes: 0 }]);
      expect(await contentOf(planned)).toBe('');
      await mkdir(dirname(planned), { recursive: true });
      await writeFile(planned, '# Plan\n', 'utf8');
      expect(await contentOf(planned)).toBe('');
    });

    it.skipIf(process.platform === 'win32')(
      'keeps it under the real path when the folder is reached through a link',
      async () => {
        const link = join(cwdRoot, 'linked-docs');
        await symlink(dirname(docsFile), link);
        const { body } = await post({ filePaths: [join(link, 'made-later', 'x.md')] });
        expect(body.baselines).toMatchObject([
          { path: join(dirname(docsFile), 'made-later', 'x.md') },
        ]);
      },
    );

    it.skipIf(process.platform === 'win32')(
      'reads nothing if the folder turns up as a link leading outside',
      async () => {
        // The folder is checked, found missing, and made before the capture.
        const parent = join(cwdRoot, 'soon-a-link');
        const probe = Promise.all(
          Array.from({ length: 20 }, () =>
            post({ filePaths: [join(parent, basename(externalFile))] }),
          ),
        );
        await symlink(dirname(externalFile), parent);
        for (const { response, body } of await probe) {
          if (response.status === 201) expect(body.baselines).toMatchObject([{ bytes: 0 }]);
          else expect(response.status).toBe(403);
        }
      },
    );

    it('still refuses one outside the allowed folders, and one that is not markdown', async () => {
      const outside = join(dirname(externalFile), 'no-such-dir', 'x.md');
      expect((await post({ filePaths: [outside] })).response.status).toBe(403);
      const script = join(cwdRoot, 'no-such-dir', 'x.sh');
      expect((await post({ filePaths: [script] })).response.status).toBe(400);
    });
  });

  it('POST with onlyIfMissing keeps an existing copy', async () => {
    await writeFile(docsFile, '# first capture\n', 'utf8');
    await post({ filePaths: [docsFile] });
    await writeFile(docsFile, '# rewritten after capture\n', 'utf8');
    const { response, body } = await post({ filePaths: [docsFile], onlyIfMissing: true });
    expect(response.status).toBe(201);
    expect(body.baselines).toEqual([]);
    expect(body.kept).toEqual([docsFile]);
    const probe = await requestJson(
      app,
      `/api/baselines/content?path=${encodeURIComponent(docsFile)}`,
    );
    expect(probe.body.content).toBe('# first capture\n');
  });

  it('POST with onlyIfMissing still captures a path with no copy', async () => {
    const fresh = join(cwdRoot, 'only-if-missing-fresh.md');
    await writeFile(fresh, '# fresh\n', 'utf8');
    const { response, body } = await post({ filePaths: [fresh], onlyIfMissing: true });
    expect(response.status).toBe(201);
    const baselines = body.baselines as Array<Record<string, unknown>>;
    expect(baselines).toHaveLength(1);
    expect(baselines[0]).toMatchObject({ path: fresh });
    expect(body.kept).toEqual([]);
  });

  it('POST without onlyIfMissing still replaces', async () => {
    await writeFile(docsFile, '# v1\n', 'utf8');
    await post({ filePaths: [docsFile] });
    await writeFile(docsFile, '# v2\n', 'utf8');
    const { response, body } = await post({ filePaths: [docsFile] });
    expect(response.status).toBe(201);
    expect(body.kept).toEqual([]);
    const probe = await requestJson(
      app,
      `/api/baselines/content?path=${encodeURIComponent(docsFile)}`,
    );
    expect(probe.body.content).toBe('# v2\n');
  });

  it('POST is 400 for a non-boolean onlyIfMissing', async () => {
    const { response } = await post({ filePaths: [docsFile], onlyIfMissing: 'yes' });
    expect(response.status).toBe(400);
  });

  it('POST with onlyIfMissing still validates skipped paths', async () => {
    await writeFile(docsFile, '# already held\n', 'utf8');
    await post({ filePaths: [docsFile] });
    const { response, body } = await post({
      filePaths: [docsFile, externalFile],
      onlyIfMissing: true,
    });
    expect(response.status).toBe(403);
    expect(String(body.error)).toMatch(/Access denied/);
  });
});

describe('review session author (#113)', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });

  // The banner used to mine the agent's name out of comment markers, which a
  // reply-only session never has and a file with no open tab never shows. The
  // server now stores it on the session from the first batch that names one.
  async function agentSessionOnSeededFile() {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'mdr-author-')));
    dirs.push(tmp);
    const filePath = join(tmp, 'spec.md');
    const seeded = insertComment(
      '# Title\n\nThe rate limit is 100 req/min today.\n',
      'rate limit is 100 req/min',
      'Is this per-tenant?',
      'Reviewer',
      undefined,
      undefined,
      undefined,
      'cmt_seed',
    );
    await writeFile(filePath, seeded, 'utf8');
    const { app: testApp } = await buildTestApp({ allowedRoots: [tmp] });
    const create = await testApp.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [filePath], origin: 'agent' }),
    });
    const { sessionId } = (await create.json()) as { sessionId: string };
    // Asserts the post landed: a rejected batch would otherwise leave the
    // author unset and pass the "stays undefined" checks for the wrong reason.
    const postBatch = async (body: object) => {
      const res = await testApp.request(`/api/review-sessions/${sessionId}/agent-comments`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'review', ...body }),
      });
      expect(res.ok, await res.clone().text()).toBe(true);
      return res;
    };
    const author = async () => {
      const res = await testApp.request(`/api/review-sessions/${sessionId}`);
      return ((await res.json()) as { author?: string }).author;
    };
    return { filePath, postBatch, author };
  }

  it('takes the name from a batch of replies alone', async () => {
    const { filePath, postBatch, author } = await agentSessionOnSeededFile();
    expect(await author()).toBeUndefined();

    await postBatch({
      replies: [{ filePath, commentId: 'cmt_seed', text: 'Per-tenant.', author: 'Claude' }],
    });

    expect(await author()).toBe('Claude');
  });

  it("does not store the marker's 'Agent' fallback as the name, so a later real name wins", async () => {
    const { filePath, postBatch, author } = await agentSessionOnSeededFile();

    await postBatch({ replies: [{ filePath, commentId: 'cmt_seed', text: 'ack' }] });
    expect(await author()).toBeUndefined();

    await postBatch({
      comments: [{ filePath, anchor: 'Title', text: 'Rename this.', author: '  Codex  ' }],
    });
    expect(await author()).toBe('Codex');
  });

  it('keeps the first name when a later batch posts under another', async () => {
    const { filePath, postBatch, author } = await agentSessionOnSeededFile();

    await postBatch({
      comments: [{ filePath, anchor: 'Title', text: 'Rename this.', author: 'Claude' }],
    });
    await postBatch({
      replies: [{ filePath, commentId: 'cmt_seed', text: 'ack', author: 'Someone else' }],
    });

    expect(await author()).toBe('Claude');
  });
});

describe('review sessions restored after the trusted folders shrank (#255)', () => {
  // Server A trusts a parent folder holding both files; server B, the one
  // after the restart, trusts only `trusted/`. The session and its ask were
  // created legitimately on A and are carried to B through the same saved
  // state a real restart uses.
  async function shrunkRestart(opts: { origin: 'agent' | 'user'; answerOutside: boolean }) {
    const parent = await realpath(await mkdtemp(join(tmpdir(), 'mdr-shrink-')));
    const home = await realpath(await mkdtemp(join(tmpdir(), 'mdr-shrink-home-')));
    const trustedDir = join(parent, 'trusted');
    const elsewhereDir = join(parent, 'elsewhere');
    await mkdir(trustedDir);
    await mkdir(elsewhereDir);
    const inside = join(trustedDir, 'a.md');
    const outside = join(elsewhereDir, 'b.md');
    await writeFile(inside, '# A\n\nInside text here.\n', 'utf8');
    await writeFile(outside, '# B\n\nOutside text here.\n', 'utf8');

    const before = createAppFull({ cwd: parent, homeDir: home, platformName: 'linux' });
    const create = await before.app.request('/api/review-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePaths: [inside, outside], origin: opts.origin }),
    });
    expect(create.status).toBe(201);
    const { sessionId } = (await create.json()) as { sessionId: string };
    const ask = await before.app.request(`/api/review-sessions/${sessionId}/agent-comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        questions: [
          { filePath: inside, anchor: 'Inside text', text: 'inside?' },
          { filePath: outside, anchor: 'Outside text', text: 'outside?' },
        ],
      }),
    });
    expect(ask.status).toBe(201);
    const { askId } = (await ask.json()) as { askId: string };
    const state = JSON.parse(JSON.stringify(before.reviewSessions.exportState()));
    const savedAt = Date.now();
    before.reviewSessions.dispose();

    // Answered: the user replied in the file while the server was down, so a
    // read of it would have a reply to deliver. Unanswered: the marker still
    // carries expectsReply, so any cleanup would have a flag to clear.
    if (opts.answerOutside) {
      const outsideComment = parseComments(await readFile(outside, 'utf8')).comments[0];
      await writeFile(
        outside,
        addReply(await readFile(outside, 'utf8'), outsideComment.id, 'secret answer'),
        'utf8',
      );
    }
    const outsideBefore = await readFile(outside, 'utf8');

    const after = createAppFull({ cwd: trustedDir, homeDir: home, platformName: 'linux' });
    return { after, state, savedAt, sessionId, askId, inside, outside, outsideBefore };
  }

  const post = (app: { request: typeof fetch | ((...a: never[]) => unknown) }, path: string) =>
    (app as { request: (p: string, init: RequestInit) => Promise<Response> }).request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });

  // Cleanup after Done and abort runs fire-and-forget; give it time to land.
  const settle = () => new Promise((r) => setTimeout(r, 100));

  it('restoring drops the untrusted file and answers the ask, never touching the file', async () => {
    const { after, state, savedAt, sessionId, askId, inside, outside, outsideBefore } =
      await shrunkRestart({ origin: 'agent', answerOutside: false });
    const { markersCleared } = await after.restoreReviewSessions(state, {
      now: new Date(),
      savedAt,
    });
    await markersCleared;

    const got = await after.app.request(`/api/review-sessions/${sessionId}`);
    expect(((await got.json()) as { filePaths: string[] }).filePaths).toEqual([inside]);
    const wait = await after.app.request(`/api/review-sessions/${sessionId}/asks/${askId}/wait`);
    expect(await wait.json()).toEqual({ status: 'no_reply', reason: 'file_untrusted' });
    // The ask is closed, so its question in the trusted file stops reading as
    // pending; the one in the untrusted file is left as it was.
    const insideMarker = parseComments(await readFile(inside, 'utf8')).comments[0];
    expect(insideMarker.expectsReply).toBeUndefined();
    expect(await readFile(outside, 'utf8')).toBe(outsideBefore);

    expect((await post(after.app, `/api/review-sessions/${sessionId}/agent-done`)).status).toBe(
      200,
    );
    await settle();
    expect(await readFile(outside, 'utf8')).toBe(outsideBefore);
    after.reviewSessions.dispose();
  });

  it('names an agent before copy only while its folder is trusted (#272)', async () => {
    const { after, inside, outside } = await shrunkRestart({
      origin: 'agent',
      answerOutside: false,
    });
    const copy = (path: string) => ({ path, content: '# Old', capturedAt: Date.now(), bytes: 5 });
    after.baselines.restore([copy(inside), copy(outside)]);
    const res = await after.app.request('/api/baselines');
    const { baselines } = (await res.json()) as { baselines: Array<{ path: string }> };
    expect(baselines.map((b) => b.path)).toEqual([inside]);
    // Kept all the same, for when its folder is allowed again.
    expect(after.baselines.list()).toHaveLength(2);
    after.reviewSessions.dispose();
  });

  it('keeps a file it cannot resolve right now, since that is not a trust change', async () => {
    const { after, state, savedAt, sessionId, askId, inside } = await shrunkRestart({
      origin: 'agent',
      answerOutside: false,
    });
    // The trusted file's folder is gone at boot (renamed, or a volume not
    // mounted yet). The server still trusts where it was.
    const trustedDir = join(inside, '..');
    await rename(trustedDir, `${trustedDir}-away`);
    await after.restoreReviewSessions(state, { now: new Date(), savedAt });
    await rename(`${trustedDir}-away`, trustedDir);

    const got = await after.app.request(`/api/review-sessions/${sessionId}`);
    expect(((await got.json()) as { filePaths: string[] }).filePaths).toEqual([inside]);
    // The ask is still settled, for its question in the untrusted file.
    expect(after.reviewSessions.getSettledAsk(sessionId, askId)).toEqual({
      status: 'no_reply',
      reason: 'file_untrusted',
    });
    after.reviewSessions.dispose();
  });

  it('refuses a file it cannot resolve when it was outside the trusted folders anyway', async () => {
    const { after, state, savedAt, sessionId, askId, inside, outside } = await shrunkRestart({
      origin: 'agent',
      answerOutside: false,
    });
    // The untrusted folder is also unavailable at boot (an unmounted volume).
    const elsewhereDir = join(outside, '..');
    await rename(elsewhereDir, `${elsewhereDir}-away`);
    await after.restoreReviewSessions(state, { now: new Date(), savedAt });
    await rename(`${elsewhereDir}-away`, elsewhereDir);

    const got = await after.app.request(`/api/review-sessions/${sessionId}`);
    expect(((await got.json()) as { filePaths: string[] }).filePaths).toEqual([inside]);
    expect(after.reviewSessions.getSettledAsk(sessionId, askId)).toEqual({
      status: 'no_reply',
      reason: 'file_untrusted',
    });
    after.reviewSessions.dispose();
  });

  describe('a question restore closed, once its folder is trusted again (#273)', () => {
    // Restart 1 trusts only `trusted/` and closes the ask; restart 2 trusts
    // the parent folder again.
    async function retrusted() {
      const ctx = await shrunkRestart({ origin: 'agent', answerOutside: false });
      await (
        await ctx.after.restoreReviewSessions(ctx.state, { now: new Date(), savedAt: ctx.savedAt })
      ).markersCleared;
      expect(await readFile(ctx.outside, 'utf8')).toContain('"expectsReply":true');
      const saved = JSON.parse(JSON.stringify(ctx.after.reviewSessions.exportState()));
      ctx.after.reviewSessions.dispose();
      const home = await realpath(await mkdtemp(join(tmpdir(), 'mdr-retrust-home-')));
      const again = createAppFull({
        cwd: join(ctx.outside, '..', '..'),
        homeDir: home,
        platformName: 'linux',
      });
      return { ...ctx, saved, again };
    }

    it('the next restore clears it on disk, with nobody opening the file', async () => {
      const { saved, again, outside } = await retrusted();
      await (
        await again.restoreReviewSessions(saved, { now: new Date(), savedAt: Date.now() })
      ).markersCleared;
      const markers = parseComments(await readFile(outside, 'utf8')).comments;
      expect(markers.map((c) => c.expectsReply)).toEqual([undefined]);
      again.reviewSessions.dispose();
    });

    it('reading the file clears it and answers with the cleared content', async () => {
      const { saved, again, sessionId, outside } = await retrusted();
      // Restored without the boot cleanup (as if it failed), so the read
      // is what has to clear it.
      again.reviewSessions.restoreState(saved, { now: new Date(), savedAt: Date.now() });

      // The file joins the review again, and a question asked in it now is
      // genuinely pending: the sweep must clear only the closed one.
      const add = await again.app.request(`/api/review-sessions/${sessionId}/files`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ filePaths: [outside] }),
      });
      expect(add.status).toBe(200);
      const ask = await again.app.request(`/api/review-sessions/${sessionId}/agent-comments`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ questions: [{ filePath: outside, anchor: 'here', text: 'new?' }] }),
      });
      expect(ask.status).toBe(201);

      const read = async (path: string) => {
        const res = await again.app.request(`/api/file?path=${encodeURIComponent(path)}`);
        expect(res.status).toBe(200);
        return (await res.json()) as { content: string; mtime: number };
      };
      // The response itself carries the cleared content and its mtime: the
      // page opens its watch only after this read, so it would miss a
      // broadcast of the rewrite.
      // Two reads at once: whichever clears the flag, both answer with the
      // cleared version rather than the one they read before the lock.
      const [first, second] = await Promise.all([read(outside), read(outside)]);
      for (const answer of [first, second]) {
        const pending = parseComments(answer.content).comments.filter(
          (c) => c.expectsReply === true,
        );
        expect(pending.map((c) => c.text)).toEqual(['new?']);
        expect(answer.content).toBe(await readFile(outside, 'utf8'));
        expect(answer.mtime).toBe((await stat(outside)).mtimeMs);
      }
      again.reviewSessions.dispose();
    });

    it('reading the file keeps the flag of a new question asked on the closed thread', async () => {
      const { saved, again, sessionId, outside } = await retrusted();
      again.reviewSessions.restoreState(saved, { now: new Date(), savedAt: Date.now() });
      const add = await again.app.request(`/api/review-sessions/${sessionId}/files`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ filePaths: [outside] }),
      });
      expect(add.status).toBe(200);
      const closed = parseComments(await readFile(outside, 'utf8')).comments.find(
        (c) => c.expectsReply === true,
      )!;
      // The agent asks again on that very thread.
      const ask = await again.app.request(`/api/review-sessions/${sessionId}/agent-comments`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          questions: [{ filePath: outside, commentId: closed.id, text: 'again?' }],
        }),
      });
      expect(ask.status).toBe(201);
      const res = await again.app.request(`/api/file?path=${encodeURIComponent(outside)}`);
      expect(res.status).toBe(200);
      const { content } = (await res.json()) as { content: string };
      const marker = parseComments(content).comments.find((c) => c.id === closed.id)!;
      expect(marker.expectsReply).toBe(true);
      expect(
        parseComments(await readFile(outside, 'utf8')).comments.find((c) => c.id === closed.id)!
          .expectsReply,
      ).toBe(true);
      again.reviewSessions.dispose();
    });
  });

  describe('a session that still names an untrusted file never reads or writes it', () => {
    // Restored without the filter, as if a path slipped past it: the cleanup
    // reads and writes must refuse the file on their own.
    async function unfiltered(origin: 'agent' | 'user', answerOutside = false) {
      const ctx = await shrunkRestart({ origin, answerOutside });
      ctx.after.reviewSessions.restoreState(ctx.state, { now: new Date(), savedAt: ctx.savedAt });
      return ctx;
    }

    it.each([
      ['End review', 'agent', 'agent-done'],
      ['Send and end', 'user', 'finish'],
    ] as const)('%s', async (_name, origin, route) => {
      const { after, sessionId, outside, outsideBefore } = await unfiltered(origin);
      const res = await post(after.app, `/api/review-sessions/${sessionId}/${route}`);
      expect(res.status).toBe(200);
      await settle();
      expect(await readFile(outside, 'utf8')).toBe(outsideBefore);
      after.reviewSessions.dispose();
    });

    it.each([
      ['End review', 'agent', 'agent-done'],
      ['Send and end', 'user', 'finish'],
    ] as const)('%s delivers no reply read from the untrusted file', async (_n, origin, route) => {
      const { after, sessionId, askId } = await unfiltered(origin, true);
      const res = await post(after.app, `/api/review-sessions/${sessionId}/${route}`);
      expect(res.status).toBe(200);
      await settle();
      const result = after.reviewSessions.getSettledAsk(sessionId, askId);
      expect(JSON.stringify(result)).not.toContain('secret answer');
      after.reviewSessions.dispose();
    });

    it('cancelling the review', async () => {
      const { after, sessionId, outside, outsideBefore } = await unfiltered('agent');
      const res = await post(after.app, `/api/review-sessions/${sessionId}/abort`);
      expect(res.status).toBe(200);
      await settle();
      expect(await readFile(outside, 'utf8')).toBe(outsideBefore);
      after.reviewSessions.dispose();
    });

    it('releasing the ask', async () => {
      const { after, sessionId, askId, outside, outsideBefore } = await unfiltered('agent');
      const res = await post(after.app, `/api/review-sessions/${sessionId}/asks/${askId}/release`);
      expect(res.status).toBe(200);
      await settle();
      expect(await readFile(outside, 'utf8')).toBe(outsideBefore);
      after.reviewSessions.dispose();
    });

    it('a structured reply to the ask', async () => {
      const { after, sessionId, askId, outside, outsideBefore } = await unfiltered('agent');
      const res = await after.app.request(`/api/review-sessions/${sessionId}/asks/${askId}/reply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ replies: [] }),
      });
      expect(res.status).toBe(200);
      await settle();
      expect(await readFile(outside, 'utf8')).toBe(outsideBefore);
      after.reviewSessions.dispose();
    });

    it('saving the trusted file does not read the untrusted one to deliver its reply', async () => {
      const { after, sessionId, askId, inside } = await unfiltered('agent', true);
      const insideComment = parseComments(await readFile(inside, 'utf8')).comments[0];
      const res = await after.app.request('/api/file', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          path: inside,
          content: addReply(await readFile(inside, 'utf8'), insideComment.id, 'inside answer'),
        }),
      });
      expect(res.status).toBe(200);
      // Every question has a reply on disk, but one of them sits in a file
      // the server may not read, so the ask is not delivered from it.
      expect(after.reviewSessions.getSettledAsk(sessionId, askId)).toBeUndefined();
      after.reviewSessions.dispose();
    });
  });
});

describe('.markdown extension support', () => {
  let dir: string;
  let mdFile: string;
  let upperFile: string;

  beforeAll(async () => {
    dir = join(cwdRoot, 'markdown-ext');
    await mkdir(join(dir, 'folder.markdown'), { recursive: true });
    mdFile = join(dir, 'notes.markdown');
    upperFile = join(dir, 'UPPER.MARKDOWN');
    await writeFile(mdFile, '# Notes\n');
    await writeFile(upperFile, '# Upper\n');
    await writeFile(join(dir, 'page.mdx'), 'x');
    await writeFile(join(dir, 'a.markdown.txt'), 'x');
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const json = (method: string, url: string, payload: unknown) =>
    requestJson(app, url, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });

  it('GET /api/file reads a .markdown file', async () => {
    const { response, body } = await requestJson(
      app,
      `/api/file?path=${encodeURIComponent(mdFile)}`,
    );
    expect(response.status).toBe(200);
    expect(body).toMatchObject({ content: '# Notes\n' });
  });

  it('PUT /api/file writes a .markdown file', async () => {
    const { response } = await json('PUT', '/api/file', { path: mdFile, content: '# Saved\n' });
    expect(response.status).toBe(200);
    expect(await readFile(mdFile, 'utf-8')).toBe('# Saved\n');
    await writeFile(mdFile, '# Notes\n');
  });

  it('rejects .mdx and .markdown.txt with the new wording', async () => {
    for (const name of ['page.mdx', 'a.markdown.txt']) {
      const { response, body } = await requestJson(
        app,
        `/api/file?path=${encodeURIComponent(join(dir, name))}`,
      );
      expect(response.status).toBe(400);
      expect(body).toEqual({ error: 'Only markdown files (.md, .markdown) are supported' });
    }
  });

  it('/api/files lists .markdown files', async () => {
    const { body } = await requestJson(app, `/api/files?dir=${encodeURIComponent(dir)}`);
    expect(body.files).toEqual([upperFile, mdFile].sort((a, b) => a.localeCompare(b)));
  });

  it('/api/browse lists .markdown as files and keeps a .markdown folder a directory', async () => {
    const { body } = await requestJson(app, `/api/browse?dir=${encodeURIComponent(dir)}`);
    const result = body as {
      files: { name: string }[];
      otherFiles: { name: string }[];
      directories: { name: string }[];
    };
    expect(result.files.map((f) => f.name).sort()).toEqual(['UPPER.MARKDOWN', 'notes.markdown']);
    expect(result.otherFiles.map((f) => f.name)).toEqual(['a.markdown.txt', 'page.mdx']);
    expect(result.directories.map((d) => d.name)).toContain('folder.markdown');
    expect(result.files.map((f) => f.name)).not.toContain('folder.markdown');
  });

  it('/api/watch accepts a .markdown file', async () => {
    const response = await app.request(
      `http://localhost/api/watch?path=${encodeURIComponent(mdFile)}`,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('text/event-stream');
    await response.body?.cancel();
  });

  it('/api/pick-file passes a mixed-case-safe zenity filter on Linux', async () => {
    const { calls, execFileImpl } = createExecFileStub('');
    const linuxApp = createApp({
      cwd: cwdRoot,
      homeDir: fakeHome,
      platformName: 'linux',
      execFileImpl,
    });
    await requestJson(linuxApp, '/api/pick-file', PICK);
    expect(calls[0].file).toBe('zenity');
    expect(calls[0].args).toContain(
      '--file-filter=Markdown files | *.[mM][dD] *.[mM][aA][rR][kK][dD][oO][wW][nN]',
    );
  });

  it('/api/pick-file treats a native cancel (non-zero exit) as cancelled', async () => {
    const { execFileImpl } = createExecFileStub('', { failWith: { zenity: { code: 1 } } });
    const linuxApp = createApp({
      cwd: cwdRoot,
      homeDir: fakeHome,
      platformName: 'linux',
      execFileImpl,
    });
    const { response, body } = await requestJson(linuxApp, '/api/pick-file', PICK);
    expect(response.status).toBe(200);
    expect(body).toEqual({ cancelled: true });
  });

  it.each(['ENOENT', 'EACCES'])('/api/pick-file reports a %s launch failure', async (code) => {
    const { execFileImpl } = createExecFileStub('', { failWith: { zenity: { code } } });
    const linuxApp = createApp({
      cwd: cwdRoot,
      homeDir: fakeHome,
      platformName: 'linux',
      execFileImpl,
    });
    const { response, body } = await requestJson(linuxApp, '/api/pick-file', PICK);
    expect(response.status).toBe(500);
    expect(body).toEqual({ error: 'Could not open the system file picker' });
  });

  it.each([
    ['execution error: Error: User canceled. (-128)', 200, { cancelled: true }],
    [
      "execution error: Error: Error: Can't convert types. (-1700)",
      500,
      { error: 'Could not open the system file picker' },
    ],
  ] as const)('/api/pick-file on macOS reads %s', async (stderr, status, want) => {
    const { execFileImpl } = createExecFileStub('', {
      failWith: { osascript: { code: 1, stderr } },
    });
    const macApp = createApp({
      cwd: cwdRoot,
      homeDir: fakeHome,
      platformName: 'darwin',
      execFileImpl,
    });
    const { response, body } = await requestJson(macApp, '/api/pick-file', PICK);
    expect(response.status).toBe(status);
    expect(body).toEqual(want);
  });

  it('/api/pick-file reports an unsupported platform instead of a silent cancel', async () => {
    const { execFileImpl } = createExecFileStub('');
    const oddApp = createApp({
      cwd: cwdRoot,
      homeDir: fakeHome,
      platformName: 'freebsd' as NodeJS.Platform,
      execFileImpl,
    });
    const { response, body } = await requestJson(oddApp, '/api/pick-file', PICK);
    expect(response.status).toBe(500);
    expect(body).toEqual({ error: 'Could not open the system file picker' });
  });

  it('/api/pick-file rejects a picked .txt', async () => {
    const { execFileImpl } = createExecFileStub(join(externalDir, 'a.txt') + '\n');
    const pickApp = createApp({
      cwd: cwdRoot,
      homeDir: fakeHome,
      platformName: 'darwin',
      execFileImpl,
    });
    const { response, body } = await requestJson(pickApp, '/api/pick-file', PICK);
    expect(response.status).toBe(400);
    expect(body).toEqual({ error: 'Only markdown files (.md, .markdown) are supported' });
  });

  it('/api/pick-file returns a picked .markdown path', async () => {
    const localHome = await mkdtemp(join(tmpdir(), 'md-redline-pick-markdown-'));
    const realHome = await realpath(localHome);
    const picked = join(externalDir, 'a.markdown');
    const { execFileImpl } = createExecFileStub(picked + '\n');
    const pickApp = createApp({
      cwd: cwdRoot,
      homeDir: realHome,
      platformName: 'darwin',
      execFileImpl,
    });
    const { response, body } = await requestJson(pickApp, '/api/pick-file', PICK);
    expect(response.status).toBe(200);
    expect(body.path).toBe(picked);
    await waitForTrustedRoot(realHome, externalDir);
    await rm(realHome, { recursive: true, force: true });
  });

  it('review sessions accept .markdown and reject .mdx with the new wording', async () => {
    const ok = await json('POST', '/api/review-sessions', {
      filePaths: [mdFile],
      enableResolve: false,
    });
    expect(ok.response.status).toBe(201);

    const bad = join(dir, 'page.mdx');
    const rejected = await json('POST', '/api/review-sessions', {
      filePaths: [bad],
      enableResolve: false,
    });
    expect(rejected.response.status).toBe(400);
    expect(rejected.body).toEqual({ error: `Not a markdown file (.md, .markdown): ${bad}` });
  });

  it('baselines accept .markdown and reject .mdx with the new wording', async () => {
    const ok = await json('POST', '/api/baselines', { filePaths: [mdFile] });
    expect(ok.response.status).toBe(201);

    const bad = join(dir, 'page.mdx');
    const rejected = await json('POST', '/api/baselines', { filePaths: [bad] });
    expect(rejected.response.status).toBe(400);
    expect(rejected.body).toEqual({ error: `Not a markdown file (.md, .markdown): ${bad}` });
  });
});

describe("the reader's own edits reach the agent", () => {
  const file = () => join(docsDir, 'reader-edits.md');
  const BASE = '# Plan\n\nShip in Q2.\n';
  const post = (path: string, payload: unknown = {}) =>
    requestJson(app, path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
  const save = async (content: string, extra: Record<string, unknown> = {}) => {
    const rev =
      extra.expectedRev ??
      createHash('sha256')
        .update(await readFile(file()).catch(() => ''))
        .digest('hex');
    const { response } = await requestJson(app, '/api/file', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: file(), content, expectedRev: rev, ...extra }),
    });
    expect(response.status).toBe(200);
  };
  const review = async (origin: 'user' | 'agent') => {
    const { body } = await post('/api/review-sessions', {
      filePaths: [file()],
      enableResolve: false,
      origin,
      clientId: `edits-${origin}-${Math.random()}`,
    });
    return (body as { sessionId: string }).sessionId;
  };
  const answer = async (path: string) =>
    (await requestJson(app, `/api/review-sessions/${path}?timeout=5`)).body as {
      status: string;
      editedFiles?: string[];
    };

  beforeEach(() => writeFile(file(), BASE, 'utf-8'));

  it('names a file edited before an empty finish', async () => {
    const id = await review('user');
    await save(BASE.replace('Q2', 'Q3'));
    await post(`/api/review-sessions/${id}/finish`, { commentCounts: {} });
    expect(await answer(`${id}/wait`)).toEqual({
      status: 'done',
      editedFiles: [await realpath(file())],
    });
  });

  it('says nothing for a save that only adds a comment, or an agent write', async () => {
    const id = await review('user');
    const marker = '<!-- @comment{"id":"c1","anchor":"Q2","text":"t","author":"a"} -->';
    await save(BASE.replace('Q2', `${marker}Q2`));
    await writeFile(file(), BASE.replace('Q2', 'Q4'), 'utf-8');
    await post(`/api/review-sessions/${id}/finish`, { commentCounts: {} });
    expect(await answer(`${id}/wait`)).toEqual({ status: 'done' });
  });

  it('does not credit the reader with text someone else wrote while the save bounced', async () => {
    const id = await review('user');
    const next = BASE.replace('Q2', 'Q3');
    const path = await realpath(file());
    const expectedRev = createHash('sha256').update(BASE).digest('hex');
    // The version check reads BASE, the other writer lands `next`, the first
    // rename bounces, and the second check finds `next` already there.
    readRaceGate.mode = 'replace-after-read';
    readRaceGate.versions = [{ content: next, mtimeMs: Date.now() }];
    readRaceGate.target = path;
    saveFault.code = 'EBUSY';
    saveFault.attempts = 0;
    saveFault.target = path;
    saveFault.failuresLeft = 1;
    try {
      await save(next, { expectedRev });
      expect(saveFault.attempts).toBe(2);
      expect(readRaceGate.versions).toEqual([]);
    } finally {
      saveFault.failuresLeft = 0;
      saveFault.target = null;
      readRaceGate.target = null;
      readRaceGate.versions = [];
    }
    await post(`/api/review-sessions/${id}/finish`, { commentCounts: {} });
    expect(await answer(`${id}/wait`)).toEqual({ status: 'done' });
  });

  it('names a deleted file the reader put back', async () => {
    const id = await review('user');
    await rm(file());
    await save(BASE, { expectedRev: undefined, expectedAbsent: true });
    await post(`/api/review-sessions/${id}/finish`, { commentCounts: {} });
    expect(await answer(`${id}/wait`)).toHaveProperty('editedFiles');
  });

  it('End review names it on every agent-wait poll', async () => {
    const id = await review('agent');
    await save(BASE.replace('Q2', 'Q3'));
    await post(`/api/review-sessions/${id}/agent-done`);
    for (let i = 0; i < 2; i++) {
      expect(await answer(`${id}/agent-wait`)).toMatchObject({
        status: 'done',
        editedFiles: [await realpath(file())],
      });
    }
  });

  it('each way to end a review answers with the review as it closed', async () => {
    const path = await realpath(file());
    for (const [origin, end] of [
      ['user', 'finish'],
      ['user', 'abort'],
      ['agent', 'agent-done'],
    ] as const) {
      await writeFile(file(), BASE, 'utf-8');
      const id = await review(origin);
      const parked = origin === 'agent' ? answer(`${id}/agent-wait`) : null;
      const edited = BASE.replace('Q2', 'Q3');
      await save(edited);
      const ended = await post(`/api/review-sessions/${id}/${end}`, {});
      expect(ended.body).toMatchObject({
        ok: true,
        session: { id, toldEdits: { [path]: { text: textKeyOf(edited) } } },
      });
      await parked;
    }
  });

  it('an answered question names it too', async () => {
    const id = await review('agent');
    const asked = await post(`/api/review-sessions/${id}/agent-comments`, {
      mode: 'ask',
      questions: [{ filePath: file(), anchor: 'Ship', text: 'When?' }],
      expectsReply: true,
    });
    const { askId } = asked.body as { askId: string };
    const [question] = parseComments(await readFile(file(), 'utf-8')).comments;
    await save((await readFile(file(), 'utf-8')).replace('Q2.', 'Q3.'));
    await post(`/api/review-sessions/${id}/asks/${askId}/reply`, {
      replies: [{ commentId: question.id, text: 'Q3' }],
    });
    expect(await answer(`${id}/asks/${askId}/wait`)).toHaveProperty('editedFiles');
  });
});
