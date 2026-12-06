import { describe, it, expect } from 'vitest';
import { nearestExistingFolder } from './nearest-folder';

function statusFrom(codes: Record<string, number>) {
  const asked: string[] = [];
  const status = async (dir: string) => {
    asked.push(dir);
    return codes[dir] ?? 404;
  };
  return { status, asked };
}

describe('nearestExistingFolder', () => {
  it('returns the folder itself when it opens', async () => {
    const { status, asked } = statusFrom({ '/home/user/notes': 200 });
    expect(await nearestExistingFolder('/home/user/notes', status)).toBe('/home/user/notes');
    expect(asked).toEqual(['/home/user/notes']);
  });

  it('walks up past folders that are gone or are no longer folders', async () => {
    const { status } = statusFrom({ '/home/user/worktree': 400, '/home/user': 200 });
    expect(await nearestExistingFolder('/home/user/worktree/docs', status)).toBe('/home/user');
  });

  it('gives up at a refused folder rather than opening its Allow card', async () => {
    // A deleted trusted root: its parent sits outside the allowed folders.
    const { status } = statusFrom({ '/home/user/worktrees': 403 });
    expect(await nearestExistingFolder('/home/user/worktrees/feat/docs', status)).toBeNull();
  });

  it('gives up on a server error or no answer', async () => {
    expect(await nearestExistingFolder('/a/b', statusFrom({ '/a/b': 500 }).status)).toBeNull();
    expect(await nearestExistingFolder('/a/b', statusFrom({ '/a': 0 }).status)).toBeNull();
  });

  it('gives up past the root', async () => {
    expect(await nearestExistingFolder('/a/b', statusFrom({}).status)).toBeNull();
  });

  it('handles a Windows drive root', async () => {
    const { status } = statusFrom({ 'C:\\': 200 });
    expect(await nearestExistingFolder('C:\\work\\gone', status)).toBe('C:\\');
  });
});
