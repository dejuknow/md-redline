import { getPathBasename, tabDisambiguators } from './path-utils';

/** A file of a review, and how many open comments it has. */
export interface ReviewFile {
  path: string;
  name: string;
  /** The folder that tells it from a file of the same name in the review. */
  folder?: string;
  /** Its open comments, or why they cannot be told: no tab has it, it could not be read, or not yet. */
  open: number | 'closed' | 'unread' | 'opening';
}

type Tabs = readonly {
  filePath: string;
  rawMarkdown: string;
  error: string | null;
  isLoading: boolean;
}[];

/** A review's files, in its order. One it was given twice is listed once. */
export function filesInReview(
  filePaths: readonly string[],
  tabs: Tabs,
  openCounts: ReadonlyMap<string, number>,
): ReviewFile[] {
  const paths = [...new Set(filePaths)];
  const folders = tabDisambiguators(paths);
  return paths.map((path) => {
    const tab = tabs.find((t) => t.filePath === path);
    const open = !tab
      ? 'closed'
      : !tab.rawMarkdown && tab.error !== null
        ? 'unread'
        : !tab.rawMarkdown && tab.isLoading
          ? 'opening'
          : (openCounts.get(path) ?? 0);
    return { path, name: getPathBasename(path) || path, folder: folders.get(path), open };
  });
}

/**
 * What is left in a review's other files (#504): those with open comments, and
 * those that may have some this page cannot see. One still opening is left out
 * until it is read.
 */
export function elsewhereInReview(
  filePaths: readonly string[],
  activeFilePath: string,
  tabs: Tabs,
  openCounts: ReadonlyMap<string, number>,
): ReviewFile[] {
  return filesInReview(filePaths, tabs, openCounts).filter(
    (f) => f.path !== activeFilePath && f.open !== 0 && f.open !== 'opening',
  );
}
