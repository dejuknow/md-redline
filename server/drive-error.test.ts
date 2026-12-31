// A drive that answers with an error says nothing about whether a file may be read,
// so a file on it is not refused: that would ask for a folder the reader has allowed (#581).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { createAppFull } from './index';

/** Every call of `kinds` on what is under a folder named "failing" fails with `code`. */
const drive = vi.hoisted(() => ({
  code: '',
  kinds: [] as string[],
  check(kind: string, path: unknown) {
    if (!drive.code || !drive.kinds.includes(kind) || !String(path).includes('failing')) return;
    throw Object.assign(new Error(`${drive.code}: simulated`), { code: drive.code });
  },
}));
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  const failing =
    <A extends [unknown, ...unknown[]], R>(kind: string, call: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      drive.check(kind, args[0]);
      return call(...args);
    };
  return {
    ...actual,
    realpath: failing('realpath', actual.realpath as (path: string) => Promise<string>),
    open: failing('open', actual.open),
    stat: failing('stat', actual.stat),
  };
});

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  const watch = (...args: Parameters<typeof actual.watch>) => {
    drive.check('watch', args[0]);
    return actual.watch(...args);
  };
  return { ...actual, watch };
});

const cleanups: (() => Promise<unknown> | void)[] = [];
afterEach(async () => {
  drive.code = '';
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

const GAVE_AN_ERROR = 'The drive gave an error. Check that it is connected, then try again.';

async function setup() {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  drive.kinds = ['realpath', 'open', 'stat', 'watch'];
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mdr-fault-')));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const [trusted, home] = [join(root, 'trusted'), join(root, 'home')];
  const file = join(trusted, 'failing', 'a.md');
  const outside = join(root, 'other', 'failing', 'b.md');
  for (const f of [file, outside]) {
    await mkdir(join(f, '..'), { recursive: true });
    await writeFile(f, 'v0\n');
  }
  await mkdir(home);
  await writeFile(
    join(home, '.md-redline.json'),
    JSON.stringify({ settings: { enableEditMode: true } }),
  );
  const start = () => {
    const server = createAppFull({ cwd: trusted, homeDir: home, platformName: 'linux' });
    cleanups.push(() => server.reviewSessions.dispose());
    return server;
  };
  const server = start();
  const get = async (route: string, path: string) => {
    const res = await server.app.request(`${route}=${encodeURIComponent(path)}`);
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const send = async (method: string, route: string, body: object) => {
    const res = await server.app.request(route, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  /** What a page's stream on `path` has said so far. */
  const watch = async (path: string) => {
    const page = new AbortController();
    cleanups.push(() => page.abort());
    const url = `http://localhost/api/watch?path=${encodeURIComponent(path)}`;
    const response = await server.app.request(new Request(url, { signal: page.signal }));
    const seen = { text: '' };
    void response
      .body!.pipeTo(
        new WritableStream({
          write(chunk) {
            seen.text += new TextDecoder().decode(chunk);
          },
        }),
      )
      .catch(() => {});
    return seen;
  };
  return { ...server, trusted, file, outside, start, get, send, watch };
}

describe('a file on a drive that gives errors', () => {
  it.each(['EIO', 'ETIMEDOUT', 'UNKNOWN', 'Unknown system error -70'])(
    'is not refused, and the page is told why (%s)',
    async (code) => {
      const { file, get } = await setup();
      drive.code = code;
      const said = { status: 503, body: { error: GAVE_AN_ERROR } };
      expect(await get('/api/file?path', file)).toEqual(said);
      expect(await get('/api/browse?dir', join(file, '..'))).toEqual(said);
      // Failing only once it is read.
      drive.kinds = ['open'];
      expect(await get('/api/file?path', file)).toEqual(said);
      drive.code = '';
      expect(await get('/api/file?path', file)).toMatchObject({ status: 200 });
    },
  );

  it('is refused all the same outside the trusted folders, or when it may not be read', async () => {
    const { file, outside, get } = await setup();
    const refused = { status: 403, body: { error: 'Access denied: cannot resolve path' } };
    drive.code = 'EIO';
    expect(await get('/api/file?path', outside)).toEqual(refused);
    drive.code = 'EACCES';
    expect(await get('/api/file?path', file)).toEqual(refused);
  });

  it('is not taken to be where its name says while that can be a link', async () => {
    const { file, get, send } = await setup();
    const link = join(file, '..', '..', 'failing.md');
    await writeFile(link, 'v0\n');
    // Its folder is on a drive that works.
    drive.code = 'EIO';
    drive.kinds = ['realpath'];
    expect(await get('/api/file?path', link)).toMatchObject({ status: 503 });
    expect(await send('PUT', '/api/file', { path: link, content: 'v1\n' })).toEqual({
      status: 503,
      body: { error: GAVE_AN_ERROR },
    });
    expect(await readFile(link, 'utf8')).toBe('v0\n');
  });

  it('keeps the words of a comment being written', async () => {
    const { file, get, send } = await setup();
    const draft = {
      id: 'draft:a',
      commentId: 'c-a',
      file,
      author: 'Sam',
      text: 'Which week?',
      prefillPristine: false,
      failed: false,
      selection: { text: 'v0', contextBefore: '', contextAfter: '', offset: 0 },
      underDiff: false,
      docHash: 'h',
      rev: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    drive.code = 'EIO';
    const sent = await send('PUT', '/api/comment-drafts/draft:a', { ...draft, basedOn: [] });
    expect(sent.body.applied).toBe(true);
    expect((await get('/api/comment-drafts?path', file)).body).toEqual({
      drafts: [],
      skipped: [file],
    });
    drive.code = '';
    expect((await get('/api/comment-drafts?path', file)).body).toEqual({
      drafts: [draft],
      skipped: [],
    });
  });

  it('stays in a review that is restored meanwhile', async () => {
    const { file, send, reviewSessions, start } = await setup();
    const made = await send('POST', '/api/review-sessions', { filePaths: [file] });
    const state = JSON.parse(JSON.stringify(reviewSessions.exportState()));
    reviewSessions.dispose();
    const after = start();
    drive.code = 'EIO';
    await after.restoreReviewSessions(state, { now: new Date(), savedAt: Date.now() });
    const got = await after.app.request(`/api/review-sessions/${made.body.sessionId}`);
    expect(await got.json()).toMatchObject({ filePaths: [file] });
  });

  it.each([
    ['looked up', ['realpath', 'open', 'stat', 'watch']],
    ['watched', ['stat', 'watch']],
  ])(
    'is followed again once the drive works, and not called gone or refused (failing as it is %s)',
    async (_, kinds) => {
      const { file, watch } = await setup();
      drive.code = 'EIO';
      drive.kinds = kinds;
      const seen = await watch(file);
      await new Promise((r) => setTimeout(r, 1200));
      expect(seen.text).toBe('');
      drive.code = '';
      await vi.waitFor(() => expect(seen.text).toContain('event: connected'), 4000);
    },
  );

  it('is called gone when its drive works again without it', async () => {
    const { file, watch } = await setup();
    drive.code = 'EIO';
    const seen = await watch(file);
    await rm(file);
    drive.code = '';
    await vi.waitFor(() => expect(seen.text).toContain('"reason":"file_gone","seq":'), 4000);
    // Once, and it is followed from when it is back.
    await new Promise((r) => setTimeout(r, 1200));
    expect(seen.text.match(/file_gone/g)).toHaveLength(1);
    await writeFile(file, 'v1\n');
    await vi.waitFor(() => expect(seen.text).toContain('event: connected'), 4000);
  });

  // Where a link leads is known only once its drive works.
  it.each([
    ['in a trusted folder', 200, ['realpath', 'open', 'stat', 'watch']],
    ['in a trusted folder and found before the drive fails', 200, ['stat', 'watch']],
    ['in no trusted folder', 403, ['realpath', 'open', 'stat', 'watch']],
  ])('is read again by the name of a link to it, %s', async (_, status, kinds) => {
    const { trusted, file, outside, get, watch } = await setup();
    const link = join(trusted, 'failing-link');
    // A junction on Windows, where a link to a folder needs no rights.
    await symlink(join(status === 200 ? file : outside, '..'), link, 'junction');
    const named = join(link, status === 200 ? 'a.md' : 'b.md');
    drive.code = 'EIO';
    drive.kinds = kinds;
    if (kinds.includes('open')) {
      expect(await get('/api/file?path', named)).toMatchObject({ status: 503 });
    }
    const seen = await watch(named);
    drive.code = '';
    const said = `event: connected\ndata: ${JSON.stringify({ path: named })}`;
    await vi.waitFor(() => expect(seen.text).toContain(said), 4000);
    expect(await get('/api/file?path', named)).toMatchObject({ status });
  });

  it('is not renamed or shown in its folder, for that reason', async () => {
    const { file, get, send } = await setup();
    drive.code = 'EIO';
    const said = { status: 503, body: { error: GAVE_AN_ERROR } };
    expect(await send('POST', '/api/files/rename', { path: file, name: 'b' })).toEqual(said);
    expect(await send('POST', '/api/reveal', { path: file })).toEqual(said);
    expect(await get('/api/files?dir', join(file, '..'))).toEqual(said);
  });
});
