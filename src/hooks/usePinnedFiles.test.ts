// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyPinOps, usePinnedFiles } from './usePinnedFiles';

interface Pending {
  method: string;
  body: { op?: string; path?: string } | null;
  resolve: (paths: string[], status?: number) => void;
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
          resolve: (paths, status = 200) =>
            res(status === 200 ? json({ paths }) : json({ error: 'nope' }, status)),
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

async function mount(initial: string[] = [], onError?: (m: string) => void) {
  autoGet = initial;
  const hook = renderHook(() => usePinnedFiles({ onError }));
  await act(async () => {
    gets()[0].resolve(autoGet);
  });
  return hook;
}

const paths = (r: { current: ReturnType<typeof usePinnedFiles> }) =>
  r.current.pinnedFiles.map((f) => f.path);

describe('applyPinOps', () => {
  it('pins to the front and moves an existing pin to the front', () => {
    expect(applyPinOps(['/a', '/b'], [{ op: 'pin', path: '/c' }])).toEqual(['/c', '/a', '/b']);
    expect(applyPinOps(['/a', '/b'], [{ op: 'pin', path: '/b' }])).toEqual(['/b', '/a']);
  });

  it('unpins, and ignores an unpin of an absent path', () => {
    expect(applyPinOps(['/a', '/b'], [{ op: 'unpin', path: '/a' }])).toEqual(['/b']);
    expect(applyPinOps(['/a'], [{ op: 'unpin', path: '/z' }])).toEqual(['/a']);
  });

  it('applies ops in order and does not mutate the input', () => {
    const input = ['/a'];
    const out = applyPinOps(input, [
      { op: 'pin', path: '/b' },
      { op: 'unpin', path: '/b' },
      { op: 'pin', path: '/c' },
    ]);
    expect(out).toEqual(['/c', '/a']);
    expect(input).toEqual(['/a']);
  });

  it('returns the same content for no ops', () => {
    expect(applyPinOps(['/a'], [])).toEqual(['/a']);
  });
});

describe('usePinnedFiles', () => {
  it('hydrates from GET with names derived from paths', async () => {
    const { result } = await mount(['/docs/a.md', '/docs/b.md']);
    expect(result.current.pinnedFiles).toEqual([
      { path: '/docs/a.md', name: 'a.md' },
      { path: '/docs/b.md', name: 'b.md' },
    ]);
    expect(result.current.isPinned('/docs/a.md')).toBe(true);
    expect(result.current.isPinned('/docs/zzz.md')).toBe(false);
  });

  it('togglePin shows the change at once and sends POST {op,path}', async () => {
    const { result } = await mount(['/docs/a.md']);
    act(() => result.current.togglePin('/docs/b.md'));
    expect(paths(result)).toEqual(['/docs/b.md', '/docs/a.md']);
    expect(posts()).toHaveLength(1);
    expect(posts()[0].body).toEqual({ op: 'pin', path: '/docs/b.md' });
    await act(async () => posts()[0].resolve(['/docs/b.md', '/docs/a.md']));
    expect(paths(result)).toEqual(['/docs/b.md', '/docs/a.md']);
  });

  it('sends an unpin for an already pinned path', async () => {
    const { result } = await mount(['/docs/a.md']);
    act(() => result.current.togglePin('/docs/a.md'));
    expect(paths(result)).toEqual([]);
    expect(posts()[0].body).toEqual({ op: 'unpin', path: '/docs/a.md' });
  });

  it('sends two quick toggles one after another and ends unpinned', async () => {
    const { result } = await mount([]);
    act(() => {
      result.current.togglePin('/docs/a.md');
    });
    await flush();
    act(() => {
      result.current.togglePin('/docs/a.md');
    });
    expect(paths(result)).toEqual([]);
    expect(posts()).toHaveLength(1);
    expect(posts()[0].body).toEqual({ op: 'pin', path: '/docs/a.md' });

    await act(async () => posts()[0].resolve(['/docs/a.md']));
    // Optimistic state still shows unpinned while the unpin is on its way.
    expect(paths(result)).toEqual([]);
    expect(posts()).toHaveLength(2);
    expect(posts()[1].body).toEqual({ op: 'unpin', path: '/docs/a.md' });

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
    act(() => result.current.togglePin('/docs/a.md'));
    expect(posts()).toHaveLength(1);
    await act(async () => posts()[0].resolve(['/docs/a.md']));
    expect(paths(result)).toEqual(['/docs/a.md']);
    await act(async () => gets()[1].resolve([]));
    expect(paths(result)).toEqual(['/docs/a.md']);
  });

  it('a failed POST calls onError and refetches', async () => {
    const onError = vi.fn();
    const { result } = await mount([], onError);
    act(() => result.current.togglePin('/docs/a.md'));
    await act(async () => posts()[0].resolve([], 403));
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0]).toContain('Could not pin a.md');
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
    act(() => result.current.togglePin('/docs/a.md'));
    await flush();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0]).toContain('Could not unpin a.md');
    expect(gets()).toHaveLength(2);
  });

  it('window focus triggers a refetch that picks up other windows pins', async () => {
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
    act(() => result.current.togglePin('/docs/a.md'));
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(gets()).toHaveLength(1);
    await act(async () => posts()[0].resolve(['/docs/a.md']));
    expect(gets()).toHaveLength(2);
  });

  it('renamePinLocally and forgetPinLocally update the list and refetch', async () => {
    const { result } = await mount(['/docs/a.md', '/docs/b.md']);
    act(() => result.current.renamePinLocally('/docs/a.md', '/docs/c.md'));
    expect(paths(result)).toEqual(['/docs/c.md', '/docs/b.md']);
    expect(gets()).toHaveLength(2);
    act(() => result.current.forgetPinLocally('/docs/b.md'));
    expect(paths(result)).toEqual(['/docs/c.md']);
  });
});
