/**
 * A path under an allowed root whose folder does not exist (a deleted folder,
 * a removed worktree): not found, rather than refused. A missing folder
 * outside the roots is still refused, so it tells nothing about what exists
 * there (see resolveAndValidate in index.ts).
 */
export class PathMissingError extends Error {
  /** The path as asked for. */
  readonly path: string;
  /** Where it would be, through any symlink or alias above it: what its real
   *  path will read as once it exists. */
  readonly canonicalPath: string;
  constructor(path: string, canonicalPath: string) {
    super(`Not found: ${path}`);
    this.path = path;
    this.canonicalPath = canonicalPath;
    this.name = 'PathMissingError';
  }
}
