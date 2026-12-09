import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createFileAt,
  duplicateFileAt,
  nameStemRange,
  nextUntitledName,
  normalizeNewName,
  renameFileAt,
  trashFileAt,
} from './file-actions';

function reply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('nextUntitledName', () => {
  it('starts at Untitled.md and counts up, ignoring case', () => {
    expect(nextUntitledName([])).toBe('Untitled.md');
    expect(nextUntitledName(['Untitled.md'])).toBe('Untitled 2.md');
    expect(nextUntitledName(['untitled.md', 'Untitled 2.md'])).toBe('Untitled 3.md');
  });
});

describe('nameStemRange', () => {
  it('selects the name before the Markdown extension', () => {
    expect(nameStemRange('spec.md')).toEqual([0, 4]);
    expect(nameStemRange('a.b.markdown')).toEqual([0, 3]);
    expect(nameStemRange('Notes.MD')).toEqual([0, 5]);
  });

  it('selects the whole name when there is no Markdown extension', () => {
    expect(nameStemRange('README')).toEqual([0, 6]);
    expect(nameStemRange('.md')).toEqual([0, 3]);
  });
});

describe('normalizeNewName', () => {
  it('trims and appends .md unless the name already ends in a Markdown extension', () => {
    expect(normalizeNewName('  notes ')).toBe('notes.md');
    expect(normalizeNewName('notes.md')).toBe('notes.md');
    expect(normalizeNewName('notes.MARKDOWN')).toBe('notes.MARKDOWN');
    expect(normalizeNewName('notes.txt')).toBe('notes.txt.md');
  });

  it('refuses names that are not one plain file name', () => {
    for (const bad of ['', '   ', '.', '..', 'a/b', 'a\\b', 'a\0b', 'a\nb']) {
      expect(normalizeNewName(bad)).toBeNull();
    }
  });

  it('refuses the characters Windows reserves, on every platform', () => {
    for (const ch of ['<', '>', ':', '"', '|', '?', '*']) {
      expect(normalizeNewName(`a${ch}b`)).toBeNull();
    }
  });

  it('refuses a name over 255 bytes once the extension is on', () => {
    expect(normalizeNewName('a'.repeat(252))).toBe(`${'a'.repeat(252)}.md`);
    expect(normalizeNewName('a'.repeat(253))).toBeNull();
    expect(normalizeNewName('é'.repeat(127))).toBeNull();
  });
});

describe('file action requests', () => {
  it('posts a create as JSON and returns the new path', async () => {
    const fetchMock = vi.fn().mockResolvedValue(reply(200, { path: '/d/new.md' }));
    vi.stubGlobal('fetch', fetchMock);
    const result = await createFileAt('/d', 'new');
    expect(result).toEqual({ ok: true, path: '/d/new.md' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/files/create');
    expect(init.method).toBe('POST');
    expect(init.headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(init.body)).toEqual({ dir: '/d', name: 'new' });
  });

  it('maps a 409 body to its code and message', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          reply(409, { error: 'A file named new.md already exists.', code: 'EXISTS' }),
        ),
    );
    expect(await createFileAt('/d', 'new')).toEqual({
      ok: false,
      code: 'EXISTS',
      error: 'A file named new.md already exists.',
    });
  });

  it('carries warnings from a rename', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(reply(200, { path: '/d/b.md', warnings: ['drafts'] }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await renameFileAt('/d/a.md', 'b')).toEqual({
      ok: true,
      path: '/d/b.md',
      warnings: ['drafts'],
    });
    expect(fetchMock.mock.calls[0][0]).toBe('/api/files/rename');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ path: '/d/a.md', name: 'b' });
  });

  it('posts duplicate and trash with the path', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(reply(200, { path: '/d/a copy.md' }))
      .mockResolvedValueOnce(reply(200, { path: '/d/a.md' }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await duplicateFileAt('/d/a.md')).toEqual({ ok: true, path: '/d/a copy.md' });
    expect(await trashFileAt('/d/a.md')).toEqual({ ok: true, path: '/d/a.md' });
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([
      '/api/files/duplicate',
      '/api/files/trash',
    ]);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ path: '/d/a.md' });
  });

  it('resolves a network failure instead of throwing', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    expect(await trashFileAt('/d/a.md')).toEqual({
      ok: false,
      network: true,
      error: 'Could not reach md-redline.',
    });
  });

  it('falls back to a generic message for an unreadable error body', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('boom', { status: 500 })));
    const result = await renameFileAt('/d/a.md', 'b');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBeTruthy();
      expect(result.code).toBeUndefined();
    }
  });
});
