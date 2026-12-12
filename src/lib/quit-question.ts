/**
 * The questions asked before the page goes while a file's text is still not
 * on disk, once the wait for writes is over: the desktop app's quit (Keep
 * editing / Quit anyway), and a reload from the page's own Reload buttons
 * (Keep editing / Reload anyway).
 */

/** What the shell reads back from `__mdrConfirmQuit` and `__mdrQuitAnswer`. */
export type QuitAnswer = 'quit' | 'asking' | 'stay';

const SHOWN_NAMES = 3;

/**
 * Names the files whose edits would be lost, a few by name and the rest
 * counted. Two files with the same name are told apart by their folder.
 */
export function quitQuestionMessage(paths: string[]): string {
  return unsavedQuestion(paths, 'Quit');
}

/** The same question, for a reload. */
export function reloadQuestionMessage(paths: string[]): string {
  return unsavedQuestion(paths, 'Reload');
}

function unsavedQuestion(paths: string[], verb: 'Quit' | 'Reload'): string {
  const parts = paths.map((p) => p.split(/[\\/]/).filter(Boolean));
  const base = (segs: string[]) => segs[segs.length - 1] ?? '';
  const names = parts.map((segs, i) => {
    const name = base(segs) || paths[i];
    const shared = parts.filter((other) => base(other) === base(segs)).length > 1;
    return shared && segs.length > 1 ? `${segs[segs.length - 2]}/${name}` : name;
  });
  let list: string;
  if (names.length <= 1) list = names[0] ?? 'this file';
  else if (names.length <= SHOWN_NAMES)
    list = `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  else {
    const rest = names.length - (SHOWN_NAMES - 1);
    list = `${names.slice(0, SHOWN_NAMES - 1).join(', ')} and ${rest} more files`;
  }
  return `Edits to ${list} aren't saved to disk yet. ${verb} anyway and lose them?`;
}
