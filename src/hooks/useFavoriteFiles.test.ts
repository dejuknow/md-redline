// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyFavoriteOps, useFavoriteFiles } from './useFavoriteFiles';

interface Pending {
  method: string;
  body: { op?: string; path?: string } | null;
  signal: AbortSignal | null | undefined;
  resolve: (paths: string[], status?: number, path?: string) => void;
  /** Answer with this exact body. */
  respond: (body: unknown, status?: number) => void;
}

let calls: Pending[];
let autoGet: string[];

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

beforeEach(() => {
  calls = [];
  autoGet = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((_url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      return new Promise<Response>((res) => {
        calls.push({
          method,
          body,
          signal: init?.signal,
          resolve: (paths, status = 200, path) =>
            res(
              status === 200
                ? json(path === undefined ? { paths } : { paths, path })
                : json({ error: 'nope' }, status),
            ),
          respond: (body, status = 200) => res(json(body, status)),
        });
      });
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const flush = () => act(async () => {});
const posts = () => calls.filter((c) => c.method === 'POST');
const gets = () => calls.filter((c) => c.method === 'GET');

async function mount(
  initial: string[] = [],
  onError?: (m: string) => void,
  onCanonicalPath?: (given: string, canonical: string) => void,
) {
  autoGet = initial;
  const hook = renderHook(() => useFavoriteFiles({ onError, onCanonicalPath }));
  await act(async () => {
    gets()[0].resolve(autoGet);
  });
  return hook;
}

const paths = (r: { current: ReturnType<typeof useFavoriteFiles> }) =>
  r.current.favoriteFiles.map((f) => f.path);

describe('applyFavoriteOps', () => {
  it('adds to the front and moves an existing favorite to the front', () => {
    expect(applyFavoriteOps(['/a', '/b'], [{ op: 'add', path: '/c' }])).toEqual(['/c', '/a', '/b']);
    expect(applyFavoriteOps(['/a', '/b'], [{ op: 'add', path: '/b' }])).toEqual(['/b', '/a']);
  });

  it('removes, and ignores a remove of an absent path', () => {
    expect(applyFavoriteOps(['/a', '/b'], [{ op: 'remove', path: '/a' }])).toEqual(['/b']);
    expect(applyFavoriteOps(['/a'], [{ op: 'remove', path: '/z' }])).toEqual(['/a']);
  });

  it('applies ops in order and does not mutate the input', () => {
    const input = ['/a'];
    const out = applyFavoriteOps(input, [
      { op: 'add', path: '/b' },
      { op: 'remove', path: '/b' },
      { op: 'add', path: '/c' },
    ]);
    expect(out).toEqual(['/c', '/a']);
    expect(input).toEqual(['/a']);
  });

  it('returns the same content for no ops', () => {
    expect(applyFavoriteOps(['/a'], [])).toEqual(['/a']);
  });
});

describe('useFavoriteFiles', () => {
  it('hydrates from GET with names derived from paths', async () => {
    const { result } = await mount(['/docs/a.md', '/docs/b.md']);
    expect(result.current.favoriteFiles).toEqual([
      { path: '/docs/a.md', name: 'a.md' },
      { path: '/docs/b.md', name: 'b.md' },
    ]);
    expect(result.current.isFavorite('/docs/a.md')).toBe(true);
    expect(result.current.isFavorite('/docs/zzz.md')).toBe(false);
  });

  it('toggleFavorite shows the change at once and sends POST {op,path}', async () => {
    const { result } = await mount(['/docs/a.md']);
    act(() => result.current.toggleFavorite('/docs/b.md'));
    expect(paths(result)).toEqual(['/docs/b.md', '/docs/a.md']);
    expect(posts()).toHaveLength(1);
    expect(posts()[0].body).toEqual({ op: 'add', path: '/docs/b.md' });
    await act(async () => posts()[0].resolve(['/docs/b.md', '/docs/a.md']));
    expect(paths(result)).toEqual(['/docs/b.md', '/docs/a.md']);
  });

  it('sends a remove for an path that is already a favorite', async () => {
    const { result } = await mount(['/docs/a.md']);
    act(() => result.current.toggleFavorite('/docs/a.md'));
    expect(paths(result)).toEqual([]);
    expect(posts()[0].body).toEqual({ op: 'remove', path: '/docs/a.md' });
  });

  it('sends two quick toggles one after another and ends removed', async () => {
    const { result } = await mount([]);
    act(() => {
      result.current.toggleFavorite('/docs/a.md');
    });
    await flush();
    act(() => {
      result.current.toggleFavorite('/docs/a.md');
    });
    expect(paths(result)).toEqual([]);
    expect(posts()).toHaveLength(1);
    expect(posts()[0].body).toEqual({ op: 'add', path: '/docs/a.md' });

    await act(async () => posts()[0].resolve(['/docs/a.md']));
    // Optimistic state still shows the file removed while the remove is on its way.
    expect(paths(result)).toEqual([]);
    expect(posts()).toHaveLength(2);
    expect(posts()[1].body).toEqual({ op: 'remove', path: '/docs/a.md' });

    await act(async () => posts()[1].resolve([]));
    expect(paths(result)).toEqual([]);
  });

  it('a GET sent before a POST but answered after it does not overwrite the POST list', async () => {
    const { result } = await mount([]);
    // A focus triggers a second GET (sent first, answered last).
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(gets()).toHaveLength(2);
    act(() => result.current.toggleFavorite('/docs/a.md'));
    expect(posts()).toHaveLength(1);
    await act(async () => posts()[0].resolve(['/docs/a.md']));
    expect(paths(result)).toEqual(['/docs/a.md']);
    await act(async () => gets()[1].resolve([]));
    expect(paths(result)).toEqual(['/docs/a.md']);
  });

  it('a failed POST calls onError and refetches', async () => {
    const onError = vi.fn();
    const { result } = await mount([], onError);
    act(() => result.current.toggleFavorite('/docs/a.md'));
    await act(async () => posts()[0].resolve([], 403));
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0]).toContain('Could not add a.md to Favorites');
    expect(onError.mock.calls[0][0]).toContain('nope');
    expect(gets()).toHaveLength(2);
    await act(async () => gets()[1].resolve([]));
    expect(paths(result)).toEqual([]);
  });

  it('a network failure reports an error and refetches', async () => {
    const onError = vi.fn();
    const { result } = await mount(['/docs/a.md'], onError);
    (globalThis.fetch as ReturnType<typeof vi.fn>).mockImplementationOnce(() =>
      Promise.reject(new Error('down')),
    );
    act(() => result.current.toggleFavorite('/docs/a.md'));
    await flush();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0]).toContain('Could not remove a.md from Favorites');
    expect(gets()).toHaveLength(2);
  });

  it('window focus triggers a refetch that picks up favorites from other windows', async () => {
    const { result } = await mount(['/docs/a.md']);
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(gets()).toHaveLength(2);
    await act(async () => gets()[1].resolve(['/docs/other.md', '/docs/a.md']));
    expect(paths(result)).toEqual(['/docs/other.md', '/docs/a.md']);
  });

  it('a focus during a send refetches only after it lands', async () => {
    const { result } = await mount([]);
    act(() => result.current.toggleFavorite('/docs/a.md'));
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(gets()).toHaveLength(1);
    await act(async () => posts()[0].resolve(['/docs/a.md']));
    expect(gets()).toHaveLength(2);
  });

  it('refresh reads the list now', async () => {
    const { result } = await mount(['/docs/a.md']);
    act(() => result.current.refresh());
    expect(gets()).toHaveLength(2);
    await act(async () => gets()[1].resolve(['/docs/c.md']));
    expect(paths(result)).toEqual(['/docs/c.md']);
  });

  it('refresh waits for a POST in flight, then reads', async () => {
    const { result } = await mount([]);
    act(() => result.current.toggleFavorite('/docs/a.md'));
    act(() => result.current.refresh());
    expect(gets()).toHaveLength(1);
    await act(async () => posts()[0].resolve(['/docs/a.md']));
    expect(gets()).toHaveLength(2);
    await act(async () => gets()[1].resolve(['/docs/a.md', '/docs/x.md']));
    expect(paths(result)).toEqual(['/docs/a.md', '/docs/x.md']);
  });

  it('loaded is false until the first GET lands', async () => {
    const hook = renderHook(() => useFavoriteFiles());
    expect(hook.result.current.loaded).toBe(false);
    await act(async () => gets()[0].resolve(['/docs/a.md']));
    expect(hook.result.current.loaded).toBe(true);
  });

  it('settled turns true after a first GET that fails, while loaded stays false', async () => {
    const hook = renderHook(() => useFavoriteFiles());
    expect(hook.result.current.settled).toBe(false);
    await act(async () => gets()[0].resolve([], 500));
    expect(hook.result.current.settled).toBe(true);
    expect(hook.result.current.loaded).toBe(false);
  });

  it('every fetch carries an AbortSignal', async () => {
    const { result } = await mount([]);
    act(() => result.current.toggleFavorite('/docs/a.md'));
    expect(gets()[0].signal).toBeInstanceOf(AbortSignal);
    expect(posts()[0].signal).toBeInstanceOf(AbortSignal);
  });

  describe('onCanonicalPath', () => {
    it('is called with (sent, canonical) when the POST answers another path', async () => {
      const onCanonical = vi.fn();
      const { result } = await mount([], undefined, onCanonical);
      act(() => result.current.toggleFavorite('~/link.md'));
      await act(async () => posts()[0].resolve(['/real/a.md'], 200, '/real/a.md'));
      expect(onCanonical).toHaveBeenCalledTimes(1);
      expect(onCanonical).toHaveBeenCalledWith('~/link.md', '/real/a.md');
    });

    it('is not called when the answered path equals the sent one', async () => {
      const onCanonical = vi.fn();
      const { result } = await mount([], undefined, onCanonical);
      act(() => result.current.toggleFavorite('/docs/a.md'));
      await act(async () => posts()[0].resolve(['/docs/a.md'], 200, '/docs/a.md'));
      expect(onCanonical).not.toHaveBeenCalled();
    });

    it('is not called for a remove, even when the answered path differs', async () => {
      const onCanonical = vi.fn();
      const { result } = await mount(['/real/a.md'], undefined, onCanonical);
      act(() => result.current.toggleFavorite('/real/a.md'));
      await act(async () => posts()[0].resolve([], 200, '/other/a.md'));
      expect(onCanonical).not.toHaveBeenCalled();
    });

    it('is not called for a failed add', async () => {
      const onCanonical = vi.fn();
      const { result } = await mount([], undefined, onCanonical);
      act(() => result.current.toggleFavorite('/docs/a.md'));
      await act(async () => posts()[0].resolve([], 403));
      expect(onCanonical).not.toHaveBeenCalled();
    });
  });
});

describe('confirmed changes', () => {
  it('reports what the server did once it answers, and not before', async () => {
    const { result } = await mount(['/a.md']);
    const onDone = vi.fn();
    act(() => result.current.toggleFavorite('/b.md', onDone));
    await flush();
    expect(onDone).not.toHaveBeenCalled();
    // The body sent is the operation alone.
    expect(posts()[0].body).toEqual({ op: 'add', path: '/b.md' });
    await act(async () => {
      posts()[0].respond({ paths: ['/real/b.md', '/a.md'], path: '/real/b.md', changed: true });
    });
    expect(onDone).toHaveBeenCalledWith({ op: 'add', path: '/real/b.md', changed: true });
  });

  it('reports an add that changed nothing, and never a refused one', async () => {
    const { result } = await mount(['/a.md']);
    const onDone = vi.fn();
    act(() => result.current.toggleFavorite('/b.md', onDone));
    await flush();
    await act(async () => {
      posts()[0].respond({ paths: ['/b.md', '/a.md'], path: '/b.md', changed: false });
    });
    expect(onDone).toHaveBeenLastCalledWith({ op: 'add', path: '/b.md', changed: false });

    const refused = vi.fn();
    act(() => result.current.toggleFavorite('/c.md', refused));
    await flush();
    await act(async () => {
      posts()[1].respond({ error: 'full' }, 409);
    });
    expect(refused).not.toHaveBeenCalled();
  });

  it('changeFavorite sends the operation it is given, whatever the list shows', async () => {
    const { result } = await mount(['/a.md']);
    act(() => result.current.changeFavorite('add', '/a.md'));
    await flush();
    expect(posts()[0].body).toEqual({ op: 'add', path: '/a.md' });
    await act(async () => {
      posts()[0].respond({ paths: ['/a.md'], path: '/a.md', changed: false });
    });
    act(() => result.current.changeFavorite('remove', '/z.md'));
    await flush();
    expect(posts()[1].body).toEqual({ op: 'remove', path: '/z.md' });
  });
});
