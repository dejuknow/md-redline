import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { followFile, type FollowFileDeps, type WatchLogEntry } from './file-watch';

/**
 * A fake filesystem with one path whose inode can be swapped, and fake
 * watchers bound to the inode that was current when they attached, the way
 * kqueue binds them on macOS: a watcher on a replaced inode never hears
 * about writes to the new one.
 */
function fakeFs(path: string) {
  let inode: number | null = 1;
  const watchers: {
    inode: number | null;
    listener: (eventType: string) => void;
    closed: boolean;
    onError?: () => void;
  }[] = [];
  const deps: FollowFileDeps = {
    debounceMs: 150,
    inodeOf: (p) => (p === path ? inode : null),
    watch: (p, listener) => {
      if (p !== path || inode === null) throw new Error('ENOENT');
      const w = { inode, listener, closed: false } as (typeof watchers)[number];
      watchers.push(w);
      return {
        close: () => {
          w.closed = true;
        },
        on: (_event: 'error', cb: () => void) => {
          w.onError = cb;
        },
      };
    },
  };
  return {
    deps,
    /** An in-place write: only a watcher on the current inode hears it. */
    writeInPlace() {
      for (const w of watchers) if (!w.closed && w.inode === inode) w.listener('change');
    },
    /** An atomic replace: the old inode's watchers hear a rename, unless `silent`. */
    replace({ silent = false } = {}) {
      const old = inode;
      inode = (inode ?? 0) + 1;
      if (silent) return;
      for (const w of watchers) if (!w.closed && w.inode === old) w.listener('rename');
    },
    /** A stray attribute event on the old inode, after a replace. */
    eventOnInode(target: number, eventType: string) {
      for (const w of watchers) if (!w.closed && w.inode === target) w.listener(eventType);
    },
    remove() {
      inode = null;
    },
    openWatchers: () => watchers.filter((w) => !w.closed),
  };
}

describe('followFile', () => {
  const path = '/docs/spec.md';

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('settles once per debounce window', async () => {
    const fs = fakeFs(path);
    const onSettled = vi.fn(async () => {});
    followFile(path, { onSettled, onGone: vi.fn() }, fs.deps);

    fs.writeInPlace();
    fs.writeInPlace();
    await vi.advanceTimersByTimeAsync(150);

    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  it('follows an atomic replace to the new file', async () => {
    const fs = fakeFs(path);
    const onSettled = vi.fn(async () => {});
    followFile(path, { onSettled, onGone: vi.fn() }, fs.deps);

    fs.replace();
    await vi.advanceTimersByTimeAsync(150);
    fs.writeInPlace();
    await vi.advanceTimersByTimeAsync(150);

    expect(onSettled).toHaveBeenCalledTimes(2);
    expect(fs.openWatchers()).toHaveLength(1);
  });

  it('still reattaches when a change event follows the rename in the same window', async () => {
    // The old watcher's last event decided whether to reattach, so a stray
    // change after the rename left it on the replaced file, deaf to the
    // agent's next write until the tab was closed.
    const fs = fakeFs(path);
    const onSettled = vi.fn(async () => {});
    followFile(path, { onSettled, onGone: vi.fn() }, fs.deps);

    fs.replace();
    fs.eventOnInode(1, 'change');
    await vi.advanceTimersByTimeAsync(150);
    fs.writeInPlace();
    await vi.advanceTimersByTimeAsync(150);

    expect(onSettled).toHaveBeenCalledTimes(2);
  });

  it('reattaches when the file was replaced even if no rename was reported', async () => {
    const fs = fakeFs(path);
    const onSettled = vi.fn(async () => {});
    followFile(path, { onSettled, onGone: vi.fn() }, fs.deps);

    // Only a change reaches the old watcher this time.
    fs.replace({ silent: true });
    fs.eventOnInode(1, 'change');
    await vi.advanceTimersByTimeAsync(150);
    fs.writeInPlace();
    await vi.advanceTimersByTimeAsync(150);

    expect(onSettled).toHaveBeenCalledTimes(2);
  });

  it('counts a rename that arrives while the previous settle is running', async () => {
    const fs = fakeFs(path);
    let release!: () => void;
    const onSettled = vi
      .fn<() => Promise<void>>()
      .mockImplementationOnce(() => new Promise<void>((r) => (release = r)))
      .mockResolvedValue(undefined);
    followFile(path, { onSettled, onGone: vi.fn() }, fs.deps);

    fs.writeInPlace();
    await vi.advanceTimersByTimeAsync(150);
    fs.replace();
    release();
    await vi.advanceTimersByTimeAsync(150);
    fs.writeInPlace();
    await vi.advanceTimersByTimeAsync(150);

    expect(onSettled).toHaveBeenCalledTimes(3);
  });

  it('reads once more after a reattach, for a write that landed between the read and it', async () => {
    const fs = fakeFs(path);
    let calls = 0;
    const onSettled = vi.fn(async () => {
      calls++;
      // The agent's second save replaces the file after this read and before
      // the reattach; no watcher is bound to the inode it replaced.
      if (calls === 1) fs.replace({ silent: true });
    });
    followFile(path, { onSettled, onGone: vi.fn() }, fs.deps);

    fs.replace();
    await vi.advanceTimersByTimeAsync(150);
    await vi.advanceTimersByTimeAsync(150);

    expect(onSettled).toHaveBeenCalledTimes(2);
  });

  it('still follows the file when a settle fails', async () => {
    const fs = fakeFs(path);
    const onSettled = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error('read failed'))
      .mockResolvedValue(undefined);
    followFile(path, { onSettled, onGone: vi.fn() }, fs.deps);

    fs.replace();
    await vi.advanceTimersByTimeAsync(300);
    fs.writeInPlace();
    await vi.advanceTimersByTimeAsync(150);

    expect(fs.openWatchers().map((w) => w.inode)).toEqual([2]);
    expect(onSettled.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it('ensureCurrent repairs a watcher left on a replaced file, without settling', async () => {
    const fs = fakeFs(path);
    const onSettled = vi.fn(async () => {});
    const followed = followFile(path, { onSettled, onGone: vi.fn() }, fs.deps);

    // A replace whose rename event never arrived.
    fs.replace({ silent: true });
    expect(followed.ensureCurrent()).toBe(true);
    await vi.advanceTimersByTimeAsync(150);
    // The caller is reading the file itself; a broadcast here could reach a
    // tab holding unsaved edits that read leaves alone.
    expect(onSettled).not.toHaveBeenCalled();

    fs.writeInPlace();
    await vi.advanceTimersByTimeAsync(150);
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  it('ensureCurrent leaves a current watcher alone', async () => {
    const fs = fakeFs(path);
    const onSettled = vi.fn(async () => {});
    const followed = followFile(path, { onSettled, onGone: vi.fn() }, fs.deps);

    expect(followed.ensureCurrent()).toBe(false);
    await vi.advanceTimersByTimeAsync(150);
    expect(onSettled).not.toHaveBeenCalled();
    expect(fs.openWatchers()).toHaveLength(1);
  });

  it('reports the file gone when it cannot reattach', async () => {
    const fs = fakeFs(path);
    const onGone = vi.fn();
    followFile(path, { onSettled: async () => {}, onGone }, fs.deps);

    fs.replace();
    fs.remove();
    await vi.advanceTimersByTimeAsync(150);

    expect(onGone).toHaveBeenCalledTimes(1);
  });

  it('does nothing after close', async () => {
    const fs = fakeFs(path);
    const onSettled = vi.fn(async () => {});
    const followed = followFile(path, { onSettled, onGone: vi.fn() }, fs.deps);

    fs.writeInPlace();
    followed.close();
    await vi.advanceTimersByTimeAsync(150);

    expect(onSettled).not.toHaveBeenCalled();
    expect(fs.openWatchers()).toHaveLength(0);
    expect(followed.ensureCurrent()).toBe(false);
  });

  it('logs events, reattaches and repairs without file content', async () => {
    const fs = fakeFs(path);
    const log: WatchLogEntry[] = [];
    const followed = followFile(
      path,
      { onSettled: async () => {}, onGone: vi.fn() },
      { ...fs.deps, log: (e) => log.push(e) },
    );

    fs.replace();
    await vi.advanceTimersByTimeAsync(150);
    fs.replace({ silent: true });
    followed.ensureCurrent();

    expect(log.map((e) => e.kind)).toEqual(['attach', 'fs-event', 'reattach', 'stale-repaired']);
    expect(log.every((e) => e.path === path)).toBe(true);
  });
});
