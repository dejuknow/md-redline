/**
 * The confirm text for Delete all, which takes the file's unsent drafts along
 * with its comments.
 */
export function deleteAllMessage(draftCount: number): string {
  return draftCount > 0
    ? 'This will permanently delete all comments and drafts. This cannot be undone.'
    : 'This will permanently delete all comments. This cannot be undone.';
}
