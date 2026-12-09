/**
 * A path under an allowed root whose folder does not exist (a deleted folder,
 * a removed worktree): not found, rather than refused. A missing folder
 * outside the roots is still refused, so it tells nothing about what exists
 * there (see resolveAndValidate in index.ts).
 */
export class PathMissingError extends Error {
  readonly path: string;
  constructor(path: string) {
    super(`Not found: ${path}`);
    this.path = path;
    this.name = 'PathMissingError';
  }
}
