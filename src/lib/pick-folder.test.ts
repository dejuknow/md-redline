import { describe, it, expect, vi, afterEach } from 'vitest';
import { classifyTypedPath, requestFolderPick } from './pick-folder';

function stub(status: number, body: unknown = {}) {
  const fetchMock = vi.fn<(url: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
    async () => new Response(JSON.stringify(body), { status }),
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => vi.unstubAllGlobals());

describe('requestFolderPick', () => {
  it('reports a picked folder', async () => {
    stub(200, { path: '/x/y' });
    expect(await requestFolderPick('open')).toEqual({ kind: 'picked', path: '/x/y', saved: true });
  });

  it('says when the folder is trusted only until md-redline stops', async () => {
    stub(200, { path: '/x/y', saved: false });
    expect(await requestFolderPick('allow')).toEqual({
      kind: 'picked',
      path: '/x/y',
      saved: false,
    });
  });

  it('reports a cancel only for { cancelled: true }', async () => {
    stub(200, { cancelled: true });
    expect(await requestFolderPick('open')).toEqual({ kind: 'cancelled' });
  });

  it('reads a malformed 200 as a failure', async () => {
    stub(200, {});
    expect(await requestFolderPick('open')).toEqual({ kind: 'failed' });
    stub(200, { path: '' });
    expect(await requestFolderPick('open')).toEqual({ kind: 'failed' });
  });

  it('passes the server message through for a 409 only', async () => {
    stub(409, { error: 'Too many trusted folders' });
    expect(await requestFolderPick('allow')).toEqual({
      kind: 'failed',
      message: 'Too many trusted folders',
    });
    stub(500, { error: 'Could not open the folder picker' });
    expect(await requestFolderPick('allow')).toEqual({ kind: 'failed', message: undefined });
    stub(400, { error: 'No folder selected' });
    expect(await requestFolderPick('allow')).toEqual({ kind: 'failed', message: undefined });
  });

  it('reads a thrown fetch as a failure', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('down');
      }),
    );
    expect(await requestFolderPick('open')).toEqual({ kind: 'failed' });
  });

  it('posts JSON with the purpose and an encoded defaultPath only when given', async () => {
    const m = stub(200, { path: '/a' });
    await requestFolderPick('open');
    expect(String(m.mock.calls[0][0])).toBe('/api/pick-folder?purpose=open');
    expect(m.mock.calls[0][1]).toMatchObject({
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    await requestFolderPick('allow', '/a b/c');
    expect(String(m.mock.calls[1][0])).toBe(
      '/api/pick-folder?purpose=allow&defaultPath=%2Fa+b%2Fc',
    );
  });
});

describe('classifyTypedPath', () => {
  it('calls a listable path a folder', async () => {
    stub(200, {});
    expect(await classifyTypedPath('/a/b')).toBe('folder');
  });

  it('calls a path the server says is not a directory a file', async () => {
    stub(400, { error: 'Not a directory' });
    expect(await classifyTypedPath('/a/b.md')).toBe('file');
  });

  it('falls back to the extension when the folder is refused or missing', async () => {
    stub(403);
    expect(await classifyTypedPath('/a/x.md')).toBe('file');
    stub(403);
    expect(await classifyTypedPath('/a/x')).toBe('folder');
    stub(404);
    expect(await classifyTypedPath('/a/notes.md')).toBe('file');
    stub(500);
    expect(await classifyTypedPath('/a/dir')).toBe('folder');
  });

  it('splits a refused path the way the server host does', async () => {
    // On a POSIX host `report\\.md` is one file name with the extension .md.
    stub(403);
    expect(await classifyTypedPath('/a/report\\.md', undefined, 'linux')).toBe('file');
    stub(404);
    expect(await classifyTypedPath('/a/report\\.md', undefined, 'darwin')).toBe('file');
    // On Windows, or before the host is known, the backslash separates.
    stub(403);
    expect(await classifyTypedPath('/a/report\\.md', undefined, 'win32')).toBe('folder');
    stub(403);
    expect(await classifyTypedPath('/a/report\\.md')).toBe('folder');
  });

  it('sends the raw string encoded and unchanged', async () => {
    const m = stub(200);
    await classifyTypedPath('C:\\');
    await classifyTypedPath('/a\\b/c');
    expect(String(m.mock.calls[0][0])).toBe(`/api/browse?dir=${encodeURIComponent('C:\\')}`);
    expect(String(m.mock.calls[1][0])).toBe(`/api/browse?dir=${encodeURIComponent('/a\\b/c')}`);
  });
});
