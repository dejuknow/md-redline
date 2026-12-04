import { mkdtemp, rm, stat, utimes, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { SAME_VERSION_MS, ensureMtimeMoved } from './mtime-step';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function fileAt(mtimeMs: number): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'mdr-mtime-step-'));
  dirs.push(dir);
  const path = join(dir, 'a.md');
  await writeFile(path, 'x');
  await utimes(path, new Date(mtimeMs), new Date(mtimeMs));
  return path;
}

describe('ensureMtimeMoved', () => {
  it('moves an mtime that landed within the same-version window past it', async () => {
    const before = Date.UTC(2026, 0, 1, 12, 0, 0, 500);
    const path = await fileAt(before);
    await ensureMtimeMoved(path, before);
    const after = (await stat(path)).mtimeMs;
    expect(Math.abs(after - before)).toBeGreaterThan(SAME_VERSION_MS);
  });
  it('leaves an mtime that already moved far enough alone', async () => {
    const before = Date.UTC(2026, 0, 1, 12, 0, 0, 500);
    const path = await fileAt(before + 50);
    await ensureMtimeMoved(path, before);
    expect((await stat(path)).mtimeMs).toBeCloseTo(before + 50, 0);
  });
});
