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
} from './comment-drafts';
import type { DraftsFile, StoredDraft } from './draft-texts';

let home: string;

/** The drafts of `files`, with a readable drafts file there. */
async function list(...files: string[]): Promise<StoredDraft[]> {
  const drafts = await listDrafts(home, files);
  if (!drafts) throw new Error('no readable drafts file');
  return drafts;
}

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
    const found = await list('/docs/a.md');
    expect(found.map((d) => d.id)).toEqual(['draft:a']);
    expect(await listDrafts(home, [])).toEqual([]);
  });

  it('an older rev never replaces a newer one', async () => {
    await upsertDraft(home, draft({ rev: 2, text: 'two' }));
    const r = await upsertDraft(home, draft({ rev: 1, text: 'one' }));
    expect(r.applied).toBe(false);
    expect(r.current?.text).toBe('two');
    const found = await list('/docs/a.md');
    expect(found[0].rev).toBe(2);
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
    const found = await list('/docs/a.md');
    expect(found.map((d) => d.id).sort()).toEqual([...ids].sort());
  });

  it('the file is written private (POSIX only)', async () => {
    if (process.platform === 'win32') return;
    await upsertDraft(home, draft());
    expect((await stat(draftsFilePath(home))).mode & 0o777).toBe(0o600);
    expect((await stat(join(home, '.md-redline'))).mode & 0o777).toBe(0o700);
  });

  it('a corrupt file is quarantined, and is not an empty one', async () => {
    await mkdir(join(home, '.md-redline'), { recursive: true });
    await writeFile(draftsFilePath(home), '{ not json');
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    // Not the same as no drafts: a page that has some keeps them.
    expect(await listDrafts(home, ['/docs/a.md'])).toBeNull();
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
    await expect(deleteDraft(home, 'draft:a', '/docs/a.md', 2)).resolves.toMatchObject({ rev: 2 });
    expect(await listDrafts(home, ['/docs/a.md'])).toEqual([]);
  });

  it('a delete returns the highest rev it tombstoned', async () => {
    await upsertDraft(home, draft({ rev: 5 }));
    expect((await deleteDraft(home, 'draft:a', '/docs/a.md', 2)).rev).toBe(5);
    expect((await deleteDraft(home, 'draft:a', '/docs/a.md', 3)).rev).toBe(5);
  });

  it("an older page's rewording is a text of its own, though it keeps the comment id", async () => {
    await upsertDraft(home, draft({ commentId: 'C' }), { basedOn: [] });
    await upsertDraft(home, draft({ commentId: 'C', rev: 2, text: 'reworded' }));
    const [stored] = await list('/docs/a.md');
    expect(stored).toMatchObject({ text: 'reworded', seen: ['C'] });
    expect(stored.commentId).not.toBe('C');
    // A page of today still shows the first text, and only moves it.
    const moved = draft({ commentId: 'C', rev: 2, docHash: 'moved', updatedAt: 9 });
    expect(await upsertDraft(home, moved, { basedOn: ['C'] })).toMatchObject({
      applied: false,
      current: { text: 'reworded' },
    });
    expect(await list('/docs/a.md')).toEqual([stored]);
  });

  it('an older page rewording what was posted meanwhile leaves a draft of its own', async () => {
    await upsertDraft(home, draft({ commentId: 'C' }), { basedOn: [] });
    await deleteDraft(home, 'draft:a', '/docs/a.md', 2, { basedOn: ['C'] });
    await upsertDraft(home, draft({ commentId: 'C', rev: 3, text: 'reworded' }));
    // Posted as C is the first text. This one is not in the document.
    const [stored] = await list('/docs/a.md');
    expect(stored).toMatchObject({ text: 'reworded', seen: ['C'] });
    expect(stored.commentId).not.toBe('C');
    // And the posted one stays gone, however late a write of it comes.
    const late = await upsertDraft(home, draft({ commentId: 'C' }), { basedOn: [] });
    expect(late.applied).toBe(false);
    expect(await list('/docs/a.md')).toEqual([stored]);
  });

  it("an older page's move keeps the text's id, and its delete holds", async () => {
    await upsertDraft(home, draft({ commentId: 'X' }), { basedOn: [] });
    await upsertDraft(home, draft({ commentId: 'Y', rev: 2, text: 'two' }), { basedOn: ['X'] });
    await upsertDraft(home, draft({ commentId: 'X', rev: 3, text: 'two', docHash: 'moved' }));
    expect(await list('/docs/a.md')).toMatchObject([
      { commentId: 'Y', docHash: 'moved', seen: ['X'] },
    ]);
    await deleteDraft(home, 'draft:a', '/docs/a.md', 4);
    const late = await upsertDraft(home, draft({ commentId: 'Y' }), { basedOn: ['X'] });
    expect(late).toEqual({ applied: false, current: null });
  });

  it('what a draft took the place of survives the file', async () => {
    await upsertDraft(home, draft({ commentId: 'X' }), { basedOn: [] });
    await upsertDraft(home, draft({ commentId: 'Y', rev: 2 }), { basedOn: ['X'] });
    expect(await list('/docs/a.md')).toMatchObject([{ commentId: 'Y', seen: ['X'] }]);
    await deleteDraft(home, 'draft:a', '/docs/a.md', 3, { basedOn: ['Y'] });
    const raw = JSON.parse(await readFile(draftsFilePath(home), 'utf-8')) as DraftsFile;
    expect(raw.tombstones['draft:a'].seen).toEqual(['X', 'Y']);
  });

  it("two server processes keep two windows' texts apart", async () => {
    vi.resetModules();
    const other = await import('./comment-drafts');
    await upsertDraft(home, draft({ commentId: 'X' }), { basedOn: [] });
    await Promise.all([
      upsertDraft(home, draft({ commentId: 'Y', rev: 2 }), { basedOn: ['X'] }),
      other.upsertDraft(home, draft({ commentId: 'Z', rev: 2 }), { basedOn: ['X'] }),
    ]);
    expect((await list('/docs/a.md')).map((d) => d.commentId).sort()).toEqual(['Y', 'Z']);
  });

  it('a write by texts never reaches a file the caller may not open', async () => {
    const secret = draft({ commentId: 'S', file: '/private/s.md', text: 'secret' });
    await upsertDraft(home, secret, { basedOn: [] });
    const mayOpen = async (file: string) => !file.startsWith('/private/');
    const mine = { rev: 9, updatedAt: 9 };
    for (const [over, basedOn] of [
      [{ commentId: 'Y' }, []],
      [{ id: 'draft:z', commentId: 'Y' }, ['S']],
      [{ id: 'draft:z', commentId: 'S' }, []],
    ] as const) {
      const write = upsertDraft(home, draft({ ...mine, ...over }), {
        basedOn: [...basedOn],
        mayOpen,
      });
      await expect(write).rejects.toThrow(/different file/);
    }
    for (const id of ['draft:a', 'draft:z']) {
      const del = deleteDraft(home, id, '/docs/a.md', 9, { basedOn: ['S'], mayOpen });
      await expect(del).rejects.toThrow(/different file/);
    }
    expect(await list('/private/s.md')).toMatchObject([secret]);
    // One it may open: the draft went along when its file was renamed.
    await moveDrafts(home, '/private/s.md', '/docs/new.md');
    const next = await upsertDraft(home, draft({ ...mine, commentId: 'Y' }), {
      basedOn: ['S'],
      mayOpen,
    });
    expect(next.current).toMatchObject({ file: '/docs/new.md', commentId: 'Y' });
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
    const moved = await list('/docs/c.md');
    expect(moved.map((d) => [d.id, d.file, d.text, d.rev]).sort()).toEqual([
      ['draft:1', '/docs/c.md', 'one', 1],
      ['draft:2', '/docs/c.md', 'two', 4],
    ]);
    expect(await listDrafts(home, ['/docs/a.md'])).toEqual([]);
    expect((await list('/docs/b.md')).map((d) => d.text)).toEqual(['other']);
  });

  it('moveDrafts with nothing to move returns 0', async () => {
    await seed();
    expect(await moveDrafts(home, '/docs/none.md', '/docs/c.md')).toBe(0);
  });

  it('dropDrafts removes every draft of a file and leaves the rest', async () => {
    await seed();
    expect(await dropDrafts(home, '/docs/a.md')).toBe(2);
    expect(await listDrafts(home, ['/docs/a.md'])).toEqual([]);
    expect((await list('/docs/b.md')).map((d) => d.id)).toEqual(['draft:3']);
  });

  it('a write still on its way cannot bring back what dropDrafts took', async () => {
    await upsertDraft(home, draft({ commentId: 'X' }), { basedOn: [] });
    await dropDrafts(home, '/docs/a.md');
    const late = await upsertDraft(home, draft({ commentId: 'X' }), { basedOn: [] });
    expect(late.applied).toBe(false);
    expect(await list('/docs/a.md')).toEqual([]);
  });
});
