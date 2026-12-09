import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, readFile, readdir, stat, writeFile, mkdir } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  deleteDraft,
  draftsFilePath,
  dropDrafts,
  listDrafts,
  moveDrafts,
  parseStoredDraft,
  upsertDraft,
  TOMBSTONE_TTL_MS,
  type DraftsFile,
  type StoredDraft,
} from './comment-drafts';

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'md-redline-drafts-'));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

function draft(over: Partial<StoredDraft> = {}): StoredDraft {
  return {
    id: 'draft:a',
    commentId: 'c-a',
    file: '/docs/a.md',
    author: 'Dennis',
    text: 'hello',
    prefillPristine: false,
    failed: false,
    selection: { text: 'word', contextBefore: 'b', contextAfter: 'a', offset: 3 },
    underDiff: false,
    docHash: 'h1',
    rev: 1,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

describe('comment draft store', () => {
  it('upsert then list returns the draft for its file only', async () => {
    await upsertDraft(home, draft());
    await upsertDraft(home, draft({ id: 'draft:b', file: '/docs/b.md' }));
    const list = await listDrafts(home, ['/docs/a.md']);
    expect(list.map((d) => d.id)).toEqual(['draft:a']);
    expect(await listDrafts(home, [])).toEqual([]);
  });

  it('an older rev never replaces a newer one', async () => {
    await upsertDraft(home, draft({ rev: 2, text: 'two' }));
    const r = await upsertDraft(home, draft({ rev: 1, text: 'one' }));
    expect(r.applied).toBe(false);
    expect(r.current?.text).toBe('two');
    const list = await listDrafts(home, ['/docs/a.md']);
    expect(list[0].rev).toBe(2);
  });

  it('an equal rev is not applied and returns the stored record', async () => {
    await upsertDraft(home, draft({ rev: 2, text: 'first' }));
    const r = await upsertDraft(home, draft({ rev: 2, text: 'second' }));
    expect(r.applied).toBe(false);
    expect(r.current?.text).toBe('first');
  });

  it('a tombstone blocks a late older update', async () => {
    await upsertDraft(home, draft({ rev: 1 }));
    await deleteDraft(home, 'draft:a', '/docs/a.md', 2);
    const r = await upsertDraft(home, draft({ rev: 1 }));
    expect(r.applied).toBe(false);
    expect(await listDrafts(home, ['/docs/a.md'])).toEqual([]);
  });

  it('an undo writes a newer rev past the tombstone', async () => {
    await upsertDraft(home, draft({ rev: 1 }));
    await deleteDraft(home, 'draft:a', '/docs/a.md', 2);
    const r = await upsertDraft(home, draft({ rev: 3 }));
    expect(r.applied).toBe(true);
    expect(await listDrafts(home, ['/docs/a.md'])).toHaveLength(1);
  });

  it('two writers never drop each other drafts', async () => {
    // A second copy of the module has its own in-process write chain and its
    // own held-lock table, so only the lock file serializes the two, as it
    // would between two server processes.
    vi.resetModules();
    const other = await import('./comment-drafts');
    const ids = Array.from({ length: 20 }, (_, i) => `draft:${i}`);
    await Promise.all(
      ids.map((id, i) =>
        (i % 2 === 0 ? { upsertDraft } : other).upsertDraft(
          home,
          draft({ id, commentId: `c-${i}` }),
        ),
      ),
    );
    const list = await listDrafts(home, ['/docs/a.md']);
    expect(list.map((d) => d.id).sort()).toEqual([...ids].sort());
  });

  it('the file is written private (POSIX only)', async () => {
    if (process.platform === 'win32') return;
    await upsertDraft(home, draft());
    expect((await stat(draftsFilePath(home))).mode & 0o777).toBe(0o600);
    expect((await stat(join(home, '.md-redline'))).mode & 0o777).toBe(0o700);
  });

  it('a corrupt file is quarantined and treated as empty', async () => {
    await mkdir(join(home, '.md-redline'), { recursive: true });
    await writeFile(draftsFilePath(home), '{ not json');
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await listDrafts(home, ['/docs/a.md'])).toEqual([]);
    await upsertDraft(home, draft());
    err.mockRestore();
    const names = await readdir(join(home, '.md-redline'));
    expect(names.some((n) => n.startsWith('drafts.json.corrupt-'))).toBe(true);
    expect(await listDrafts(home, ['/docs/a.md'])).toHaveLength(1);
  });

  it('tombstones older than a day are dropped on the next write', async () => {
    const t0 = 1_000_000;
    await upsertDraft(home, draft(), { now: () => t0 });
    await deleteDraft(home, 'draft:a', '/docs/a.md', 2, { now: () => t0 });
    const read = async () =>
      JSON.parse(await readFile(draftsFilePath(home), 'utf-8')) as DraftsFile;
    expect((await read()).tombstones['draft:a']).toBeDefined();
    await upsertDraft(home, draft({ id: 'draft:b' }), { now: () => t0 + TOMBSTONE_TTL_MS + 1 });
    expect((await read()).tombstones['draft:a']).toBeUndefined();
  });

  it('a delete is idempotent', async () => {
    await upsertDraft(home, draft());
    await deleteDraft(home, 'draft:a', '/docs/a.md', 2);
    await expect(deleteDraft(home, 'draft:a', '/docs/a.md', 2)).resolves.toBe(2);
    expect(await listDrafts(home, ['/docs/a.md'])).toEqual([]);
  });

  it('a delete returns the highest rev it tombstoned', async () => {
    await upsertDraft(home, draft({ rev: 5 }));
    expect(await deleteDraft(home, 'draft:a', '/docs/a.md', 2)).toBe(5);
    expect(await deleteDraft(home, 'draft:a', '/docs/a.md', 3)).toBe(5);
  });

  it('an upsert or delete naming another file than the stored one is refused', async () => {
    await upsertDraft(home, draft());
    await expect(upsertDraft(home, draft({ rev: 2, file: '/docs/other.md' }))).rejects.toThrow(
      /different file/,
    );
    await expect(deleteDraft(home, 'draft:a', '/docs/other.md', 5)).rejects.toThrow(
      /different file/,
    );
    expect(await listDrafts(home, ['/docs/a.md'])).toHaveLength(1);
  });

  it('parseStoredDraft rejects malformed bodies', () => {
    expect(parseStoredDraft(draft())).not.toBeNull();
    expect(parseStoredDraft({ ...draft(), rev: 'x' })).toBeNull();
    expect(parseStoredDraft({ ...draft(), selection: null })).toBeNull();
    expect(parseStoredDraft(null)).toBeNull();
  });
});

describe('drafts following a file', () => {
  async function seed() {
    await upsertDraft(home, draft({ id: 'draft:1', text: 'one' }));
    await upsertDraft(home, draft({ id: 'draft:2', text: 'two', rev: 4 }));
    await upsertDraft(home, draft({ id: 'draft:3', file: '/docs/b.md', text: 'other' }));
  }

  it('moveDrafts re-points every draft of a file and keeps ids and text', async () => {
    await seed();
    expect(await moveDrafts(home, '/docs/a.md', '/docs/c.md')).toBe(2);
    const moved = await listDrafts(home, ['/docs/c.md']);
    expect(moved.map((d) => [d.id, d.file, d.text, d.rev]).sort()).toEqual([
      ['draft:1', '/docs/c.md', 'one', 1],
      ['draft:2', '/docs/c.md', 'two', 4],
    ]);
    expect(await listDrafts(home, ['/docs/a.md'])).toEqual([]);
    expect((await listDrafts(home, ['/docs/b.md'])).map((d) => d.text)).toEqual(['other']);
  });

  it('moveDrafts with nothing to move returns 0', async () => {
    await seed();
    expect(await moveDrafts(home, '/docs/none.md', '/docs/c.md')).toBe(0);
  });

  it('dropDrafts removes every draft of a file and leaves the rest', async () => {
    await seed();
    expect(await dropDrafts(home, '/docs/a.md')).toBe(2);
    expect(await listDrafts(home, ['/docs/a.md'])).toEqual([]);
    expect((await listDrafts(home, ['/docs/b.md'])).map((d) => d.id)).toEqual(['draft:3']);
  });
});
