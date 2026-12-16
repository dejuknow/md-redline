import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { createApp } from './index';
import { pinnedFilesPath } from './pinned-files';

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
  call('/api/pinned-files', {
    method: 'POST',
    headers: { 'content-type': type },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

beforeAll(async () => {
  cwdRoot = await realpath(await mkdtemp(join(tmpdir(), 'mdr-pins-cwd-')));
  home = await realpath(await mkdtemp(join(tmpdir(), 'mdr-pins-home-')));
  externalDir = await realpath(await mkdtemp(join(tmpdir(), 'mdr-pins-ext-')));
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
  await rm(pinnedFilesPath(home), { force: true });
});

describe('/api/pinned-files', () => {
  it('GET answers an empty list, then the stored paths', async () => {
    expect(await call('/api/pinned-files')).toEqual({ status: 200, body: { paths: [] } });
    await post({ op: 'pin', path: rootFile });
    expect((await call('/api/pinned-files')).body).toEqual({ paths: [rootFile] });
  });

  it('pins an existing markdown file under its canonical path', async () => {
    const res = await post({ op: 'pin', path: rootFile });
    expect(res).toEqual({ status: 200, body: { paths: [rootFile], path: rootFile } });
  });

  it('pinning through a symlink stores the target path', async () => {
    const res = await post({ op: 'pin', path: linkFile });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ paths: [rootFile], path: rootFile });
  });

  it('a ~/ path under the app home pins the canonical absolute path', async () => {
    const res = await post({ op: 'pin', path: '~/home-note.md' });
    expect(res).toEqual({ status: 200, body: { paths: [homeFile], path: homeFile } });
  });

  it('a relative path resolves against the server folder instead of a 400', async () => {
    const res = await post({ op: 'pin', path: 'docs/link.md' });
    expect(res).toEqual({ status: 200, body: { paths: [rootFile], path: rootFile } });
    expect((await post({ op: 'pin', path: 'root.md' })).body.path).toBe(rootFile);
  });

  it('refuses a .md symlink that points at a .txt file', async () => {
    const res = await post({ op: 'pin', path: mdToTxtLink });
    expect(res.status).toBe(400);
    expect((await call('/api/pinned-files')).body).toEqual({ paths: [] });
  });

  it('pins a .txt symlink that points at a .md file under the .md path', async () => {
    const res = await post({ op: 'pin', path: txtToMdLink });
    expect(res).toEqual({ status: 200, body: { paths: [rootFile], path: rootFile } });
  });

  it('unpin sent with a symlink path removes the canonical pin', async () => {
    await post({ op: 'pin', path: rootFile });
    const res = await post({ op: 'unpin', path: linkFile });
    expect(res).toEqual({ status: 200, body: { paths: [], path: rootFile } });
  });

  it('unpin of a path that now leads to another pinned file leaves that pin alone', async () => {
    const a = join(cwdRoot, 'swap-a.md');
    const b = join(cwdRoot, 'swap-b.md');
    await writeFile(a, '# A\n');
    await writeFile(b, '# B\n');
    await post({ op: 'pin', path: b });
    await post({ op: 'pin', path: a });
    // a.md is replaced outside the app by a link to b.md.
    await rm(a);
    await symlink(b, a);
    const res = await post({ op: 'unpin', path: a });
    expect(res.status).toBe(200);
    expect((res.body as { paths: string[] }).paths).toEqual([b]);
    await post({ op: 'unpin', path: b });
  });

  it('409 for a new pin when the list is full, leaving the list as it was', async () => {
    const file = join(home, '.md-redline', 'pinned-files.json');
    await mkdir(join(home, '.md-redline'), { recursive: true });
    const seeded = Array.from({ length: 100 }, (_, i) => `/elsewhere/${i}.md`);
    await writeFile(file, JSON.stringify({ version: 1, paths: seeded }));
    try {
      const res = await post({ op: 'pin', path: rootFile });
      expect(res.status).toBe(409);
      expect(JSON.parse(await readFile(file, 'utf-8')).paths).toEqual(seeded);
    } finally {
      await rm(file, { force: true });
    }
  });

  it('unpin answers the path as given when it no longer resolves', async () => {
    const gone = join(cwdRoot, 'gone.md');
    expect((await post({ op: 'unpin', path: gone })).body).toEqual({ paths: [], path: gone });
  });

  it.each([
    ['bad op', { op: 'toggle', path: '/x.md' }],
    ['missing op', { path: '/x.md' }],
    ['missing path', { op: 'pin' }],
    ['non-string path', { op: 'pin', path: 5 }],
    ['unpin non-string path', { op: 'unpin', path: null }],
    ['non-markdown extension', { op: 'pin', path: txtFile }],
    ['NUL in path', { op: 'pin', path: `${rootFile}\0.md` }],
    ['over-long path', { op: 'pin', path: `/${'a'.repeat(4100)}.md` }],
    ['array body', ['pin']],
  ])('400 for %s', async (_name, body) => {
    expect((await post(body)).status).toBe(400);
  });

  it('400 for a body that is not JSON', async () => {
    expect((await post('{nope')).status).toBe(400);
  });

  it('403 for a file outside the allowed roots, and pinning grants no read access', async () => {
    const res = await post({ op: 'pin', path: externalFile });
    expect(res.status).toBe(403);
    expect((await call('/api/pinned-files')).body).toEqual({ paths: [] });
    const read = await call(`/api/file?path=${encodeURIComponent(externalFile)}`);
    expect(read.status).toBe(403);
  });

  it('404 for a missing file', async () => {
    const res = await post({ op: 'pin', path: join(cwdRoot, 'gone.md') });
    expect(res.status).toBe(404);
  });

  it('404 for a directory named like a markdown file', async () => {
    const dir = join(cwdRoot, 'dir.md');
    await mkdir(dir);
    expect((await post({ op: 'pin', path: dir })).status).toBe(404);
  });

  it('unpin works for a path that does not exist and for one outside the roots', async () => {
    await mkdir(join(home, '.md-redline'), { recursive: true });
    const gone = join(cwdRoot, 'gone.md');
    await writeFile(
      pinnedFilesPath(home),
      JSON.stringify({ version: 1, paths: [gone, externalFile, rootFile] }),
    );
    expect((await post({ op: 'unpin', path: gone })).body).toEqual({
      paths: [externalFile, rootFile],
      path: gone,
    });
    expect((await post({ op: 'unpin', path: externalFile })).body).toEqual({
      paths: [rootFile],
      path: externalFile,
    });
  });

  it('415 without a JSON content type', async () => {
    const res = await post(JSON.stringify({ op: 'pin', path: rootFile }), 'text/plain');
    expect(res.status).toBe(415);
  });
});

describe('/api/preferences and pinned files', () => {
  it('a preferences write with pinnedFiles neither creates nor changes pinned-files.json', async () => {
    const put = (body: unknown) =>
      call('/api/preferences', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    await put({ pinnedFiles: [rootFile] });
    await expect(stat(pinnedFilesPath(home))).rejects.toMatchObject({ code: 'ENOENT' });

    await post({ op: 'pin', path: rootFile });
    const before = await readFile(pinnedFilesPath(home), 'utf-8');
    await put({ pinnedFiles: ['/other.md'] });
    expect(await readFile(pinnedFilesPath(home), 'utf-8')).toBe(before);
    expect((await call('/api/pinned-files')).body).toEqual({ paths: [rootFile] });
  });
});
