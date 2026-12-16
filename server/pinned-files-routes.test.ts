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
  app = createApp({ cwd: cwdRoot, homeDir: home, platformName: 'linux' });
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
    expect(res).toEqual({ status: 200, body: { paths: [rootFile] } });
  });

  it('pinning through a symlink stores the target path', async () => {
    const res = await post({ op: 'pin', path: linkFile });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ paths: [rootFile] });
  });

  it.each([
    ['bad op', { op: 'toggle', path: '/x.md' }],
    ['missing op', { path: '/x.md' }],
    ['missing path', { op: 'pin' }],
    ['non-string path', { op: 'pin', path: 5 }],
    ['unpin non-string path', { op: 'unpin', path: null }],
    ['relative path', { op: 'pin', path: 'docs/a.md' }],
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
    });
    expect((await post({ op: 'unpin', path: externalFile })).body).toEqual({ paths: [rootFile] });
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
