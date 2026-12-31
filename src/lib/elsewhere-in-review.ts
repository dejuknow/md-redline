import { getPathBasename, tabDisambiguators } from './path-utils';

/** A file of the review the reader has open, other than the one they are in. */
export interface ElsewhereFile {
  path: string;
  name: string;
  /** The folder that tells it from a file of the same name in the review. */
  folder?: string;
  /** Its open comments, or why they cannot be told: no tab has it, or it could not be read. */
  open: number | 'closed' | 'unread';
}

/**
 * What is left in a review's other files (#504): those with open comments, and
 * those that may have some this page cannot see. One still opening has none yet.
 */
export function elsewhereInReview(
  filePaths: readonly string[],
  activeFilePath: string,
  tabs: readonly { filePath: string; rawMarkdown: string; error: string | null }[],
  openCounts: ReadonlyMap<string, number>,
): ElsewhereFile[] {
  const folders = tabDisambiguators([...filePaths]);
  const files: ElsewhereFile[] = [];
  for (const path of filePaths) {
    if (path === activeFilePath) continue;
    const tab = tabs.find((t) => t.filePath === path);
    const open = !tab
      ? 'closed'
      : !tab.rawMarkdown && tab.error !== null
        ? 'unread'
        : (openCounts.get(path) ?? 0);
    if (open === 0) continue;
    files.push({ path, name: getPathBasename(path) || path, folder: folders.get(path), open });
  }
  return files;
}
