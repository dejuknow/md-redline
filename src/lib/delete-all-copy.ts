/**
 * The confirm text for Delete all, which takes the file's unsent drafts along
 * with its comments. Drafts still loading go too, so they are named while
 * nobody can say there are none.
 */
export function deleteAllMessage(draftCount: number, draftsLoading = false): string {
  return draftCount > 0 || draftsLoading
    ? 'This will permanently delete all comments and drafts. This cannot be undone.'
    : 'This will permanently delete all comments. This cannot be undone.';
}
