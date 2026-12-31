import {
  useState,
  useMemo,
  useCallback,
  useRef,
  type RefObject,
  type Dispatch,
  type SetStateAction,
} from 'react';
import {
  parseComments,
  insertComment,
  removeComment,
  editComment,
  editReply,
  updateCommentAnchor,
  moveComment,
  resolveComment,
  unresolveComment,
  addReply,
  removeReply,
  removeAllComments,
  resolveAllComments,
  removeResolvedComments,
  detectMissingAnchors,
  orderCommentsByAnchor,
} from '../lib/comment-parser';
import { randomId } from '../lib/random-id';
import { standingKeys, type Sent } from '../lib/answered-comments';
import { writeTextWhenReady, type DeferredCopyResult } from '../lib/clipboard';
import { getEffectiveStatus, type MdComment } from '../types';
import { findHiddenHtmlComments, renderMarkdown } from '../markdown/pipeline';
import { DEFAULT_HIDDEN_COMMENT_PREFIXES } from '../lib/settings';
import type { MarkdownViewerHandle } from '../components/MarkdownViewer';
import type { RawViewHandle } from '../components/RawView';
import type { LiveEditorHandle } from '../editor/LiveEditor';
import {
  buildAddressCommentsPrompt,
  buildEditedFilesPrompt,
  handoffComments,
  sendableComments,
} from '../lib/agent-prompts';
import {
  canHandOff,
  copiedMessage,
  handoffState,
  hasEditsToTell,
  revisitKey,
  type Given,
  type HandoffState,
} from '../lib/handed-off';
import type { HandedOff } from './useHandedOff';
import type { ShowToast } from './useToast';
import type { UndoEntry, UndoSlot } from './useUndoSlot';

/** How many rendered documents renderDocumentHtml keeps. */
export const RENDERED_HTML_CACHE_SIZE = 8;

// Keyed by the clean markdown string itself (held by the tab anyway), so no
// copy of a long document is made for a key; each entry holds the HTML per
// path and render options, since two copies of one document in different
// folders resolve their links apart. The newest document is last.
const renderedHtmlCache = new Map<string, Map<string, string>>();
/** Path and option variants kept per document. */
const VARIANTS_PER_DOCUMENT = 4;

/**
 * renderMarkdown for a whole document, remembering the last few. Switching to
 * a tab, or reopening one just closed, shows a document rendered moments ago:
 * the pipeline is pure, so the same markdown, path and options give the same
 * HTML, and on a long document it is a good part of the time the switch takes.
 */
export function renderDocumentHtml(
  cleanMarkdown: string,
  filePath: string | undefined,
  options: {
    keepLineBreaks?: boolean;
    renderHtmlComments?: boolean;
    hiddenCommentPrefixes?: string[];
  },
): string {
  const variantKey = JSON.stringify([
    filePath ?? null,
    options.keepLineBreaks ?? false,
    options.renderHtmlComments ?? false,
    options.hiddenCommentPrefixes ?? [],
  ]);
  const variants = renderedHtmlCache.get(cleanMarkdown) ?? new Map<string, string>();
  renderedHtmlCache.delete(cleanMarkdown);
  renderedHtmlCache.set(cleanMarkdown, variants);
  let html = variants.get(variantKey);
  if (html === undefined) {
    html = renderMarkdown(cleanMarkdown, filePath, options);
    variants.set(variantKey, html);
    while (variants.size > VARIANTS_PER_DOCUMENT) {
      variants.delete(variants.keys().next().value as string);
    }
  }
  while (renderedHtmlCache.size > RENDERED_HTML_CACHE_SIZE) {
    renderedHtmlCache.delete(renderedHtmlCache.keys().next().value as string);
  }
  return html;
}

interface TabInfo {
  filePath: string;
  rawMarkdown: string;
}

/**
 * Why a comment-focus request was made. Declared once: App owns the state and
 * this hook is handed the setter, and the two copies had already drifted
 * ('highlight' was added to App's union only).
 *
 * Only 'highlight' leaves DOM focus where it is. It means the reviewer clicked
 * a highlight in the prose (or its density tick) while reading, and the card
 * they want is being scrolled into view beside the text; moving focus there
 * would take the caret, the space bar and a screen reader out of the passage
 * mid-sentence. The rest are deliberate requests to go to a card: 'reveal'
 * opened a surface to hold it, 'jump' came from the palette or an agent ask,
 * 'creation' just wrote it. 'card-post' is a creation from a draft card or
 * list row: it behaves like 'creation' but never takes DOM focus, since the
 * reader may be typing in an open composer.
 */
export type CommentFocusOrigin = 'creation' | 'card-post' | 'jump' | 'highlight' | 'reveal';

/**
 * Whether an Anchored-density focus request activates the comment (pinning it
 * and scrolling the viewer). A newly written comment's card is already at its
 * anchor, so creations, including a card post, are consumed without it.
 */
export function focusRequestActivates(origin: CommentFocusOrigin | undefined): boolean {
  return origin !== 'creation' && origin !== 'card-post';
}

export interface UseCommentsParams {
  rawMarkdown: string | undefined;
  rawMarkdownRef: RefObject<string | undefined>;
  setRawMarkdown: (content: string) => void;
  saveFile: (content: string) => void;
  /** Called before this hook writes and saves the text itself, so a pending
   *  editor save (which holds older text) can be dropped. */
  beforeOwnSave?: () => void;
  author: string;
  enableResolve: boolean;
  /** Render single source newlines as line breaks (the Keep line breaks setting). */
  keepLineBreaks: boolean;
  /** Render ordinary HTML comments, and the prefixes that keep one hidden. */
  renderHtmlComments?: boolean;
  hiddenCommentPrefixes?: string[];
  tabs: TabInfo[];
  activeFilePath: string | null;
  viewerRef: RefObject<MarkdownViewerHandle | null>;
  rawViewRef: RefObject<RawViewHandle | null>;
  /** The live editor's handle when edit mode is on; scrolling a comment into
   * view goes through it instead of the rendered/raw viewers in that mode. */
  liveEditorRef: RefObject<LiveEditorHandle | null>;
  editMode: boolean;
  showToast: ShowToast;
  clearSelection: () => void;
  setAutoExpandForm: Dispatch<SetStateAction<boolean>>;
  requestCommentFocus: (commentId: string, origin?: CommentFocusOrigin) => void;
  /** Where a delete leaves its undo for Cmd+Z and the palette (useUndoSlot). */
  undoSlot: Pick<UndoSlot, 'offer' | 'holds' | 'take'>;
  /** Review sessions still open; their agent threads stay out of a handoff. */
  liveSessionIds?: ReadonlySet<string>;
  /**
   * What open reviews already carry, which a handoff leaves out (HandoffHold):
   * what each has sent, by its files, and when a file's live deck was posted.
   */
  handoffHold?: {
    reviews: ReadonlyArray<{ filePaths: readonly string[]; sent: Sent }>;
    deckSinceByFile: ReadonlyMap<string, number>;
  };
  /**
   * What agents have been given, per file: Hand off counts only what is not in
   * it, and a copy adds to it. Without one, every comment counts.
   */
  handedOff?: Pick<HandedOff, 'records' | 'read' | 'give' | 'noteReopened' | 'noteReworded'>;
}

const NO_LIVE_SESSIONS: ReadonlySet<string> = new Set();

export function useComments(params: UseCommentsParams) {
  const {
    rawMarkdown,
    rawMarkdownRef,
    setRawMarkdown,
    saveFile,
    beforeOwnSave,
    author,
    enableResolve,
    keepLineBreaks,
    renderHtmlComments = true,
    hiddenCommentPrefixes = DEFAULT_HIDDEN_COMMENT_PREFIXES,
    tabs,
    activeFilePath,
    viewerRef,
    rawViewRef,
    liveEditorRef,
    showToast,
    clearSelection,
    setAutoExpandForm,
    requestCommentFocus,
    undoSlot: { offer: offerUndo, holds: undoHolds, take: takeUndo },
    liveSessionIds = NO_LIVE_SESSIONS,
    handoffHold,
    handedOff,
  } = params;

  const [activeCommentId, setActiveCommentId] = useState<string | null>(null);

  const handedOffRecords = handedOff?.records;

  // Parse comments from raw markdown
  const { cleanMarkdown, comments } = useMemo(
    () => parseComments(rawMarkdown ?? ''),
    [rawMarkdown],
  );

  // Render markdown to HTML
  const html = useMemo(
    () =>
      cleanMarkdown
        ? renderDocumentHtml(cleanMarkdown, activeFilePath ?? undefined, {
            keepLineBreaks,
            renderHtmlComments,
            hiddenCommentPrefixes,
          })
        : '',
    [cleanMarkdown, activeFilePath, keepLineBreaks, renderHtmlComments, hiddenCommentPrefixes],
  );

  // Detect missing anchors
  const missingAnchors = useMemo(
    () => detectMissingAnchors(cleanMarkdown, comments),
    [cleanMarkdown, comments],
  );

  // Transition signal — ids that became orphaned since the previous render.
  // Uses a during-render ref-compare pattern so newOrphanIds has stable
  // identity when missingAnchors identity is unchanged, preventing downstream
  // effects (e.g. debounced orphan toast) from re-running on unrelated renders.
  const prevMissingRef = useRef<Set<string>>(missingAnchors);
  const newOrphanIdsRef = useRef<Set<string>>(new Set());

  if (missingAnchors !== prevMissingRef.current) {
    const next = new Set<string>();
    for (const id of missingAnchors) {
      if (!prevMissingRef.current.has(id)) next.add(id);
    }
    newOrphanIdsRef.current = next;
    prevMissingRef.current = missingAnchors;
  }

  const newOrphanIds = newOrphanIdsRef.current;

  // Comment counts per tab (for badges) + comment IDs grouped by file path.
  // Agent-initiated comments (mdr_ask questions) are excluded — they're tracked
  // and surfaced separately via the "Awaiting your reply" section, and they
  // must NOT be sent back to the agent as part of a user batch.
  //
  // A resolved comment is finished in either mode (#159), so it leaves the
  // badge and the Send set whether or not the resolve workflow is on. Resolve
  // mode only decides what happens to a comment once it is addressed. A file
  // can carry resolved markers with the workflow off: one resolved in an
  // earlier resolve-mode session, by an agent session started with it on, by
  // a collaborator, or by hand. Every surface shows those as resolved too, so
  // nothing offers a reply that would never be sent.
  //
  // The Hand off button counts and sends a wider set (`handoffComments`): it
  // also takes an agent thread the reviewer replied to last, since a clipboard
  // handoff has no live mdr_ask to carry that reply. The button then counts only
  // the ones no agent has been given (`handoffStates` below); the prompt names
  // them all.
  const {
    commentCounts,
    resolvedCommentCounts,
    commentIdsByFile,
    agentCommentCounts,
    handoffCounts,
    handoffByFile,
  } = useMemo(() => {
    const counts = new Map<string, number>();
    const resolvedCounts = new Map<string, number>();
    const idsByFile = new Map<string, string[]>();
    const agentCounts = new Map<string, number>();
    const handoffCountsByFile = new Map<string, number>();
    const handoff = new Map<string, { comments: MdComment[]; raw: string }>();
    for (const tab of tabs) {
      let fileComments: MdComment[];
      if (tab.filePath === activeFilePath) {
        fileComments = comments;
      } else {
        try {
          fileComments = parseComments(tab.rawMarkdown).comments;
        } catch {
          fileComments = [];
        }
      }
      const sendable = sendableComments(fileComments);
      counts.set(tab.filePath, sendable.length);
      idsByFile.set(
        tab.filePath,
        sendable.map((c) => c.id),
      );
      resolvedCounts.set(
        tab.filePath,
        fileComments.filter((c) => !c.agentInitiated && getEffectiveStatus(c) === 'resolved')
          .length,
      );
      agentCounts.set(
        tab.filePath,
        fileComments.filter((c) => c.agentInitiated && getEffectiveStatus(c) !== 'resolved').length,
      );
      const toHandOff = handoffComments(
        fileComments,
        liveSessionIds,
        author,
        handoffHold && {
          file: tab.filePath,
          sent: handoffHold.reviews
            .filter((r) => r.filePaths.includes(tab.filePath))
            .map((r) => r.sent),
          revisit: (c) => revisitKey(handedOffRecords?.get(tab.filePath), c),
          deckSince: handoffHold.deckSinceByFile.get(tab.filePath),
        },
      );
      handoffCountsByFile.set(tab.filePath, toHandOff.length);
      handoff.set(tab.filePath, {
        comments: toHandOff,
        raw: (tab.filePath === activeFilePath ? rawMarkdown : undefined) ?? tab.rawMarkdown,
      });
    }
    return {
      commentCounts: counts,
      resolvedCommentCounts: resolvedCounts,
      commentIdsByFile: idsByFile,
      agentCommentCounts: agentCounts,
      handoffCounts: handoffCountsByFile,
      handoffByFile: handoff,
    };
  }, [
    tabs,
    activeFilePath,
    rawMarkdown,
    comments,
    liveSessionIds,
    author,
    handoffHold,
    handedOffRecords,
  ]);

  const handoffStates = useMemo(() => {
    const states = new Map<string, HandoffState>();
    for (const [path, { comments: toHandOff, raw }] of handoffByFile) {
      states.set(path, handoffState(handedOffRecords?.get(path), toHandOff, raw));
    }
    return states;
  }, [handoffByFile, handedOffRecords]);

  // How each of the reader's comments stands, per file: what a review has to
  // have sent for it to count as sent, so a reply, a rewording or a reopening
  // alone enables Send. Per file, since a copy of one holds the same ids.
  const commentStanding = useMemo(() => {
    const standing = new Map<string, ReadonlyMap<string, readonly string[]>>();
    for (const tab of tabs) {
      let tabComments = comments;
      if (tab.filePath !== activeFilePath) {
        try {
          tabComments = parseComments(tab.rawMarkdown).comments;
        } catch {
          continue;
        }
      }
      const record = handedOffRecords?.get(tab.filePath);
      const own = tabComments.filter((c) => !c.agentInitiated);
      standing.set(
        tab.filePath,
        standingKeys(own, tab.filePath, (c) => revisitKey(record, c)),
      );
    }
    return standing;
  }, [tabs, activeFilePath, comments, handedOffRecords]);

  const commentCount = comments.filter((c) => getEffectiveStatus(c) !== 'resolved').length;

  // Core update helper — synchronously updates the ref so back-to-back
  // mutations (e.g. rapid keyboard shortcuts) each read the latest state.
  const updateAndSave = useCallback(
    (newRaw: string) => {
      beforeOwnSave?.();
      rawMarkdownRef.current = newRaw;
      setRawMarkdown(newRaw);
      saveFile(newRaw);
    },
    [setRawMarkdown, saveFile, rawMarkdownRef, beforeOwnSave],
  );

  // An Undo toast outlives the render that showed it, so its click handler
  // reads the active file path through a ref rather than closing over the one
  // from the moment of the delete.
  const activeFilePathRef = useRef(activeFilePath);
  activeFilePathRef.current = activeFilePath;

  // After a single comment or reply is deleted, offer to put it back: in the
  // toast, and through the shared undo slot (Cmd+Z, the palette) once the
  // toast is gone. The undo restores the whole pre-delete document, so it only
  // runs when nothing else has touched the file since: the same file is still
  // open and the markdown is exactly what the delete wrote. Anything else (an
  // agent edit, another comment action, a different tab) would be silently
  // overwritten by `before`.
  const offerDeleteUndo = useCallback(
    (
      kind: 'comment-delete' | 'reply-delete',
      message: string,
      restoredMessage: string,
      before: string,
      after: string,
      onRestored?: () => void,
    ) => {
      const filePath = activeFilePathRef.current;
      const entry: UndoEntry = {
        kind,
        what: 'delete',
        filePath,
        run: () => {
          // Already undone (the toast's Undo after Cmd+Z), or a newer undo
          // replaced it.
          if (!undoHolds(entry)) return;
          // Only the toast's Undo gets here from another file. The delete
          // stays kept, so Cmd+Z still undoes it once its own file is back.
          if (activeFilePathRef.current !== filePath) {
            showToast("Couldn't undo. The delete was in another file.", 'error');
            return;
          }
          // On its own file the delete is used up whether or not it restores.
          takeUndo(entry);
          if (rawMarkdownRef.current !== after) {
            showToast("Couldn't undo. The file changed after the delete.", 'error');
            return;
          }
          // The path check above means this delete-time writer still targets
          // the open file, and saveFileAt takes the mtime the tab holds now,
          // which goes with `after`.
          updateAndSave(before);
          onRestored?.();
          showToast(restoredMessage, 'info');
        },
        isCurrent: () => activeFilePathRef.current === filePath && rawMarkdownRef.current === after,
      };
      offerUndo(entry);
      showToast(message, 'info', { label: 'Undo', onClick: entry.run });
    },
    [showToast, rawMarkdownRef, updateAndSave, offerUndo, undoHolds, takeUndo],
  );

  const handleAddComment = useCallback(
    (
      anchor: string,
      text: string,
      contextBefore?: string,
      contextAfter?: string,
      hintOffset?: number,
      /**
       * Whether the selection and its hint come from the rendered view, which
       * drops some HTML comments. The fullscreen diagram passes false: its
       * context is the diagram's own text and its hint a plain-text offset.
       */
      fromRenderedView = true,
      /**
       * The id to write the comment under. A draft carries the id it posts
       * as, so a post that landed can be recognized in the file later.
       */
      commentId?: string,
      /**
       * A draft posted from its margin card, not from the composer. The
       * selection and the open form belong to whatever the reader is doing
       * now, so they stay, and a failure says the draft is still in the margin.
       */
      fromCard = false,
    ) => {
      const newCommentId = commentId ?? randomId();
      const currentRaw = rawMarkdownRef.current ?? '';
      // The comments the rendered view hides, which the selection's context
      // has no text from (#206).
      const hiddenRanges = fromRenderedView
        ? findHiddenHtmlComments(parseComments(currentRaw).cleanMarkdown, {
            renderHtmlComments,
            hiddenCommentPrefixes,
          })
        : undefined;
      const newRaw = insertComment(
        currentRaw,
        anchor,
        text,
        author,
        contextBefore,
        contextAfter,
        hintOffset,
        newCommentId,
        { hiddenRanges },
      );
      // insertComment returns the document unchanged when it cannot place the
      // marker (anchor not found in the source). Saving that as if it worked
      // loses the comment with no marker, no error, and a focus request for an
      // id that was never written. The MCP route already reports this case;
      // the UI used to swallow it.
      //
      // The selection stays, so the form holding the reader's draft stays
      // open. Clearing it unmounted the form and threw the draft away, after
      // all the typing was done (#191).
      if (newRaw === currentRaw) {
        showToast(
          fromCard
            ? "Couldn't anchor that draft. It is still in the margin."
            : "Couldn't anchor that comment. Your draft is still in the form.",
          'error',
        );
        return false;
      }
      updateAndSave(newRaw);
      // A post from a card can happen with a composer open: same as a creation
      // (no activation in Anchored), but DOM focus stays where the reader types.
      requestCommentFocus(newCommentId, fromCard ? 'card-post' : 'creation');
      if (!fromCard) {
        clearSelection();
        setAutoExpandForm(false);
      }
      return true;
    },
    [
      updateAndSave,
      clearSelection,
      author,
      rawMarkdownRef,
      requestCommentFocus,
      setAutoExpandForm,
      showToast,
      renderHtmlComments,
      hiddenCommentPrefixes,
    ],
  );

  const handleResolve = useCallback(
    (id: string) => {
      updateAndSave(resolveComment(rawMarkdownRef.current ?? '', id));
    },
    [updateAndSave, rawMarkdownRef],
  );

  const noteReopened = handedOff?.noteReopened;
  const handleUnresolve = useCallback(
    (id: string) => {
      updateAndSave(unresolveComment(rawMarkdownRef.current ?? '', id));
      const reopened = comments.find((c) => c.id === id);
      if (activeFilePath && reopened) noteReopened?.(activeFilePath, reopened);
    },
    [updateAndSave, rawMarkdownRef, activeFilePath, comments, noteReopened],
  );

  const handleDelete = useCallback(
    (id: string) => {
      const before = rawMarkdownRef.current ?? '';
      const after = removeComment(before, id);
      updateAndSave(after);
      setActiveCommentId((prev) => (prev === id ? null : prev));
      // Nothing was removed (unknown id): there is nothing to undo, and a toast
      // would replace a still-live Undo for a real delete.
      if (after === before) return;
      // The same request "Jump to agent question" makes: scroll to the card,
      // focus it, and select it in Anchored density.
      offerDeleteUndo(
        'comment-delete',
        'Comment deleted.',
        'Comment restored.',
        before,
        after,
        () => requestCommentFocus(id, 'jump'),
      );
    },
    [updateAndSave, rawMarkdownRef, offerDeleteUndo, requestCommentFocus],
  );

  const noteReworded = handedOff?.noteReworded;
  const handleEdit = useCallback(
    (id: string, newText: string) => {
      updateAndSave(editComment(rawMarkdownRef.current ?? '', id, newText));
      const edited = comments.find((c) => c.id === id);
      if (activeFilePath && edited && edited.text !== newText)
        noteReworded?.(activeFilePath, edited);
    },
    [updateAndSave, rawMarkdownRef, activeFilePath, comments, noteReworded],
  );

  const handleReply = useCallback(
    (id: string, text: string) => {
      updateAndSave(addReply(rawMarkdownRef.current ?? '', id, text, author));
    },
    [updateAndSave, author, rawMarkdownRef],
  );

  const handleEditReply = useCallback(
    (commentId: string, replyId: string, newText: string) => {
      updateAndSave(editReply(rawMarkdownRef.current ?? '', commentId, replyId, newText));
    },
    [updateAndSave, rawMarkdownRef],
  );

  const handleDeleteReply = useCallback(
    (commentId: string, replyId: string) => {
      const before = rawMarkdownRef.current ?? '';
      const after = removeReply(before, commentId, replyId);
      updateAndSave(after);
      if (after === before) return;
      offerDeleteUndo('reply-delete', 'Reply deleted.', 'Reply restored.', before, after);
    },
    [updateAndSave, rawMarkdownRef, offerDeleteUndo],
  );

  const handleBulkDelete = useCallback(() => {
    updateAndSave(removeAllComments(rawMarkdownRef.current ?? ''));
  }, [updateAndSave, rawMarkdownRef]);

  const handleBulkResolve = useCallback(() => {
    updateAndSave(resolveAllComments(rawMarkdownRef.current ?? ''));
  }, [updateAndSave, rawMarkdownRef]);

  const handleBulkDeleteResolved = useCallback(() => {
    updateAndSave(removeResolvedComments(rawMarkdownRef.current ?? ''));
  }, [updateAndSave, rawMarkdownRef]);

  /**
   * Copy the handoff prompt for the given files. Resolves true once the
   * clipboard holds it, so the caller only treats a successful copy as a
   * handoff (the diff reference moves on it). With `ready` (a save still in
   * flight, #226), the clipboard write starts now and the prompt lands only
   * once `ready` resolves true; a false `ready` copies nothing and shows
   * nothing, since its own toast already said why.
   */
  const readHandedOff = handedOff?.read;
  const giveHandedOff = handedOff?.give;
  const handleCopyAgentPrompt = useCallback(
    async (filePaths: string[], ready?: Promise<boolean>, draftCount = 0): Promise<boolean> => {
      if (filePaths.length === 0) return false;
      const files = filePaths.map((path) => ({
        path,
        comments: handoffByFile.get(path)?.comments ?? [],
        raw: handoffByFile.get(path)?.raw ?? '',
        state: handoffStates.get(path),
      }));
      if (!files.some(({ state }) => canHandOff(state))) {
        // A failed save has its own toast; one message is enough.
        if (ready && !(await ready)) return false;
        showToast('No comments of yours to hand off in this file.', 'info');
        return false;
      }
      // Name exactly the comments handed off. Without ids the prompt told the
      // agent to address every marker in the file, which reached agent-authored
      // threads the reviewer never handed off.
      const commentIds = files.flatMap(({ comments: c }) => c.map(({ id }) => id));
      // With nothing new but the reader's edits, the comments have gone out
      // already: only the edits are told.
      const noteOnly =
        commentIds.length === 0 || files.every(({ state }) => state?.fresh === 0 && state.edited);

      // Built once the saves are in, since an edit is on record only from then.
      let given: Given[] = [];
      let editedFiles: string[] = [];
      const buildPrompt = () => {
        given = files.map(({ path, comments: c }) => ({
          path,
          comments: c,
          edit: readHandedOff?.(path)?.edit,
        }));
        editedFiles = files
          .filter(({ path, raw }) => hasEditsToTell(readHandedOff?.(path), raw))
          .map(({ path }) => path);
        return noteOnly
          ? buildEditedFilesPrompt({
              filePaths: editedFiles.length > 0 ? editedFiles : filePaths,
              commentsGiven: commentIds.length > 0,
            })
          : buildAddressCommentsPrompt({
              filePaths,
              commentCounts: handoffCounts,
              enableResolve,
              commentIds,
              revisitIds: files.flatMap(({ path, comments: c }) =>
                c
                  .filter((one) => revisitKey(readHandedOff?.(path), one) !== null)
                  .map(({ id }) => id),
              ),
              editedFiles,
            });
      };

      let result: DeferredCopyResult;
      if (ready) {
        result = await writeTextWhenReady(buildPrompt, ready);
      } else {
        try {
          await navigator.clipboard.writeText(buildPrompt());
          result = 'copied';
        } catch {
          result = 'failed';
        }
      }
      if (result === 'not-ready') return false;
      if (result === 'failed') {
        // The clipboard API needs a secure context. "Try from localhost" was
        // wrong advice for anyone reaching md-redline through a proxy, which
        // MD_REDLINE_ALLOWED_HOSTS now makes a supported setup.
        showToast("Couldn't copy to clipboard. Needs https:// or localhost.", 'error');
        return false;
      }
      giveHandedOff?.(given);
      // One toast carries the drafts note too: the slot holds a single toast,
      // so a second one would replace this confirmation.
      const draftsNote =
        draftCount > 0
          ? ` ${draftCount === 1 ? '1 draft' : `${draftCount} drafts`} not included.`
          : '';
      const copied = copiedMessage({
        comments: noteOnly ? 0 : commentIds.length,
        files: filePaths.length,
        edits: editedFiles.length > 0,
      });
      showToast(`${copied}${draftsNote}`, 'success');
      return true;
    },
    [
      handoffCounts,
      handoffByFile,
      handoffStates,
      readHandedOff,
      giveHandedOff,
      showToast,
      enableResolve,
    ],
  );

  const handleHighlightClick = useCallback((commentId: string) => {
    setActiveCommentId(commentId);
  }, []);

  // Whichever surface is actually mounted (rendered viewer, raw view, live
  // editor) handles the scroll; the other refs are null and no-op. Calling
  // all three unconditionally, rather than branching on the tab's editMode
  // flag, is what keeps navigation working when editMode is true but the raw
  // view is what is on screen (switching to raw never clears editMode).
  const scrollToCommentInView = useCallback(
    (commentId: string) => {
      liveEditorRef.current?.scrollToComment(commentId);
      viewerRef.current?.scrollToComment(commentId);
      rawViewRef.current?.scrollToComment(commentId);
    },
    [viewerRef, rawViewRef, liveEditorRef],
  );

  const handleSidebarActivate = useCallback(
    (commentId: string) => {
      setActiveCommentId(commentId);
      scrollToCommentInView(commentId);
    },
    [scrollToCommentInView],
  );

  const handleAnchorChange = useCallback(
    (commentIds: string[], newAnchor: string) => {
      let newRaw = rawMarkdownRef.current ?? '';
      for (const id of commentIds) {
        newRaw = updateCommentAnchor(newRaw, id, newAnchor);
      }
      updateAndSave(newRaw);
    },
    [updateAndSave, rawMarkdownRef],
  );

  const handleReanchorToSelection = useCallback(
    (commentId: string, newAnchor: string, hintOffset?: number) => {
      const next = moveComment(rawMarkdownRef.current ?? '', commentId, newAnchor, hintOffset);
      updateAndSave(next);
    },
    [updateAndSave, rawMarkdownRef],
  );

  // Document order, not array order: markers relocated out of frontmatter or a
  // code fence share one offset, so the raw array visits them in the order they
  // were written rather than the order they appear.
  const orderedComments = useMemo(
    () => orderCommentsByAnchor(cleanMarkdown, comments),
    [cleanMarkdown, comments],
  );

  // Open comments only, in either mode: a resolved one has no card in the
  // Anchored rail to land on.
  const handleJumpToNext = useCallback(() => {
    const navigable = orderedComments.filter((c) => getEffectiveStatus(c) === 'open');
    if (navigable.length === 0) return;

    const currentIdx = activeCommentId ? navigable.findIndex((c) => c.id === activeCommentId) : -1;
    const nextIdx = (currentIdx + 1) % navigable.length;
    const next = navigable[nextIdx];
    setActiveCommentId(next.id);
    scrollToCommentInView(next.id);
  }, [orderedComments, activeCommentId, scrollToCommentInView]);

  const handleJumpToPrev = useCallback(() => {
    const navigable = orderedComments.filter((c) => getEffectiveStatus(c) === 'open');
    if (navigable.length === 0) return;

    const currentIdx = activeCommentId ? navigable.findIndex((c) => c.id === activeCommentId) : -1;
    const prevIdx = currentIdx <= 0 ? navigable.length - 1 : currentIdx - 1;
    const prev = navigable[prevIdx];
    setActiveCommentId(prev.id);
    scrollToCommentInView(prev.id);
  }, [orderedComments, activeCommentId, scrollToCommentInView]);

  return {
    activeCommentId,
    setActiveCommentId,
    comments,
    cleanMarkdown,
    html,
    missingAnchors,
    newOrphanIds,
    commentCounts,
    resolvedCommentCounts,
    commentIdsByFile,
    commentStanding,
    agentCommentCounts,
    handoffCounts,
    handoffStates,
    commentCount,
    updateAndSave,
    handleAddComment,
    handleResolve,
    handleUnresolve,
    handleDelete,
    handleEdit,
    handleReply,
    handleEditReply,
    handleDeleteReply,
    handleBulkDelete,
    handleBulkResolve,
    handleBulkDeleteResolved,
    handleCopyAgentPrompt,
    orderedComments,
    handleHighlightClick,
    handleSidebarActivate,
    handleAnchorChange,
    handleReanchorToSelection,
    handleJumpToNext,
    handleJumpToPrev,
  };
}
