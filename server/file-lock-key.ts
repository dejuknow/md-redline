/**
 * The key a file's write lock, and the file-action busy marks and
 * generations, are stored under. On macOS and Windows the default volume
 * ignores case and Unicode normalization, so `B.md`, `b.md` and a decomposed
 * spelling of the same name are one file and must share one key: a request
 * for a name that does not exist yet keeps the spelling it was given, and
 * would otherwise slip past a lock held under another spelling. Folding can
 * only make two keys equal, never split one, so at worst two different files
 * on a case-sensitive volume wait for each other. Elsewhere the key is the
 * path as is.
 */
export function fileLockKey(path: string, platformName: NodeJS.Platform): string {
  if (platformName !== 'darwin' && platformName !== 'win32') return path;
  return path.normalize('NFC').toLowerCase();
}
