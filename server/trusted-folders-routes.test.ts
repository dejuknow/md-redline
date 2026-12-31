import type { execFile } from 'child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { link, rename } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDocumentLock } from './document-lock';
import { fileLockKey } from './file-lock-key';
import { createApp, type CreateAppOptions } from './index';
import type { TrustedFolder } from './trusted-folders';

/** Runs once, when the server next closes a file it read: past its checks, before it acts. */
const afterRead = vi.hoisted(() => ({ run: null as null | (() => Promise<unknown>) }));
/** The same, once it next looks at this file or reads it whole. */
const afterLook = vi.hoisted(() => ({
  path: '',
  run: null as null | (() => Promise<unknown>),
}));

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  const looked = async (path: unknown) => {
    const { run } = afterLook;
    if (!run || path !== afterLook.path) return;
    afterLook.run = null;
    await run();
  };
  return {
    ...actual,
    lstat: async (...args: Parameters<typeof actual.lstat>) => {
      const stats = await actual.lstat(...args);
      await looked(args[0]);
      return stats;
    },
    stat: async (...args: Parameters<typeof actual.stat>) => {
      const stats = await actual.stat(...args);
      await looked(args[0]);
      return stats;
    },
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      const text = await actual.readFile(...args);
      await looked(args[0]);
      return text;
    },
    open: async (...args: Parameters<typeof actual.open>) => {
      const fd = await actual.open(...args);
      if (args[1] !== 'r' || !String(args[0]).endsWith('spec.md')) return fd;
      const close = fd.close.bind(fd);
      fd.close = async () => {
        await close();
        const { run } = afterRead;
        afterRead.run = null;
        await run?.();
      };
      return fd;
    },
  };
});

let base: string;
let home: string;
let cwd: string;
let docs: string;
let file: string;
let prefs: string;
/** What the folder picker answers. */
let picked: string;
let streams: (() => void)[];

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'mdr-trusted-routes-')));
  [home, cwd, docs] = ['home', 'cwd', 'docs'].map((name) => join(base, name));
  for (const dir of [home, cwd, docs]) mkdirSync(dir);
  prefs = join(home, '.md-redline.json');
  file = join(docs, 'spec.md');
  writeFileSync(file, 'one\n');
  picked = docs;
  streams = [];
  for (const kind of ['error', 'warn', 'log'] as const) {
    vi.spyOn(console, kind).mockImplementation(() => {});
  }
});

afterEach(() => {
  for (const close of streams) close();
  vi.restoreAllMocks();
  rmSync(base, { recursive: true, force: true });
});

function start(trustedRoots: string[], options: Partial<CreateAppOptions> = {}) {
  writeFileSync(prefs, JSON.stringify({ trustedRoots, settings: { enableEditMode: true } }));
  const execFileImpl = ((...args: unknown[]) => {
    (args.at(-1) as (err: null, stdout: string) => void)(null, `${picked}\n`);
  }) as unknown as typeof execFile;
  const app = createApp({ cwd, homeDir: home, platformName: 'linux', execFileImpl, ...options });
  const send = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(`http://localhost${path}`, {
      method,
      ...(method === 'GET'
        ? {}
        : {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body ?? {}),
          }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  return {
    app,
    get: (path: string) => send('GET', path),
    post: (path: string, body?: unknown) => send('POST', path, body),
    put: (path: string, body?: unknown) => send('PUT', path, body),
    remove: (path: string) => send('POST', '/api/trusted-folders/remove', { path }),
    read: () => send('GET', `/api/file?path=${encodeURIComponent(file)}`),
  };
}

const saved = () =>
  (JSON.parse(readFileSync(prefs, 'utf8')) as { trustedRoots?: string[] }).trustedRoots;

/** The frames of a watch stream, as `[event, path]`. */
async function watch(app: ReturnType<typeof createApp>, path = file) {
  const res = await app.request(`http://localhost/api/watch?path=${encodeURIComponent(path)}`);
  const stream = follow(res);
  await stream.waitFor(() => stream.count('connected') === 1);
  // The watcher of some systems reports nothing for its first moments.
  await new Promise((r) => setTimeout(r, 300));
  return stream;
}

function follow(res: Response) {
  expect(res.status).toBe(200);
  const frames: { event: string; path?: string; content?: string; reason?: string }[] = [];
  const reader = res.body!.getReader();
  streams.push(() => void reader.cancel().catch(() => {}));
  void (async () => {
    const decoder = new TextDecoder();
    let text = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      text += decoder.decode(value, { stream: true });
      const parts = text.split('\n\n');
      text = parts.pop()!;
      for (const part of parts) {
        const event = /^event: (.*)$/m.exec(part)?.[1] ?? '';
        const data = part.replace(/^event: .*\n/, '').replace(/^data: /gm, '');
        frames.push({ ...(JSON.parse(data) as object), event });
      }
    }
  })().catch(() => {});
  const count = (event: string) => frames.filter((f) => f.event === event).length;
  const waitFor = (ready: () => boolean) =>
    vi.waitFor(() => expect(ready(), JSON.stringify(frames)).toBe(true), { timeout: 8000 });
  return { frames, count, waitFor };
}

describe('trusted folders in Settings', () => {
  it('lists them, and refuses everything in one that was removed, at once', async () => {
    const server = start([docs, home]);
    const listed = (await server.get('/api/trusted-folders')).body.folders as TrustedFolder[];
    expect(listed).toEqual([
      { path: docs, state: 'ok' },
      { path: home, state: 'ok', home: true },
    ]);
    const { rev } = (await server.read()).body;
    const browse = `/api/browse?dir=${encodeURIComponent(docs)}`;
    expect((await server.get(browse)).status).toBe(200);

    expect((await server.remove(docs)).body).toEqual({
      folders: [{ path: home, state: 'ok', home: true }],
    });
    expect(saved()).toEqual([home]);
    const refusal = { error: 'Access denied: path outside allowed directories' };
    expect(await server.read()).toEqual({ status: 403, body: refusal });
    expect((await server.get(browse)).status).toBe(403);
    expect(
      await server.put('/api/file', { path: file, content: 'mine\n', expectedRev: rev }),
    ).toEqual({ status: 403, body: refusal });
    expect((await server.post('/api/files/trash', { path: file })).status).toBe(403);
    expect(readFileSync(file, 'utf8')).toBe('one\n');
  });

  it('refuses a save that was waiting for its turn when the folder was removed', async () => {
    const server = start([docs]);
    const { rev } = (await server.read()).body;
    const put = (content: string, expectedRev: unknown) =>
      server.put('/api/file', { path: file, content, expectedRev });
    const removal = server.remove(docs);
    const saves = [put('two\n', rev), put('three\n', rev), put('four\n', rev)];
    await removal;
    const late = await Promise.all(saves);
    // However they fell, nothing was written once the removal had its answer.
    const text = readFileSync(file, 'utf8');
    await new Promise((r) => setTimeout(r, 100));
    expect(readFileSync(file, 'utf8')).toBe(text);
    expect(late.every(({ status }) => [200, 403, 409].includes(status))).toBe(true);
  });

  it('answers no read that was waiting for its turn when the folder was removed', async () => {
    const server = start([docs]);
    let free!: () => void;
    const held = new Promise<void>((done) => (free = done));
    let holding!: () => void;
    const taken = new Promise<void>((done) => (holding = done));
    // Another server is changing the file: a save waits for it, and the read behind it.
    const other = createDocumentLock(home)(fileLockKey(file, 'linux'), async () => {
      holding();
      await held;
    });
    await taken;
    const save = server.put('/api/file', { path: file, content: 'two\n' });
    await new Promise((r) => setTimeout(r, 50));
    const read = server.read();
    await new Promise((r) => setTimeout(r, 50));
    await server.remove(docs);
    free();
    await other;
    expect((await save).status).toBe(403);
    expect((await read).status).toBe(403);
    expect(readFileSync(file, 'utf8')).toBe('one\n');
  });

  it('neither saves nor answers when the folder is removed between the check and the act', async () => {
    const server = start([docs]);
    const { rev } = (await server.read()).body;
    const put = (content: string, expectedRev: unknown) =>
      server.put('/api/file', { path: file, content, expectedRev });

    afterRead.run = () => server.remove(docs);
    expect((await put('two\n', rev)).status).toBe(403);
    expect(afterRead.run).toBeNull();
    expect(readFileSync(file, 'utf8')).toBe('one\n');

    await server.post('/api/pick-folder');
    afterRead.run = () => server.remove(docs);
    expect((await server.read()).status).toBe(403);
    expect(afterRead.run).toBeNull();

    // A refused save says what the file holds now, but not then.
    await server.post('/api/pick-folder');
    afterRead.run = () => server.remove(docs);
    const late = await put('two\n', 'another');
    expect(late).toEqual({
      status: 403,
      body: { error: 'Access denied: path outside allowed directories' },
    });
  });

  it('gives out no picture and changes no file once the folder is removed meanwhile', async () => {
    const trash = vi.fn(async () => {});
    const links: { fail: (() => unknown) | null } = { fail: null };
    const linkImpl = async (src: string, dst: string) => {
      if (!links.fail) return link(src, dst);
      await links.fail();
      throw Object.assign(new Error('EPERM: simulated'), { code: 'EPERM' });
    };
    const server = start([docs], { fileActionSeams: { trash, linkImpl } });
    const picture = join(docs, 'map.png');
    writeFileSync(picture, 'secret');
    const names = () => readdirSync(docs).sort();
    const before = names();
    /** Asks, with the folder removed after the last look at `path` before the act. */
    const removedAt = async (path: string, ask: () => Promise<{ status: number }>) => {
      afterLook.path = path;
      afterLook.run = () => server.remove(docs);
      expect((await ask()).status).toBe(403);
      expect(afterLook.run).toBeNull();
      await server.post('/api/pick-folder');
    };
    const act = (action: string, body = {}) => server.post(`/api/files/${action}`, body);
    const asset = `/api/asset?path=${encodeURIComponent(picture)}`;
    await removedAt(picture, async () => server.app.request(`http://localhost${asset}`));
    // The first look is at the file as named, the second one under the lock.
    const atLook = (n: number, ask: () => Promise<{ status: number }>) =>
      removedAt(file, () => {
        const { run } = afterLook;
        let left = n - 1;
        const wait = async () => {
          afterLook.run = --left > 0 ? wait : run;
        };
        if (left > 0) afterLook.run = wait;
        return ask();
      });
    await atLook(2, () => act('trash', { path: file }));
    await atLook(2, () => act('duplicate', { path: file }));
    const renameIt = () => act('rename', { path: file, name: 'plan' });
    await atLook(2, renameIt);
    // Under its new name already, the old one is still kept.
    await atLook(3, renameIt);
    // Without hard links: before the new name is claimed, and after.
    const renamed = join(docs, 'plan.md');
    links.fail = () => server.remove(docs);
    let claimed = false;
    afterLook.path = renamed;
    afterLook.run = async () => {
      claimed = true;
    };
    expect((await renameIt()).status).toBe(403);
    expect(claimed).toBe(false);
    await server.post('/api/pick-folder');
    links.fail = () => undefined;
    await removedAt(renamed, renameIt);
    // Copied text is not kept either.
    await atLook(1, () => server.post('/api/baselines', { filePaths: [file] }));
    expect((await server.get('/api/baselines')).body).toEqual({ baselines: [] });
    expect(trash).not.toHaveBeenCalled();
    expect(names()).toEqual(before);
  });

  it('keeps the words typed on a file whose folder was removed until it is allowed', async () => {
    const server = start([docs]);
    await server.remove(docs);
    const draft = {
      id: 'draft:a',
      commentId: 'c-a',
      file,
      author: 'Sam',
      text: 'Which week?',
      prefillPristine: false,
      failed: false,
      selection: { text: 'one', contextBefore: '', contextAfter: '', offset: 0 },
      underDiff: false,
      docHash: 'h',
      rev: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    const sent = await server.put('/api/comment-drafts/draft:a', { ...draft, basedOn: [] });
    expect(sent.body.applied).toBe(true);
    const drafts = async () =>
      (await server.get(`/api/comment-drafts?path=${encodeURIComponent(file)}`)).body;
    expect(await drafts()).toEqual({ drafts: [], skipped: [file] });
    await server.post('/api/pick-folder');
    expect(await drafts()).toEqual({ drafts: [draft], skipped: [] });
    // Nor when it is removed while they are read.
    afterLook.path = join(home, '.md-redline', 'drafts.json');
    afterLook.run = () => server.remove(docs);
    expect(await drafts()).toEqual({ drafts: [], skipped: [file] });
  });

  it('tells a page that opens its stream meanwhile, and follows the file once allowed', async () => {
    const server = start([]);
    const res = await server.app.request(
      `http://localhost/api/watch?path=${encodeURIComponent(file)}`,
    );
    const { frames, waitFor } = follow(res);
    await waitFor(() => frames.length === 1);
    expect(frames).toEqual([{ event: 'error', path: file, reason: 'access_denied' }]);
    await server.post('/api/pick-folder');
    await waitFor(() => frames.length === 2);
    expect(frames[1]).toEqual({ event: 'connected', path: file });
  }, 20_000);

  it('tells a page that has the file by the name of a link once its real folder is allowed', async () => {
    const link = join(base, 'link');
    symlinkSync(docs, link);
    const named = join(link, 'spec.md');
    const server = start([]);
    const res = await server.app.request(
      `http://localhost/api/watch?path=${encodeURIComponent(named)}`,
    );
    const { frames, waitFor } = follow(res);
    await waitFor(() => frames.length === 1);
    expect(frames).toEqual([{ event: 'error', path: named, reason: 'access_denied' }]);
    // Another folder does not help, and is no reason to say so.
    picked = cwd;
    await server.post('/api/pick-folder');
    await new Promise((r) => setTimeout(r, 1500));
    expect(frames).toHaveLength(1);
    picked = docs;
    await server.post('/api/pick-folder');
    await waitFor(() => frames.length === 2);
    expect(frames[1]).toEqual({ event: 'connected', path: named });

    // One that asks again only then, among others, is answered by the names it has.
    const other = join(docs, 'other.md');
    writeFileSync(other, 'other\n');
    const query = [named, other].map((path) => `path=${encodeURIComponent(path)}`).join('&');
    const again = follow(await server.app.request(`http://localhost/api/watch?${query}`));
    await again.waitFor(() => again.frames.length === 2);
    // In the order they are found.
    expect(again.frames.map((f) => [f.event, f.path]).sort()).toEqual(
      [
        ['connected', named],
        ['connected', other],
      ].sort(),
    );
  }, 20_000);

  it('stops following a file in a removed folder, and follows it again once allowed', async () => {
    const server = start([docs]);
    const { frames, count, waitFor } = await watch(server.app);
    await server.remove(docs);
    writeFileSync(file, 'secret\n');
    await new Promise((r) => setTimeout(r, 1500));
    // Not gone, and what it says now is not for this page.
    expect(frames.slice(1)).toEqual([{ event: 'error', path: file, reason: 'access_denied' }]);

    expect((await server.post('/api/pick-folder')).body).toEqual({ path: docs });
    await waitFor(() => count('connected') === 2);
    await new Promise((r) => setTimeout(r, 300));
    writeFileSync(file, 'open again\n');
    await waitFor(() => frames.some((f) => f.content === 'open again\n'));
  }, 20_000);

  it('does not follow a deleted file that is back while its folder is removed', async () => {
    const server = start([docs]);
    const { count, waitFor } = await watch(server.app);
    rmSync(file);
    await waitFor(() => count('error') === 1);
    afterLook.path = file;
    afterLook.run = () => server.remove(docs);
    writeFileSync(file, 'back\n');
    await vi.waitFor(() => expect(afterLook.run).toBeNull(), 4000);
    await new Promise((r) => setTimeout(r, 300));
    expect(count('connected')).toBe(1);
    await server.post('/api/pick-folder');
    await waitFor(() => count('connected') === 2);
  }, 20_000);

  it('does not follow a watched path to a folder outside', async () => {
    const outside = join(base, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'spec.md'), 'secret\n');
    const server = start([docs]);
    const { frames } = await watch(server.app);
    await rename(docs, join(base, 'docs-was'));
    symlinkSync(outside, docs);
    writeFileSync(join(outside, 'spec.md'), 'secret two\n');
    // The watcher still holds the old file: a write there makes it look again.
    writeFileSync(join(base, 'docs-was', 'spec.md'), 'one more\n');
    await new Promise((r) => setTimeout(r, 1800));
    expect(frames.filter((f) => f.content?.includes('secret'))).toEqual([]);
  }, 20_000);

  it('gives a folder another stamp when other folders above it can be opened', async () => {
    const inner = join(docs, 'inner');
    mkdirSync(inner);
    const server = start([inner, docs, home]);
    const stamp = async () =>
      ((await server.post('/api/browse/stamps', { dirs: [inner] })).body.stamps as object)[
        inner as never
      ] as string;
    const before = await stamp();
    expect(before).toBeTruthy();
    // As many folders as before, but not the same ones.
    await server.remove(docs);
    picked = cwd;
    await server.post('/api/pick-folder');
    expect(await stamp()).not.toBe(before);
  });

  it('says so when a picked folder is allowed but could not be saved', async () => {
    const server = start([]);
    rmSync(prefs);
    // Nothing can be read or written there now.
    mkdirSync(prefs);
    expect((await server.post('/api/pick-folder')).body).toEqual({ path: docs, saved: false });
    expect((await server.read()).status).toBe(200);
    picked = file;
    expect((await server.post('/api/pick-file')).body).toEqual({ path: file, saved: false });
    expect((await server.get('/api/trusted-folders')).body.folders).toEqual([
      { path: docs, state: 'ok', unsaved: true },
    ]);
    expect((await server.remove(docs)).body).toEqual({ folders: [] });
    expect((await server.read()).status).toBe(403);
  });

  it('answers a removal it could not save with an error, and still opens the folder', async () => {
    const server = start([docs]);
    rmSync(prefs);
    mkdirSync(prefs);
    expect(await server.remove(docs)).toEqual({
      status: 500,
      body: { error: 'Could not remove the folder' },
    });
    expect((await server.read()).status).toBe(200);
    expect((await server.post('/api/trusted-folders/remove', {})).status).toBe(400);
  });
});
