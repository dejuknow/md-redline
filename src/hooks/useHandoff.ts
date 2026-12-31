import { useCallback, type RefObject } from 'react';
import { parseComments } from '../lib/comment-parser';
import { getPathBasename } from '../lib/path-utils';
import type { MdComment } from '../types';
import type { DiffReference } from './useDiffSnapshot';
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
  /**
   * Settles once every write queued so far on this file has finished. False when
   * the agent wrote it first and some of the reader's words did not get back in:
   * they are told of it.
   */
  whenSaved: (filePath: string) => Promise<boolean>;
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
  /** Sets a file's reference where it has none (useDiffSnapshot). */
  seedReference: (path: string, reference: DiffReference) => void;
  showToast: ShowToast;
  /** Unsent drafts in these files. A hand off never includes them. */
  draftCountFor?: (filePaths: string[]) => number;
  /** Where a review's send is remembered, so Hand off does not count it again. */
  giveHandedOff?: HandedOff['give'];
  /** The file's text on disk, for one whose own text could not be saved. */
  diskTextOf?: (path: string) => string | undefined;
  /** Whether the file is known to be deleted (or moved), its tab still open. */
  isDeleted?: (path: string) => boolean;
}

/** A review's files, ready to go back to the agent (`prepareSend`). */
export interface PreparedSend {
  /** Files whose latest changes are not on disk, so the agent would miss them. */
  unsaved: readonly string[];
  /**
   * Files that were deleted, some of them unsaved as well. The agent has none of
   * what is in their tabs, so they are left out, and need not hold up the others.
   */
  deleted: readonly string[];
  /**
   * There when what the reader asked to send is not in the files after all, so
   * none of it should go: why, or '' when they have been told (a new comment
   * came back as a draft, say). Comes before `unsaved`, whose notice would
   * take the place of that one.
   */
  stopped?: string;
  /** Each file's comments as the agent will find them, on disk. */
  onDisk: ReadonlyMap<string, readonly MdComment[]>;
  /**
   * Run once comments went out: they are remembered as given, and the diff
   * reference moves to the text the agent has. Queued ones are not given yet:
   * the session tells when they are (`useSentToHandedOff`). With
   * `keepReferences` the reference is only set where there is none: the reader
   * is still reading what the agent changed in its last round.
   */
  commit: (
    sentIds: readonly string[],
    queued?: boolean,
    options?: { keepReferences?: boolean },
  ) => void;
}

/** The toast for a file whose text could not be saved before it was needed. */
export function didntSaveMessage(filePath: string): string {
  return `${getPathBasename(filePath)} didn't save, so an agent would miss your latest changes.`;
}

const deletedMessage = (filePath: string) =>
  `${getPathBasename(filePath)} was deleted, so an agent can't read it.`;

const goneMessage = (filePath: string) =>
  `${getPathBasename(filePath)} was closed or deleted before it saved, so nothing was sent.`;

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
  seedReference,
  showToast,
  draftCountFor,
  giveHandedOff,
  diskTextOf,
  isDeleted,
}: UseHandoffParams) {
  /**
   * Waits for the files' writes, for at most `atMostMs`. Names those that did not
   * land, and says when to stop for another reason (`PreparedSend.stopped`).
   */
  const settleSaves = useCallback(
    async (
      filePaths: string[],
      atMostMs?: number,
    ): Promise<{ failed: string[]; deleted: string[]; stopped?: string }> => {
      // Saves are local and usually land in milliseconds, so wait rather than
      // make the reviewer click again. Hand off starts its clipboard write
      // before this wait, since Safari refuses one that begins after it (#226).
      // Edit mode's last keystrokes wait out a debounce before their save is
      // queued; sent now, they are part of what the agent reads.
      flushPendingEdits?.();
      // Only these files' writes: another tab's stalled save is no reason to wait.
      let gaveUp = false;
      let stopped: string | undefined;
      // Each file by itself: what becomes of one is not known by the time another is done.
      const settle = async (path: string) => {
        const wasThere = diskTextOf?.(path) !== undefined;
        const isWhole = await whenSaved(path);
        // One that turns out to be deleted is left out by itself (`deleted`).
        if (isDeleted?.(path)) return;
        if (wasThere && diskTextOf?.(path) === undefined) stopped = goneMessage(path);
        else if (!isWhole) stopped ??= '';
      };
      if (filePaths.some((path) => getSaveState(path) === 'saving')) {
        const settled = Promise.all(filePaths.map(settle));
        let timer: ReturnType<typeof setTimeout> | undefined;
        await (atMostMs === undefined
          ? settled
          : Promise.race([
              settled,
              new Promise<void>((resolve) => {
                timer = setTimeout(() => {
                  gaveUp = true;
                  resolve();
                }, atMostMs);
              }),
            ]));
        clearTimeout(timer);
      }
      // Only a failure refuses. A write queued after the wait began is an edit
      // made after the click, not part of what is being handed off. One still
      // out when the wait ran out is.
      const failed = filePaths.filter((path) => {
        const state = getSaveState(path);
        return state === 'failed' || (gaveUp && state === 'saving');
      });
      const deleted = filePaths.filter((path) => isDeleted?.(path));
      return { failed, deleted, ...(stopped === undefined ? {} : { stopped }) };
    },
    [flushPendingEdits, getSaveState, whenSaved, diskTextOf, isDeleted],
  );

  const ensureSaved = useCallback(
    async (filePaths: string[]): Promise<boolean> => {
      const { failed, deleted, stopped } = await settleSaves(filePaths);
      if (failed.length + deleted.length === 0 && stopped === undefined) return true;
      // The notice of a comment left out stays up: a save that failed has another of its own.
      const why =
        stopped ?? (deleted.length > 0 ? deletedMessage(deleted[0]) : didntSaveMessage(failed[0]));
      if (why) showToast(why, 'error');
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
   * The review row's sends and ends, run at the click: read the session files'
   * text now (the active tab may change while the request is out) and wait for
   * their saves, for at most `atMostMs` when given. A file that did not save is
   * named rather than refused here: a Send says so and stops, and an end asks
   * the reader first. Only the session's files are recorded, never the active
   * tab as such.
   */
  const prepareSend = useCallback(
    async (filePaths: string[], atMostMs?: number): Promise<PreparedSend> => {
      const atClick = contentsOf(filePaths);
      const { failed: unsaved, deleted, stopped } = await settleSaves(filePaths, atMostMs);
      const failed = new Set([...unsaved, ...deleted]);
      const readable = filePaths.map((path) => {
        if (deleted.includes(path)) return { path, comments: [] };
        const onDisk = diskTextOf?.(path);
        if (failed.has(path)) return { path, comments: commentsIn(onDisk) };
        const comments = commentsIn(atClick.get(path));
        // Without those deleted while the save was out.
        const there = onDisk === undefined ? null : new Set(commentsIn(onDisk).map((c) => c.id));
        return { path, comments: there ? comments.filter((c) => there.has(c.id)) : comments };
      });
      return {
        unsaved,
        deleted,
        stopped,
        onDisk: new Map(readable.map(({ path, comments }) => [path, comments])),
        commit: (sentIds, queued = false, { keepReferences = false } = {}) => {
          const saved = [...atClick].filter(([path]) => !failed.has(path));
          if (keepReferences) {
            const capturedAt = Date.now();
            for (const [path, content] of saved) {
              seedReference(path, { content, capturedAt, origin: 'handoff' });
            }
          } else {
            captureReferences(new Map(saved), 'handoff');
          }
          const sent = new Set(sentIds);
          const given = readable
            .map(({ path, comments }) => ({
              path,
              comments: comments.filter((c) => sent.has(c.id)),
              inFile: comments,
              byReview: true,
            }))
            .filter(({ comments }) => comments.length > 0);
          if (!queued) giveHandedOff?.(given);
        },
      };
    },
    [contentsOf, settleSaves, captureReferences, seedReference, giveHandedOff, diskTextOf],
  );

  return { handOff, ensureSaved, prepareSend };
}
