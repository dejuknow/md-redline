import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile, readFile, readdir } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  addTrustedRoot,
  readPreferences,
  readPreferencesResult,
  readPreferencesSync,
  readPreferencesSyncResult,
  resetReadFailureReportingForTests,
  sanitizePreferencesPatch,
  writePreferences,
} from './preferences';
import { DEFAULT_SETTINGS, type AppSettings as ClientAppSettings } from '../src/lib/settings';

// Lets a test make a syscall fail the way Windows does when a scanner or
// indexer briefly holds a handle on a path. Hoisted because vi.mock factories
// run before the module body. Both faults are scoped to a filename suffix so
// arming one never catches an unrelated call on another path (the quarantine
// rename, the lock file).
const fault = vi.hoisted(() => ({
  rename: { suffix: '.tmp', failuresLeft: 0, code: 'EPERM', attempts: 0 },
  open: { suffix: '', failuresLeft: 0, code: 'EPERM' },
  read: { failuresLeft: 0, code: 'EPERM', attempts: 0 },
  lockWrite: { failuresLeft: 0, code: 'EBUSY' },
  unlink: { failuresLeft: 0, code: 'EBUSY' },
}));

function faultError(code: string, detail: string): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(`${code}: simulated failure, ${detail}`);
  err.code = code;
  return err;
}

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return {
    ...actual,
    rename: async (from: string, to: string) => {
      if (!from.endsWith(fault.rename.suffix)) return actual.rename(from, to);
      fault.rename.attempts += 1;
      if (fault.rename.failuresLeft > 0) {
        fault.rename.failuresLeft -= 1;
        throw faultError(fault.rename.code, `rename '${from}' -> '${to}'`);
      }
      return actual.rename(from, to);
    },
    open: async (path: string, flags: string) => {
      if (fault.open.failuresLeft > 0 && fault.open.suffix && path.endsWith(fault.open.suffix)) {
        fault.open.failuresLeft -= 1;
        throw faultError(fault.open.code, `open '${path}'`);
      }
      const handle = await actual.open(path, flags);
      if (!path.endsWith('.lock')) return handle;
      // Fault the lock file's pid write, which happens after O_EXCL has already
      // created the file. Only writeFile and close are used on that handle.
      return {
        writeFile: async (content: string) => {
          if (fault.lockWrite.failuresLeft > 0) {
            fault.lockWrite.failuresLeft -= 1;
            throw faultError(fault.lockWrite.code, `write '${path}'`);
          }
          return handle.writeFile(content);
        },
        close: () => handle.close(),
      };
    },
    unlink: async (path: string) => {
      if (fault.unlink.failuresLeft > 0 && path.endsWith('.lock')) {
        fault.unlink.failuresLeft -= 1;
        throw faultError(fault.unlink.code, `unlink '${path}'`);
      }
      return actual.unlink(path);
    },
    readFile: async (path: string, encoding: BufferEncoding) => {
      if (!path.endsWith('.md-redline.json')) return actual.readFile(path, encoding);
      fault.read.attempts += 1;
      if (fault.read.failuresLeft > 0) {
        fault.read.failuresLeft -= 1;
        throw faultError(fault.read.code, `read '${path}'`);
      }
      return actual.readFile(path, encoding);
    },
  };
});

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    readFileSync: (path: string, encoding: BufferEncoding) => {
      if (!path.endsWith('.md-redline.json')) return actual.readFileSync(path, encoding);
      fault.read.attempts += 1;
      if (fault.read.failuresLeft > 0) {
        fault.read.failuresLeft -= 1;
        throw faultError(fault.read.code, `read '${path}'`);
      }
      return actual.readFileSync(path, encoding);
    },
  };
});

/** Assert a rejection carries an errno code, the property the retry keys off. */
async function expectRejectionCode(promise: Promise<unknown>, code: string): Promise<void> {
  await expect(promise).rejects.toMatchObject({ code });
}

let testDir: string;

// The transient-code retries only run on Windows (see isTransientFsError), so
// the fault-injection tests below have to declare that platform rather than
// inheriting the runner's and passing or failing by accident. fs-retry.test.ts
// owns the POSIX side.
const REAL_PLATFORM = process.platform;

beforeAll(async () => {
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  testDir = await mkdtemp(join(tmpdir(), 'md-redline-prefs-'));
});

afterAll(async () => {
  Object.defineProperty(process, 'platform', { value: REAL_PLATFORM, configurable: true });
  await rm(testDir, { recursive: true });
});

beforeEach(async () => {
  // Read failures are reported once per condition and the record outlives a
  // single test, so a case asserting on that log has to start from a clean one.
  resetReadFailureReportingForTests();
  fault.rename = { suffix: '.tmp', failuresLeft: 0, code: 'EPERM', attempts: 0 };
  fault.open = { suffix: '', failuresLeft: 0, code: 'EPERM' };
  fault.read = { failuresLeft: 0, code: 'EPERM', attempts: 0 };
  fault.lockWrite = { failuresLeft: 0, code: 'EBUSY' };
  fault.unlink = { failuresLeft: 0, code: 'EBUSY' };
  // Clean up the prefs file and any quarantined / lock siblings between tests
  const entries = await readdir(testDir).catch(() => [] as string[]);
  for (const entry of entries) {
    if (entry.startsWith('.md-redline.json')) {
      await rm(join(testDir, entry), { force: true }).catch(() => {});
    }
  }
});

describe('readPreferences', () => {
  it('returns {} when dotfile does not exist', async () => {
    const prefs = await readPreferences(testDir);
    expect(prefs).toEqual({});
  });

  it('returns parsed content when dotfile exists', async () => {
    await writeFile(
      join(testDir, '.md-redline.json'),
      JSON.stringify({ author: 'Alice', theme: 'dark' }),
    );
    const prefs = await readPreferences(testDir);
    expect(prefs).toEqual({ author: 'Alice', theme: 'dark' });
  });

  it('returns {} on invalid JSON', async () => {
    await writeFile(join(testDir, '.md-redline.json'), 'not json at all {{{');
    const prefs = await readPreferences(testDir);
    expect(prefs).toEqual({});
  });

  it('returns {} if file contains a JSON array', async () => {
    await writeFile(join(testDir, '.md-redline.json'), '["not", "an", "object"]');
    const prefs = await readPreferences(testDir);
    expect(prefs).toEqual({});
  });

  it('returns {} if file contains a JSON null', async () => {
    await writeFile(join(testDir, '.md-redline.json'), 'null');
    const prefs = await readPreferences(testDir);
    expect(prefs).toEqual({});
  });
});

describe('writePreferences', () => {
  it('creates file when it does not exist', async () => {
    const result = await writePreferences(testDir, { author: 'Bob' });
    expect(result).toEqual({ author: 'Bob' });

    const raw = await readFile(join(testDir, '.md-redline.json'), 'utf-8');
    const parsed = JSON.parse(raw);
    expect(parsed.author).toBe('Bob');
  });

  it('merges with existing content', async () => {
    await writePreferences(testDir, { author: 'Alice', theme: 'light' });
    const result = await writePreferences(testDir, { theme: 'dark' });
    expect(result).toEqual({ author: 'Alice', theme: 'dark' });
  });

  it('preserves keys not in the patch', async () => {
    await writePreferences(testDir, {
      author: 'Alice',
      theme: 'dark',
      recentFiles: [{ path: '/a.md', name: 'a.md', openedAt: '2026-01-01T00:00:00Z' }],
    });
    const result = await writePreferences(testDir, { author: 'Bob' });
    expect(result.author).toBe('Bob');
    expect(result.theme).toBe('dark');
    expect(result.recentFiles).toHaveLength(1);
  });

  it('replaces top-level keys entirely (no deep merge)', async () => {
    await writePreferences(testDir, {
      settings: { commentMaxLength: 500, enableResolve: true },
    });
    const result = await writePreferences(testDir, {
      settings: { commentMaxLength: 1000 },
    });
    // enableResolve should be gone — settings was replaced entirely
    expect(result.settings).toEqual({ commentMaxLength: 1000 });
  });

  it('serializes concurrent writes correctly', async () => {
    // Fire multiple writes concurrently
    const promises = [
      writePreferences(testDir, { author: 'A' }),
      writePreferences(testDir, { theme: 'dark' }),
      writePreferences(testDir, { author: 'B' }),
    ];
    await Promise.all(promises);

    const final = await readPreferences(testDir);
    // Both author and theme should be present (all writes completed)
    expect(final.theme).toBe('dark');
    // Author should be either A or B (last write wins), but must exist
    expect(typeof final.author).toBe('string');
  });

  it('writes valid JSON with trailing newline', async () => {
    await writePreferences(testDir, { author: 'Test' });
    const raw = await readFile(join(testDir, '.md-redline.json'), 'utf-8');
    expect(raw.endsWith('\n')).toBe(true);
    expect(() => JSON.parse(raw)).not.toThrow();
  });

  it('round-trips trustedRoots field', async () => {
    await writePreferences(testDir, {
      trustedRoots: ['/Users/test/vault-a', '/Users/test/vault-b'],
    });
    const result = await readPreferences(testDir);
    expect(result.trustedRoots).toEqual(['/Users/test/vault-a', '/Users/test/vault-b']);
  });
});

describe('readPreferencesSync', () => {
  it('returns {} when dotfile does not exist', () => {
    expect(readPreferencesSync(testDir)).toEqual({});
  });

  it('returns parsed content when dotfile exists', async () => {
    await writeFile(
      join(testDir, '.md-redline.json'),
      JSON.stringify({ author: 'Sync', trustedRoots: ['/x'] }),
    );
    expect(readPreferencesSync(testDir)).toEqual({
      author: 'Sync',
      trustedRoots: ['/x'],
    });
  });

  it('returns {} on invalid JSON', async () => {
    await writeFile(join(testDir, '.md-redline.json'), 'definitely not json');
    expect(readPreferencesSync(testDir)).toEqual({});
  });

  it('returns {} if file contains a JSON array', async () => {
    await writeFile(join(testDir, '.md-redline.json'), '["array"]');
    expect(readPreferencesSync(testDir)).toEqual({});
  });

  it('returns {} if file contains a JSON null', async () => {
    await writeFile(join(testDir, '.md-redline.json'), 'null');
    expect(readPreferencesSync(testDir)).toEqual({});
  });
});

describe('addTrustedRoot', () => {
  it('adds a new path to an empty list', async () => {
    await addTrustedRoot(testDir, '/Users/test/vault');
    const prefs = await readPreferences(testDir);
    expect(prefs.trustedRoots).toEqual(['/Users/test/vault']);
  });

  it('appends to an existing list', async () => {
    await writePreferences(testDir, { trustedRoots: ['/a'] });
    await addTrustedRoot(testDir, '/b');
    const prefs = await readPreferences(testDir);
    expect(prefs.trustedRoots).toEqual(['/a', '/b']);
  });

  it('does not duplicate when called twice with the same path', async () => {
    await addTrustedRoot(testDir, '/Users/test/vault');
    await addTrustedRoot(testDir, '/Users/test/vault');
    const prefs = await readPreferences(testDir);
    expect(prefs.trustedRoots).toEqual(['/Users/test/vault']);
  });

  it('skips a path an existing root covers', async () => {
    await writePreferences(testDir, { trustedRoots: ['/Users/test'] });
    const covers = (r: string) => '/Users/test/vault'.startsWith(r + '/');
    await addTrustedRoot(testDir, '/Users/test/vault', covers);
    const prefs = await readPreferences(testDir);
    expect(prefs.trustedRoots).toEqual(['/Users/test']);
  });

  it('adds when no root covers', async () => {
    await writePreferences(testDir, { trustedRoots: ['/Users/test'] });
    const covers = (r: string) => '/Volumes/x'.startsWith(r + '/');
    await addTrustedRoot(testDir, '/Volumes/x', covers);
    const prefs = await readPreferences(testDir);
    expect(prefs.trustedRoots).toEqual(['/Users/test', '/Volumes/x']);
  });

  it('reports what it did', async () => {
    expect(await addTrustedRoot(testDir, '/a')).toBe('added');
    expect(await addTrustedRoot(testDir, '/a')).toBe('covered');
    const covers = (r: string) => '/a/b'.startsWith(r + '/');
    expect(await addTrustedRoot(testDir, '/a/b', covers)).toBe('covered');
  });

  it('refuses a new path once the list holds the limit, and saves nothing', async () => {
    await writePreferences(testDir, { trustedRoots: ['/a', '/b'] });
    expect(await addTrustedRoot(testDir, '/c', undefined, 2)).toBe('full');
    expect((await readPreferences(testDir)).trustedRoots).toEqual(['/a', '/b']);
  });

  it('still accepts a covered path when the list is full', async () => {
    await writePreferences(testDir, { trustedRoots: ['/a', '/b'] });
    const covers = (r: string) => '/a/x'.startsWith(r + '/');
    expect(await addTrustedRoot(testDir, '/a/x', covers, 2)).toBe('covered');
    expect(await addTrustedRoot(testDir, '/b', undefined, 2)).toBe('covered');
  });

  it('gives the last free slot to exactly one of two concurrent calls', async () => {
    await writePreferences(testDir, { trustedRoots: ['/a'] });
    const results = await Promise.all([
      addTrustedRoot(testDir, '/p1', undefined, 2),
      addTrustedRoot(testDir, '/p2', undefined, 2),
    ]);
    expect([...results].sort()).toEqual(['added', 'full']);
    expect((await readPreferences(testDir)).trustedRoots).toHaveLength(2);
  });

  it('still answers full or covered when the unchanged file cannot be rewritten', async () => {
    // A refusal must stay a refusal: if the no-op rewrite fails (a full disk),
    // the caller would otherwise read the error as an unsaved grant.
    await writePreferences(testDir, { trustedRoots: ['/a', '/b'] });
    fault.rename.code = 'ENOSPC';
    fault.rename.failuresLeft = 10;
    expect(await addTrustedRoot(testDir, '/c', undefined, 2)).toBe('full');
    expect(await addTrustedRoot(testDir, '/a', undefined, 2)).toBe('covered');
    // A save that would have added the path still reports the failure.
    await expectRejectionCode(addTrustedRoot(testDir, '/c'), 'ENOSPC');
    fault.rename.failuresLeft = 0;
    expect((await readPreferences(testDir)).trustedRoots).toEqual(['/a', '/b']);
  });

  it('serializes concurrent calls without race', async () => {
    await Promise.all([
      addTrustedRoot(testDir, '/p1'),
      addTrustedRoot(testDir, '/p2'),
      addTrustedRoot(testDir, '/p3'),
    ]);
    const prefs = await readPreferences(testDir);
    // All three must land; order is the order in which the lock released them.
    expect(prefs.trustedRoots).toHaveLength(3);
    expect(prefs.trustedRoots).toEqual(expect.arrayContaining(['/p1', '/p2', '/p3']));
  });

  it('preserves other preference keys', async () => {
    await writePreferences(testDir, { author: 'Alice', theme: 'dark' });
    await addTrustedRoot(testDir, '/x');
    const prefs = await readPreferences(testDir);
    expect(prefs.author).toBe('Alice');
    expect(prefs.theme).toBe('dark');
    expect(prefs.trustedRoots).toEqual(['/x']);
  });
});

describe('corrupted prefs quarantine', () => {
  /**
   * Quarantining always logs now, so tests that trigger it capture stderr.
   * Messages are recorded as they arrive rather than read off `mock.calls`
   * afterwards, because mockRestore() clears that history.
   */
  function captureErrors(): { messages: string[]; restore: () => void } {
    const messages: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      messages.push(String(args[0]));
    });
    return { messages, restore: () => spy.mockRestore() };
  }

  it('moves an unparseable prefs file aside instead of overwriting it', async () => {
    // Seed a corrupt file directly
    const prefsFile = join(testDir, '.md-redline.json');
    await writeFile(prefsFile, '{ this is not json');

    // The next write must NOT silently obliterate the corrupt content. The
    // implementation moves the corrupt file to a `.corrupt-<ts>` sibling.
    const logs = captureErrors();
    try {
      await writePreferences(testDir, { author: 'Recovered' });
    } finally {
      logs.restore();
    }

    // Silence is what makes settings appear to vanish on their own: the log is
    // how the user learns the copy exists and where it is.
    const moved = logs.messages.find((m) => m.includes('Moved the file to'));
    expect(moved).toContain('not valid JSON');
    expect(moved).toContain('.md-redline.json.corrupt-');

    const entries = await readdir(testDir);
    const quarantined = entries.find(
      (e) => e.startsWith('.md-redline.json.corrupt-') && !e.endsWith('.tmp'),
    );
    expect(quarantined).toBeDefined();

    // The quarantined file still has the original (broken) bytes.
    const recovered = await readFile(join(testDir, quarantined!), 'utf-8');
    expect(recovered).toBe('{ this is not json');

    // And the new prefs file is a valid JSON object containing only the patch.
    const fresh = await readPreferences(testDir);
    expect(fresh).toEqual({ author: 'Recovered' });
  });

  it('quarantines a structurally-wrong prefs file (array)', async () => {
    const prefsFile = join(testDir, '.md-redline.json');
    await writeFile(prefsFile, '["not", "an", "object"]');

    const logs = captureErrors();
    try {
      await writePreferences(testDir, { theme: 'dark' });
    } finally {
      logs.restore();
    }
    expect(logs.messages.some((m) => m.includes('not a JSON object'))).toBe(true);

    const entries = await readdir(testDir);
    expect(
      entries.some((e) => e.startsWith('.md-redline.json.corrupt-') && !e.endsWith('.tmp')),
    ).toBe(true);

    const fresh = await readPreferences(testDir);
    expect(fresh).toEqual({ theme: 'dark' });
  });

  it('warns that the bytes are about to be lost when the move fails', async () => {
    // The failure path is the one that matters: the write proceeds over the
    // original either way, so this log is the user's only warning that their
    // settings are being destroyed rather than set aside.
    await writeFile(join(testDir, '.md-redline.json'), '{ this is not json');
    // Scoped to the prefs path, so atomicWriteFile's own `.tmp` rename still
    // works and the write below actually lands.
    fault.rename = {
      suffix: '.md-redline.json',
      failuresLeft: Number.MAX_SAFE_INTEGER,
      code: 'EPERM',
      attempts: 0,
    };

    const logs = captureErrors();
    try {
      await expect(writePreferences(testDir, { author: 'Alice' })).resolves.toEqual({
        author: 'Alice',
      });
    } finally {
      logs.restore();
    }

    const warning = logs.messages.find((m) => m.includes('could not be moved to'));
    expect(warning).toContain('cannot be recovered');
    // Retried, not attempted once: a bounced rename on Windows is exactly the
    // case where a second try saves the file.
    expect(fault.rename.attempts).toBe(5);
  });

  it('keeps saving settings after a failed quarantine', async () => {
    // Refusing to write would be the safer-looking choice and the wrong one:
    // it would leave the app unable to persist a single setting until the
    // user cleaned up by hand.
    await writeFile(join(testDir, '.md-redline.json'), '{ this is not json');
    fault.rename = {
      suffix: '.md-redline.json',
      failuresLeft: Number.MAX_SAFE_INTEGER,
      code: 'EPERM',
      attempts: 0,
    };

    const logs = captureErrors();
    try {
      await writePreferences(testDir, { author: 'Alice' });
      // Corrupt it again so the SECOND write re-enters the quarantine path
      // with the rename still failing. Without this the file is valid JSON by
      // then and the second write never reaches the branch under test, so the
      // case would pass whether or not a failed quarantine wedges anything.
      await writeFile(join(testDir, '.md-redline.json'), '{ broken again');
      fault.rename.failuresLeft = Number.MAX_SAFE_INTEGER;
      await writePreferences(testDir, { theme: 'dark' });
    } finally {
      logs.restore();
    }

    // The second write started from a quarantine that failed, so it merges
    // onto {} rather than onto the earlier author.
    expect(await readPreferences(testDir)).toEqual({ theme: 'dark' });
    expect(logs.messages.filter((m) => m.includes('could not be moved to'))).toHaveLength(2);
  });

  it('does not quarantine a healthy prefs file', async () => {
    await writePreferences(testDir, { author: 'Healthy' });
    await writePreferences(testDir, { theme: 'dark' });

    const entries = await readdir(testDir);
    expect(entries.some((e) => e.includes('.corrupt-'))).toBe(false);

    const final = await readPreferences(testDir);
    expect(final).toEqual({ author: 'Healthy', theme: 'dark' });
  });
});

describe('transient filesystem failures (Windows)', () => {
  it('retries the atomic replace over an existing file and still persists', async () => {
    // Replacing an existing destination is the case Windows actually bounces:
    // the scanner holds the file being overwritten, not the temp file.
    await writePreferences(testDir, { author: 'Alice', theme: 'dark' });
    fault.rename.attempts = 0;
    fault.rename.failuresLeft = 3;

    await expect(writePreferences(testDir, { author: 'Bob' })).resolves.toEqual({
      author: 'Bob',
      theme: 'dark',
    });
    expect(fault.rename.attempts).toBe(4);
    expect(await readPreferences(testDir)).toEqual({ author: 'Bob', theme: 'dark' });
  });

  it('gives up after exactly the retry budget and rejects', async () => {
    fault.rename.failuresLeft = Number.MAX_SAFE_INTEGER;

    await expectRejectionCode(writePreferences(testDir, { author: 'Alice' }), 'EPERM');
    // Pins the budget: raising it stalls the write lock, lowering it guts the fix.
    expect(fault.rename.attempts).toBe(5);

    // The lock must not survive a failed write, or every later write wedges.
    const entries = await readdir(testDir);
    expect(entries.some((e) => e.endsWith('.lock'))).toBe(false);
    // Nor may the unusable temp file be left behind in the user's home dir.
    expect(entries.some((e) => e.endsWith('.tmp'))).toBe(false);
  });

  it('does not retry an error that will not clear on its own', async () => {
    fault.rename.failuresLeft = 1;
    fault.rename.code = 'EXDEV';

    await expectRejectionCode(writePreferences(testDir, { author: 'Alice' }), 'EXDEV');
    expect(fault.rename.attempts).toBe(1);
  });

  it('retries a transient failure opening the lock file', async () => {
    fault.open = { suffix: '.lock', failuresLeft: 2, code: 'EBUSY' };

    await expect(writePreferences(testDir, { author: 'Alice' })).resolves.toEqual({
      author: 'Alice',
    });
  });

  it('rejects instead of hanging when the lock cannot be acquired', async () => {
    // A throw from acquireFileLock used to escape the writeLock callback,
    // settling neither side of the caller's promise.
    fault.open = { suffix: '.lock', failuresLeft: 1, code: 'ENOSPC' };

    const hung = Symbol('hung');
    const outcome = await Promise.race([
      writePreferences(testDir, { author: 'Alice' }).catch(
        (err: NodeJS.ErrnoException) => err.code,
      ),
      new Promise((res) => setTimeout(() => res(hung), 1000)),
    ]);
    expect(outcome).toBe('ENOSPC');

    // And the failure must not poison the shared write chain for later writes.
    await expect(writePreferences(testDir, { author: 'Bob' })).resolves.toEqual({ author: 'Bob' });
  });

  it('leaves no temp file behind when the write itself fails', async () => {
    fault.open = { suffix: '.tmp', failuresLeft: 1, code: 'ENOSPC' };

    await expectRejectionCode(writePreferences(testDir, { author: 'Alice' }), 'ENOSPC');
    const entries = await readdir(testDir);
    expect(entries.some((e) => e.endsWith('.tmp'))).toBe(false);
    expect(entries.some((e) => e.endsWith('.lock'))).toBe(false);
  });

  it('does not orphan the lock when initializing it bounces', async () => {
    // O_EXCL already created the file at this point. Leaving it behind makes
    // the next attempt collide with an orphan far too young to look stale, so
    // the loop burns all 60 attempts and then blocks every writer for 30s.
    fault.lockWrite.failuresLeft = 2;

    await expect(writePreferences(testDir, { author: 'Alice' })).resolves.toEqual({
      author: 'Alice',
    });
    expect((await readdir(testDir)).some((e) => e.endsWith('.lock'))).toBe(false);
  });

  it('does not wedge later writes when releasing the lock bounces', async () => {
    fault.unlink.failuresLeft = 2;

    await expect(writePreferences(testDir, { author: 'Alice' })).resolves.toEqual({
      author: 'Alice',
    });
    expect((await readdir(testDir)).some((e) => e.endsWith('.lock'))).toBe(false);
    // The next write must not collide with an orphan left by the last one.
    await expect(writePreferences(testDir, { theme: 'dark' })).resolves.toEqual({
      author: 'Alice',
      theme: 'dark',
    });
  });

  it('logs rather than silently orphaning a lock it cannot release', async () => {
    fault.unlink = { failuresLeft: Number.MAX_SAFE_INTEGER, code: 'EBUSY' };
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      await writePreferences(testDir, { author: 'Alice' });
      expect(logged).toHaveBeenCalledTimes(1);
      expect(String(logged.mock.calls[0][0])).toContain(
        'Could not release the lock at ' + join(testDir, '.md-redline.json.lock'),
      );
    } finally {
      logged.mockRestore();
      fault.unlink = { failuresLeft: 0, code: 'EBUSY' };
      await rm(join(testDir, '.md-redline.json.lock'), { force: true }).catch(() => {});
    }
  });

  it('retries a transient read inside the locked read-modify-write', async () => {
    // A bounced read here used to abort the whole write, which is how the
    // trustedRoots migration got dropped on Windows.
    await writePreferences(testDir, { author: 'Alice' });
    fault.read.failuresLeft = 2;

    await expect(writePreferences(testDir, { theme: 'dark' })).resolves.toEqual({
      author: 'Alice',
      theme: 'dark',
    });
  });
});

describe('transient read failures', () => {
  it('readPreferences retries and returns the file', async () => {
    await writeFile(join(testDir, '.md-redline.json'), JSON.stringify({ author: 'Alice' }));
    fault.read.failuresLeft = 3;

    expect(await readPreferences(testDir)).toEqual({ author: 'Alice' });
    expect(fault.read.attempts).toBe(4);
  });

  it('readPreferencesSync retries and returns the file', async () => {
    await writeFile(join(testDir, '.md-redline.json'), JSON.stringify({ theme: 'dark' }));
    fault.read.failuresLeft = 3;

    expect(readPreferencesSync(testDir)).toEqual({ theme: 'dark' });
    expect(fault.read.attempts).toBe(4);
  });

  it('falls back to {} and logs when the file exists but cannot be read', async () => {
    // Losing saved trustedRoots re-prompts the user for a folder they already
    // granted, so it must not happen silently.
    await writeFile(
      join(testDir, '.md-redline.json'),
      JSON.stringify({ trustedRoots: ['/vault'] }),
    );
    fault.read = { failuresLeft: Number.MAX_SAFE_INTEGER, code: 'EPERM', attempts: 0 };
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      expect(await readPreferences(testDir)).toEqual({});
      expect(logged).toHaveBeenCalledTimes(1);
      expect(String(logged.mock.calls[0][0])).toContain('Could not read preferences');
    } finally {
      logged.mockRestore();
    }
  });

  it('reports a persistent read failure once, not once per request', async () => {
    // GET /api/preferences reads the file per request and the client hydrates
    // from several places on mount, so the same line was repeated several
    // times per page load, indefinitely, burying the one that carried news.
    await writeFile(join(testDir, '.md-redline.json'), JSON.stringify({ trustedRoots: [] }));
    fault.read = { failuresLeft: Number.MAX_SAFE_INTEGER, code: 'EPERM', attempts: 0 };
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      await readPreferences(testDir);
      await readPreferences(testDir);
      readPreferencesSync(testDir);

      expect(logged).toHaveBeenCalledTimes(1);
    } finally {
      logged.mockRestore();
    }
  });

  it('reports again when the condition changes', async () => {
    await writeFile(join(testDir, '.md-redline.json'), JSON.stringify({ trustedRoots: [] }));
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      fault.read = { failuresLeft: Number.MAX_SAFE_INTEGER, code: 'EPERM', attempts: 0 };
      await readPreferences(testDir);
      fault.read = { failuresLeft: Number.MAX_SAFE_INTEGER, code: 'EACCES', attempts: 0 };
      await readPreferences(testDir);

      expect(logged.mock.calls.map((call) => String(call[0]))).toEqual([
        expect.stringContaining('(EPERM)'),
        expect.stringContaining('(EACCES)'),
      ]);
    } finally {
      logged.mockRestore();
    }
  });

  it('says so when the file becomes readable again', async () => {
    // Onset without recovery leaves the log claiming a problem that is over.
    await writeFile(join(testDir, '.md-redline.json'), JSON.stringify({ author: 'Alice' }));
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      fault.read = { failuresLeft: Number.MAX_SAFE_INTEGER, code: 'EPERM', attempts: 0 };
      await readPreferences(testDir);
      fault.read = { failuresLeft: 0, code: 'EPERM', attempts: 0 };
      expect(await readPreferences(testDir)).toEqual({ author: 'Alice' });
      // And the next failure is news again, not swallowed by the old record.
      fault.read = { failuresLeft: Number.MAX_SAFE_INTEGER, code: 'EPERM', attempts: 0 };
      await readPreferences(testDir);

      expect(logged.mock.calls.map((call) => String(call[0]))).toEqual([
        expect.stringContaining('Could not read preferences'),
        expect.stringContaining('are readable again'),
        expect.stringContaining('Could not read preferences'),
      ]);
    } finally {
      logged.mockRestore();
    }
  });

  it('stays silent when there is simply no prefs file yet', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      expect(await readPreferences(testDir)).toEqual({});
      expect(readPreferencesSync(testDir)).toEqual({});
      expect(logged).not.toHaveBeenCalled();
    } finally {
      logged.mockRestore();
    }
  });

  it('flags an unreadable file so callers do not persist state derived from {}', async () => {
    // {} is indistinguishable from "no prefs yet", and a caller that writes
    // derived state back with a plain patch overwrites the keys it could not
    // see. This flag is the only thing separating the two cases.
    await writeFile(
      join(testDir, '.md-redline.json'),
      JSON.stringify({ trustedRoots: ['/vault'] }),
    );
    fault.read = { failuresLeft: Number.MAX_SAFE_INTEGER, code: 'EPERM', attempts: 0 };
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      expect(await readPreferencesResult(testDir)).toEqual({ prefs: {}, unreadable: true });
      expect(readPreferencesSyncResult(testDir)).toEqual({ prefs: {}, unreadable: true });
    } finally {
      logged.mockRestore();
    }
  });

  it('does not flag an absent file, which is the ordinary first run', async () => {
    expect(await readPreferencesResult(testDir)).toEqual({ prefs: {}, unreadable: false });
    expect(readPreferencesSyncResult(testDir)).toEqual({ prefs: {}, unreadable: false });
  });

  it('does not flag a corrupt file, whose bytes the write path quarantines', async () => {
    await writeFile(join(testDir, '.md-redline.json'), '{ not json');

    expect(await readPreferencesResult(testDir)).toEqual({ prefs: {}, unreadable: false });
    expect(readPreferencesSyncResult(testDir)).toEqual({ prefs: {}, unreadable: false });
  });

  it('stays silent for a corrupt file, which the write path quarantines', async () => {
    await writeFile(join(testDir, '.md-redline.json'), '{ not json');
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      expect(await readPreferences(testDir)).toEqual({});
      expect(logged).not.toHaveBeenCalled();
    } finally {
      logged.mockRestore();
    }
  });
});

describe('cross-process file lock', () => {
  it('blocks a second writer until the first releases the lock', async () => {
    // Simulate another process holding the lock by manually creating the
    // lockfile. The next writePreferences call should block until we
    // remove it (or until the stale-lock timeout fires, but the test
    // releases the lock well before then).
    const lockPath = join(testDir, '.md-redline.json.lock');
    await writeFile(lockPath, 'fake-pid');

    let completed = false;
    const writePromise = writePreferences(testDir, { author: 'Locked' }).then((result) => {
      completed = true;
      return result;
    });

    // Give the writer a chance to attempt the lock and back off.
    await new Promise((res) => setTimeout(res, 100));
    expect(completed).toBe(false);

    // Release the foreign lock; the writer should now succeed.
    await rm(lockPath);
    const result = await writePromise;
    expect(completed).toBe(true);
    expect(result).toEqual({ author: 'Locked' });

    // Lock file is gone after the write completes.
    const entries = await readdir(testDir);
    expect(entries.some((e) => e.endsWith('.lock'))).toBe(false);
  });

  it('drops unknown top-level keys from PUT bodies', async () => {
    // Mimic an HTTP body with a mix of known and unknown fields. The sanitizer
    // should silently drop the junk and persist only what matches the schema.
    const result = await writePreferences(testDir, {
      author: 'Alice',
      maliciousKey: { foo: 'bar' },
      __proto__: { polluted: true },
    } as Record<string, unknown>);
    expect(result).toEqual({ author: 'Alice' });
    expect((result as Record<string, unknown>).maliciousKey).toBeUndefined();
    // Confirm Object.prototype was not polluted (object spread does not
    // trigger __proto__ setters per ES spec, but verify regardless).
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('drops wrong-typed fields per key', async () => {
    const result = await writePreferences(testDir, {
      author: 12345, // wrong type
      theme: 'dark', // valid
      trustedRoots: ['/a', 7, '/b'], // mixed
    } as Record<string, unknown>);
    expect(result).toEqual({ theme: 'dark', trustedRoots: ['/a', '/b'] });
  });

  it('sanitizes nested settings.templates entries', async () => {
    const result = await writePreferences(testDir, {
      settings: {
        templates: [
          { label: 'good', text: 'ok' },
          { label: 'bad', text: 999 },
          'string-not-object',
          null,
        ],
        commentMaxLength: 'not-a-number',
        enableResolve: true,
        unknownSetting: 'drop me',
      },
    } as Record<string, unknown>);
    expect(result.settings).toEqual({
      templates: [{ label: 'good', text: 'ok' }],
      enableResolve: true,
    });
  });

  it('preserves mermaidFullscreenPanelCollapsed through the whitelist', async () => {
    const result = await writePreferences(testDir, {
      settings: {
        mermaidFullscreenPanelCollapsed: true,
        unknownSetting: 'drop me',
      },
    } as Record<string, unknown>);
    expect(result.settings).toEqual({ mermaidFullscreenPanelCollapsed: true });
  });

  it('round-trips every client settings field through the whitelist', async () => {
    // DEFAULT_SETTINGS always carries every AppSettings key, so a field added
    // on the client that the server whitelist drops fails this test even if
    // the compile-time exhaustiveness check in SETTING_SANITIZERS is bypassed.
    const full: ClientAppSettings = {
      ...DEFAULT_SETTINGS,
      proseFont: 'sans',
      docWidth: 'wide',
      keepLineBreaks: true,
    };
    const result = await writePreferences(testDir, { settings: full });
    expect(result.settings).toEqual(full);
    expect(await readPreferences(testDir)).toEqual({ settings: full });
  });

  it('preserves proseFont and docWidth through the whitelist', async () => {
    const result = await writePreferences(testDir, {
      settings: {
        proseFont: 'sans',
        docWidth: 'wide',
        unknownSetting: 'drop me',
      },
    } as Record<string, unknown>);
    expect(result.settings).toEqual({ proseFont: 'sans', docWidth: 'wide' });
  });

  it("converts #124's per-word hidden comments on read, and any write persists it", async () => {
    const legacy = {
      settings: {
        keepLineBreaks: true,
        hiddenCommentPrefixes: [
          { prefix: 'vale off', enabled: false },
          { prefix: 'vale on', enabled: false },
          { prefix: 'prettier-ignore', enabled: true },
          { prefix: 'TODO', enabled: true },
        ],
      },
    };
    await writeFile(join(testDir, '.md-redline.json'), JSON.stringify(legacy));
    const converted = {
      keepLineBreaks: true,
      hiddenComments: { shownTools: ['vale'], custom: ['TODO'], customEnabled: true },
    };
    expect((await readPreferences(testDir)).settings).toEqual(converted);

    // A write that never touches settings still rewrites them in the new form.
    await writePreferences(testDir, { author: 'Reviewer' });
    const onDisk = JSON.parse(await readFile(join(testDir, '.md-redline.json'), 'utf-8'));
    expect(onDisk.settings).toEqual(converted);
  });

  it('drops invalid proseFont and docWidth values', async () => {
    const result = await writePreferences(testDir, {
      settings: {
        proseFont: 'comic-sans',
        docWidth: 12,
        quickComment: true,
      },
    } as Record<string, unknown>);
    expect(result.settings).toEqual({ quickComment: true });
  });

  it('sanitizePreferencesPatch returns {} for non-object input', () => {
    expect(sanitizePreferencesPatch(null)).toEqual({});
    expect(sanitizePreferencesPatch('hello')).toEqual({});
    expect(sanitizePreferencesPatch([1, 2, 3])).toEqual({});
    expect(sanitizePreferencesPatch(undefined)).toEqual({});
  });

  it('steals an abandoned (stale) lock file', async () => {
    const lockPath = join(testDir, '.md-redline.json.lock');
    await writeFile(lockPath, 'crashed-pid');
    // Backdate the lock so it looks abandoned (older than LOCK_STALE_MS=30s).
    const ancient = Date.now() / 1000 - 60;
    const { utimes } = await import('fs/promises');
    await utimes(lockPath, ancient, ancient);

    const result = await writePreferences(testDir, { author: 'Steal' });
    expect(result).toEqual({ author: 'Steal' });
  });
});

describe('update-check preferences', () => {
  it('round-trips the updateCheck cache through writePreferences', async () => {
    const cache = { latestKnown: '9.9.9', checkedAt: '2026-07-17T00:00:00.000Z' };
    await writePreferences(testDir, { updateCheck: cache });
    expect((await readPreferences(testDir)).updateCheck).toEqual(cache);
  });

  it('drops malformed updateCheck shapes', () => {
    expect(sanitizePreferencesPatch({ updateCheck: 'yes' })).toEqual({});
    expect(sanitizePreferencesPatch({ updateCheck: { latestKnown: 1 } })).toEqual({});
    expect(
      sanitizePreferencesPatch({ updateCheck: { latestKnown: '1.0.0', checkedAt: 42 } }),
    ).toEqual({});
  });

  it('keeps string updateDismissedVersion and drops junk', () => {
    expect(sanitizePreferencesPatch({ updateDismissedVersion: '0.7.0' })).toEqual({
      updateDismissedVersion: '0.7.0',
    });
    expect(sanitizePreferencesPatch({ updateDismissedVersion: 7 })).toEqual({});
  });
});
