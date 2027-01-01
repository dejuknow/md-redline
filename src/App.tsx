import {
  useState,
  useRef,
  useMemo,
  useCallback,
  useEffect,
  useLayoutEffect,
  type RefObject,
} from 'react';
import {
  DestinationTabDirtyError,
  isDriveError,
  isReloadError,
  useTabs,
  versionOf,
} from './hooks/useTabs';
import {
  heldKey,
  isGone,
  type DiskVersion,
  type GoneVersion,
  type Mark,
  type Observation,
  type ReplacedText,
} from './lib/fileSync';
import { useAfterGlide } from './hooks/useAfterGlide';
import { useEditMode } from './hooks/useEditMode';
import { useHandoff } from './hooks/useHandoff';
import { useSelection } from './hooks/useSelection';
import { useCommentDrafts } from './hooks/useCommentDrafts';
import { useDraftStore } from './hooks/useDraftStore';
import { useDraftSession, type DraftView } from './hooks/useDraftSession';
import { useDraftDiscardUndo } from './hooks/useDraftDiscardUndo';
import { DraftSaveNotice } from './components/DraftSaveNotice';
import { sameDraftRailViews } from './lib/draft-rail-views';
import { ACTIVE_MATCH } from './lib/search-highlight';
import { smoothScrollTo } from './lib/smooth-scroll';
import { composerAnchorViewportTop } from './lib/anchor-measure';
import { usePaintedDrafts } from './hooks/usePaintedDrafts';
import { countUnpostedDrafts, hashDocKey, isDraftId } from './lib/comment-drafts';
import { moveCritiqueNotes } from './lib/critique-notes';
import {
  builtOn,
  carryCommentWork,
  commentYieldMessage,
  isCommentOnlyChange,
  wordsOf,
  type CarriedCommentWork,
} from './lib/comment-yield';
import { remapSelection } from './lib/selection-remap';
import { useCardDrafts } from './hooks/useCardDrafts';
import { AuthorColorsProvider } from './contexts/AuthorColorsContext';
import { SendNowContext } from './contexts/SendNowContext';
import { CardDraftsContext } from './contexts/CardDraftsContext';
import { CardDraftNotice } from './components/CardDraftNotice';
import { MAX_RECENT, useRecentFiles } from './hooks/useRecentFiles';
import { useFavoriteFiles, type FavoriteChangeResult } from './hooks/useFavoriteFiles';
import { useFileWatcher, type WatchedChange, type WatchedNotice } from './hooks/useFileWatcher';
import { useUnreadReplies } from './hooks/useUnreadReplies';
import { usePageVisible } from './hooks/usePageVisible';
import { useResizablePanel } from './hooks/useResizablePanel';
import { useSessionPersistence, loadSession } from './hooks/useSessionPersistence';
import {
  backfillReplyTimestamps,
  canPlaceAnchor,
  findNewReplyIds,
  parseComments,
  setVerdict,
  clearVerdict,
} from './lib/comment-parser';
import {
  findFragmentTarget,
  findLinkJumpBlock,
  isTopFragment,
  type LocalLinkTarget,
} from './lib/source-jump';
import { flashLineJumpTarget } from './lib/jump-flash';
import { findHiddenHtmlComments } from './markdown/pipeline';
import { getEffectiveStatus, decisionVerdict, isDecision, verdictNeedsNote } from './types';
import type { CommentDraft, DecisionSpec, MdComment, SelectionInfo } from './types';
import {
  deckMembership,
  hasCompleteAnswer,
  isCopyable,
  isResumable,
  resumableIds,
} from './lib/decisions';
import {
  MarkdownViewer,
  MERMAID_PENDING_ATTR,
  rangesForText,
  type MarkdownViewerHandle,
  type ViewerContextMenuInfo,
} from './components/MarkdownViewer';
import { TableOfContents } from './components/TableOfContents';
import { CommentPopover } from './components/CommentPopover';
import {
  againKeysById,
  computeAnsweredCommentIds,
  isCommentSent,
  sentInSession,
} from './lib/answered-comments';
import { CommentForm, type EditTools, type MarginSlotPosition } from './components/CommentForm';
import { EMPTY_FORMAT_STATE, type BlockKind, type FormatCommand } from './editor/blockCommands';
import { BlockPickerFrame, BlockPickerMenu, menuOrder } from './components/BlockPickerMenu';
import { ReviewBand } from './components/ReviewBand';
import { pageCoverFor } from './lib/pageCover';
import {
  PageLoadingLine,
  PageNotice,
  hasPageNotice,
  type EditConflictKind,
} from './components/PageNotice';
import { SaveFailedNotice, type SaveFailure } from './components/SaveFailedNotice';
import { CommentsButton } from './components/CommentsButton';
import { RemovedCommentsDialog } from './components/RemovedCommentsDialog';
import { TabBar } from './components/TabBar';
import {
  FileExplorer,
  type ExplorerFileActions,
  type ExplorerMemory,
  type ExplorerPendingRequests,
  type ExplorerTreeMemory,
} from './components/FileExplorer';
import { FileOpener } from './components/FileOpener';
import { AccessRequest } from './components/AccessRequest';
import { LoadError } from './components/LoadError';
import { nearestExistingFolder } from './lib/nearest-folder';
import { NoFileOpen } from './components/NoFileOpen';
import { DragHandles } from './components/DragHandles';
import { RawView, type RawViewHandle } from './components/RawView';
import { RawSheet, type RawPlace } from './components/RawSheet';
import { LiveEditor, type LiveEditorHandle } from './editor/LiveEditor';
import { SourceEditor } from './editor/SourceEditor';
import { handoffFits, type EditorHandoff } from './editor/handoff';
import type { ViewMode } from './lib/view-mode';
import { captureDetails, restoreDetails } from './lib/details-state';
import { captureRenderedAnchor, applyRenderedAnchor, type ScrollAnchor } from './lib/scroll-anchor';
import { PROSE_CLASS } from './editor/proseClass';
import { RenderedDiffView, type RenderedDiffViewHandle } from './components/RenderedDiffView';
import { useLabelsFit } from './hooks/useLabelsFit';
import { useDiffLines } from './hooks/useDiffLines';
import { DocStrip } from './components/DocStrip';
import { DiffBar } from './components/DiffBar';
import { HandOffButton } from './components/HandOffButton';
import { Toast } from './components/Toast';
import { UpdateNotice } from './components/UpdateNotice';

import { CommandPalette, type Command } from './components/CommandPalette';
import { ContextMenu } from './components/ContextMenu';
import { SettingsPanel, type SettingsSection } from './components/SettingsPanel';
import { SearchBar } from './components/SearchBar';
import { ConfirmDialog } from './components/ConfirmDialog';
import { quitQuestionMessage, reloadQuestionMessage, type QuitAnswer } from './lib/quit-question';
import { KeyboardShortcutsPanel } from './components/KeyboardShortcutsPanel';
import { useDragHandles } from './hooks/useDragHandles';
import { useAuthor } from './hooks/useAuthor';
import { AuthorButton } from './components/AuthorButton';
import { useContextMenu } from './hooks/useContextMenu';
import { useSettings } from './contexts/SettingsContext';
import { usePersistedTheme, useSetPersistedTheme } from './hooks/useThemePersistence';
import { migrateLocalStorageToDisk } from './lib/preferences-client';
import { readJsonResponse } from './lib/http';
import { ALL_THEMES } from './lib/themes';
import {
  collectMermaidBlocks,
  findCurrentMermaidBlock,
  getMermaidBlockIdentity,
  mermaidPlainHint,
} from './lib/mermaid-blocks';
import { useMermaidRenderer } from './hooks/useMermaidRenderer';
import { useMermaidFullscreen } from './hooks/useMermaidFullscreen';
import { MermaidFullscreenModal } from './components/MermaidFullscreenModal';
import { usePaneLayout, type RailDensity } from './hooks/usePaneLayout';
import { useToast, type ShowToast, type ToastAction } from './hooks/useToast';
import { useUndoSlot, type UndoEntry } from './hooks/useUndoSlot';
import { useUpdateNotice } from './hooks/useUpdateNotice';
import { useModalState } from './hooks/useModalState';
import { useSearch } from './hooks/useSearch';
import { useCommentCardTriggers } from './hooks/useCommentCardTriggers';
import { useDiffSnapshot, type DiffReference } from './hooks/useDiffSnapshot';
import { useHandedOff, useSentToHandedOff } from './hooks/useHandedOff';
import { canHandOff, commentsIn, givenMarks, wasVersion } from './lib/handed-off';
import { useRemovedComments } from './hooks/useRemovedComments';
import {
  hasWords,
  isNewLoss,
  isStillUnsent,
  removedMessage,
  removedUnsent,
  stillKept,
  type Removed,
} from './lib/removed-comments';
import {
  keepUnheardWords,
  keptWordsMessages,
  readersWords,
  waitsInReview,
  type KeptWords,
} from './lib/unheard-words';
import { useAgentBaselines } from './hooks/useAgentBaselines';
import { shouldAdvanceFrontier, formatReferenceLabel } from './lib/review-frontier';
import { useComments, focusRequestActivates, type CommentFocusOrigin } from './hooks/useComments';
import { useHeadingTracking, type HeadingSource } from './hooks/useHeadingTracking';
import {
  ReadingPositionCapture,
  useScrollMemory,
  moveScrollPositions,
  forgetScrollPositions,
  type CaptureReadingPosition,
  type ReadingView,
} from './hooks/useScrollMemory';
import {
  createFileAt,
  destinationTabOpen,
  duplicateFileAt,
  namesIgnoreCase,
  normalizeNewName,
  renameFileAt,
  renameShownByListing,
  trashFileAt,
  trashShownByListing,
  type FileActionResult,
} from './lib/file-actions';
import { useNavHistory } from './hooks/useNavHistory';
import { replaceAppUrl } from './lib/app-url';
import type { NavStepKind } from './lib/nav-history';
import { useContextMenuItems, type MenuFileActions } from './hooks/useContextMenuItems';
import { getCopySelectionFallbackText } from './lib/copy-selection';
import { buildNativeCopyFlavors } from './lib/copy-selection-html';
import {
  rangeFromLiveSelection,
  rangeFromPaintedSelection,
  resolveSelectionMarkdown,
} from './lib/copy-as-markdown';
import { getVisibleTextContent, rangeFromVisibleOffsets } from './lib/visible-text';
import { resolveSelection } from './lib/selection-resolver';
import { getParentDir, getPathBasename } from './lib/path-utils';
import { FOLDER_NOT_SAVED, requestFolderPick } from './lib/pick-folder';
import { writeTextWhenReady } from './lib/clipboard';
import { buildResumedDecisionsPrompt, buildTriagePrompt } from './lib/agent-prompts';

/** The DOM range for a captured selection: its text, looked for in the
 *  container's visible text around the offset it was captured at (the
 *  capture trims and normalises whitespace, so the length can differ). */
function rangeForSelectionInfo(container: HTMLElement, sel: SelectionInfo): Range | null {
  const text = sel.text.trim();
  if (!text) return null;
  const visible = getVisibleTextContent(container);
  const from = Math.max(0, sel.offset - 4);
  const at = visible.indexOf(text, from);
  if (at === -1 || at > sel.offset + 4) return null;
  return rangeFromVisibleOffsets(container, at, at + text.length);
}
import {
  useReviewSession,
  findActiveSessionForFile,
  type ReviewSession,
} from './hooks/useReviewSession';
import { useOpenAddedReviewFiles } from './hooks/useOpenAddedReviewFiles';
import {
  deckExpected,
  pendingDeckForFile,
  useFocusDeck,
  usePendingDecks,
  type AnyDeck,
  type PendingDeck,
  type ResumedDeck,
  type SendResult,
} from './hooks/useFocusDeck';
import {
  FocusDeck,
  FocusDivider,
  FocusDocHeader,
  useFocusDocFraction,
} from './components/FocusDeck';
import { applySpotlight, clearSpotlight, sectionLabel } from './lib/focus-spotlight';
import { paintCites } from './lib/cite-highlights';
import { ReviewBanner, type SendNow, type ShownReview } from './components/ReviewBanner';
import { stripReviewParamFromUrl } from './lib/review-url';
import { loadActiveTab, pickActiveTab, saveActiveTab } from './lib/active-tab';
import { selectAgentAsks } from './lib/agent-asks';
import { CommentsRail } from './components/CommentsRail';
import { ElsewhereInReview } from './components/ElsewhereInReview';
import { elsewhereInReview, filesInReview } from './lib/elsewhere-in-review';
import { IconButton } from './components/IconButton';
import { getPrimaryModifierLabel, isLocalPage } from './lib/platform';
import { CommentsDrawer } from './components/CommentsDrawer';
import { useMarginLayout, type ComposerSlotRequest } from './hooks/useMarginLayout';
import { LinkDestinationBubble } from './components/LinkDestinationBubble';
import { CodeCopyButton } from './components/CodeCopyButton';
import { DensityStrip } from './components/DensityStrip';
import { DiffStrip } from './components/DiffStrip';
import { useCommentTicks } from './hooks/useCommentTicks';
import { useDiffMarks } from './hooks/useDiffMarks';
import { SectionBreadcrumb } from './components/SectionBreadcrumb';
import { headingChain } from './lib/heading-chain';
import { usePageGeometry } from './hooks/usePageGeometry';
import { PAD_L, PAD_R, RAIL, DOC_WIDTH_COLS } from './lib/page-geometry';
import { composerSlotRect, toPageTop } from './lib/composer-slot';
import { getEnabledHiddenCommentPrefixes } from './lib/settings';
import { desktopNotificationsSupported, isDesktopApp } from './lib/desktop';
import { deleteAllMessage } from './lib/delete-all-copy';
import { trashNameFor } from './lib/trash-name';
import { useAgentNotifications } from './hooks/useAgentNotifications';
import { useDesktopShellHooks, type DropHighlight } from './hooks/useDesktopShellHooks';
import { DISMISS_POPUPS_EVENT } from './hooks/useDismiss';
import {
  shellOverlayAction,
  type ShellOverlayAction,
  type ShellOverlayState,
} from './lib/shell-overlay';

/** Whether this page is served from this machine; fixed for the page's life. */
const PAGE_IS_LOCAL = isLocalPage();

/** A file's name, for the file actions' messages. */
function fileLabel(path: string): string {
  return getPathBasename(path) || path;
}

/** How long a notification click waits for its thread to load (#244). */
const PENDING_JUMP_MS = 10_000;

/** Where to go in a file once it is the active tab and loaded. */
type PendingJump = { commentId: string } | { firstOpen: true } | { deck: true };

/** How long a link to a line or heading waits for its file to load. */
const PENDING_LINK_JUMP_MS = 10_000;

/** Why the diff can't be shown: the source editor draws none. */
const RAW_EDIT_DIFF_REASON = "Diff isn't shown while editing in Raw view";
/** Shared empty result for the "no replies arrived" case. */
const NO_REPLY_IDS: ReadonlySet<string> = new Set<string>();
/** A tab's save error while edit mode holds both versions of its file. */

/** Shared empty result for when the rendered viewer's highlight pass is not
 * the thing currently on screen (raw view, the diff overlay). */
const NO_UNPAINTED_ANCHORS: ReadonlySet<string> = new Set<string>();
/** Below this window width the deck and the document take turns (spec: drawer). */
const FOCUS_NARROW_QUERY = '(max-width: 900px)';

/**
 * How long a tab opened by a review link keeps first claim for that review's
 * deck. The agent posts the deck right after opening the link, so it lands
 * within a poll or two.
 */
const REVIEW_CLAIM_MS = 10_000;

/** How long after a send its own file write stays out of the external-change toast. */
const DECK_SEND_ECHO_MS = 3_000;

/**
 * Whether the reader is in the middle of something a new deck must not take
 * the screen from: typing in any field, or working in a dialog.
 */
function readerIsBusy(): boolean {
  if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return true;
  const el = document.activeElement;
  return (
    el instanceof HTMLInputElement ||
    el instanceof HTMLTextAreaElement ||
    el instanceof HTMLSelectElement ||
    (el instanceof HTMLElement && el.isContentEditable)
  );
}

/**
 * The painted highlight for one comment. A mark carries every comment id that
 * covers its passage in `data-comment-ids`, so the id is matched inside that
 * list rather than by an attribute selector.
 */
function findCommentMark(root: HTMLElement, commentId: string): HTMLElement | null {
  for (const mark of root.querySelectorAll<HTMLElement>('[data-comment-ids]')) {
    if (mark.dataset.commentIds?.split(',').includes(commentId)) return mark;
  }
  return null;
}
const NO_DRAFT_VIEWS: DraftView[] = [];
const NO_COMMENTS: readonly MdComment[] = [];
const NONE_REMOVED: readonly Removed[] = [];

/**
 * How long a timestamp backfill waits before writing.
 *
 * Long enough that an agent finishes a batch of edits first. Each write it
 * makes arrives as an SSE event, and answering every one of them immediately
 * changes the file under the agent's feet, which it reports as "Error editing
 * file" on its next edit.
 */
const BACKFILL_WRITE_DELAY_MS = 2000;
// Longest any start-up wait lasts: the main column staying hidden for its
// start-up inputs, the explorer waiting for its folder, and the
// reading-position restore waiting for settings.
const STARTUP_REVEAL_MS = 1000;
// Where a heading jump leaves its heading, from the top of the scroll
// container: the headings' own 16px scroll margin, plus the floating section
// breadcrumb (28px tall) and an 8px gap below it.
const HEADING_JUMP_OFFSET = 16 + 28 + 8;

declare global {
  interface Window {
    /** Set while the app is mounted; called by the desktop shell to open a
     *  file, folder or review session in place instead of navigating the page.
     *  Exactly one field, matching what the shell's build_open_script emits. */
    __mdrOpenTarget?: ((
      target:
        | { file: string; commentId?: string }
        | { files: string[] }
        | { dir: string }
        | { review: string },
    ) => void) & { acceptsFiles?: true };
    /** Set while the app is mounted; called by the desktop shell for its New
     *  Tab shortcut (Cmd+T, Ctrl+T). Does what the tab strip's "+" does: opens
     *  the file picker. */
    __mdrNewTab?: () => void;
    /** Set while the app is mounted; called by the desktop shell for its
     *  Close Tab shortcut (Cmd+W, Ctrl+W). With an overlay open it acts on
     *  the overlay instead (see shellOverlayAction) and returns true.
     *  Otherwise closes the active tab, through the unsaved-changes guard,
     *  and returns true; returns false when no tab is open, so the shell can
     *  close the window instead. */
    __mdrCloseActiveTab?: () => boolean;
    /** Set while the app is mounted; called by the desktop shell for its
     *  Reopen Closed Tab shortcut (Cmd+Shift+T). Reopens the most recently
     *  closed tab and returns true; returns false when none is left. */
    __mdrReopenClosedTab?: () => boolean;
  }
}

/** Where a click away from an open composer sets its draft aside. */
const READING_AREA_SELECTOR =
  '[data-doc-page-surface], [data-comments-rail], [data-comments-drawer] aside';
/** Presses that act on their own click, which a set-aside would swallow. */
const CLICK_TARGET_SELECTOR =
  'a, button, input, textarea, select, label, summary, mark, [role="button"], [role="link"], [contenteditable="true"], [data-comment-ids], [data-draft-ids], .mermaid-comment-highlight, .mermaid-comment-draft';
const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.userAgent);
const modKey = isMac ? '\u2318' : 'Ctrl';
const prevTabShortcut = isMac ? '\u2318\u21e7[' : 'Ctrl+Shift+[';
const nextTabShortcut = isMac ? '\u2318\u21e7]' : 'Ctrl+Shift+]';
const moveTabLeftShortcut = isMac ? '\u2325\u2318\u21e7[' : 'Ctrl+Alt+Shift+[';
const moveTabRightShortcut = isMac ? '\u2325\u2318\u21e7]' : 'Ctrl+Alt+Shift+]';
const goBackShortcut = isMac ? '\u2318[' : 'Alt+\u2190';
const goForwardShortcut = isMac ? '\u2318]' : 'Alt+\u2192';
// New Tab, Close Tab and Reopen Closed Tab are bound only by the desktop app
// (browsers keep these keys for their own tabs), so the palette shows their
// keys only there.
const desktopApp = isDesktopApp();
// Whether this shell can deliver agent notifications (#244): the macOS app.
const canNotify = desktopNotificationsSupported();
const newTabShortcut = desktopApp ? `${modKey}+T` : undefined;
const closeTabShortcut = desktopApp ? `${modKey}+W` : undefined;
const reopenTabShortcut = desktopApp ? `${modKey}+Shift+T` : undefined;

/** How long typing stays unsaved before the toolbar shows a clock. */
const SAVE_SHOWN_AFTER_MS = 400;
/** How long the check stays once a save the clock showed has landed. */
const SAVED_SHOWN_FOR_MS = 2000;

/**
 * What an unsent draft's selection reads against: the file's markdown without
 * comments, and the page rendered from it. Render settings (HTML comments
 * shown or hidden) change the page's text, which a selection's offset and
 * context were read from, without changing the markdown.
 */
function draftDocKey(cleanMarkdown: string, html: string) {
  return `${cleanMarkdown}\u0000${html}`;
}

const EMPTY_ID_SET: ReadonlySet<string> = new Set();

/**
 * Finishes any width transition running on these elements (the sheet and its
 * prose column animate together when the gutter opens or closes), so they are
 * at their end width now. Says whether there was one. Dropping the transition
 * class is not enough for one already running: the property falls back to the
 * initial `all 0s`, which still lists width, so the transition runs on.
 */
function finishWidthTransitions(...els: Array<HTMLElement | null>): boolean {
  let finished = false;
  for (const el of els) {
    for (const a of el?.getAnimations?.() ?? []) {
      if (
        a.playState === 'running' &&
        'transitionProperty' in a &&
        (a as CSSTransition).transitionProperty === 'width'
      ) {
        a.finish();
        finished = true;
      }
    }
  }
  return finished;
}

/** The corner notice's reason for a failed file that also changed on disk. */
const SAVE_FAILED_HELD = 'It also changed on disk. Choose which version to keep on its page.';
/** How long a reload from the page's own buttons waits for writes before asking. */
const RELOAD_WAIT_MS = 1500;

export default function App() {
  // Load saved session lazily (deferred to first render, not module import time)
  const [savedSession] = useState(() => loadSession());
  const showToastRef = useRef<ShowToast | null>(null);

  // useTabs runs before the reply-tracking state below it exists, so the two
  // hooks it needs are handed over through refs assigned later in this render.
  // Text from disk reaching a tab, and a disk change held beside the
  // reader's edits (see FileSync). Set further down, once the state they use
  // exists; useTabs calls them only after a load.
  const diskInstallRef = useRef<
    ((path: string, version: DiskVersion, prior: string, base?: string) => void) | null
  >(null);
  const diskHoldRef = useRef<((path: string, version: Observation) => void) | null>(null);
  // Bumped to open the watch stream again, which reads every open file and
  // reports the missing ones.
  const [rewatchNonce, setRewatchNonce] = useState(0);
  // Sends edit mode's debounced keystrokes to the save queue; the tab-close
  // wrappers below run before edit mode's state exists.
  const flushEditsRef = useRef<(() => void) | null>(null);
  // Files being renamed or moved to the Trash while the request is out. The
  // watcher's frames for them are dropped meanwhile (the old name going away
  // is the action itself, not the file being deleted under the tab), and the
  // desktop app's quit waits for them, since edits typed meanwhile are held
  // until the action answers.
  const pendingFileActionsRef = useRef(new Set<string>());
  const migrateUnreadPathRef = useRef<((fromPath: string, toPath: string) => void) | null>(null);
  // Where a link into a Markdown file asked to land (`notes.md:120`, `#setup`),
  // held until that file is the active tab with its body on screen. Dropped
  // after PENDING_LINK_JUMP_MS, so a file that never loads cannot pull the
  // reader somewhere later. Declared up here so a path the load resolves
  // differently (a symlink) carries the jump with it.
  const pendingLinkJumpRef = useRef<{
    file: string;
    target: LocalLinkTarget;
    behavior: ScrollBehavior;
    until: number;
    /** Set once the file has been the active tab: leaving it after that
     *  abandons the jump, so a later visit restores as usual. */
    arrived?: boolean;
  } | null>(null);
  // Where a link that opened a new tab in the background (a middle click,
  // Cmd/Ctrl-click) asked to land, by file: that tab's starting place, in
  // place of the top. Spent by the tab's first reading-position restore
  // (useScrollMemory's landArrival), landing only where that restore would
  // have run, so whatever the restore yields to (a link, Find, Back or
  // Forward) wins over it too. Dropped with the tab.
  const backgroundLinkJumpsRef = useRef(new Map<string, LocalLinkTarget>());
  // The paths of the open tabs, for onPathResolved, which runs above useTabs.
  const openTabPathsRef = useRef(new Set<string>());
  // Records a jump for Back and Forward (useNavHistory). The hook needs state
  // set up further down; handlers defined before it call through this.
  const recordNavJumpRef = useRef<(step?: NavStepKind) => void>(() => {});
  const navEndRunRef = useRef<() => void>(() => {});
  // A path a favorite was sent under -> the canonical path the server stored, so
  // the opener and the empty page keep their place on a file whose Recent
  // entry switched spelling when it was added to Favorites.
  const favoritePathAliasesRef = useRef(new Map<string, string>());
  const canonicalFavoritePath = useCallback(
    (path: string) => favoritePathAliasesRef.current.get(path) ?? path,
    [],
  );
  // Set once useRecentFiles has run, further down.
  const renameRecentFileRef = useRef<((from: string, to: string) => void) | null>(null);
  // Set once useModalState has run, further down.
  const closeFileOpenerRef = useRef<(() => void) | null>(null);
  const onPathResolved = useCallback((requestedPath: string, loadedPath: string) => {
    const jump = pendingLinkJumpRef.current;
    if (jump?.file === requestedPath) pendingLinkJumpRef.current = { ...jump, file: loadedPath };
    if (requestedPath !== loadedPath) {
      const jumps = backgroundLinkJumpsRef.current;
      const background = jumps.get(requestedPath);
      jumps.delete(requestedPath);
      // A link that resolves to a tab already open (a symlink to it) opened
      // no tab: its place stays the reader's own. Called before the tabs
      // change, so the set still holds only the tabs open before this one.
      if (background && !openTabPathsRef.current.has(loadedPath)) {
        jumps.set(loadedPath, background);
      } else if (!background) {
        // Another way into the file (a link without a place to land, through
        // a symlink): the place a background open was keeping is not where
        // this arrival asked to go.
        jumps.delete(loadedPath);
      }
    }
    migrateUnreadPathRef.current?.(requestedPath, loadedPath);
    // Recent keeps the path the file loads under, so a file reached through a
    // symlink or a `~/` path is one entry, and matches its favorite.
    if (requestedPath !== loadedPath) renameRecentFileRef.current?.(requestedPath, loadedPath);
  }, []);
  // What agents have been given from each file, and the reader's edits since:
  // Hand off counts and offers only what is new.
  const handedOff = useHandedOff();
  const { give: giveHandedOff, rename: renameHandedOff, forget: forgetHandedOff } = handedOff;
  const removedComments = useRemovedComments();
  const { read: readRemoved, rename: renameRemoved, forget: forgetRemoved } = removedComments;
  const {
    tabs,
    activeTab,
    activeFilePath,
    rawMarkdown,
    setRawMarkdown,
    updateTab,
    isLoading,
    error,
    errorKind,
    isTabDirty,
    openTab,
    openTabInBackground,
    closeTab: closeTabDirect,
    closeOtherTabs: closeOtherTabsDirect,
    closeAllTabs: closeAllTabsDirect,
    closeTabsToRight: closeTabsToRightDirect,
    renameTab,
    holdFile,
    releaseFile,
    reopenClosedTab,
    canReopenClosedTab,
    hasClosedTab,
    switchTab,
    moveTab,
    saveFile,
    saveFileAt,
    getSaveState,
    getSaveFailure,
    retrySave,
    whenSaved,
    flushSaves: flushTabSaves,
    isGoneOnDisk,
    diskTextOf,
    getTabSnapshot,
    reloadFile,
    retryReload,
    noteTooLarge,
    takeDisk,
    readVersion,
    observeDisk,
    fileSync,
    retryAccessDenied,
    recheckAccess,
    noteRefused,
    retryLoad,
  } = useTabs({
    onPathResolved,
    onDiskInstall: (path, version, prior, base) =>
      diskInstallRef.current?.(path, version, prior, base),
    onDiskHold: (path, version) => diskHoldRef.current?.(path, version),
    onUnplaced: () => setRewatchNonce((n) => n + 1),
    onSending: handedOff.noteSending,
    onWrote: (path, before, after) => {
      handedOff.noteWrite(path, before, after);
      removedComments.noteSaved(path, before ?? '', after);
    },
  });
  // A save of comment work refused over an agent's write is not over: the app
  // takes that version in and saves the work again on it (yieldCommentsToDisk,
  // where these are set). A file action and a send wait for that too, or they
  // would refuse with nothing for the reader to pick (#517). Not when some of the work was
  // left out of the file, a new comment that came back as a draft, say: then
  // the refusal stands.
  const yieldingRef = useRef(new Map<string, Promise<boolean>>());
  const heldCommentWorkRef = useRef<(path: string) => object | null>(() => null);
  const yieldCommentsToDiskRef = useRef<(path: string) => Promise<boolean>>(async () => false);
  const flushSaves = useCallback(
    async (path: string) => {
      let flushed = await flushTabSaves(path);
      // The save it ends with can be refused in turn, by a file still changing.
      for (let round = 0; round < 3 && !flushed.ok; round++) {
        const key = getTabSnapshot(path)?.filePath ?? path;
        if (!yieldingRef.current.has(key) && !heldCommentWorkRef.current(key)) break;
        if (!(await yieldCommentsToDiskRef.current(key).catch(() => false))) break;
        flushed = await flushTabSaves(path);
      }
      return flushed;
    },
    [flushTabSaves, getTabSnapshot],
  );
  // How many times some of the reader's comment work did not get back into a file.
  const leftOutRef = useRef(new Map<string, number>());
  /** A file's save state, where taking the agent's version in counts as saving. */
  const getSettledState = useCallback(
    (path: string) => (yieldingRef.current.has(path) ? 'saving' : getSaveState(path)),
    [getSaveState],
  );
  /**
   * Waits for the saves of a file, and for what becomes of one refused that way.
   * False when some of the reader's work was left out of it meanwhile, which
   * they have been told.
   */
  const whenSettled = useCallback(
    async (path: string) => {
      const before = leftOutRef.current.get(path);
      await whenSaved([path]);
      if (yieldingRef.current.has(path) || getSaveState(path) === 'failed') await flushSaves(path);
      return leftOutRef.current.get(path) === before;
    },
    [whenSaved, getSaveState, flushSaves],
  );
  useEffect(() => {
    const open = new Set(tabs.map((t) => t.filePath));
    openTabPathsRef.current = open;
    const jumps = backgroundLinkJumpsRef.current;
    for (const path of jumps.keys()) if (!open.has(path)) jumps.delete(path);
  }, [tabs]);
  // The active tab has no content to show yet. A reload keeps the old content
  // on screen while it loads, so it is not a first load.
  const firstLoadInProgress = isLoading && !rawMarkdown;
  // Whether STARTUP_REVEAL_MS has passed since mount, which ends every
  // start-up wait. A timer of its own rather than the column's reveal: an
  // overlay opened early reveals the column, and that must not cut the other
  // waits short.
  const [startupCapElapsed, setStartupCapElapsed] = useState(false);
  useEffect(() => {
    const id = setTimeout(() => setStartupCapElapsed(true), STARTUP_REVEAL_MS);
    return () => clearTimeout(id);
  }, []);

  // Dirty-tab close guard: when closing tabs that have unsaved changes
  // (e.g. save failed), show a confirmation dialog before discarding.
  const [pendingClose, setPendingClose] = useState<{
    type: 'single' | 'others' | 'all' | 'right';
    path?: string;
  } | null>(null);

  const executePendingClose = useCallback(() => {
    if (!pendingClose) return;
    switch (pendingClose.type) {
      case 'single':
        if (pendingClose.path) closeTabDirect(pendingClose.path);
        break;
      case 'others':
        if (pendingClose.path) closeOtherTabsDirect(pendingClose.path);
        break;
      case 'all':
        closeAllTabsDirect();
        break;
      case 'right':
        if (pendingClose.path) closeTabsToRightDirect(pendingClose.path);
        break;
    }
    setPendingClose(null);
  }, [
    pendingClose,
    closeTabDirect,
    closeOtherTabsDirect,
    closeAllTabsDirect,
    closeTabsToRightDirect,
  ]);

  // While the unsaved-changes dialog is up, it answers for one close, and a
  // second request must not take its place: the dialog's message names no
  // file, so the reader would confirm discarding a tab they had not asked
  // about. The palette can open over the dialog, and its Close tab reaches
  // these wrappers. Read through a ref so a request in the same commit sees it.
  const pendingCloseRef = useRef(pendingClose);
  pendingCloseRef.current = pendingClose;

  const closeTab = useCallback(
    (path: string) => {
      if (pendingCloseRef.current) return;
      // Typing still in the debounce is sent while its tab exists, so the
      // save is checked against the tab's version and the tab reads as unsaved.
      flushEditsRef.current?.();
      if (isTabDirty(path)) {
        pendingCloseRef.current = { type: 'single', path };
        setPendingClose({ type: 'single', path });
        return;
      }
      closeTabDirect(path);
    },
    [isTabDirty, closeTabDirect],
  );

  const closeOtherTabs = useCallback(
    (keepPath: string) => {
      if (pendingCloseRef.current) return;
      // Typing still in the debounce is sent while its tab exists, so the
      // save is checked against the tab's version and the tab reads as unsaved.
      flushEditsRef.current?.();
      const hasDirty = tabs.some((t) => t.filePath !== keepPath && isTabDirty(t.filePath));
      if (hasDirty) {
        pendingCloseRef.current = { type: 'others', path: keepPath };
        setPendingClose({ type: 'others', path: keepPath });
        return;
      }
      closeOtherTabsDirect(keepPath);
    },
    [tabs, isTabDirty, closeOtherTabsDirect],
  );

  const closeAllTabs = useCallback(() => {
    if (pendingCloseRef.current) return;
    flushEditsRef.current?.();
    const hasDirty = tabs.some((t) => isTabDirty(t.filePath));
    if (hasDirty) {
      pendingCloseRef.current = { type: 'all' };
      setPendingClose({ type: 'all' });
      return;
    }
    closeAllTabsDirect();
  }, [tabs, isTabDirty, closeAllTabsDirect]);

  const closeTabsToRight = useCallback(
    (path: string) => {
      if (pendingCloseRef.current) return;
      flushEditsRef.current?.();
      const idx = tabs.findIndex((t) => t.filePath === path);
      const hasDirty = tabs.slice(idx + 1).some((t) => isTabDirty(t.filePath));
      if (hasDirty) {
        pendingCloseRef.current = { type: 'right', path };
        setPendingClose({ type: 'right', path });
        return;
      }
      closeTabsToRightDirect(path);
    },
    [tabs, isTabDirty, closeTabsToRightDirect],
  );

  const trustFolderInFlightRef = useRef(false);
  // Mirrors the ref for rendering. The ref stays because the re-entrancy guard
  // has to be synchronous; state alone would let a double click through before
  // React re-renders the disabled button.
  const [trustFolderPending, setTrustFolderPending] = useState(false);
  // Bumped once per completed grant. The explorer watches it so a grant made
  // from the document area re-browses the panel too: both surfaces are usually
  // refused by the same folder, and only one of them can own the picker call.
  const [grantNonce, setGrantNonce] = useState(0);
  const [grantedDir, setGrantedDir] = useState<string | null>(null);
  // Bumped on every successful folder pick, from the Allow card or from Open
  // folder. Either can unblock a refused tab, and the file watcher must
  // subscribe to it again. Kept apart from grantNonce, which only drives the
  // Allow card's own feedback.
  const [folderPickNonce, setFolderPickNonce] = useState(0);
  // True once a grant has completed while the permission card is still up,
  // which means the picked folder did not cover the file.
  const [sawGrant, setSawGrant] = useState(false);
  /**
   * Opens the native picker for `defaultPathOverride` (or the active file's
   * parent) and retries every access-denied tab if the user picks something.
   * Resolves true only when a folder was actually granted, so callers can tell
   * a cancelled dialog from a successful one and skip a refetch that is
   * guaranteed to be refused again.
   */
  const handleTrustFolder = useCallback(
    async (defaultPathOverride?: string | null): Promise<boolean> => {
      // A second surface can be showing the same ask while this one owns the
      // dialog. Report failure rather than success: the caller has not been
      // granted anything, and treating this as a grant sends it off to refetch
      // against a directory that is still refused.
      if (trustFolderInFlightRef.current) return false;
      trustFolderInFlightRef.current = true;
      setTrustFolderPending(true);
      try {
        const hint = defaultPathOverride ?? (activeFilePath ? getParentDir(activeFilePath) : '');
        const pick = await requestFolderPick('allow', hint);
        if (pick.kind !== 'picked') {
          // Cancelled, failed, or returned no path. Leave the existing error
          // in place; the user can click the button again or close the tab.
          // A refusal that carries a reason (the trusted list is full) says so.
          if (pick.kind === 'failed' && pick.message) {
            showToastRef.current?.(pick.message, 'error');
          }
          return false;
        }
        if (!pick.saved) showToastRef.current?.(FOLDER_NOT_SAVED, 'error');
        await retryAccessDenied();
        setGrantedDir(pick.path);
        setGrantNonce((n) => n + 1);
        setFolderPickNonce((n) => n + 1);
        setSawGrant(true);
        return true;
      } catch {
        // Network or parse error. Leave the existing error in place.
        return false;
      } finally {
        trustFolderInFlightRef.current = false;
        setTrustFolderPending(false);
      }
    },
    [activeFilePath, retryAccessDenied],
  );

  // The folder the app points the explorer at, and a count of every time it
  // does, so a move back to a folder it was in before still counts as a move
  // (the explorer's memory of where it was left is keyed on it).
  const [explorerPlace, setExplorerPlace] = useState<{ dir?: string; n: number }>({ n: 0 });
  const explorerDir = explorerPlace.dir;
  const setExplorerDir = useCallback(
    (dir: string | undefined) => setExplorerPlace((p) => ({ dir, n: p.n + 1 })),
    [],
  );
  const sidebarSwitchRef = useRef<HTMLDivElement>(null);
  const [switchLabelsFit, sidebarTopRef] = useLabelsFit(sidebarSwitchRef);
  // Which document opens first, and which folder the explorer starts in, are
  // decided by start-up sources that answer at different times: ?file or
  // ?dir, a restored session, the CLI's initial file or folder, and on a
  // review URL the review's own files. Until they have answered, no document
  // is active only because none has been chosen yet, and the explorer would
  // list the server's working directory. The start-up reveal and the
  // explorer both wait for these.
  const [initialTargetKnown, setInitialTargetKnown] = useState(false);
  const [reviewTargetKnown, setReviewTargetKnown] = useState(
    () => !new URLSearchParams(window.location.search).get('review'),
  );
  // Bumped on every explicit reveal so the explorer re-browses even when the
  // requested directory equals the last one we asked for (the user may have
  // navigated elsewhere inside the panel since).
  const [explorerRevealNonce, setExplorerRevealNonce] = useState(0);
  const [explorerRevealPath, setExplorerRevealPath] = useState<string | undefined>(undefined);
  // Which reveal the explorer has already applied. A ref rather than state: the
  // panel unmounts on every sidebar toggle, Outline switch and focus-mode
  // entry, so this has to outlive it, and recording a consumption must not
  // re-render (that would scroll the panel a second time).
  const explorerRevealConsumedRef = useRef<number | null>(null);
  const [homeDir, setHomeDir] = useState<string>('');
  const {
    favoriteFiles,
    toggleFavorite: toggleFavoriteFile,
    changeFavorite,
    isFavorite,
    refresh: refreshFavorites,
    loaded: favoritesLoaded,
    settled: favoritesSettled,
  } = useFavoriteFiles({
    onError: (message) => {
      // The opener sits above the toast layer and would cover the error.
      closeFileOpenerRef.current?.();
      showToastRef.current?.(message, 'error');
    },
    onCanonicalPath: (given, canonical) => {
      favoritePathAliasesRef.current.set(given, canonical);
      renameRecentFileRef.current?.(given, canonical);
    },
  });
  const {
    recentFiles,
    addRecentFile,
    addRecentFiles,
    removeRecentFile,
    renameRecentFile,
    clearRecentFiles,
    restoreRecentFiles,
    restoreRecentFile,
    bringRecentToFront,
  } = useRecentFiles({ isFavorite, favoritesLoaded });
  renameRecentFileRef.current = renameRecentFile;
  /** Add or remove a favorite; a removed file goes back to the top of Recent. */
  const toggleFavorite = useCallback(
    (path: string, onDone?: (result: FavoriteChangeResult) => void) => {
      // Until the list has been read, which way a toggle goes is unknown.
      if (!favoritesLoaded) {
        refreshFavorites();
        closeFileOpenerRef.current?.();
        showToastRef.current?.('Favorites have not loaded yet. Try again in a moment.', 'error');
        return;
      }
      if (isFavorite(path)) bringRecentToFront(path);
      toggleFavoriteFile(path, onDone);
    },
    [favoritesLoaded, refreshFavorites, isFavorite, bringRecentToFront, toggleFavoriteFile],
  );
  // What Recent shows: a favorite is listed under Favorites only. Nothing
  // until the favorites have been read, so a favorite never flashes under
  // Recent and Clear cannot run before it knows which entries to keep.
  const nonFavoriteRecentFiles = useMemo(
    () =>
      favoritesSettled ? recentFiles.filter((f) => !isFavorite(f.path)).slice(0, MAX_RECENT) : [],
    [recentFiles, isFavorite, favoritesSettled],
  );
  const { author, setAuthor } = useAuthor();
  const {
    settings,
    hydrated: settingsHydrated,
    updateDocWidth,
    updateProseSize,
    updateKeepLineBreaks,
  } = useSettings();
  const enabledHiddenCommentPrefixes = useMemo(
    () => getEnabledHiddenCommentPrefixes(settings.hiddenComments),
    [settings.hiddenComments],
  );
  // The comments the rendered view hides, for placing a selection made there:
  // one that runs across a hidden comment cannot take a comment (#206).
  const commentVisibility = useMemo(
    () => ({
      renderHtmlComments: settings.renderHtmlComments,
      hiddenCommentPrefixes: enabledHiddenCommentPrefixes,
    }),
    [settings.renderHtmlComments, enabledHiddenCommentPrefixes],
  );
  const canPlaceRenderedSelection = useCallback(
    (markdown: string, sel: SelectionInfo) =>
      // Text the diff shows as deleted is not in the file. The search would only
      // find another copy of it (#211).
      !sel.deleted &&
      canPlaceAnchor(markdown, sel, findHiddenHtmlComments(markdown, commentVisibility)),
    [commentVisibility],
  );
  const setTheme = useSetPersistedTheme();
  const { explorerWidth, mermaidPanelWidth, onResizeStart, isDragging } = useResizablePanel();
  const pageVisible = usePageVisible();
  const {
    explorerVisible,
    setExplorerVisible,
    sidebarVisible,
    setSidebarVisible,
    leftPanelView,
    setLeftPanelView,
    viewMode,
    setViewMode,
    railDensity,
    setRailDensity,
    diffEnabled,
    setDiffEnabled,
    hidePanesForFocus,
    restorePanesAfterFocus,
  } = usePaneLayout();

  const [focusMode, setFocusMode] = useState(false);
  const [dropHighlight, setDropHighlight] = useState<DropHighlight>(null);
  // True from the render where the collapsed rail opens into the panel until
  // its width animation is over. Leaving focus mode restores an open panel at
  // full width with no animation, so that does not count. A desktop shell
  // keys timings on it (data-sidebar-opening).
  const [sidebarOpening, setSidebarOpening] = useState(false);
  const [prevSidebarLayout, setPrevSidebarLayout] = useState({ explorerVisible, focusMode });
  if (
    prevSidebarLayout.explorerVisible !== explorerVisible ||
    prevSidebarLayout.focusMode !== focusMode
  ) {
    setPrevSidebarLayout({ explorerVisible, focusMode });
    setSidebarOpening(
      explorerVisible &&
        !prevSidebarLayout.explorerVisible &&
        !focusMode &&
        !prevSidebarLayout.focusMode,
    );
  }
  useEffect(() => {
    if (!sidebarOpening) return;
    const timer = window.setTimeout(() => setSidebarOpening(false), 400);
    return () => window.clearTimeout(timer);
  }, [sidebarOpening]);

  // --- Focus deck (mdr_critique) ---
  // A deck reuses focus mode's pane snapshot: entering hides the explorer and
  // rail exactly like Cmd+. does, and exiting restores them. The deck itself
  // comes from the server's ask and the markers (useFocusDeck below), so this
  // is only "is the card column showing", which session's deck it shows, and
  // the two view toggles inside it.
  const [focusDeckOpen, setFocusDeckOpen] = useState(false);
  // The review session whose deck Focus shows. Every way in names it (the
  // banner row, a marker's card, the toast, the ?review= link); Cmd+. uses
  // the active file's session. Two agents can each have a deck on one file,
  // so "the active session" alone cannot say which deck was asked for.
  const [focusSessionId, setFocusSessionId] = useState<string | null>(null);
  // A resumed deck: the decisions an ended review left in a file, reopened
  // with no session or ask behind them. Its members are snapshotted when it
  // opens; `startId` is the card it opens on (null: its summary), and
  // `nonce` tells one opening from the next, so the deck remounts each time.
  const [resumedDeck, setResumedDeck] = useState<{
    filePath: string;
    ids: string[];
    startId: string | null;
    nonce: number;
  } | null>(null);
  const resumedNonceRef = useRef(0);
  // Whether the deck being opened lands on its summary (Go to summary), and
  // a counter that sends an already-open deck there.
  const [focusInitialSummary, setFocusInitialSummary] = useState(false);
  const [focusSummaryRequest, setFocusSummaryRequest] = useState(0);
  const [fullDocument, setFullDocument] = useState(false);
  const [spotlight, setSpotlight] = useState(true);
  const [focusDocFraction, setFocusDocFraction] = useFocusDocFraction();

  // A window too narrow for two columns shows one at a time. Measured on the
  // window, since the deck is itself what makes the document pane narrow.
  const [narrowWindow, setNarrowWindow] = useState(
    () => typeof window !== 'undefined' && window.matchMedia(FOCUS_NARROW_QUERY).matches,
  );
  useEffect(() => {
    const mq = window.matchMedia(FOCUS_NARROW_QUERY);
    const onChange = () => setNarrowWindow(mq.matches);
    onChange();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const enterFocusMode = useCallback(() => {
    hidePanesForFocus();
    setFocusMode(true);
  }, [hidePanesForFocus]);

  // Set by the card Focus shows to the commit of its note field: the same
  // write as leaving the field. Every send runs it first, so a note still
  // being typed goes out with its verdict instead of being lost.
  const focusNoteCommitRef = useRef<(() => void) | null>(null);
  const exitFocusMode = useCallback(() => {
    // A note still in the shown card's field is saved before the card goes.
    focusNoteCommitRef.current?.();
    // The pane toggles (Cmd+B, Cmd+\) route through here, and a deck cannot
    // outlive the focus mode it sits in.
    setFocusDeckOpen(false);
    setFocusSessionId(null);
    setResumedDeck(null);
    setFocusInitialSummary(false);
    setFullDocument(false);
    restorePanesAfterFocus();
    setFocusMode(false);
  }, [restorePanesAfterFocus]);

  const enterFocusDeck = useCallback(() => {
    if (!focusMode) enterFocusMode();
    setFullDocument(false);
    setFocusDeckOpen(true);
  }, [focusMode, enterFocusMode]);

  const exitFocusDeck = useCallback(() => {
    focusNoteCommitRef.current?.();
    setFocusDeckOpen(false);
    setFocusSessionId(null);
    setResumedDeck(null);
    setFocusInitialSummary(false);
    setFullDocument(false);
    if (focusMode) exitFocusMode();
  }, [focusMode, exitFocusMode]);

  // Force-open paths (context menu reveals, outline toggle) exit focus mode
  // and then apply, unlike the plain pane toggles which exit and stop.
  const setExplorerVisibleGuarded = useCallback(
    (visible: boolean | ((p: boolean) => boolean)) => {
      if (focusMode) exitFocusMode();
      setExplorerVisible(visible);
    },
    [focusMode, exitFocusMode, setExplorerVisible],
  );

  // Where the reader left the explorer, which unmounts whenever it is hidden
  // (the Outline tab, a closed panel, focus mode).
  const explorerMemoryRef = useRef<ExplorerMemory | null>(null);
  // The folder on screen there, while it shows as deleted.
  const explorerGoneDirRef = useRef<string | null>(null);
  const noteExplorerGone = useCallback((dir: string | null) => {
    explorerGoneDirRef.current = dir;
  }, []);
  const getExplorerMemory = useCallback(() => explorerMemoryRef.current, []);
  const rememberExplorer = useCallback((memory: ExplorerMemory) => {
    explorerMemoryRef.current = memory;
  }, []);
  // Which folders the reader left expanded in place, for the same reason.
  const explorerTreeRef = useRef<ExplorerTreeMemory | null>(null);
  const getExplorerTree = useCallback(() => explorerTreeRef.current, []);
  const rememberExplorerTree = useCallback((tree: ExplorerTreeMemory) => {
    explorerTreeRef.current = tree;
  }, []);
  // A rename, flash or New file the explorer took and was still holding for
  // its listing when it was hidden, for the same reason.
  const explorerPendingRef = useRef<ExplorerPendingRequests | null>(null);
  const getExplorerPending = useCallback(() => explorerPendingRef.current, []);
  const rememberExplorerPending = useCallback((pending: ExplorerPendingRequests | null) => {
    explorerPendingRef.current = pending;
  }, []);

  const handleExplorerRevealConsumed = useCallback((nonce: number) => {
    explorerRevealConsumedRef.current = nonce;
  }, []);

  /** Show a directory in the explorer panel, opening and switching to it. */
  const revealDirInExplorer = useCallback(
    (dir: string, filePath?: string) => {
      setExplorerDir(dir);
      setExplorerRevealPath(filePath);
      setExplorerRevealNonce((n) => n + 1);
      setLeftPanelView('explorer');
      setExplorerVisibleGuarded(true);
    },
    [setLeftPanelView, setExplorerVisibleGuarded, setExplorerDir],
  );

  /**
   * Show folder on the load-error card. The file's folder may be gone with it
   * (a deleted worktree), and opening the explorer on a dead folder shows only
   * an error and remembers it for next time, so reveal the closest folder that
   * still exists.
   */
  const showFolderSeqRef = useRef(0);
  const revealNearestFolder = useCallback(
    async (dir: string, filePath: string) => {
      const seq = ++showFolderSeqRef.current;
      let driveError: string | null = null;
      const target = await nearestExistingFolder(dir, async (d) => {
        try {
          const res = await fetch(`/api/browse?dir=${encodeURIComponent(d)}`);
          const said = res.status === 503 ? await readJsonResponse<{ error?: string }>(res) : null;
          if (said?.error && isDriveError(said.error)) driveError = said.error;
          return res.status;
        } catch {
          return 0;
        }
      });
      // A later click, or a move to another tab, makes this answer stale.
      if (seq !== showFolderSeqRef.current || activeFilePathRef.current !== filePath) return;
      if (!target) {
        showToastRef.current?.(driveError ?? 'That folder is gone too.', 'error');
        return;
      }
      revealDirInExplorer(target, target === dir ? filePath : undefined);
    },
    [revealDirInExplorer],
  );

  const setSidebarVisibleGuarded = useCallback(
    (visible: boolean | ((p: boolean) => boolean)) => {
      if (focusMode) exitFocusMode();
      setSidebarVisible(visible);
    },
    [focusMode, exitFocusMode, setSidebarVisible],
  );

  const toggleExplorerPane = useCallback(() => {
    if (focusMode) {
      exitFocusMode();
      return;
    }
    if (explorerVisible && leftPanelView === 'explorer') {
      setExplorerVisible(false);
    } else {
      setExplorerVisible(true);
      setLeftPanelView('explorer');
    }
  }, [
    focusMode,
    exitFocusMode,
    explorerVisible,
    leftPanelView,
    setExplorerVisible,
    setLeftPanelView,
  ]);

  // Cmd+Shift+O, the palette and the desktop app's View menu.
  const toggleOutlinePane = useCallback(() => {
    if (explorerVisible && leftPanelView === 'outline') {
      setExplorerVisibleGuarded(false);
    } else {
      setExplorerVisibleGuarded(true);
      setLeftPanelView('outline');
    }
  }, [explorerVisible, leftPanelView, setExplorerVisibleGuarded, setLeftPanelView]);

  const toggleSidebarPane = useCallback(() => {
    if (focusMode) {
      exitFocusMode();
      return;
    }
    setSidebarVisible((p) => !p);
  }, [focusMode, exitFocusMode, setSidebarVisible]);

  // One-time migration of localStorage preferences to disk
  useEffect(() => {
    migrateLocalStorageToDisk();
  }, []);

  // Session persistence (tabs only — pane layout is persisted by usePaneLayout)
  const { persist } = useSessionPersistence();
  useEffect(() => {
    persist({
      openTabs: tabs.map((t) => t.filePath),
      activeFilePath,
    });
  }, [tabs, activeFilePath, persist]);

  // Restore session tabs on first mount. A ?file or ?dir param does NOT
  // discard the saved session: the new target lands on top of the restored
  // tabs (?file is opened and activated by the initial-load effect below;
  // ?dir only re-points the explorer). Only ?review skips restore, so a
  // reload doesn't re-open the tabs of a completed review.
  const sessionRestoredRef = useRef(false);
  useEffect(() => {
    if (sessionRestoredRef.current) return;
    sessionRestoredRef.current = true;
    const params = new URLSearchParams(window.location.search);
    if (params.get('review')) return;
    if (!savedSession || savedSession.openTabs.length === 0) return;
    // Restore in saved order: the saved active tab opens via openTab (which
    // activates it) at its original position; background opens never steal
    // activation, so order and active survive together. A ?file target is
    // NOT special-cased here — the initial-load effect below opens it
    // afterwards, which activates the already-restored tab in place (no
    // reorder) or appends it when it is genuinely new.
    const activeTarget =
      savedSession.activeFilePath && savedSession.openTabs.includes(savedSession.activeFilePath)
        ? savedSession.activeFilePath
        : savedSession.openTabs[0];
    for (const path of savedSession.openTabs) {
      if (path === activeTarget) {
        openTab(path);
      } else {
        openTabInBackground(path);
      }
    }
  }, [openTab, openTabInBackground, savedSession]);

  // Toast notification state
  const { toast, showToast, dismissToast } = useToast();

  /**
   * After a folder was allowed: tabs that were refused read their files again, and
   * the watch stream takes them back. One that fails again stays on its card.
   */
  const resumeRefused = useCallback(async (): Promise<void> => {
    try {
      await retryAccessDenied();
    } catch {
      // Nothing to add: each tab reports its own load error.
    }
    setFolderPickNonce((n) => n + 1);
  }, [retryAccessDenied]);

  /**
   * Asks for a folder and shows it in the explorer. Shares the in-flight guard
   * with handleTrustFolder so only one native dialog is ever open. Does not
   * touch the grant state: this is a navigation, not an answer to a refusal.
   */
  const openFolder = useCallback(async (): Promise<void> => {
    if (trustFolderInFlightRef.current) return;
    trustFolderInFlightRef.current = true;
    setTrustFolderPending(true);
    try {
      // The folder on screen (in-panel navigation, a typed path), else the one
      // the app last placed, else the active file's.
      const left = explorerMemoryRef.current;
      const leftIsCurrent =
        left !== null &&
        left.placement === explorerPlace.n &&
        left.revealNonce === explorerRevealNonce;
      const start =
        (leftIsCurrent ? left.dir : '') ||
        explorerDir ||
        (activeFilePath ? getParentDir(activeFilePath) : '');
      const pick = await requestFolderPick('open', start);
      if (pick.kind === 'cancelled') return;
      if (pick.kind === 'failed') {
        showToast(pick.message ?? 'Could not open folder', 'error');
        return;
      }
      if (!pick.saved) showToast(FOLDER_NOT_SAVED, 'error');
      revealDirInExplorer(pick.path);
      await resumeRefused();
    } finally {
      trustFolderInFlightRef.current = false;
      setTrustFolderPending(false);
    }
  }, [
    explorerDir,
    explorerPlace.n,
    explorerRevealNonce,
    activeFilePath,
    resumeRefused,
    revealDirInExplorer,
    showToast,
  ]);
  // Clear from the empty page, the opener or the palette. Its Undo lives only
  // on the toast: the shared undo slot is per file, and taking it here would
  // drop a pending comment delete's undo. The opener closes first, since
  // toasts sit under modals.
  const clearRecentWithUndo = useCallback(() => {
    const removed = clearRecentFiles();
    if (removed.length === 0) return;
    showToast('Recent files cleared.', 'info', {
      label: 'Undo',
      onClick: () => restoreRecentFiles(removed),
    });
  }, [clearRecentFiles, restoreRecentFiles, showToast]);
  // One file, from the empty page or the opener, which stays open for the next:
  // the toast shows above it. Its Undo is the toast's alone, as Clear's is.
  const removeRecentWithUndo = useCallback(
    (path: string) => {
      const before = removeRecentFile(path);
      if (!before) return;
      showToast('Removed from Recent.', 'info', {
        label: 'Undo',
        onClick: () => restoreRecentFile(path, before),
      });
    },
    [removeRecentFile, restoreRecentFile, showToast],
  );
  const onCopyFailed = useCallback(() => showToast('Could not copy', 'error'), [showToast]);
  // One level of undo for whatever a toast last offered to undo (a delete, a
  // diff reset), so Cmd+Z and the palette can still undo it after the toast.
  const undoSlot = useUndoSlot(activeFilePath);
  const {
    offer: offerUndo,
    peek: peekUndo,
    holds: holdsUndo,
    take: takeUndo,
    renameFile: renameUndoFile,
    undoLast,
    available: undoAvailable,
  } = undoSlot;
  showToastRef.current = showToast;
  const { latest: updateLatest, dismiss: dismissUpdateNotice, reloadReady } = useUpdateNotice();

  // Accumulate external-change counts so rapid SSE events coalesce into one
  // updating toast ("3 comments addressed") instead of flickering "1 comment" each time.
  const accResolvedRef = useRef(0);
  const accDeletedRef = useRef(0);
  const accRepliesRef = useRef(0);
  /** The removed comments the toast offers to put back, by file and id. */
  const accRemovedRef = useRef(new Map<string, { path: string; comment: MdComment }>());
  /** The text a version of a file left here that took out comments nobody was given. */
  const unreadLossRef = useRef<{ path: string; text: string } | null>(null);

  useEffect(() => {
    if (!toast.visible) {
      accResolvedRef.current = 0;
      accDeletedRef.current = 0;
      accRepliesRef.current = 0;
      accRemovedRef.current.clear();
    }
  }, [toast.visible]);

  // Auto-expand comment form state (Feature 3)
  const [autoExpandForm, setAutoExpandForm] = useState(false);
  const [highlightPaintTick, setHighlightPaintTick] = useState(0);
  // Ids of open comments the last authoritative highlight pass tried to paint
  // and could not find in the render: anchored to text the file has but the
  // render dropped (see CommentsRail's `placed` gate). A non-authoritative
  // pass (a Mermaid block still loading) reports null and leaves this alone,
  // so a comment on a diagram never flashes as unpainted while it settles.
  const [unpaintedAnchors, setUnpaintedAnchors] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  );
  // The same report for drafts: ids of drafts the viewer tried to paint and
  // could not place. Kept apart from unpaintedAnchors, which answers only for
  // comments.
  const [unpaintedDraftIds, setUnpaintedDraftIds] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  );
  const handleHighlightsPainted = useCallback((unpaintedIds: ReadonlySet<string> | null) => {
    setHighlightPaintTick((t) => t + 1);
    if (unpaintedIds === null) return;
    const commentIds = new Set<string>();
    const draftIds = new Set<string>();
    for (const id of unpaintedIds) (isDraftId(id) ? draftIds : commentIds).add(id);
    setUnpaintedAnchors(commentIds);
    setUnpaintedDraftIds(draftIds);
  }, []);
  const [requestedCommentFocus, setRequestedCommentFocus] = useState<{
    commentId: string;
    token: number;
    origin: CommentFocusOrigin;
  } | null>(null);

  // Modal state — only one modal can be open at a time
  const { activeModal, setActiveModal, toggleModal, openFilePicker } = useModalState();
  closeFileOpenerRef.current = () => setActiveModal((m) => (m === 'fileOpener' ? null : m));
  // The section Settings opens on: About from the palette or the desktop
  // app's menu, else whatever was shown last. Cleared once the dialog closes,
  // so Cmd+, keeps reopening the last section.
  const [settingsSection, setSettingsSection] = useState<SettingsSection | undefined>();
  const openSettings = useCallback(
    (section?: SettingsSection) => {
      setSettingsSection(section);
      setActiveModal('settings');
    },
    [setActiveModal],
  );
  useEffect(() => {
    if (activeModal !== 'settings') setSettingsSection(undefined);
  }, [activeModal]);

  const switchTabByOffset = useCallback(
    (offset: number) => {
      if (tabs.length === 0) return;

      const activeIndex = activeFilePath
        ? tabs.findIndex((tab) => tab.filePath === activeFilePath)
        : -1;

      const fallbackIndex = offset >= 0 ? 0 : tabs.length - 1;
      const nextIndex =
        activeIndex === -1 ? fallbackIndex : (activeIndex + offset + tabs.length) % tabs.length;

      switchTab(tabs[nextIndex].filePath);
    },
    [tabs, activeFilePath, switchTab],
  );

  // Move the active tab one place left or right. Stops at the ends rather than
  // wrapping: a tab that jumps to the far end looks lost.
  const moveActiveTabBy = useCallback(
    (offset: number) => {
      if (!activeFilePath) return;
      const index = tabs.findIndex((tab) => tab.filePath === activeFilePath);
      if (index === -1) return;
      moveTab(activeFilePath, index + offset);
    },
    [tabs, activeFilePath, moveTab],
  );

  // Text search state
  const showSearch = activeModal === 'search';
  const {
    searchQuery,
    activeSearchIndex,
    searchMatchCount,
    searchFocusTrigger,
    setSearchFocusTrigger,
    handleSearchCount,
    handleSearchNext,
    handleSearchPrev,
    handleSearchClose,
    handleSearchQueryChange,
  } = useSearch(() => setActiveModal(null));
  // Each move through the matches is a step of a run for Back (the viewer
  // reports it, onSearchJump, only when it scrolls to a match): one Back
  // returns to where the search began.
  const handleSearchJump = useCallback(() => recordNavJumpRef.current('search'), []);
  // However the find bar closes (Escape, its button, another overlay taking
  // its place), the run ends with it. So does a tab switch, for any run: N
  // pressed back in a document after reading another starts a new one.
  useEffect(() => {
    if (!showSearch) navEndRunRef.current();
  }, [showSearch]);
  useEffect(() => {
    navEndRunRef.current();
  }, [activeFilePath]);

  // Platform info for context menu labels
  const [revealLabel, setRevealLabel] = useState('Reveal in File Manager');
  // Whether the host can move a file to the Trash. Off
  // until the server says so, so Move to Trash never shows where it would fail.
  const [canTrash, setCanTrash] = useState(false);
  // The host's platform, for whether its file names ignore case and how the
  // file opener splits a typed path; null until read.
  const [hostPlatform, setHostPlatform] = useState<string | null>(null);
  const trashName = trashNameFor(hostPlatform);
  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/platform', { signal: controller.signal })
      .then((r) => {
        if (!r.ok) throw new Error();
        return readJsonResponse<{ platform?: string; canTrash?: boolean }>(r);
      })
      .then((data) => {
        setCanTrash(data?.canTrash === true);
        const platform = data?.platform;
        if (typeof platform === 'string') setHostPlatform(platform);
        if (platform === 'darwin') setRevealLabel('Show in Finder');
        else if (platform === 'win32') setRevealLabel('Show in File Explorer');
        else setRevealLabel('Show in File Manager');
      })
      .catch(() => {});
    return () => controller.abort();
  }, []);

  // Context menu state
  const viewerCtxMenu = useContextMenu();
  const explorerCtxMenu = useContextMenu();
  const tabCtxMenu = useContextMenu();
  const sidebarCtxMenu = useContextMenu();

  // Triggers for remotely entering edit/reply mode on a CommentCard
  const { requestedEditor, triggerEdit, triggerReply } = useCommentCardTriggers();

  const viewerRef = useRef<MarkdownViewerHandle>(null);
  // The row that holds the card column and the document pane. The divider
  // measures against it to turn a drag into a width fraction.
  const focusLayoutRef = useRef<HTMLDivElement>(null);
  const rawViewRef = useRef<RawViewHandle>(null);
  // Raw view's unfolded comment markers. Held here so they survive switching
  // between the raw view and the editor; reset when the file changes.
  const [rawExpandedMarkers, setRawExpandedMarkers] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [rawMarkersPath, setRawMarkersPath] = useState(activeFilePath);
  if (rawMarkersPath !== activeFilePath) {
    setRawMarkersPath(activeFilePath);
    setRawExpandedMarkers(new Set());
  }
  const toggleRawMarker = useCallback((id: string) => {
    setRawExpandedMarkers((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);
  const liveEditorRef = useRef<LiveEditorHandle>(null);
  // The selection pill's formatting controls, backed by the editor's own
  // commands. Stable across renders; the pill reads the state on demand.
  const editTools = useMemo<EditTools>(
    () => ({
      getState: () => liveEditorRef.current?.formatState() ?? EMPTY_FORMAT_STATE,
      run: (cmd) => liveEditorRef.current?.format(cmd),
    }),
    [],
  );
  // The block picker opened from the margin's line handle (caret, no
  // selection) or by a slash on an empty line. Closes on a pick, Escape, or
  // a press anywhere else; arrows move the highlight and Enter picks it.
  const [menuHighlight, setMenuHighlight] = useState<FormatCommand | null>(null);
  const [blockMenu, setBlockMenu] = useState<{
    rect: DOMRect;
    current: BlockKind;
    table: boolean;
  } | null>(null);
  const openBlockMenu = useCallback(
    (rect: DOMRect) => {
      const state = editTools.getState();
      setBlockMenu({ rect, current: state.block, table: state.table });
    },
    [editTools],
  );
  useEffect(() => {
    if (!blockMenu) return;
    const order = menuOrder(blockMenu.table);
    setMenuHighlight(blockMenu.table ? order[0] : blockMenu.current);
    const close = () => {
      setBlockMenu(null);
      setMenuHighlight(null);
      liveEditorRef.current?.focus();
    };
    const onDown = (e: MouseEvent) => {
      if (!(e.target as HTMLElement | null)?.closest?.('[data-block-menu]')) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        close();
        return;
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        setMenuHighlight((cur) => {
          const i = cur ? order.indexOf(cur) : -1;
          const next = e.key === 'ArrowDown' ? i + 1 : i - 1;
          return order[(next + order.length) % order.length];
        });
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        setMenuHighlight((cur) => {
          const pick = cur ?? order[0];
          editTools.run(pick);
          setBlockMenu(null);
          liveEditorRef.current?.focus();
          return null;
        });
        return;
      }
      // Any other key is typing: the menu gets out of the way.
      if (e.key.length === 1 || e.key === 'Backspace' || e.key === 'Tab') close();
    };
    document.addEventListener('mousedown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('mousedown', onDown, true);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [blockMenu, editTools]);
  const renderedDiffRef = useRef<RenderedDiffViewHandle>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  // Selection is scoped to the prose column, NOT to containerRef. containerRef
  // is the scroll container, and CommentsRail mounts inside it, so resolving a
  // selection against it treats the comment sidebar as part of the document:
  // dragging across a comment card opened a composer anchored to sidebar text,
  // and contextAfter for a selection near the end of the document ran on into
  // rail text. useDragHandles already measures against the viewer's own
  // container for the same reason.
  const proseRef = useRef<HTMLDivElement>(null);
  const pageRef = useRef<HTMLDivElement>(null);

  // Ref to avoid rawMarkdown in callback dependencies (stabilizes function identities).
  const rawMarkdownRef = useRef(rawMarkdown);
  useLayoutEffect(() => {
    rawMarkdownRef.current = rawMarkdown;
  }, [rawMarkdown]);

  // Diff snapshot state
  const {
    currentSnapshot,
    currentReference,
    captureReference,
    captureReferences,
    restoreReference,
    seedReference,
    getReference,
  } = useDiffSnapshot(activeFilePath, rawMarkdownRef);

  // Ref to access snapshot state inside callbacks without adding dependencies.
  const currentSnapshotRef = useRef(currentSnapshot);
  useLayoutEffect(() => {
    currentSnapshotRef.current = currentSnapshot;
  }, [currentSnapshot]);

  // Edit mode is a property of the tab, so switching tabs shows each
  // document the way it was left; see TabState.editMode. It is a beta behind
  // a setting: with the setting off no tab is in edit mode, whatever it was
  // left in.
  const editAvailable = settings.enableEditMode;
  const editMode = editAvailable && Boolean(activeTab?.editMode);
  // Edit mode in the raw view edits the source there (SourceEditor) instead
  // of the rendered document (LiveEditor).
  const rawEditing = editMode && viewMode === 'raw';
  // The tab strip's pencil follows the same rule.
  const tabBarTabs = useMemo(
    () => (editAvailable ? tabs : tabs.map((t) => (t.editMode ? { ...t, editMode: false } : t))),
    [editAvailable, tabs],
  );
  // A comment written while the editor is open goes into the editor's
  // buffer at once, not on the next render: a keystroke in between would
  // carry the text without the comment and save over it.
  const editModeRef = useRef(false);
  const saveCommentEdit = useCallback(
    (content: string) => {
      saveFile(content);
      if (editModeRef.current) liveEditorRef.current?.syncText(content);
    },
    [saveFile],
  );
  const {
    handleEditorChange,
    flush: flushEditorSave,
    discardPending: discardPendingEditorSave,
    movePath: moveEditPath,
    forgetPath: forgetEditPath,
    saving: editorSaving,
  } = useEditMode({
    activeFilePath,
    updateTab,
    saveFileAt,
    flushSave: (path) => fileSync.flush(path),
    rawMarkdownRef,
  });
  flushEditsRef.current = flushEditorSave;
  editModeRef.current = editMode;
  // Leaving must not drop text that has not reached the disk. Every unload
  // sends what is waiting out its debounce, but a write already out holds the
  // next one back until it answers, and a held version or a failed write is
  // only in this page. So the browser asks before leaving while any of that
  // is so, and the desktop app's quit waits for the writes (`__mdrDocsPending`,
  // polled beside the drafts' own hooks in src-tauri/src/main.rs). A held
  // version or a failed write is not waited for (nothing will be sent), so once
  // the wait is over the shell asks here (`__mdrConfirmQuit`): with any file's
  // text still off disk, the reader picks Keep editing or Quit anyway, and the
  // shell polls `__mdrQuitAnswer` for it.
  const [quitQuestion, setQuitQuestion] = useState<string[] | null>(null);
  // The same question for a reload from the page's own buttons (see
  // requestReload). Only one of the two is open at a time.
  const [reloadQuestion, setReloadQuestion] = useState<string[] | null>(null);
  const quitAnswerRef = useRef<QuitAnswer | null>(null);
  // The quit the answer belongs to (the shell numbers each one): asked again
  // within it, after a reply that came too late, the page gives the same answer.
  const quitCycleRef = useRef<number | null>(null);
  const keepEditingOverQuit = useCallback(() => {
    quitAnswerRef.current = 'stay';
    setQuitQuestion(null);
  }, []);
  const quitAnyway = useCallback(() => {
    quitAnswerRef.current = 'quit';
    setQuitQuestion(null);
  }, []);
  useEffect(() => {
    const confirmQuit = (cycle?: number): QuitAnswer => {
      if (quitAnswerRef.current === 'asking') return 'asking';
      if (cycle !== undefined && cycle === quitCycleRef.current && quitAnswerRef.current) {
        return quitAnswerRef.current;
      }
      quitCycleRef.current = cycle ?? null;
      const unsaved = fileSync.unsavedPaths();
      if (unsaved.length === 0) {
        quitAnswerRef.current = 'quit';
        return 'quit';
      }
      quitAnswerRef.current = 'asking';
      setReloadQuestion(null);
      setQuitQuestion(unsaved);
      return 'asking';
    };
    const quitAnswer = (): QuitAnswer => quitAnswerRef.current ?? 'stay';
    // The shell gave up on this quit (the page went silent and the app stays
    // open). Scripts run in order, so this lands after an ask still queued
    // behind the stall: a question it opened goes again, or its Quit anyway
    // would answer nobody.
    const cancelQuit = (cycle?: number) => {
      if (cycle !== undefined && cycle !== quitCycleRef.current) return;
      if (quitAnswerRef.current !== 'asking') return;
      quitAnswerRef.current = 'stay';
      setQuitQuestion(null);
    };
    window.__mdrConfirmQuit = confirmQuit;
    window.__mdrQuitAnswer = quitAnswer;
    window.__mdrCancelQuit = cancelQuit;
    return () => {
      if (window.__mdrConfirmQuit === confirmQuit) delete window.__mdrConfirmQuit;
      if (window.__mdrQuitAnswer === quitAnswer) delete window.__mdrQuitAnswer;
      if (window.__mdrCancelQuit === cancelQuit) delete window.__mdrCancelQuit;
    };
  }, [fileSync]);
  // A rename or a trash still out holds that file's writes (see
  // performRename), so it counts until it answers and its writes go out.
  const docsPending = useCallback(
    () => fileSync.busyPaths().length + pendingFileActionsRef.current.size,
    [fileSync],
  );
  // The page's own Reload button (the update notice's) goes through here: a
  // reload drops text not on disk, and the desktop app shows no `beforeunload`
  // prompt. Like the quit, it sends what is waiting out its debounce, waits a
  // moment for the writes, then asks (Keep editing / Reload anyway) while any
  // file's text is still not on disk.
  const reloadAskingRef = useRef(false);
  // Set by Reload anyway, for that one unload: the browser's own prompt
  // would ask the same thing again. Taken by the unload it was for, or
  // dropped soon after if the page stays.
  const reloadChosenRef = useRef(false);
  const reloadPage = useCallback(() => {
    setReloadQuestion(null);
    location.reload();
  }, []);
  const reloadAnyway = useCallback(() => {
    reloadChosenRef.current = true;
    setTimeout(() => {
      reloadChosenRef.current = false;
    }, RELOAD_WAIT_MS);
    reloadPage();
  }, [reloadPage]);
  const keepEditingOverReload = useCallback(() => setReloadQuestion(null), []);
  const requestReload = useCallback(async () => {
    if (reloadAskingRef.current) return;
    reloadAskingRef.current = true;
    try {
      flushEditorSave();
      fileSync.flushAll();
      const deadline = performance.now() + RELOAD_WAIT_MS;
      while (docsPending() > 0 && performance.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      // A quit asked meanwhile has the reader's answer to give first.
      if (quitAnswerRef.current === 'asking') return;
      const unsaved = fileSync.unsavedPaths();
      if (unsaved.length === 0) reloadPage();
      else setReloadQuestion(unsaved);
    } finally {
      reloadAskingRef.current = false;
    }
  }, [fileSync, flushEditorSave, docsPending, reloadPage]);
  useEffect(() => {
    const flushDocs = () => {
      flushEditorSave();
      fileSync.flushAll();
    };
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      flushDocs();
      // The desktop app shows no prompt for this; its quit waits instead, and
      // the page's own Reload button asks first (requestReload).
      if (reloadChosenRef.current) {
        reloadChosenRef.current = false;
        return;
      }
      if (isDesktopApp() || fileSync.unsavedPaths().length === 0) return;
      e.preventDefault();
      e.returnValue = '';
    };
    window.__mdrFlushDocs = flushDocs;
    window.__mdrDocsPending = docsPending;
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      if (window.__mdrFlushDocs === flushDocs) delete window.__mdrFlushDocs;
      if (window.__mdrDocsPending === docsPending) delete window.__mdrDocsPending;
    };
  }, [fileSync, flushEditorSave, docsPending]);
  // A version on disk held beside the reader's edits to the active file,
  // shown with Keep my edits / Use the file on disk (see FileSync).
  const activeHeld = activeFilePath ? fileSync.heldOf(activeFilePath) : null;
  // The active file is deleted on disk: held beside edits, or with nothing
  // unsaved, which the notice reports as well (Restore file / Close tab).
  const activeGoneOnDisk = activeFilePath ? fileSync.isGoneOnDisk(activeFilePath) : false;
  // Writes that failed go in the corner notice, not the page notice: a failed
  // save can span several files, and the page notice is about the one on screen.
  // A file that also changed on disk sends nothing until the reader chooses
  // on its page: it gets no Retry, and says where to choose.
  const saveFailures = tabs.flatMap((t): SaveFailure[] => {
    const failure = t.filePath ? getSaveFailure(t.filePath) : null;
    if (!t.filePath || !failure) return [];
    if (failure.held) {
      return [{ path: t.filePath, message: SAVE_FAILED_HELD, action: 'none' }];
    }
    return [{ path: t.filePath, message: failure.message, action: 'retry' }];
  });
  // Files whose notice the reader dismissed. Typing on into a file that keeps
  // failing leaves it dismissed; the toolbar's failed icon stays (while any
  // open file is failing, in or out of edit mode) and brings the notice back.
  // A file whose write landed leaves the set, so failing again later is news,
  // and so is another file failing.
  const [dismissedSaveFailures, setDismissedSaveFailures] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const failingKey = JSON.stringify(saveFailures.map((f) => f.path));
  useEffect(() => {
    const failing = new Set(JSON.parse(failingKey) as string[]);
    setDismissedSaveFailures((prev) => {
      const kept = [...prev].filter((p) => failing.has(p));
      return kept.length === prev.size ? prev : new Set(kept);
    });
  }, [failingKey]);
  const saveNoticeShown = saveFailures.some((f) => !dismissedSaveFailures.has(f.path));
  // The toolbar's save icon. A save that lands quickly shows nothing; typing
  // that stays unsaved past SAVE_SHOWN_AFTER_MS shows a clock, and once that
  // lands, a check for SAVED_SHOWN_FOR_MS. Only a save that did land gets the
  // check: a refused write clears the icon, and a failed one shows as the
  // failed icon (`saveFailures`) with the corner notice.
  const fileSaveState = activeFilePath ? getSaveState(activeFilePath) : 'saved';
  const editPersisting = editorSaving || fileSaveState === 'saving';
  const fileSaveStateRef = useRef(fileSaveState);
  fileSaveStateRef.current = fileSaveState;
  const [saveIndicator, setSaveIndicator] = useState<'saving' | 'saved' | null>(null);
  const indicatorPathRef = useRef(activeFilePath);
  useEffect(() => {
    // Another tab's save is not this one's: a switch starts over, its clock
    // timed from the switch even when both tabs are saving.
    const switched = indicatorPathRef.current !== activeFilePath;
    indicatorPathRef.current = activeFilePath;
    if (switched) setSaveIndicator(null);
    if (editPersisting) {
      const t = setTimeout(() => setSaveIndicator('saving'), SAVE_SHOWN_AFTER_MS);
      return () => clearTimeout(t);
    }
    if (switched) return;
    setSaveIndicator((shown) =>
      shown === 'saving' && fileSaveStateRef.current === 'saved' ? 'saved' : null,
    );
  }, [editPersisting, activeFilePath]);
  useEffect(() => {
    if (saveIndicator !== 'saved') return;
    const t = setTimeout(() => setSaveIndicator(null), SAVED_SHOWN_FOR_MS);
    return () => clearTimeout(t);
  }, [saveIndicator]);
  // The block at the top of the viewport, captured just before a toggle and
  // restored in the other view once it has mounted.
  const scrollAnchorRef = useRef<ScrollAnchor | null>(null);
  // The raw view's counterpart: where the read-only raw view or the source
  // editor was looking when Edit or Done was pressed there.
  const rawPlaceRef = useRef<RawPlace | null>(null);
  // Whether RawView draws the diff (its own condition for its diff rows),
  // so a place taken there is not an exact scroll offset for the editor.
  // Kept in a ref: the diff lines are worked out further down.
  const diffDrawnInRawRef = useRef(false);
  // Only turning edit mode on hands the editor the keyboard. The editor also
  // mounts when the reader comes back to a tab left in edit mode, and taking
  // focus there would send their next keystroke into the file.
  const focusEditorOnMountRef = useRef(false);
  // A view switch while editing: what the editor being left handed over
  // (text, caret, place, undo history) for the one arriving. Cleared once
  // it has mounted.
  const editorHandoffRef = useRef<EditorHandoff | null>(null);
  const changeViewMode = useCallback(
    (mode: ViewMode) => {
      if (editMode && mode !== viewMode) {
        const scrollEl = containerRef.current;
        editorHandoffRef.current = scrollEl
          ? (liveEditorRef.current?.handoff(scrollEl) ?? null)
          : null;
        // After the handoff: the text it settled is saved too.
        flushEditorSave();
      }
      setViewMode(mode);
    },
    [editMode, viewMode, flushEditorSave, setViewMode],
  );
  const changeViewModeRef = useRef(changeViewMode);
  changeViewModeRef.current = changeViewMode;
  // The reader's own switch, which can come while a jump still scrolls the
  // view it is about to replace.
  const afterGlide = useAfterGlide(containerRef);
  const switchView = useCallback(
    (mode: ViewMode) => afterGlide(() => changeViewModeRef.current(mode)),
    [afterGlide],
  );
  const setEditMode = useCallback(
    (on: boolean) => {
      if (!activeFilePath) return;
      focusEditorOnMountRef.current = on;
      if (!on) flushEditorSave();
      const scrollEl = containerRef.current;
      const prose = proseRef.current;
      if (viewMode === 'raw') {
        // The raw view keeps its place by line: the source editor lays lines
        // out as RawView does, so without diff rows the offset carries over.
        rawPlaceRef.current = null;
        if (scrollEl && on) {
          const top = rawViewRef.current?.topPlace();
          if (top) {
            rawPlaceRef.current = {
              scrollTop: scrollEl.scrollTop,
              ...top,
              exact: !diffDrawnInRawRef.current,
            };
          }
        } else if (scrollEl) {
          rawPlaceRef.current = liveEditorRef.current?.rawPlace?.(scrollEl) ?? null;
        }
      } else if (scrollEl && prose) {
        if (on) captureDetails(prose, activeFilePath);
        scrollAnchorRef.current = on
          ? captureRenderedAnchor(scrollEl, prose)
          : (liveEditorRef.current?.viewportAnchor(scrollEl) ?? null);
      }
      updateTab(activeFilePath, { editMode: on });
    },
    [activeFilePath, updateTab, flushEditorSave, viewMode],
  );
  // Turning the beta off while editing closes the editor: its pending save
  // goes out first, as it does when the reader switches to Read.
  const editAvailableRef = useRef(editAvailable);
  useEffect(() => {
    if (editAvailableRef.current && !editAvailable) flushEditorSave();
    editAvailableRef.current = editAvailable;
  }, [editAvailable, flushEditorSave]);
  // Entering edit mode: the editor applies the anchor itself on mount (it
  // has to happen inside its own mount effect so React's dev-mode second
  // mount is positioned too), so the ref is only cleared here, after the
  // commit. Leaving edit mode: the rendered DOM is static, apply directly.
  useLayoutEffect(() => {
    if (editMode) return;
    if (proseRef.current) restoreDetails(proseRef.current, activeFilePathRef.current ?? undefined);
    const anchor = scrollAnchorRef.current;
    if (!anchor) return;
    scrollAnchorRef.current = null;
    const scrollEl = containerRef.current;
    const prose = proseRef.current;
    if (scrollEl && prose) applyRenderedAnchor(scrollEl, prose, anchor);
  }, [editMode]);
  // Done in the raw view: RawView is static, so the source editor's place
  // is applied here: its top line back at its offset. With the diff drawn,
  // RawView's own first-change scroll runs on mount (as turning the diff on
  // does), and this leaves it be.
  useLayoutEffect(() => {
    if (editMode) return;
    const place = rawPlaceRef.current;
    if (!place) return;
    rawPlaceRef.current = null;
    const scrollEl = containerRef.current;
    if (viewMode !== 'raw' || !scrollEl || diffDrawnInRawRef.current) return;
    // By line: the editor's own offsets rest on estimated heights for lines
    // it never drew (past its measuring walk, or after a jump), while every
    // RawView row is real. The offset alone is the fallback.
    if (!rawViewRef.current?.showPlace(place)) scrollEl.scrollTop = place.scrollTop;
  }, [editMode, viewMode]);
  // The editor mounts once per tab (keyed on its instanceId), so a new file
  // opened straight into edit mode from another tab in edit mode is a mount
  // too: the focus it was given is spent there.
  const liveEditorKey = activeTab ? String(activeTab.instanceId) : '';
  // A view switch while editing mounts the other editor too.
  useEffect(() => {
    // Spent by the mount, or never used when edit mode ended in the same
    // batch.
    editorHandoffRef.current = null;
    if (!editMode) return;
    scrollAnchorRef.current = null;
    rawPlaceRef.current = null;
    focusEditorOnMountRef.current = false;
  }, [editMode, liveEditorKey, viewMode]);
  // Focus never lands on nothing while editing: when a comment box, reply or
  // card closes and would leave focus on the body (Escape, Cancel, a sent
  // reply), the editor takes it back with its caret where it was.
  useEffect(() => {
    if (!editMode) return;
    const onFocusOut = (e: FocusEvent) => {
      const from = e.target as Element | null;
      if (e.relatedTarget) return;
      if (!from?.closest?.('[data-comment-form], [data-comments-rail], [data-comment-popover]'))
        return;
      requestAnimationFrame(() => {
        if (document.activeElement !== document.body) return;
        // A box still open (its textarea lost focus to a click on inert
        // chrome) keeps the keystrokes: they are meant for the reply, not
        // the document.
        const openBox = document.querySelector(
          '[data-comment-form] textarea, [data-comments-rail] textarea, [data-comment-popover] textarea',
        );
        if (openBox) return;
        liveEditorRef.current?.focus();
      });
    };
    // Escape on a card itself (no box open) closes nothing, so no focusout
    // fires; it still means "back to the text". One that closed a menu is kept
    // from here (useDismiss), and the menu's button has the focus by now.
    let heard = false;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.repeat) heard = true;
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || !heard) return;
      heard = false;
      const active = document.activeElement;
      if (!(active instanceof HTMLElement)) return;
      if (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT') return;
      if (!active.closest('[data-comments-rail], [data-comment-popover]')) return;
      liveEditorRef.current?.focus();
    };
    // Let go in another window.
    const onBlur = () => (heard = false);
    document.addEventListener('focusout', onFocusOut);
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('focusout', onFocusOut);
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('keyup', onKeyUp);
    };
  }, [editMode]);
  const diffShowing = Boolean(diffEnabled && currentSnapshot);
  const canEdit = editAvailable && !isLoading && !error;
  // A failed reload keeps a tab from starting to edit, never from stopping.
  const canToggleEdit = editMode ? !isLoading : canEdit;
  const toggleEditMode = useCallback(() => {
    if (!canToggleEdit) return;
    setEditMode(!editMode);
  }, [canToggleEdit, editMode, setEditMode]);

  // Track whether the diff has unseen external changes (badge indicator on diff button)
  const [diffPending, setDiffPending] = useState(false);

  // An agent's before copy (mdr_baseline) arrives silently: the diff button
  // enables on its own. The pending dot lights only when the active file's
  // text, ignoring comment markers, already differs from that copy, which is
  // the agent-first case where the edit landed before the reference did.
  const activeFilePathRef = useRef(activeFilePath);
  useLayoutEffect(() => {
    activeFilePathRef.current = activeFilePath;
  }, [activeFilePath]);

  // Reset the diff to the file as it is now (marking it reviewed, or emptying
  // its open comments) and offer to undo that: in the toast, and through the
  // undo slot (Cmd+Z, the palette) once the toast is gone. Putting the old
  // reference back never touches the file, so the toast's Undo still lands on
  // the right file after a tab switch. It only checks that nothing has moved
  // that file's reference since: a handoff captures one without a toast.
  //
  // `prior` is a delete that set the reset off (it removed the last open
  // comment). Its own toast and undo were just replaced by this one, so this
  // undo reverses both: the comment comes back, and the diff with it.
  const resetDiffWithUndo = useCallback(
    (message: string, prior: UndoEntry | null = null) => {
      const path = activeFilePath;
      const prev = captureReference('review');
      if (!path) return;
      const reset = getReference(path);
      const entry: UndoEntry = {
        kind: prior ? prior.kind : 'diff-reset',
        what: prior ? prior.what : 'diff reset',
        filePath: path,
        run: () => {
          if (!holdsUndo(entry)) return;
          // A folded delete writes the open file, so from another file it
          // refuses, and the pair stays for when its file is back. Taking
          // the pair and leaving the delete alone would let it come back
          // later without its diff.
          if (prior && activeFilePathRef.current !== path) {
            showToast("Couldn't undo. The delete was in another file.", 'error');
            return;
          }
          takeUndo(entry);
          const diffUnmoved = getReference(path) === reset;
          if (prior) {
            // The delete restores (or refuses) and confirms itself. The diff
            // comes back only alongside the comment, never on its own.
            offerUndo(prior);
            if (diffUnmoved && prior.isCurrent?.()) restoreReference(prev, path);
            prior.run();
            return;
          }
          if (!diffUnmoved) {
            showToast("Couldn't undo. The diff changed after the reset.", 'error');
            return;
          }
          restoreReference(prev, path);
          showToast('Diff restored.', 'info');
        },
      };
      offerUndo(entry);
      showToast(message, 'info', { label: 'Undo', onClick: entry.run });
    },
    [
      activeFilePath,
      captureReference,
      getReference,
      restoreReference,
      showToast,
      offerUndo,
      holdsUndo,
      takeUndo,
    ],
  );
  const activeIsLoadingRef = useRef(isLoading);
  useLayoutEffect(() => {
    activeIsLoadingRef.current = isLoading;
  }, [isLoading]);
  const seedAwaitingLoadRef = useRef<{ path: string; ref: DiffReference } | null>(null);
  const checkSeedAgainstFile = useCallback(
    (ref: DiffReference) => {
      try {
        // Same comparison the external-change handler uses: the diff is
        // computed on comment-stripped text, so marker-only differences
        // must not light the dot over an empty diff.
        const before = parseComments(ref.content).cleanMarkdown;
        const now = parseComments(rawMarkdownRef.current).cleanMarkdown;
        if (before !== now) setDiffPending(true);
      } catch {
        /* unparseable content: leave the dot alone */
      }
    },
    [rawMarkdownRef],
  );
  // A seed that arrives while the file is still loading is checked once the
  // load finishes (see the effect below), so it is never silently dropped.
  const onBaselineSeeded = useCallback(
    (path: string, ref: DiffReference) => {
      if (path !== activeFilePathRef.current) return;
      if (activeIsLoadingRef.current) {
        seedAwaitingLoadRef.current = { path, ref };
        return;
      }
      checkSeedAgainstFile(ref);
    },
    [checkSeedAgainstFile],
  );
  useEffect(() => {
    const pending = seedAwaitingLoadRef.current;
    if (!pending || isLoading) return;
    seedAwaitingLoadRef.current = null;
    if (pending.path === activeFilePath) checkSeedAgainstFile(pending.ref);
  }, [isLoading, activeFilePath, checkSeedAgainstFile]);
  const { movePath: moveBaselinePath, forgetPath: forgetBaselinePath } = useAgentBaselines({
    openPaths: tabs.map((t) => t.filePath),
    getReference,
    seedReference,
    onSeeded: onBaselineSeeded,
  });

  // Single source of truth for diff state — both views and the panel
  // toolbar badge read from this so they always agree, and the badge can
  // appear immediately on snapshot+content-change without entering diff mode.
  const {
    diffLines,
    chunkCount: diffChunkCount,
    oldCleanToRawLine,
    newCleanToRawLine,
  } = useDiffLines(rawMarkdown, currentSnapshot);
  diffDrawnInRawRef.current = diffEnabled && diffLines != null;
  // The source editor draws no diff: while it is the raw view's surface the
  // overlay is off on screen (the setting stays, and comes back on Done).
  const diffDrawn = diffEnabled && !rawEditing;

  // Copy document — strips comment markers so reviewers paste clean prose,
  // not the agent metadata. Lives at App level so the panel toolbar can call
  // it from either view.
  const [copyFeedback, setCopyFeedback] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    },
    [],
  );

  /**
   * Write back content whose timestamps we corrected on the way in. Not the
   * reader's edit: it goes through the file's writer as a derived edit, which
   * never makes a conflict (a change on disk meanwhile is taken in and the
   * stamps made again) and never goes over a held one. Debounced so an agent
   * can finish a batch first.
   */
  const scheduleBackfillWrite = useCallback(
    (path: string, content: string) =>
      saveFileAt(path, content, { derived: true, delay: BACKFILL_WRITE_DELAY_MS }),
    [saveFileAt],
  );
  // `announce` asks for a toast on success too, saying what was copied: the
  // strip's button only swaps its icon for a checkmark.
  const handleCopyDocument = useCallback(
    (announce?: boolean) => {
      // The parser's clean text, so a documentation example of the marker
      // format inside backticks is copied rather than stripped (#123).
      const clean = parseComments(rawMarkdownRef.current).cleanMarkdown;
      navigator.clipboard.writeText(clean).then(
        () => {
          setCopyFeedback(true);
          if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
          copyTimerRef.current = setTimeout(() => setCopyFeedback(false), 2000);
          if (announce) showToast('Copied the document without comment markers.', 'success');
        },
        () => showToast("Couldn't copy the document.", 'error'),
      );
    },
    [showToast],
  );

  // Filled in from overlayOpen, next to the start-up reveal just above the
  // returned tree, once every overlay it reads exists.
  const escapeOwnedElsewhereRef = useRef<() => boolean>(() => false);
  // The same list, for a new deck deciding whether the reader is busy.
  const overlayOpenRef = useRef(false);
  // Filled in from the draft session once it exists, further down: a new
  // selection over an open composer keeps its text as a draft and takes over.
  const replaceLockedRef = useRef<((next: SelectionInfo) => boolean) | null>(null);
  // Set once the draft session exists, below; called from a layout effect.
  const selectionMovedRef = useRef<(from: SelectionInfo, to: SelectionInfo) => boolean>(
    () => false,
  );
  // Likewise: a plain click away from an open composer sets its draft aside.
  const clickAwayLockedRef = useRef<((event: MouseEvent) => void) | null>(null);
  const {
    selection,
    pendingSelection,
    commentSelection,
    isPending,
    clearSelection,
    lockSelection,
    unlockSelection,
    adoptSelection,
    moveSelection,
    movedFrom,
    widenedFrom,
  } = useSelection(proseRef as RefObject<HTMLElement | null>, escapeOwnedElsewhereRef, {
    replaceLocked: replaceLockedRef,
    clickAwayLocked: clickAwayLockedRef,
    mousePending: editMode,
  });

  // Mirrors cleanMarkdown for callbacks that must stay stable: the marker-free
  // document is what a copy hands back, and it is what the block spans index.
  const cleanMarkdownRef = useRef('');

  // Copy as Markdown: the document's own source where the selection lines up
  // with blocks, and markdown rebuilt from the rendered fragment where it does
  // not. The scope is exact either way, so what lands on the clipboard is what
  // was highlighted and nothing more.
  //
  // Read from the painted marks, or, for a touch or pen selection that stays
  // pending and is never painted, from the browser's own range (#101), or from
  // the selection a menu was opened on, found again by its text near its
  // offset (a bare-word right-click was never painted). Null when none of
  // them is there to read. While editing, the selection IS markdown: the
  // editor's slice, with any comment-marker bytes removed.
  const selectionAsMarkdown = useCallback(
    (sel?: SelectionInfo): string | null => {
      if (editMode) return liveEditorRef.current?.selectedMarkdown() || null;
      const container = proseRef.current;
      if (!container) return null;
      const range =
        rangeFromPaintedSelection(container) ??
        rangeFromLiveSelection(container) ??
        (sel ? rangeForSelectionInfo(container, sel) : null);
      if (!range) return null;
      return resolveSelectionMarkdown(range, container, cleanMarkdownRef.current)?.markdown ?? null;
    },
    [editMode],
  );
  const resolveLiveSelection = useCallback(
    () => (proseRef.current ? resolveSelection(proseRef.current) : null),
    [],
  );
  // What the palette's "Copy selection as markdown" copies, read when the
  // palette OPENS rather than when the command runs (#163). Opening it focuses
  // its input, which takes the browser's live range with it, so a touch or pen
  // selection (pending, never painted) would have nothing left to read. And the
  // mouseup of a click on the item drops a committed selection before the
  // click lands, which took the item out of the list from under the pointer.
  const [paletteSelectionMarkdown, setPaletteSelectionMarkdown] = useState<string | null>(null);
  // Every way of opening the palette (the shortcut, the header's chip) goes
  // through here, so each reads the selection the same way first.
  // What the palette's input starts with: empty, or `:` for go to line. A
  // new token sets it again, even while the palette is already open.
  const [paletteQueryRequest, setPaletteQueryRequest] = useState({ text: '', token: 0 });
  const openCommandPalette = useCallback(
    (query = '') => {
      if (activeModal !== 'commandPalette') setPaletteSelectionMarkdown(selectionAsMarkdown());
      setPaletteQueryRequest((r) => ({ text: query, token: r.token + 1 }));
      setActiveModal('commandPalette');
    },
    [activeModal, selectionAsMarkdown, setActiveModal],
  );
  const requestCommentFocus = useCallback(
    (commentId: string, origin: CommentFocusOrigin = 'jump') =>
      setRequestedCommentFocus({ commentId, token: Date.now(), origin }),
    [],
  );

  // Comment state and operations
  const {
    sessions: reviewSessions,
    shownSessions: shownReviewSessions,
    refresh: refreshReviewSessions,
    fetched: reviewSessionsFetched,
    loaded: reviewSessionsLoaded,
  } = useReviewSession(
    activeFilePath ? [...tabs.map((t) => t.filePath), activeFilePath] : tabs.map((t) => t.filePath),
  );
  // An agent can add files to a review this tab is showing (#117): open them.
  useOpenAddedReviewFiles(shownReviewSessions, openTabInBackground, showToast);
  // System notifications for agent activity while the window is in the
  // background (#244). Desktop app only, and only with the setting on.
  const agentNotificationsOn = canNotify && settings.agentNotifications;
  const { reportFileChange: reportAgentFileChange, permission: agentNotificationPermission } =
    useAgentNotifications({
      enabled: agentNotificationsOn,
      readerName: author,
      sessions: reviewSessions,
      sessionsLoaded: reviewSessionsLoaded,
    });
  // The review the docked row shows. Its files are what the tab strip marks,
  // so the marks match what the row's Send covers even with other reviews
  // open, and whether it needs the reader sets the row's emphasis.
  const [shownReview, setShownReview] = useState<ShownReview | null>(null);
  // A user review brings its own Send for its files, so Hand off (the strip
  // button and the palette command alike) steps aside while the active file
  // is in one. An agent's review has no send of its own, only End review, so
  // the reader's own comments can still be handed off there.
  const sendingReviewId = useMemo(() => {
    const [first, ...others] = shownReviewSessions.filter(
      (s) => s.origin === 'user' && activeFilePath && s.filePaths.includes(activeFilePath),
    );
    return (others.find((s) => s.id === shownReview?.id) ?? first)?.id ?? null;
  }, [activeFilePath, shownReviewSessions, shownReview?.id]);
  const reviewOwnsSending = sendingReviewId !== null;
  // Comments to go to that review's agent without waiting for the others (#502). The row
  // sends them, as it does the rest.
  const [sendNow, setSendNow] = useState<readonly SendNow[]>([]);
  const sendCommentNow = useMemo(
    () =>
      sendingReviewId && activeFilePath
        ? (id: string) =>
            setSendNow((list) => [
              ...list,
              { sessionId: sendingReviewId, path: activeFilePath, id },
            ])
        : null,
    [sendingReviewId, activeFilePath],
  );
  useEffect(() => {
    const isOpen = (x: SendNow) => tabs.some((t) => t.filePath === x.path);
    const late = sendNow.filter(
      (x) => !isOpen(x) || !shownReviewSessions.some((s) => s.id === x.sessionId),
    );
    if (late.length === 0) return;
    setSendNow((list) => list.filter((x) => !late.includes(x)));
    // A review with no file open is not among those shown, so the file is asked first.
    const closed = late.find((x) => !isOpen(x));
    const what = closed ? getPathBasename(closed.path) : 'The review';
    showToast(`${what} closed before your comment was sent. It is still in the file.`, 'error');
  }, [sendNow, tabs, shownReviewSessions, showToast]);
  // The server's pending deck per shown session: which questions it holds, in
  // what order, under which askId, on which file. The banner counts and opens
  // decks from this rather than from the markers, so a deck whose markers were
  // all removed from the file still shows, and can be sent or ended. Read here,
  // above the comments, because Hand off leaves out what a deck carries; the
  // markers' refresh key is set further down (currentLiveDecisionKey).
  const [liveDecisionKey, setLiveDecisionKey] = useState('');
  const shownSessionIds = useMemo(
    () => shownReviewSessions.map((s) => s.id),
    [shownReviewSessions],
  );
  const { decks: pendingDecks, refresh: refreshPendingDecks } = usePendingDecks(
    shownSessionIds,
    liveDecisionKey,
  );
  // What open reviews already carry, which Hand off leaves out (HandoffHold):
  // what they sent, and the reader's comments a live deck sends with it. A
  // deck carries them only while its review is the file's one open review.
  const handoffHold = useMemo(() => {
    const open = reviewSessions.filter((s) => s.status === 'open');
    const deckSinceByFile = new Map<string, number>();
    for (const deck of pendingDecks.values()) {
      if (!deck.createdAt) continue;
      const shared = open.some(
        (s) => s.id !== deck.sessionId && s.filePaths.includes(deck.filePath),
      );
      const at = Date.parse(deck.createdAt);
      if (!shared && Number.isFinite(at)) deckSinceByFile.set(deck.filePath, at);
    }
    return {
      reviews: open.map((s) => ({ filePaths: s.filePaths, sent: sentInSession(s) })),
      deckSinceByFile,
    };
  }, [reviewSessions, pendingDecks]);
  const reviewFilePaths = useMemo(() => new Set(shownReview?.filePaths ?? []), [shownReview]);
  // An agent thread in a review that is still open belongs to the live agent
  // there: an mdr_ask answer already went back through mdr_ask. Hand off
  // leaves those threads out (handoffComments).
  const liveSessionIds = useMemo(
    () => new Set(reviewSessions.filter((s) => s.status === 'open').map((s) => s.id)),
    [reviewSessions],
  );

  const {
    activeCommentId,
    setActiveCommentId,
    comments,
    cleanMarkdown,
    html,
    missingAnchors,
    newOrphanIds,
    commentCounts,
    handoffStates,
    resolvedCommentCounts,
    commentIdsByFile,
    commentStanding,
    agentCommentCounts,
    commentCount,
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
    handleHighlightClick,
    orderedComments,
    handleSidebarActivate,
    handleAnchorChange,
    handleReanchorToSelection,
    handleJumpToNext: jumpToNextComment,
    handleJumpToPrev: jumpToPrevComment,
    updateAndSave,
  } = useComments({
    rawMarkdown,
    rawMarkdownRef,
    setRawMarkdown,
    saveFile: saveCommentEdit,
    author,
    enableResolve: settings.enableResolve,
    keepLineBreaks: settings.keepLineBreaks,
    renderHtmlComments: settings.renderHtmlComments,
    hiddenCommentPrefixes: enabledHiddenCommentPrefixes,
    tabs,
    activeFilePath,
    viewerRef,
    rawViewRef,
    liveEditorRef,
    editMode,
    // A comment mutation writes the whole current text itself, including
    // any keystroke whose debounced save is still pending; that save would
    // otherwise land after it with the older text.
    beforeOwnSave: discardPendingEditorSave,
    showToast,
    clearSelection,
    setAutoExpandForm,
    requestCommentFocus,
    undoSlot,
    liveSessionIds,
    handoffHold,
    handedOff,
  });
  // Hand off's file picker leaves out files a user review owns, whose
  // comments that review's Send delivers.
  const handoffStatesOutsideReviews = useMemo(() => {
    const owned = new Set(
      shownReviewSessions
        .filter((session) => session.origin === 'user')
        .flatMap((session) => session.filePaths),
    );
    if (owned.size === 0) return handoffStates;
    return new Map([...handoffStates].filter(([path]) => !owned.has(path)));
  }, [handoffStates, shownReviewSessions]);

  // `commentCount` is the OPEN count, so the resolved tail is whatever the
  // total has beyond it. Counted in both modes: a file can carry resolved
  // markers with the resolve workflow off, and they are finished there too
  // (#159).
  const resolvedCommentCount = comments.length - commentCount;

  // Bulk delete is unrecoverable, so every entry point (rail kebab, list
  // footer, command palette) confirms first. This backs the palette's.
  const [confirmDeleteAll, setConfirmDeleteAll] = useState(false);

  // Review frontier: when the active file's open comments cross to zero, advance
  // the diff reference to the current content so the diff resets for the next
  // round. Gated on the resolve feature so the "resolved" story is always true.
  const prevOpenCountRef = useRef(commentCount);
  const advancedForEpisodeRef = useRef(false);
  const frontierFileRef = useRef(activeFilePath);
  const prevResolveEnabledRef = useRef(settings.enableResolve);
  useEffect(() => {
    const fileChanged = frontierFileRef.current !== activeFilePath;
    const resolveEnabledChanged = prevResolveEnabledRef.current !== settings.enableResolve;
    const prevOpenCount = prevOpenCountRef.current;
    frontierFileRef.current = activeFilePath;
    prevOpenCountRef.current = commentCount;
    prevResolveEnabledRef.current = settings.enableResolve;

    // A new open comment starts a fresh episode.
    if (commentCount > 0) advancedForEpisodeRef.current = false;
    // Nor is the round over when the last of them were taken out unread, as the notice says.
    const loss = unreadLossRef.current;
    const isUnread = loss?.path === activeFilePath && loss.text === rawMarkdownRef.current;
    if (isUnread) unreadLossRef.current = null;

    if (
      !isUnread &&
      shouldAdvanceFrontier({
        resolveEnabled: settings.enableResolve,
        hasReference: currentReference != null,
        prevOpenCount,
        openCount: commentCount,
        alreadyAdvanced: advancedForEpisodeRef.current,
        fileChanged,
        resolveEnabledChanged,
      })
    ) {
      advancedForEpisodeRef.current = true;
      // A delete that is still the file's last change is what emptied the
      // open count (a resolve, or an agent's edit, changes the text after it).
      const prior = peekUndo();
      const byDelete =
        prior?.kind === 'comment-delete' && prior.filePath === activeFilePath && prior.isCurrent?.()
          ? prior
          : null;
      resetDiffWithUndo(
        byDelete ? 'Comment deleted. Diff reset.' : 'All comments resolved. Diff reset.',
        byDelete,
      );
    }
  }, [
    commentCount,
    activeFilePath,
    currentReference,
    settings.enableResolve,
    resetDiffWithUndo,
    peekUndo,
  ]);

  // A rail can exist in this view at all: rendered mode, not showing a diff
  // snapshot. Whether it actually fits is layered on via geometry.railFits /
  // railShown below. Derived once so the many rail-surface call sites
  // (railAllowed, the surface toggles, the focus-routing effects, the density
  // strip, the margin layer render) cannot silently diverge when rail
  // eligibility changes.
  // The editor paints its anchors with the diff drawn on its lines, so the
  // rail stays while editing; the reading view's diff redraws the document
  // as segments and has none.
  const railCapable =
    viewMode === 'rendered' && (editMode || !(diffEnabled && currentSnapshot != null));
  const railAllowed = railCapable && sidebarVisible && !focusMode;
  // Resolved comments still paint a faint trace on their anchor, but they get
  // no margin card: one would read as an orphan, and the whole point of
  // Anchored density is that the column holds what still needs a decision.
  const marginComments = useMemo(
    () => comments.filter((c) => getEffectiveStatus(c) !== 'resolved'),
    [comments],
  );
  // Membership, not a scan: railWouldShowThread below runs in the render body
  // whenever a popover is open, and App re-renders on every scroll frame.
  const marginCommentIds = useMemo(
    () => new Set(marginComments.map((c) => c.id)),
    [marginComments],
  );
  // The anchored rail earns its gutter width only once it has a card to
  // place. List density always reserves: its panel is intentional even when
  // empty. Anchored + zero non-resolved comments collapses the empty margin
  // instead of parking a wide dead gutter next to the prose. The rail itself
  // stays mounted (railShown is unaffected, so chrome and routing are
  // unchanged); the sheet re-centers on the prose and the freed width goes to
  // the column, so a comment-free document reads at its full Document width.
  // Note this boundary is the open-comment count crossing 0 and 1, not a
  // one-way door: resolving, deleting or unresolving the last comment swaps
  // the column back the other way, and between 888 and 1080 of content width
  // that rewraps the prose.
  // Except when the reader asked for the rail on such a file (the comments
  // toggle, or a layout pick): then it reserves the gutter for a "No comments
  // yet" note, rather than answering the click with nothing. Dropped on a file
  // switch and once a card exists, so it never outlives the empty state.
  const [emptyRailRequested, setEmptyRailRequested] = useState(false);
  // The active file's drafts, all of them: one open in its box still counts
  // as rail content, so resuming the only draft does not collapse the gutter.
  // Set from draftSession further down, in a layout effect, since the session
  // is built from values this block comes before.
  const [allDraftViews, setAllDraftViews] = useState<DraftView[]>(NO_DRAFT_VIEWS);
  // The ones that get a card; the draft open in its box has none.
  const railDraftViews = useMemo(() => allDraftViews.filter((v) => !v.editing), [allDraftViews]);
  // The draft open in the comment box has no card, so it leaves the rail
  // empty: Cmd+\ then floats the box rather than turning the pane setting off.
  const anchoredRailEmpty =
    railDensity === 'anchored' && marginComments.length === 0 && railDraftViews.length === 0;
  // The gutter opens when the comment box expands on a file whose rail is
  // empty, and stays open until the file changes, so the page reflows once, as
  // the reader starts writing, and never again when the box closes with
  // nothing kept. Unlike emptyRailRequested it shows no note.
  const [gutterHeld, setGutterHeld] = useState(false);
  useEffect(() => {
    setGutterHeld(false);
  }, [activeFilePath]);
  const anchoredRailEmptyRef = useRef(anchoredRailEmpty);
  anchoredRailEmptyRef.current = anchoredRailEmpty;
  // Where the open comment box sits: in the margin beside its passage, or
  // floating by its selection. Decided when the box opens (from the margin
  // eligibility below), for the form rendered under `sessionKey`; `slot`
  // names this opening for the margin layout. It only ever goes from the
  // margin to floating while open, never back.
  const [composerPlacement, setComposerPlacement] = useState<{
    sessionKey: number;
    kind: 'margin' | 'float';
    slot: number;
  } | null>(null);
  const composerInMargin = composerPlacement?.kind === 'margin';
  // The box's outer height in the margin, as it reports it, and the anchor its
  // slot is laid out against until the selection's mark is measured. Both
  // belong to one opening (`slot`).
  const [composerSlotHeight, setComposerSlotHeight] = useState<number | null>(null);
  const [composerFallback, setComposerFallback] = useState<{
    slot: number;
    top: number | null;
  } | null>(null);
  // The page skips its width transition for the commit that opens the gutter
  // for a box in the margin, or that opens the box while the gutter is still
  // animating open: the box is placed in the gutter's column at once, and a
  // column still animating open would put it over the prose. One already
  // running is finished where the box opens (finishWidthTransitions).
  const [instantGutter, setInstantGutter] = useState(false);
  useEffect(() => {
    if (!instantGutter) return;
    let second = 0;
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() => setInstantGutter(false));
    });
    return () => {
      cancelAnimationFrame(first);
      cancelAnimationFrame(second);
    };
  }, [instantGutter]);
  useEffect(() => {
    setEmptyRailRequested(false);
  }, [activeFilePath]);
  useEffect(() => {
    if (!anchoredRailEmpty) setEmptyRailRequested(false);
  }, [anchoredRailEmpty]);
  // A box in the margin holds its gutter open whatever else lets it go.
  const railHasContent = !anchoredRailEmpty || emptyRailRequested || gutterHeld || composerInMargin;
  const railHasContentRef = useRef(railHasContent);
  railHasContentRef.current = railHasContent;
  const geometry = usePageGeometry(
    containerRef as RefObject<HTMLElement | null>,
    railAllowed,
    viewMode === 'rendered',
    DOC_WIDTH_COLS[settings.docWidth],
    railHasContent,
    // Settings decide the column width (Document width), so a document
    // shown before they arrive has not reached its width yet.
    settingsHydrated && !isLoading ? activeFilePath : null,
  );
  const railShown = geometry.railShown;
  // The comment box opens in the margin when the margin shows in Anchored
  // density: the rendered view without the diff overlay, comments on, not
  // focus mode, and a window wide enough for the rail (all of it railShown).
  // Read when the box opens; while it is open, only a loss counts (see the
  // fallback effect below).
  const marginComposerEligible = railShown && railDensity === 'anchored';
  const marginComposerEligibleRef = useRef(marginComposerEligible);
  marginComposerEligibleRef.current = marginComposerEligible;
  // Off until the loaded document's width has painted, so opening or
  // switching to a document does not animate the sheet from the placeholder
  // width, or from the collapsed gutter to one its comments reserve.
  const pageWidthTransition =
    geometry.settled && !instantGutter
      ? 'motion-safe:transition-[width] motion-safe:duration-150'
      : '';

  // Whether the rail would draw this comment's thread at all, setting aside
  // whether it happens to be on screen. Anchored density draws only
  // marginComments, so a resolved comment has no card there however wide the
  // window is; List density keeps every comment. Callers that are about to
  // OPEN a surface want this one; callers asking what the user can see right
  // now want railCanShowThread below.
  const railWouldShowThread = useCallback(
    (commentId: string) => railDensity !== 'anchored' || marginCommentIds.has(commentId),
    [railDensity, marginCommentIds],
  );

  // List density reveals a card by widening its filter toward whichever comment
  // is being activated, and that widen fires on an activation CHANGE. Any entry
  // point that can target a comment which is ALREADY active has to send the
  // request as an event instead, or it changes no state and lands nowhere. That
  // is every entry point a trace added: clicking it, its density tick, and the
  // context menu it opens.
  const requestListFocus = useCallback(
    (commentId: string) => {
      if (railShown && railDensity !== 'anchored') {
        requestCommentFocus(commentId, 'highlight');
      }
    },
    [railShown, railDensity, requestCommentFocus],
  );

  // The comments drawer is the fallback comment surface wherever the rail
  // cannot show: raw view, diff mode, or a rendered view too narrow to fit
  // it. Close it automatically once the rail becomes available again, so
  // the two surfaces never show at the same time.
  const [drawerOpen, setDrawerOpen] = useState(false);

  // An overlay taking the screen closes any open context menu. Without this the
  // palette, settings, the file opener or the comments drawer render on top of
  // a menu that is still live underneath, which is the same
  // two-surfaces-for-one-gesture problem the pill has with this menu. Keyed on
  // the overlay state rather than patched into each shortcut, so a new overlay
  // inherits it. The drawer is separate from activeModal but covers the
  // viewport the same way, and Cmd+\\ opens it with no mousedown for the
  // menu's own outside-close to catch. A layout effect, so the menu goes in
  // the same commit the overlay opens in: as a passive effect it could run a
  // frame later, and an Escape landing in between closed the overlay and the
  // menu at once, so the composer never learned it was owed focus (#100).
  const closeViewerMenu = viewerCtxMenu.close;
  const closeExplorerMenu = explorerCtxMenu.close;
  const closeTabMenu = tabCtxMenu.close;
  const closeSidebarMenu = sidebarCtxMenu.close;
  useLayoutEffect(() => {
    if (!activeModal && !drawerOpen) return;
    closeViewerMenu();
    closeExplorerMenu();
    closeTabMenu();
    closeSidebarMenu();
  }, [activeModal, drawerOpen, closeViewerMenu, closeExplorerMenu, closeTabMenu, closeSidebarMenu]);
  useEffect(() => {
    if (railShown) setDrawerOpen(false);
  }, [railShown]);

  // The highlight popover is the single-thread comment surface for contexts
  // the rail can't serve: a click on a highlight or a resolved trace, or a
  // comment created while the rail is hidden, opens one thread inline instead
  // of routing through the drawer. Declared here so ensureCommentSurface can
  // hand the thread over when it picks the drawer instead.
  const [popoverCommentId, setPopoverCommentId] = useState<string | null>(null);

  // Guarantees a comment surface is open for callers that need one to exist
  // right now (the viewer context menu's Edit/Reply/Jump to Sidebar actions
  // set an activeCommentId or requestedEditor that only a mounted surface
  // consumes). Bare setSidebarVisible(true) is not enough: at a narrow width
  // the rail cannot render at all regardless of sidebarVisible, so the
  // request would strand until some later surface mount fired it
  // unprompted.
  //
  // Pass the comment being acted on whenever there is one. The rail being able
  // to render is not the same as the rail being willing to draw THAT thread:
  // Anchored density gives a resolved comment no card, so revealing the rail
  // for one strands the request exactly as a too-narrow window would. The
  // drawer is already the surface that answers for both cases.
  const ensureCommentSurface = useCallback(
    (commentId?: string) => {
      const railServes =
        railCapable &&
        geometry.railFits &&
        (commentId === undefined || railWouldShowThread(commentId));
      if (railServes) {
        setSidebarVisibleGuarded(true);
      } else {
        setDrawerOpen(true);
        // The drawer is the surface now. A popover left open under it (a
        // resolved trace clicked before this, which Anchored density answers
        // with a popover) sits behind the drawer's overlay showing a second
        // copy of the same thread, and reappears when the drawer closes.
        setPopoverCommentId(null);
      }
      // Send the request whenever a List surface will be there to take it.
      // Not via requestListFocus: that reads `railShown`, which is still the
      // pre-reveal value inside this call, so it would drop the request in
      // the one case that most needs it, a rail this very call is opening.
      //
      // 'reveal', not 'highlight': everything reaching here asked for the
      // card by name (the viewer's context menu, a created comment), and a
      // surface was just opened to hold it, so landing focus on it is the
      // whole point. A click on the highlight itself goes through
      // requestListFocus and stays out of the reviewer's way.
      if (commentId !== undefined && railServes && railDensity !== 'anchored') {
        requestCommentFocus(commentId, 'reveal');
      }
    },
    [
      railCapable,
      geometry.railFits,
      railDensity,
      railWouldShowThread,
      setSidebarVisibleGuarded,
      requestCommentFocus,
    ],
  );

  // Shared decision behind both comment-surface toggles: the Cmd+\ shortcut
  // and the command palette's "Toggle comments rail" command. Toggle the
  // rail where it can show; otherwise fall back to the comments drawer,
  // since that is the only comment surface left at a width the rail can't
  // fit. Defined once so the two triggers cannot diverge (a bug found in
  // review: the palette command used to call toggleSidebarPane() directly
  // and skip the drawer fallback entirely).
  // With anchored density and no cards the rail is "shown" but draws nothing,
  // so toggling the pane would change nothing on screen. The toggle instead
  // brings up the rail's empty note (turning the pane on if it was off), and
  // a second press puts it away.
  const toggleCommentsSurface = useCallback(() => {
    if (!railCapable || !geometry.railFits) {
      setDrawerOpen((p) => !p);
    } else if (anchoredRailEmpty) {
      if (sidebarVisible && (emptyRailRequested || gutterHeld || composerInMargin)) {
        setEmptyRailRequested(false);
        setGutterHeld(false);
        // The gutter is holding the open comment box: the box floats, so the
        // gutter can collapse the way it does for a floating box or the empty
        // note. The pane setting is left alone, so comments still show on the
        // next file that has them.
        if (composerInMargin) {
          setComposerPlacement((p) => (p?.kind === 'margin' ? { ...p, kind: 'float' } : p));
        }
      } else {
        if (!sidebarVisible) toggleSidebarPane();
        setEmptyRailRequested(true);
      }
    } else {
      toggleSidebarPane();
    }
  }, [
    railCapable,
    geometry.railFits,
    toggleSidebarPane,
    anchoredRailEmpty,
    sidebarVisible,
    emptyRailRequested,
    gutterHeld,
    composerInMargin,
  ]);
  // Whether the comments toggle reads as on: a rail that draws something, or
  // the drawer.
  const commentsSurfaceVisible = (railShown && railHasContent) || drawerOpen;
  // Picking a layout from the comments menu also brings the rail up.
  const pickRailDensity = useCallback(
    (density: RailDensity) => {
      setRailDensity(density);
      if (!sidebarVisible) toggleSidebarPane();
      if (density === 'anchored' && marginComments.length === 0) setEmptyRailRequested(true);
    },
    [setRailDensity, sidebarVisible, toggleSidebarPane, marginComments.length],
  );

  // Creation while the rail is hidden (rendered view, form only exists
  // there): open the popover on the new comment instead of leaving it with
  // no focus surface. Skip while the drawer is open: the drawer's own
  // focus-forwarding handles that case, so the popover doesn't open
  // underneath the drawer overlay.
  useEffect(() => {
    if (!requestedCommentFocus) return;
    if (!drawerOpen && !railShown && railCapable) {
      setPopoverCommentId(requestedCommentFocus.commentId);
      setRequestedCommentFocus(null);
    }
  }, [requestedCommentFocus, drawerOpen, railShown, railCapable]);

  // Invariant: every focus request must reach a visible surface. The rail
  // (either density), the open drawer, and the creation popover consume
  // their own cases above and below; the remaining state is rail hidden,
  // drawer closed, and no popover possible (raw view or diff mode), reached
  // via jump-to-ask flows. Open the drawer and leave the request set: the
  // drawer forwards it to the list surface once open, which consumes it.
  useEffect(() => {
    if (!requestedCommentFocus) return;
    if (!drawerOpen && !railShown && !railCapable) {
      setDrawerOpen(true);
    }
  }, [requestedCommentFocus, drawerOpen, railShown, railCapable]);

  // Close the popover when the file changes out from under it, or when the
  // view stops being one the popover belongs to (raw view, diff overlay).
  // railCapable is exactly that test, and keying on it covers both edges: the
  // popover unmounts on the way into raw view but its id used to survive, so
  // a resolved trace's popover (which railCanShowThread never clears, by
  // design) reappeared unprompted on the way back. Entering diff mode is the
  // same story with a worse ending: the popover renders over
  // RenderedDiffView, which paints no marks, so it parks itself unanchored.
  // The rail-took-over case is handled below, next to railCanShowThread.
  useEffect(() => {
    setPopoverCommentId(null);
  }, [activeFilePath, railCapable]);
  // A deleted comment (or one an agent rewrite removed) must not leave a
  // stale id behind: if the same id ever reappeared (undo, rewrite), the
  // popover would pop back open unprompted.
  useEffect(() => {
    setPopoverCommentId((prev) =>
      prev !== null && !comments.some((c) => c.id === prev) ? null : prev,
    );
  }, [comments]);

  // In Anchored density a newly created comment's card is already at its
  // anchor; activating it would pin it and shove the cluster, so creation
  // requests are consumed without activation. Jump-to-ask and palette
  // jumps still activate so the document scrolls to the anchor.
  useEffect(() => {
    if (!requestedCommentFocus) return;
    if (railShown && railDensity === 'anchored') {
      if (
        focusRequestActivates(requestedCommentFocus.origin) &&
        requestedCommentFocus.commentId !== activeCommentId
      ) {
        handleSidebarActivate(requestedCommentFocus.commentId);
      }
      setRequestedCommentFocus(null);
    }
  }, [requestedCommentFocus, railShown, railDensity, activeCommentId, handleSidebarActivate]);

  // Whether the rail is drawing this comment's thread right now: the same
  // question railWouldShowThread answers, plus the rail actually being up.
  const railCanShowThread = useCallback(
    (commentId: string) => railShown && railWouldShowThread(commentId),
    [railShown, railWouldShowThread],
  );

  // Close the popover once the rail can draw this thread itself. Keyed on
  // railCanShowThread rather than on railShown alone: a resolved trace keeps
  // its popover with the rail open, since Anchored density gives it no card,
  // and what should take the popover away is the rail gaining that card:
  // reopening the comment, or switching to List density. Watching railShown
  // instead left the id behind whenever the gate closed for one of those other
  // reasons, so the popover reappeared unprompted the next time it reopened.
  useEffect(() => {
    setPopoverCommentId((prev) => (prev !== null && railCanShowThread(prev) ? null : prev));
  }, [railCanShowThread]);

  // Every route to a single comment ends here: a click on its highlight, on the
  // faint trace a resolved anchor leaves, or on its density-strip tick. Where
  // the thread appears is not the caller's business, it is a question about
  // what the rail can currently draw.
  const revealCommentThread = useCallback(
    (commentId: string) => {
      // Always assign, never only set: with the rail shown, a resolved trace
      // opens a popover that the next click on an OPEN highlight would
      // otherwise strand on screen, pointing at a different comment than the
      // one now active. Clearing it is the same statement as opening it.
      setPopoverCommentId(railCanShowThread(commentId) ? null : commentId);
      requestListFocus(commentId);
    },
    [railCanShowThread, requestListFocus],
  );

  // Wraps the base highlight-click handler (which only sets activeCommentId)
  // with the surface decision above: when the rail can't show the thread, a
  // click on a highlight opens the single-thread popover instead of doing
  // nothing visible. That covers the rail being hidden and, since resolved
  // anchors paint a trace, clicking one in Anchored density.
  const handleHighlightClickWithPopover = useCallback(
    (commentId: string) => {
      handleHighlightClick(commentId);
      revealCommentThread(commentId);
    },
    [handleHighlightClick, revealCommentThread],
  );

  // A scroll to a comment's highlight is a jump for Back when it moves the
  // page (the viewer reports it, onCommentJump): a card clicked in the rail,
  // the list or the drawer, a density-strip tick, a jump to an agent's
  // question. N / P and their menu and palette entries make it a step of a
  // run, so one Back returns to where the reader started stepping. One in a file
  // just gone to belongs to that jump, which is recorded already.
  const commentJumpKindRef = useRef<'step' | 'arrival' | null>(null);
  const recordCommentJump = useCallback((kind: 'step' | 'arrival' | null) => {
    if (kind !== 'arrival') recordNavJumpRef.current(kind ? 'comment-step' : undefined);
  }, []);
  const handleCommentJump = useCallback(
    () => recordCommentJump(commentJumpKindRef.current),
    [recordCommentJump],
  );
  // The editor moves the page a moment after it is asked to: which kind of jump
  // it is, is settled when it is asked.
  const handleEditorCommentJump = useCallback(() => {
    const kind = commentJumpKindRef.current;
    return () => recordCommentJump(kind);
  }, [recordCommentJump]);
  const handleJumpToNext = useCallback(() => {
    commentJumpKindRef.current = 'step';
    try {
      jumpToNextComment();
    } finally {
      commentJumpKindRef.current = null;
    }
  }, [jumpToNextComment]);
  const handleJumpToPrev = useCallback(() => {
    commentJumpKindRef.current = 'step';
    try {
      jumpToPrevComment();
    } finally {
      commentJumpKindRef.current = null;
    }
  }, [jumpToPrevComment]);
  const handleCardActivate = handleSidebarActivate;

  // A density-strip tick is a highlight click at a distance, and resolved
  // comments now reach the strip. Activating without deciding where the thread
  // goes reintroduces the dead click on exactly the surface this change added.
  const handleDensityJump = useCallback(
    (commentId: string) => {
      handleCardActivate(commentId);
      revealCommentThread(commentId);
    },
    [handleCardActivate, revealCommentThread],
  );
  // CodeMirror renders only its viewport, so a comment anchored off-screen
  // has no painted mark for the DOM measurer to find; the editor itself
  // knows every anchor's position from its line blocks, rendered or not.
  // The raw view keeps the tab's edit flag but unmounts the editor, so the
  // editor measures only while it is the view on screen.
  const liveEditorShown = editMode && viewMode !== 'raw';
  const measureEditorAnchors = useMemo(
    () =>
      liveEditorShown
        ? () => {
            const page = pageRef.current;
            return page && liveEditorRef.current
              ? liveEditorRef.current.anchorTops(page)
              : new Map<string, number>();
          }
        : undefined,
    [liveEditorShown],
  );
  // Comments and drafts share one stack, so a card never lands on another.
  const railDraftIdSig = railDraftViews.map((v) => v.draft.id).join('|');
  const railDraftIds = useMemo(
    () => (railDraftIdSig === '' ? [] : railDraftIdSig.split('|')),
    [railDraftIdSig],
  );
  const marginCards = useMemo(
    () => [...marginComments, ...railDraftIds.map((id) => ({ id }))],
    [marginComments, railDraftIds],
  );
  // The open box's slot, laid out like a card while it sits in the margin.
  const composerSlotRequest: ComposerSlotRequest | null =
    composerPlacement?.kind === 'margin' && composerSlotHeight !== null
      ? {
          sessionKey: composerPlacement.slot,
          height: composerSlotHeight,
          fallbackAnchorTop:
            composerFallback?.slot === composerPlacement.slot ? composerFallback.top : null,
        }
      : null;
  const marginLayout = useMarginLayout(
    containerRef as RefObject<HTMLElement | null>,
    pageRef as RefObject<HTMLElement | null>,
    marginCards,
    activeCommentId,
    railShown,
    highlightPaintTick,
    composerSlotRequest,
    measureEditorAnchors,
  );
  // The slot's place for the box, read on every frame the box places itself.
  const composerTopRef = useRef(marginLayout.composerTop);
  composerTopRef.current = marginLayout.composerTop;
  // Cards jump rather than slide for the frame the slot is inserted, removed,
  // resized or moved: the box moves at once, and a card sliding past it would
  // run underneath. Set in the render that changes the slot, so the cards
  // take their new tops and lose their transition in the same commit.
  const composerSlotSig =
    marginLayout.composerTop === null
      ? null
      : `${marginLayout.composerTop}:${composerSlotHeight ?? ''}`;
  const [seenComposerSlotSig, setSeenComposerSlotSig] = useState(composerSlotSig);
  const [suppressCardTransitions, setSuppressCardTransitions] = useState(false);
  if (composerSlotSig !== seenComposerSlotSig) {
    setSeenComposerSlotSig(composerSlotSig);
    setSuppressCardTransitions(true);
  }
  useEffect(() => {
    if (!suppressCardTransitions) return;
    // Two frames: the first can run before the style recalculation that
    // takes the new tops, and a transition put back then would still animate.
    let second = 0;
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() => setSuppressCardTransitions(false));
    });
    return () => {
      cancelAnimationFrame(first);
      cancelAnimationFrame(second);
    };
  }, [suppressCardTransitions, composerSlotSig]);

  const densityEnabled = railCapable;
  const commentTicks = useCommentTicks(
    containerRef,
    comments,
    densityEnabled,
    highlightPaintTick,
    measureEditorAnchors,
    pageRef as RefObject<HTMLElement | null>,
  );
  // In diff mode the strip shows the changes instead of the comments.
  // The editor draws only the lines near its viewport, so it reports where
  // every change is itself.
  const measureEditorDiff = useMemo(
    () =>
      liveEditorShown
        ? (scrollEl: HTMLElement) => liveEditorRef.current?.diffMarkPieces(scrollEl) ?? []
        : undefined,
    [liveEditorShown],
  );
  const diffMarks = useDiffMarks(
    containerRef,
    diffDrawn && currentSnapshot != null ? viewMode : null,
    diffLines,
    measureEditorDiff,
  );
  const handleDiffMarkJump = useCallback(
    (index: number) => {
      if (rawEditing) return;
      if (viewMode === 'raw') rawViewRef.current?.diffGoTo(index);
      else if (editMode) liveEditorRef.current?.diffGoTo(index);
      else renderedDiffRef.current?.goTo(index);
    },
    [viewMode, editMode, rawEditing],
  );

  // Toast when an agent rewrite (or any edit) orphans comments. Debounce so
  // rapid successive edits collapse into one notification. Use refs — not
  // effect-cleanup — to hold the pending timer, so unrelated re-renders that
  // transition newOrphanIds to an empty Set don't cancel the in-flight toast.
  const orphanToastTimerRef = useRef<number | null>(null);
  const orphanToastCountRef = useRef(0);
  useEffect(() => {
    if (newOrphanIds.size === 0) return;
    orphanToastCountRef.current += newOrphanIds.size;
    if (orphanToastTimerRef.current !== null) return;
    orphanToastTimerRef.current = window.setTimeout(() => {
      const count = orphanToastCountRef.current;
      orphanToastTimerRef.current = null;
      orphanToastCountRef.current = 0;
      showToast(
        count === 1
          ? '1 comment lost its anchor. Look for the flagged card in the comments rail.'
          : `${count} comments lost their anchor. Look for the flagged cards in the comments rail.`,
        'info',
      );
    }, 500);
  }, [newOrphanIds, showToast]);
  useEffect(
    () => () => {
      if (orphanToastTimerRef.current !== null) {
        window.clearTimeout(orphanToastTimerRef.current);
      }
    },
    [],
  );

  // The draft store is built further down; a hand off reads its counts here.
  const draftCountForRef = useRef<(paths: string[]) => number>(() => 0);
  const draftCountFor = useCallback((paths: string[]) => draftCountForRef.current(paths), []);
  const {
    handOff: handleHandoff,
    prepareSend: prepareBannerSend,
    ensureSaved,
  } = useHandoff({
    flushPendingEdits: flushEditorSave,
    activeFilePath,
    rawMarkdownRef,
    tabs,
    getSaveState: getSettledState,
    whenSaved: whenSettled,
    copyAgentPrompt: handleCopyAgentPrompt,
    captureReferences,
    seedReference,
    showToast,
    draftCountFor,
    giveHandedOff,
    diskTextOf,
    isDeleted: isGoneOnDisk,
  });

  // The user-driven way into Focus: copies a prompt asking an agent to read
  // the active file and call mdr_critique with a deck of decisions.
  const handleTriage = useCallback(() => {
    if (!activeFilePath) return;
    navigator.clipboard.writeText(buildTriagePrompt({ filePath: activeFilePath })).then(
      () => showToast('Prompt copied. Paste it to your agent.', 'success'),
      () => showToast("Couldn't copy to clipboard. Needs https:// or localhost.", 'error'),
    );
  }, [activeFilePath, showToast]);

  // --- Agent-ask state ---
  const activeSession = useMemo(
    () => findActiveSessionForFile(reviewSessions, activeFilePath),
    [reviewSessions, activeFilePath],
  );
  const agentAsks = useMemo(
    () => selectAgentAsks(comments, activeSession?.id ?? null),
    [comments, activeSession?.id],
  );

  // Agent questions still awaiting a reply, per open session (mdr_ask works on
  // both origins). Drives the banner's awaiting-reply state, the toast, and
  // the tab-title badge.
  const pendingAsksBySession = useMemo(() => {
    const pending = new Map<
      string,
      Array<{ commentId: string; filePath: string; author: string }>
    >();
    if (reviewSessions.length === 0) return pending;

    const commentsByFile = new Map<string, typeof comments>();
    for (const tab of tabs) {
      // Still loading: as good as closed.
      if (commentsByFile.has(tab.filePath) || !tab.lastSaved) continue;
      if (tab.filePath === activeFilePath) {
        commentsByFile.set(activeFilePath, comments);
        continue;
      }
      try {
        commentsByFile.set(tab.filePath, parseComments(tab.rawMarkdown).comments);
      } catch {
        /* skip */
      }
    }

    for (const session of reviewSessions) {
      const sessionAsks: Array<{ commentId: string; filePath: string; author: string }> = [];
      for (const filePath of session.filePaths) {
        const fileParsedComments = commentsByFile.get(filePath);
        if (!fileParsedComments) continue;
        for (const ask of selectAgentAsks(fileParsedComments, session.id)) {
          sessionAsks.push({ commentId: ask.id, filePath, author: ask.author ?? 'Agent' });
        }
      }
      // In a file with no open tab there is only the server's word for it.
      for (const { commentId, filePath } of session.openQuestions ?? []) {
        if (commentsByFile.has(filePath)) continue;
        sessionAsks.push({ commentId, filePath, author: session.author ?? 'Agent' });
      }
      if (sessionAsks.length > 0) pending.set(session.id, sessionAsks);
    }
    return pending;
  }, [reviewSessions, comments, tabs, activeFilePath]);

  // Each open tab's comments, parsed once, for the per-session deck counts
  // below. Empty while no review is open, since nothing reads it then.
  const anyReviewSession = reviewSessions.length > 0;
  const commentsByFile = useMemo(() => {
    const map = new Map<string, MdComment[]>();
    if (!anyReviewSession) return map;
    if (activeFilePath) map.set(activeFilePath, comments);
    for (const tab of tabs) {
      if (map.has(tab.filePath)) continue;
      try {
        map.set(tab.filePath, parseComments(tab.rawMarkdown).comments);
      } catch {
        /* skip */
      }
    }
    return map;
  }, [anyReviewSession, comments, tabs, activeFilePath]);
  // With the ones an agent took out before the page heard that a review had sent them.
  const { records: removedRecords } = removedComments;
  const sendableByFile = useMemo(() => {
    const map = new Map(commentsByFile);
    for (const [path, comments] of commentsByFile) {
      const removed = removedRecords.get(path);
      if (!removed) continue;
      const there = new Set(comments.map((c) => c.id));
      map.set(path, [
        ...comments,
        ...removed.map((r) => r.comment).filter((c) => !there.has(c.id)),
      ]);
    }
    return map;
  }, [commentsByFile, removedRecords]);
  const rememberEnded = useSentToHandedOff(reviewSessions, sendableByFile, handedOff);
  // Strip `?review=<id>` from the address bar once a review resolves, so
  // a page reload doesn't re-open the tabs of a completed review and so
  // bookmarks don't carry a stale session ID.
  const handleReviewResolved = useCallback(
    (ended?: ReviewSession) => {
      if (ended) rememberEnded(ended);
      stripReviewParamFromUrl();
      return refreshReviewSessions();
    },
    [rememberEnded, refreshReviewSessions],
  );

  // Decision markers still asking, across the open tabs. The pending decks
  // (read above the comments) are re-read from the server the moment this
  // changes (a deck posted, sent from another window, or let go by its agent),
  // not only on the 5s poll.
  const currentLiveDecisionKey = useMemo(() => {
    const ids: string[] = [];
    for (const list of commentsByFile.values())
      for (const c of list) if (isDecision(c) && c.expectsReply === true) ids.push(c.id);
    return ids.sort().join(',');
  }, [commentsByFile]);
  useEffect(() => setLiveDecisionKey(currentLiveDecisionKey), [currentLiveDecisionKey]);

  // Total and answered counts per pending deck, for the banner row, the send
  // confirm and the tab title. A removed card counts toward the total, as it
  // is sent as skipped.
  const decisionCountsBySession = useMemo(() => {
    const map = new Map<string, { total: number; answered: number; filePath: string }>();
    for (const [sessionId, deck] of pendingDecks) {
      const { decisions } = deckMembership(deck.ids, commentsByFile.get(deck.filePath) ?? []);
      const answered = decisions.filter(hasCompleteAnswer).length;
      map.set(sessionId, { total: deck.ids.length, answered, filePath: deck.filePath });
    }
    return map;
  }, [pendingDecks, commentsByFile]);

  const focusSession = useMemo(
    () => reviewSessions.find((s) => s.id === focusSessionId) ?? null,
    [reviewSessions, focusSessionId],
  );
  const {
    deck: focusDeck,
    loaded: focusDeckLoaded,
    send: sendFocusDeck,
    refresh: refreshFocusDeck,
  } = useFocusDeck({
    sessionId: focusSessionId,
    comments,
    agentName: focusSession?.author ?? 'Agent',
  });
  // Every question id of this server's pending decks. A marker listed here
  // belongs to a live deck even when its flag was cleared, so it is never
  // resumed or copied.
  const liveDeckIds = useMemo(() => {
    const ids = new Set<string>();
    for (const deck of pendingDecks.values()) for (const id of deck.ids) ids.add(id);
    return ids;
  }, [pendingDecks]);
  const liveDeckIdsRef = useRef(liveDeckIds);
  liveDeckIdsRef.current = liveDeckIds;

  // The resumed deck on screen: its snapshot's members that are still
  // resumable (one an agent resolved or deleted drops out), in snapshot order.
  const shownResumedDeck = useMemo<ResumedDeck | null>(() => {
    if (!focusDeckOpen || !resumedDeck || resumedDeck.filePath !== activeFilePath) return null;
    const byId = new Map(comments.map((c) => [c.id, c]));
    const decisions: MdComment[] = [];
    for (const id of resumedDeck.ids) {
      const marker = byId.get(id);
      if (marker && isResumable(marker, liveDeckIds)) decisions.push(marker);
    }
    return {
      kind: 'resumed',
      filePath: resumedDeck.filePath,
      ids: decisions.map((c) => c.id),
      decisions,
      removedIds: [],
      answeredCount: decisions.filter((c) => decisionVerdict(c) !== null).length,
      askId: `resumed:${resumedDeck.filePath}:${resumedDeck.nonce}`,
    };
  }, [focusDeckOpen, resumedDeck, activeFilePath, comments, liveDeckIds]);

  // The deck on screen: a resumed deck, else the one asked for, once the
  // server has named it and its file is the one showing.
  const shownDeck: AnyDeck | null =
    shownResumedDeck ??
    (focusDeckOpen && !resumedDeck && focusDeck && focusDeck.filePath === activeFilePath
      ? focusDeck
      : null);
  // The shown deck when it is a live one: only that has a session to name.
  const shownLiveDeck = shownDeck?.kind === 'resumed' ? null : shownDeck;
  // The reader's comments that go to the agent with this deck's Send: the
  // client's count of carriedComments in server/routes/focus.ts, for the summary.
  const carriedCount = useMemo(() => {
    if (!shownLiveDeck || shownLiveDeck.filePath !== activeFilePath) return 0;
    const file = shownLiveDeck.filePath;
    const since = handoffHold.deckSinceByFile.get(file);
    if (since === undefined) return 0;
    const sent = handoffHold.reviews.filter((r) => r.filePaths.includes(file)).map((r) => r.sent);
    const standing = commentStanding.get(file) ?? new Map<string, readonly string[]>();
    return comments.filter((c) => {
      if (c.agentInitiated === true || c.decision !== undefined || c.decided !== undefined) {
        return false;
      }
      if (getEffectiveStatus(c) !== 'open') return false;
      const at = Date.parse(c.timestamp);
      if (!Number.isFinite(at) || at < since) return false;
      return !isCommentSent(c.id, sent, standing);
    }).length;
  }, [shownLiveDeck, activeFilePath, handoffHold, comments, commentStanding]);
  const shownAskIdRef = useRef<string | null>(null);
  shownAskIdRef.current = shownDeck?.askId ?? null;

  // The deck waiting on the active file, from any open session on it (the
  // active session's first): what the Critique button, Cmd+. and the palette
  // open. A newer ordinary review on the file must not hide an older deck.
  const activeFileDeck = useMemo(
    () => pendingDeckForFile(pendingDecks, activeFilePath, activeSession?.id),
    [pendingDecks, activeFilePath, activeSession?.id],
  );
  const activeDeckAvailable = activeFileDeck !== null;
  const focusDeckAvailable = focusDeckOpen || activeDeckAvailable;

  // Leave the deck view when the deck is gone (sent from another window, its
  // agent let it go, the session ended) or the reader switched to another file.
  // A resumed deck has no server ask to lose: it closes when the reader
  // switches files or its last member is resolved or deleted.
  useEffect(() => {
    if (!focusDeckOpen) return;
    if (resumedDeck) {
      if (resumedDeck.filePath !== activeFilePath || shownResumedDeck?.ids.length === 0)
        exitFocusDeck();
      return;
    }
    if (focusDeckLoaded && !focusDeck) exitFocusDeck();
    else if (focusDeck && focusDeck.filePath !== activeFilePath) exitFocusDeck();
  }, [
    focusDeckOpen,
    resumedDeck,
    shownResumedDeck,
    focusDeckLoaded,
    focusDeck,
    activeFilePath,
    exitFocusDeck,
  ]);

  // What to go to once its file is the active tab and loaded: a thread to focus
  // (a desktop notification click opens the file and names it (#244), and so
  // does Go to question on a file with no open tab (#524)), its first open one
  // (#504), or that file's deck. Dropped after PENDING_JUMP_MS (a file that never
  // loads, a comment since gone), so it can never fire later out of nowhere.
  const pendingJumpRef = useRef<
    ({ file: string; until: number; arrived?: boolean } & PendingJump) | null
  >(null);
  const [pendingJumpToken, setPendingJumpToken] = useState(0);
  const jumpOnceLoaded = useCallback((file: string, to: PendingJump) => {
    pendingJumpRef.current = { file, until: Date.now() + PENDING_JUMP_MS, ...to };
    setPendingJumpToken((n) => n + 1);
  }, []);
  const activeTabLoaded = Boolean(activeTab?.lastSaved);

  /** Goes to a file that has not loaded, opening it if no tab has it. False for one that has. */
  const openUnloaded = useCallback(
    (filePath: string): boolean => {
      const tab = tabs.find((t) => t.filePath === filePath);
      if (tab?.lastSaved) return false;
      if (tab) switchTab(filePath);
      else openTab(filePath);
      return true;
    },
    [tabs, switchTab, openTab],
  );

  // Open the deck of this session, switching first to the file that holds it
  // (the server's ask names it; a session can review more than one file).
  const requestEnterFocusDeck = useCallback(
    (sessionId: string, onSummary = false) => {
      // Opening another deck replaces the one showing: save its note first.
      focusNoteCommitRef.current?.();
      setResumedDeck(null);
      setFocusSessionId(sessionId);
      setFocusInitialSummary(onSummary);
      const filePath = pendingDecks.get(sessionId)?.filePath;
      // Not loaded, or with no tab at all: the deck opens once it is.
      if (filePath && openUnloaded(filePath)) {
        jumpOnceLoaded(filePath, { deck: true });
        return;
      }
      if (!filePath || filePath === activeFilePath) {
        enterFocusDeck();
        return;
      }
      switchTab(filePath);
      // Let the tab's comments render before the deck (drawn from them) opens,
      // unless the reader moved to another file in the meantime: the deck
      // would only be closed again for not being on screen.
      setTimeout(() => {
        if (activeFilePathRef.current === filePath) enterFocusDeck();
      }, 150);
    },
    [
      pendingDecks,
      activeFilePath,
      openUnloaded,
      switchTab,
      enterFocusDeck,
      jumpOnceLoaded,
      activeFilePathRef,
    ],
  );

  // Reopen the active file's ended decisions as a deck, on `startId` (null:
  // the summary). Its members are the file's resumable markers now; it takes
  // the place of any deck showing, and the drawer closes so the deck has keys.
  const openResumedDeck = useCallback(
    (filePath: string, startId: string | null) => {
      if (filePath !== activeFilePath) return;
      const ids = resumableIds(comments, liveDeckIds);
      if (ids.length === 0) return;
      // A note still in the shown card's field is saved before the deck goes.
      focusNoteCommitRef.current?.();
      resumedNonceRef.current += 1;
      setResumedDeck({ filePath, ids, startId, nonce: resumedNonceRef.current });
      setFocusSessionId(null);
      setFocusInitialSummary(startId === null);
      setDrawerOpen(false);
      enterFocusDeck();
    },
    [activeFilePath, comments, liveDeckIds, enterFocusDeck],
  );

  // Where the palette's resume opens: the first unanswered resumable card,
  // null (the summary) when every one is answered, undefined when the active
  // file has none.
  const resumeStartId = useMemo(() => {
    const ids = resumableIds(comments, liveDeckIds);
    if (ids.length === 0) return undefined;
    const byId = new Map(comments.map((c) => [c.id, c]));
    return (
      ids.find((id) => {
        const c = byId.get(id);
        return !!c && decisionVerdict(c) === null;
      }) ?? null
    );
  }, [comments, liveDeckIds]);

  // A marker's card (rail, drawer, popover) opens the deck its marker belongs
  // to: an ended decision opens the resumed deck on it, a live one its own deck.
  const openFocusForMarker = useCallback(
    (commentId: string) => {
      const marker = comments.find((c) => c.id === commentId);
      if (!marker) return;
      if (activeFilePath && isResumable(marker, liveDeckIds)) {
        openResumedDeck(activeFilePath, commentId);
        return;
      }
      if (marker.sessionId) requestEnterFocusDeck(marker.sessionId);
    },
    [comments, activeFilePath, liveDeckIds, openResumedDeck, requestEnterFocusDeck],
  );

  // The toolbar's Critique button picks up what the file already has before
  // asking for more: a critique waiting for the reader opens, then cards left
  // for later resume. Only a file with neither copies the prompt (the
  // palette's "Critique this document" always copies).
  const resumableCount = useMemo(
    () => resumableIds(comments, liveDeckIds).length,
    [comments, liveDeckIds],
  );
  const critiqueButton = useMemo(() => {
    if (activeFileDeck) {
      const n = activeFileDeck.ids.length;
      return {
        title: `Open the critique waiting for you (${n} decision${n === 1 ? '' : 's'})`,
        count: n,
        run: () => requestEnterFocusDeck(activeFileDeck.sessionId),
      };
    }
    if (activeFilePath && resumeStartId !== undefined) {
      return {
        title: `Resume ${resumableCount} decision${resumableCount === 1 ? '' : 's'} left for later`,
        count: resumableCount,
        run: () => openResumedDeck(activeFilePath, resumeStartId),
      };
    }
    return { title: undefined, count: undefined, run: handleTriage };
  }, [
    activeFileDeck,
    requestEnterFocusDeck,
    activeFilePath,
    resumeStartId,
    resumableCount,
    openResumedDeck,
    handleTriage,
  ]);

  // Cmd+. means "the best focus this file has": a deck when an agent has
  // asked for decisions, document-only focus otherwise.
  const toggleFocusMode = useCallback(() => {
    // A note still in its field (an own answer being typed, say) is saved
    // before the card goes, as leaving the field would.
    if (focusDeckOpen) {
      focusNoteCommitRef.current?.();
      exitFocusDeck();
    } else if (focusMode) exitFocusMode();
    else if (activeFileDeck) requestEnterFocusDeck(activeFileDeck.sessionId);
    else enterFocusMode();
  }, [
    focusDeckOpen,
    exitFocusDeck,
    focusMode,
    exitFocusMode,
    activeFileDeck,
    requestEnterFocusDeck,
    enterFocusMode,
  ]);

  const handlePickVerdict = useCallback(
    (commentId: string, option: number, label: string, note: string) => {
      updateAndSave(setVerdict(rawMarkdownRef.current, commentId, { option, label }, note, author));
    },
    [updateAndSave, rawMarkdownRef, author],
  );
  const handleDiscussVerdict = useCallback(
    (commentId: string, note: string) => {
      updateAndSave(setVerdict(rawMarkdownRef.current, commentId, { discuss: true }, note, author));
    },
    [updateAndSave, rawMarkdownRef, author],
  );
  const handleOwnVerdict = useCallback(
    (commentId: string, note: string) => {
      updateAndSave(setVerdict(rawMarkdownRef.current, commentId, { own: true }, note, author));
    },
    [updateAndSave, rawMarkdownRef, author],
  );
  const handleClearVerdict = useCallback(
    (commentId: string) => {
      updateAndSave(clearVerdict(rawMarkdownRef.current, commentId));
    },
    [updateAndSave, rawMarkdownRef],
  );
  // A send can finish after the reader moved to another deck (from a banner
  // row, say). Only the deck the send was for closes, read through a ref so a
  // callback captured before the move does not close the deck shown now.
  const handleDeckSent = useCallback(
    (decided: number, skipped: number, askId: string) => {
      deckSentAtRef.current = Date.now();
      if (askId === shownAskIdRef.current) exitFocusDeck();
      refreshReviewSessions();
      refreshPendingDecks();
      showToast(
        `Sent ${decided} decision${decided === 1 ? '' : 's'}${skipped > 0 ? `, ${skipped} left for later` : ''}`,
        'success',
      );
    },
    [exitFocusDeck, refreshReviewSessions, refreshPendingDecks, showToast],
  );

  // When this window last sent a deck. The send rewrites the file (sent
  // markers are compacted), and the watcher reports that write like anyone
  // else's: its "N resolved, N addressed externally" toast would land on top
  // of the send's own "Sent N decisions".
  const deckSentAtRef = useRef(0);
  // The deck a send is running for; the deck is frozen while it is shown.
  const [sendingAskId, setSendingAskId] = useState<string | null>(null);

  /**
   * The answer map for a deck, built once from what the reader sees: the
   * shown note committed, then every question of the deck read from this
   * window's copy of its file (`null` for an unanswered or removed card).
   */
  const buildDeckExpected = useCallback(
    (deck: PendingDeck) => {
      focusNoteCommitRef.current?.();
      const raw =
        deck.filePath === activeFilePath
          ? rawMarkdownRef.current
          : (getTabSnapshot(deck.filePath)?.rawMarkdown ?? '');
      let markers: MdComment[] = [];
      try {
        markers = parseComments(raw).comments;
      } catch {
        /* nothing readable: every card goes out unanswered */
      }
      return deckExpected(deck.ids, markers);
    },
    [activeFilePath, rawMarkdownRef, getTabSnapshot],
  );

  // A refused send may mean the deck is gone (sent from another window, let
  // go by its agent): ask the server now rather than on the next poll, so a
  // dead deck leaves the banner and the deck view at once.
  const refreshDecksAfterFailedSend = useCallback(() => {
    refreshPendingDecks();
    refreshFocusDeck();
  }, [refreshPendingDecks, refreshFocusDeck]);

  // FocusDeck's Send: the shown deck, under its own askId.
  const handleSendShownDeck = useCallback(async (): Promise<SendResult> => {
    if (!focusDeck) return { ok: false, error: 'that deck is no longer pending' };
    const { askId, filePath } = focusDeck;
    const expected = buildDeckExpected(focusDeck);
    const again = againKeysById([...(commentStanding.get(filePath)?.values() ?? [])].flat());
    setSendingAskId(askId);
    try {
      // Marked as this window's own send before the request goes: the server
      // writes the file before it answers, and that write must not raise the
      // external-change toast next to "Sent N decisions". A failed send
      // clears the mark.
      const r = await sendFocusDeck(
        expected,
        [...again.values()],
        () => flushSaves(filePath),
        () => {
          deckSentAtRef.current = Date.now();
        },
      );
      if (!r.ok) {
        deckSentAtRef.current = 0;
        refreshDecksAfterFailedSend();
      }
      return r;
    } finally {
      setSendingAskId((prev) => (prev === askId ? null : prev));
    }
  }, [
    focusDeck,
    buildDeckExpected,
    commentStanding,
    sendFocusDeck,
    flushSaves,
    refreshDecksAfterFailedSend,
  ]);

  // The resumed deck's Copy. Bound at the click to the file, the deck's
  // members and the deck itself: the shown note is committed, every write of
  // the file waited out (one queued during the wait included), and the copy
  // dropped without a word if the reader moved to another file or deck
  // meanwhile. The markers are then read again from the saved text, so what
  // is copied is what the agent will find on disk. Nothing is written: a copy
  // is not a delivery.
  // The clipboard write starts in the click itself, with the save and the
  // prompt build as its ready promise: WebKit (the desktop app) refuses a
  // write that begins after an await, outside the click's own task.
  const handleCopyResumed = useCallback(async (): Promise<number | null> => {
    if (!shownDeck || shownDeck.kind !== 'resumed') return null;
    const { filePath, askId } = shownDeck;
    const memberIds = [...shownDeck.ids];
    focusNoteCommitRef.current?.();
    let prompt = '';
    let n = 0;
    const ready = (async (): Promise<boolean> => {
      do {
        if (!(await ensureSaved([filePath]))) return false;
      } while (getSettledState(filePath) === 'saving');
      if (activeFilePathRef.current !== filePath || shownAskIdRef.current !== askId) return false;

      let markers: MdComment[];
      try {
        markers = parseComments(rawMarkdownRef.current ?? '').comments;
      } catch {
        showToast("Couldn't copy: the file's comments could not be read.", 'error');
        return false;
      }
      const byId = new Map(markers.map((c) => [c.id, c]));
      const decisions = memberIds
        .map((id) => byId.get(id))
        .filter(
          (c): c is MdComment & { decision: DecisionSpec } =>
            !!c && isDecision(c) && isCopyable(c, liveDeckIdsRef.current),
        );
      if (decisions.length === 0) {
        showToast("Couldn't copy: none of these decisions is ready to copy any more.", 'error');
        return false;
      }
      const wordless = decisions.filter((c) => {
        const v = decisionVerdict(c);
        return !!v && verdictNeedsNote(v.verdict) && v.note.trim().length === 0;
      }).length;
      if (wordless > 0) {
        showToast(
          `Couldn't copy: ${wordless === 1 ? '1 answer needs' : `${wordless} answers need`} your words.`,
          'error',
        );
        return false;
      }
      prompt = buildResumedDecisionsPrompt({ filePath, decisions });
      n = decisions.length;
      return true;
    })();
    const result = await writeTextWhenReady(() => prompt, ready);
    // Not ready: dropped without a word, or its own toast already said why.
    if (result === 'not-ready') return null;
    if (result === 'failed') {
      showToast("Couldn't copy to clipboard. Needs https:// or localhost.", 'error');
      return null;
    }
    showToast(`Copied ${n} decision${n === 1 ? '' : 's'}. Paste them into your agent.`, 'success');
    return n;
  }, [shownDeck, ensureSaved, getSettledState, activeFilePathRef, rawMarkdownRef, showToast]);

  const [focusShownId, setFocusShownId] = useState<string | null>(null);
  // The shown deck is on its summary, where its own Send is.
  const [deckSummaryShown, setDeckSummaryShown] = useState(false);
  const focusCitesRef = useRef<ReturnType<typeof paintCites> | null>(null);
  const [focusCites, setFocusCites] = useState<Array<{ note?: string; found: boolean }>>([]);

  // Scrolling the document to a card's passage aims at a pixel offset, but
  // the document can still be moving when a card is shown: opening the deck
  // animates the page from full width to the pane's width, and the re-wrapped
  // text pushes the passage several hundred pixels down after the aim. So for
  // a short window the aim follows the document's size, and it stops as soon
  // as the reader scrolls the pane themselves.
  const stopFollowingRef = useRef<(() => void) | null>(null);
  const followDecisionScroll = useCallback((commentId: string) => {
    stopFollowingRef.current?.();
    const container = viewerRef.current?.getContainer();
    const scroller = container?.closest('.overflow-y-auto');
    if (!container || !scroller) return;
    const aim = () => viewerRef.current?.scrollToComment(commentId);
    const observer = new ResizeObserver(aim);
    const stop = () => {
      observer.disconnect();
      clearTimeout(timer);
      for (const type of ['wheel', 'touchmove', 'pointerdown', 'keydown']) {
        scroller.removeEventListener(type, stop);
      }
      if (stopFollowingRef.current === stop) stopFollowingRef.current = null;
    };
    const timer = setTimeout(stop, 1500);
    for (const type of ['wheel', 'touchmove', 'pointerdown', 'keydown']) {
      scroller.addEventListener(type, stop, { passive: true });
    }
    observer.observe(container);
    stopFollowingRef.current = stop;
  }, []);
  useEffect(() => () => stopFollowingRef.current?.(), []);

  // Toggling Full document resizes the page just like opening the deck does,
  // so the shown passage needs the same follow or it re-wraps off screen.
  useEffect(() => {
    if (!focusDeckOpen || !focusShownId) return;
    viewerRef.current?.scrollToComment(focusShownId);
    followDecisionScroll(focusShownId);
    // Only the toggle itself should trigger this; card changes already follow.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fullDocument]);

  const handleShowDecision = useCallback(
    (commentId: string | null) => {
      setFocusShownId(commentId);
      setActiveCommentId(commentId);
      if (!commentId) {
        stopFollowingRef.current?.();
        return;
      }
      viewerRef.current?.scrollToComment(commentId);
      followDecisionScroll(commentId);
    },
    [setActiveCommentId, followDecisionScroll],
  );

  // Spotlight and citations follow the shown card. The viewer rebuilds its
  // subtree on most highlight passes, which drops the dimming and detaches the
  // painted ranges, so this keys on the paint tick as well as the shown id.
  // A layout effect, not a passive one: the rebuild happens in the viewer's
  // layout effect, and re-dimming after the browser paints showed the whole
  // document at full strength for a frame on every verdict write.
  useLayoutEffect(() => {
    const root = viewerRef.current?.getContainer();
    if (!root) return;
    focusCitesRef.current?.clear();
    focusCitesRef.current = null;
    if (!focusDeckOpen || !focusShownId) {
      clearSpotlight(root);
      setFocusCites((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    const mark = findCommentMark(root, focusShownId);
    // Straight off the marker, which is hand-editable JSON: isDecision is
    // what says the cites array is an array of anchors and not, say, a
    // string that would throw on .map below.
    const marker = comments.find((c) => c.id === focusShownId);
    const cites = marker && isDecision(marker) ? (marker.decision.cites ?? []) : [];
    const painted =
      cites.length > 0
        ? paintCites(
            root,
            cites.map((c) => c.anchor),
          )
        : null;
    applySpotlight(
      root,
      spotlight ? mark : null,
      painted ? painted.ranges.filter((r): r is Range => r !== null) : [],
    );
    if (painted) {
      focusCitesRef.current = painted;
      setFocusCites(cites.map((c, i) => ({ note: c.note, found: painted.ranges[i] !== null })));
    } else {
      setFocusCites((prev) => (prev.length === 0 ? prev : []));
    }
    return () => {
      clearSpotlight(root);
      focusCitesRef.current?.clear();
    };
  }, [focusDeckOpen, focusShownId, spotlight, highlightPaintTick, comments]);

  const focusSectionLabelFor = useCallback((commentId: string) => {
    const root = viewerRef.current?.getContainer();
    if (!root) return '';
    return sectionLabel(root, findCommentMark(root, commentId));
  }, []);

  // Decision ids the toast below has already announced (or that never
  // needed announcing because the deck opened straight into its cards), for
  // the browser tab's lifetime.
  const announcedDecisionIdsRef = useRef<Set<string>>(new Set());

  // Decks this tab has already opened or offered, by askId, for the tab's
  // lifetime. A deck is handled once: leaving it never brings it back.
  const handledDeckAsksRef = useRef<Set<string>>(new Set());
  const [initialReviewClaim] = useState(() => {
    const sessionId = new URLSearchParams(window.location.search).get('review');
    return sessionId ? { sessionId, until: Date.now() + REVIEW_CLAIM_MS } : null;
  });
  const reviewClaimRef = useRef(initialReviewClaim);
  const [reviewClaimTick, setReviewClaimTick] = useState(0);

  // A new deck opens straight into its cards, switching to its file first,
  // whether the tab was just opened for it (?review=<id>) or was already open
  // (the desktop app hands a review to its one window in place, and a reused
  // session opens nothing at all). "New" is by askId, not by how long the tab
  // has been open. It waits for the file's markers, so the deck opens on its
  // first card rather than on an empty summary, and the deck's file has to be
  // open in a tab, which is what switching to it needs.
  //
  // It does not take the screen from a reader who is busy: typing, holding a
  // selection for a comment, in a dialog, or in another deck. That deck is
  // offered instead (the toast for the file on screen, and the banner's
  // Open in focus either way) and waits for the click, even once the reader
  // is free again. The ids of a deck opened here are marked announced first,
  // so the toast effect below never fires for it.
  //
  // Every deck that is new and loaded is handled in the same pass: the first
  // opens and the rest are offered. Opening a deck on another file waits a
  // moment for the switch, and a second deck left unhandled would open over
  // the first in that gap.
  //
  // A tab opened by a review link (?review=<id>) was opened for that review's
  // deck, so for its first seconds the deck of the session it names has first
  // claim: another agent's deck already pending on the same file waits rather
  // than opening in its place (mdr_critique opens the link before it
  // posts the deck).
  useEffect(() => {
    const claim = reviewClaimRef.current;
    if (claim && Date.now() >= claim.until) reviewClaimRef.current = null;
    const fresh: Array<{ sessionId: string; askId: string; ids: string[] }> = [];
    for (const [sessionId, deck] of pendingDecks) {
      if (handledDeckAsksRef.current.has(deck.askId)) continue;
      const fileComments = commentsByFile.get(deck.filePath);
      if (!fileComments || !deck.ids.some((id) => fileComments.some((c) => c.id === id))) continue;
      fresh.push({ sessionId, askId: deck.askId, ids: deck.ids });
    }
    if (fresh.length === 0) return;
    const claimed = reviewClaimRef.current;
    if (claimed) {
      const linked = fresh.findIndex((d) => d.sessionId === claimed.sessionId);
      if (linked < 0) {
        // Look again once the claim runs out, even if nothing else changes.
        const t = setTimeout(() => setReviewClaimTick((n) => n + 1), claimed.until - Date.now());
        return () => clearTimeout(t);
      }
      reviewClaimRef.current = null;
      fresh.unshift(...fresh.splice(linked, 1));
    }
    for (const d of fresh) handledDeckAsksRef.current.add(d.askId);
    const busy =
      focusDeckOpen ||
      selection !== null ||
      commentSelection !== null ||
      overlayOpenRef.current ||
      readerIsBusy();
    if (busy) return;
    for (const id of fresh[0].ids) announcedDecisionIdsRef.current.add(id);
    requestEnterFocusDeck(fresh[0].sessionId);
  }, [
    pendingDecks,
    commentsByFile,
    focusDeckOpen,
    selection,
    commentSelection,
    requestEnterFocusDeck,
    reviewClaimTick,
  ]);

  // Jump to a session's first pending agent question, switching tabs first
  // (or opening one) when the question lives on a non-active file.
  const handleJumpToAsk = useCallback(
    (sessionId: string) => {
      const asks = pendingAsksBySession.get(sessionId);
      if (!asks || asks.length === 0) return;
      const target = asks.find((a) => a.filePath === activeFilePath) ?? asks[0];
      if (target.filePath !== activeFilePath) {
        // Leaving the file is a jump of its own; within it, the scroll to the
        // question is (onCommentJump).
        recordNavJumpRef.current();
      }
      if (openUnloaded(target.filePath)) {
        jumpOnceLoaded(target.filePath, { commentId: target.commentId });
      } else if (target.filePath !== activeFilePath) {
        switchTab(target.filePath);
        // Let the tab's comments render before requesting card focus.
        setTimeout(() => requestCommentFocus(target.commentId), 150);
      } else {
        requestCommentFocus(target.commentId);
      }
    },
    [
      pendingAsksBySession,
      activeFilePath,
      openUnloaded,
      switchTab,
      requestCommentFocus,
      jumpOnceLoaded,
    ],
  );

  // The review row's Go to summary and the palette's Critique: go to summary open
  // the deck on its summary: the one place a deck is sent from. A deck that is
  // already open is moved to its summary in place, keeping what was skipped.
  const requestGoToSummary = useCallback(
    (sessionId: string) => {
      if (focusDeckOpen && shownLiveDeck?.sessionId === sessionId) {
        // The card is replaced by the summary: save a note still in its field.
        focusNoteCommitRef.current?.();
        setFocusSummaryRequest((n) => n + 1);
        return;
      }
      requestEnterFocusDeck(sessionId, true);
    },
    [focusDeckOpen, shownLiveDeck, requestEnterFocusDeck],
  );

  // Pending-question count per session for the banner; total for the title.
  const pendingAskCountsBySession = useMemo(() => {
    const map = new Map<string, number>();
    for (const [sid, asks] of pendingAsksBySession) map.set(sid, asks.length);
    return map;
  }, [pendingAsksBySession]);

  // The files to name for questions that are none of them in the file on screen.
  const askFilesBySession = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const [sid, asks] of pendingAsksBySession) {
      const files = [...new Set(asks.map((a) => a.filePath))];
      if (!activeFilePath || !files.includes(activeFilePath)) map.set(sid, files);
    }
    return map;
  }, [pendingAsksBySession, activeFilePath]);

  // Tab-title badge: surface pending agent questions and decisions to a user
  // who has the tab backgrounded (the in-page toast and banner are invisible
  // there), and show the open file name so multiple md-redline tabs are
  // distinguishable.
  const baseTitleRef = useRef<string | null>(null);
  useEffect(() => {
    if (baseTitleRef.current === null) baseTitleRef.current = document.title;
    const appName = baseTitleRef.current;
    const fileName = activeFilePath ? (activeFilePath.split('/').pop() ?? '') : '';
    const base = fileName ? `${fileName} · ${appName}` : appName;
    let questions = 0;
    for (const asks of pendingAsksBySession.values()) questions += asks.length;
    let decisions = 0;
    for (const counts of decisionCountsBySession.values())
      decisions += counts.total - counts.answered;
    const parts: string[] = [];
    if (questions > 0) parts.push(`${questions} question${questions === 1 ? '' : 's'}`);
    if (decisions > 0) parts.push(`${decisions} decision${decisions === 1 ? '' : 's'}`);
    document.title = parts.length > 0 ? `(${parts.join(', ')}) ${base}` : base;
  }, [pendingAsksBySession, decisionCountsBySession, activeFilePath]);

  // Announce a deck's decisions the first time each one is seen, for the
  // browser tab's lifetime, tracked by id (announcedDecisionIdsRef above),
  // not by count, so switching away and back to the same file never re-toasts
  // it, and switching straight from one file's deck to a different file's
  // deck still announces the new one. Only fires while Focus is closed; the
  // auto-enter effect above seeds this same set for a deck it opens straight
  // into, so the two never double up. Each deck on the active file gets its
  // own toast, whose Focus opens that deck.
  useEffect(() => {
    if (focusDeckOpen) return;
    const present = new Set(comments.map((c) => c.id));
    for (const [sessionId, deck] of pendingDecks) {
      if (deck.filePath !== activeFilePath) continue;
      const unseen = deck.ids.filter(
        (id) => present.has(id) && !announcedDecisionIdsRef.current.has(id),
      );
      if (unseen.length === 0) continue;
      for (const id of unseen) announcedDecisionIdsRef.current.add(id);
      const agentName = reviewSessions.find((s) => s.id === sessionId)?.author ?? 'Agent';
      showToast(
        `${agentName}'s critique: ${unseen.length} decision${unseen.length === 1 ? '' : 's'} for you to make`,
        'info',
        { label: 'Open', onClick: () => requestEnterFocusDeck(sessionId) },
      );
    }
  }, [
    pendingDecks,
    focusDeckOpen,
    activeFilePath,
    comments,
    reviewSessions,
    showToast,
    requestEnterFocusDeck,
  ]);

  // Toast on new agent ask (debounced). `lastSeenAskIdsRef` accumulates all
  // ask IDs seen for the entire browser-tab lifetime (across file tabs and
  // sessions), so switching to a tab whose asks were already seen earlier
  // does not refire the toast. We rely on browser-tab reload to clear it —
  // that's intentional, asks-from-yesterday warrant a re-notification.
  const lastSeenAskIdsRef = useRef<Set<string>>(new Set());
  const askToastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const didMountRef = useRef(false);

  useEffect(() => {
    let newSessionId: string | null = null;
    let newCount = 0;
    let author = 'Agent';
    let fileBase = '';
    const newlySeen: string[] = [];
    for (const [sid, asks] of pendingAsksBySession) {
      for (const ask of asks) {
        if (lastSeenAskIdsRef.current.has(ask.commentId)) continue;
        newlySeen.push(ask.commentId);
        newSessionId = sid;
        newCount += 1;
        author = ask.author;
        fileBase = ask.filePath.split('/').pop() ?? '';
      }
    }
    // Union (not replace) so cross-tab visits don't reset the seen set and
    // re-toast the same asks the user saw on the previous tab.
    for (const id of newlySeen) lastSeenAskIdsRef.current.add(id);

    if (!didMountRef.current) {
      didMountRef.current = true;
      return; // first run — populate the ref but do not toast
    }

    if (!newSessionId) return;

    if (askToastTimerRef.current) clearTimeout(askToastTimerRef.current);
    const sessionId = newSessionId;
    const count = newCount;
    askToastTimerRef.current = setTimeout(() => {
      showToast(
        count === 1
          ? `${author} has a question${fileBase ? ` on ${fileBase}` : ''}`
          : `${author} has ${count} questions${fileBase ? ` on ${fileBase}` : ''}`,
        'info',
        { label: 'View', onClick: () => handleJumpToAsk(sessionId) },
      );
    }, 500);
  }, [pendingAsksBySession, showToast, handleJumpToAsk]);

  const handleDiffToggle = useCallback(() => {
    if (rawEditing) return;
    if (!diffEnabled) {
      setDiffEnabled(true);
      setDiffPending(false);
    } else {
      setDiffEnabled(false);
    }
  }, [diffEnabled, setDiffEnabled, rawEditing]);

  const handleMarkReviewed = useCallback(() => {
    resetDiffWithUndo('Diff reset.');
  }, [resetDiffWithUndo]);

  const mermaidBlocks = useMemo(() => collectMermaidBlocks(cleanMarkdown), [cleanMarkdown]);

  // Mermaid rendering — hoisted here so both MarkdownViewer and the fullscreen modal
  // can share the same pre-rendered SVG map without double-rendering.
  const persistedTheme = usePersistedTheme();
  const mermaidFullscreen = useMermaidFullscreen();
  const openMermaidFullscreenState = mermaidFullscreen.open;
  const renderedDiffVisible = Boolean(
    diffEnabled && currentSnapshot != null && diffLines && !editMode,
  );
  // Whether MarkdownViewer's own highlight pass is the thing currently
  // painting the document: raw view and the diff overlay (RenderedDiffView)
  // both replace it with a component that never calls onHighlightsPainted, so
  // unpaintedAnchors would otherwise keep answering for a pass that is not
  // running any more.
  const renderedViewerActive = viewMode === 'rendered' && !renderedDiffVisible;

  // Which markdown the committed selection was made on, and clearing the
  // selection when its file leaves the rendered view (a tab switch, the raw
  // view), which the tab-switch effect and the toolbar's raw button each used
  // to do. A file still on its first load is not on screen yet.
  //
  // A selection is placeable only on the markdown it was made on (comments
  // aside, which leave the text alone). If the file changed meanwhile, the
  // selection moves with its words when the edit left them and their context
  // alone (handleSelectionMoved, below); otherwise nothing on the page can
  // prove which words it now points at, so the form says so and the reader
  // selects again.
  // Built once per document, not on every render: both halves are the size
  // of the document.
  // While editing, the document React holds trails the editor by the save
  // debounce. A selection made inside that window (undo selects the text it
  // restores) would be judged against the older text and refused until the
  // save landed, so the pending save lands first, and useCommentDrafts waits
  // for it (docPending) before it records what the selection was made on.
  // Only a selection new since the last render does this: one left standing
  // while the reader types elsewhere must not cut every debounce short.
  const seenSelectionRef = useRef({ selection, pendingSelection });
  useLayoutEffect(() => {
    const seen = seenSelectionRef.current;
    seenSelectionRef.current = { selection, pendingSelection };
    const fresh =
      (selection !== null && selection !== seen.selection) ||
      (pendingSelection !== null && pendingSelection !== seen.pendingSelection);
    if (editMode && editorSaving && fresh) flushEditorSave();
  }, [editMode, editorSaving, selection, pendingSelection, flushEditorSave]);
  const draftDocText = useMemo(() => draftDocKey(cleanMarkdown, html), [cleanMarkdown, html]);
  const composerSurfaceReady = viewMode === 'rendered' && !firstLoadInProgress;
  // The page's visible text, which a selection's offset and context are read
  // from. Not while a diagram is still being drawn: its text changes when it lands.
  const readActivePageText = useCallback(() => {
    const container = proseRef.current;
    if (!container || container.querySelector(`[${MERMAID_PENDING_ATTR}]`)) return null;
    return getVisibleTextContent(container);
  }, []);
  // A request to open the form goes with the selection it was made for, so
  // the next one starts at the pill.
  const leaveSelection = useCallback(() => {
    clearSelection();
    setAutoExpandForm(false);
  }, [clearSelection]);
  const {
    selectionDoc,
    selectionUnderDiff,
    selectionUnplaceable,
    unplaceableReason,
    selectionStale,
    selectionMoving,
  } = useCommentDrafts({
    surfaceFile: composerSurfaceReady ? activeFilePath : null,
    selection,
    pendingSelection,
    docText: draftDocText,
    docPending: editMode && editorSaving,
    underDiff: renderedDiffVisible,
    readPageText: readActivePageText,
    onSelectionMoved: (from, to) => selectionMovedRef.current(from, to),
    clearSelection: leaveSelection,
  });

  // Unsent comment drafts, any number per file, kept on disk. The session
  // binds the one composer to at most one of them: a new selection, Escape,
  // a tab switch or the raw view set the typed text aside as a draft, and
  // resuming one opens the composer on it again.
  const draftStore = useDraftStore(useMemo(() => tabs.map((t) => t.filePath), [tabs]));
  const { refresh: rereadDrafts } = draftStore;
  useEffect(() => {
    // A folder was allowed: the drafts of a file in it could not be read before.
    if (folderPickNonce > 0) rereadDrafts();
  }, [folderPickNonce, rereadDrafts]);
  // Not a draft already posted into its file's content (its post waiting on
  // a save): that comment is handed off, so the draft is not left out.
  draftCountForRef.current = (paths) =>
    paths.reduce(
      (n, p) => n + countUnpostedDrafts(draftStore.draftsFor(p), commentIdsByFile.get(p)),
      0,
    );
  const offerDraftUndo = useDraftDiscardUndo({
    undoSlot,
    restore: draftStore.restore,
    showToast,
  });
  const draftDocHash = useMemo(() => hashDocKey(draftDocText), [draftDocText]);
  const draftDocHashRef = useRef(draftDocHash);
  draftDocHashRef.current = draftDocHash;
  // Comments the reader added that a newer version of the file took the place
  // of (yieldCommentsToDisk below). Their drafts are moved onto the new text
  // when the diff between the two pages shows their words came through, from
  // the page the viewer has just built and before paint; otherwise they stay
  // where they were, and the reader selects again.
  const reanchorRef = useRef<{
    path: string;
    oldPage: string | null;
    oldDocHash: string;
    draftIds: ReadonlySet<string>;
  } | null>(null);
  useLayoutEffect(() => {
    const pending = reanchorRef.current;
    if (!pending) return;
    if (pending.path !== activeFilePath) {
      reanchorRef.current = null;
      return;
    }
    if (draftDocHash === pending.oldDocHash) return;
    reanchorRef.current = null;
    if (viewMode !== 'rendered' || renderedDiffVisible || pending.oldPage === null) return;
    const newPage = readActivePageText();
    if (newPage === null) return;
    for (const d of draftStore.draftsFor(pending.path)) {
      if (!pending.draftIds.has(d.id) || d.docHash !== pending.oldDocHash) continue;
      const moved = remapSelection(d.selection, pending.oldPage, newPage);
      if (!moved) continue;
      draftStore.upsert(
        {
          id: d.id,
          commentId: d.commentId,
          file: d.file,
          author: d.author,
          text: d.text,
          prefillPristine: d.prefillPristine,
          failed: d.failed,
          underDiff: d.underDiff,
          createdAt: d.createdAt,
          selection: {
            text: moved.text,
            contextBefore: moved.contextBefore,
            contextAfter: moved.contextAfter,
            offset: moved.offset,
          },
          docHash: draftDocHash,
        },
        { immediate: true },
      );
    }
  }, [activeFilePath, draftDocHash, draftStore, readActivePageText, renderedDiffVisible, viewMode]);
  // Comment ids in the tab's content now, saved or not.
  const contentCommentIds = useMemo(() => new Set(comments.map((c) => c.id)), [comments]);
  // Comment ids in the file as saved: the content's while the tab has nothing
  // unsaved, else the last such set. A post whose save failed is still in the
  // content but not in the file, so its draft must not be dropped yet.
  const activeTabDirty = tabs.find((t) => t.filePath === activeFilePath)?.dirty === true;
  const [savedCommentIds, setSavedCommentIds] = useState<{
    file: string | null;
    ids: ReadonlySet<string>;
  }>(() => ({ file: null, ids: new Set<string>() }));
  if (
    !activeTabDirty &&
    !firstLoadInProgress &&
    (savedCommentIds.file !== activeFilePath || savedCommentIds.ids !== contentCommentIds)
  ) {
    setSavedCommentIds({ file: activeFilePath, ids: contentCommentIds });
  }
  const fileCommentIds =
    savedCommentIds.file === activeFilePath ? savedCommentIds.ids : EMPTY_ID_SET;
  // Where a draft's mark is painted. The viewer fills this in once it paints
  // drafts; until then a resumed draft opens where its composer last was.
  const draftRectForRef = useRef<(draftId: string) => DOMRect | null>(() => null);
  // Null while the viewer is not mounted (raw view, the diff overlay).
  // Falls back to the draft's own card when no mark is painted for it (a
  // failed or unplaceable draft), so its box opens beside the card.
  draftRectForRef.current = (id) =>
    viewerRef.current?.getDraftRect(id) ??
    liveEditorRef.current?.getDraftRect(id) ??
    (() => {
      for (const el of document.querySelectorAll<HTMLElement>('[data-draft-card]')) {
        if (el.dataset.draftCard === id) return el.getBoundingClientRect();
      }
      return null;
    })();
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const draftSession = useDraftSession({
    file: activeFilePath,
    rendered: composerSurfaceReady,
    store: draftStore,
    author,
    maxLength: settings.commentMaxLength,
    docHash: draftDocHash,
    underDiff: viewMode === 'rendered' && renderedDiffVisible,
    selectionDoc,
    selectionUnderDiff,
    selection,
    commentIds: fileCommentIds,
    inMemoryCommentIds: contentCommentIds,
    // Read once per settled post, so the markdown is parsed only then. Every
    // comment counts here, resolved and agent ones included. The store's text,
    // not the last render's: a version taken from disk since that render has
    // replaced the text a refused comment was in, and reading the render
    // would count the comment as saved and drop its draft.
    contentCommentIdsFor: (path) => {
      const text =
        fileSync.textOf(path) ?? tabsRef.current.find((t) => t.filePath === path)?.rawMarkdown;
      if (text === undefined) return EMPTY_ID_SET;
      try {
        return new Set(parseComments(text).comments.map((c) => c.id));
      } catch {
        return EMPTY_ID_SET;
      }
    },
    highlightPaintTick,
    adoptSelection,
    widenedFrom,
    clearSelection,
    rectFor: (id) => draftRectForRef.current(id),
    revealDraft: (id) =>
      viewerRef.current
        ? viewerRef.current.revealDraft(id)
        : liveEditorRef.current?.revealDraft(id),
    addComment: (sel, text, commentId, { fromCard }) =>
      handleAddComment(
        sel.text,
        text,
        sel.contextBefore,
        sel.contextAfter,
        sel.offset,
        true,
        commentId,
        fromCard,
      ),
    getSaveState,
    whenSaved,
    isTabOpen: (path) => tabsRef.current.some((t) => t.filePath === path),
    // The same check the composer's submit runs, against the source a post
    // is written into, which a file-watcher update can reach before the
    // screen does.
    sourceDocHash: () =>
      hashDocKey(draftDocKey(parseComments(rawMarkdownRef.current ?? '').cleanMarkdown, html)),
    showRenderedView: () => {
      changeViewMode('rendered');
      setDiffEnabled(false);
    },
    escapeOwnedElsewhere: escapeOwnedElsewhereRef,
    onDiscard: offerDraftUndo,
  });
  replaceLockedRef.current = draftSession.replaceLocked;
  // An edit elsewhere in the file moved the committed selection. Runs before
  // paint, after the viewer has built the changed page, so the pill is placed
  // by where the words are now.
  selectionMovedRef.current = (from, to) => {
    const container = proseRef.current;
    const ranges = container ? rangesForText(container, to.text, to.offset, undefined, true) : null;
    let rect = to.rect;
    if (ranges && ranges.length > 0) {
      const span = document.createRange();
      span.setStart(ranges[0].startContainer, ranges[0].startOffset);
      const last = ranges[ranges.length - 1];
      span.setEnd(last.endContainer, last.endOffset);
      rect = span.getBoundingClientRect();
    }
    const next: SelectionInfo = { ...to, rect };
    // The page kept the words, but the source must still place them (an
    // HTML comment hidden inside them, say): otherwise refused at once.
    if (!canPlaceRenderedSelection(cleanMarkdown, next)) return false;
    if (!moveSelection(from, next)) return false;
    draftSession.selectionMoved(from, next, draftDocText);
    return true;
  };
  // Delete all, from any of its entry points: the file's drafts go with its
  // comments, and so does the open comment box.
  const sessionDiscardAll = draftSession.discardAll;
  // A file with drafts and no comments is not saved: there is nothing in it
  // to remove.
  const hasComments = comments.length > 0;
  const handleDeleteAll = useCallback(() => {
    sessionDiscardAll();
    // Delete all has no Undo, so an Undo left by an earlier Discard on this
    // file must not bring that draft back (#294).
    const pending = peekUndo();
    if (pending?.kind === 'draft-discard' && pending.filePath === activeFilePath) {
      takeUndo(pending);
    }
    if (hasComments) handleBulkDelete();
  }, [sessionDiscardAll, peekUndo, takeUndo, activeFilePath, handleBulkDelete, hasComments]);
  // The palette's confirm, like the rail's and the List footer's, closes when
  // the file changes under it or nothing is left to delete.
  const hasDrafts = draftSession.draftCount > 0;
  useEffect(() => {
    setConfirmDeleteAll(false);
  }, [activeFilePath]);
  useEffect(() => {
    if (!hasComments && !hasDrafts) setConfirmDeleteAll(false);
  }, [hasComments, hasDrafts]);
  // What the viewer paints: drafts that can be placed. A stale one never
  // paints, and the one open in the composer is already shown by the selection
  // highlight.
  const paintedDrafts = usePaintedDrafts(draftSession.views);
  const sessionViews = draftSession.views;
  useLayoutEffect(() => {
    setAllDraftViews((prev) =>
      sameDraftRailViews(prev, sessionViews)
        ? prev
        : sessionViews.length === 0
          ? NO_DRAFT_VIEWS
          : sessionViews,
    );
  }, [sessionViews]);
  // Tagged with the key the composer was rendered under, so a report from a
  // form on its way out is ignored. Stable per key, since the form's report
  // effect lists it as a dependency.
  const draftFormKey = draftSession.formKey;
  const sessionComposerChange = draftSession.onComposerChange;
  const handleComposerChange = useCallback(
    (d: CommentDraft) => sessionComposerChange(draftFormKey, d),
    [sessionComposerChange, draftFormKey],
  );
  // The box reports opening from a layout effect, so its placement, its
  // gutter and its slot all land before the first paint. Tagged with the key
  // the form was rendered under: a form on its way out reports closing after
  // its replacement may have opened, and must not clear the new placement.
  const composerSlotCounterRef = useRef(0);
  // Every opening in the margin brings its whole box into view once it has a
  // slot, the draft handed back on returning to a file included: focus never
  // sits in a box the reader cannot see.
  const composerRevealSlotRef = useRef<number | null>(null);
  const composerPlacementRef = useRef(composerPlacement);
  composerPlacementRef.current = composerPlacement;
  const handleComposerExpandedChange = useCallback(
    (expanded: boolean) => {
      if (!expanded) {
        setComposerPlacement((p) => (p?.sessionKey === draftFormKey ? null : p));
        return;
      }
      // The gutter opens when the box expands on a file whose rail is empty.
      if (anchoredRailEmptyRef.current) setGutterHeld(true);
      // This form's placement stands, and so does its pending reveal.
      if (composerPlacementRef.current?.sessionKey === draftFormKey) return;
      const margin = marginComposerEligibleRef.current;
      // The gutter is about to open, or is still animating open (Cmd+\ showed
      // the empty margin a moment ago): its width ends in this commit, so the
      // box is placed in the column it will stay in, never over the prose.
      if (margin) {
        const wasAnimating = finishWidthTransitions(pageRef.current, proseRef.current);
        if (wasAnimating || !railHasContentRef.current) setInstantGutter(true);
      }
      composerSlotCounterRef.current += 1;
      const slot = composerSlotCounterRef.current;
      composerRevealSlotRef.current = margin ? slot : null;
      setComposerPlacement({ sessionKey: draftFormKey, kind: margin ? 'margin' : 'float', slot });
    },
    [draftFormKey],
  );
  // A placement from another form (closed, or replaced under a new key) is no
  // placement for this one.
  const currentComposerPlacement =
    composerPlacement?.sessionKey === draftFormKey ? composerPlacement : null;

  // Where the selection was on screen, with the scroll it was taken at, for a
  // slot that opens with no mark painted to measure.
  const selectionScrollRef = useRef<{ selection: SelectionInfo | null; scrollTop: number }>({
    selection: null,
    scrollTop: 0,
  });
  useLayoutEffect(() => {
    selectionScrollRef.current = {
      selection: commentSelection,
      scrollTop: containerRef.current?.scrollTop ?? 0,
    };
  }, [commentSelection]);
  // The page-relative top the box's passage is at now: the selection's first
  // painted line, else the resumed draft's mark, else the stored selection
  // rect moved by how far the page has scrolled since it was taken.
  const composerAnchorNowRef = useRef<(pageRect: DOMRect) => number | null>(() => null);
  composerAnchorNowRef.current = (pageRect) => {
    const top = pageRef.current ? composerAnchorViewportTop(pageRef.current) : null;
    if (top !== null) return toPageTop(top, pageRect);
    const editing = draftSession.editingId;
    const draftRect =
      editing !== null
        ? (viewerRef.current?.getDraftRect(editing) ?? liveEditorRef.current?.getDraftRect(editing))
        : null;
    if (draftRect) return toPageTop(draftRect.top, pageRect);
    if (!commentSelection) return null;
    const snap = selectionScrollRef.current;
    const scrolled =
      snap.selection === commentSelection
        ? (containerRef.current?.scrollTop ?? 0) - snap.scrollTop
        : 0;
    return toPageTop(commentSelection.rect.top - scrolled, pageRect);
  };
  // Measured once per opening, after the commit that opened the gutter, so
  // the prose has already rewrapped to the column it will be read in.
  useLayoutEffect(() => {
    if (composerPlacement?.kind !== 'margin') return;
    if (composerFallback?.slot === composerPlacement.slot) return;
    const page = pageRef.current;
    const top = page ? composerAnchorNowRef.current(page.getBoundingClientRect()) : null;
    setComposerFallback({ slot: composerPlacement.slot, top });
  }, [composerPlacement, composerFallback]);
  useLayoutEffect(() => {
    if (composerPlacement === null) setComposerSlotHeight(null);
  }, [composerPlacement]);
  // The reveal: once, in the commit that first lays out the slot (the box has
  // already placed itself there in its own layout effect, which runs first),
  // the document scrolls by the least that puts the whole box inside the
  // scrollport, at once rather than smoothly. The box follows the scroll on
  // its own. Nothing moves when the box is already in full view.
  const composerSlotTop = marginLayout.composerTop;
  useLayoutEffect(() => {
    const slot = composerRevealSlotRef.current;
    if (slot === null || composerSlotTop === null) return;
    if (composerPlacement?.kind !== 'margin' || composerPlacement.slot !== slot) return;
    composerRevealSlotRef.current = null;
    const scroller = containerRef.current;
    const box = document.querySelector('[data-comment-form]');
    if (!scroller || !box) return;
    const port = scroller.getBoundingClientRect();
    const rect = box.getBoundingClientRect();
    // The top wins for a box taller than the scrollport.
    const delta =
      rect.top < port.top
        ? rect.top - port.top
        : rect.bottom > port.bottom
          ? Math.min(rect.bottom - port.bottom, rect.top - port.top)
          : 0;
    if (delta !== 0) scroller.scrollTo({ top: scroller.scrollTop + delta, behavior: 'instant' });
  }, [composerPlacement, composerSlotTop]);

  // One-way fallback: once the margin has been gone for two frames in a row,
  // the open box floats until it closes. One frame is not enough: a scrollbar
  // or a layout flicker can drop the rail for a single frame.
  useEffect(() => {
    if (composerPlacement?.kind !== 'margin' || marginComposerEligible) return;
    let second = 0;
    const first = requestAnimationFrame(() => {
      if (marginComposerEligibleRef.current) return;
      second = requestAnimationFrame(() => {
        if (marginComposerEligibleRef.current) return;
        setComposerPlacement((p) => (p?.kind === 'margin' ? { ...p, kind: 'float' } : p));
      });
    });
    return () => {
      cancelAnimationFrame(first);
      cancelAnimationFrame(second);
    };
  }, [composerPlacement, marginComposerEligible]);

  // The slot's box on screen, from the page's geometry, so it exists before
  // the rail's layer does. The rail sits PAD_R in from the page's right edge
  // (CommentsRail), measured inside the page's border like the cards. Until
  // the layout has a top for the slot, the passage's own top stands in. Null
  // while the margin is gone, which keeps the box where it is for the frames
  // before it falls back.
  const marginComposerSlot = useCallback((): MarginSlotPosition | null => {
    if (!marginComposerEligibleRef.current) return null;
    const page = pageRef.current;
    if (!page) return null;
    const pageRect = page.getBoundingClientRect();
    const top = composerTopRef.current ?? composerAnchorNowRef.current(pageRect);
    if (top === null) return null;
    return composerSlotRect({
      pageRect,
      railLeftInPage: page.clientLeft + page.clientWidth - PAD_R - RAIL,
      railWidth: RAIL,
      slotTopInPage: page.clientTop + top,
    });
  }, []);
  const composerClipRect = useCallback(
    () => containerRef.current?.getBoundingClientRect() ?? null,
    [],
  );
  // Before the box opens, the margin is offered whenever it is eligible, so
  // the box's first expanded render is already the margin's.
  const composerMarginSlot = currentComposerPlacement
    ? currentComposerPlacement.kind === 'margin'
      ? marginComposerSlot
      : undefined
    : marginComposerEligible
      ? marginComposerSlot
      : undefined;

  const sessionSetAside = draftSession.setAside;
  const handleComposerSetAside = useCallback(() => {
    sessionSetAside();
    setAutoExpandForm(false);
  }, [sessionSetAside]);
  // Clicking away from the composer in the reading area (the page, the
  // margin, the drawer) keeps what was typed as a draft card, the way a new
  // selection or Escape does. Only once there is a draft: a locked selection
  // with nothing typed yet stays put. App chrome (tabs, toolbar, sidebars) is
  // left alone, so leaving the file there still hands the open draft back on
  // return (#196).
  const composerHasDraft = draftSession.editingId !== null;
  clickAwayLockedRef.current = composerHasDraft
    ? (event) => {
        const target = event.target as HTMLElement | null;
        if (!target?.closest?.(READING_AREA_SELECTOR)) return;
        // A press on a scrollbar lands on the scrolling element itself, past
        // its content box.
        if (
          (target.clientWidth > 0 && event.offsetX >= target.clientWidth) ||
          (target.clientHeight > 0 && event.offsetY >= target.clientHeight)
        )
          return;
        // Not a press on something that acts on its own click (a link, a
        // button, a comment or draft highlight): setting aside repaints the
        // page before the click arrives, which would swallow it.
        if (target.closest(CLICK_TARGET_SELECTOR)) return;
        handleComposerSetAside();
      }
    : null;
  // The selection the viewer paints and the comment cards act on. Not a
  // draft's whose file changed: the viewer would find the same words
  // somewhere else, and "re-anchor to selection" would move a comment there.
  // Nor another file's, for the one commit that switches files before the
  // selection is cleared.
  // Nor one an edit is moving: its offset is the old page's until it is
  // committed where its words are now, before paint.
  const paintedSelection =
    selectionUnplaceable || selectionStale || selectionMoving ? null : selection;
  const mermaidRendererEnabled = mermaidFullscreen.isOpen || renderedViewerActive;
  const mermaidSvgMap = useMermaidRenderer(
    cleanMarkdown,
    persistedTheme || 'light',
    mermaidRendererEnabled,
  );

  // Leaving the rendered view stops the highlight pass; the last unpainted set
  // it produced belongs to a paint that may no longer even describe the
  // current document (a file-watcher reload or an agent edit can land while
  // away). Clear it so a later return starts from "nothing flagged yet"
  // rather than replaying a stale answer before the next pass completes.
  useEffect(() => {
    if (!renderedViewerActive) {
      setUnpaintedAnchors((prev) => (prev.size === 0 ? prev : NO_UNPAINTED_ANCHORS));
    }
  }, [renderedViewerActive]);

  // Bridge useMermaidFullscreen into the modal-state machine so Escape / palette
  // guards that key on activeModal also work for the fullscreen modal.
  useEffect(() => {
    if (mermaidFullscreen.isOpen) setActiveModal('mermaidFullscreen');
    else if (activeModal === 'mermaidFullscreen') setActiveModal(null);
    // activeModal is intentionally excluded: including it would re-fire on every
    // modal change and stomp newly-opened modals back to null.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mermaidFullscreen.isOpen]);

  const activeMermaidBlock = useMemo(() => {
    if (!mermaidFullscreen.activeSource) return null;
    return findCurrentMermaidBlock(
      mermaidBlocks,
      mermaidFullscreen.activeSource,
      mermaidFullscreen.activeBlockIndex ?? 0,
      mermaidFullscreen.activeIdentity,
    );
  }, [
    mermaidBlocks,
    mermaidFullscreen.activeSource,
    mermaidFullscreen.activeBlockIndex,
    mermaidFullscreen.activeIdentity,
  ]);

  // Whether the fullscreen diagram view can place a comment on a selection.
  // Stable between file changes, so the view checks a selection once rather
  // than on every render.
  const canPlaceInMermaidFullscreen = useCallback(
    (anchor: string, ctxBefore: string, ctxAfter: string, hintOffset: number) =>
      canPlaceAnchor(cleanMarkdown, {
        text: anchor,
        contextBefore: ctxBefore,
        contextAfter: ctxAfter,
        offset: activeMermaidBlock
          ? mermaidPlainHint(cleanMarkdown, activeMermaidBlock, anchor)
          : hintOffset,
      }),
    [cleanMarkdown, activeMermaidBlock],
  );

  const handleOpenMermaidFullscreen = useCallback(
    (source: string, blockIndex: number) => {
      const block =
        mermaidBlocks[blockIndex]?.source === source
          ? mermaidBlocks[blockIndex]
          : findCurrentMermaidBlock(mermaidBlocks, source, blockIndex);
      openMermaidFullscreenState(source, blockIndex, block ? getMermaidBlockIdentity(block) : null);
    },
    [mermaidBlocks, openMermaidFullscreenState],
  );

  // Look up the SVG for the active source.
  const activeMermaidSvg = useMemo(() => {
    if (!activeMermaidBlock) return null;
    return mermaidSvgMap.get(activeMermaidBlock.source)?.svg ?? null;
  }, [activeMermaidBlock, mermaidSvgMap]);

  // Auto-close the fullscreen modal and show a toast when the active diagram
  // source is removed from the markdown.
  useEffect(() => {
    if (!mermaidFullscreen.isOpen) return;
    if (!mermaidFullscreen.activeSource) return;
    if (!activeMermaidBlock) {
      mermaidFullscreen.close();
      showToast('Diagram was removed from the document.', 'info');
    }
    // mermaidFullscreen is a new object each render; individual fields are listed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    activeMermaidBlock,
    mermaidFullscreen.isOpen,
    mermaidFullscreen.activeSource,
    mermaidFullscreen.close,
    showToast,
  ]);

  // Heading tracking / table of contents. editModeRef is kept up to date
  // where edit mode's state is set up, above.
  // Resolved on read, not during render: the view that owns the headings is
  // mounted in the same commit that flips editMode, so a value captured here
  // would still be the previous view's null handle when the extraction effect
  // runs.
  // The read-only raw view reads its own (RawView is mounted only in the raw
  // view out of edit mode), so Done there leaves a source mounted.
  const headingSourceRef = useMemo<RefObject<HeadingSource | null>>(
    () => ({
      get current() {
        if (editModeRef.current) return liveEditorRef.current;
        return rawViewRef.current ?? viewerRef.current;
      },
    }),
    [],
  );
  const {
    tocHeadings,
    activeHeadingId,
    setActiveHeadingId,
    spyDisabledRef,
    scrollSpyRafRef,
    resumeSpy,
  } = useHeadingTracking(
    containerRef,
    headingSourceRef,
    html,
    // Each editor and each reading view is its own source, so a switch
    // between them re-reads the headings from the one now mounted.
    editMode ? (rawEditing ? 'source' : 'editor') : viewMode === 'raw' ? 'raw' : 'viewer',
  );

  // Each document keeps its own place in the scroll container, which is shared
  // between them, as a block in the viewer's container so it comes back to the
  // same text. Raw view keeps its own offsets. The diff keeps none, in either
  // view: RenderedDiffView and raw view's inline diff both interleave the
  // removed text, so their offsets are neither view's. The condition is the
  // one both views switch to their diff layout on.
  const getViewerBlocks = useCallback(() => viewerRef.current?.getContainer() ?? null, []);
  const readingView: ReadingView | null = renderedDiffVisible
    ? null
    : viewMode === 'raw'
      ? 'raw'
      : 'rendered';
  // The restore waits for a body to land on: a tab on its first load has
  // neither the block nor the height to reach, and a first load that failed
  // (access denied, a fetch error) shows only its error until Allow or Reload
  // brings the content. It also waits for settings, since Document width
  // arriving after the restore would rewrap the text under it, but no longer
  // than the start-up cap: by then the page is on screen, and a later restore
  // is a jump the reader sees. Not the reveal itself: an overlay opened early
  // reveals the column while settings are still on their way, and the restore
  // can land behind the overlay once they arrive.
  const activeBodyShown =
    !firstLoadInProgress && !(error && !rawMarkdown) && (settingsHydrated || startupCapElapsed);
  // With the find bar open, the viewer's highlight pass (a child's layout
  // effect, so it runs first) starts a smooth scroll to the arriving
  // document's active match. An instant restore would abort it and leave
  // "1 of N" pointing off-screen, so the match wins.
  const searchHoldsScroll = useCallback(
    () =>
      showSearch && searchQuery !== '' && containerRef.current?.querySelector(ACTIVE_MATCH) != null,
    [showSearch, searchQuery],
  );
  // The block a pending link jump lands on in the document now on screen, or
  // null when there is no live jump for it or nothing to land on. Read both
  // by the restore, which hands its scroll over only to a jump that will make
  // one, and by the jump itself. The viewer writes its HTML and heading ids in
  // its own layout effect, so both reads see the arriving document.
  const resolveLinkJump = useCallback((): Element | null => {
    const pending = pendingLinkJumpRef.current;
    if (!pending || Date.now() > pending.until || pending.file !== activeFilePath) return null;
    // Links are clicked in the rendered view, and the view mode is shared by
    // every tab, so the jump arrives there too. The diff (readingView null)
    // lays out neither view's text and gets no jump.
    if (readingView !== 'rendered') return null;
    const blocks = getViewerBlocks();
    if (!blocks) return null;
    const el = findLinkJumpBlock(
      blocks,
      pending.target,
      rawMarkdownRef.current ?? '',
      cleanMarkdownRef.current,
    );
    // A block with no box (inside a closed <details>) is nowhere to land.
    return el && el.getClientRects().length > 0 ? el : null;
  }, [activeFilePath, readingView, getViewerBlocks]);
  // Back and Forward through the reader's jumps (useNavHistory). Blocked by
  // the same overlays that keep the keyboard from the document; reassigned
  // every render once they are known, further down.
  const navBlockedRef = useRef<() => boolean>(() => false);
  const navHistory = useNavHistory({
    containerRef,
    getBlocks: getViewerBlocks,
    activeFilePath,
    view: readingView,
    rendered: activeBodyShown,
    content: html,
    openTab,
    blocked: () => navBlockedRef.current(),
    onNavigate: () => {
      pendingLinkJumpRef.current = null;
      // The outline follows the move rather than holding a heading clicked
      // before it.
      resumeSpy();
    },
  });
  const {
    record: recordNavJump,
    restoreYields: navRestoreYields,
    cancelPending: cancelPendingNav,
  } = navHistory;
  const navigateHistory = navHistory.navigate;
  recordNavJumpRef.current = recordNavJump;
  navEndRunRef.current = navHistory.endRun;
  // A link that lands somewhere in the arriving document takes the scroll the
  // restore would have made. One with nowhere to land leaves the restore be.
  // Back and Forward take it too.
  // So does Edit in the raw view with the diff drawn: the diff's view keeps
  // no place, so the raw view's comes back as an arrival, but the source
  // editor has already put the line RawView showed at the top (the place
  // the toggle carried, rawPlaceRef, cleared only after the editor mounts).
  // And a view switch while editing, where the arriving editor put the
  // caret's row back where it was (editorHandoffRef, cleared the same way),
  // but only a handoff it took: one for other text (the file changed in
  // between) gives a cold mount, and the restore is owed then.
  const restoreYields = useCallback(
    () =>
      searchHoldsScroll() ||
      resolveLinkJump() !== null ||
      navRestoreYields() ||
      rawPlaceRef.current !== null ||
      handoffFits(editorHandoffRef.current, rawMarkdownRef.current ?? ''),
    [searchHoldsScroll, resolveLinkJump, navRestoreYields],
  );
  // Defined below, once scrollRenderedToBlock is.
  const landBackgroundJumpRef = useRef<
    (path: string, view: ReadingView, yielded: boolean) => boolean
  >(() => false);
  const landArrival = useCallback(
    (path: string, view: ReadingView, yielded: boolean) =>
      landBackgroundJumpRef.current(path, view, yielded),
    [],
  );
  const captureReadingPosition = useScrollMemory({
    containerRef,
    getBlocks: getViewerBlocks,
    activeFilePath,
    view: readingView,
    rendered: activeBodyShown,
    restoreYields,
    landArrival,
  });
  // The active file renamed (to its new path) or moved to the Trash (null).
  // The commit that shows that saves the place being left: under the new
  // name, so the restore that follows puts the reader where they were rather
  // than at an older saved place, and for a trashed file nowhere. Spent by
  // that one save.
  const leftPathMovedRef = useRef(new Map<string, string | null>());
  const captureLeftPosition = useCallback<CaptureReadingPosition>(
    (path, view) => {
      const moved = leftPathMovedRef.current;
      if (!moved.has(path)) {
        captureReadingPosition(path, view);
        return;
      }
      const to = moved.get(path) ?? null;
      moved.delete(path);
      if (to !== null) captureReadingPosition(to, view);
    },
    [captureReadingPosition],
  );

  // The breadcrumb only floats over a rail-capable view; elsewhere only the
  // headings' own 16px margin applies.
  const headingJumpOffset = railCapable ? HEADING_JUMP_OFFSET : 16;
  // Land a rendered block below the floating section breadcrumb rather than
  // under it: the pill covers the top of the document once scrolled.
  const scrollRenderedToBlock = useCallback(
    (el: Element, behavior: ScrollBehavior) => {
      const container = containerRef.current;
      if (!container) return;
      const top =
        el.getBoundingClientRect().top -
        container.getBoundingClientRect().top +
        container.scrollTop;
      // Below the page notice too, while one covers the page's top.
      const offset = Math.max(headingJumpOffset, pageCoverFor(container));
      if (behavior === 'smooth') smoothScrollTo(container, top - offset);
      else container.scrollTo({ top: Math.max(0, top - offset), behavior });
    },
    [headingJumpOffset],
  );
  // Go to line (Ctrl+G, or `:N` in the palette): the line counts the file as
  // saved, comment markers included, as an agent citing a line does. Offered
  // in either reading view once the body is on screen, not in the diff
  // (readingView null) nor while editing.
  const goToLineAvailable =
    !!activeFilePath && readingView !== null && !editMode && activeBodyShown;
  const lineTotal = useMemo(() => {
    const raw = rawMarkdown ?? '';
    const count = raw.split('\n').length;
    return raw.endsWith('\n') ? count - 1 : count;
  }, [rawMarkdown]);
  const goToLine = useCallback(
    (line: number) => {
      if (readingView === 'raw') {
        // Recorded only once RawView has the row, before it scrolls.
        rawViewRef.current?.goToLine(line, recordNavJump);
        return;
      }
      const blocks = getViewerBlocks();
      if (!blocks) return;
      const el = findLinkJumpBlock(
        blocks,
        { line },
        rawMarkdownRef.current ?? '',
        cleanMarkdownRef.current,
      );
      if (!el) return;
      // A block under a display rule hiding it is nowhere to land (the
      // sanitizer drops `hidden`, so this is a guard, as resolveLinkJump's
      // box check is). A closed <details> hides by no display rule, so a
      // block inside one passes, and is opened below.
      for (let n: Element | null = el; n && n !== blocks; n = n.parentElement) {
        if (getComputedStyle(n).display === 'none') return;
      }
      // Recorded before the <details> open, which moves the text above.
      recordNavJump();
      // A line inside a closed <details> opens it, as a fragment link does.
      for (let d = el.closest('details'); d; d = d.parentElement?.closest('details') ?? null) {
        d.open = true;
      }
      scrollRenderedToBlock(el, 'smooth');
      flashLineJumpTarget(el, containerRef.current);
    },
    [readingView, recordNavJump, getViewerBlocks, scrollRenderedToBlock],
  );
  const paletteGoToLine = useMemo(
    () => (goToLineAvailable ? { total: lineTotal, onGo: goToLine } : null),
    [goToLineAvailable, lineTotal, goToLine],
  );

  // A background-opened tab's first arrival, in the rendered view, lands on
  // the place its link named. Spent either way; in the raw view, or when the
  // restore yields, the tab opens as any other would.
  landBackgroundJumpRef.current = (path, view, yielded) => {
    const target = backgroundLinkJumpsRef.current.get(path);
    if (!target) return false;
    backgroundLinkJumpsRef.current.delete(path);
    if (yielded || view !== 'rendered') return false;
    const blocks = getViewerBlocks();
    if (!blocks) return false;
    const el = findLinkJumpBlock(
      blocks,
      target,
      rawMarkdownRef.current ?? '',
      cleanMarkdownRef.current,
    );
    // A block with no box (inside a closed <details>) is nowhere to land.
    if (!el || el.getClientRects().length === 0) return false;
    scrollRenderedToBlock(el, 'instant');
    return true;
  };

  const editorPastFirstHeading = useCallback(
    (scrollEl: HTMLElement) => liveEditorRef.current?.pastFirstHeading(scrollEl) ?? false,
    [],
  );
  const handleHeadingNavigate = useCallback(
    (id: string) => {
      recordNavJump();
      cancelAnimationFrame(scrollSpyRafRef.current);
      spyDisabledRef.current = true;
      setActiveHeadingId(id);

      if (rawEditing) {
        liveEditorRef.current?.scrollToHeading(id);
        return;
      }

      if (viewMode === 'raw') {
        rawViewRef.current?.scrollToHeading(id);
        return;
      }

      if (editMode) {
        liveEditorRef.current?.scrollToHeading(id, headingJumpOffset);
        return;
      }

      const el = containerRef.current?.querySelector(`#${CSS.escape(id)}`);
      if (el) scrollRenderedToBlock(el, 'smooth');
    },
    [
      setActiveHeadingId,
      viewMode,
      editMode,
      rawEditing,
      headingJumpOffset,
      scrollRenderedToBlock,
      scrollSpyRafRef,
      spyDisabledRef,
      recordNavJump,
    ],
  );

  // A link to a Markdown file opens it in a tab and, when the link names a
  // line (`notes.md:120`, `#L120`) or a heading (`#setup`), lands there once
  // the file is on screen.
  const [pendingLinkJumpToken, setPendingLinkJumpToken] = useState(0);
  const handleLocalLinkClick = useCallback(
    (path: string, target: LocalLinkTarget) => {
      recordNavJump();
      // Any link click replaces a jump still waiting from an earlier one, a
      // Back or Forward still on its way, and a place a background open of
      // this file was keeping for its first visit.
      pendingLinkJumpRef.current = null;
      backgroundLinkJumpsRef.current.delete(path);
      cancelPendingNav();
      if (target.line !== undefined || target.fragment) {
        pendingLinkJumpRef.current = {
          file: path,
          target,
          // Within the document the reader watches it move; arriving in
          // another, an animated scroll from the top would only delay them.
          behavior: path === activeFilePath ? 'smooth' : 'instant',
          until: Date.now() + PENDING_LINK_JUMP_MS,
        };
        setPendingLinkJumpToken((n) => n + 1);
      }
      openTab(path);
    },
    [activeFilePath, openTab, recordNavJump, cancelPendingNav],
  );
  // A middle click or Cmd/Ctrl-click on a link into the document on screen
  // (`#setup`, or this file by name): there is no tab to open behind this one,
  // and the gesture asks to keep the reader's place, so nothing moves and no
  // jump is recorded. The toast says why and how to go there. A link to a
  // heading that is not there gets none: a click on it goes nowhere either.
  const handleSameDocumentLinkInBackground = useCallback(
    (fragment = '') => {
      const blocks = getViewerBlocks();
      // The rendered diff has no heading match: a click there goes by id alone.
      const page = blocks ?? proseRef.current;
      const headed =
        blocks &&
        findLinkJumpBlock(
          blocks,
          { fragment },
          rawMarkdownRef.current ?? '',
          cleanMarkdownRef.current,
        );
      if (page && !isTopFragment(fragment) && !headed && !findFragmentTarget(page, fragment)) {
        return;
      }
      showToast('That link points to this document. Click it to go there.', 'info');
    },
    [getViewerBlocks, showToast],
  );
  // The same link opened in a tab behind this one (a middle click, Cmd/Ctrl-
  // click), as a browser would: the reader stays where they are, so it is no
  // jump for Back. A new tab starts at the place the link names. A tab already
  // open keeps the reader's own place in it.
  const handleLocalLinkOpenInBackground = useCallback(
    (path: string, target: LocalLinkTarget) => {
      const fragment = target.line === undefined ? target.fragment : undefined;
      if (path === activeFilePath) {
        handleSameDocumentLinkInBackground(fragment);
        return;
      }
      const alreadyOpen = tabs.some((t) => t.filePath === path);
      if (!alreadyOpen && (target.line !== undefined || target.fragment)) {
        backgroundLinkJumpsRef.current.set(path, target);
      }
      void openTabInBackground(path).then((loaded) => {
        // A link through a symlink to the document on screen: only the load
        // shows it, and by then no tab came of the click.
        if (loaded && loaded !== path && loaded === activeFilePathRef.current) {
          handleSameDocumentLinkInBackground(fragment);
        }
      });
    },
    [activeFilePath, handleSameDocumentLinkInBackground, openTabInBackground, tabs],
  );
  // A link to a place in the document itself (`#setup`) lands as a link to
  // the file would: below the breadcrumb, by the same heading match. One that
  // match cannot find (a raw-HTML `<a name>` anchor) is scrolled to by the
  // shared handler instead.
  const handleFragmentLinkClick = useCallback(
    (fragment: string): boolean => {
      const blocks = getViewerBlocks();
      if (!activeFilePath || !blocks) return false;
      const el = fragment
        ? findLinkJumpBlock(
            blocks,
            { fragment },
            rawMarkdownRef.current ?? '',
            cleanMarkdownRef.current,
          )
        : null;
      if (!el || el.getClientRects().length === 0) {
        // Left to the shared handler, which scrolls to it as the browser
        // would (a name anchor, a heading in a closed <details>, the top):
        // still a jump to come Back from, when it goes somewhere.
        if (findFragmentTarget(blocks, fragment) || isTopFragment(fragment)) recordNavJump();
        return false;
      }
      handleLocalLinkClick(activeFilePath, { fragment });
      return true;
    },
    [activeFilePath, getViewerBlocks, handleLocalLinkClick, recordNavJump],
  );
  useEffect(() => {
    const pending = pendingLinkJumpRef.current;
    if (!pending) return;
    if (Date.now() > pending.until) {
      pendingLinkJumpRef.current = null;
      return;
    }
    if (activeFilePath !== pending.file) {
      // The reader went elsewhere after the file opened: the jump is theirs
      // no longer, and the file's next visit restores as any other.
      if (pending.arrived) pendingLinkJumpRef.current = null;
      return;
    }
    pending.arrived = true;
    // Wait for the body, and for the rendered view: a link clicked in the
    // diff opens a tab whose first commit may still show the diff.
    if (!activeBodyShown || readingView !== 'rendered') return;
    const el = resolveLinkJump();
    pendingLinkJumpRef.current = null;
    if (el) scrollRenderedToBlock(el, pending.behavior);
  }, [
    pendingLinkJumpToken,
    activeFilePath,
    activeBodyShown,
    readingView,
    html,
    resolveLinkJump,
    scrollRenderedToBlock,
  ]);

  const breadcrumbChain = useMemo(
    () => headingChain(tocHeadings, activeHeadingId),
    [tocHeadings, activeHeadingId],
  );

  // Clear transient state on tab switch
  const prevFilePathRef = useRef(activeFilePath);
  useEffect(() => {
    if (prevFilePathRef.current !== activeFilePath) {
      flushEditorSave();
      prevFilePathRef.current = activeFilePath;
      setActiveCommentId(null);
      setDiffEnabled(false);
      setDiffPending(false);
      // The selection is cleared by useCommentDrafts, and the draft session
      // keeps any draft written on it.
      // The viewer's menu holds a SelectionInfo captured in the document being
      // left. Its items would anchor into the one arriving.
      closeViewerMenu();
    }
  }, [activeFilePath, setDiffEnabled, setActiveCommentId, closeViewerMenu, flushEditorSave]);

  // After the effect above, which clears the active comment of the file left.
  useEffect(() => {
    const pending = pendingJumpRef.current;
    if (!pending) return;
    if (Date.now() > pending.until) {
      pendingJumpRef.current = null;
      return;
    }
    if (activeFilePath !== pending.file) {
      // Seen and left again: the next visit is another one.
      if (pending.arrived) pendingJumpRef.current = null;
      return;
    }
    pending.arrived = true;
    if (!activeTabLoaded) return;
    if ('deck' in pending) {
      pendingJumpRef.current = null;
      enterFocusDeck();
      return;
    }
    if ('firstOpen' in pending) {
      // The first commit may still show the diff, which has nowhere to scroll to.
      if (!activeBodyShown || readingView === null) return;
      pendingJumpRef.current = null;
      const first = orderedComments.find((c) => getEffectiveStatus(c) !== 'resolved');
      if (!first) return;
      // In a list, focus alone would leave the document where it was.
      commentJumpKindRef.current = 'arrival';
      handleSidebarActivate(first.id);
      commentJumpKindRef.current = null;
      requestCommentFocus(first.id);
      return;
    }
    if (!comments.some((c) => c.id === pending.commentId)) return;
    pendingJumpRef.current = null;
    requestCommentFocus(pending.commentId);
  }, [
    pendingJumpToken,
    activeFilePath,
    activeTabLoaded,
    activeBodyShown,
    readingView,
    comments,
    orderedComments,
    requestCommentFocus,
    handleSidebarActivate,
    enterFocusDeck,
  ]);

  // Unsent replies and edits on comment cards, per file (#213). After the
  // tab-switch effect above, so the card whose editor comes back is selected again
  // after a tab switch has cleared the selection. With no surface showing
  // (the drawer closed by the switch, the raw view), one opens to hold it.
  const {
    api: cardDraftsApi,
    setAside: setAsideCardDrafts,
    discardSetAside: discardSetAsideCardDraft,
    keepUnsaved: keepUnsavedCardText,
    renameFile: renameCardDraftsFile,
    forgetFile: forgetCardDraftsFile,
  } = useCardDrafts({
    file: firstLoadInProgress || (error !== null && !rawMarkdown) ? null : activeFilePath,
    comments,
    requestedEditor,
    onEditorBack: (commentId, reveal) => {
      setActiveCommentId(commentId);
      if (reveal && !commentsSurfaceVisible) ensureCommentSurface(commentId);
    },
  });

  // IDs of the replies present in newContent but not in oldContent. Kept
  // separate from the two things done with them (marking unread, stamping a
  // timestamp) so a caller that has already parsed both sides can pass its own
  // result in rather than paying for the parse twice.
  const findArrivingReplies = useCallback(
    (oldContent: string, newContent: string): ReadonlySet<string> => {
      try {
        const { comments: oldComments } = parseComments(oldContent);
        const { comments: newComments } = parseComments(newContent);
        return findNewReplyIds(oldComments, newComments);
      } catch {
        return NO_REPLY_IDS;
      }
    },
    [],
  );

  // Override agent-supplied reply timestamps with the file's mtime. LLM agents
  // can't reliably know "now," so without this they hallucinate timestamps
  // that look like reasonable ISO-8601 strings but are hours stale. Only the
  // replies that just arrived are stamped; the rest keep whatever the file
  // says, which is why an unknown prior state must never reach this.
  const correctReplyTimestamps = useCallback(
    (
      newContent: string,
      arrivingReplyIds: ReadonlySet<string>,
      mtime: number | undefined,
    ): string => {
      if (arrivingReplyIds.size === 0) return newContent;
      try {
        const fallbackIso =
          mtime != null ? new Date(mtime).toISOString() : new Date().toISOString();
        return backfillReplyTimestamps(newContent, arrivingReplyIds, fallbackIso);
      } catch {
        return newContent;
      }
    },
    [],
  );

  // Replies an agent added while the reader was elsewhere. Anchored cards
  // collapse a reply to a one-line summary, so without this the thing the
  // reader handed off for looks identical to a thread they already read.
  const { unreadByPath, markRepliesUnread, markRepliesRead, migrateUnreadPath, forgetUnreadPath } =
    useUnreadReplies();
  migrateUnreadPathRef.current = migrateUnreadPath;

  /**
   * Everything that has to happen to content arriving from disk before it can
   * land in a tab: work out which replies are new, mark them unread against
   * that file, and stamp them with a real timestamp. Three paths take external
   * content (the active tab's watcher, the multiplexed background watcher, and
   * an explicit reload) and all three need the full sequence, so it lives here
   * once instead of being remembered at each call site.
   *
   * `priorLoaded` is the guard that matters: a tab whose first fetch hasn't
   * landed has no prior content to diff against, which would make the file's
   * entire reply history look like it just arrived. That is not only a wrong
   * unread badge, it would restamp every historical reply with the mtime and
   * then save that over the file.
   */
  const applyExternalContent = useCallback(
    (
      path: string,
      priorContent: string,
      content: string,
      mtime: number | undefined,
      opts: { priorLoaded: boolean; arrivingReplyIds?: ReadonlySet<string>; seen?: string },
    ): { content: string; arrivingReplyIds: ReadonlySet<string> } => {
      if (!opts.priorLoaded) return { content, arrivingReplyIds: NO_REPLY_IDS };
      // Agent replies and questions notify from here, the one place all
      // external content passes with a loaded prior to compare against.
      reportAgentFileChange(path, priorContent, opts.seen ?? content);
      const arrivingReplyIds = opts.arrivingReplyIds ?? findArrivingReplies(priorContent, content);
      markRepliesUnread(path, arrivingReplyIds);
      return {
        content: correctReplyTimestamps(content, arrivingReplyIds, mtime),
        arrivingReplyIds,
      };
    },
    [correctReplyTimestamps, findArrivingReplies, markRepliesUnread, reportAgentFileChange],
  );

  const answeredCommentIds = useMemo(() => computeAnsweredCommentIds(comments), [comments]);

  const unreadReplyIds = useMemo(
    () => new Set(activeFilePath ? (unreadByPath[activeFilePath] ?? []) : []),
    [unreadByPath, activeFilePath],
  );

  // Opening a comment is what counts as reading it, in either density. In
  // anchored density that is also what puts the reply text on screen, since
  // activating a card is exactly what drops it out of compact rendering. List
  // density renders every reply in full regardless, and shows no unread
  // treatment at all, so a reply read there stays marked until the reader
  // opens the comment. markRepliesRead returns the previous state when nothing
  // changes, so re-running this on every reparse is free.
  useEffect(() => {
    if (!activeFilePath || !activeCommentId) return;
    const active = comments.find((c) => c.id === activeCommentId);
    if (!active?.replies?.length) return;
    markRepliesRead(
      activeFilePath,
      active.replies.map((reply) => reply.id),
    );
  }, [activeCommentId, activeFilePath, comments, markRepliesRead]);

  /**
   * A newer version of `path` with what the reader did on its comments back in it,
   * where it finished one before they sent that (#531) or came from a copy read
   * before it (#561).
   */
  const { readStored: readHandedOff, noteUndone, isPutRightTwice } = handedOff;
  const reviewSessionsRef = useRef(reviewSessions);
  reviewSessionsRef.current = reviewSessions;
  const keepUnheard = useCallback(
    (path: string, texts: { base: string; mine: string; disk: string }) => {
      const record = readHandedOff(path);
      const isMeant = isPutRightTwice(path, texts.disk);
      return keepUnheardWords({ ...texts, isMeant }, record, (c) =>
        waitsInReview(c, path, reviewSessionsRef.current, record),
      );
    },
    [readHandedOff, isPutRightTwice],
  );
  /**
   * What of `disk` there is to tell the reader who last had `base`: `seen`, without what
   * they deleted since the copy it may come from was read. Nothing when it only puts back
   * what was there before, which can be a thread they deleted, answers and all.
   */
  const readNews = useCallback(
    (path: string, base: string, disk: string) => {
      const kept = keepUnheard(path, { base, mine: base, disk });
      const isBack = (kept?.undone ?? 0) > 0 || wasVersion(readHandedOff(path), disk);
      return { kept, seen: kept?.text ?? disk, isBack };
    },
    [keepUnheard, readHandedOff],
  );
  const saveUnheardRef = useRef<(path: string, kept: KeptWords) => void>(() => {});
  const { note: noteRemovedComments, noteOnDisk: noteCommentsOnDisk } = removedComments;
  /** Whether a comment taken out of the file is still the reader's to put back. */
  const isRemovedUnsent = useCallback(
    (path: string, c: MdComment) =>
      isStillUnsent(c, path, readHandedOff(path), reviewSessionsRef.current),
    [readHandedOff],
  );
  /**
   * What `now`, the text that took the place of the reader's (`mine`), is without that no
   * agent was given (#569): `keep` has it kept, to put back. Answers with what can be, and
   * what to tell of.
   */
  const findRemoved = useCallback(
    (path: string, texts: { base: string; mine: string; now: string }, { keep = true } = {}) => {
      const record = readHandedOff(path);
      const loss = removedUnsent(texts.base, texts.mine, texts.now, record);
      // One a review has queued is kept as well, for when the review is cancelled.
      const back = loss.comments.filter((c) => isRemovedUnsent(path, c));
      const told = back.filter((c) => isNewLoss(c, record));
      if (!keep) return { back, told };
      noteRemovedComments(path, loss);
      for (const comment of told) {
        accRemovedRef.current.set(`${path}\n${comment.id}`, { path, comment });
      }
      return { back, told };
    },
    [isRemovedUnsent, noteRemovedComments, readHandedOff],
  );
  const putRemovedBackRef = useRef<
    (removed: ReadonlyArray<{ path: string; comment: MdComment }>) => void
  >(() => {});
  /**
   * Says what a newer version of `path` changed, and which comments it took out that can be
   * put back. Those stay in the notice while it is up, whatever else is told in it.
   */
  const tellOfChange = useCallback(
    (path: string, change: string, action?: ToastAction) => {
      const active = activeFilePathRef.current;
      const name = path === active ? '' : `${path.split(/[\\/]/).pop()}: `;
      const said = change && name + change;
      const removed = [...accRemovedRef.current.values()].filter(({ path: from, comment }) => {
        if (!isRemovedUnsent(from, comment)) return false;
        // Not one that got back into the file since, or into its tab.
        if (!readRemoved(from).some((r) => r.comment.id === comment.id)) return false;
        const there = commentsIn(fileSync.textOf(from) ?? '').find((c) => c.id === comment.id);
        return !hasWords(there, comment);
      });
      if (removed.length === 0) {
        if (said) showToast(said, 'info', action);
        return;
      }
      const { message, label } = removedMessage(removed, said ? path : active);
      const first = said && (/[.!?]$/.test(said) ? said : `${said}.`);
      showToast([first, message].filter(Boolean).join(' '), 'info', {
        label,
        onClick: () => putRemovedBackRef.current(removed),
        waitsForView: true,
      });
    },
    [fileSync, isRemovedUnsent, readRemoved, showToast],
  );
  /** Per file whose comment work is being put back: the version it was built on. */
  const yieldBaseRef = useRef(new Map<string, string>());
  /**
   * Text from disk replaces a tab's. Only the sync store calls this (see
   * FileSync), once it has decided the tab held nothing of the reader's off
   * disk, so there is no guard here. Comment changes are counted for the
   * toast, arriving replies are stamped and marked unread, and the editor
   * takes the text at once.
   */
  const installFromDisk = useCallback(
    (path: string, version: DiskVersion, prior: string, base?: string) => {
      const { content, mtime } = version;
      const snapshot = getTabSnapshot(path);
      if (!snapshot) return;
      // The store calls this from inside an event, so the active tab is read
      // live rather than from this render.
      const isActiveTab = path === activeFilePathRef.current;
      // The text being replaced, as the store held it: the render may not
      // have caught up (the tab's ref and snapshot lag a load that just
      // landed), and a stale baseline would make old replies look new.
      //
      // While the reader's own unsaved comment work is being made again on
      // this version (yieldCommentsToDisk), the last version it was built on
      // stands in: against the reader's text, a reply they deleted would look
      // newly arrived (and be stamped anew), and a comment they reopened
      // newly resolved.
      const priorContent = yieldBaseRef.current.get(path) ?? prior;
      // An open menu holds a selection captured in the text being replaced, so
      // it would act on words that may have moved or gone (#87). A tab switch
      // closes it for the same reason.
      if (isActiveTab && content !== prior) closeViewerMenu();
      // Every tab the store installs into has loaded once (a first load
      // starts its record), so a reload's spinner is no reason to treat the
      // text on screen as unknown: arriving replies are still found against it.
      const priorLoaded = !snapshot.isLoading || snapshot.lastSaved != null;

      // Detect comment changes before updating so we can show toast/diff hints.
      let cleanContentChanged = false;
      let arrivingReplyIds: ReadonlySet<string> = NO_REPLY_IDS;
      let kept: KeptWords | null = null;
      let seen = content;
      let isBack = false;
      /** Taken out with no agent given them. */
      let removed: readonly MdComment[] = [];
      /** What the toast says of the rest. */
      let counted = '';
      try {
        // What was saved: unsaved words go with the rest the reader chose to drop.
        const from = base ?? priorContent;
        const news = readNews(path, from, content);
        ({ seen, isBack } = news);
        if (isBack) noteUndone(path, from, content);
        // Without a base, what puts their comment work back sees to these.
        if (base !== undefined) kept = news.kept;
        noteCommentsOnDisk(path, content);
        if (priorLoaded) {
          // Without one, it is not known yet what comes back: they are only not counted here.
          const texts = { base: from, mine: base ?? prior, now: kept?.text ?? content };
          removed = findRemoved(path, texts, { keep: base !== undefined }).told;
        }
        const { comments: oldComments, cleanMarkdown: oldClean } = parseComments(priorContent);
        const { comments: newComments, cleanMarkdown: newClean } = parseComments(seen);
        cleanContentChanged = oldClean !== newClean;
        const newById = new Map(newComments.map((c) => [c.id, c]));

        let deletedCount = 0;
        let resolvedCount = 0;
        for (const oldC of oldComments) {
          const newC = newById.get(oldC.id);
          if (!newC) {
            if (!removed.some((c) => c.id === oldC.id)) deletedCount++;
            continue;
          }
          // Either mode: an agent session started with resolve on can
          // resolve a comment while this reader has the workflow off.
          if (getEffectiveStatus(oldC) === 'open' && getEffectiveStatus(newC) === 'resolved') {
            resolvedCount++;
          }
        }
        // Computed once and handed to applyExternalContent below, which would
        // otherwise re-parse both sides of the same comparison.
        arrivingReplyIds =
          priorLoaded && !isBack ? findNewReplyIds(oldComments, newComments) : NO_REPLY_IDS;

        // No toast for a file the reader isn't looking at, and none for a tab
        // whose content hasn't loaded yet, where every count would be the
        // file's whole history rather than what just changed.
        const ownDeckSend = Date.now() - deckSentAtRef.current < DECK_SEND_ECHO_MS;
        if (isActiveTab && priorLoaded && !ownDeckSend) {
          // Accumulate across rapid events so the toast coalesces
          accResolvedRef.current += resolvedCount;
          accDeletedRef.current += deletedCount;
          accRepliesRef.current += arrivingReplyIds.size;

          const r = accResolvedRef.current;
          const d = accDeletedRef.current;
          const rp = accRepliesRef.current;
          if (r > 0 || d > 0 || rp > 0) {
            const parts: string[] = [];
            if (r > 0) parts.push(`${r} resolved`);
            if (d > 0) parts.push(`${d} addressed`);
            if (rp > 0) parts.push(`${rp} ${rp > 1 ? 'replies' : 'reply'} added`);
            counted = `${parts.join(', ')} externally`;
          }
        }
      } catch {
        // Ignore parse errors — still update the content
      }

      const taken = kept?.text ?? content;
      const { content: nextContent } = applyExternalContent(path, priorContent, taken, mtime, {
        priorLoaded: priorLoaded && !isBack,
        arrivingReplyIds,
        seen,
      });
      if (removed.length > 0) unreadLossRef.current = { path, text: nextContent };
      const message = [...keptWordsMessages(kept), counted].filter(Boolean).join(' ');
      if (message || (base !== undefined && removed.length > 0)) {
        const diffAction =
          isActiveTab && cleanContentChanged && currentSnapshotRef.current != null
            ? {
                label: 'View diff',
                // Stay in whatever view the user is in — diff overlay
                // works in both raw and rendered now.
                onClick: () => {
                  setDiffEnabled(true);
                  setDiffPending(false);
                },
              }
            : undefined;
        tellOfChange(path, message, diffAction);
      }

      // Into the editor now, not on the next render: a keystroke landing in
      // between would be typed into the old text. Typing still waiting to
      // reach the tab is older than this text (it is already on disk, or the
      // store would have held this change), so it is dropped.
      if (isActiveTab) {
        discardPendingEditorSave();
        rawMarkdownRef.current = nextContent;
        if (editMode) liveEditorRef.current?.syncText(nextContent);
      }
      updateTab(path, {
        rawMarkdown: nextContent,
        ...(mtime != null ? { mtime } : {}),
        dirty: false,
        // A load error with a time is cleared only by a read begun after it
        // (useTabs.observeDisk): this version may come from an older read.
        ...(snapshot.errorAt === undefined ? { error: null } : {}),
        lastSaved: snapshot.lastSaved ?? new Date(),
      });

      // Persist the corrected timestamps back to disk so reloads see the right
      // values.
      if (kept) {
        const ids = new Set(kept.opened.map((c) => c.id));
        const opened = parseComments(nextContent).comments.filter((c) => ids.has(c.id));
        saveUnheardRef.current(path, { ...kept, text: nextContent, opened });
      }
      if (taken === content && nextContent !== content) scheduleBackfillWrite(path, nextContent);

      // Flag the diff button when content changed and a snapshot exists
      if (isActiveTab && cleanContentChanged && currentSnapshotRef.current != null) {
        setDiffPending(true);
      }
    },
    [
      applyExternalContent,
      closeViewerMenu,
      discardPendingEditorSave,
      editMode,
      findRemoved,
      getTabSnapshot,
      noteCommentsOnDisk,
      noteUndone,
      readNews,
      scheduleBackfillWrite,
      setDiffEnabled,
      tellOfChange,
      updateTab,
    ],
  );
  diskInstallRef.current = installFromDisk;
  // A change on disk held beside the reader's edits: the tab keeps them, the
  // notice offers both. An agent's reply in it still notifies (#244).
  //
  // When all the reader changed is comment work, nothing of theirs has to go
  // over the newer version, and offering to (Keep my edits) would write an
  // older copy of the prose over someone else's: the new version is taken in
  // at once instead and the comment work is made again on it. A new comment
  // comes back as its draft, and the words of a reply whose comment is gone
  // are kept aside like an unsent one's.
  diskHoldRef.current = (path, version) => {
    const snapshot = getTabSnapshot(path);
    if (!snapshot || snapshot.isLoading || isGone(version)) return;
    // Against the version the edits are built on: what the reader deleted since
    // would look new.
    const work = heldCommentWork(path);
    const known =
      work?.base ?? fileSync.baseTextOf(path) ?? fileSync.textOf(path) ?? snapshot.rawMarkdown;
    const { seen, isBack } = readNews(path, known, version.content);
    if (!isBack) reportAgentFileChange(path, known, seen);
    if (work) queueMicrotask(() => void yieldCommentsToDiskRef.current(path));
  };
  /** Saves them: the reader's words, so not dropped for a newer version. */
  saveUnheardRef.current = (path, kept) => {
    noteOpenedAgain(path, kept);
    if (hasPutBack(kept)) saveFileAt(path, kept.text, { delay: BACKFILL_WRITE_DELAY_MS });
  };
  /** Whether to save them, and not at once, so the agent can finish a batch first. */
  function hasPutBack(kept: KeptWords | null): boolean {
    return kept !== null && kept.opened.length + kept.restored > 0;
  }
  function noteOpenedAgain(path: string, kept: KeptWords): void {
    if (kept.opened.length > 0) handedOff.noteOpenedAgain(path, kept.opened);
    // No place left for the marker: the words stay as an unsaved edit does.
    if (kept.lost.length === 0) return;
    const { comments: there } = parseComments(kept.text);
    for (const c of kept.lost) {
      const target = { mode: 'comment-edit', commentId: c.id } as const;
      keepUnsavedCardText(path, target, readersWords(c), '', there);
    }
  }
  const putCommentWorkBackRef = useRef<
    (
      path: string,
      replaced: ReplacedText,
      disk: string,
      drafted: ReadonlySet<string>,
    ) => () => boolean
  >(() => () => false);
  yieldCommentsToDiskRef.current = (path) => {
    const running = yieldingRef.current.get(path) ?? yieldCommentsToDisk(path);
    yieldingRef.current.set(path, running);
    return running;
  };
  /** Whether the file came to hold all the reader had changed. */
  async function yieldCommentsToDisk(path: string): Promise<boolean> {
    try {
      // A newer version can come in while one is being taken: it is held in
      // its place, and taken the same way while the change is still comments.
      for (let tries = 0; tries < 3; tries++) {
        // A write still out can land, and then it is what the rest of the
        // reader's work is built on.
        await fileSync.whenIdle(path);
        const work = heldCommentWork(path);
        if (!work) return !fileSync.heldOf(path);
        // Only a comment posted from the comment box has a draft that outlives
        // its refused save; one put back by an undo, say, has none.
        const drafts = new Map(draftStore.draftsFor(path).map((d) => [d.commentId, d.id]));
        const drafted = new Set(drafts.keys());
        const comingBack = carryCommentWork(work.base, work.local, work.disk, (id) =>
          drafted.has(id),
        ).added.map((c) => drafts.get(c.id)!);
        // Only the active file's yield touches the one pending re-anchor: a
        // background tab's must not clear the active tab's while it waits.
        if (path === activeFilePathRef.current) {
          reanchorRef.current =
            comingBack.length > 0
              ? {
                  path,
                  oldPage: readActivePageText(),
                  oldDocHash: draftDocHashRef.current,
                  // By draft id: one reworded as it comes back (showCarriedWork)
                  // has another comment id by then.
                  draftIds: new Set(comingBack),
                }
              : null;
        }
        yieldBaseRef.current.set(path, work.base);
        let whole = false;
        const result = await takeDisk(path, work.key, (replaced, disk) => {
          const putBack = putCommentWorkBackRef.current(path, replaced, disk, drafted);
          return () => void (whole = putBack());
        }).finally(() => yieldBaseRef.current.delete(path));
        if (result === 'installed') return whole;
        if (reanchorRef.current?.path === path) reanchorRef.current = null;
        if (result === 'read-failed' || result === 'save-failed') {
          showToast("Couldn't read the file on disk. Use the file on disk to try again.", 'error');
          return false;
        }
        // A newer version or more of the reader's edits came in meanwhile:
        // taken the same way while all the reader changed is still comments.
      }
      return false;
    } finally {
      yieldingRef.current.delete(path);
    }
  }
  /**
   * Works out the reader's comment work on `disk`, the version of `path` about
   * to take the place of theirs, and returns what puts it there and saves it.
   * Through a ref: the read it waited for can outlast this render, and Edit
   * mode can be entered meanwhile.
   */
  putCommentWorkBackRef.current = (path, { base: over, unheard, local }, disk, drafted) => {
    const base = builtOn(over, unheard, disk);
    const onto = (text: string) => {
      const kept = keepUnheard(path, { base, mine: local, disk: text });
      const open = kept?.text ?? text;
      return { kept, work: carryCommentWork(base, local, open, (id) => drafted.has(id)) };
    };
    const carried = onto(disk);
    return () => {
      // The install can have put right the time of a reply that came with it.
      const now = fileSync.textOf(path) ?? disk;
      const { kept, work } = now === disk ? carried : onto(now);
      if (kept) noteOpenedAgain(path, kept);
      const removed = findRemoved(path, { base, mine: local, now: work.text });
      return showCarriedWork(path, work, work.text !== now, base === local, kept, removed);
    };
  };
  /** Says whether all of it went back into the file. */
  function showCarriedWork(
    path: string,
    carried: CarriedCommentWork,
    toSave: boolean,
    unchanged: boolean,
    kept: KeptWords | null,
    removed: ReturnType<typeof findRemoved>,
  ): boolean {
    if (removed.told.length > 0) unreadLossRef.current = { path, text: carried.text };
    const told = keptWordsMessages(kept);
    // As for what a plain install puts back: not between two writes of the agent's.
    const delay = hasPutBack(kept) ? BACKFILL_WRITE_DELAY_MS : undefined;
    if (toSave) replaceTabText(path, carried.text, delay);
    // Words on a comment that can be put back are kept with it.
    const stranded = carried.stranded.filter(
      ({ target }) => !removed.back.some((c) => c.id === target.commentId),
    );
    if (stranded.length > 0) {
      const { comments: there } = parseComments(carried.text);
      for (const { target, text, base: was } of stranded) {
        keepUnsavedCardText(path, target, text, was, there);
      }
    }
    // Reworded or replied to since it was posted: its draft still holds what
    // was posted.
    for (const c of carried.added) {
      const draft = draftStore.draftsFor(path).find((d) => d.commentId === c.id);
      const text = wordsOf(c);
      if (draft && text !== '' && draft.text.trim() !== text) {
        draftStore.upsert({ ...draft, text }, { immediate: true });
      }
    }
    const message = [
      ...told,
      commentYieldMessage({
        unchanged: unchanged && told.length + removed.told.length === 0,
        drafts: carried.added.length,
        stranded,
        keptDeletes: carried.keptDeletes,
        dropped: carried.dropped,
      }),
    ]
      .filter(Boolean)
      .join(' ');
    if (message || removed.told.length > 0) tellOfChange(path, message);
    const { added, keptDeletes, dropped } = carried;
    const isWhole = added.length + carried.stranded.length + keptDeletes + dropped === 0;
    if (!isWhole) leftOutRef.current.set(path, (leftOutRef.current.get(path) ?? 0) + 1);
    return isWhole;
  }
  /** Has the tab hold `text`, in its editor as well, and saves it. */
  function replaceTabText(path: string, text: string, delay?: number): void {
    if (path === activeFilePathRef.current) {
      discardPendingEditorSave();
      rawMarkdownRef.current = text;
      liveEditorRef.current?.syncText(text);
    }
    updateTab(path, { rawMarkdown: text });
    saveFileAt(path, text, { delay });
  }
  putRemovedBackRef.current = (asked) => {
    // Read: what became of them takes the notice's place.
    accRemovedRef.current.clear();
    // As they are by now: another window can have added words to one, or put it back, and
    // a review can say late that its agent was given one.
    const back: { path: string; comment: MdComment }[] = [];
    const removed = asked.flatMap(({ path, comment: { id } }) => {
      const kept = readRemoved(path).find((r) => r.comment.id === id);
      if (kept) return isRemovedUnsent(path, kept.comment) ? [{ path, comment: kept.comment }] : [];
      const there = commentsIn(fileSync.textOf(path) ?? '').find((c) => c.id === id);
      if (there) back.push({ path, comment: there });
      return [];
    });
    if (removed.length + back.length === 0) {
      showToast('It was handed off or deleted since, so it stays out.', 'info');
      return;
    }
    let left = 0;
    const closed = new Set<string>();
    for (const path of new Set(removed.map((r) => r.path))) {
      const raw = getTabSnapshot(path) && fileSync.textOf(path);
      if (raw === undefined) {
        closed.add(path);
        continue;
      }
      let text = raw;
      for (const r of removed.filter((x) => x.path === path)) {
        const next = removedComments.putBack(path, r.comment.id, text);
        if (next === null) {
          left++;
          continue;
        }
        text = next;
        back.push(r);
      }
      if (text !== raw) replaceTabText(path, text);
    }
    const [closedPath] = closed;
    const messages = [
      back.length === 1 && 'The comment is back.',
      back.length > 1 && `${back.length} comments are back.`,
      left > 0 && "Couldn't find a place in the file. Look under Removed comments to try again.",
      closedPath && `Open ${getPathBasename(closedPath)} to put its comments back.`,
    ].filter(Boolean);
    const [one] = back;
    const show =
      back.length === 1 && one.path === activeFilePathRef.current
        ? {
            label: 'Show',
            onClick: () => {
              if (one.path !== activeFilePathRef.current) return;
              setActiveModal((m) => (m === 'removedComments' ? null : m));
              requestCommentFocus(one.comment.id, 'jump');
            },
          }
        : undefined;
    showToast(messages.join(' '), left + closed.size > 0 ? 'error' : 'info', show);
  };
  heldCommentWorkRef.current = heldCommentWork;
  /** The held version and the reader's text, when all they changed is comment work. */
  function heldCommentWork(path: string) {
    const held = fileSync.heldOf(path);
    if (!held || isGone(held)) return null;
    const over = fileSync.baseTextOf(path);
    const local = fileSync.textOf(path);
    if (over === undefined || local === undefined) return null;
    const base = builtOn(over, fileSync.unheardOf(path), held.content);
    if (base !== local && !isCommentOnlyChange(base, local)) return null;
    return { key: heldKey(held), base, local, disk: held.content };
  }
  // Also from here, not only the hold: a hold that came while the tab was
  // loading, or edits taken back to the base since, leave nothing to keep.
  const activeHeldKey = activeHeld ? heldKey(activeHeld) : null;
  const yieldIfCommentWorkRef = useRef(() => {});
  yieldIfCommentWorkRef.current = () => {
    const path = activeFilePathRef.current;
    if (path && heldCommentWork(path)) void yieldCommentsToDiskRef.current(path);
  };
  // Keyed on the store's text, not the tab's: typing reaches the store only
  // when its debounce sends it, and that is when an undo back to the base
  // leaves nothing to keep.
  const activeSyncText = activeFilePath ? fileSync.textOf(activeFilePath) : undefined;
  useEffect(() => {
    if (activeHeldKey) yieldIfCommentWorkRef.current();
  }, [activeFilePath, activeHeldKey, activeSyncText]);

  // The watcher's last "gone" frame for a file, dropped while a rename or
  // trash of it was out. An action that ends without moving the file
  // replays it (resyncAfterFileAction): the file may really have gone, by
  // some other hand, while the action was out.
  const suppressedGoneRef = useRef(new Map<string, { gone: GoneVersion; asked: Mark }>());
  // A frame carries no read start, so it cannot clear a failed reload: it may
  // predate the failure. It does say the server reads the file again, so it
  // starts one read of our own, which can. One at a time per file: a frame that
  // comes meanwhile is noted here, and has the file read once more if the
  // notice is still up after it.
  const verifyingRef = useRef(new Map<string, { again: boolean }>());
  const readIntoSyncRef = useRef<(path: string) => Promise<unknown>>(async () => {});
  const failedToReload = useCallback(
    (path: string) => {
      const tab = getTabSnapshot(path);
      return !!tab && isReloadError(tab) && tab.errorAt !== undefined;
    },
    [getTabSnapshot],
  );
  const verifyReadable = useCallback(
    async (path: string) => {
      const state = { again: true };
      verifyingRef.current.set(path, state);
      while (state.again && failedToReload(path)) {
        state.again = false;
        await readIntoSyncRef.current(path).catch(() => {});
      }
      verifyingRef.current.delete(path);
    },
    [failedToReload],
  );
  // A watcher frame: a version of the file for the store to place.
  const onWatchedChange = useCallback(
    (event: WatchedChange) => {
      // Mid rename or trash: the frame is about the action, not the reader's
      // file. A file seen again is not gone.
      if (pendingFileActionsRef.current.has(event.path)) {
        suppressedGoneRef.current.delete(event.path);
        return;
      }
      const version = versionOf(event);
      if (!version) return;
      observeDisk(event.path, version, event.asked);
      if (!failedToReload(event.path)) return;
      const verifying = verifyingRef.current.get(event.path);
      if (verifying) verifying.again = true;
      else void verifyReadable(event.path);
    },
    [failedToReload, observeDisk, verifyReadable],
  );
  // A read of the file for the store to place: after a watcher (re)connects,
  // since a change made before it was listening is never sent, and when the
  // reader comes back to the window. Ordered by the server's stamps, so a
  // read answering late never lands over newer text.
  const readIntoSync = useCallback(
    (path: string, signal?: AbortSignal) => {
      // Its start goes with the answer: a read that began after a load error
      // and got the file clears that error (see useTabs.observeDisk).
      let startedAt = performance.now();
      let asked = fileSync.mark();
      const onSend = () => {
        startedAt = performance.now();
        asked = fileSync.mark();
      };
      return readVersion(path, onSend, signal).then((version) => {
        if (version && !signal?.aborted) observeDisk(path, version, asked, startedAt);
        return version;
      });
    },
    [fileSync, observeDisk, readVersion],
  );
  readIntoSyncRef.current = readIntoSync;
  // The watcher found the file missing: a sighting of the deletion.
  const onWatchedGone = useCallback(
    (event: WatchedNotice) => {
      // The old name going away is the rename or the trash itself: the tab
      // must not show the file as deleted while the action is out. A path
      // with no tab goes on to the store, which only notes the sighting.
      const gone: GoneVersion = { gone: true, seq: event.seq, boot: event.boot };
      if (pendingFileActionsRef.current.has(event.path)) {
        suppressedGoneRef.current.set(event.path, { gone, asked: event.asked });
        return;
      }
      observeDisk(event.path, gone, event.asked);
    },
    [observeDisk],
  );
  /** Has the tab take in its file as it is now, or load it when it never did. */
  const readTabAgain = useCallback(
    async (path: string) => {
      if (pendingFileActionsRef.current.has(path)) return;
      const tab = getTabSnapshot(path);
      // Its folder was allowed again, in another window.
      if (tab?.errorKind === 'access-denied') await retryAccessDenied(path).then(rereadDrafts);
      // It never loaded: the file is there now, or its drive works again.
      else if (tab?.error && !tab.lastSaved) await retryLoad(path).then(rereadDrafts);
      else await readIntoSync(path);
    },
    [getTabSnapshot, readIntoSync, rereadDrafts, retryAccessDenied, retryLoad],
  );
  const onWatcherConnected = useCallback(
    async (path: string) => {
      await readTabAgain(path).catch(() => {});
      // Edits its drive would not take. Not beside a version from disk: those wait
      // for the reader's choice.
      const unsaved = getSaveFailure(path);
      if (unsaved && !unsaved.held && isDriveError(unsaved.message)) retrySave(path);
    },
    [getSaveFailure, readTabAgain, retrySave],
  );

  // Keep my edits / Use the file on disk act on the version the notice
  // showed when it was clicked: one replaced since by a newer change does
  // nothing, and the notice then shows the newer one.
  const shownHeldKey = activeHeld ? heldKey(activeHeld) : activeGoneOnDisk ? 'gone' : null;
  const keepEditsOverDisk = useCallback(() => {
    const path = activeFilePathRef.current;
    if (!path || !shownHeldKey) return;
    flushEditorSave();
    // The notice may predate the typing just sent: edits undone back to the
    // base, or only comment work left, have no prose to keep, and keeping
    // them would write an older copy over the version on disk.
    if (heldCommentWorkRef.current(path)) {
      void yieldCommentsToDiskRef.current(path);
      return;
    }
    fileSync.keepMine(path, shownHeldKey);
  }, [fileSync, flushEditorSave, shownHeldKey]);

  const takeDiskOverEdits = useCallback(async () => {
    const path = activeFilePathRef.current;
    if (!path || !shownHeldKey) return;
    if (heldCommentWorkRef.current(path)) {
      void yieldCommentsToDiskRef.current(path);
      return;
    }
    const result = await takeDisk(path, shownHeldKey);
    if (result === 'read-failed') {
      showToast("Couldn't read the file on disk. Your edits are kept.", 'error');
    }
  }, [shownHeldKey, showToast, takeDisk]);

  // Discard and close / Close tab on a deleted file's notice: the button is
  // the confirmation, so the unsaved-changes dialog does not ask again. Only
  // while the file is still gone: one that came back meanwhile shows its own
  // notice, and its edits are not dropped for a choice made about a deletion.
  const discardDeletedFile = useCallback(() => {
    const path = activeFilePathRef.current;
    if (!path || !fileSync.isGoneOnDisk(path)) return;
    discardPendingEditorSave();
    closeTabDirect(path);
  }, [closeTabDirect, discardPendingEditorSave, fileSync]);

  // Reload file from the palette: the reader asked for the disk's text, so
  // edits not on disk give way to it (typing made while the read is out is
  // kept, with the read held beside it).
  const reloadFromDisk = reloadFile;

  // Every open tab's file, the active one and those behind it, on one watch
  // stream, so background tabs stay fresh during handoff without a second
  // connection (#363). With agent notifications on, it stays connected while
  // the window is hidden: that is when the agent's replies need noticing. The
  // connection limit it otherwise closes for is a browser's, across its tabs;
  // the desktop app has one window.
  const watchedPaths = useMemo(
    () => [...tabs.map((t) => t.filePath), activeFilePath].filter((p): p is string => !!p),
    [tabs, activeFilePath],
  );
  const markDiskAsk = useCallback(() => fileSync.mark(), [fileSync]);
  useFileWatcher({
    filePaths: watchedPaths,
    onChange: onWatchedChange,
    mark: markDiskAsk,
    onConnected: onWatcherConnected,
    onGone: onWatchedGone,
    onTooLarge: noteTooLarge,
    onRefused: noteRefused,
    keepWhileHidden: agentNotificationsOn,
    // The server leaves a file it refused out of the stream, and a grant
    // reloads that file under the same path, which leaves the set unchanged.
    resubscribe: folderPickNonce + rewatchNonce,
  });

  /**
   * Reads the active file and hands it to the store, the way a watcher event
   * would. The watcher can miss a change without anyone noticing (its
   * connection closed while the page was hidden, or it went deaf), so the
   * page also checks at the moments the reader comes back to it: the page
   * becoming visible, and the window gaining focus. The second matters in the
   * desktop app, where the connection stays open while the window is hidden
   * and the hand-off flow is "paste into the terminal, come back". The read
   * also lets the server repair a watcher that lost the file.
   *
   * One read at a time: a newer one aborts the older, so coming back to a
   * hidden window (visible, then focused) reads once. Returns the controller,
   * so a caller can abort the read when it moves on. `reloadOnError` falls
   * back to a reload when the read fails; only the return from hidden asks
   * for it, so a server that is down does not reload on every click.
   */
  const catchUpRef = useRef<AbortController | null>(null);
  const catchUpWithDisk = useCallback(
    (
      path: string,
      { reloadOnError = false }: { reloadOnError?: boolean } = {},
    ): AbortController => {
      catchUpRef.current?.abort();
      const controller = new AbortController();
      catchUpRef.current = controller;
      readIntoSync(path, controller.signal).catch((err) => {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        // Network error: fall back to a silent reload, unless that would
        // replace edits the tab could not save.
        if (reloadOnError && !fileSync.isDirty(path)) reloadFile();
      });
      return controller;
    },
    [fileSync, readIntoSync, reloadFile],
  );

  // When the browser tab becomes visible again, catch up on what changed
  // while SSE was disconnected; the toast and unread marks come with it.
  const wasHiddenRef = useRef(false);
  useEffect(() => {
    if (!pageVisible) {
      wasHiddenRef.current = true;
      return;
    }
    if (wasHiddenRef.current && activeFilePath) {
      wasHiddenRef.current = false;
      const controller = catchUpWithDisk(activeFilePath, { reloadOnError: true });
      return () => controller.abort();
    }
  }, [pageVisible, activeFilePath, catchUpWithDisk]);

  // And when the reader switches tabs. The one stream for all tabs stays open
  // across a switch, where the active tab's own stream used to reconnect,
  // which read the file and had the server check its watcher (#363). The
  // read does both, for a background file whose watcher lost it. Read as a
  // reconnect would, so switching away again does not cancel it: the file is
  // still open, and a read answering late never lands over newer text.
  const switchedFromRef = useRef<string | null>(null);
  useEffect(() => {
    const from = switchedFromRef.current;
    switchedFromRef.current = activeFilePath;
    if (!from || !activeFilePath || from === activeFilePath) return;
    readTabAgain(activeFilePath).catch(() => {});
  }, [activeFilePath, readTabAgain]);

  // And when the window gains focus.
  useEffect(() => {
    if (!activeFilePath) return;
    let inFlight: AbortController | null = null;
    const onFocus = () => {
      if (document.visibilityState !== 'visible') return;
      inFlight = catchUpWithDisk(activeFilePath);
    };
    window.addEventListener('focus', onFocus);
    return () => {
      window.removeEventListener('focus', onFocus);
      inFlight?.abort();
    };
  }, [activeFilePath, catchUpWithDisk]);

  // Fetch the server's homeDir on mount so the trust prompt can show paths
  // in tilde-shortened form. Independent of the initial-file effect below
  // because that one short-circuits on URL params and we still want homeDir.
  useEffect(() => {
    let cancelled = false;
    fetch('/api/config')
      .then((r) => (r.ok ? readJsonResponse<{ homeDir?: string }>(r) : null))
      .then((data) => {
        if (cancelled || !data) return;
        if (typeof data.homeDir === 'string') {
          setHomeDir(data.homeDir);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  // Open the tabs referenced by a review session, activating the one the
  // reader had open before a reload (the first file on a first visit). Shared
  // by the ?review boot effect below and the desktop shell's __mdrOpenTarget
  // hook. The session itself is discovered via useReviewSession's poll either
  // way; this just makes sure the relevant tabs are open. Only the boot open
  // (`boot`) marks the URL's review as opened and ends the boot wait: a review
  // the shell opens later is not the one in the URL.
  const reviewTabsOpenedRef = useRef(false);
  // The URL review's files as the boot open fetched them, so its active tab
  // can be remembered before the first sessions poll answers.
  const bootReviewFilesRef = useRef<readonly string[]>([]);
  const openReviewSessionTabs = useCallback(
    async (
      reviewId: string,
      {
        boot = false,
        isCancelled = () => false,
      }: { boot?: boolean; isCancelled?: () => boolean } = {},
    ) => {
      try {
        const res = await fetch(`/api/review-sessions/${encodeURIComponent(reviewId)}`);
        if (!res.ok) return;
        const session = (await res.json()) as { filePaths: string[] };
        if (isCancelled()) return;
        // Same shape as the session restore above: the target opens via
        // openTab (which activates it) at its own position, and background
        // opens never steal activation, so both the order and the active tab are kept.
        const activeTarget = pickActiveTab(session.filePaths, loadActiveTab(reviewId));
        for (const path of session.filePaths) {
          if (path === activeTarget) {
            openTab(path);
          } else {
            openTabInBackground(path);
          }
        }
        if (boot) {
          bootReviewFilesRef.current = session.filePaths;
          reviewTabsOpenedRef.current = true;
        }
        // The explorer starts beside the document that opens, which a reload
        // can make a file other than the first.
        if (activeTarget) {
          const parent = getParentDir(activeTarget);
          if (parent) setExplorerDir(parent);
        }
      } catch {
        /* ignore */
      } finally {
        if (boot && !isCancelled()) setReviewTargetKnown(true);
      }
    },
    [openTab, openTabInBackground, setExplorerDir],
  );

  // Open files referenced by ?review=<sessionId> in URL on first load.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const reviewId = params.get('review');
    if (!reviewId) return;
    let cancelled = false;
    void openReviewSessionTabs(reviewId, { boot: true, isCancelled: () => cancelled });
    return () => {
      cancelled = true;
    };
  }, [openReviewSessionTabs]);

  // Remember the active document for a reload of this review. Only once the
  // review's own tabs are open: until then activeFilePath can be a file the
  // CLI or config opened, which would overwrite the reader's choice. And only
  // a document of this review: a file opened beside it (another review the
  // desktop app opened in place, say) would replace the reader's choice with
  // one a reload ignores.
  useEffect(() => {
    if (!activeFilePath || !reviewTabsOpenedRef.current) return;
    const reviewId = new URLSearchParams(window.location.search).get('review');
    if (!reviewId) return;
    // The polled session also knows files added to the review since boot.
    const session = reviewSessions.find((s) => s.id === reviewId);
    if (
      bootReviewFilesRef.current.includes(activeFilePath) ||
      session?.filePaths.includes(activeFilePath)
    ) {
      saveActiveTab(reviewId, activeFilePath);
    }
  }, [activeFilePath, reviewSessions]);

  // Load initial file/dir from URL params, CLI arg, or restored session
  const initialLoadRef = useRef(false);
  useEffect(() => {
    if (initialLoadRef.current) return;
    initialLoadRef.current = true;
    const params = new URLSearchParams(window.location.search);
    const urlFile = params.get('file');
    const urlDir = params.get('dir');

    if (urlFile) {
      openTab(urlFile);
      addRecentFile(urlFile);
      // Also point the explorer at the file's parent dir so the user can
      // browse siblings, rather than falling back to the server's cwd.
      const parent = getParentDir(urlFile);
      if (parent) setExplorerDir(parent);
      setInitialTargetKnown(true);
      replaceAppUrl(window.location.pathname);
      return;
    }
    if (urlDir) {
      setExplorerDir(urlDir);
      setExplorerVisible(true);
      setInitialTargetKnown(true);
      replaceAppUrl(window.location.pathname);
      return;
    }
    if (savedSession && savedSession.openTabs.length > 0) {
      setInitialTargetKnown(true);
      return;
    }
    fetch('/api/config')
      .then((r) => {
        if (!r.ok) throw new Error();
        return readJsonResponse<{ initialFile?: string; initialDir?: string }>(r);
      })
      .then((data) => {
        if (!data) return;
        if (data.initialFile) {
          openTab(data.initialFile);
          // Same as the urlFile path: point the explorer at the file's
          // parent dir so siblings are browsable.
          const parent = getParentDir(data.initialFile);
          if (parent) setExplorerDir(parent);
        }
        if (data.initialDir) {
          setExplorerDir(data.initialDir);
          setExplorerVisible(true);
        }
      })
      .catch(() => {})
      .finally(() => setInitialTargetKnown(true));
  }, [openTab, addRecentFile, setExplorerVisible, savedSession, setExplorerDir]);

  // Opening a file is a jump for Back, wherever the reader asked for it (the
  // file opener, recent files, the explorer, `mdr foo.md`, an mdr:// link);
  // not a click on a tab already open, nor a tab an agent adds.
  const recordFileOpen = useCallback((path: string) => {
    if (path !== activeFilePathRef.current) recordNavJumpRef.current();
  }, []);

  const handleOpenFile = useCallback(
    (path: string) => {
      if (path.trim()) {
        recordFileOpen(path.trim());
        openTab(path.trim());
        addRecentFile(path.trim());
      }
    },
    [openTab, addRecentFile, recordFileOpen],
  );

  // The desktop shell's open entry point: it evals a call to this instead of
  // navigating, so an `mdr foo.md` while the app is open adds a tab in place,
  // with no reload and the open tabs kept. A file open mirrors the ?file boot
  // path (the explorer moves to the file's folder); a folder open shows that
  // folder in the explorer, switching to it and leaving focus mode.
  useEffect(() => {
    const openTarget: NonNullable<typeof window.__mdrOpenTarget> = (target) => {
      if ('file' in target) {
        recordFileOpen(target.file);
        openTab(target.file);
        addRecentFile(target.file);
        const parent = getParentDir(target.file);
        if (parent) setExplorerDir(parent);
        // A click on an agent notification names the thread too (#244).
        if (target.commentId) jumpOnceLoaded(target.file, { commentId: target.commentId });
      } else if ('files' in target) {
        // Files dropped on the desktop app's window, in the order dropped:
        // all open as tabs, the first one active (background opens never
        // take activation), and the explorer moves beside it.
        const [first, ...rest] = target.files;
        if (!first) return;
        recordFileOpen(first);
        openTab(first);
        for (const path of rest) void openTabInBackground(path);
        // One update, the active first file newest.
        addRecentFiles(target.files);
        const parent = getParentDir(first);
        if (parent) setExplorerDir(parent);
      } else if ('dir' in target) {
        revealDirInExplorer(target.dir);
      } else {
        void openReviewSessionTabs(target.review);
      }
    };
    // Tells the shell this page takes { files }; a shell newer than the page
    // opens them one { file } at a time instead.
    window.__mdrOpenTarget = Object.assign(openTarget, { acceptsFiles: true as const });
    return () => {
      delete window.__mdrOpenTarget;
    };
  }, [
    openTab,
    openTabInBackground,
    addRecentFile,
    addRecentFiles,
    setExplorerDir,
    revealDirInExplorer,
    openReviewSessionTabs,
    recordFileOpen,
    jumpOnceLoaded,
  ]);

  // What is on top of the document when a desktop shell shortcut arrives.
  // Read through a ref so the window hooks below need not re-register on
  // every overlay change. The rail's and the list's own confirm dialogs, and
  // menus App does not own, are found in the DOM, as the Escape guard does.
  const shellOverlayStateRef = useRef<() => ShellOverlayState | null>(() => null);
  shellOverlayStateRef.current = () => ({
    confirmOpen:
      pendingClose !== null ||
      confirmDeleteAll ||
      document.querySelector('[role="alertdialog"]') !== null,
    mermaidFullscreenOpen: mermaidFullscreen.isOpen,
    activeModal,
    drawerOpen,
    contextMenuOpen:
      viewerCtxMenu.isOpen || explorerCtxMenu.isOpen || tabCtxMenu.isOpen || sidebarCtxMenu.isOpen,
    popupOpen:
      document.querySelector(
        '[role="menu"], [data-review-popover], [data-testid="tab-list-menu"]',
      ) !== null,
    commentPopoverOpen: document.querySelector('[data-comment-popover]') !== null,
  });
  const shellOverlayActionRef = useRef<() => ShellOverlayAction>(() => null);
  shellOverlayActionRef.current = () => {
    const state = shellOverlayStateRef.current();
    return state ? shellOverlayAction(state) : null;
  };
  const mermaidFullscreenClose = mermaidFullscreen.close;
  const closeShellOverlay = useCallback(
    (action: Exclude<ShellOverlayAction, null>) => {
      switch (action) {
        case 'blocked':
          return;
        case 'close-mermaid':
          mermaidFullscreenClose();
          return;
        case 'close-modal':
          setActiveModal(null);
          return;
        case 'close-comment-popover':
          setPopoverCommentId(null);
          return;
        case 'close-drawer':
          setDrawerOpen(false);
          return;
        case 'close-context-menu':
          closeViewerMenu();
          closeExplorerMenu();
          closeTabMenu();
          closeSidebarMenu();
          return;
        case 'dismiss-popup':
          // Menus App does not own close through useDismiss, which listens
          // for this; nothing else sees it.
          window.dispatchEvent(new Event(DISMISS_POPUPS_EVENT));
          return;
      }
    },
    [
      mermaidFullscreenClose,
      setActiveModal,
      closeViewerMenu,
      closeExplorerMenu,
      closeTabMenu,
      closeSidebarMenu,
    ],
  );

  // Closes every overlay but a confirm dialog, for the shell's New Tab and
  // Reopen Closed Tab, which bring a document forward: a menu opened over the
  // drawer and the drawer both go. Returns false when a confirm dialog is up,
  // which they wait for. Read once: the closes below land on the next render.
  const clearOverlaysForShell = useCallback((): boolean => {
    const state = shellOverlayStateRef.current();
    if (!state) return true;
    if (shellOverlayAction(state) === 'blocked') return false;
    if (state.mermaidFullscreenOpen || state.activeModal === 'mermaidFullscreen') {
      closeShellOverlay('close-mermaid');
    }
    if (state.activeModal !== null && state.activeModal !== 'search') {
      closeShellOverlay('close-modal');
    }
    if (state.contextMenuOpen) closeShellOverlay('close-context-menu');
    if (state.popupOpen) closeShellOverlay('dismiss-popup');
    if (state.commentPopoverOpen) closeShellOverlay('close-comment-popover');
    if (state.drawerOpen) closeShellOverlay('close-drawer');
    return true;
  }, [closeShellOverlay]);

  // The desktop shell's New Tab (Cmd+T, Ctrl+T): the tab strip's "+", which
  // opens the file picker. Browsers keep the key for their own tabs, so only
  // the shell calls this. A confirm dialog waits for its answer first; any
  // other overlay closes, so nothing is left open behind the picker (a modal
  // the picker replaces anyway).
  useEffect(() => {
    window.__mdrNewTab = () => {
      if (!clearOverlaysForShell()) return;
      openFilePicker();
    };
    return () => {
      delete window.__mdrNewTab;
    };
  }, [openFilePicker, clearOverlaysForShell]);

  // The desktop shell's Close Tab (Cmd+W, Ctrl+W): browsers keep that key for
  // their own tabs, so only the shell calls this. With an overlay open it
  // closes the overlay, not the document behind it, and leaves a confirm
  // dialog alone (shellOverlayAction).
  useEffect(() => {
    window.__mdrCloseActiveTab = () => {
      const action = shellOverlayActionRef.current();
      if (action !== null) {
        closeShellOverlay(action);
        return true;
      }
      if (!activeFilePath) return false;
      closeTab(activeFilePath);
      return true;
    };
    return () => {
      delete window.__mdrCloseActiveTab;
    };
  }, [activeFilePath, closeTab, closeShellOverlay]);

  // The desktop shell's Reopen Closed Tab (Cmd+Shift+T), which browsers also
  // keep for their own tabs. The palette and the tab menu reach it in a browser.
  // Like New Tab, it waits for a confirm dialog (returning false, so the shell
  // does nothing) and closes any other overlay before the tab comes back.
  useEffect(() => {
    window.__mdrReopenClosedTab = () => {
      // Nothing to reopen is a no-op: the overlays stay as they are. Read
      // live, since a Cmd+W just before can land before this hook re-renders.
      if (!hasClosedTab()) return false;
      if (!clearOverlaysForShell()) return false;
      return reopenClosedTab();
    };
    return () => {
      delete window.__mdrReopenClosedTab;
    };
  }, [hasClosedTab, reopenClosedTab, clearOverlaysForShell]);

  const revealInFinder = useCallback(
    (path: string) => {
      fetch('/api/reveal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path }),
      })
        .then((r) => {
          if (r.status === 404) {
            showToast(`Could not find ${getPathBasename(path) || path}`, 'error');
          } else if (!r.ok) {
            showToast('Could not reveal file', 'error');
          }
        })
        .catch(() => {
          showToast('Could not reveal file', 'error');
        });
    },
    [showToast],
  );

  // The desktop app's View, Go, File and Help menus and its tab keys
  // (Ctrl+Tab, Cmd+1 to Cmd+9). The keys core already binds (Cmd+B and the
  // rest) reach these only when the page left them unhandled, which is only
  // while the Mermaid fullscreen view owns the keyboard, so there they do
  // nothing, as the key does.
  useDesktopShellHooks({
    mermaidFullscreenOpen: () => activeModal === 'mermaidFullscreen',
    clearOverlays: clearOverlaysForShell,
    tabCount: () => tabs.length,
    activeTabIndex: () => tabs.findIndex((tab) => tab.filePath === activeFilePath),
    switchTabByOffset,
    selectTabAt: (index) => {
      const tab = tabs[index];
      if (tab) switchTab(tab.filePath);
    },
    toggleExplorer: toggleExplorerPane,
    toggleOutline: toggleOutlinePane,
    toggleComments: toggleCommentsSurface,
    toggleFocusMode,
    jumpToComment: (offset) => (offset > 0 ? handleJumpToNext() : handleJumpToPrev()),
    navigate: (offset) => !navBlockedRef.current() && navigateHistory(offset),
    openSettings,
    showShortcuts: () => setActiveModal('shortcuts'),
    revealActiveFile: () => {
      if (!activeFilePath) return false;
      revealInFinder(activeFilePath);
      return true;
    },
    openFolder: () => {
      void openFolder();
    },
    setDropHighlight,
  });

  // A drag over the window lights where the drop would land: the explorer for
  // a folder, the document area for markdown files (the desktop shell reports
  // it through __mdrDropHighlight). If the page never hears the drag end, the
  // next click, key or blur clears it.
  useEffect(() => {
    if (!dropHighlight) return;
    const clear = () => setDropHighlight(null);
    // Capture, so a handler that stops propagation cannot keep a stale
    // highlight. Not for blur: in the capture phase every element's blur
    // passes through window, and only the window's own blur means the drag
    // went away.
    window.addEventListener('pointerdown', clear, { capture: true });
    window.addEventListener('keydown', clear, { capture: true });
    window.addEventListener('blur', clear);
    return () => {
      window.removeEventListener('pointerdown', clear, { capture: true });
      window.removeEventListener('keydown', clear, { capture: true });
      window.removeEventListener('blur', clear);
    };
  }, [dropHighlight]);

  const handleExplorerOpenFile = useCallback(
    (path: string) => {
      recordFileOpen(path.trim());
      openTab(path.trim());
      addRecentFile(path.trim());
    },
    [openTab, addRecentFile, recordFileOpen],
  );
  // A middle click or Cmd/Ctrl-click on a file: a tab behind the one on
  // screen, so no jump for Back.
  const handleExplorerOpenFileInBackground = useCallback(
    (path: string) => {
      void openTabInBackground(path.trim());
      addRecentFile(path.trim());
    },
    [openTabInBackground, addRecentFile],
  );

  const { handlePositions, onHandlePointerDown } = useDragHandles({
    viewerRef,
    scrollContainerRef: containerRef,
    pageRef,
    activeCommentId,
    comments,
    onAnchorChange: handleAnchorChange,
  });

  // Stable ref for selection to use in keyboard handler without re-creating it.
  // Committed selections ONLY. The copy handler depends on that: it overrides
  // the native copy because the viewer paints its own highlight and clears the
  // browser's range, which happens on commit. While a selection is merely
  // pending the native range is still live, so copy must stay native.
  const selectionRef = useRef(selection);
  selectionRef.current = selection;

  // For entry points that START commenting, a pending touch selection counts.
  // Gating those on selectionRef made Cmd+Enter, Cmd+Shift+M and the context
  // menu silently do nothing after a touch or pen selection, which is the
  // normal case on an iPad with a keyboard attached.
  const commentableSelectionRef = useRef<SelectionInfo | null>(commentSelection);
  commentableSelectionRef.current = commentSelection;
  cleanMarkdownRef.current = cleanMarkdown;

  // Whether the file can place a comment on the selection, checked when it is
  // captured (pending or committed) and again whenever the file changes. The
  // pill says so up front, and every way into the form is closed for it.
  // Unchanged while an edit is moving the selection: whether it moved is
  // settled before paint, and the form reads the outcome as one change.
  const selectionPlaceable = useMemo(
    () =>
      !commentSelection ||
      selectionMoving ||
      (!selectionUnplaceable && canPlaceRenderedSelection(cleanMarkdown, commentSelection)),
    [
      cleanMarkdown,
      commentSelection,
      canPlaceRenderedSelection,
      selectionUnplaceable,
      selectionMoving,
    ],
  );
  // For the keyboard shortcuts, which read refs rather than re-subscribing.
  // The form gave way on its own; the keyboard's request to open it is spent,
  // so the text coming back does not reopen it. Stable, because the form's
  // effects list it as a dependency.
  const handleFormUnlock = useCallback(() => {
    unlockSelection();
    setAutoExpandForm(false);
  }, [unlockSelection]);
  const selectionPlaceableRef = useRef(selectionPlaceable);
  selectionPlaceableRef.current = selectionPlaceable;
  const resumedDraftOpen = draftSession.initialDraft !== null;
  const canPlaceSelection = useCallback(
    (sel: SelectionInfo) =>
      // The committed selection can no longer take a comment (its file changed
      // since it was made, or it was made in the diff view): its Comment item
      // would only open a form whose submit is refused. A draft resumed into
      // the composer also matches by text and offset, as it always has; any
      // other selection only by identity, so a fresh selection of the same
      // words made after the edit keeps its Comment item.
      !(
        selectionUnplaceable &&
        selection !== null &&
        (sel === selection ||
          (resumedDraftOpen && sel.text === selection.text && sel.offset === selection.offset))
      ) && canPlaceRenderedSelection(cleanMarkdown, sel),
    [cleanMarkdown, canPlaceRenderedSelection, selectionUnplaceable, selection, resumedDraftOpen],
  );

  // --- File actions: New file, Duplicate, Rename, Move to Trash ---
  // Only while "Editing (beta)" is on, the setting edit mode reads (the server
  // refuses them while it is off too). Every entry point (the explorer's
  // menus and keys, the tab menu, the palette) goes through the functions
  // below, so the steps around each action exist once.
  const fileActionsOn = settings.enableEditMode === true;
  const {
    renameFile: renameDraftSessionFile,
    setAsideFile: setAsideDraftSessionFile,
    forgetFile: forgetDraftSessionFile,
  } = draftSession;
  // Requests to the explorer. It unmounts whenever it is hidden, and takes a
  // request it finds at mount as new when its nonce is above 0, so nonces
  // start at 1 and App drops a request once a mounted explorer has seen it
  // (the effect beside the panel's render below).
  const explorerRequestNonceRef = useRef(0);
  const [explorerListingNonce, setExplorerListingNonce] = useState(0);
  const [explorerCreateRequest, setExplorerCreateRequest] = useState<{
    dir: string;
    nonce: number;
    /** From a folder row's menu: the folder opens in place, the root stays. */
    inPlace?: boolean;
  } | null>(null);
  // Whether the FileExplorer is rendered, for callbacks defined above it.
  const explorerMountedRef = useRef(false);
  const [explorerRenameRequest, setExplorerRenameRequest] = useState<{
    path: string;
    nonce: number;
  } | null>(null);
  const [explorerFlashRequest, setExplorerFlashRequest] = useState<{
    path: string;
    nonce: number;
  } | null>(null);
  const refreshExplorerListing = useCallback(() => setExplorerListingNonce((n) => n + 1), []);
  // The folder of a file that would not load can have failed to list for the same
  // reason (missing, or on a drive that failed), so it is listed again with the file.
  const failedLoadRef = useRef<number | null>(null);
  useEffect(() => {
    if (!activeTab) return;
    const { instanceId, lastSaved, errorKind } = activeTab;
    const failedBefore = failedLoadRef.current === instanceId;
    if (lastSaved && failedBefore) refreshExplorerListing();
    if (lastSaved || !failedBefore) failedLoadRef.current = null;
    if (!lastSaved && errorKind === 'generic') failedLoadRef.current = instanceId;
  }, [activeTab, refreshExplorerListing]);
  /** A folder was taken off the trusted ones in Settings (#412). */
  const handleTrustedFolderRemoved = useCallback(() => {
    refreshExplorerListing();
    void recheckAccess();
  }, [refreshExplorerListing, recheckAccess]);

  /** The copy for a file in an open review (rename and trash refuse it), or null. */
  const inReviewMessage = useCallback(
    (path: string): string | null =>
      findActiveSessionForFile(reviewSessionsRef.current, path)
        ? `${fileLabel(path)} is in a review. End the review first.`
        : null,
    [],
  );

  /**
   * The file under `from` is now `to` on disk: every store that names it
   * follows (the spec's state table, rename column). One synchronous pass,
   * so React renders the renamed tab once with every store already moved:
   * the draft session and the card drafts must not see the tab arrive at
   * `to` as another file. The tab and its sync record move first, then the
   * writes held during the rename go out under the new name.
   *
   * Says whether the tab moved ('moved'), or, when a tab with unsaved edits
   * was opened on the new name meanwhile, stayed behind: 'kept' when it holds
   * unsaved edits of its own, 'closed' otherwise. Any other refusal from
   * renameTab (a read of `from` still out) is thrown before anything has
   * changed, holds included, so the caller can wait and call again.
   *
   * `draftsStayed`: the server could not move the file's stored drafts, so
   * the draft store's records and queued writes keep naming `from`, where
   * the server still has them. The composer and card drafts in memory follow
   * the tab either way.
   */
  const migrateFilePath = useCallback(
    (from: string, to: string, draftsStayed = false): 'moved' | 'closed' | 'kept' => {
      if (from === to) return 'moved';
      const wasActive = activeFilePathRef.current === from;
      let tabMoved = true;
      try {
        renameTab(from, to);
      } catch (err) {
        if (!(err instanceof DestinationTabDirtyError)) throw err;
        tabMoved = false;
      }
      // Two buffers must not merge, so the renamed file's tab cannot follow.
      // With unsaved edits (each keystroke reaches FileSync at once, debounce
      // or not) it stays open on the old name, where its released writes
      // meet the missing file and show the deleted-file notice with the
      // edits kept. Without, it closes.
      const keepTab =
        !tabMoved && fileSync.hasUnsavedUserEdits(getTabSnapshot(from)?.filePath ?? from);
      let fileReleased = false;
      let draftsReleased = false;
      try {
        if (!tabMoved && !keepTab) closeTabDirect(from, { forget: true });
        // The place being left is saved under the new name when the tab
        // moved, and nowhere when it closed. A kept tab is not left.
        if (wasActive && !keepTab) leftPathMovedRef.current.set(from, tabMoved ? to : null);
        fileReleased = true;
        releaseFile(keepTab ? from : to);
        // Typing for the closed tab must not reach the other tab on `to`; a
        // kept tab keeps its own under the old name.
        if (tabMoved) moveEditPath(from, to);
        else if (!keepTab) forgetEditPath(from);
        migrateUnreadPath(from, to);
        // Link jumps, as onPathResolved moves them.
        const jump = pendingLinkJumpRef.current;
        if (jump?.file === from) pendingLinkJumpRef.current = { ...jump, file: to };
        const jumps = backgroundLinkJumpsRef.current;
        const background = jumps.get(from);
        if (background) {
          jumps.delete(from);
          jumps.set(to, background);
        }
        draftsReleased = true;
        draftStore.release(from, draftsStayed ? undefined : to);
        // Drafts that stayed with the old name cannot be posted from the new
        // one: an open composer is set aside there instead of following.
        if (draftsStayed) setAsideDraftSessionFile(from);
        else {
          renameDraftSessionFile(from, to);
          renameUndoFile(from, to);
        }
        renameCardDraftsFile(from, to);
        renameRecentFile(from, to);
        navHistory.renamePath(from, to);
        moveScrollPositions(from, to);
        restoreReference(getReference(from), to);
        restoreReference(null, from);
        renameHandedOff(from, to);
        renameRemoved(from, to);
        // In place: the notice that is up has the same ones.
        for (const [key, removed] of [...accRemovedRef.current]) {
          if (removed.path !== from) continue;
          accRemovedRef.current.delete(key);
          removed.path = to;
          accRemovedRef.current.set(`${to}\n${removed.comment.id}`, removed);
        }
        if (unreadLossRef.current?.path === from) unreadLossRef.current.path = to;
        moveCritiqueNotes(from, to);
        moveBaselinePath(from, to);
        return tabMoved ? 'moved' : keepTab ? 'kept' : 'closed';
      } finally {
        // Whatever threw, neither the file's writes nor its drafts' writes are
        // left held (the hold may still sit on `from` if the tab never moved).
        if (!fileReleased) {
          releaseFile(from);
          releaseFile(to);
        }
        if (!draftsReleased) draftStore.release(from, draftsStayed ? undefined : to);
      }
    },
    [
      renameTab,
      fileSync,
      getTabSnapshot,
      closeTabDirect,
      releaseFile,
      moveEditPath,
      forgetEditPath,
      migrateUnreadPath,
      draftStore,
      renameDraftSessionFile,
      renameUndoFile,
      setAsideDraftSessionFile,
      renameCardDraftsFile,
      renameRecentFile,
      navHistory,
      restoreReference,
      getReference,
      renameHandedOff,
      renameRemoved,
      moveBaselinePath,
    ],
  );

  /** The file went to the Trash: everything kept for it goes (the trash column). */
  const forgetFilePath = useCallback(
    (path: string) => {
      if (activeFilePathRef.current === path) leftPathMovedRef.current.set(path, null);
      closeTabDirect(path, { forget: true, discard: true });
      releaseFile(path);
      forgetEditPath(path);
      forgetUnreadPath(path);
      if (pendingLinkJumpRef.current?.file === path) pendingLinkJumpRef.current = null;
      backgroundLinkJumpsRef.current.delete(path);
      draftStore.forgetFile(path);
      forgetDraftSessionFile(path);
      forgetCardDraftsFile(path);
      removeRecentFile(path);
      navHistory.forgetPath(path);
      forgetScrollPositions(path);
      restoreReference(null, path);
      forgetHandedOff(path);
      forgetRemoved(path);
      moveCritiqueNotes(path, null);
      forgetBaselinePath(path);
    },
    [
      closeTabDirect,
      releaseFile,
      forgetEditPath,
      forgetUnreadPath,
      draftStore,
      forgetDraftSessionFile,
      forgetCardDraftsFile,
      removeRecentFile,
      navHistory,
      restoreReference,
      forgetHandedOff,
      forgetRemoved,
      forgetBaselinePath,
    ],
  );

  // The file a Move to Trash is under way for, from the request until the
  // confirm's answer is done. One at a time.
  const trashingPathRef = useRef<string | null>(null);

  /** Whether the reader's text for `path` is still not on disk, or on its way. */
  const hasUnsentEdits = useCallback(
    (path: string) => {
      const key = getTabSnapshot(path)?.filePath ?? path;
      return fileSync.hasUnsavedUserEdits(key) || fileSync.isBusy(key);
    },
    [fileSync, getTabSnapshot],
  );

  /**
   * A rename or trash of `path` ended without moving it. The watcher's frames
   * for it were dropped while the request was out (pendingFileActionsRef), so
   * an open tab reads the file again, as a watcher reconnect would. A "gone"
   * frame dropped meanwhile is handed over after the read: the read answers
   * 404 without a version when the file is missing, and the frame is how the
   * tab learns it. The store orders the two by their stamps, so a read that
   * found the file back wins over the older frame.
   */
  const resyncAfterFileAction = useCallback(
    (path: string) => {
      const dropped = suppressedGoneRef.current.get(path);
      suppressedGoneRef.current.delete(path);
      if (!getTabSnapshot(path)) return;
      void readIntoSync(path)
        .catch(() => null)
        .then(() => {
          if (dropped) observeDisk(path, dropped.gone, dropped.asked);
        });
    },
    [getTabSnapshot, readIntoSync, observeDisk],
  );

  /**
   * Rename `path` to `name` in its folder (the explorer's name field). The
   * order matters: the file's edits are sent first, and only then are its
   * writes and its drafts' writes held, so nothing names the old path while
   * the server moves the file. Typing meanwhile is kept and goes to the new
   * name once the rename lands (or back to the old one if it fails).
   */
  const performRename = useCallback(
    async (path: string, name: string): Promise<FileActionResult> => {
      const label = fileLabel(path);
      const inReview = inReviewMessage(path);
      if (inReview) return { ok: false, code: 'IN_REVIEW', error: inReview };
      if (pendingFileActionsRef.current.has(path) || trashingPathRef.current === path) {
        return { ok: false, error: `${label} is being renamed or moved to the ${trashName}.` };
      }
      // A tab open on the new name could hold edits to a file deleted outside
      // the app; renaming onto it would merge two buffers. Compared the way the
      // host's volumes compare names.
      const newName = normalizeNewName(name);
      if (
        newName !== null &&
        destinationTabOpen(
          tabsRef.current.map((t) => t.filePath),
          path,
          newName,
          namesIgnoreCase(hostPlatform),
        )
      ) {
        return { ok: false, error: `Close ${newName} first.` };
      }
      const unsaved: FileActionResult = {
        ok: false,
        error: `Save or resolve the changes to ${label} first.`,
      };
      pendingFileActionsRef.current.add(path);
      let held = false;
      let moved = false;
      try {
        flushEditsRef.current?.();
        if (!(await flushSaves(path)).ok) return unsaved;
        // Held only now: a hold before the flush would stop the flush itself.
        holdFile(path);
        draftStore.hold(path);
        held = true;
        await draftStore.settle(path);
        // An edit that slipped in while the drafts settled: send it, then hold again.
        if (hasUnsentEdits(path)) {
          releaseFile(path);
          flushEditsRef.current?.();
          const again = await flushSaves(path);
          holdFile(path);
          if (!again.ok || hasUnsentEdits(path)) return unsaved;
        }
        let result = await renameFileAt(path, name);
        // An unclear answer: the folder says whether the rename happened.
        if (!result.ok && result.uncertain && newName !== null) {
          result = (await renameShownByListing(path, newName)) ?? result;
        }
        if (result.ok && result.path !== path) {
          moved = true;
          const to = result.path;
          const newLabel = fileLabel(to);
          // A held file sends nothing, so only a read of the old path (a
          // reload, "Use the file on disk") can still be out, and the tab
          // cannot move while it is. Wait for it, and once more if another
          // started meanwhile.
          const syncKey = getTabSnapshot(path)?.filePath ?? path;
          // The server could not move the stored drafts: they, and the
          // writes queued for them, stay with the old name.
          const draftsStayed = result.warnings?.includes('drafts') ?? false;
          // The server moves the favorite with the file; read the list back. When
          // it could not, the favorite stays on the old name.
          const favoriteStayed = result.warnings?.includes('favorites') ?? false;
          refreshFavorites();
          let outcome: 'moved' | 'closed' | 'kept' | null = null;
          for (let attempt = 0; attempt < 2 && outcome === null; attempt++) {
            await fileSync.whenIdle(syncKey);
            try {
              outcome = migrateFilePath(path, to, draftsStayed);
            } catch (err) {
              console.warn(`[file-actions] tab did not follow ${path} -> ${to}:`, err);
            }
          }
          if (outcome !== null) held = false;
          if (outcome === null) {
            // The file moved but its tab could not: it stays open, with its
            // edits, on the old name (its holds lift below).
            showToast(
              `Renamed to ${newLabel}. Its tab could not follow and still shows the old name.`,
              'error',
            );
          } else if (outcome === 'kept') {
            showToast(
              `Renamed to ${newLabel}. This tab kept your unsaved edits under the old name.`,
              'info',
            );
          } else if (draftsStayed) {
            showToast(
              `Renamed to ${newLabel}. Unsent comment drafts stayed with the old name.`,
              'info',
            );
          } else if (favoriteStayed) {
            showToast(`Renamed to ${newLabel}. It stayed in Favorites under the old name.`, 'info');
          } else if (outcome === 'closed') {
            showToast(`Renamed to ${newLabel}.`, 'info');
          }
        }
        // The same path back (nothing moved): the holds lift below.
        if (result.ok) refreshExplorerListing();
        return result;
      } finally {
        if (held) {
          releaseFile(path);
          draftStore.release(path);
        }
        pendingFileActionsRef.current.delete(path);
        if (!moved) resyncAfterFileAction(path);
        else suppressedGoneRef.current.delete(path);
      }
    },
    [
      inReviewMessage,
      resyncAfterFileAction,
      flushSaves,
      holdFile,
      releaseFile,
      draftStore,
      hasUnsentEdits,
      getTabSnapshot,
      fileSync,
      migrateFilePath,
      showToast,
      refreshExplorerListing,
      hostPlatform,
      trashName,
      refreshFavorites,
    ],
  );

  /** Rename from a menu or the palette: the field opens on the file's row in the explorer. */
  const requestRename = useCallback(
    (path: string) => {
      const inReview = inReviewMessage(path);
      if (inReview) {
        showToast(inReview, 'error');
        return;
      }
      const dir = getParentDir(path);
      if (!dir) return;
      // Together, so the reveal's listing is the first one after the request.
      revealDirInExplorer(dir, path);
      setExplorerRenameRequest({ path, nonce: ++explorerRequestNonceRef.current });
    },
    [inReviewMessage, showToast, revealDirInExplorer],
  );

  /**
   * New file in `dir`: the name field opens there, in the explorer. `inPlace`
   * (a folder row's menu) opens the folder below its row instead of going in,
   * when the explorer is on screen to do it.
   */
  const requestNewFile = useCallback(
    (dir: string, opts?: { inPlace?: boolean }) => {
      const inPlace = !!opts?.inPlace && explorerMountedRef.current;
      if (!inPlace) revealDirInExplorer(dir);
      setExplorerCreateRequest({
        dir,
        nonce: ++explorerRequestNonceRef.current,
        ...(inPlace ? { inPlace } : {}),
      });
    },
    [revealDirInExplorer],
  );

  /** A file just made: it opens in a new active tab, in edit mode, with the editor focused. */
  const openNewFile = useCallback(
    async (path: string) => {
      recordFileOpen(path);
      addRecentFile(path);
      await openTab(path);
      const tab = getTabSnapshot(path);
      if (!tab || tab.isLoading || tab.error) return;
      focusEditorOnMountRef.current = true;
      updateTab(path, { editMode: true });
    },
    [recordFileOpen, addRecentFile, openTab, getTabSnapshot, updateTab],
  );

  /** The explorer's name field committing a new file. */
  const performCreate = useCallback(
    async (dir: string, name: string): Promise<FileActionResult> => {
      const result = await createFileAt(dir, name);
      if (result.ok) void openNewFile(result.path);
      return result;
    },
    [openNewFile],
  );

  /** Duplicate: the explorer shows the copy's row and flashes it; nothing opens. */
  const requestDuplicate = useCallback(
    async (path: string) => {
      // The copy is made from the file on disk, so the reader's text goes
      // there first. The source stays put, so nothing is held.
      flushEditsRef.current?.();
      if (!(await flushSaves(path)).ok) {
        showToast(`Save or resolve the changes to ${fileLabel(path)} first.`, 'error');
        return;
      }
      const result = await duplicateFileAt(path);
      if (!result.ok) {
        showToast(result.error, 'error');
        return;
      }
      // The copy is shown the way a rename's row is: the explorer opens on
      // its folder, and the flash is asked for together with that reveal, so
      // the reveal's listing is the first one after the request.
      const dir = getParentDir(result.path);
      if (!dir) return;
      revealDirInExplorer(dir, result.path);
      setExplorerFlashRequest({ path: result.path, nonce: ++explorerRequestNonceRef.current });
    },
    [flushSaves, showToast, revealDirInExplorer],
  );

  // The Move to Trash confirm, for the file it asks about. Its writes and
  // its drafts' writes are held while the dialog is up, so nothing names it
  // on the wire when the server drops its drafts.
  const [trashConfirm, setTrashConfirm] = useState<{ path: string; unsaved: boolean } | null>(null);
  // The file whose writes a trash holds, from the hold until the trash ends.
  // Its editor takes no typing meanwhile: a held edit to a file that is then
  // trashed would be lost without a word.
  const [trashHeldPath, setTrashHeldPath] = useState<string | null>(null);
  /** Move to Trash from a menu, the palette or the Delete key: checks, then the confirm. */
  const requestTrash = useCallback(
    async (path: string) => {
      // Not while a rename of it, or another trash, is under way.
      if (trashingPathRef.current !== null || pendingFileActionsRef.current.has(path)) return;
      const inReview = inReviewMessage(path);
      if (inReview) {
        showToast(inReview, 'error');
        return;
      }
      trashingPathRef.current = path;
      let held = false;
      let asked = false;
      try {
        flushEditsRef.current?.();
        const flushed = await flushSaves(path);
        holdFile(path);
        draftStore.hold(path);
        setTrashHeldPath(path);
        held = true;
        await draftStore.settle(path);
        // Whether the confirm warns that unsaved changes will be lost, read
        // only now: typing that landed after the flush and before the hold
        // is held, and goes with the file.
        setTrashConfirm({ path, unsaved: !flushed.ok || hasUnsentEdits(path) });
        asked = true;
      } finally {
        // Anything that threw before the confirm went up leaves nothing held.
        if (!asked) {
          trashingPathRef.current = null;
          if (held) {
            setTrashHeldPath(null);
            releaseFile(path);
            draftStore.release(path);
          }
        }
      }
    },
    [inReviewMessage, showToast, flushSaves, holdFile, releaseFile, draftStore, hasUnsentEdits],
  );

  const cancelTrash = useCallback(() => {
    const asked = trashConfirm;
    setTrashConfirm(null);
    setTrashHeldPath(null);
    trashingPathRef.current = null;
    if (!asked) return;
    releaseFile(asked.path);
    draftStore.release(asked.path);
  }, [trashConfirm, releaseFile, draftStore]);

  // The path joins pendingFileActionsRef only once confirmed: while the
  // dialog is up its watcher frames still reach the tab, so a cancel has
  // nothing to replay.
  const confirmTrash = useCallback(async () => {
    const asked = trashConfirm;
    if (!asked) return;
    setTrashConfirm(null);
    const { path } = asked;
    pendingFileActionsRef.current.add(path);
    let trashed = false;
    try {
      const result = await trashFileAt(path);
      // An unclear answer: the folder says whether the file went.
      trashed = result.ok || (result.uncertain === true && (await trashShownByListing(path)));
      if (trashed) {
        forgetFilePath(path);
        refreshExplorerListing();
        // The server removes a trashed file from Favorites; read the list back.
        refreshFavorites();
        const favoriteStayed = result.ok && (result.warnings?.includes('favorites') ?? false);
        showToast(
          favoriteStayed
            ? `Moved ${fileLabel(path)} to the ${trashName}. It is still in Favorites.`
            : `Moved ${fileLabel(path)} to the ${trashName}`,
          'success',
        );
      } else {
        releaseFile(path);
        draftStore.release(path);
        if (!result.ok) showToast(result.error, 'error');
      }
    } finally {
      pendingFileActionsRef.current.delete(path);
      trashingPathRef.current = null;
      setTrashHeldPath(null);
      if (!trashed) resyncAfterFileAction(path);
      else suppressedGoneRef.current.delete(path);
    }
  }, [
    trashConfirm,
    forgetFilePath,
    refreshExplorerListing,
    showToast,
    releaseFile,
    draftStore,
    resyncAfterFileAction,
    refreshFavorites,
    trashName,
  ]);

  // What the explorer and the menus are handed: nothing while the setting is off.
  const explorerFileActions = useMemo<ExplorerFileActions | undefined>(
    () =>
      fileActionsOn
        ? {
            create: performCreate,
            rename: performRename,
            failed: (message: string) => showToast(message, 'error'),
            ...(canTrash ? { trash: (path: string) => void requestTrash(path) } : {}),
          }
        : undefined,
    [fileActionsOn, performCreate, performRename, canTrash, requestTrash, showToast],
  );
  const menuFileActions = useMemo<MenuFileActions | null>(
    () =>
      fileActionsOn
        ? {
            newFile: requestNewFile,
            rename: requestRename,
            duplicate: (path: string) => void requestDuplicate(path),
            trash: (path: string) => void requestTrash(path),
            canTrash,
            trashName,
          }
        : null,
    [
      fileActionsOn,
      requestNewFile,
      requestRename,
      requestDuplicate,
      requestTrash,
      canTrash,
      trashName,
    ],
  );

  // Add to Favorites / Remove from Favorites in the explorer and tab menus, once favorites have loaded.
  // Read through refs: a menu item asks about the list when it is clicked, not
  // when the menu was built, and a favorites change does not rebuild the explorer
  // and tab strip handlers.
  const menuIsFavoriteRef = useRef(isFavorite);
  menuIsFavoriteRef.current = isFavorite;
  // Changing Favorites from a menu or the palette changes nothing on screen, so
  // it says so in a toast once the server has taken the change (a refused one
  // gets the error toast instead). Undo is offered only when the change added
  // or removed the file (not when another window had already done it), and
  // sends the inverse straight to the list, leaving Recent alone. The opener
  // and the empty page show the move.
  const toggleFavoriteWithNotice = useCallback(
    (path: string) => {
      const name = getPathBasename(path) || path;
      toggleFavorite(path, ({ op, path: stored, changed }) => {
        if (!changed) {
          showToast(
            op === 'add' ? `${name} is already in Favorites.` : `${name} was not in Favorites.`,
            'info',
          );
          return;
        }
        showToast(
          op === 'add' ? `Added ${name} to Favorites.` : `Removed ${name} from Favorites.`,
          'success',
          {
            label: 'Undo',
            // Only while the list still holds what this change made: a later
            // change, here or in another window, is the reader's to keep.
            onClick: () => {
              if (menuIsFavoriteRef.current(stored) === (op === 'add')) {
                changeFavorite(op === 'add' ? 'remove' : 'add', stored);
              }
            },
          },
        );
      });
    },
    [toggleFavorite, changeFavorite, showToast],
  );
  const menuToggleFavoriteWithNoticeRef = useRef(toggleFavoriteWithNotice);
  menuToggleFavoriteWithNoticeRef.current = toggleFavoriteWithNotice;
  const menuFavoriteActions = useMemo(
    () =>
      favoritesLoaded
        ? {
            isFavorite: (path: string) => menuIsFavoriteRef.current(path),
            toggle: (path: string) => menuToggleFavoriteWithNoticeRef.current(path),
          }
        : null,
    [favoritesLoaded],
  );

  // Context menu handlers
  const {
    ctxMenuItems,
    explorerCtxMenuItems,
    tabCtxMenuItems,
    sidebarCtxMenuItems,
    handleViewerContextMenu,
    handleExplorerContextMenu,
    handleOtherFileActivate,
    handleTabContextMenu,
    handleSidebarContextMenu,
  } = useContextMenuItems({
    comments,
    enableResolve: settings.enableResolve,
    handleResolve,
    handleUnresolve,
    handleDelete,
    setActiveCommentId,
    ensureCommentSurface,
    selectionRef: commentableSelectionRef,
    adoptSelection,
    canPlaceSelection,
    selectionAsMarkdown,
    resolveLiveSelection,
    setAutoExpandForm,
    triggerEdit,
    triggerReply,
    viewerRef,
    liveEditorRef,
    editMode,
    handleExplorerOpenFile,
    openTabInBackground,
    addRecentFile,
    revealInFinder,
    revealLabel,
    pageIsLocal: PAGE_IS_LOCAL,
    onCopyFailed,
    revealDirInExplorer,
    tabs,
    closeTab,
    closeOtherTabs,
    closeAllTabs,
    closeTabsToRight,
    reopenClosedTab,
    canReopenClosedTab,
    viewerCtxMenu,
    explorerCtxMenu,
    tabCtxMenu,
    sidebarCtxMenu,
    fileActions: menuFileActions,
    favoriteActions: menuFavoriteActions,
  });

  const handleLocalOtherLink = useCallback(
    (path: string, at: { x: number; y: number }, viaKeyboard: boolean) =>
      handleOtherFileActivate(
        { type: 'other', path, name: getPathBasename(path) || path, x: at.x, y: at.y },
        viaKeyboard,
      ),
    [handleOtherFileActivate],
  );

  // The effect that closes every context menu fires when an overlay OPENS, so
  // a menu opened while one is already up (search, which leaves the document
  // clickable) would sit over it (#87). Refusing here hands the right-click to
  // the browser's own menu instead, as any refused request does.
  const handleViewerContextMenuUnlessOverlay = useCallback(
    (info: ViewerContextMenuInfo): boolean =>
      activeModal !== null || drawerOpen ? false : handleViewerContextMenu(info),
    [activeModal, drawerOpen, handleViewerContextMenu],
  );

  // --- Keyboard shortcuts ---
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      const target = e.target as HTMLElement;
      const isInput =
        target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable;

      // While the Mermaid fullscreen modal is open, the modal owns the
      // keyboard. Even Cmd+K / Cmd+, would otherwise open the palette /
      // settings *behind* the fullscreen overlay (lower z-index), leaving
      // hidden modal state active and disabling the fullscreen guard for
      // subsequent shortcuts.
      if (activeModal === 'mermaidFullscreen') return;

      // A key the editor already handled (Cmd+B is bold there, not the
      // explorer) is not a shortcut for the app as well.
      if (e.defaultPrevented && target.closest?.('[data-live-editor]')) return;

      // Cmd+K : Open command palette (works even in inputs)
      if (mod && e.key === 'k') {
        e.preventDefault();
        if (activeModal === 'commandPalette') setActiveModal(null);
        else openCommandPalette();
        return;
      }

      // Ctrl+G (every platform; Cmd+G is the browser's find next) : Go to
      // line. From the palette's own input it switches the palette to `:`.
      // Where go to line is not offered (the diff), the key still does
      // nothing, rather than the browser's find next on Windows and Linux.
      if (
        e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        !e.shiftKey &&
        e.key.toLowerCase() === 'g' &&
        (activeModal === 'commandPalette' || (activeModal === null && !isInput))
      ) {
        e.preventDefault();
        if (goToLineAvailable && !focusDeckOpen) openCommandPalette(':');
        return;
      }

      // Cmd+, : Open settings (works even in inputs)
      if (mod && e.key === ',') {
        e.preventDefault();
        toggleModal('settings');
        return;
      }

      // Cmd+Shift+O : Toggle outline (must come before Cmd+O)
      if (mod && e.shiftKey && e.key.toLowerCase() === 'o') {
        e.preventDefault();
        toggleOutlinePane();
        return;
      }

      // Cmd+O : Open file
      if (mod && e.key === 'o') {
        e.preventDefault();
        openFilePicker();
        return;
      }

      // Cmd+B : Toggle file explorer
      if (mod && e.key === 'b') {
        e.preventDefault();
        toggleExplorerPane();
        return;
      }

      // Cmd+F : Find in document
      if (mod && e.key === 'f') {
        e.preventDefault();
        setActiveModal('search');
        setSearchFocusTrigger((t) => t + 1);
        return;
      }

      // Cmd+\ : Toggle the rail where it can show; otherwise fall back to
      // the comments drawer, since that is the only comment surface left.
      if (mod && e.key === '\\') {
        e.preventDefault();
        toggleCommentsSurface();
        return;
      }

      // Cmd+. : Toggle focus mode
      if (mod && e.key === '.') {
        e.preventDefault();
        toggleFocusMode();
        return;
      }

      // Cmd+Enter : Expand comment form when text is selected (Feature 3)
      if (
        mod &&
        e.key === 'Enter' &&
        !isInput &&
        commentableSelectionRef.current &&
        viewMode === 'rendered'
      ) {
        e.preventDefault();
        // The pill already says why; locking would freeze a selection the
        // reader needs to change.
        if (!selectionPlaceableRef.current) return;
        lockSelection();
        setAutoExpandForm(true);
        return;
      }

      // Cmd+Shift+M : Start commenting on selection. In edit mode a selection
      // sits as a pill until asked for, and with no selection at all the
      // sentence at the caret is selected first, so asking never needs a drag.
      if (mod && e.shiftKey && e.key.toLowerCase() === 'm') {
        e.preventDefault();
        if (
          !commentableSelectionRef.current &&
          editMode &&
          liveEditorRef.current?.selectSentence()
        ) {
          const info = proseRef.current ? resolveSelection(proseRef.current) : null;
          if (info) {
            adoptSelection(info);
            setAutoExpandForm(true);
          }
          return;
        }
        if (commentableSelectionRef.current && selectionPlaceableRef.current) {
          lockSelection();
          // Reading, the lock is all: the pill's Comment opens the box. In
          // edit mode the pill never takes the keyboard, so this opens it.
          if (editMode) setAutoExpandForm(true);
        }
        return;
      }

      // Cmd+Shift+[ / ] : Switch tabs (matches VS Code / Safari). Not from a
      // text field, where a switch would throw away what is being typed,
      // except the comment form's and a comment card's reply and edit fields:
      // their drafts are set aside and handed back (#196, #213). A draft
      // handed back takes the keyboard, so without this the shortcut would
      // stop for good at the first tab holding one.
      const inCommentDraft =
        isInput &&
        (target.closest('[data-comment-form]') !== null ||
          target.closest('[data-card-editor]') !== null);
      if (mod && e.shiftKey && (!isInput || inCommentDraft) && activeModal !== 'commandPalette') {
        // With Alt too, the same keys move the tab instead of leaving it.
        if (e.altKey && (e.code === 'BracketLeft' || e.code === 'BracketRight')) {
          e.preventDefault();
          moveActiveTabBy(e.code === 'BracketLeft' ? -1 : 1);
          return;
        }

        if (e.code === 'BracketLeft') {
          e.preventDefault();
          switchTabByOffset(-1);
          return;
        }

        if (e.code === 'BracketRight') {
          e.preventDefault();
          switchTabByOffset(1);
          return;
        }
      }

      // Cmd+Shift+E : Toggle edit mode (in either view). A modifier chord,
      // not a plain letter, because the editor is an input: it has to work
      // from inside the text, where E would just type. Other inputs (search,
      // a comment box) keep the chord to themselves. When edit mode isn't
      // available (loading, error), fall through instead of swallowing the
      // key.
      if (
        mod &&
        e.shiftKey &&
        !e.altKey &&
        e.key.toLowerCase() === 'e' &&
        canToggleEdit &&
        activeModal !== 'commandPalette'
      ) {
        const inEditor = Boolean((e.target as HTMLElement | null)?.closest?.('[data-live-editor]'));
        if (!isInput || inEditor) {
          e.preventDefault();
          toggleEditMode();
          return;
        }
      }

      // Keys below only work outside inputs and when the command palette is
      // closed. (The Mermaid fullscreen modal already short-circuited above.)
      if (isInput || activeModal === 'commandPalette') return;

      // Escape : Deselect the active comment. Surfaces with their own Escape
      // (menus, the comment form, search) handle it before this runs, from
      // inside an input or with the event stopped, so this only fires on a
      // bare press with nothing else open.
      if (e.key === 'Escape' && activeCommentId && !viewerCtxMenu.isOpen && !activeModal) {
        setActiveCommentId(null);
        return;
      }

      // Cmd+Z : Undo what the last Undo toast offered (a delete, a diff
      // reset), after the toast is gone too. Below the input check,
      // so a text field, the reply composer, and an inline edit keep their own
      // undo. Not under a dialog (settings, the shortcuts panel, the file
      // opener, a confirm, including the rail's own Delete all): the comment
      // would come back behind it, and a Delete all confirm would go on
      // counting without it. The find bar leaves the document in use, so it
      // doesn't count. Nothing to undo in this file leaves the key alone.
      const dialogOpen =
        (activeModal !== null && activeModal !== 'search') ||
        document.querySelector('[role="alertdialog"]') !== null;
      if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'z') {
        if (!dialogOpen && undoLast()) e.preventDefault();
        return;
      }

      // ? : Toggle keyboard shortcuts help
      if (e.key === '?') {
        e.preventDefault();
        toggleModal('shortcuts');
        return;
      }

      // Nor the comment under a dialog.
      if (mod || e.shiftKey || e.altKey || dialogOpen) return;

      // The deck owns the letter keys while it is open (FocusDeck listens
      // for them); the comment bindings below would otherwise delete or
      // resolve the decision under the card.
      if (focusDeckOpen) return;

      const key = e.key.toLowerCase();

      // Escape : Close search bar
      if (key === 'escape' && showSearch) {
        handleSearchClose();
        return;
      }

      // N / P : Jump to next / previous comment
      if (key === 'n') {
        e.preventDefault();
        handleJumpToNext();
        return;
      }
      if (key === 'p') {
        e.preventDefault();
        handleJumpToPrev();
        return;
      }

      // j / k : Navigate comments in sidebar (vim-style)
      if (key === 'j') {
        e.preventDefault();
        handleJumpToNext();
        return;
      }
      if (key === 'k') {
        e.preventDefault();
        handleJumpToPrev();
        return;
      }

      // A/X : Resolve active comment (only when resolve enabled)
      if ((key === 'a' || key === 'x') && activeCommentId && settings.enableResolve) {
        const comment = comments.find((c) => c.id === activeCommentId);
        if (comment && getEffectiveStatus(comment) === 'open') {
          e.preventDefault();
          handleResolve(activeCommentId);
        }
        return;
      }

      // U : Reopen active comment. Either mode: a reader with the workflow off
      // can still push back on a thread an agent resolved (#159).
      if (key === 'u' && activeCommentId) {
        const comment = comments.find((c) => c.id === activeCommentId);
        if (comment && getEffectiveStatus(comment) === 'resolved') {
          e.preventDefault();
          handleUnresolve(activeCommentId);
        }
        return;
      }

      // D : Delete active comment
      if (key === 'd' && activeCommentId) {
        e.preventDefault();
        handleDelete(activeCommentId);
        return;
      }
    };

    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [
    lockSelection,
    adoptSelection,
    editMode,
    openCommandPalette,
    handleJumpToNext,
    handleJumpToPrev,
    handleAddComment,
    handleDelete,
    undoLast,
    handleResolve,
    handleUnresolve,
    viewMode,
    activeCommentId,
    comments,
    settings.enableResolve,
    activeModal,
    toggleModal,
    handleSearchClose,
    toggleOutlinePane,
    openFilePicker,
    switchTabByOffset,
    moveActiveTabBy,
    showSearch,
    setActiveModal,
    setSearchFocusTrigger,
    toggleExplorerPane,
    toggleCommentsSurface,
    toggleFocusMode,
    toggleEditMode,
    canToggleEdit,
    setActiveCommentId,
    viewerCtxMenu.isOpen,
    focusDeckOpen,
    goToLineAvailable,
  ]);

  useEffect(() => {
    const handleCopy = (e: ClipboardEvent) => {
      const active = document.activeElement as HTMLElement | null;
      const composer =
        active instanceof HTMLTextAreaElement && active.closest('[data-comment-form]') !== null
          ? active
          : null;
      const fallbackText = getCopySelectionFallbackText({
        nativeSelectionText: window.getSelection()?.toString() ?? '',
        viewerSelectionText: selectionRef.current?.shown ?? selectionRef.current?.text ?? null,
        activeElement: active,
        viewMode,
        inCommentComposer: composer !== null,
        composerCaretCollapsed:
          composer !== null && composer.selectionStart === composer.selectionEnd,
      });
      if (!e.clipboardData) return;
      if (!fallbackText) {
        // Left alone, the browser would serialize the selection itself and
        // hand the clipboard every block's source offsets (#103). Text selected
        // in a field keeps the native copy.
        const tag = active?.tagName;
        if (active?.isContentEditable || tag === 'INPUT' || tag === 'TEXTAREA') return;
        const flavors =
          viewMode === 'rendered' ? buildNativeCopyFlavors(window.getSelection()) : null;
        if (!flavors) return;
        e.preventDefault();
        e.clipboardData.setData('text/plain', flavors.text);
        if (flavors.html) e.clipboardData.setData('text/html', flavors.html);
        return;
      }

      // The viewer paints its own selection highlight, which clears the native
      // browser selection range. Restore expected copy behavior from app state,
      // including the rich-text flavor snapshotted at selection time so
      // formatting survives a paste into a rich-text editor.
      e.preventDefault();
      e.clipboardData.setData('text/plain', fallbackText);
      const html = selectionRef.current?.html;
      if (html) e.clipboardData.setData('text/html', html);
    };

    document.addEventListener('copy', handleCopy);
    return () => document.removeEventListener('copy', handleCopy);
  }, [viewMode]);

  // Command palette commands — split into categories for manageable dependency arrays
  const navigationCommands = useMemo((): Command[] => {
    const cmds: Command[] = [
      {
        id: 'next-comment',
        label: 'Jump to next comment',
        shortcut: 'N / J',
        section: 'Navigation',
        onExecute: handleJumpToNext,
      },
      {
        id: 'prev-comment',
        label: 'Jump to previous comment',
        shortcut: 'P / K',
        section: 'Navigation',
        onExecute: handleJumpToPrev,
      },
      {
        id: 'prev-tab',
        label: 'Previous tab',
        shortcut: prevTabShortcut,
        section: 'Tabs',
        onExecute: () => switchTabByOffset(-1),
      },
      {
        id: 'next-tab',
        label: 'Next tab',
        shortcut: nextTabShortcut,
        section: 'Tabs',
        onExecute: () => switchTabByOffset(1),
      },
      {
        id: 'go-back',
        label: 'Go back',
        shortcut: goBackShortcut,
        section: 'Navigation',
        onExecute: () => navigateHistory(-1),
      },
      {
        id: 'go-forward',
        label: 'Go forward',
        shortcut: goForwardShortcut,
        section: 'Navigation',
        onExecute: () => navigateHistory(1),
      },
      ...(goToLineAvailable
        ? [
            {
              id: 'go-to-line',
              label: 'Go to line…',
              shortcut: isMac ? '\u2303+G' : 'Ctrl+G',
              section: 'Navigation',
              fillQuery: ':',
              onExecute: () => openCommandPalette(':'),
            },
          ]
        : []),
      {
        id: 'find',
        label: 'Find in document',
        shortcut: `${modKey}+F`,
        section: 'Navigation',
        onExecute: () => {
          setActiveModal('search');
          setSearchFocusTrigger((t) => t + 1);
        },
      },
    ];
    // The keys for these three are the desktop app's (browsers keep them for
    // their own tabs), so they show only there. The commands work anywhere.
    cmds.push({
      id: 'new-tab',
      label: 'New tab',
      shortcut: newTabShortcut,
      section: 'Tabs',
      onExecute: openFilePicker,
    });
    if (activeFilePath) {
      cmds.push({
        id: 'close-tab',
        label: 'Close tab',
        shortcut: closeTabShortcut,
        section: 'Tabs',
        // Through the same unsaved-changes guard as the tab's x.
        onExecute: () => closeTab(activeFilePath),
      });
    }
    if (activeFilePath && tabs.length > 1) {
      cmds.push(
        {
          id: 'move-tab-left',
          label: 'Move tab left',
          shortcut: moveTabLeftShortcut,
          section: 'Tabs',
          onExecute: () => moveActiveTabBy(-1),
        },
        {
          id: 'move-tab-right',
          label: 'Move tab right',
          shortcut: moveTabRightShortcut,
          section: 'Tabs',
          onExecute: () => moveActiveTabBy(1),
        },
      );
    }
    if (canReopenClosedTab) {
      cmds.push({
        id: 'reopen-closed-tab',
        label: 'Reopen closed tab',
        shortcut: reopenTabShortcut,
        section: 'Tabs',
        onExecute: () => {
          reopenClosedTab();
        },
      });
    }
    return cmds;
  }, [
    handleJumpToNext,
    handleJumpToPrev,
    switchTabByOffset,
    moveActiveTabBy,
    tabs.length,
    setActiveModal,
    setSearchFocusTrigger,
    openFilePicker,
    activeFilePath,
    closeTab,
    canReopenClosedTab,
    reopenClosedTab,
    navigateHistory,
    goToLineAvailable,
    openCommandPalette,
  ]);

  const viewCommands = useMemo((): Command[] => {
    const cmds: Command[] = [
      {
        id: 'toggle-sidebar',
        label: 'Toggle comments rail',
        shortcut: `${modKey}+\\`,
        section: 'View',
        onExecute: () => toggleCommentsSurface(),
      },
      {
        id: 'toggle-focus-mode',
        label: 'Toggle focus mode',
        shortcut: `${modKey}+.`,
        section: 'View',
        onExecute: () => toggleFocusMode(),
      },
      ...(activeFilePath && settings.enableFocus
        ? [
            {
              id: 'triage-document',
              label: 'Critique this document',
              section: 'View',
              onExecute: handleTriage,
            },
          ]
        : []),
      // The active file's ended decisions, reopened as a deck: on the first
      // unanswered card, else on the summary.
      ...(!focusDeckOpen && activeFilePath && resumeStartId !== undefined
        ? [
            {
              id: 'focus-resume-unsent',
              label: 'Critique: resume unsent decisions',
              section: 'View',
              onExecute: () => openResumedDeck(activeFilePath, resumeStartId),
            },
          ]
        : []),
      ...(focusDeckAvailable
        ? [
            {
              id: 'focus-resume',
              label: focusDeckOpen ? 'Critique: leave' : 'Critique: open',
              section: 'View',
              onExecute: () => {
                if (focusDeckOpen) {
                  focusNoteCommitRef.current?.();
                  exitFocusDeck();
                } else if (activeFileDeck) requestEnterFocusDeck(activeFileDeck.sessionId);
              },
            },
            // A resumed deck is never sent: this reaches a live deck only.
            ...(shownDeck?.kind !== 'resumed' || activeDeckAvailable
              ? [
                  {
                    id: 'focus-send',
                    label: 'Critique: go to summary',
                    section: 'View',
                    onExecute: () => {
                      // The deck on screen, else the one being opened (its ask may
                      // still be loading), else the active file's own.
                      const sessionId =
                        shownLiveDeck?.sessionId ?? focusSessionId ?? activeFileDeck?.sessionId;
                      if (sessionId) requestGoToSummary(sessionId);
                    },
                  },
                ]
              : []),
          ]
        : []),
      {
        id: 'view-rendered',
        label: 'Switch to rendered view',
        section: 'View',
        onExecute: () => switchView('rendered'),
      },
      {
        id: 'doc-width-narrow',
        label: 'Document width: Narrow',
        section: 'View',
        onExecute: () => updateDocWidth('narrow'),
      },
      {
        id: 'doc-width-default',
        label: 'Document width: Default',
        section: 'View',
        onExecute: () => updateDocWidth('default'),
      },
      {
        id: 'doc-width-wide',
        label: 'Document width: Wide',
        section: 'View',
        onExecute: () => updateDocWidth('wide'),
      },
      {
        id: 'prose-size-small',
        label: 'Prose size: Small',
        section: 'View',
        onExecute: () => updateProseSize('small'),
      },
      {
        id: 'prose-size-default',
        label: 'Prose size: Default',
        section: 'View',
        onExecute: () => updateProseSize('default'),
      },
      {
        id: 'prose-size-large',
        label: 'Prose size: Large',
        section: 'View',
        onExecute: () => updateProseSize('large'),
      },
      {
        id: 'toggle-keep-line-breaks',
        label: settings.keepLineBreaks ? 'Keep line breaks: Off' : 'Keep line breaks: On',
        section: 'View',
        onExecute: () => updateKeepLineBreaks(!settings.keepLineBreaks),
      },
      ...(editAvailable
        ? [
            {
              id: 'toggle-edit-mode',
              label: editMode ? 'Done editing' : 'Edit document',
              shortcut: `${modKey}+Shift+E`,
              section: 'View',
              onExecute: () => toggleEditMode(),
            },
          ]
        : []),
      {
        id: 'view-raw',
        label: 'Switch to raw markdown',
        section: 'View',
        onExecute: () => switchView('raw'),
      },
      {
        id: 'toggle-explorer',
        label: 'Toggle file explorer sidebar',
        shortcut: `${modKey}+B`,
        section: 'View',
        onExecute: () => toggleExplorerPane(),
      },
      {
        id: 'toggle-outline',
        label: 'Toggle document outline sidebar',
        shortcut: `${modKey}+Shift+O`,
        section: 'View',
        onExecute: toggleOutlinePane,
      },
    ];
    // The source editor draws no diff, so the toggle would do nothing there.
    if (currentSnapshot != null && !rawEditing) {
      cmds.push({
        id: 'toggle-diff-overlay',
        label: diffEnabled ? 'Hide diff' : 'Show diff',
        section: 'View',
        onExecute: handleDiffToggle,
      });
    }
    cmds.push({
      id: 'open-diagram-fullscreen',
      label: 'Open diagram in fullscreen',
      section: 'View',
      onExecute: () => {
        const blocks = document.querySelectorAll<HTMLElement>('.mermaid-block');
        if (blocks.length === 0) return;
        const center = window.innerHeight / 2;
        let best: HTMLElement | null = null;
        let bestDist = Infinity;
        for (const b of blocks) {
          const rect = b.getBoundingClientRect();
          const blockCenter = rect.top + rect.height / 2;
          const dist = Math.abs(blockCenter - center);
          if (dist < bestDist) {
            bestDist = dist;
            best = b;
          }
        }
        if (!best) return;
        const btn = best.querySelector<HTMLButtonElement>('.mermaid-block-expand');
        const source = btn?.dataset.mermaidSource;
        const blockIndex = Number(btn?.dataset.mermaidBlockIndex ?? '0');
        if (source) handleOpenMermaidFullscreen(source, blockIndex);
      },
    });
    return cmds;
  }, [
    switchView,
    updateDocWidth,
    updateProseSize,
    updateKeepLineBreaks,
    settings.keepLineBreaks,
    toggleOutlinePane,
    currentSnapshot,
    diffEnabled,
    rawEditing,
    handleDiffToggle,
    handleOpenMermaidFullscreen,
    toggleFocusMode,
    toggleExplorerPane,
    toggleCommentsSurface,
    editMode,
    editAvailable,
    toggleEditMode,
    handleTriage,
    settings.enableFocus,
    activeFilePath,
    focusDeckAvailable,
    focusDeckOpen,
    requestEnterFocusDeck,
    exitFocusDeck,
    activeFileDeck,
    shownLiveDeck?.sessionId,
    shownDeck?.kind,
    activeDeckAvailable,
    focusSessionId,
    requestGoToSummary,
    resumeStartId,
    openResumedDeck,
  ]);

  const fileCommands = useMemo((): Command[] => {
    const cmds: Command[] = [
      { id: 'reload-file', label: 'Reload file', section: 'File', onExecute: reloadFromDisk },
      {
        id: 'open-file',
        label: 'Open file',
        shortcut: `${modKey}+O`,
        section: 'File',
        onExecute: openFilePicker,
      },
      { id: 'open-folder', label: 'Open folder…', section: 'File', onExecute: openFolder },
    ];
    if (activeFilePath) {
      cmds.push({
        id: 'reveal-file',
        // "Show in Finder" on macOS, as the tab and explorer menus say.
        label: revealLabel,
        section: 'File',
        onExecute: () => revealInFinder(activeFilePath),
      });
      if (favoritesLoaded) {
        cmds.push({
          id: 'toggle-favorite',
          label: isFavorite(activeFilePath)
            ? 'Remove this file from Favorites'
            : 'Add this file to Favorites',
          section: 'File',
          onExecute: () => toggleFavoriteWithNotice(activeFilePath),
        });
      }
    }
    if (fileActionsOn) {
      cmds.push({
        id: 'new-file',
        label: 'New file…',
        section: 'File',
        onExecute: () => {
          // The folder the explorer was left in, else the active file's, but
          // not one the explorer shows as deleted.
          const dir = [
            explorerMemoryRef.current?.dir,
            activeFilePath ? getParentDir(activeFilePath) : '',
            explorerDir,
            homeDir,
          ].find((d) => d && d !== explorerGoneDirRef.current);
          if (dir) requestNewFile(dir);
        },
      });
      if (activeFilePath) {
        cmds.push(
          {
            id: 'rename-file',
            label: 'Rename file…',
            section: 'File',
            onExecute: () => requestRename(activeFilePath),
          },
          {
            id: 'duplicate-file',
            label: 'Duplicate file',
            section: 'File',
            onExecute: () => void requestDuplicate(activeFilePath),
          },
        );
        if (canTrash) {
          cmds.push({
            id: 'trash-file',
            label: `Move file to ${trashName}`,
            section: 'File',
            onExecute: () => void requestTrash(activeFilePath),
          });
        }
      }
    }
    if (nonFavoriteRecentFiles.length > 0) {
      cmds.push({
        id: 'clear-recent-files',
        label: 'Clear recent files',
        section: 'File',
        onExecute: clearRecentWithUndo,
      });
    }
    if (diffChunkCount > 0) {
      cmds.push({
        id: 'mark-reviewed',
        label: 'Mark reviewed',
        section: 'File',
        onExecute: handleMarkReviewed,
      });
    }
    return cmds;
  }, [
    reloadFromDisk,
    openFilePicker,
    handleMarkReviewed,
    diffChunkCount,
    activeFilePath,
    revealLabel,
    revealInFinder,
    nonFavoriteRecentFiles.length,
    clearRecentWithUndo,
    fileActionsOn,
    explorerDir,
    openFolder,
    homeDir,
    requestNewFile,
    requestRename,
    requestDuplicate,
    requestTrash,
    canTrash,
    trashName,
    isFavorite,
    toggleFavoriteWithNotice,
    favoritesLoaded,
  ]);

  const generalCommands = useMemo(
    (): Command[] => [
      {
        id: 'open-settings',
        label: 'Open settings',
        shortcut: `${modKey}+,`,
        section: 'General',
        onExecute: () => setActiveModal('settings'),
      },
      {
        id: 'keyboard-shortcuts',
        label: 'Keyboard shortcuts',
        shortcut: '?',
        section: 'General',
        onExecute: () => setActiveModal('shortcuts'),
      },
      {
        id: 'about',
        label: 'About md-redline',
        section: 'General',
        onExecute: () => openSettings('about'),
      },
      {
        id: 'theme-system',
        label: 'Theme: System',
        section: 'Theme',
        onExecute: () => setTheme('system'),
      },
      ...ALL_THEMES.map((t) => ({
        id: `theme-${t.key}`,
        label: `Theme: ${t.label}`,
        section: 'Theme',
        onExecute: () => setTheme(t.key),
      })),
    ],
    [setTheme, setActiveModal, openSettings],
  );

  const commentCommands = useMemo((): Command[] => {
    const cmds: Command[] = [];
    if (settings.enableResolve && commentCount > 0) {
      cmds.push({
        id: 'resolve-all',
        label: 'Resolve all open comments',
        section: 'Comments',
        onExecute: handleBulkResolve,
      });
    }
    // Either mode: a file can carry resolved markers with the workflow off (#159).
    if (resolvedCommentCount > 0) {
      cmds.push({
        id: 'delete-resolved',
        label: 'Clear resolved comments',
        section: 'Comments',
        onExecute: handleBulkDeleteResolved,
      });
    }
    // Gated on the total, not the open count: with the resolve workflow on, a
    // file whose comments are all resolved still has comments to delete.
    if (comments.length > 0 || draftSession.draftCount > 0) {
      cmds.push({
        id: 'delete-all',
        label: 'Delete all comments',
        section: 'Comments',
        // Destructive and unrecoverable, so it routes through the same confirm
        // step as the rail kebab and the list footer rather than firing bare.
        onExecute: () => setConfirmDeleteAll(true),
      });
    }
    // Gated on the markdown read when the palette opened, which covers a
    // committed selection and a pending touch or pen one alike.
    if (paletteSelectionMarkdown) {
      const markdown = paletteSelectionMarkdown;
      cmds.push({
        id: 'copy-selection-markdown',
        // Named for its subject, unlike the menu's "Copy as Markdown": nothing
        // sits under the cursor here, so the label has to say what it acts on.
        label: 'Copy selection as markdown',
        section: 'Selection',
        onExecute: () => void navigator.clipboard.writeText(markdown).catch(() => {}),
      });
    }
    // Same gate as the Hand off button (handoffStates and reviewOwnsSending),
    // not the open count, which also includes agent questions the reviewer
    // has not answered.
    if (activeFilePath && !reviewOwnsSending && canHandOff(handoffStates.get(activeFilePath))) {
      cmds.push({
        id: 'copy-agent-prompt',
        label: 'Hand off to agent (copy instructions)',
        section: 'Comments',
        onExecute: () => activeFilePath && handleHandoff([activeFilePath]),
      });
    }
    if (activeCommentId) {
      const activeComment = comments.find((c) => c.id === activeCommentId);
      if (activeComment) {
        const status = getEffectiveStatus(activeComment);
        // Resolve is a resolve-mode action; Reopen works in either mode.
        if (status === 'open' && settings.enableResolve) {
          cmds.push({
            id: 'resolve-active',
            label: 'Resolve active comment',
            shortcut: 'A',
            section: 'Comments',
            onExecute: () => handleResolve(activeCommentId),
          });
        }
        if (status === 'resolved') {
          cmds.push({
            id: 'unresolve-active',
            label: 'Reopen active comment',
            shortcut: 'U',
            section: 'Comments',
            onExecute: () => handleUnresolve(activeCommentId),
          });
        }
      }
      cmds.push({
        id: 'delete-active',
        label: 'Delete active comment',
        shortcut: 'D',
        section: 'Comments',
        onExecute: () => handleDelete(activeCommentId),
      });
    }
    return cmds;
  }, [
    commentCount,
    handoffStates,
    reviewOwnsSending,
    paletteSelectionMarkdown,
    resolvedCommentCount,
    settings.enableResolve,
    handleBulkResolve,
    handleBulkDeleteResolved,
    handleHandoff,
    activeFilePath,
    activeCommentId,
    comments,
    handleResolve,
    handleUnresolve,
    handleDelete,
    draftSession.draftCount,
  ]);

  // Cmd+Z's palette twin, named for what it would undo.
  const undoCommands = useMemo(
    (): Command[] =>
      undoAvailable
        ? [
            {
              id: 'undo-last',
              label: `Undo ${undoAvailable.what}`,
              shortcut: `${modKey}+Z`,
              section: 'General',
              onExecute: undoLast,
            },
          ]
        : [],
    [undoAvailable, undoLast],
  );

  const headingCommands = useMemo(
    (): Command[] =>
      tocHeadings.map((h) => ({
        id: `heading-${h.id}`,
        label: `${'\u2003'.repeat(h.level - 1)}${h.text}`,
        section: 'Headings' as const,
        onExecute: () => handleHeadingNavigate(h.id),
      })),
    [tocHeadings, handleHeadingNavigate],
  );

  // Cycles through pending questions on repeat invocations instead of
  // always landing on the first one.
  const askCycleIndexRef = useRef(0);
  const agentAskCommands = useMemo((): Command[] => {
    const cmds: Command[] = [];
    if (agentAsks.length > 0) {
      cmds.push({
        id: 'jump-next-agent-question',
        label:
          agentAsks.length === 1
            ? 'Jump to agent question'
            : `Jump to next agent question (${agentAsks.length} pending)`,
        section: 'Comments',
        onExecute: () => {
          const ask = agentAsks[askCycleIndexRef.current % agentAsks.length];
          askCycleIndexRef.current = (askCycleIndexRef.current + 1) % agentAsks.length;
          if (ask) requestCommentFocus(ask.id);
        },
      });
    }
    return cmds;
  }, [agentAsks, requestCommentFocus]);

  const paletteCommands = useMemo(
    () => [
      ...navigationCommands,
      ...viewCommands,
      ...fileCommands,
      ...generalCommands,
      ...undoCommands,
      ...commentCommands,
      ...agentAskCommands,
      ...headingCommands,
    ],
    [
      navigationCommands,
      viewCommands,
      fileCommands,
      generalCommands,
      undoCommands,
      commentCommands,
      agentAskCommands,
      headingCommands,
    ],
  );

  // The folder the permission card names, or null when the active file's path
  // has no derivable parent (`?file=~`, a Windows drive-relative path). Null
  // does not suppress the card: the picker still works from the active file,
  // and a refusal nobody reports is a blank sheet with no way out.
  const accessDeniedDir =
    errorKind === 'access-denied' && activeFilePath ? getParentDir(activeFilePath) || null : null;

  // The card replaces the document, so it may only do that when there is no
  // document to replace. `reloadFile` keeps the loaded content on failure, so
  // a directory that rotates away under an open file 403s a tab the user is
  // still reading; taking that over would hide their work behind a card with
  // no dismiss. Those tabs keep their content, and the reload's 403 shows the
  // page notice instead ("Lost access to this file's folder", with Allow).
  // Whether it loaded is the question, not whether it has text: a file can be empty.
  const showAccessRequest = errorKind === 'access-denied' && !activeTab?.lastSaved;

  // Every other load failure on a tab that never loaded takes the page too (a
  // red line over a blank sheet named no file and offered no way out). Gated on
  // the tab never having loaded, not on empty content: an empty file that
  // loaded, or a failed save, keeps its document and reports on the page notice.
  const showLoadError =
    errorKind === 'generic' && !!error && !!activeFilePath && !activeTab?.lastSaved;

  // A held version from disk the reader has to choose about, for the page
  // notice: typing (`edit`), comment work only (`read`), or a deleted file.
  const pageConflict: EditConflictKind | null = !activeHeld
    ? activeGoneOnDisk
      ? 'deleted'
      : null
    : isGone(activeHeld)
      ? 'gone'
      : activeFilePath && heldCommentWork(activeFilePath)
        ? 'read'
        : 'edit';
  const pageNoticeShown = hasPageNotice({
    editConflict: pageConflict,
    error,
    errorKind,
    accessRequestShown: showAccessRequest,
    loadErrorShown: showLoadError,
  });
  // The Critique deck on a narrow window hides the document pane; the page
  // notice then floats over the deck instead, so its choices stay in reach.
  // Retries of a failed reload still out, per file, with the error each was
  // for. Here, not in the notice, so the state follows the file across tab
  // switches and the notice moving to or from the Critique deck; and keyed on
  // the error, so a newer failure offers Retry again at once.
  const [reloadRetries, setReloadRetries] = useState<ReadonlyMap<string, number | undefined>>(
    () => new Map(),
  );
  const activeErrorAt = activeTab?.errorAt;
  const reloadRetrying =
    !!activeFilePath &&
    reloadRetries.has(activeFilePath) &&
    reloadRetries.get(activeFilePath) === activeErrorAt;
  const handleRetryReload = useCallback(() => {
    const path = activeFilePath;
    if (!path) return;
    const at = activeErrorAt;
    setReloadRetries((m) => new Map(m).set(path, at));
    void retryReload().finally(() =>
      setReloadRetries((m) => {
        if (!m.has(path) || m.get(path) !== at) return m;
        const next = new Map(m);
        next.delete(path);
        return next;
      }),
    );
  }, [activeFilePath, activeErrorAt, retryReload]);
  const deckCoversDoc = focusDeckOpen && narrowWindow && !fullDocument;
  const renderPageNotice = (getScroller: () => HTMLElement | null, overDeck: boolean) => (
    <PageNotice
      editConflict={pageConflict}
      onKeepEdits={keepEditsOverDisk}
      onTakeDisk={takeDiskOverEdits}
      onDiscard={discardDeletedFile}
      error={error}
      errorKind={errorKind}
      accessRequestShown={showAccessRequest}
      loadErrorShown={showLoadError}
      onTrustFolder={() => handleTrustFolder(accessDeniedDir)}
      onRetry={handleRetryReload}
      retrying={reloadRetrying}
      // The find bar is in the document pane, which the deck covers.
      belowFind={showSearch && !overDeck}
      unsavedEdits={activeFilePath ? fileSync.isDirty(activeFilePath) : false}
      getScroller={getScroller}
    />
  );

  // If the card is still up after a completed grant, the folder the user picked
  // does not contain the file. See `sawGrant` above.
  useEffect(() => {
    if (!showAccessRequest) setSawGrant(false);
  }, [showAccessRequest]);

  // A sent comment the reviewer has reworded, reopened or replied on since stays
  // out of this list until that goes out, so its card agrees with the banner's
  // Send count. `commentStanding` is rebuilt whenever any tab's text changes, so the list is
  // keyed by its contents (NUL cannot appear in an id): the viewer re-lays its
  // highlights whenever this identity changes, and that must not happen for an
  // edit that leaves the sent set alone.
  const sentCommentIdsKey = useMemo(() => {
    const standing = activeFilePath ? commentStanding.get(activeFilePath) : undefined;
    if (!standing) return '';
    const sent = reviewSessions
      .filter((s) => s.filePaths.includes(activeFilePath!))
      .map(sentInSession);
    return [...standing.keys()].filter((id) => isCommentSent(id, sent, standing)).join('\0');
  }, [activeFilePath, reviewSessions, commentStanding]);
  const sentCommentIds = useMemo(
    () => (sentCommentIdsKey ? sentCommentIdsKey.split('\0') : []),
    [sentCommentIdsKey],
  );
  // LiveEditor takes a Set (its sent-comment compartment reconfigures on
  // identity change), so build it once per sentCommentIds change rather than
  // handing the editor a fresh Set every render.
  const sentCommentIdSet = useMemo(() => new Set(sentCommentIds), [sentCommentIds]);
  const activeHandedOff = activeFilePath ? handedOff.records.get(activeFilePath) : undefined;
  const activeFileOnOffer = reviewSessions.some(
    (s) => s.origin !== 'agent' && activeFilePath !== null && s.filePaths.includes(activeFilePath),
  );
  const cardMarks = useMemo(
    () => givenMarks(comments, activeHandedOff, sentCommentIdSet, activeFileOnOffer),
    [comments, activeHandedOff, sentCommentIdSet, activeFileOnOffer],
  );
  // The comments taken out of the open file that can be put back, the last one first.
  const activeRemoved = stillKept(
    (activeFilePath && removedRecords.get(activeFilePath)) || NONE_REMOVED,
  );
  const removedShown = useMemo(() => {
    if (!activeFilePath || activeRemoved.length === 0) return NO_COMMENTS;
    const there = new Map(comments.map((c) => [c.id, c]));
    return activeRemoved
      .map((r) => r.comment)
      .filter(
        (c) =>
          !hasWords(there.get(c.id), c) &&
          isStillUnsent(c, activeFilePath, activeHandedOff, reviewSessions),
      )
      .reverse();
  }, [activeFilePath, activeRemoved, activeHandedOff, comments, reviewSessions]);
  const nothingRemoved = removedShown.length === 0;
  useEffect(() => {
    if (nothingRemoved) setActiveModal((m) => (m === 'removedComments' ? null : m));
  }, [nothingRemoved, setActiveModal]);
  const closeRemoved = useCallback(() => setActiveModal(null), [setActiveModal]);

  // Tab badges answer "does this file have open comments", so they include
  // agent-initiated ones. The handoff button counts what it sends
  // (handoffCounts).
  const tabCommentCounts = useMemo(() => {
    const merged = new Map<string, number>();
    for (const [path, count] of commentCounts) {
      merged.set(path, count + (agentCommentCounts.get(path) ?? 0));
    }
    return merged;
  }, [commentCounts, agentCommentCounts]);

  // What is left in the review's other files, after the comments in the List
  // view and the drawer (#504). The review is the one the row shows, as long as
  // the active file is in it.
  const openElsewhere = useCallback(
    (path: string) => {
      recordNavJumpRef.current();
      if (!openUnloaded(path)) switchTab(path);
      jumpOnceLoaded(path, { firstOpen: true });
    },
    [openUnloaded, switchTab, jumpOnceLoaded],
  );
  const elsewhere = useMemo(() => {
    if (!activeFilePath) return null;
    const covering = shownReviewSessions.filter((s) => s.filePaths.includes(activeFilePath));
    const review = covering.find((s) => s.id === shownReview?.id) ?? covering[0];
    if (!review) return null;
    const files = elsewhereInReview(review.filePaths, activeFilePath, tabs, tabCommentCounts);
    return <ElsewhereInReview files={files} onOpen={openElsewhere} />;
  }, [activeFilePath, shownReviewSessions, shownReview?.id, tabs, tabCommentCounts, openElsewhere]);

  // What the review row goes by: a tab with no text yet, or one whose file
  // could not be read, says nothing about the comments in it.
  const { readCommentCounts, loadingFiles } = useMemo(() => {
    const unread = tabs.filter((t) => !t.rawMarkdown && (t.isLoading || t.error !== null));
    const without = new Set(unread.map((t) => t.filePath));
    return {
      readCommentCounts: new Map([...commentCounts].filter(([path]) => !without.has(path))),
      loadingFiles: new Set(unread.filter((t) => t.isLoading).map((t) => t.filePath)),
    };
  }, [tabs, commentCounts]);

  // The main column's first layout depends on things that arrive
  // separately: settings (Document width), the open review sessions (the
  // banner above the chrome row), which document opens first, and that
  // document's content (whose comments decide the rail's gutter). Shown
  // before all of them, it paints at the defaults and then jumps. It stays
  // hidden until they have arrived, and never hides again: later changes are
  // the reader's or an agent's, not start-up. STARTUP_REVEAL_MS caps the wait
  // if a request never answers.
  const startupTargetKnown = initialTargetKnown && reviewTargetKnown;
  const firstDocumentSettled = startupTargetKnown && (!activeFilePath || !firstLoadInProgress);
  // Whether any overlay App renders is open: a modal (palette, file opener,
  // find bar, settings, shortcuts), a confirm dialog, the comments drawer, the
  // Mermaid fullscreen view, a context menu. Two things ask, and they ask the
  // same question, so this is the one list (Back and Forward ask it without
  // the find bar).
  const overlayOpenBesidesModal =
    pendingClose !== null ||
    confirmDeleteAll ||
    drawerOpen ||
    // activeModal becomes 'mermaidFullscreen' too, but from an effect a
    // commit after the view opens. The start-up reveal has to happen in the
    // render that opens it, so the view's own state is asked directly.
    mermaidFullscreen.isOpen ||
    viewerCtxMenu.isOpen ||
    explorerCtxMenu.isOpen ||
    tabCtxMenu.isOpen ||
    sidebarCtxMenu.isOpen;
  const overlayOpen = activeModal !== null || overlayOpenBesidesModal;
  overlayOpenRef.current = overlayOpen;
  // Back and Forward wait for every overlay but the find bar, which leaves the
  // document in use, including those Escape asks about below.
  navBlockedRef.current = () =>
    (activeModal !== null && activeModal !== 'search') ||
    overlayOpenBesidesModal ||
    document.querySelector('[role="alertdialog"], [role="menu"], [data-review-popover]') !== null;
  // An Escape pressed while one is open closes it and leaves the selection,
  // and an expanded comment draft, alone (#100). Read when Escape goes down,
  // so it is reassigned every render.
  escapeOwnedElsewhereRef.current = () =>
    overlayOpen ||
    // A confirm dialog of the rail's or the list's own, or a menu of the
    // strip's (the narrow View menu), whose open state this component cannot
    // see.
    document.querySelector('[role="alertdialog"], [role="menu"], [data-review-popover]') !== null;
  // And one opened during start-up (Cmd+K, Cmd+O, Cmd+F, a dialog, a menu) is
  // the reader asking for the page now. None of them are portaled: they render
  // inside the main column, where visibility: hidden would leave them
  // invisible and their autofocus failing, so typed text went nowhere. The
  // column is revealed in the same render that opens one. The rail's and the
  // list's own confirm dialogs need no state here: they open only from the
  // rail or the drawer, and the rail is hidden with the column while the
  // drawer is an overlay of its own.
  const [startupLaidOut, setStartupLaidOut] = useState(false);
  if (
    !startupLaidOut &&
    (overlayOpen ||
      startupCapElapsed ||
      (settingsHydrated && reviewSessionsFetched && firstDocumentSettled))
  ) {
    setStartupLaidOut(true);
  }
  // The cap also ends the explorer's wait for its folder. The cap, not the
  // reveal: an overlay revealing the column early would otherwise mount the
  // explorer before start-up has chosen its folder.
  const explorerDirKnown = startupTargetKnown || startupCapElapsed;
  // Exactly when the FileExplorer below is rendered.
  const explorerMounted =
    !focusMode && explorerVisible && leftPanelView === 'explorer' && explorerDirKnown;
  explorerMountedRef.current = explorerMounted;
  // A request the mounted explorer has seen is dropped: its effects ran
  // before this one in the same commit, and it keeps what it took from the
  // request itself. Left in place, the request would replay at the next
  // mount (the panel unmounts whenever it is hidden); what it still holds
  // when hidden it hands back itself. Turning the setting off drops them all.
  useEffect(() => {
    if (!explorerMounted && fileActionsOn) return;
    if (!fileActionsOn) explorerPendingRef.current = null;
    if (explorerCreateRequest) setExplorerCreateRequest(null);
    if (explorerRenameRequest) setExplorerRenameRequest(null);
    if (explorerFlashRequest) setExplorerFlashRequest(null);
  }, [
    explorerMounted,
    fileActionsOn,
    explorerCreateRequest,
    explorerRenameRequest,
    explorerFlashRequest,
  ]);

  const page = (
    <div
      data-app-root
      className="h-screen flex flex-col bg-frame"
      data-edit-mode={editMode || undefined}
      data-composing={(editMode && selection && !isPending) || undefined}
    >
      {/* --window-gutter / --window-gutter-top: a desktop shell sets the
          gutter around the panels so it stays the same on screen at every
          zoom, and the top rows center on its window controls. */}
      <div
        className="flex-1 min-h-0 flex"
        style={{
          padding: 'var(--window-gutter, 0.5rem)',
          paddingTop: 'var(--window-gutter-top, var(--window-gutter, 0.5rem))',
        }}
      >
        <ReadingPositionCapture
          path={activeFilePath}
          view={readingView}
          onLeave={captureLeftPosition}
        />
        {/* Full-height left sidebar: expanded panel or slim icon rail. It owns
          the window's left edge top to bottom (the chrome row starts to its
          right). Hidden entirely in focus mode. */}
        {!focusMode && (
          <>
            <div
              className={`relative rounded-[10px] outline outline-1 outline-border -outline-offset-1 bg-surface-secondary shrink-0 overflow-hidden ${
                explorerVisible ? '' : 'mr-2'
              }`}
              data-sidebar-opening={sidebarOpening || undefined}
              style={{
                width: explorerVisible ? explorerWidth : 40,
                // A desktop shell whose window controls sit over this corner
                // sets --window-rail-top to start the collapsed rail lower,
                // level with the page. Collapsing drops it at once, before
                // the width shrinks under the controls; opening raises it
                // 150ms into the 200ms widening, when even the narrowest
                // panel holds them at the smallest zoom.
                marginTop: explorerVisible ? 0 : 'var(--window-rail-top, 0px)',
                transition: isDragging
                  ? undefined
                  : explorerVisible
                    ? 'width 200ms ease-in-out, margin-top 120ms ease-out 150ms'
                    : 'width 200ms ease-in-out',
              }}
            >
              {/* Expanded panel. Fixed width so its content clips during the
                  width animation instead of reflowing. Mounted only while
                  open (the container keeps animating). */}
              {explorerVisible && (
                <div
                  className="h-full flex flex-col"
                  style={{ width: explorerWidth }}
                  data-sidebar-panel
                  data-drop-highlight={dropHighlight === 'folder' ? '' : undefined}
                >
                  {/* Top row: the Explorer and Outline switch, and close. Its
                    34px matches the tab strip's top row (the tabs, or the
                    strip's controls when a narrow strip moves them above the
                    tabs), so the two rows share a center line. Its left padding reads
                    --window-inset-left, which a desktop shell sets here to clear
                    its window controls; when that leaves the row too narrow,
                    the two switches drop to icons (useLabelsFit, measured). */}
                  <div
                    ref={sidebarTopRef}
                    data-sidebar-top
                    className="h-[34px] flex items-center gap-1 pr-2 shrink-0"
                    style={{ paddingLeft: 'calc(var(--window-inset-left, 0px) + 0.25rem)' }}
                  >
                    <div ref={sidebarSwitchRef} className="min-w-0 flex items-center gap-0.5">
                      <button
                        onClick={() => setLeftPanelView('explorer')}
                        className={`px-2.5 py-1.5 rounded text-xs font-medium whitespace-nowrap transition-colors ${
                          leftPanelView === 'explorer'
                            ? 'bg-surface-inset text-content'
                            : 'text-content-muted hover:text-content-secondary hover:bg-tint/50'
                        }`}
                        title="File explorer"
                      >
                        <svg
                          className={`w-3.5 h-3.5 inline-block -mt-0.5 ${switchLabelsFit ? 'mr-1' : ''}`}
                          fill="none"
                          viewBox="0 0 24 24"
                          stroke="currentColor"
                          strokeWidth={2}
                        >
                          <path
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            d="M3.75 9.776c.112-.017.227-.026.344-.026h15.812c.117 0 .232.009.344.026m-16.5 0a2.25 2.25 0 00-1.883 2.542l.857 6a2.25 2.25 0 002.227 1.932H19.05a2.25 2.25 0 002.227-1.932l.857-6a2.25 2.25 0 00-1.883-2.542m-16.5 0V6A2.25 2.25 0 016 3.75h3.879a1.5 1.5 0 011.06.44l2.122 2.12a1.5 1.5 0 001.06.44H18A2.25 2.25 0 0120.25 9v.776"
                          />
                        </svg>
                        <span className={switchLabelsFit ? undefined : 'sr-only'}>Explorer</span>
                      </button>
                      <button
                        onClick={() => setLeftPanelView('outline')}
                        className={`px-2.5 py-1.5 rounded text-xs font-medium whitespace-nowrap transition-colors ${
                          leftPanelView === 'outline'
                            ? 'bg-surface-inset text-content'
                            : 'text-content-muted hover:text-content-secondary hover:bg-tint/50'
                        }`}
                        title="Document outline"
                      >
                        <svg
                          className={`w-3.5 h-3.5 inline-block -mt-0.5 ${switchLabelsFit ? 'mr-1' : ''}`}
                          fill="none"
                          viewBox="0 0 24 24"
                          stroke="currentColor"
                          strokeWidth={2}
                        >
                          <path
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            d="M8.25 6.75h12M8.25 12h12m-12 5.25h12M3.75 6.75h.007v.008H3.75V6.75zm.375 0a.375.375 0 11-.75 0 .375.375 0 01.75 0zM3.75 12h.007v.008H3.75V12zm.375 0a.375.375 0 11-.75 0 .375.375 0 01.75 0zm-.375 5.25h.007v.008H3.75v-.008zm.375 0a.375.375 0 11-.75 0 .375.375 0 01.75 0z"
                          />
                        </svg>
                        <span className={switchLabelsFit ? undefined : 'sr-only'}>Outline</span>
                      </button>
                    </div>
                    <button
                      onClick={() => setExplorerVisible(false)}
                      className="ml-auto shrink-0 p-1 rounded-md text-content-muted hover:text-content-secondary hover:bg-tint transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                      title="Close panel"
                      aria-label="Close panel"
                    >
                      <svg
                        className="w-3.5 h-3.5"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth={2}
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          d="M6 18L18 6M6 6l12 12"
                        />
                      </svg>
                    </button>
                  </div>
                  {/* Panel content. Hidden with the main column until start-up
                    has laid out, so the explorer's first listing is not
                    painted ahead of the page it sits beside. */}
                  {leftPanelView === 'explorer' ? (
                    <div
                      className="flex-1 min-h-0 flex flex-col"
                      style={{ visibility: startupLaidOut ? undefined : 'hidden' }}
                    >
                      {explorerDirKnown && (
                        <FileExplorer
                          initialDir={explorerDir}
                          placement={explorerPlace.n}
                          revealNonce={explorerRevealNonce}
                          revealPath={explorerRevealPath}
                          revealConsumedNonce={explorerRevealConsumedRef.current}
                          onRevealConsumed={handleExplorerRevealConsumed}
                          activeFilePath={activeFilePath}
                          homeDir={homeDir}
                          onOpenFile={handleExplorerOpenFile}
                          onOpenFileInBackground={handleExplorerOpenFileInBackground}
                          onClose={() => setExplorerVisible(false)}
                          onContextMenu={handleExplorerContextMenu}
                          isFavorite={favoritesLoaded ? isFavorite : undefined}
                          onActivateOtherFile={handleOtherFileActivate}
                          otherFileHint={PAGE_IS_LOCAL ? revealLabel : undefined}
                          onTrustFolder={handleTrustFolder}
                          trustPending={trustFolderPending}
                          grantNonce={grantNonce}
                          grantedDir={grantedDir}
                          memory={getExplorerMemory}
                          onRemember={rememberExplorer}
                          treeMemory={getExplorerTree}
                          onTreeChange={rememberExplorerTree}
                          pendingRequests={getExplorerPending}
                          onPendingRequests={rememberExplorerPending}
                          hideHeader
                          fileActions={explorerFileActions}
                          listingNonce={explorerListingNonce}
                          renameRequest={explorerRenameRequest}
                          createRequest={explorerCreateRequest}
                          onFolderGone={noteExplorerGone}
                          flashRequest={explorerFlashRequest}
                        />
                      )}
                    </div>
                  ) : (
                    <TableOfContents
                      headings={tocHeadings}
                      activeHeadingId={activeHeadingId}
                      onHeadingClick={handleHeadingNavigate}
                    />
                  )}
                  {/* Settings pinned at the sidebar's bottom corner */}
                  <div className="shrink-0 border-t border-border-subtle flex items-center px-2 py-1">
                    <IconButton
                      size="md"
                      onClick={() => setActiveModal('settings')}
                      title={`Settings (${getPrimaryModifierLabel()}+,)`}
                    >
                      <svg fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          d="M9.594 3.94c.09-.542.56-.94 1.11-.94h2.593c.55 0 1.02.398 1.11.94l.213 1.281c.063.374.313.686.645.87.074.04.147.083.22.127.325.196.72.257 1.075.124l1.217-.456a1.125 1.125 0 011.37.49l1.296 2.247a1.125 1.125 0 01-.26 1.431l-1.003.827c-.293.241-.438.613-.43.992a7.723 7.723 0 010 .255c-.008.378.137.75.43.991l1.004.827c.424.35.534.955.26 1.43l-1.298 2.247a1.125 1.125 0 01-1.369.491l-1.217-.456c-.355-.133-.75-.072-1.076.124a6.47 6.47 0 01-.22.128c-.331.183-.581.495-.644.869l-.213 1.281c-.09.543-.56.941-1.11.941h-2.594c-.55 0-1.019-.398-1.11-.94l-.213-1.281c-.062-.374-.312-.686-.644-.87a6.52 6.52 0 01-.22-.127c-.325-.196-.72-.257-1.076-.124l-1.217.456a1.125 1.125 0 01-1.369-.49l-1.297-2.247a1.125 1.125 0 01.26-1.431l1.004-.827c.292-.24.437-.613.43-.991a6.932 6.932 0 010-.255c.007-.38-.138-.751-.43-.992l-1.004-.827a1.125 1.125 0 01-.26-1.43l1.297-2.247a1.125 1.125 0 011.37-.491l1.216.456c.356.133.751.072 1.076-.124.072-.044.146-.086.22-.128.332-.183.582-.495.644-.869l.214-1.28z"
                        />
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"
                        />
                      </svg>
                    </IconButton>
                    <div className="ml-auto min-w-0">
                      <AuthorButton author={author} onAuthorChange={setAuthor} />
                    </div>
                  </div>
                </div>
              )}

              {/* Collapsed icon rail: sits under the pinned logo, mounted only
                while collapsed. */}
              {!explorerVisible && (
                <div
                  data-sidebar-rail
                  data-drop-highlight={dropHighlight === 'folder' ? '' : undefined}
                  className="absolute inset-y-0 left-0 w-10 flex flex-col items-center pb-1 gap-1.5"
                  // The collapsed form of the open panel, item for item: its
                  // first icon sits on the 34px row the panel's Explorer and
                  // Outline switch (and the strip's top row) share, and no logo. A desktop
                  // shell whose window controls sit over this corner sets
                  // --window-inset-top to push the icons below them, or
                  // --window-rail-top (on the container above) to start the
                  // whole rail below them.
                  style={{ paddingTop: 'calc(var(--window-inset-top, 0px) + 5px)' }}
                >
                  <IconButton
                    size="md"
                    onClick={() => {
                      setExplorerVisible(true);
                      setLeftPanelView('explorer');
                    }}
                    title={`Show Explorer (${getPrimaryModifierLabel()}+B)`}
                  >
                    <svg fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        d="M3.75 9.776c.112-.017.227-.026.344-.026h15.812c.117 0 .232.009.344.026m-16.5 0a2.25 2.25 0 00-1.883 2.542l.857 6a2.25 2.25 0 002.227 1.932H19.05a2.25 2.25 0 002.227-1.932l.857-6a2.25 2.25 0 00-1.883-2.542m-16.5 0V6A2.25 2.25 0 016 3.75h3.879a1.5 1.5 0 011.06.44l2.122 2.12a1.5 1.5 0 001.06.44H18A2.25 2.25 0 0120.25 9v.776"
                      />
                    </svg>
                  </IconButton>
                  <IconButton
                    size="md"
                    onClick={() => {
                      setExplorerVisible(true);
                      setLeftPanelView('outline');
                    }}
                    title="Show Outline"
                  >
                    <svg fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        d="M8.25 6.75h12M8.25 12h12m-12 5.25h12M3.75 6.75h.007v.008H3.75V6.75zm.375 0a.375.375 0 11-.75 0 .375.375 0 01.75 0zM3.75 12h.007v.008H3.75V12zm.375 0a.375.375 0 11-.75 0 .375.375 0 01.75 0zm-.375 5.25h.007v.008H3.75v-.008zm.375 0a.375.375 0 11-.75 0 .375.375 0 01.75 0z"
                      />
                    </svg>
                  </IconButton>
                  <div className="flex-1" />
                  <IconButton
                    size="md"
                    onClick={() => setActiveModal('settings')}
                    title={`Settings (${getPrimaryModifierLabel()}+,)`}
                  >
                    <svg fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        d="M9.594 3.94c.09-.542.56-.94 1.11-.94h2.593c.55 0 1.02.398 1.11.94l.213 1.281c.063.374.313.686.645.87.074.04.147.083.22.127.325.196.72.257 1.075.124l1.217-.456a1.125 1.125 0 011.37.49l1.296 2.247a1.125 1.125 0 01-.26 1.431l-1.003.827c-.293.241-.438.613-.43.992a7.723 7.723 0 010 .255c-.008.378.137.75.43.991l1.004.827c.424.35.534.955.26 1.43l-1.298 2.247a1.125 1.125 0 01-1.369.491l-1.217-.456c-.355-.133-.75-.072-1.076.124a6.47 6.47 0 01-.22.128c-.331.183-.581.495-.644.869l-.213 1.281c-.09.543-.56.941-1.11.941h-2.594c-.55 0-1.019-.398-1.11-.94l-.213-1.281c-.062-.374-.312-.686-.644-.87a6.52 6.52 0 01-.22-.127c-.325-.196-.72-.257-1.076-.124l-1.217.456a1.125 1.125 0 01-1.369-.49l-1.297-2.247a1.125 1.125 0 01.26-1.431l1.004-.827c.292-.24.437-.613.43-.991a6.932 6.932 0 010-.255c.007-.38-.138-.751-.43-.992l-1.004-.827a1.125 1.125 0 01-.26-1.43l1.297-2.247a1.125 1.125 0 011.37-.491l1.216.456c.356.133.751.072 1.076-.124.072-.044.146-.086.22-.128.332-.183.582-.495.644-.869l.214-1.28z"
                      />
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"
                      />
                    </svg>
                  </IconButton>
                </div>
              )}
            </div>
            {explorerVisible && (
              <div className="w-2 shrink-0 flex justify-center">
                <div
                  className="w-px cursor-col-resize hover:bg-primary/30 active:bg-primary/50 transition-colors relative group resize-divider"
                  onPointerDown={onResizeStart('explorer')}
                >
                  {/* The hit target, not the 1px line you can see; see
                  .resize-hit in index.css for why it widens only for touch. */}
                  <div className="resize-hit" />
                </div>
              </div>
            )}
          </>
        )}

        {/* Main column: the document panel, with the review band on top while
          a review is shown */}
        <div
          data-main-column
          className="flex-1 min-w-0 flex flex-col"
          style={{ visibility: startupLaidOut ? undefined : 'hidden' }}
        >
          <>
            <div className="flex-1 flex min-h-0 relative">
              {/* Markdown viewer */}
              <div
                className="flex-1 min-h-0 min-w-0 relative panel-center flex flex-col"
                data-doc-panel
                data-drop-highlight={dropHighlight === 'files' ? '' : undefined}
                data-prose-font={settings.proseFont}
                data-prose-size={settings.proseSize}
              >
                <DocStrip
                  hasDocument={!!activeFilePath}
                  onCritique={
                    activeFilePath && settings.enableFocus && !focusDeckOpen
                      ? critiqueButton.run
                      : undefined
                  }
                  critiqueTitle={critiqueButton.title}
                  critiqueCount={critiqueButton.count}
                  focusMode={focusMode}
                  onExitFocus={focusDeckOpen ? exitFocusDeck : exitFocusMode}
                  // Progress lives in the deck's own bar; the chip is the way out.
                  focusLabel={shownDeck ? 'Leave critique' : undefined}
                  focusTitle={focusDeckOpen ? 'Leave critique' : undefined}
                  tabs={
                    <TabBar
                      tabs={tabBarTabs}
                      activeFilePath={activeFilePath}
                      commentCounts={tabCommentCounts}
                      resolvedCommentCounts={resolvedCommentCounts}
                      reviewFilePaths={reviewFilePaths}
                      onSwitchTab={switchTab}
                      onCloseTab={closeTab}
                      onOpenFile={openFilePicker}
                      onMoveTab={moveTab}
                      onTabContextMenu={handleTabContextMenu}
                    />
                  }
                  viewMode={viewMode}
                  liveEdit={editMode}
                  liveEditDisabledReason={
                    isLoading
                      ? 'Wait for the document to load'
                      : error && !editMode
                        ? 'The document did not load'
                        : undefined
                  }
                  onLiveEditToggle={editAvailable ? toggleEditMode : undefined}
                  editSaveState={saveFailures.length > 0 ? 'failed' : saveIndicator}
                  onShowSaveFailure={() => setDismissedSaveFailures(new Set())}
                  onViewModeChange={(mode) =>
                    afterGlide(() => {
                      changeViewModeRef.current(mode);
                      // Not while editing: the source editor draws no diff.
                      if (mode === 'raw' && !editMode) {
                        if (diffChunkCount > 0) {
                          setDiffEnabled(true);
                          setDiffPending(false);
                        }
                      }
                    })
                  }
                  hasDiffSnapshot={currentSnapshot != null}
                  // What is drawn: raw editing keeps the diff on but draws
                  // none, so the item reads as off there. The pending dot
                  // still follows the setting, as it did.
                  diffEnabled={diffDrawn}
                  diffPending={diffPending && !diffEnabled}
                  diffChunkCount={diffChunkCount}
                  onDiffToggle={handleDiffToggle}
                  diffUnavailableReason={rawEditing ? RAW_EDIT_DIFF_REASON : undefined}
                  searchActive={showSearch}
                  onSearch={() => {
                    if (showSearch) {
                      handleSearchClose();
                    } else {
                      setActiveModal('search');
                      setSearchFocusTrigger((t) => t + 1);
                    }
                  }}
                  onCopyDocument={handleCopyDocument}
                  copyFeedback={copyFeedback}
                  comments={
                    <CommentsButton
                      surfaceVisible={commentsSurfaceVisible}
                      openCount={commentCount}
                      draftCount={draftSession.draftCount}
                      draftsLoading={draftSession.draftsLoading}
                      toggleLabel={`Toggle comments rail (${getPrimaryModifierLabel()}+\\)`}
                      onToggle={toggleCommentsSurface}
                      density={railCapable && geometry.railFits ? railDensity : null}
                      onDensityChange={pickRailDensity}
                      resolvedCount={resolvedCommentCount}
                      totalCount={comments.length}
                      resolveEnabled={settings.enableResolve}
                      onJumpPrev={handleJumpToPrev}
                      onJumpNext={handleJumpToNext}
                      onBulkResolve={handleBulkResolve}
                      onBulkDeleteResolved={handleBulkDeleteResolved}
                      onBulkDelete={handleDeleteAll}
                      removedCount={removedShown.length}
                      onShowRemoved={() => setActiveModal('removedComments')}
                      filePath={activeFilePath}
                    />
                  }
                  handOff={
                    // Steps aside while a user review owns sending (reviewOwnsSending).
                    activeFilePath && !reviewOwnsSending ? (
                      <HandOffButton
                        activeFilePath={activeFilePath}
                        states={handoffStatesOutsideReviews}
                        onCopyAgentPrompt={handleHandoff}
                        // Same condition as onCritique above: joined to it.
                        joined={settings.enableFocus && !focusDeckOpen}
                      />
                    ) : null
                  }
                />
                {/* The page: the only white surface in the main column. The
                    tabs above sit on the frame and the active one joins this
                    edge, like a folder tab. Isolated, so its overlays (find
                    bar, breadcrumb, access and empty-state cards, all z-20)
                    stay under the strip's menus. */}
                <div
                  data-doc-page-surface
                  className="isolate flex-1 min-h-0 flex flex-col bg-surface border border-border rounded-[10px]"
                >
                  {/* The page clips here rather than on the card, so the docked
                      review row's menus can hang past the card's edges. The
                      radius follows the card's (squared when a tab is flush). */}
                  <div className="flex-1 min-h-0 flex flex-col overflow-clip rounded-[inherit]">
                    <PageLoadingLine
                      // A first load only: a reload keeps the document on
                      // screen, and a row appearing above it would shove it down.
                      // The load-error card says a retry is running itself.
                      isLoading={firstLoadInProgress && !showLoadError}
                    />
                    <CardDraftNotice
                      setAside={setAsideCardDrafts}
                      onCopy={(text) =>
                        void navigator.clipboard.writeText(text).then(
                          () => showToast('Copied.', 'success'),
                          () => showToast("Couldn't copy the draft.", 'error'),
                        )
                      }
                      onDiscard={discardSetAsideCardDraft}
                    />
                    <DiffBar
                      diffEnabled={diffDrawn}
                      referenceLabel={
                        diffDrawn && currentReference && diffChunkCount > 0
                          ? formatReferenceLabel(currentReference)
                          : undefined
                      }
                      diffChunkCount={diffChunkCount}
                      onDiffPrev={() => {
                        if (rawEditing) return;
                        if (viewMode === 'raw') rawViewRef.current?.diffPrev();
                        else if (editMode) liveEditorRef.current?.diffPrev();
                        else renderedDiffRef.current?.prev();
                      }}
                      onDiffNext={() => {
                        if (rawEditing) return;
                        if (viewMode === 'raw') rawViewRef.current?.diffNext();
                        else if (editMode) liveEditorRef.current?.diffNext();
                        else renderedDiffRef.current?.next();
                      }}
                      onMarkReviewed={handleMarkReviewed}
                      onDiffToggle={handleDiffToggle}
                      toggleUnavailableReason={rawEditing ? RAW_EDIT_DIFF_REASON : undefined}
                    />
                    <div className="flex-1 min-h-0 flex flex-col">
                      {/* A refused folder covers the document rather than leaving a
                    blank sheet behind an error strip: the ask belongs on the
                    surface the user is looking at. It covers rather than
                    replaces because the viewer and the scroll container carry
                    state that only re-derives on mount — usePageGeometry
                    observes containerRef once, and the viewers are what report
                    the search match count — so unmounting them here left the
                    document rail-less and the search count stale once the
                    grant landed. */}
                      <div
                        data-focus-layout={focusDeckOpen ? 'deck' : undefined}
                        className="relative flex-1 min-h-0 flex flex-row overflow-clip"
                        ref={focusLayoutRef}
                      >
                        {/* The deck covers the document pane (narrow window): the
                            page notice floats over the deck instead, so its
                            choices stay in reach. On the layout, not in the deck's
                            column, so it shows while the deck is still coming. */}
                        {deckCoversDoc &&
                          renderPageNotice(
                            () =>
                              focusLayoutRef.current?.querySelector<HTMLElement>(
                                '[data-focus-deck-scroll]',
                              ) ?? null,
                            true,
                          )}
                        {/* One mounted deck for every layout, so the cursor, the
                            skip list and the note drafts survive Full document and
                            a window that crosses the narrow threshold. */}
                        {shownDeck && (
                          <div
                            className={
                              narrowWindow
                                ? fullDocument
                                  ? 'hidden'
                                  : // Room on the right for the document tab.
                                    'flex-1 min-h-0 min-w-0 pr-6'
                                : fullDocument
                                  ? 'w-64 shrink-0 min-h-0 border-r border-border'
                                  : 'min-h-0 min-w-0'
                            }
                            style={
                              narrowWindow || fullDocument
                                ? undefined
                                : { flex: `0 0 ${(1 - focusDocFraction) * 100}%` }
                            }
                          >
                            <FocusDeck
                              key={shownDeck.askId}
                              deck={shownDeck}
                              carriedCount={carriedCount}
                              initialSummary={focusInitialSummary}
                              summaryRequest={focusSummaryRequest}
                              onSummaryChange={setDeckSummaryShown}
                              missingAnchors={missingAnchors}
                              sectionLabelFor={focusSectionLabelFor}
                              onShowDecision={handleShowDecision}
                              onPick={handlePickVerdict}
                              onDiscuss={handleDiscussVerdict}
                              onOwn={handleOwnVerdict}
                              onClear={handleClearVerdict}
                              onSend={handleSendShownDeck}
                              onSent={handleDeckSent}
                              frozen={sendingAskId === shownDeck.askId}
                              noteCommitRef={focusNoteCommitRef}
                              onCopy={shownDeck.kind === 'resumed' ? handleCopyResumed : undefined}
                              initialCardId={
                                shownDeck.kind === 'resumed'
                                  ? (resumedDeck?.startId ?? undefined)
                                  : undefined
                              }
                              onExit={exitFocusDeck}
                              fullDocument={fullDocument}
                              onToggleFullDocument={() => setFullDocument((v) => !v)}
                              showToast={showToast}
                              keyMode={
                                overlayOpen
                                  ? 'off'
                                  : narrowWindow && fullDocument
                                    ? 'document'
                                    : 'card'
                              }
                            />
                          </div>
                        )}
                        {shownDeck && !fullDocument && !narrowWindow && (
                          <FocusDivider
                            onResize={setFocusDocFraction}
                            containerRef={focusLayoutRef}
                          />
                        )}
                        {shownDeck && !fullDocument && narrowWindow && (
                          <button
                            type="button"
                            data-focus-doc-tab
                            onClick={() => setFullDocument(true)}
                            title="Show the document"
                            className="absolute right-0 top-1/2 z-20 -translate-y-1/2 rounded-l border border-r-0 border-border bg-surface px-1 py-3 text-[10px] text-content-secondary [writing-mode:vertical-rl]"
                          >
                            {activeFilePath ? getPathBasename(activeFilePath) : 'Document'}
                          </button>
                        )}
                        <div
                          data-focus-doc-pane={focusDeckOpen ? '' : undefined}
                          className={
                            focusDeckOpen && narrowWindow && !fullDocument
                              ? 'hidden'
                              : 'relative flex-1 min-h-0 min-w-0 flex flex-col'
                          }
                        >
                          {shownDeck && (
                            <FocusDocHeader
                              fileName={activeFilePath ? getPathBasename(activeFilePath) : ''}
                              sectionLabel={focusShownId ? focusSectionLabelFor(focusShownId) : ''}
                              cites={focusCites}
                              onJumpCite={(i) => focusCitesRef.current?.jumpTo(i)}
                              fullDocument={fullDocument}
                              onToggleFullDocument={() => setFullDocument((v) => !v)}
                              spotlight={spotlight}
                              onToggleSpotlight={() => setSpotlight((v) => !v)}
                            />
                          )}
                          {/* First in the pane after its header, so the keyboard
                              reaches its buttons before the document's. It floats,
                              so it moves nothing. */}
                          {!deckCoversDoc && renderPageNotice(() => containerRef.current, false)}
                          {!activeFilePath && startupTargetKnown && (
                            <NoFileOpen
                              favoriteFiles={favoriteFiles}
                              canonicalFavoritePath={canonicalFavoritePath}
                              recentFiles={nonFavoriteRecentFiles}
                              onToggleFavorite={toggleFavorite}
                              homeDir={homeDir}
                              explorerShown={explorerVisible}
                              onOpenPicker={openFilePicker}
                              onOpenRecent={handleOpenFile}
                              onRemoveRecent={removeRecentWithUndo}
                              onClearRecent={clearRecentWithUndo}
                              onOpenPalette={() => openCommandPalette()}
                              onOpenShortcuts={() => setActiveModal('shortcuts')}
                            />
                          )}
                          {showAccessRequest && (
                            <AccessRequest
                              dir={accessDeniedDir}
                              homeDir={homeDir}
                              pending={trustFolderPending}
                              grantMissed={sawGrant}
                              onAllow={() => handleTrustFolder(accessDeniedDir)}
                            />
                          )}
                          {showLoadError && activeFilePath && error && (
                            <LoadError
                              filePath={activeFilePath}
                              error={error}
                              homeDir={homeDir}
                              pending={isLoading}
                              onRetry={() => void retryLoad(activeFilePath)}
                              onShowFolder={(dir) => void revealNearestFolder(dir, activeFilePath)}
                              onClose={() => closeTab(activeFilePath)}
                            />
                          )}
                          {viewMode === 'raw' ? (
                            <RawSheet
                              scrollRef={containerRef}
                              overlay={
                                rawEditing ? null : (
                                  <DiffStrip marks={diffMarks} onJump={handleDiffMarkJump} />
                                )
                              }
                            >
                              {rawEditing ? (
                                // Keyed on the tab's instanceId, as LiveEditor is: each
                                // document gets its own undo history and caret.
                                <SourceEditor
                                  key={liveEditorKey}
                                  ref={liveEditorRef}
                                  rawMarkdown={rawMarkdown}
                                  onChange={handleEditorChange}
                                  activeCommentId={activeCommentId}
                                  scrollContainerRef={containerRef}
                                  initialPlace={rawPlaceRef.current}
                                  takeFocus={focusEditorOnMountRef.current}
                                  handoff={editorHandoffRef.current}
                                  readOnly={
                                    trashHeldPath !== null && trashHeldPath === activeFilePath
                                  }
                                  expandedMarkerIds={rawExpandedMarkers}
                                  onToggleMarker={toggleRawMarker}
                                  searchQuery={showSearch ? searchQuery : undefined}
                                  searchActiveIndex={activeSearchIndex}
                                  onSearchCount={handleSearchCount}
                                />
                              ) : (
                                <RawView
                                  ref={rawViewRef}
                                  scrollContainerRef={containerRef}
                                  rawMarkdown={rawMarkdown}
                                  searchQuery={showSearch ? searchQuery : undefined}
                                  searchActiveIndex={activeSearchIndex}
                                  onSearchCount={handleSearchCount}
                                  activeCommentId={activeCommentId}
                                  diffSnapshot={currentSnapshot}
                                  diffEnabled={diffEnabled}
                                  diffLines={diffLines}
                                  oldCleanToRawLine={oldCleanToRawLine}
                                  newCleanToRawLine={newCleanToRawLine}
                                  expandedMarkerIds={rawExpandedMarkers}
                                  onToggleMarker={toggleRawMarker}
                                />
                              )}
                            </RawSheet>
                          ) : (
                            <div className="relative flex-1 min-h-0">
                              {railCapable && (
                                <SectionBreadcrumb
                                  chain={breadcrumbChain}
                                  containerRef={containerRef}
                                  onJump={handleHeadingNavigate}
                                  pastFirst={editMode ? editorPastFirstHeading : undefined}
                                  className={`absolute top-2 -translate-x-1/2 z-20${pageNoticeShown ? ' invisible' : ''}`}
                                  // Centered over the prose column, not the body: the
                                  // page is centered and the column sits PAD_L into it,
                                  // so a body-centered pill would ride over the rail.
                                  style={{
                                    left: `calc(50% - ${geometry.pageWidth / 2}px + ${PAD_L + geometry.colWidth / 2}px)`,
                                    maxWidth: geometry.colWidth,
                                  }}
                                />
                              )}
                              {/* The scrollbar's room is kept whether it shows or
                                  not: where scrollbars take up width, a document
                                  growing past the window (a line typed in edit
                                  mode) re-centered the page a few pixels left. */}
                              <div
                                ref={containerRef}
                                data-doc-scroller
                                className="h-full overflow-y-auto [scrollbar-gutter:stable] pt-3 relative"
                              >
                                <div
                                  ref={pageRef}
                                  data-doc-page
                                  className={`doc-sheet bg-surface mx-auto relative pt-6 pb-[50vh] ${pageWidthTransition}`}
                                  style={{
                                    width: geometry.pageWidth,
                                    maxWidth: 'calc(100% - 24px)',
                                    // A tab still on its first load has an empty sheet sized
                                    // for a document with no comments; the loaded one may
                                    // reserve the rail's gutter and jump wider and left in
                                    // one frame. Show only the loaded sheet.
                                    visibility: firstLoadInProgress ? 'hidden' : undefined,
                                    minHeight: railShown
                                      ? `max(100%, ${marginLayout.layerHeight + 120}px)`
                                      : '100%',
                                  }}
                                >
                                  {/* flex-col makes the viewer a flex item, which WebKit
                                      treats as a selection root. Otherwise the sheet is
                                      the root (it is positioned), and a drag selection
                                      paints block fills out to the sheet's edges plus a
                                      stray bar in the right gutter. Positioning this
                                      column instead would move the drag handles' and
                                      popover's containing block off the sheet. */}
                                  <div
                                    ref={proseRef}
                                    data-prose-column
                                    className={`flex flex-col ${pageWidthTransition}`}
                                    style={{ marginLeft: PAD_L, width: geometry.colWidth }}
                                  >
                                    {renderedDiffVisible && currentSnapshot != null && diffLines ? (
                                      // key on activeFilePath forces a remount when the user
                                      // switches files while the diff overlay is on, so the
                                      // mount-time auto-scroll-to-first-chunk fires for each
                                      // file's diff. Without this, the [] effect in
                                      // RenderedDiffView only runs for the first file viewed.
                                      <RenderedDiffView
                                        key={activeFilePath ?? ''}
                                        ref={renderedDiffRef}
                                        rawMarkdown={rawMarkdown}
                                        diffSnapshot={currentSnapshot}
                                        diffLines={diffLines}
                                        keepLineBreaks={settings.keepLineBreaks}
                                        renderHtmlComments={settings.renderHtmlComments}
                                        filePath={activeFilePath ?? undefined}
                                        onLocalLinkClick={handleLocalLinkClick}
                                        onLocalLinkOpenInBackground={
                                          handleLocalLinkOpenInBackground
                                        }
                                        onSameDocumentLinkInBackground={
                                          handleSameDocumentLinkInBackground
                                        }
                                        onLocalOtherLink={handleLocalOtherLink}
                                        hiddenCommentPrefixes={enabledHiddenCommentPrefixes}
                                        keepScrollPosition={scrollAnchorRef.current != null}
                                      />
                                    ) : editMode ? (
                                      <div className={PROSE_CLASS} data-testid="live-editor-host">
                                        {/* key on the tab's instanceId forces a remount when
                                            the user switches files, so undo history, scroll
                                            position, and the painted selection all belong
                                            to the document on screen instead of leaking
                                            from the previous tab. A renamed file keeps its
                                            tab's id, so the editor, its undo history and
                                            its caret survive the rename. */}
                                        <LiveEditor
                                          key={liveEditorKey}
                                          ref={liveEditorRef}
                                          scrollContainerRef={containerRef}
                                          initialAnchor={scrollAnchorRef.current}
                                          takeFocus={focusEditorOnMountRef.current}
                                          handoff={editorHandoffRef.current}
                                          rawMarkdown={rawMarkdown}
                                          filePath={activeFilePath ?? undefined}
                                          onChange={handleEditorChange}
                                          activeCommentId={activeCommentId}
                                          onHighlightClick={handleHighlightClickWithPopover}
                                          onCommentJump={handleEditorCommentJump}
                                          sentCommentIds={sentCommentIdSet}
                                          mermaidSvgMap={mermaidSvgMap}
                                          commentVisibility={commentVisibility}
                                          onHighlightsPainted={handleHighlightsPainted}
                                          drafts={paintedDrafts}
                                          onDraftClick={draftSession.resume}
                                          onDraftsUnpainted={setUnpaintedDraftIds}
                                          onOpenMermaidFullscreen={handleOpenMermaidFullscreen}
                                          keepLineBreaks={settings.keepLineBreaks}
                                          searchQuery={showSearch ? searchQuery : undefined}
                                          searchActiveIndex={activeSearchIndex}
                                          onSearchCount={handleSearchCount}
                                          selectionText={paintedSelection?.text ?? null}
                                          selectionOffset={paintedSelection?.offset ?? null}
                                          onBlockMenu={openBlockMenu}
                                          onContextMenu={handleViewerContextMenu}
                                          diffLines={diffShowing ? diffLines : null}
                                          newCleanToRawLine={newCleanToRawLine}
                                          readOnly={
                                            trashHeldPath !== null &&
                                            trashHeldPath === activeFilePath
                                          }
                                          textLoading={
                                            firstLoadInProgress || (error !== null && !rawMarkdown)
                                          }
                                        />
                                      </div>
                                    ) : (
                                      <>
                                        {/* One element for every document, with or
                                    without diagrams. Swapping the element type
                                    when a document gained or lost its first
                                    Mermaid fence remounted the viewer, which
                                    has no place to hold onto across a mount:
                                    an agent edit inserting a diagram above the
                                    reader pushed them down. The theme only
                                    feeds the viewer's own fallback renderer,
                                    unused while mermaidSvgMap is passed. */}
                                        <MarkdownViewer
                                          ref={viewerRef}
                                          html={html}
                                          cleanMarkdown={cleanMarkdown}
                                          documentKey={activeFilePath}
                                          comments={comments}
                                          activeCommentId={activeCommentId}
                                          selectionText={paintedSelection?.text ?? null}
                                          selectionOffset={paintedSelection?.offset ?? null}
                                          selectionContextBefore={paintedSelection?.contextBefore}
                                          selectionContextAfter={paintedSelection?.contextAfter}
                                          onHighlightClick={handleHighlightClickWithPopover}
                                          onLocalLinkClick={handleLocalLinkClick}
                                          onLocalLinkOpenInBackground={
                                            handleLocalLinkOpenInBackground
                                          }
                                          onSameDocumentLinkInBackground={
                                            handleSameDocumentLinkInBackground
                                          }
                                          onLocalOtherLink={handleLocalOtherLink}
                                          onFragmentLinkClick={handleFragmentLinkClick}
                                          onContextMenu={handleViewerContextMenuUnlessOverlay}
                                          searchQuery={showSearch ? searchQuery : undefined}
                                          searchActiveIndex={activeSearchIndex}
                                          onSearchCount={handleSearchCount}
                                          onSearchJump={handleSearchJump}
                                          onCommentJump={handleCommentJump}
                                          sentCommentIds={sentCommentIds}
                                          theme={persistedTheme}
                                          mermaidSvgMap={mermaidSvgMap}
                                          onOpenMermaidFullscreen={handleOpenMermaidFullscreen}
                                          onHighlightsPainted={handleHighlightsPainted}
                                          drafts={paintedDrafts}
                                          onDraftClick={draftSession.resume}
                                        />
                                        <DragHandles
                                          startPos={handlePositions?.start ?? null}
                                          endPos={handlePositions?.end ?? null}
                                          onPointerDown={onHandlePointerDown}
                                        />
                                      </>
                                    )}
                                  </div>
                                  {railShown && (
                                    <CommentsRail
                                      density={railDensity}
                                      showEmptyState={emptyRailRequested}
                                      scrollRef={containerRef as RefObject<HTMLElement | null>}
                                      layout={marginLayout}
                                      anchoredComments={marginComments}
                                      allComments={comments}
                                      activeCommentId={activeCommentId}
                                      missingAnchors={missingAnchors}
                                      unpaintedAnchors={
                                        renderedViewerActive
                                          ? unpaintedAnchors
                                          : NO_UNPAINTED_ANCHORS
                                      }
                                      givenMarks={cardMarks}
                                      answeredCommentIds={answeredCommentIds}
                                      onActivate={handleCardActivate}
                                      onReply={handleReply}
                                      onResolve={settings.enableResolve ? handleResolve : undefined}
                                      onUnresolve={handleUnresolve}
                                      onDelete={handleDelete}
                                      onEdit={handleEdit}
                                      onEditReply={handleEditReply}
                                      onDeleteReply={handleDeleteReply}
                                      onBulkDelete={handleDeleteAll}
                                      onBulkResolve={handleBulkResolve}
                                      onBulkDeleteResolved={handleBulkDeleteResolved}
                                      onContextMenu={handleSidebarContextMenu}
                                      selectionText={paintedSelection?.text ?? null}
                                      selectionOffset={paintedSelection?.offset ?? null}
                                      onReanchorToSelection={handleReanchorToSelection}
                                      requestedEditor={requestedEditor}
                                      requestedFocus={requestedCommentFocus}
                                      onFocusHandled={() => setRequestedCommentFocus(null)}
                                      unreadReplyIds={unreadReplyIds}
                                      onOpenFocus={openFocusForMarker}
                                      draftViews={railDraftViews}
                                      fileDraftCount={draftSession.draftCount}
                                      draftsLoading={draftSession.draftsLoading}
                                      filePath={activeFilePath}
                                      afterList={elsewhere}
                                      unpaintedDraftIds={
                                        renderedViewerActive
                                          ? unpaintedDraftIds
                                          : NO_UNPAINTED_ANCHORS
                                      }
                                      draftMaxLength={settings.commentMaxLength}
                                      onDraftResume={draftSession.resume}
                                      onDraftPost={draftSession.post}
                                      onDraftDiscard={draftSession.discard}
                                      onDraftSelectNewText={draftSession.startRetarget}
                                      onDraftCancelRetarget={draftSession.cancelRetarget}
                                      composerSlotTop={
                                        currentComposerPlacement?.kind === 'margin'
                                          ? marginLayout.composerTop
                                          : null
                                      }
                                      suppressCardTransitions={suppressCardTransitions}
                                      holdCardPositions={composerInMargin}
                                    />
                                  )}
                                  {popoverCommentId &&
                                    !railCanShowThread(popoverCommentId) &&
                                    (() => {
                                      const c = comments.find((x) => x.id === popoverCommentId);
                                      if (!c) return null;
                                      return (
                                        <CommentPopover
                                          comment={c}
                                          pageRef={pageRef as RefObject<HTMLElement | null>}
                                          onClose={() => setPopoverCommentId(null)}
                                          given={cardMarks.get(c.id)}
                                          answered={answeredCommentIds.has(c.id)}
                                          anchorMissing={missingAnchors.has(c.id)}
                                          onReply={handleReply}
                                          onResolve={
                                            settings.enableResolve ? handleResolve : undefined
                                          }
                                          onUnresolve={handleUnresolve}
                                          onDelete={handleDelete}
                                          onEdit={handleEdit}
                                          onEditReply={handleEditReply}
                                          onDeleteReply={handleDeleteReply}
                                          onOpenFocus={(id) => {
                                            setPopoverCommentId(null);
                                            openFocusForMarker(id);
                                          }}
                                        />
                                      );
                                    })()}
                                </div>
                              </div>
                              <DensityStrip ticks={commentTicks} onJump={handleDensityJump} />
                              <DiffStrip marks={diffMarks} onJump={handleDiffMarkJump} />
                              <LinkDestinationBubble containerRef={proseRef} homeDir={homeDir} />
                              <CodeCopyButton containerRef={proseRef} />
                            </div>
                          )}
                          {/* Inside the body, so it floats below the diff bar when
                      that shows and never covers its controls. Last, so it
                      paints over the section breadcrumb at the same z. */}
                          {showSearch && (
                            <SearchBar
                              query={searchQuery}
                              onQueryChange={handleSearchQueryChange}
                              matchCount={searchMatchCount}
                              activeIndex={activeSearchIndex}
                              onNext={handleSearchNext}
                              onPrev={handleSearchPrev}
                              onClose={handleSearchClose}
                              focusTrigger={searchFocusTrigger}
                            />
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                  {/* The review row, docked along the page's bottom edge (see ReviewBand). */}
                  {shownReviewSessions.length > 0 && (
                    <ReviewBand
                      emphasis={shownReview?.needsReader ?? false}
                      renderBanner={(compact) => (
                        <ReviewBanner
                          compact={compact}
                          sessions={shownReviewSessions}
                          commentCounts={readCommentCounts}
                          loadingFiles={loadingFiles}
                          activeFilePath={activeFilePath}
                          filesOf={(s) => filesInReview(s.filePaths, tabs, tabCommentCounts)}
                          // As its tab would, or as any file the reader opens.
                          onOpenFile={(path) =>
                            tabs.some((t) => t.filePath === path)
                              ? switchTab(path)
                              : handleOpenFile(path)
                          }
                          prepareSend={prepareBannerSend}
                          onResolved={handleReviewResolved}
                          onBatchSent={refreshReviewSessions}
                          sendNow={sendNow}
                          changeSendNow={setSendNow}
                          showToast={showToast}
                          commentIdsByFile={commentIdsByFile}
                          commentStanding={commentStanding}
                          pendingAskCountsBySession={pendingAskCountsBySession}
                          askFilesBySession={askFilesBySession}
                          onJumpToAsk={handleJumpToAsk}
                          decisionCountsBySession={decisionCountsBySession}
                          openDeckSessionId={shownLiveDeck?.sessionId ?? null}
                          summarySessionId={
                            // A narrow window's full document hides the deck, Send and all.
                            deckSummaryShown && !(narrowWindow && fullDocument)
                              ? (shownLiveDeck?.sessionId ?? null)
                              : null
                          }
                          onOpenFocus={requestEnterFocusDeck}
                          onGoToSummary={requestGoToSummary}
                          onShownChange={setShownReview}
                        />
                      )}
                    />
                  )}
                </div>
              </div>
            </div>

            {/* Floating comment form (disabled in raw/diff view).
            One form serves both states. A mouse selection arrives already
            committed; a touch or pen selection arrives as `pendingSelection`,
            because touch fires no mouseup and the native handles emit nothing
            the page can see. Rendering the same pill for both is what keeps
            the two modalities identical: the collapsed pill and its quick
            templates are the affordance in either case.
            Both handleExpand and handlePillTemplate call onLock first, so
            committing there means any engagement with the pill promotes the
            pending selection, whichever button the user reaches for. */}
            {commentSelection &&
              viewMode === 'rendered' &&
              !selectionStale &&
              // A selection made to move a draft is the draft's, and the
              // composer opens on it with the draft's text.
              !(draftSession.retargetId !== null && selection !== null) && (
                <CommentForm
                  key={draftFormKey}
                  selection={commentSelection}
                  isPending={isPending}
                  autoExpand={autoExpandForm}
                  initialDraft={draftSession.initialDraft ?? undefined}
                  onDraftChange={handleComposerChange}
                  onExpandedChange={handleComposerExpandedChange}
                  marginSlot={composerMarginSlot}
                  showQuote={marginLayout.composerAnchorMeasured === false}
                  onHeightChange={setComposerSlotHeight}
                  clipRect={composerClipRect}
                  authorName={author}
                  failedReason={unplaceableReason ?? undefined}
                  movedFrom={movedFrom}
                  placeable={selectionPlaceable}
                  hidden={viewerCtxMenu.isOpen}
                  overlayOpen={activeModal !== null || drawerOpen}
                  onSubmit={(_anchor, text, _before, _after, _hint, now) => {
                    // A selection on markdown that has changed since it was
                    // made: the anchor search would settle for other words,
                    // so it is refused the way an unplaceable one is.
                    // Checked again against the source being written, which
                    // a file-watcher update can reach before the screen does.
                    if (
                      selectionUnplaceable ||
                      selectionStale ||
                      (selectionDoc !== null &&
                        draftDocKey(
                          parseComments(rawMarkdownRef.current ?? '').cleanMarkdown,
                          html,
                        ) !== selectionDoc)
                    ) {
                      return false;
                    }
                    // Posted through the composer's draft, which the session
                    // checks the same way a card's Post does and keeps until
                    // the save lands, so a post the file refuses comes back
                    // as a draft. Made now when the form has not reported its
                    // text yet: a quick click can beat the form's effect.
                    const id = draftSession.submitComposer(draftFormKey, {
                      selection: commentSelection,
                      text,
                      prefillPristine: false,
                      failed: false,
                    });
                    if (id && now) sendCommentNow?.(id);
                    return id !== false;
                  }}
                  onSetAside={handleComposerSetAside}
                  onCancel={() => {
                    draftSession.cancelEmpty();
                    clearSelection();
                    setAutoExpandForm(false);
                  }}
                  onDiscard={
                    draftSession.editingId !== null && draftSession.composerHasText
                      ? () => {
                          draftSession.discard(draftSession.editingId!);
                          setAutoExpandForm(false);
                        }
                      : undefined
                  }
                  onLock={lockSelection}
                  onUnlock={handleFormUnlock}
                  editTools={editMode ? editTools : undefined}
                />
              )}
            {blockMenu && editMode && (
              <BlockPickerFrame rect={blockMenu.rect}>
                <BlockPickerMenu
                  current={blockMenu.current}
                  table={blockMenu.table}
                  highlighted={menuHighlight}
                  onPick={(kind) => {
                    editTools.run(kind);
                    setBlockMenu(null);
                    liveEditorRef.current?.focus();
                  }}
                />
              </BlockPickerFrame>
            )}
          </>

          {/* The corner stack, from the bottom up: notices that stay until
              their cause clears, then the toast. Whatever shows sits at the
              bottom, and a toast coming and going never moves a notice. */}
          <div
            data-corner-notices
            // Over the opener while it is up, for the Undo of a file removed
            // from its list, and over the removed comments, for what became of
            // one put back. Under every other dialog.
            className={`fixed bottom-[calc(3rem+var(--review-dock-offset,0px))] right-4 ${
              (activeModal === 'fileOpener' || activeModal === 'removedComments') && toast.visible
                ? 'z-[110]'
                : 'z-50'
            } flex flex-col-reverse items-end gap-2 pointer-events-none [&>*]:pointer-events-auto`}
          >
            <SaveFailedNotice
              failures={saveNoticeShown ? saveFailures : []}
              onDismiss={() => setDismissedSaveFailures(new Set(saveFailures.map((f) => f.path)))}
              onRetry={() => {
                flushEditorSave();
                for (const f of saveFailures) if (f.action === 'retry') retrySave(f.path);
              }}
            />
            <DraftSaveNotice saveError={draftStore.saveError} />
            {/* Update-available notice: persistent sibling of the toast */}
            <UpdateNotice
              latest={updateLatest}
              reloadReady={reloadReady}
              onDismiss={dismissUpdateNotice}
              onReload={() => void requestReload()}
              showToast={showToast}
            />
            {/* Toast notification (Feature 8) */}
            <Toast
              toastId={toast.id}
              message={toast.message}
              visible={toast.visible}
              onDismiss={dismissToast}
              action={toast.action}
              kind={toast.kind}
            />
          </div>

          {/* Comments drawer: the comment surface wherever the rail can't show */}
          <CommentsDrawer
            open={drawerOpen}
            onClose={() => setDrawerOpen(false)}
            comments={comments}
            activeCommentId={activeCommentId}
            missingAnchors={missingAnchors}
            unpaintedAnchors={renderedViewerActive ? unpaintedAnchors : NO_UNPAINTED_ANCHORS}
            selectionText={paintedSelection?.text ?? null}
            selectionOffset={paintedSelection?.offset ?? null}
            onReanchorToSelection={handleReanchorToSelection}
            onActivate={handleCardActivate}
            onResolve={handleResolve}
            onUnresolve={handleUnresolve}
            onDelete={handleDelete}
            onEdit={handleEdit}
            onReply={handleReply}
            onEditReply={handleEditReply}
            onDeleteReply={handleDeleteReply}
            onBulkDelete={handleDeleteAll}
            onBulkResolve={handleBulkResolve}
            onBulkDeleteResolved={handleBulkDeleteResolved}
            onContextMenu={handleSidebarContextMenu}
            requestedEditor={requestedEditor}
            requestedFocus={drawerOpen ? requestedCommentFocus : null}
            onFocusHandled={() => setRequestedCommentFocus(null)}
            givenMarks={cardMarks}
            answeredCommentIds={answeredCommentIds}
            onOpenFocus={openFocusForMarker}
            draftViews={railDraftViews}
            fileDraftCount={draftSession.draftCount}
            draftsLoading={draftSession.draftsLoading}
            filePath={activeFilePath}
            after={elsewhere}
            draftMaxLength={settings.commentMaxLength}
            draftResumeInRendered={!renderedViewerActive}
            onDraftResume={draftSession.resume}
            onDraftPost={draftSession.post}
            onDraftDiscard={draftSession.discard}
            onDraftSelectNewText={draftSession.startRetarget}
            onDraftCancelRetarget={draftSession.cancelRetarget}
          />

          {/* Command palette */}
          <CommandPalette
            commands={paletteCommands}
            open={activeModal === 'commandPalette'}
            onClose={() => setActiveModal(null)}
            goToLine={paletteGoToLine}
            queryRequest={paletteQueryRequest}
          />

          {/* File opener */}
          <FileOpener
            open={activeModal === 'fileOpener'}
            onError={(message) => showToast(message, 'error')}
            onClose={() => setActiveModal(null)}
            onOpenFile={(path) => {
              handleOpenFile(path);
              setActiveModal(null);
            }}
            onFolderAllowed={() => void resumeRefused()}
            onOpenFolder={openFolder}
            onOpenFolderPath={(path) => {
              setActiveModal(null);
              revealDirInExplorer(path);
            }}
            favoriteFiles={favoriteFiles}
            canonicalFavoritePath={canonicalFavoritePath}
            recentFiles={nonFavoriteRecentFiles}
            onToggleFavorite={toggleFavorite}
            activeFilePath={activeFilePath}
            hostPlatform={hostPlatform}
            onRemoveRecent={removeRecentWithUndo}
            // Closes first: with the list gone there is nothing to go on picking.
            onClearRecent={() => {
              setActiveModal(null);
              clearRecentWithUndo();
            }}
          />

          {/* Mermaid fullscreen modal */}
          {/* Its row and toasts are out of sight there, so nothing is sent from it. */}
          <SendNowContext.Provider value={null}>
            <MermaidFullscreenModal
              open={mermaidFullscreen.isOpen}
              source={activeMermaidBlock?.source ?? mermaidFullscreen.activeSource}
              blockIndex={activeMermaidBlock?.index ?? mermaidFullscreen.activeBlockIndex}
              svgHtml={activeMermaidSvg}
              cleanMarkdown={cleanMarkdown}
              comments={comments}
              activeCommentId={activeCommentId}
              onClose={mermaidFullscreen.close}
              canPlace={canPlaceInMermaidFullscreen}
              onAddComment={(anchor, text, ctxBefore, ctxAfter, hintOffset) => {
                // The hint offset coming out of the modal is in canvas-text-content
                // coordinates and isn't meaningful in markdown space, so we ignore
                // it and instead point insertComment at the anchor's position
                // INSIDE this diagram's source block.
                //
                // insertComment expects the hint in plain-text coordinates (the
                // text produced by stripInlineFormatting, which strips fenced-code
                // delimiters), not raw clean-markdown coordinates. If we pass a
                // raw source position, pickBestOccurrence ranks it against
                // plain-text positions and can prefer a nearby prose occurrence —
                // the comment then ends up filed against the prose, and
                // commentsForDiagram filters it out of the diagram panel.
                const adjustedHint = activeMermaidBlock
                  ? mermaidPlainHint(cleanMarkdown, activeMermaidBlock, anchor)
                  : hintOffset;
                // Not from the rendered view: the hint is a plain-text offset.
                return handleAddComment(anchor, text, ctxBefore, ctxAfter, adjustedHint, false);
              }}
              onReply={handleReply}
              onResolve={settings.enableResolve ? handleResolve : undefined}
              onUnresolve={handleUnresolve}
              onDelete={handleDelete}
              onEdit={handleEdit}
              onEditReply={handleEditReply}
              onDeleteReply={handleDeleteReply}
              onOpenFocus={(id) => {
                mermaidFullscreen.close();
                openFocusForMarker(id);
              }}
              onActivateComment={setActiveCommentId}
              panelWidth={mermaidPanelWidth}
              onPanelResizeStart={onResizeStart('mermaidPanel')}
              isResizing={isDragging}
            />
          </SendNowContext.Provider>

          {/* Context menus */}
          {viewerCtxMenu.isOpen && (
            <ContextMenu
              items={ctxMenuItems}
              position={viewerCtxMenu.position}
              onClose={viewerCtxMenu.close}
              preserveSelection
            />
          )}
          {explorerCtxMenu.isOpen && (
            <ContextMenu
              items={explorerCtxMenuItems}
              position={explorerCtxMenu.position}
              onClose={explorerCtxMenu.close}
              focusFirst={explorerCtxMenu.focusFirst}
            />
          )}
          {tabCtxMenu.isOpen && (
            <ContextMenu
              items={tabCtxMenuItems}
              position={tabCtxMenu.position}
              onClose={tabCtxMenu.close}
            />
          )}
          {sidebarCtxMenu.isOpen && (
            <ContextMenu
              items={sidebarCtxMenuItems}
              position={sidebarCtxMenu.position}
              onClose={sidebarCtxMenu.close}
            />
          )}

          {/* Settings panel */}
          <SettingsPanel
            open={activeModal === 'settings'}
            onClose={() => setActiveModal(null)}
            author={author}
            onAuthorChange={setAuthor}
            onOpenShortcuts={() => setActiveModal('shortcuts')}
            initialSection={settingsSection}
            homeDir={homeDir}
            onTrustedFolderRemoved={handleTrustedFolderRemoved}
            canNotify={canNotify}
            notificationPermission={agentNotificationPermission}
          />
          <KeyboardShortcutsPanel
            open={activeModal === 'shortcuts'}
            onClose={() => setActiveModal(null)}
            resolveEnabled={settings.enableResolve}
          />
          {activeModal === 'removedComments' && activeFilePath && !nothingRemoved && (
            <RemovedCommentsDialog
              fileName={getPathBasename(activeFilePath)}
              comments={removedShown}
              onPutBack={(id) => {
                const comment = removedShown.find((c) => c.id === id);
                if (comment) putRemovedBackRef.current([{ path: activeFilePath, comment }]);
              }}
              onClose={closeRemoved}
            />
          )}

          {/* The desktop app's quit, with edits not on disk (see __mdrConfirmQuit). */}
          <ConfirmDialog
            open={quitQuestion !== null}
            title="Unsaved edits"
            message={quitQuestion ? quitQuestionMessage(quitQuestion) : ''}
            confirmLabel="Quit anyway"
            cancelLabel="Keep editing"
            focusCancel
            onConfirm={quitAnyway}
            onCancel={keepEditingOverQuit}
          />

          {/* A reload from the page's own buttons, with edits not on disk (see requestReload). */}
          <ConfirmDialog
            open={reloadQuestion !== null}
            title="Unsaved edits"
            message={reloadQuestion ? reloadQuestionMessage(reloadQuestion) : ''}
            confirmLabel="Reload anyway"
            cancelLabel="Keep editing"
            focusCancel
            onConfirm={reloadAnyway}
            onCancel={keepEditingOverReload}
          />

          <ConfirmDialog
            open={trashConfirm !== null}
            title={trashConfirm ? `Move ${fileLabel(trashConfirm.path)} to the ${trashName}?` : ''}
            message={
              (PAGE_IS_LOCAL
                ? `You can restore it from the ${trashName}.`
                : `You can restore it from the ${trashName} on the host computer.`) +
              (trashConfirm?.unsaved ? ' Unsaved changes will be lost.' : '')
            }
            confirmLabel={`Move to ${trashName}`}
            cancelLabel="Cancel"
            onConfirm={() => void confirmTrash()}
            onCancel={cancelTrash}
          />

          <ConfirmDialog
            open={pendingClose !== null}
            title="Unsaved changes"
            message="This file has unsaved changes that will be lost. Close anyway?"
            confirmLabel="Close"
            cancelLabel="Cancel"
            onConfirm={executePendingClose}
            onCancel={() => setPendingClose(null)}
          />

          {/* Backs the command palette's "Delete all comments". The rail kebab and
          the list footer own their own copies of this dialog. */}
          <ConfirmDialog
            open={confirmDeleteAll}
            title="Delete all comments"
            message={deleteAllMessage(draftSession.draftCount, draftSession.draftsLoading)}
            confirmLabel="Delete All"
            onConfirm={() => {
              setConfirmDeleteAll(false);
              handleDeleteAll();
            }}
            onCancel={() => setConfirmDeleteAll(false)}
          />
        </div>
      </div>
    </div>
  );

  // Every comment card, wherever it is drawn, reads its drafts from here.
  return (
    <AuthorColorsProvider
      filePath={activeFilePath}
      comments={comments}
      unposted={[...allDraftViews.map((v) => v.draft.author), author]}
    >
      <SendNowContext.Provider value={sendCommentNow}>
        <CardDraftsContext.Provider value={cardDraftsApi}>{page}</CardDraftsContext.Provider>
      </SendNowContext.Provider>
    </AuthorColorsProvider>
  );
}
