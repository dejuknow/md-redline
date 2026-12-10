/**
 * The desktop app's quit question (Keep editing / Quit anyway), asked when a
 * file's text is still not on disk once the quit's wait for writes is over.
 */

/** What the shell reads back from `__mdrConfirmQuit` and `__mdrQuitAnswer`. */
export type QuitAnswer = 'quit' | 'asking' | 'stay';

const SHOWN_NAMES = 3;

/** Names the files whose edits would be lost, a few by name and the rest counted. */
export function quitQuestionMessage(paths: string[]): string {
  const names = paths.map((p) => p.split(/[\\/]/).pop() || p);
  let list: string;
  if (names.length <= 1) list = names[0] ?? 'this file';
  else if (names.length <= SHOWN_NAMES)
    list = `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  else {
    const rest = names.length - (SHOWN_NAMES - 1);
    list = `${names.slice(0, SHOWN_NAMES - 1).join(', ')} and ${rest} more files`;
  }
  return `Edits to ${list} aren't saved to disk: the file changed or was deleted on disk, or a save failed. Quit anyway and lose them?`;
}
