import { describe, it, expect } from 'vitest';
import { nearestExistingFolder } from './nearest-folder';

function statusFrom(existing: string[], refused: string[] = []) {
  const asked: string[] = [];
  const status = async (dir: string) => {
    asked.push(dir);
    if (refused.includes(dir)) return 403;
    return existing.includes(dir) ? 200 : 404;
  };
  return { status, asked };
}

describe('nearestExistingFolder', () => {
  it('returns the folder itself when it exists', async () => {
    const { status, asked } = statusFrom(['/home/user/notes']);
    expect(await nearestExistingFolder('/home/user/notes', status)).toBe('/home/user/notes');
    expect(asked).toEqual(['/home/user/notes']);
  });

  it('walks up past folders that are gone', async () => {
    const { status } = statusFrom(['/home/user']);
    expect(await nearestExistingFolder('/home/user/worktree/docs', status)).toBe('/home/user');
  });

  it('stops at a refused folder, which still exists', async () => {
    const { status } = statusFrom([], ['/home/user/private']);
    expect(await nearestExistingFolder('/home/user/private/gone', status)).toBe(
      '/home/user/private',
    );
  });

  it('stops at the root when nothing answers', async () => {
    const { status } = statusFrom([]);
    expect(await nearestExistingFolder('/a/b', status)).toBe('/');
  });

  it('handles a Windows drive root', async () => {
    const { status } = statusFrom(['C:\\']);
    expect(await nearestExistingFolder('C:\\work\\gone', status)).toBe('C:\\');
  });
});
