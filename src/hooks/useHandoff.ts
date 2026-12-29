import { useCallback, type RefObject } from 'react';
import { parseComments } from '../lib/comment-parser';
import { getPathBasename } from '../lib/path-utils';
import type { MdComment } from '../types';
import type { HandedOff } from './useHandedOff';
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
  /** Where a review's send is remembered, so Hand off does not count it again. */
  handedOff?: Pick<HandedOff, 'read' | 'give' | 'tellEdits'>;
  /** The file's text on disk, for one whose own text could not be saved. */
  diskTextOf?: (path: string) => string | undefined;
}

/** A review's files, ready to go back to the agent (`prepareSend`). */
export interface PreparedSend {
  /** A file whose latest changes are not on disk, so the agent would miss them; null when all are. */
  unsaved: string | null;
  /** Whether the agent will find the comment, as the files are on disk. */
  isOnDisk: (commentId: string) => boolean;
  /**
   * Run once the agent has the files, with the comments that went along (none
   * for an end without any): what it was given is remembered, and the diff
   * reference moves to the text it has, unless nothing was sent.
   */
  commit: (sentIds?: readonly string[]) => void;
}

/** The toast for a file whose text could not be saved before it was needed. */
export function didntSaveMessage(filePath: string): string {
  return `${getPathBasename(filePath)} didn't save, so an agent would miss your latest changes.`;
}

function commentsIn(text: string | undefined): MdComment[] {
  if (text === undefined) return [];
  try {
    return parseComments(text).comments;
  } catch {
    return [];
  }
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
  handedOff,
  diskTextOf,
}: UseHandoffParams) {
  /** Waits for the files' writes, and names those that failed. */
  const settleSaves = useCallback(
    async (filePaths: string[]): Promise<string[]> => {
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
      return filePaths.filter((path) => getSaveState(path) === 'failed');
    },
    [flushPendingEdits, getSaveState, whenSaved],
  );

  const ensureSaved = useCallback(
    async (filePaths: string[]): Promise<boolean> => {
      const [failed] = await settleSaves(filePaths);
      if (failed === undefined) return true;
      showToast(didntSaveMessage(failed), 'error');
      return false;
    },
    [settleSaves, showToast],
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
   * The banner's sends and finishes, run at the click: read the session files'
   * text now (the active tab may change while the request is out) and wait for
   * their saves. A file that failed is named rather than refused here: a Send
   * says so and stops, and an end asks the reader first. Only the session's
   * files are recorded, never the active tab as such.
   */
  const prepareSend = useCallback(
    async (filePaths: string[]): Promise<PreparedSend> => {
      const atClick = contentsOf(filePaths);
      const failed = new Set(await settleSaves(filePaths));
      // Only edits that reached the disk are on record, and the server tells
      // the agent of those either way.
      const edits = filePaths.map((path) => ({ path, edit: handedOff?.read(path)?.edit }));
      const readable = new Map(
        filePaths.map((path) => [
          path,
          commentsIn(failed.has(path) ? diskTextOf?.(path) : atClick.get(path)),
        ]),
      );
      const [unsaved = null] = failed;
      return {
        unsaved,
        isOnDisk: (id) =>
          failed.size === 0 || [...readable.values()].some((list) => list.some((c) => c.id === id)),
        commit: (sentIds = []) => {
          if (sentIds.length === 0) {
            handedOff?.tellEdits(edits);
            return;
          }
          const sent = new Set(sentIds);
          handedOff?.give(
            edits
              .map(({ path, edit }) => ({
                path,
                edit,
                comments: readable.get(path)!.filter((c) => sent.has(c.id)),
              }))
              .filter(({ edit, comments }) => edit || comments.length > 0),
          );
          captureReferences(new Map([...atClick].filter(([path]) => !failed.has(path))), 'handoff');
        },
      };
    },
    [contentsOf, settleSaves, captureReferences, handedOff, diskTextOf],
  );

  return { handOff, ensureSaved, prepareSend };
}
