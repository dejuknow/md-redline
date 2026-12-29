import { useCallback, type RefObject } from 'react';
import { getPathBasename } from '../lib/path-utils';
import type { SaveState } from './useTabs';
import type { ShowToast } from './useToast';

export type { SaveState };

export interface UseHandoffParams {
  /** Sends edit mode's debounced keystrokes to the save queue now. */
  flushPendingEdits?: () => void;
  activeFilePath: string | null;
  /** The active tab's latest text; its tab entry can lag a render behind. */
  rawMarkdownRef: RefObject<string | undefined>;
  tabs: ReadonlyArray<{ filePath: string; rawMarkdown: string }>;
  getSaveState: (path: string) => SaveState;
  /** Settles once every write queued so far on these files has finished. */
  whenSaved: (filePaths: readonly string[]) => Promise<void>;
  /**
   * Resolves true when the prompt reached the clipboard. With `ready`, the
   * write starts at once and copies only if `ready` resolves true.
   */
  copyAgentPrompt: (
    filePaths: string[],
    ready?: Promise<boolean>,
    draftCount?: number,
  ) => Promise<boolean>;
  captureReferences: (entries: ReadonlyMap<string, string>, origin: 'handoff') => void;
  showToast: ShowToast;
  /** Unsent drafts in these files. A hand off never includes them. */
  draftCountFor?: (filePaths: string[]) => number;
}

/**
 * The Hand off button's flow, and the save check the review banner shares.
 *
 * An agent reads the files on disk, not the tabs, so a handoff waits for any
 * write still out on the files it names, and refuses if one failed (a
 * conflict, a server error). The diff reference for each handed-off file
 * is its text at the click, recorded only once the clipboard write succeeds:
 * a failed copy hands nothing off, and a file the picker left out (even the
 * active one) keeps its reference.
 */
export function useHandoff({
  flushPendingEdits,
  activeFilePath,
  rawMarkdownRef,
  tabs,
  getSaveState,
  whenSaved,
  copyAgentPrompt,
  captureReferences,
  showToast,
  draftCountFor,
}: UseHandoffParams) {
  const ensureSaved = useCallback(
    async (filePaths: string[], isWanted: () => boolean = () => true): Promise<boolean> => {
      // Saves are local and usually land in milliseconds, so wait rather than
      // make the reviewer click again. Hand off starts its clipboard write
      // before this wait, since Safari refuses one that begins after it (#226).
      // Edit mode's last keystrokes wait out a debounce before their save is
      // queued; sent now, they are part of what the agent reads.
      flushPendingEdits?.();
      // Only these files' writes: another tab's stalled save is no reason to wait.
      if (filePaths.some((path) => getSaveState(path) === 'saving')) await whenSaved(filePaths);
      // Only a failure refuses. A write queued after the wait began is an edit
      // made after the click, not part of what is being handed off.
      const failed = filePaths.find((path) => getSaveState(path) === 'failed');
      if (failed === undefined) return true;
      if (isWanted()) {
        showToast(
          `${getPathBasename(failed)} didn't save, so an agent would miss your latest changes.`,
          'error',
        );
      }
      return false;
    },
    [flushPendingEdits, getSaveState, whenSaved, showToast],
  );

  /** The current text of each named file that is open in a tab. */
  const contentsOf = useCallback(
    (filePaths: string[]): Map<string, string> => {
      const contents = new Map<string, string>();
      for (const path of filePaths) {
        const content =
          path === activeFilePath
            ? rawMarkdownRef.current
            : tabs.find((t) => t.filePath === path)?.rawMarkdown;
        if (content !== undefined) contents.set(path, content);
      }
      return contents;
    },
    [activeFilePath, rawMarkdownRef, tabs],
  );

  /** Resolves true when the prompt reached the clipboard. */
  const handOff = useCallback(
    async (filePaths: string[]): Promise<boolean> => {
      if (filePaths.length === 0) return false;
      // Edit mode's debounced keystrokes join the save queue first, so the
      // clipboard path below sees their save as out.
      flushPendingEdits?.();
      // Read before waiting: the text at the click is what is being handed
      // off, and the pending write is that same text on its way to disk.
      const atClick = contentsOf(filePaths);
      // With a save still out, start the clipboard write now and let the
      // prompt land once the save has: Safari refuses a write that begins
      // after an await, outside the click's own task (#226).
      // The copy's own success toast carries the drafts note; a second toast
      // would replace it. Extra arguments only when there are drafts.
      const drafts = draftCountFor?.(filePaths) ?? 0;
      const copy = (ready?: Promise<boolean>) =>
        drafts > 0
          ? copyAgentPrompt(filePaths, ready, drafts)
          : ready
            ? copyAgentPrompt(filePaths, ready)
            : copyAgentPrompt(filePaths);
      const copied = filePaths.some((path) => getSaveState(path) === 'saving')
        ? await copy(ensureSaved(filePaths))
        : (await ensureSaved(filePaths)) && (await copy());
      if (!copied) return false;
      captureReferences(atClick, 'handoff');
      return true;
    },
    [
      flushPendingEdits,
      ensureSaved,
      contentsOf,
      getSaveState,
      copyAgentPrompt,
      captureReferences,
      draftCountFor,
    ],
  );

  /**
   * The banner's sends and finishes, run at the click: read the session files' text now
   * (the active tab may change while the request is out), wait for their
   * saves, and hand back the commit that records that text once the send
   * succeeds. Only the session's files move, never the active tab as such.
   * `isWanted` is asked before a failed save is reported.
   */
  const prepareSend = useCallback(
    async (filePaths: string[], isWanted?: () => boolean): Promise<(() => void) | null> => {
      const atClick = contentsOf(filePaths);
      if (!(await ensureSaved(filePaths, isWanted))) return null;
      return () => captureReferences(atClick, 'handoff');
    },
    [contentsOf, ensureSaved, captureReferences],
  );

  return { handOff, ensureSaved, prepareSend };
}
