import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { createApp } from './index';
import { favoriteFilesPath } from './favorite-files';

type AppInstance = ReturnType<typeof createApp>;

let app: AppInstance;
let cwdRoot: string;
let home: string;
let externalDir: string;
let rootFile: string;
let externalFile: string;
let linkFile: string;
let txtFile: string;
let homeFile: string;
let mdToTxtLink: string;
let txtToMdLink: string;

async function call(path: string, init?: RequestInit) {
  const response = await app.request(`http://localhost${path}`, init);
  const text = await response.text();
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(text);
  } catch {
    // non-JSON error body
  }
  return { status: response.status, body };
}

const post = (body: unknown, type = 'application/json') =>
  call('/api/favorite-files', {
    method: 'POST',
    headers: { 'content-type': type },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

beforeAll(async () => {
  cwdRoot = await realpath(await mkdtemp(join(tmpdir(), 'mdr-favorites-cwd-')));
  home = await realpath(await mkdtemp(join(tmpdir(), 'mdr-favorites-home-')));
  externalDir = await realpath(await mkdtemp(join(tmpdir(), 'mdr-favorites-ext-')));
  await mkdir(join(cwdRoot, 'docs'));
  rootFile = join(cwdRoot, 'root.md');
  txtFile = join(cwdRoot, 'notes.txt');
  externalFile = join(externalDir, 'outside.md');
  linkFile = join(cwdRoot, 'docs', 'link.md');
  await writeFile(rootFile, '# Root\n');
  await writeFile(txtFile, 'text');
  await writeFile(externalFile, '# Outside\n');
  await symlink(rootFile, linkFile);
  homeFile = join(home, 'home-note.md');
  await writeFile(homeFile, '# Home\n');
  mdToTxtLink = join(cwdRoot, 'fake.md');
  txtToMdLink = join(cwdRoot, 'doc.txt');
  await symlink(txtFile, mdToTxtLink);
  await symlink(rootFile, txtToMdLink);
  app = createApp({
    cwd: cwdRoot,
    homeDir: home,
    platformName: 'linux',
    defaultTrustHome: true,
  });
});

afterAll(async () => {
  for (const d of [cwdRoot, home, externalDir]) await rm(d, { recursive: true, force: true });
});

beforeEach(async () => {
  await rm(favoriteFilesPath(home), { force: true });
});

describe('/api/favorite-files', () => {
  it('GET answers an empty list, then the stored paths', async () => {
    expect(await call('/api/favorite-files')).toEqual({ status: 200, body: { paths: [] } });
    await post({ op: 'add', path: rootFile });
    expect((await call('/api/favorite-files')).body).toEqual({ paths: [rootFile] });
  });

  it('adds an existing markdown file under its canonical path', async () => {
    const res = await post({ op: 'add', path: rootFile });
    expect(res).toEqual({
      status: 200,
      body: { paths: [rootFile], path: rootFile, changed: true },
    });
  });

  it('says whether an add or a remove changed the list', async () => {
    expect((await post({ op: 'add', path: rootFile })).body.changed).toBe(true);
    // Already in: moved to the front, membership unchanged.
    expect((await post({ op: 'add', path: rootFile })).body.changed).toBe(false);
    expect((await post({ op: 'remove', path: rootFile })).body.changed).toBe(true);
    expect((await post({ op: 'remove', path: rootFile })).body.changed).toBe(false);
  });

  it('adding through a symlink stores the target path', async () => {
    const res = await post({ op: 'add', path: linkFile });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ paths: [rootFile], path: rootFile, changed: true });
  });

  it('a ~/ path under the app home adds the canonical absolute path', async () => {
    const res = await post({ op: 'add', path: '~/home-note.md' });
    expect(res).toEqual({
      status: 200,
      body: { paths: [homeFile], path: homeFile, changed: true },
    });
  });

  it('a relative path resolves against the server folder instead of a 400', async () => {
    const res = await post({ op: 'add', path: 'docs/link.md' });
    expect(res).toEqual({
      status: 200,
      body: { paths: [rootFile], path: rootFile, changed: true },
    });
    expect((await post({ op: 'add', path: 'root.md' })).body.path).toBe(rootFile);
  });

  it('refuses a .md symlink that points at a .txt file', async () => {
    const res = await post({ op: 'add', path: mdToTxtLink });
    expect(res.status).toBe(400);
    expect((await call('/api/favorite-files')).body).toEqual({ paths: [] });
  });

  it('adds a .txt symlink that points at a .md file under the .md path', async () => {
    const res = await post({ op: 'add', path: txtToMdLink });
    expect(res).toEqual({
      status: 200,
      body: { paths: [rootFile], path: rootFile, changed: true },
    });
  });

  it('remove sent with a symlink path removes the canonical favorite', async () => {
    await post({ op: 'add', path: rootFile });
    const res = await post({ op: 'remove', path: linkFile });
    expect(res).toEqual({ status: 200, body: { paths: [], path: rootFile, changed: true } });
  });

  it('remove of a path that now leads to another favorite leaves that favorite alone', async () => {
    const a = join(cwdRoot, 'swap-a.md');
    const b = join(cwdRoot, 'swap-b.md');
    await writeFile(a, '# A\n');
    await writeFile(b, '# B\n');
    await post({ op: 'add', path: b });
    await post({ op: 'add', path: a });
    // a.md is replaced outside the app by a link to b.md.
    await rm(a);
    await symlink(b, a);
    const res = await post({ op: 'remove', path: a });
    expect(res.status).toBe(200);
    expect((res.body as { paths: string[] }).paths).toEqual([b]);
    // It answers the entry it took out, so an Undo puts back a.md, not b.md.
    expect((res.body as { path: string }).path).toBe(a);
    await post({ op: 'remove', path: b });
  });

  it('409 when adding a favorite when the list is full, leaving the list as it was', async () => {
    const file = join(home, '.md-redline', 'favorite-files.json');
    await mkdir(join(home, '.md-redline'), { recursive: true });
    const seeded = Array.from({ length: 100 }, (_, i) => `/elsewhere/${i}.md`);
    await writeFile(file, JSON.stringify({ version: 1, paths: seeded }));
    try {
      const res = await post({ op: 'add', path: rootFile });
      expect(res.status).toBe(409);
      expect(JSON.parse(await readFile(file, 'utf-8')).paths).toEqual(seeded);
    } finally {
      await rm(file, { force: true });
    }
  });

  it('remove answers the path as given when it no longer resolves', async () => {
    const gone = join(cwdRoot, 'gone.md');
    expect((await post({ op: 'remove', path: gone })).body).toEqual({
      paths: [],
      path: gone,
      changed: false,
    });
  });

  it.each([
    ['bad op', { op: 'toggle', path: '/x.md' }],
    ['missing op', { path: '/x.md' }],
    ['missing path', { op: 'add' }],
    ['non-string path', { op: 'add', path: 5 }],
    ['remove non-string path', { op: 'remove', path: null }],
    ['non-markdown extension', { op: 'add', path: txtFile }],
    ['NUL in path', { op: 'add', path: `${rootFile}\0.md` }],
    ['over-long path', { op: 'add', path: `/${'a'.repeat(4100)}.md` }],
    ['array body', ['favorite']],
  ])('400 for %s', async (_name, body) => {
    expect((await post(body)).status).toBe(400);
  });

  it('400 for a body that is not JSON', async () => {
    expect((await post('{nope')).status).toBe(400);
  });

  it('403 for a file outside the allowed roots, and adding a favorite grants no read access', async () => {
    const res = await post({ op: 'add', path: externalFile });
    expect(res.status).toBe(403);
    expect((await call('/api/favorite-files')).body).toEqual({ paths: [] });
    const read = await call(`/api/file?path=${encodeURIComponent(externalFile)}`);
    expect(read.status).toBe(403);
  });

  it('404 for a missing file', async () => {
    const res = await post({ op: 'add', path: join(cwdRoot, 'gone.md') });
    expect(res.status).toBe(404);
  });

  it('404 for a directory named like a markdown file', async () => {
    const dir = join(cwdRoot, 'dir.md');
    await mkdir(dir);
    expect((await post({ op: 'add', path: dir })).status).toBe(404);
  });

  it('remove works for a path that does not exist and for one outside the roots', async () => {
    await mkdir(join(home, '.md-redline'), { recursive: true });
    const gone = join(cwdRoot, 'gone.md');
    await writeFile(
      favoriteFilesPath(home),
      JSON.stringify({ version: 1, paths: [gone, externalFile, rootFile] }),
    );
    expect((await post({ op: 'remove', path: gone })).body).toEqual({
      paths: [externalFile, rootFile],
      path: gone,
      changed: true,
    });
    expect((await post({ op: 'remove', path: externalFile })).body).toEqual({
      paths: [rootFile],
      path: externalFile,
      changed: true,
    });
  });

  it('415 without a JSON content type', async () => {
    const res = await post(JSON.stringify({ op: 'add', path: rootFile }), 'text/plain');
    expect(res.status).toBe(415);
  });
});

describe('/api/preferences and favorites', () => {
  it('a preferences write with favoriteFiles neither creates nor changes favorite-files.json', async () => {
    const put = (body: unknown) =>
      call('/api/preferences', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    await put({ favoriteFiles: [rootFile] });
    await expect(stat(favoriteFilesPath(home))).rejects.toMatchObject({ code: 'ENOENT' });

    await post({ op: 'add', path: rootFile });
    const before = await readFile(favoriteFilesPath(home), 'utf-8');
    await put({ favoriteFiles: ['/other.md'] });
    expect(await readFile(favoriteFilesPath(home), 'utf-8')).toBe(before);
    expect((await call('/api/favorite-files')).body).toEqual({ paths: [rootFile] });
  });
});
