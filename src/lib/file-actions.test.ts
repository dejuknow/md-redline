import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FILE_ACTION_DEADLINE_MS,
  createFileAt,
  destinationTabOpen,
  duplicateFileAt,
  nameStemRange,
  namesIgnoreCase,
  nextUntitledName,
  normalizeNewName,
  renameFileAt,
  renameShownByListing,
  trashFileAt,
  trashShownByListing,
} from './file-actions';

function reply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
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

  it('posts duplicate with the path', async () => {
    const fetchMock = vi.fn().mockResolvedValue(reply(200, { path: '/d/a copy.md' }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await duplicateFileAt('/d/a.md')).toEqual({ ok: true, path: '/d/a copy.md' });
    expect(fetchMock.mock.calls[0][0]).toBe('/api/files/duplicate');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ path: '/d/a.md' });
  });

  it('reports a trash success, which carries no path, with the path asked for', async () => {
    const fetchMock = vi.fn().mockResolvedValue(reply(200, { ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await trashFileAt('/d/a.md')).toEqual({ ok: true, path: '/d/a.md' });
    expect(fetchMock.mock.calls[0][0]).toBe('/api/files/trash');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ path: '/d/a.md' });
  });

  it('carries warnings from a trash', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(reply(200, { ok: true, warnings: ['drafts'] })),
    );
    expect(await trashFileAt('/d/a.md')).toEqual({
      ok: true,
      path: '/d/a.md',
      warnings: ['drafts'],
    });
  });

  it('reports a failed trash with its code', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          reply(500, { error: "Couldn't move a.md to the Trash.", code: 'TRASH_FAILED' }),
        ),
    );
    expect(await trashFileAt('/d/a.md')).toEqual({
      ok: false,
      code: 'TRASH_FAILED',
      error: "Couldn't move a.md to the Trash.",
    });
  });

  it('resolves a network failure instead of throwing', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    expect(await trashFileAt('/d/a.md')).toEqual({
      ok: false,
      uncertain: true,
      error: 'Could not reach md-redline.',
    });
  });

  it('falls back to a generic message for an unreadable error body, as uncertain', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('boom', { status: 500 })));
    const result = await renameFileAt('/d/a.md', 'b');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBeTruthy();
      expect(result.code).toBeUndefined();
      expect(result.uncertain).toBe(true);
    }
  });

  it('treats a proxy error or the generic 500 as uncertain: the move may have happened', async () => {
    for (const res of [
      new Response('<html>Bad Gateway</html>', { status: 502 }),
      new Response('', { status: 504 }),
      reply(500, { error: 'The file action failed.' }),
    ]) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(res));
      const result = await renameFileAt('/d/a.md', 'b');
      expect(result).toMatchObject({ ok: false, uncertain: true });
    }
  });

  it('treats a success answer it cannot read as uncertain', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('not json', { status: 200 })));
    expect(await renameFileAt('/d/a.md', 'b')).toMatchObject({ ok: false, uncertain: true });
  });

  it('treats a success answer without a path as uncertain', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply(200, { ok: true })));
    expect(await renameFileAt('/d/a.md', 'b')).toMatchObject({ ok: false, uncertain: true });
  });

  it('treats any 4xx as a refusal, with or without a code or a readable body', async () => {
    for (const res of [
      reply(404, { error: 'File not found' }),
      reply(403, { error: 'Access denied: path outside allowed directories' }),
      reply(400, { error: 'path is required' }),
      new Response('Not Found', { status: 404 }),
      new Response('', { status: 415 }),
    ]) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(res));
      const result = await renameFileAt('/d/a.md', 'b');
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.uncertain).toBeUndefined();
        expect(result.error).toBeTruthy();
      }
    }
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply(404, { error: 'File not found' })));
    expect(await renameFileAt('/d/a.md', 'b')).toEqual({ ok: false, error: 'File not found' });
  });

  it('does not mark a refusal with a code as uncertain', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          reply(409, { error: 'A file named b.md already exists.', code: 'EXISTS' }),
        ),
    );
    expect(await renameFileAt('/d/a.md', 'b')).toEqual({
      ok: false,
      code: 'EXISTS',
      error: 'A file named b.md already exists.',
    });
  });
});

describe('namesIgnoreCase', () => {
  it('ignores case on macOS and Windows, and while the platform is unknown', () => {
    expect(namesIgnoreCase('darwin')).toBe(true);
    expect(namesIgnoreCase('win32')).toBe(true);
    expect(namesIgnoreCase(null)).toBe(true);
  });

  it('compares exactly elsewhere', () => {
    expect(namesIgnoreCase('linux')).toBe(false);
    expect(namesIgnoreCase('freebsd')).toBe(false);
  });
});

describe('destinationTabOpen', () => {
  const tabs = ['/d/a.md', '/d/Notes.md', '/e/b.md'];

  it('finds a tab on the new name in the same folder', () => {
    expect(destinationTabOpen(tabs, '/d/a.md', 'Notes.md', false)).toBe(true);
    expect(destinationTabOpen(tabs, '/d/a.md', 'b.md', true)).toBe(false);
  });

  it('matches another spelling only where names ignore case', () => {
    expect(destinationTabOpen(tabs, '/d/a.md', 'notes.md', true)).toBe(true);
    expect(destinationTabOpen(tabs, '/d/a.md', 'notes.md', false)).toBe(false);
    expect(destinationTabOpen(['/D/x.md'], '/d/a.md', 'x.md', true)).toBe(true);
    expect(destinationTabOpen(['/D/x.md'], '/d/a.md', 'x.md', false)).toBe(false);
  });

  it("ignores the file's own tab on a rename that only changes case", () => {
    expect(destinationTabOpen(tabs, '/d/Notes.md', 'NOTES.md', true)).toBe(false);
    expect(destinationTabOpen(tabs, '/d/Notes.md', 'NOTES.md', false)).toBe(false);
  });
});

describe('listing checks after an unclear answer', () => {
  function listing(files: { name: string; path: string }[]) {
    return vi.fn().mockResolvedValue(reply(200, { dir: '/d', files }));
  }

  it('reads a rename as done when the new name is listed and the old one is gone', async () => {
    const fetchMock = listing([{ name: 'b.md', path: '/d/b.md' }]);
    vi.stubGlobal('fetch', fetchMock);
    expect(await renameShownByListing('/d/a.md', 'b.md')).toEqual({ ok: true, path: '/d/b.md' });
    expect(fetchMock.mock.calls[0][0]).toBe(`/api/browse?dir=${encodeURIComponent('/d')}`);
  });

  it('reads a rename as not done when both names are listed, or the listing fails', async () => {
    vi.stubGlobal(
      'fetch',
      listing([
        { name: 'a.md', path: '/d/a.md' },
        { name: 'b.md', path: '/d/b.md' },
      ]),
    );
    expect(await renameShownByListing('/d/a.md', 'b.md')).toBeNull();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply(500, { error: 'x' })));
    expect(await renameShownByListing('/d/a.md', 'b.md')).toBeNull();
  });

  it('reads a trash as done only when the folder lists without the file', async () => {
    vi.stubGlobal('fetch', listing([{ name: 'b.md', path: '/d/b.md' }]));
    expect(await trashShownByListing('/d/a.md')).toBe(true);
    vi.stubGlobal('fetch', listing([{ name: 'a.md', path: '/d/a.md' }]));
    expect(await trashShownByListing('/d/a.md')).toBe(false);
  });

  it('reads a trash as not done when the listing cannot be read', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply(500, { error: 'x' })));
    expect(await trashShownByListing('/d/a.md')).toBe(false);
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    expect(await trashShownByListing('/d/a.md')).toBe(false);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('nope', { status: 200 })));
    expect(await trashShownByListing('/d/a.md')).toBe(false);
  });
});

describe('the file-action deadline', () => {
  /** A fetch that never answers, and rejects only when its signal aborts, as fetch does. */
  function hangingFetch() {
    const signals: AbortSignal[] = [];
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      const signal = init?.signal;
      if (signal) signals.push(signal);
      return new Promise<Response>((_, reject) => {
        signal?.addEventListener('abort', () =>
          reject(new DOMException('The operation was aborted.', 'AbortError')),
        );
      });
    });
    return { fetchMock, signals };
  }

  it('is a minute', () => {
    expect(FILE_ACTION_DEADLINE_MS).toBe(60_000);
  });

  it('answers a request with no answer by the deadline as uncertain, and aborts it', async () => {
    vi.useFakeTimers();
    const { fetchMock, signals } = hangingFetch();
    vi.stubGlobal('fetch', fetchMock);
    let settled = false;
    const renaming = renameFileAt('/d/a.md', 'b').then((r) => {
      settled = true;
      return r;
    });
    await vi.advanceTimersByTimeAsync(FILE_ACTION_DEADLINE_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const result = await renaming;
    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ uncertain: true });
    expect(signals[0].aborted).toBe(true);
  });

  it('times out a body that never finishes as uncertain', async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        const body = new ReadableStream({ start() {} });
        return new Response(body, { status: 200 });
      }),
    );
    const trashing = trashFileAt('/d/a.md');
    await vi.advanceTimersByTimeAsync(FILE_ACTION_DEADLINE_MS);
    expect(await trashing).toMatchObject({ ok: false, uncertain: true });
  });

  it('reads a listing with no answer by the deadline as unknown: not renamed, not trashed', async () => {
    vi.useFakeTimers();
    const { fetchMock, signals } = hangingFetch();
    vi.stubGlobal('fetch', fetchMock);
    const renamed = renameShownByListing('/d/a.md', 'b.md');
    const trashed = trashShownByListing('/d/a.md');
    await vi.advanceTimersByTimeAsync(FILE_ACTION_DEADLINE_MS);
    expect(await renamed).toBeNull();
    expect(await trashed).toBe(false);
    expect(signals.every((s) => s.aborted)).toBe(true);
  });

  it('clears its timer when the answer comes in time', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply(200, { path: '/d/b.md' })));
    expect(await renameFileAt('/d/a.md', 'b')).toEqual({ ok: true, path: '/d/b.md' });
    expect(vi.getTimerCount()).toBe(0);
  });
});
