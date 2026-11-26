import {
  useState,
  useRef,
  useMemo,
  useCallback,
  useEffect,
  useLayoutEffect,
  type RefObject,
} from 'react';
import { useTabs } from './hooks/useTabs';
import { useHandoff } from './hooks/useHandoff';
import { useSelection } from './hooks/useSelection';
import { useCommentDrafts } from './hooks/useCommentDrafts';
import { useRecentFiles } from './hooks/useRecentFiles';
import { useFileWatcher } from './hooks/useFileWatcher';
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
import { findHiddenHtmlComments } from './markdown/pipeline';
import { getEffectiveStatus, decisionVerdict, isDecision, verdictNeedsNote } from './types';
import type { DecisionSpec, MdComment, SelectionInfo } from './types';
import { deckMembership, isCopyable, isResumable, resumableIds } from './lib/decisions';
import {
  MarkdownViewer,
  type MarkdownViewerHandle,
  type ViewerContextMenuInfo,
} from './components/MarkdownViewer';
import { TableOfContents } from './components/TableOfContents';
import { CommentPopover } from './components/CommentPopover';
import { computeAnsweredCommentIds, effectiveSentCommentIds } from './lib/answered-comments';
import { CommentForm } from './components/CommentForm';
import { ReviewBand } from './components/ReviewBand';
import { StatusBar } from './components/StatusBar';
import { CommentsButton } from './components/CommentsButton';
import { TabBar } from './components/TabBar';
import { FileExplorer } from './components/FileExplorer';
import { FileOpener } from './components/FileOpener';
import { AccessRequest } from './components/AccessRequest';
import { NoFileOpen } from './components/NoFileOpen';
import { DragHandles } from './components/DragHandles';
import { RawView, type RawViewHandle } from './components/RawView';
import { RenderedDiffView, type RenderedDiffViewHandle } from './components/RenderedDiffView';
import { useDiffLines } from './hooks/useDiffLines';
import { DocStrip } from './components/DocStrip';
import { DiffBar } from './components/DiffBar';
import { HandOffButton } from './components/HandOffButton';
import { Toast } from './components/Toast';
import { UpdateNotice } from './components/UpdateNotice';

import { CommandPalette, type Command } from './components/CommandPalette';
import { ContextMenu } from './components/ContextMenu';
import { SettingsPanel } from './components/SettingsPanel';
import { SearchBar } from './components/SearchBar';
import { ConfirmDialog } from './components/ConfirmDialog';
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
import { useToast, type ShowToast } from './hooks/useToast';
import { useUndoSlot, type UndoEntry } from './hooks/useUndoSlot';
import { useUpdateNotice } from './hooks/useUpdateNotice';
import { useModalState } from './hooks/useModalState';
import { useSearch } from './hooks/useSearch';
import { useCommentCardTriggers } from './hooks/useCommentCardTriggers';
import { useDiffSnapshot, type DiffReference } from './hooks/useDiffSnapshot';
import { useAgentBaselines } from './hooks/useAgentBaselines';
import { shouldAdvanceFrontier, formatReferenceLabel } from './lib/review-frontier';
import { useComments, type CommentFocusOrigin } from './hooks/useComments';
import { useHeadingTracking } from './hooks/useHeadingTracking';
import { ReadingPositionCapture, useScrollMemory, type ReadingView } from './hooks/useScrollMemory';
import { useContextMenuItems } from './hooks/useContextMenuItems';
import { getCopySelectionFallbackText } from './lib/copy-selection';
import { buildNativeCopyFlavors } from './lib/copy-selection-html';
import {
  rangeFromLiveSelection,
  rangeFromPaintedSelection,
  resolveSelectionMarkdown,
} from './lib/copy-as-markdown';
import { getParentDir, getPathBasename, tildeShortenPath } from './lib/path-utils';
import { buildResumedDecisionsPrompt, buildTriagePrompt } from './lib/agent-prompts';
import { useReviewSession, findActiveSessionForFile } from './hooks/useReviewSession';
import { useOpenAddedReviewFiles } from './hooks/useOpenAddedReviewFiles';
import {
  deckExpected,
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
import { ReviewBanner, type ShownReview } from './components/ReviewBanner';
import { stripReviewParamFromUrl } from './lib/review-url';
import { loadActiveTab, pickActiveTab, saveActiveTab } from './lib/active-tab';
import { selectAgentAsks } from './lib/agent-asks';
import { CommentsRail } from './components/CommentsRail';
import { IconButton } from './components/IconButton';
import { getPrimaryModifierLabel } from './lib/platform';
import { CommentsDrawer } from './components/CommentsDrawer';
import { useMarginLayout } from './hooks/useMarginLayout';
import { DensityStrip } from './components/DensityStrip';
import { useCommentTicks } from './hooks/useCommentTicks';
import { SectionBreadcrumb } from './components/SectionBreadcrumb';
import { headingChain } from './lib/heading-chain';
import { usePageGeometry } from './hooks/usePageGeometry';
import { PAD_L, DOC_WIDTH_COLS } from './lib/page-geometry';
import { getEnabledHiddenCommentPrefixes } from './lib/settings';

/** Shared empty result for the "no replies arrived" case. */
const NO_REPLY_IDS: ReadonlySet<string> = new Set<string>();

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

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.userAgent);
const modKey = isMac ? '\u2318' : 'Ctrl';
const prevTabShortcut = isMac ? '\u2318\u21e7[' : 'Ctrl+Shift+[';
const nextTabShortcut = isMac ? '\u2318\u21e7]' : 'Ctrl+Shift+]';

/**
 * What an unsent draft's selection reads against: the file's markdown without
 * comments, and the page rendered from it. Render settings (HTML comments
 * shown or hidden) change the page's text, which a selection's offset and
 * context were read from, without changing the markdown.
 */
function draftDocKey(cleanMarkdown: string, html: string) {
  return `${cleanMarkdown}\u0000${html}`;
}

export default function App() {
  // Load saved session lazily (deferred to first render, not module import time)
  const [savedSession] = useState(() => loadSession());
  const showToastRef = useRef<ShowToast | null>(null);
  const onSaveError = useCallback(
    (msg: string) => showToastRef.current?.(`Save failed: ${msg}`, 'error'),
    [],
  );

  // useTabs runs before the reply-tracking state below it exists, so the two
  // hooks it needs are handed over through refs assigned later in this render.
  const applyExternalContentRef = useRef<
    ((path: string, priorContent: string, content: string, mtime?: number) => string) | null
  >(null);
  const migrateUnreadPathRef = useRef<((fromPath: string, toPath: string) => void) | null>(null);
  const onReloadedContent = useCallback(
    (path: string, priorContent: string, content: string, mtime?: number) =>
      applyExternalContentRef.current?.(path, priorContent, content, mtime) ?? content,
    [],
  );
  const onPathResolved = useCallback(
    (requestedPath: string, loadedPath: string) =>
      migrateUnreadPathRef.current?.(requestedPath, loadedPath),
    [],
  );
  const {
    tabs,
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
    switchTab,
    saveFile,
    getSaveState,
    whenSaved,
    flushSaves,
    getTabSnapshot,
    reloadFile,
    retryAllAccessDenied,
  } = useTabs({ onSaveError, onExternalContent: onReloadedContent, onPathResolved });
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

  const closeTab = useCallback(
    (path: string) => {
      if (isTabDirty(path)) {
        setPendingClose({ type: 'single', path });
        return;
      }
      closeTabDirect(path);
    },
    [isTabDirty, closeTabDirect],
  );

  const closeOtherTabs = useCallback(
    (keepPath: string) => {
      const hasDirty = tabs.some((t) => t.filePath !== keepPath && isTabDirty(t.filePath));
      if (hasDirty) {
        setPendingClose({ type: 'others', path: keepPath });
        return;
      }
      closeOtherTabsDirect(keepPath);
    },
    [tabs, isTabDirty, closeOtherTabsDirect],
  );

  const closeAllTabs = useCallback(() => {
    const hasDirty = tabs.some((t) => isTabDirty(t.filePath));
    if (hasDirty) {
      setPendingClose({ type: 'all' });
      return;
    }
    closeAllTabsDirect();
  }, [tabs, isTabDirty, closeAllTabsDirect]);

  const closeTabsToRight = useCallback(
    (path: string) => {
      const idx = tabs.findIndex((t) => t.filePath === path);
      const hasDirty = tabs.slice(idx + 1).some((t) => isTabDirty(t.filePath));
      if (hasDirty) {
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
        const url = hint
          ? `/api/pick-folder?defaultPath=${encodeURIComponent(hint)}`
          : '/api/pick-folder';
        // POST, not GET: this spawns a native dialog and persists a trusted
        // root on selection, so it must sit behind the application/json guard
        // that a cross-site page cannot satisfy without a preflight.
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
        });
        const data = (await res.json()) as { path?: string; cancelled?: boolean };
        if (!res.ok || data.cancelled || !data.path) {
          // Cancelled, failed, or returned no path. Leave the existing error
          // in place; the user can click the button again or close the tab.
          return false;
        }
        await retryAllAccessDenied();
        setGrantNonce((n) => n + 1);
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
    [activeFilePath, retryAllAccessDenied],
  );

  const [explorerDir, setExplorerDir] = useState<string | undefined>(undefined);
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
  const { recentFiles, addRecentFile, clearRecentFiles } = useRecentFiles();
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
  } = usePaneLayout();

  const [focusMode, setFocusMode] = useState(false);
  const focusSnapshotRef = useRef<{ explorerVisible: boolean; sidebarVisible: boolean } | null>(
    null,
  );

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
  // Whether the deck being opened lands on its summary (Review and send), and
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
    focusSnapshotRef.current = { explorerVisible, sidebarVisible };
    setExplorerVisible(false);
    setSidebarVisible(false);
    setFocusMode(true);
  }, [explorerVisible, sidebarVisible, setExplorerVisible, setSidebarVisible]);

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
    const snap = focusSnapshotRef.current;
    if (snap) {
      setExplorerVisible(snap.explorerVisible);
      setSidebarVisible(snap.sidebarVisible);
    }
    focusSnapshotRef.current = null;
    setFocusMode(false);
  }, [setExplorerVisible, setSidebarVisible]);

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
    [setLeftPanelView, setExplorerVisibleGuarded],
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
  // One level of undo for whatever a toast last offered to undo (a delete, a
  // diff reset), so Cmd+Z and the palette can still undo it after the toast.
  const undoSlot = useUndoSlot(activeFilePath);
  const {
    offer: offerUndo,
    peek: peekUndo,
    holds: holdsUndo,
    take: takeUndo,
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

  useEffect(() => {
    if (!toast.visible) {
      accResolvedRef.current = 0;
      accDeletedRef.current = 0;
      accRepliesRef.current = 0;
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
  const handleHighlightsPainted = useCallback((unpaintedIds: ReadonlySet<string> | null) => {
    setHighlightPaintTick((t) => t + 1);
    if (unpaintedIds !== null) setUnpaintedAnchors(unpaintedIds);
  }, []);
  const [requestedCommentFocus, setRequestedCommentFocus] = useState<{
    commentId: string;
    token: number;
    origin: CommentFocusOrigin;
  } | null>(null);

  // Modal state — only one modal can be open at a time
  const { activeModal, setActiveModal, toggleModal, openFilePicker } = useModalState();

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

  // Platform info for context menu labels
  const [revealLabel, setRevealLabel] = useState('Reveal in File Manager');
  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/platform', { signal: controller.signal })
      .then((r) => {
        if (!r.ok) throw new Error();
        return readJsonResponse<{ platform?: string }>(r);
      })
      .then((data) => {
        const platform = data?.platform;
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
  useAgentBaselines({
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

  // Copy document — strips comment markers so reviewers paste clean prose,
  // not the agent metadata. Lives at App level so the panel toolbar can call
  // it from either view.
  const [copyFeedback, setCopyFeedback] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Keyed by path, not one timer for the whole app: two tabs can be backfilling
  // at once, and a single timer meant whichever scheduled second cancelled the
  // first, dropping its corrected timestamps until some later event happened to
  // re-trigger it.
  const backfillTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  useEffect(
    () => () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      for (const timer of backfillTimersRef.current.values()) clearTimeout(timer);
      backfillTimersRef.current.clear();
    },
    [],
  );

  /**
   * Write back content whose timestamps we corrected on the way in.
   *
   * Every watcher goes through here, foreground and background alike. This is
   * NOT a user save and must not look like one: it is debounced so an agent can
   * finish a batch first, and it writes with a direct fetch rather than through
   * the save queue, because the queue reports a 409 as a failed save. A 409 is
   * the ordinary outcome here, not a failure. The agent edits the file between
   * the event that triggered this and the write itself, and the next event
   * re-triggers the backfill anyway.
   *
   * A background tab used to take the queue instead, so the same expected 409
   * surfaced on the tab as "File was modified externally. Reload to see
   * changes." for a write the reader never asked for.
   */
  const scheduleBackfillWrite = useCallback(
    (path: string, content: string, expectedMtime: number | undefined) => {
      const pending = backfillTimersRef.current.get(path);
      if (pending) clearTimeout(pending);
      backfillTimersRef.current.set(
        path,
        setTimeout(async () => {
          backfillTimersRef.current.delete(path);
          // The tab can close inside the debounce, and closing does not cancel
          // this: the timer lives here while every close path lives in useTabs,
          // and there are five of them, which is the shape that loses one.
          // Checking here instead covers all five and any later addition. What
          // it prevents is a PUT of pre-close content, with a pre-close
          // expectedMtime, for a file the reader has already put away.
          if (!getTabSnapshot(path)) return;
          try {
            const res = await fetch('/api/file', {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ path, content, expectedMtime }),
            });
            // On success, sync the tab's mtime to the post-backfill value so
            // the next user-initiated save doesn't 409 against the stale
            // pre-backfill mtime. The backfill's own write is suppressed by
            // the server's lastWrittenContent cache, so no SSE event will
            // deliver this mtime — we have to read it from the response.
            if (res.ok) {
              const data = await readJsonResponse<{ mtime?: number }>(res);
              if (data?.mtime != null) updateTab(path, { mtime: data.mtime });
            }
            // 409s are expected and benign here (see above) — ignore.
          } catch {
            // Network errors: the next SSE event will re-trigger the backfill.
          }
        }, BACKFILL_WRITE_DELAY_MS),
      );
    },
    [getTabSnapshot, updateTab],
  );
  // `announce` asks for a toast on success too: the View menu closes on the
  // click, taking the copy item's checkmark with it.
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
  const {
    selection,
    pendingSelection,
    commentSelection,
    isPending,
    clearSelection,
    lockSelection,
    unlockSelection,
    adoptSelection,
  } = useSelection(proseRef as RefObject<HTMLElement | null>, escapeOwnedElsewhereRef);

  // Mirrors cleanMarkdown for callbacks that must stay stable: the marker-free
  // document is what a copy hands back, and it is what the block spans index.
  const cleanMarkdownRef = useRef('');

  // Copy as Markdown: the document's own source where the selection lines up
  // with blocks, and markdown rebuilt from the rendered fragment where it does
  // not. The scope is exact either way, so what lands on the clipboard is what
  // was highlighted and nothing more.
  //
  // Read from the painted marks, or, for a touch or pen selection that stays
  // pending and is never painted, from the browser's own range (#101). Null
  // when neither is there to read.
  const selectionAsMarkdown = useCallback((): string | null => {
    const container = proseRef.current;
    if (!container) return null;
    const range = rangeFromPaintedSelection(container) ?? rangeFromLiveSelection(container);
    if (!range) return null;
    return resolveSelectionMarkdown(range, container, cleanMarkdownRef.current)?.markdown ?? null;
  }, []);
  // What the palette's "Copy selection as markdown" copies, read when the
  // palette OPENS rather than when the command runs (#163). Opening it focuses
  // its input, which takes the browser's live range with it, so a touch or pen
  // selection (pending, never painted) would have nothing left to read. And the
  // mouseup of a click on the item drops a committed selection before the
  // click lands, which took the item out of the list from under the pointer.
  const [paletteSelectionMarkdown, setPaletteSelectionMarkdown] = useState<string | null>(null);
  // Every way of opening the palette (the shortcut, the header's chip) goes
  // through here, so each reads the selection the same way first.
  const openCommandPalette = useCallback(() => {
    setPaletteSelectionMarkdown(selectionAsMarkdown());
    setActiveModal('commandPalette');
  }, [selectionAsMarkdown, setActiveModal]);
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
  } = useReviewSession(
    activeFilePath ? [...tabs.map((t) => t.filePath), activeFilePath] : tabs.map((t) => t.filePath),
  );
  // An agent can add files to a review this tab is showing (#117): open them.
  useOpenAddedReviewFiles(shownReviewSessions, openTabInBackground, showToast);
  // The review the docked row shows. Its files are what the tab strip marks,
  // so the marks match what the row's Send covers even with other reviews
  // open, and whether it needs the reader sets the row's emphasis.
  // A user review brings its own Send for its files, so Hand off (the strip
  // button and the palette command alike) steps aside while the active file
  // is in one. An agent's review has no send of its own, only End review, so
  // the reader's own comments can still be handed off there.
  const reviewOwnsSending = useMemo(
    () =>
      !!activeFilePath &&
      shownReviewSessions.some(
        (session) => session.origin === 'user' && session.filePaths.includes(activeFilePath),
      ),
    [activeFilePath, shownReviewSessions],
  );
  const [shownReview, setShownReview] = useState<ShownReview | null>(null);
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
    handoffCounts,
    resolvedCommentCounts,
    commentIdsByFile,
    userRepliedLast,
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
    handleSidebarActivate,
    handleAnchorChange,
    handleReanchorToSelection,
    handleJumpToNext,
    handleJumpToPrev,
    updateAndSave,
  } = useComments({
    rawMarkdown,
    rawMarkdownRef,
    setRawMarkdown,
    saveFile,
    author,
    enableResolve: settings.enableResolve,
    keepLineBreaks: settings.keepLineBreaks,
    renderHtmlComments: settings.renderHtmlComments,
    hiddenCommentPrefixes: enabledHiddenCommentPrefixes,
    tabs,
    activeFilePath,
    viewerRef,
    rawViewRef,
    showToast,
    clearSelection,
    setAutoExpandForm,
    requestCommentFocus,
    undoSlot,
    liveSessionIds,
  });
  // Hand off's file picker leaves out files a user review owns, whose
  // comments that review's Send delivers.
  const handoffCountsOutsideReviews = useMemo(() => {
    const owned = new Set(
      shownReviewSessions
        .filter((session) => session.origin === 'user')
        .flatMap((session) => session.filePaths),
    );
    if (owned.size === 0) return handoffCounts;
    return new Map([...handoffCounts].filter(([path]) => !owned.has(path)));
  }, [handoffCounts, shownReviewSessions]);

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

    if (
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
  const railCapable = viewMode === 'rendered' && !(diffEnabled && currentSnapshot != null);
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
  const anchoredRailEmpty = railDensity === 'anchored' && marginComments.length === 0;
  useEffect(() => {
    setEmptyRailRequested(false);
  }, [activeFilePath]);
  useEffect(() => {
    if (!anchoredRailEmpty) setEmptyRailRequested(false);
  }, [anchoredRailEmpty]);
  const railHasContent = !anchoredRailEmpty || emptyRailRequested;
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
  // Off until the loaded document's width has painted, so opening or
  // switching to a document does not animate the sheet from the placeholder
  // width, or from the collapsed gutter to one its comments reserve.
  const pageWidthTransition = geometry.settled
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
  // menu's own outside-close to catch.
  const closeViewerMenu = viewerCtxMenu.close;
  const closeExplorerMenu = explorerCtxMenu.close;
  const closeTabMenu = tabCtxMenu.close;
  const closeSidebarMenu = sidebarCtxMenu.close;
  useEffect(() => {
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
      if (sidebarVisible && emptyRailRequested) {
        setEmptyRailRequested(false);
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
        requestedCommentFocus.origin !== 'creation' &&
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

  // A density-strip tick is a highlight click at a distance, and resolved
  // comments now reach the strip. Activating without deciding where the thread
  // goes reintroduces the dead click on exactly the surface this change added.
  const handleDensityJump = useCallback(
    (commentId: string) => {
      handleSidebarActivate(commentId);
      revealCommentThread(commentId);
    },
    [handleSidebarActivate, revealCommentThread],
  );
  const marginLayout = useMarginLayout(
    containerRef as RefObject<HTMLElement | null>,
    pageRef as RefObject<HTMLElement | null>,
    marginComments,
    activeCommentId,
    railShown,
    highlightPaintTick,
  );

  const densityEnabled = railCapable;
  const commentTicks = useCommentTicks(containerRef, comments, densityEnabled, highlightPaintTick);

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

  const {
    handOff: handleHandoff,
    prepareSend: prepareBannerSend,
    ensureSaved,
  } = useHandoff({
    activeFilePath,
    rawMarkdownRef,
    tabs,
    getSaveState,
    whenSaved,
    copyAgentPrompt: handleCopyAgentPrompt,
    captureReferences,
    showToast,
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

  // Strip `?review=<id>` from the address bar once a review resolves, so
  // a page reload doesn't re-open the tabs of a completed review and so
  // bookmarks don't carry a stale session ID.
  const handleReviewResolved = useCallback(() => {
    refreshReviewSessions();
    stripReviewParamFromUrl();
  }, [refreshReviewSessions]);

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
    if (activeFilePath) commentsByFile.set(activeFilePath, comments);
    for (const tab of tabs) {
      if (commentsByFile.has(tab.filePath)) continue;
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

  // Decision markers still asking, across the open tabs. The pending decks are
  // re-read from the server the moment this changes (a deck posted, sent from
  // another window, or let go by its agent), not only on the 5s poll.
  const liveDecisionKey = useMemo(() => {
    const ids: string[] = [];
    for (const list of commentsByFile.values())
      for (const c of list) if (isDecision(c) && c.expectsReply === true) ids.push(c.id);
    return ids.sort().join(',');
  }, [commentsByFile]);
  const shownSessionIds = useMemo(
    () => shownReviewSessions.map((s) => s.id),
    [shownReviewSessions],
  );
  // The server's pending deck per shown session: which questions it holds, in
  // what order, under which askId, on which file. The banner counts and opens
  // decks from this rather than from the markers, so a deck whose markers were
  // all removed from the file still shows, and can be sent or ended.
  const { decks: pendingDecks, refresh: refreshPendingDecks } = usePendingDecks(
    shownSessionIds,
    liveDecisionKey,
  );

  // Total and answered counts per pending deck, for the banner row, the send
  // confirm and the tab title. A removed card counts toward the total, as it
  // is sent as skipped.
  const decisionCountsBySession = useMemo(() => {
    const map = new Map<string, { total: number; answered: number; filePath: string }>();
    for (const [sessionId, deck] of pendingDecks) {
      const { decisions } = deckMembership(deck.ids, commentsByFile.get(deck.filePath) ?? []);
      const answered = decisions.filter((c) => decisionVerdict(c) !== null).length;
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
  const shownAskIdRef = useRef<string | null>(null);
  shownAskIdRef.current = shownDeck?.askId ?? null;

  // Whether the active file's own session has a deck here: what Cmd+. and the
  // palette open.
  const activeDeckAvailable =
    !!activeSession && pendingDecks.get(activeSession.id)?.filePath === activeFilePath;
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
    [pendingDecks, activeFilePath, switchTab, enterFocusDeck, activeFilePathRef],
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

  // Cmd+. means "the best focus this file has": a deck when an agent has
  // asked for decisions, document-only focus otherwise.
  const toggleFocusMode = useCallback(() => {
    // A note still in its field (an own answer being typed, say) is saved
    // before the card goes, as leaving the field would.
    if (focusDeckOpen) {
      focusNoteCommitRef.current?.();
      exitFocusDeck();
    } else if (focusMode) exitFocusMode();
    else if (activeDeckAvailable && activeSession) requestEnterFocusDeck(activeSession.id);
    else enterFocusMode();
  }, [
    focusDeckOpen,
    exitFocusDeck,
    focusMode,
    exitFocusMode,
    activeDeckAvailable,
    activeSession,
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
        `Sent ${decided} decision${decided === 1 ? '' : 's'}${skipped > 0 ? `, ${skipped} skipped` : ''}`,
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
    setSendingAskId(askId);
    try {
      const r = await sendFocusDeck(expected, () => flushSaves(filePath));
      if (!r.ok) refreshDecksAfterFailedSend();
      return r;
    } finally {
      setSendingAskId((prev) => (prev === askId ? null : prev));
    }
  }, [focusDeck, buildDeckExpected, sendFocusDeck, flushSaves, refreshDecksAfterFailedSend]);

  // The resumed deck's Copy. Bound at the click to the file, the deck's
  // members and the deck itself: the shown note is committed, every write of
  // the file waited out (one queued during the wait included), and the copy
  // dropped without a word if the reader moved to another file or deck
  // meanwhile. The markers are then read again from the saved text, so what
  // is copied is what the agent will find on disk. Nothing is written: a copy
  // is not a delivery.
  const handleCopyResumed = useCallback(async (): Promise<number | null> => {
    if (!shownDeck || shownDeck.kind !== 'resumed') return null;
    const { filePath, askId } = shownDeck;
    const memberIds = [...shownDeck.ids];
    focusNoteCommitRef.current?.();
    do {
      if (!(await ensureSaved([filePath]))) return null;
    } while (getSaveState(filePath) === 'saving');
    if (activeFilePathRef.current !== filePath || shownAskIdRef.current !== askId) return null;

    let markers: MdComment[];
    try {
      markers = parseComments(rawMarkdownRef.current ?? '').comments;
    } catch {
      showToast("Couldn't copy: the file's comments could not be read.", 'error');
      return null;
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
      return null;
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
      return null;
    }
    try {
      await navigator.clipboard.writeText(buildResumedDecisionsPrompt({ filePath, decisions }));
    } catch {
      showToast("Couldn't copy to clipboard. Needs https:// or localhost.", 'error');
      return null;
    }
    const n = decisions.length;
    showToast(`Copied ${n} decision${n === 1 ? '' : 's'}. Paste them into your agent.`, 'success');
    return n;
  }, [shownDeck, ensureSaved, getSaveState, activeFilePathRef, rawMarkdownRef, showToast]);

  const [focusShownId, setFocusShownId] = useState<string | null>(null);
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
  // subtree on every highlight pass, which drops the dimming and detaches the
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
  // when the question lives on a non-active file.
  const handleJumpToAsk = useCallback(
    (sessionId: string) => {
      const asks = pendingAsksBySession.get(sessionId);
      if (!asks || asks.length === 0) return;
      const target = asks.find((a) => a.filePath === activeFilePath) ?? asks[0];
      if (target.filePath !== activeFilePath) {
        switchTab(target.filePath);
        // Let the tab's comments render before requesting card focus.
        setTimeout(() => requestCommentFocus(target.commentId), 150);
      } else {
        requestCommentFocus(target.commentId);
      }
    },
    [pendingAsksBySession, activeFilePath, switchTab, requestCommentFocus],
  );

  // The banner's Review and send and the palette's Critique: review and send open
  // the deck on its summary: the one place a deck is sent from. A deck that is
  // already open is moved to its summary in place, keeping what was skipped.
  const requestReviewAndSend = useCallback(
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
    if (!diffEnabled) {
      setDiffEnabled(true);
      setDiffPending(false);
    } else {
      setDiffEnabled(false);
    }
  }, [diffEnabled, setDiffEnabled]);

  const handleMarkReviewed = useCallback(() => {
    resetDiffWithUndo('Diff reset.');
  }, [resetDiffWithUndo]);

  const mermaidBlocks = useMemo(() => collectMermaidBlocks(cleanMarkdown), [cleanMarkdown]);

  // Mermaid rendering — hoisted here so both MarkdownViewer and the fullscreen modal
  // can share the same pre-rendered SVG map without double-rendering.
  const persistedTheme = usePersistedTheme();
  const mermaidFullscreen = useMermaidFullscreen();
  const openMermaidFullscreenState = mermaidFullscreen.open;
  const renderedDiffVisible = Boolean(diffEnabled && currentSnapshot != null && diffLines);
  // Whether MarkdownViewer's own highlight pass is the thing currently
  // painting the document: raw view and the diff overlay (RenderedDiffView)
  // both replace it with a component that never calls onHighlightsPainted, so
  // unpaintedAnchors would otherwise keep answering for a pass that is not
  // running any more.
  const renderedViewerActive = viewMode === 'rendered' && !renderedDiffVisible;

  // An unsent comment draft is set aside when its file leaves the rendered
  // view (a tab switch, the raw view) and handed back when the file returns
  // (#196). This also owns clearing the selection on the way out, which the
  // tab-switch effect and the toolbar's raw button each used to do: it has to
  // read the selection before it goes. A file still on its first load is not
  // on screen yet, so a draft for a file opened again waits for the load to
  // finish. A load that fails still hands it back, in the failed state, so
  // the text can be copied.
  //
  // A draft is postable only on the markdown its selection was made on
  // (comments aside, which leave the text alone). If the file changed
  // meanwhile, nothing on the page can prove which words the selection now
  // points at, so the draft comes back in the failed state and the reader
  // selects again.
  // Built once per document, not on every render: both halves are the size
  // of the document.
  const draftDocText = useMemo(() => draftDocKey(cleanMarkdown, html), [cleanMarkdown, html]);
  const {
    reportDraft,
    restoredDraft,
    selectionDoc,
    selectionUnplaceable,
    unplaceableReason,
    selectionStale,
    formKey: draftFormKey,
  } = useCommentDrafts({
    surfaceFile: viewMode === 'rendered' && !firstLoadInProgress ? activeFilePath : null,
    selection,
    pendingSelection,
    docText: draftDocText,
    underDiff: renderedDiffVisible,
    clearSelection,
    adoptSelection,
  });
  // The selection the viewer paints and the comment cards act on. Not a
  // draft's whose file changed: the viewer would find the same words
  // somewhere else, and "re-anchor to selection" would move a comment there.
  // Nor another file's, for the one commit that switches files before the
  // selection is cleared.
  const paintedSelection = selectionUnplaceable || selectionStale ? null : selection;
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

  // Heading tracking / table of contents
  const { tocHeadings, activeHeadingId, setActiveHeadingId, spyDisabledRef, scrollSpyRafRef } =
    useHeadingTracking(containerRef, viewerRef, html);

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
      showSearch &&
      searchQuery !== '' &&
      containerRef.current?.querySelector('mark[data-search-active]') != null,
    [showSearch, searchQuery],
  );
  const captureReadingPosition = useScrollMemory({
    containerRef,
    getBlocks: getViewerBlocks,
    activeFilePath,
    view: readingView,
    rendered: activeBodyShown,
    restoreYields: searchHoldsScroll,
  });

  const handleHeadingNavigate = useCallback(
    (id: string) => {
      cancelAnimationFrame(scrollSpyRafRef.current);
      spyDisabledRef.current = true;
      setActiveHeadingId(id);

      if (viewMode === 'raw') {
        rawViewRef.current?.scrollToHeading(id);
        return;
      }

      const container = containerRef.current;
      const el = container?.querySelector(`#${CSS.escape(id)}`);
      if (!container || !el) return;
      // Land the heading below the floating section breadcrumb rather than
      // under it: the pill covers the top of the document once scrolled.
      const top =
        el.getBoundingClientRect().top -
        container.getBoundingClientRect().top +
        container.scrollTop;
      // The breadcrumb only floats over a rail-capable view; elsewhere only
      // the headings' own 16px margin applies.
      const offset = railCapable ? HEADING_JUMP_OFFSET : 16;
      container.scrollTo({ top: Math.max(0, top - offset), behavior: 'smooth' });
    },
    [setActiveHeadingId, viewMode, railCapable, scrollSpyRafRef, spyDisabledRef],
  );

  const breadcrumbChain = useMemo(
    () => headingChain(tocHeadings, activeHeadingId),
    [tocHeadings, activeHeadingId],
  );

  // Clear transient state on tab switch
  const prevFilePathRef = useRef(activeFilePath);
  useEffect(() => {
    if (prevFilePathRef.current !== activeFilePath) {
      prevFilePathRef.current = activeFilePath;
      setActiveCommentId(null);
      setDiffEnabled(false);
      setDiffPending(false);
      // The selection is cleared by useCommentDrafts, which first sets aside
      // any draft written on it.
      // The viewer's menu holds a SelectionInfo captured in the document being
      // left. Its items would anchor into the one arriving.
      closeViewerMenu();
    }
  }, [activeFilePath, setDiffEnabled, setActiveCommentId, closeViewerMenu]);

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
  const { unreadByPath, markRepliesUnread, markRepliesRead, migrateUnreadPath } =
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
      opts: { priorLoaded: boolean; arrivingReplyIds?: ReadonlySet<string> },
    ): { content: string; arrivingReplyIds: ReadonlySet<string> } => {
      if (!opts.priorLoaded) return { content, arrivingReplyIds: NO_REPLY_IDS };
      const arrivingReplyIds = opts.arrivingReplyIds ?? findArrivingReplies(priorContent, content);
      markRepliesUnread(path, arrivingReplyIds);
      return {
        content: correctReplyTimestamps(content, arrivingReplyIds, mtime),
        arrivingReplyIds,
      };
    },
    [correctReplyTimestamps, findArrivingReplies, markRepliesUnread],
  );

  // Reload fetches on its own inside useTabs, so it reaches the sequence above
  // through this ref rather than by threading the callback down. Prior content
  // of "" means the tab never loaded, so there is nothing to diff against.
  applyExternalContentRef.current = (path, priorContent, content, mtime) =>
    applyExternalContent(path, priorContent, content, mtime, {
      priorLoaded: priorContent.length > 0,
    }).content;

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

  // File watcher — live reload from server SSE (Feature 8: detect status transitions)
  const onExternalChange = useCallback(
    (content: string, mtime: number | undefined, path: string) => {
      // The event names the file it was raised for, which is not necessarily
      // the active tab by the time it lands: the callback is re-pointed on
      // every render while the EventSource is only closed in an effect
      // cleanup, so an event queued before a tab switch runs after it.
      // Everything keyed by path uses the event's path; only what the reader
      // is looking at (toast, diff hint, the active tab's content ref) is
      // gated on this still being the active tab.
      const isActiveTab = path === activeFilePath;
      const snapshot = getTabSnapshot(path);
      if (!isActiveTab && !snapshot) return;
      // Once the event turns out to belong to a tab the reader has moved off,
      // it gets the background handler's rules: never overwrite unsaved local
      // edits, in memory or (via the debounced save below) on disk.
      if (!isActiveTab && snapshot?.dirty === true) return;
      // The active tab's live content lives in the ref, which is ahead of the
      // snapshot; a background tab has only its snapshot. Either way, content
      // that hasn't loaded yet is not a baseline to diff against.
      const priorContent = isActiveTab ? rawMarkdownRef.current : (snapshot?.rawMarkdown ?? '');
      // An open menu holds a selection captured in the text being replaced, so
      // it would act on words that may have moved or gone (#87). A tab switch
      // closes it for the same reason.
      if (isActiveTab && content !== priorContent) closeViewerMenu();
      const priorLoaded = snapshot ? !snapshot.isLoading : priorContent.length > 0;

      // Detect comment changes before updating so we can show toast/diff hints.
      let cleanContentChanged = false;
      let arrivingReplyIds: ReadonlySet<string> = NO_REPLY_IDS;
      try {
        const { comments: oldComments, cleanMarkdown: oldClean } = parseComments(priorContent);
        const { comments: newComments, cleanMarkdown: newClean } = parseComments(content);
        cleanContentChanged = oldClean !== newClean;
        const newById = new Map(newComments.map((c) => [c.id, c]));

        let deletedCount = 0;
        let resolvedCount = 0;
        for (const oldC of oldComments) {
          const newC = newById.get(oldC.id);
          if (!newC) {
            deletedCount++;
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
        arrivingReplyIds = priorLoaded ? findNewReplyIds(oldComments, newComments) : NO_REPLY_IDS;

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
            const diffAction =
              cleanContentChanged && currentSnapshotRef.current != null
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
            showToast(`${parts.join(', ')} externally`, 'info', diffAction);
          }
        }
      } catch {
        // Ignore parse errors — still update the content
      }

      const { content: nextContent } = applyExternalContent(path, priorContent, content, mtime, {
        priorLoaded,
        arrivingReplyIds,
      });

      // Update content directly via updateTab (NOT setRawMarkdown which marks
      // dirty:true). External changes already match disk, so dirty must be false.
      // Also synchronously update rawMarkdownRef so back-to-back user edits
      // (e.g. add-comment right after SSE) read the latest content, not stale state.
      if (isActiveTab) {
        rawMarkdownRef.current = nextContent;
      }
      updateTab(path, {
        rawMarkdown: nextContent,
        ...(mtime != null ? { mtime } : {}),
        dirty: false,
      });

      // Persist the corrected timestamps back to disk so reloads see the right
      // values.
      if (nextContent !== content) {
        scheduleBackfillWrite(path, nextContent, mtime);
      }

      // Flag the diff button when content changed and a snapshot exists
      if (cleanContentChanged && currentSnapshotRef.current != null) {
        setDiffPending(true);
      }
    },
    [
      activeFilePath,
      applyExternalContent,
      closeViewerMenu,
      getTabSnapshot,
      scheduleBackfillWrite,
      setDiffEnabled,
      showToast,
      updateTab,
    ],
  );

  // Keep a stable ref so the visibility-restore effect can call it without
  // adding it to its dependency array (which would cause reconnect churn).
  const onExternalChangeRef = useRef(onExternalChange);
  onExternalChangeRef.current = onExternalChange;

  useFileWatcher({ filePath: activeFilePath, onExternalChange });

  // Watch background tabs for external changes so they stay fresh during handoff.
  // The active tab is handled by useFileWatcher above; this covers the rest.
  // Keyed by path list so connections only churn when tabs open/close/switch.
  const backgroundPathsKey = tabs
    .map((t) => t.filePath)
    .filter((p) => p && p !== activeFilePath)
    .join('\0');

  useEffect(() => {
    if (!pageVisible) return;
    const paths = backgroundPathsKey ? backgroundPathsKey.split('\0') : [];
    if (paths.length === 0) return;

    // Single multiplexed SSE connection for all background tabs to avoid
    // exhausting the browser's per-origin HTTP/1.1 connection limit (6).
    // Also closed when the browser tab is hidden so multiple browser tabs
    // to the same server don't exhaust the limit.
    const params = paths.map((p) => `path=${encodeURIComponent(p)}`).join('&');
    const es = new EventSource(`/api/watch?${params}`);
    es.addEventListener('change', (e) => {
      try {
        const { content, path, mtime } = JSON.parse(e.data);
        const snapshot = getTabSnapshot(path);
        // Skip dirty background tabs entirely. The user has unsaved local
        // edits we'd otherwise overwrite (in memory AND on disk via the
        // backfill write below). They should resolve the conflict by switching
        // to the tab and reloading explicitly.
        if (snapshot?.dirty === true) return;
        if (!snapshot) return;
        // Same sequence the active-tab handler runs (stamp the arriving
        // replies, mark them unread), minus the toast, since background tabs
        // aren't visible. The background case is the one that matters most: a
        // handoff answered on a tab the reader isn't looking at, where the
        // unread mark is the only thing that survives until they switch to it.
        const { content: nextContent } = applyExternalContent(
          path,
          snapshot.rawMarkdown,
          content,
          mtime,
          { priorLoaded: !snapshot.isLoading },
        );
        updateTab(path, {
          rawMarkdown: nextContent,
          ...(mtime != null ? { mtime } : {}),
        });
        if (nextContent !== content) {
          scheduleBackfillWrite(path, nextContent, mtime);
        }
      } catch {
        // ignore malformed events
      }
    });

    return () => es.close();
  }, [
    applyExternalContent,
    backgroundPathsKey,
    getTabSnapshot,
    pageVisible,
    scheduleBackfillWrite,
    updateTab,
  ]);

  // When the browser tab becomes visible again, fetch the active file and
  // route through onExternalChange so the user gets toast/blue-dot notifications
  // for changes that happened while SSE was disconnected.
  const wasHiddenRef = useRef(false);
  useEffect(() => {
    if (!pageVisible) {
      wasHiddenRef.current = true;
      return;
    }
    if (wasHiddenRef.current && activeFilePath) {
      wasHiddenRef.current = false;
      const controller = new AbortController();
      fetch(`/api/file?path=${encodeURIComponent(activeFilePath)}`, {
        signal: controller.signal,
      })
        .then((res) => (res.ok ? res.json() : null))
        .then((data: { content?: string; mtime?: number } | null) => {
          if (!data?.content) return;
          if (data.content !== rawMarkdownRef.current) {
            onExternalChangeRef.current(data.content, data.mtime, activeFilePath);
          }
        })
        .catch((err) => {
          if (err instanceof DOMException && err.name === 'AbortError') return;
          // Network error — fall back to silent reload
          reloadFile();
        });
      return () => controller.abort();
    }
  }, [pageVisible, activeFilePath, reloadFile]);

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

  // Open files referenced by ?review=<sessionId> in URL on first load.
  // The session itself is discovered via useReviewSession's poll; this
  // effect just makes sure the relevant tabs are open, activating the one the
  // reader had open before a reload (the first file on a first visit).
  const reviewTabsOpenedRef = useRef(false);
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const reviewId = params.get('review');
    if (!reviewId) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`/api/review-sessions/${reviewId}`);
        if (!res.ok) return;
        const session = (await res.json()) as { filePaths: string[] };
        if (cancelled) return;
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
        reviewTabsOpenedRef.current = true;
        // The explorer starts beside the document that opens, which a reload
        // can make a file other than the first.
        if (activeTarget) {
          const parent = getParentDir(activeTarget);
          if (parent) setExplorerDir(parent);
        }
      } catch {
        /* ignore */
      } finally {
        if (!cancelled) setReviewTargetKnown(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [openTab, openTabInBackground]);

  // Remember the active document for a reload of this review. Only once the
  // review's own tabs are open: until then activeFilePath can be a file the
  // CLI or config opened, which would overwrite the reader's choice.
  useEffect(() => {
    if (!activeFilePath || !reviewTabsOpenedRef.current) return;
    const reviewId = new URLSearchParams(window.location.search).get('review');
    if (reviewId) saveActiveTab(reviewId, activeFilePath);
  }, [activeFilePath]);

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
      window.history.replaceState({}, '', window.location.pathname);
      return;
    }
    if (urlDir) {
      setExplorerDir(urlDir);
      setExplorerVisible(true);
      setInitialTargetKnown(true);
      window.history.replaceState({}, '', window.location.pathname);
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
  }, [openTab, addRecentFile, setExplorerVisible, savedSession]);

  const handleOpenFile = useCallback(
    (path: string) => {
      if (path.trim()) {
        openTab(path.trim());
        addRecentFile(path.trim());
      }
    },
    [openTab, addRecentFile],
  );

  const revealInFinder = useCallback(
    (path: string) => {
      fetch('/api/reveal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path }),
      })
        .then((r) => {
          if (!r.ok) showToast('Could not reveal file', 'error');
        })
        .catch(() => {
          showToast('Could not reveal file', 'error');
        });
    },
    [showToast],
  );

  const handleExplorerOpenFile = useCallback(
    (path: string) => {
      openTab(path.trim());
      addRecentFile(path.trim());
    },
    [openTab, addRecentFile],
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
  const selectionPlaceable = useMemo(
    () =>
      !commentSelection ||
      (!selectionUnplaceable && canPlaceRenderedSelection(cleanMarkdown, commentSelection)),
    [cleanMarkdown, commentSelection, canPlaceRenderedSelection, selectionUnplaceable],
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
  const canPlaceSelection = useCallback(
    (sel: SelectionInfo) =>
      // The committed selection can no longer take a comment (its file changed
      // since it was made, or it was made in the diff view): its Comment item
      // would only open a form whose submit is refused. A draft handed back
      // also matches by text and offset, as it always has; any other
      // selection only by identity, so a fresh selection of the same words
      // made after the edit keeps its Comment item.
      !(
        selectionUnplaceable &&
        selection !== null &&
        (sel === selection ||
          (restoredDraft !== null &&
            sel.text === selection.text &&
            sel.offset === selection.offset))
      ) && canPlaceRenderedSelection(cleanMarkdown, sel),
    [cleanMarkdown, canPlaceRenderedSelection, selectionUnplaceable, selection, restoredDraft],
  );

  // Context menu handlers
  const {
    ctxMenuItems,
    explorerCtxMenuItems,
    tabCtxMenuItems,
    sidebarCtxMenuItems,
    handleViewerContextMenu,
    handleExplorerContextMenu,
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
    setAutoExpandForm,
    triggerEdit,
    triggerReply,
    viewerRef,
    handleExplorerOpenFile,
    openTabInBackground,
    addRecentFile,
    revealInFinder,
    revealLabel,
    revealDirInExplorer,
    tabs,
    closeTab,
    closeOtherTabs,
    closeAllTabs,
    closeTabsToRight,
    viewerCtxMenu,
    explorerCtxMenu,
    tabCtxMenu,
    sidebarCtxMenu,
  });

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

      // Cmd+K : Open command palette (works even in inputs)
      if (mod && e.key === 'k') {
        e.preventDefault();
        if (activeModal === 'commandPalette') setActiveModal(null);
        else openCommandPalette();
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
        if (explorerVisible && leftPanelView === 'outline') {
          setExplorerVisibleGuarded(false);
        } else {
          setExplorerVisibleGuarded(true);
          setLeftPanelView('outline');
        }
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

      // Cmd+Shift+M : Start commenting on selection
      if (mod && e.shiftKey && e.key.toLowerCase() === 'm') {
        e.preventDefault();
        if (commentableSelectionRef.current && selectionPlaceableRef.current) {
          lockSelection();
        }
        return;
      }

      // Cmd+Shift+[ / ] : Switch tabs (matches VS Code / Safari). Not from a
      // text field, where a switch would throw away what is being typed,
      // except the comment form's: its draft is set aside and handed back
      // (#196). A draft handed back takes the keyboard, so without this the
      // shortcut would stop for good at the first tab holding one.
      const inCommentDraft = isInput && target.closest('[data-comment-form]') !== null;
      if (mod && e.shiftKey && (!isInput || inCommentDraft) && activeModal !== 'commandPalette') {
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

      // Keys below only work outside inputs and when the command palette is
      // closed. (The Mermaid fullscreen modal already short-circuited above.)
      if (isInput || activeModal === 'commandPalette') return;

      // Cmd+Z : Undo what the last Undo toast offered (a delete, a diff
      // reset), after the toast is gone too. Below the input check,
      // so a text field, the reply composer, and an inline edit keep their own
      // undo. Not under a dialog (settings, the shortcuts panel, the file
      // opener, a confirm, including the rail's own Delete all): the comment
      // would come back behind it, and a Delete all confirm would go on
      // counting without it. The find bar leaves the document in use, so it
      // doesn't count. Nothing to undo in this file leaves the key alone.
      if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'z') {
        const dialogOpen =
          (activeModal !== null && activeModal !== 'search') ||
          document.querySelector('[role="alertdialog"]') !== null;
        if (!dialogOpen && undoLast()) e.preventDefault();
        return;
      }

      // ? : Toggle keyboard shortcuts help
      if (e.key === '?') {
        e.preventDefault();
        toggleModal('shortcuts');
        return;
      }

      if (mod || e.shiftKey || e.altKey) return;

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
    explorerVisible,
    leftPanelView,
    openFilePicker,
    setExplorerVisibleGuarded,
    setLeftPanelView,
    switchTabByOffset,
    showSearch,
    setActiveModal,
    setSearchFocusTrigger,
    toggleExplorerPane,
    toggleCommentsSurface,
    toggleFocusMode,
    focusDeckOpen,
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
        viewerSelectionText: selectionRef.current?.text ?? null,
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
  const navigationCommands = useMemo(
    (): Command[] => [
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
        id: 'find',
        label: 'Find in document',
        shortcut: `${modKey}+F`,
        section: 'Navigation',
        onExecute: () => {
          setActiveModal('search');
          setSearchFocusTrigger((t) => t + 1);
        },
      },
    ],
    [handleJumpToNext, handleJumpToPrev, switchTabByOffset, setActiveModal, setSearchFocusTrigger],
  );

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
                } else if (activeSession) requestEnterFocusDeck(activeSession.id);
              },
            },
            // A resumed deck is never sent: this reaches a live deck only.
            ...(shownDeck?.kind !== 'resumed' || activeDeckAvailable
              ? [
                  {
                    id: 'focus-send',
                    label: 'Critique: review and send',
                    section: 'View',
                    onExecute: () => {
                      // The deck on screen, else the one being opened (its ask may
                      // still be loading), else the active file's own.
                      const sessionId =
                        shownLiveDeck?.sessionId ?? focusSessionId ?? activeSession?.id;
                      if (sessionId) requestReviewAndSend(sessionId);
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
        onExecute: () => setViewMode('rendered'),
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
      {
        id: 'view-raw',
        label: 'Switch to raw markdown',
        section: 'View',
        onExecute: () => setViewMode('raw'),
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
        onExecute: () => {
          if (explorerVisible && leftPanelView === 'outline') {
            setExplorerVisibleGuarded(false);
          } else {
            setExplorerVisibleGuarded(true);
            setLeftPanelView('outline');
          }
        },
      },
    ];
    if (currentSnapshot != null) {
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
    setViewMode,
    updateDocWidth,
    updateProseSize,
    updateKeepLineBreaks,
    settings.keepLineBreaks,
    setExplorerVisibleGuarded,
    setLeftPanelView,
    explorerVisible,
    leftPanelView,
    currentSnapshot,
    diffEnabled,
    handleDiffToggle,
    handleOpenMermaidFullscreen,
    toggleFocusMode,
    toggleExplorerPane,
    toggleCommentsSurface,
    handleTriage,
    settings.enableFocus,
    activeFilePath,
    focusDeckAvailable,
    focusDeckOpen,
    requestEnterFocusDeck,
    exitFocusDeck,
    activeSession,
    shownLiveDeck?.sessionId,
    shownDeck?.kind,
    activeDeckAvailable,
    focusSessionId,
    requestReviewAndSend,
    resumeStartId,
    openResumedDeck,
  ]);

  const fileCommands = useMemo((): Command[] => {
    const cmds: Command[] = [
      { id: 'reload-file', label: 'Reload file', section: 'File', onExecute: reloadFile },
      {
        id: 'open-file',
        label: 'Open file',
        shortcut: `${modKey}+O`,
        section: 'File',
        onExecute: openFilePicker,
      },
    ];
    if (diffChunkCount > 0) {
      cmds.push({
        id: 'mark-reviewed',
        label: 'Mark reviewed',
        section: 'File',
        onExecute: handleMarkReviewed,
      });
    }
    return cmds;
  }, [reloadFile, openFilePicker, handleMarkReviewed, diffChunkCount]);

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
    [setTheme, setActiveModal],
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
    if (comments.length > 0) {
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
    // Same gate as the Hand off button (handoffCounts and reviewOwnsSending),
    // not the open count, which also includes agent questions the reviewer
    // has not answered.
    if (activeFilePath && !reviewOwnsSending && (handoffCounts.get(activeFilePath) ?? 0) > 0) {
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
    handoffCounts,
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
  // no dismiss. Those tabs keep their content and report through the toolbar.
  const showAccessRequest = errorKind === 'access-denied' && !rawMarkdown;

  // If the card is still up after a completed grant, the folder the user picked
  // does not contain the file. See `sawGrant` above.
  useEffect(() => {
    if (!showAccessRequest) setSawGrant(false);
  }, [showAccessRequest]);

  // Optimistic sent IDs and reply keys: updated immediately when a batch is
  // sent, before the server round-trip completes. Merged with the sessions'
  // sentCommentIds and sentReplyIds so the "Sent" badges appear instantly on
  // click, and so the banner does not offer the same batch again in the gap
  // before the next refresh reports it.
  const [optimisticSentIds, setOptimisticSentIds] = useState<string[]>([]);
  const [optimisticSentReplyKeys, setOptimisticSentReplyKeys] = useState<string[]>([]);
  const handleBatchSent = useCallback(
    (ids: string[], replyKeys: string[]) => {
      setOptimisticSentIds((prev) => [...prev, ...ids]);
      setOptimisticSentReplyKeys((prev) => [...prev, ...replyKeys]);
      refreshReviewSessions();
    },
    [refreshReviewSessions],
  );
  // Comment ids are unique across files, so one set serves every session.
  const optimisticSent = useMemo(
    () => ({
      commentIds: new Set(optimisticSentIds),
      replyKeys: new Set(optimisticSentReplyKeys),
    }),
    [optimisticSentIds, optimisticSentReplyKeys],
  );

  // A sent thread the reviewer has replied to since stays out of this list
  // until that reply goes out, so its card agrees with the banner's Send count.
  // `userRepliedLast` is rebuilt whenever any tab's text changes, so the list is
  // keyed by its contents (NUL cannot appear in an id): the viewer re-lays its
  // highlights whenever this identity changes, and that must not happen for an
  // edit that leaves the sent set alone.
  const sentCommentIdsKey = useMemo(
    () =>
      effectiveSentCommentIds(
        reviewSessions.flatMap((s) => s.sentCommentIds),
        optimisticSentIds,
        userRepliedLast,
        [...reviewSessions.flatMap((s) => s.sentReplyIds ?? []), ...optimisticSentReplyKeys],
      ).join('\0'),
    [reviewSessions, optimisticSentIds, optimisticSentReplyKeys, userRepliedLast],
  );
  const sentCommentIds = useMemo(
    () => (sentCommentIdsKey ? sentCommentIdsKey.split('\0') : []),
    [sentCommentIdsKey],
  );

  // Clear optimistic IDs when the review session ends
  useEffect(() => {
    if (
      reviewSessions.length === 0 &&
      (optimisticSentIds.length > 0 || optimisticSentReplyKeys.length > 0)
    ) {
      setOptimisticSentIds([]);
      setOptimisticSentReplyKeys([]);
    }
  }, [reviewSessions, optimisticSentIds, optimisticSentReplyKeys]);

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
  // same question, so this is the one list.
  const overlayOpen =
    activeModal !== null ||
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
  overlayOpenRef.current = overlayOpen;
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

  return (
    <div data-app-root className="h-screen flex flex-col bg-frame">
      <div className="flex-1 min-h-0 flex p-2 pb-0">
        <ReadingPositionCapture
          path={activeFilePath}
          view={readingView}
          onLeave={captureReadingPosition}
        />
        {/* Full-height left sidebar: expanded panel or slim icon rail. It owns
          the window's left edge top to bottom (the chrome row starts to its
          right). Hidden entirely in focus mode. */}
        {!focusMode && (
          <>
            <div
              className={`relative rounded-[10px] outline outline-1 outline-border -outline-offset-1 bg-surface-secondary shrink-0 overflow-hidden ${
                explorerVisible ? '' : 'mr-2'
              } ${isDragging ? '' : 'transition-[width] duration-200 ease-in-out'}`}
              style={{ width: explorerVisible ? explorerWidth : 40 }}
            >
              {/* Expanded panel. Fixed width so its content clips during the
                  width animation instead of reflowing. Mounted only while
                  open (the container keeps animating). */}
              {explorerVisible && (
                <div
                  className="h-full flex flex-col"
                  style={{ width: explorerWidth }}
                  data-sidebar-panel
                >
                  {/* Top row: the Explorer and Outline switch, and close. Its
                    34px matches the tab strip, so the two rows share a center
                    line. Its left padding reads
                    --window-inset-left, which a desktop shell sets here to clear
                    its window controls; when that leaves the row too narrow,
                    the two switches drop to icons (a container query). */}
                  <div
                    data-sidebar-top
                    className="@container h-[34px] flex items-center gap-1 pr-2 shrink-0"
                    style={{ paddingLeft: 'calc(var(--window-inset-left, 0px) + 0.25rem)' }}
                  >
                    <div className="min-w-0 flex items-center gap-0.5">
                      <button
                        onClick={() => setLeftPanelView('explorer')}
                        className={`px-2.5 py-1.5 rounded text-xs font-medium transition-colors ${
                          leftPanelView === 'explorer'
                            ? 'bg-surface-inset text-content'
                            : 'text-content-muted hover:text-content-secondary hover:bg-tint/50'
                        }`}
                        title="File explorer"
                      >
                        <svg
                          className="w-3.5 h-3.5 inline-block mr-1 @max-[200px]:mr-0 -mt-0.5"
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
                        <span className="@max-[200px]:sr-only">Explorer</span>
                      </button>
                      <button
                        onClick={() => setLeftPanelView('outline')}
                        className={`px-2.5 py-1.5 rounded text-xs font-medium transition-colors ${
                          leftPanelView === 'outline'
                            ? 'bg-surface-inset text-content'
                            : 'text-content-muted hover:text-content-secondary hover:bg-tint/50'
                        }`}
                        title="Document outline"
                      >
                        <svg
                          className="w-3.5 h-3.5 inline-block mr-1 @max-[200px]:mr-0 -mt-0.5"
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
                        <span className="@max-[200px]:sr-only">Outline</span>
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
                          revealNonce={explorerRevealNonce}
                          revealPath={explorerRevealPath}
                          revealConsumedNonce={explorerRevealConsumedRef.current}
                          onRevealConsumed={handleExplorerRevealConsumed}
                          activeFilePath={activeFilePath}
                          homeDir={homeDir}
                          onOpenFile={handleExplorerOpenFile}
                          onClose={() => setExplorerVisible(false)}
                          onContextMenu={handleExplorerContextMenu}
                          onTrustFolder={handleTrustFolder}
                          trustPending={trustFolderPending}
                          grantNonce={grantNonce}
                          hideHeader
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
                  className="absolute inset-y-0 left-0 w-10 flex flex-col items-center pb-1 gap-1.5"
                  // The collapsed form of the open panel, item for item: its
                  // first icon sits on the 34px row the panel's Explorer and
                  // Outline switch (and the tabs) share, and no logo. A desktop
                  // shell whose window controls sit over this corner sets
                  // --window-inset-top to push the icons below them.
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
                data-prose-font={settings.proseFont}
                data-prose-size={settings.proseSize}
              >
                <DocStrip
                  hasDocument={!!activeFilePath}
                  onCritique={activeFilePath && settings.enableFocus ? handleTriage : undefined}
                  tabs={
                    <TabBar
                      tabs={tabs}
                      activeFilePath={activeFilePath}
                      commentCounts={tabCommentCounts}
                      resolvedCommentCounts={resolvedCommentCounts}
                      reviewFilePaths={reviewFilePaths}
                      onSwitchTab={switchTab}
                      onCloseTab={closeTab}
                      onOpenFile={openFilePicker}
                      onTabContextMenu={handleTabContextMenu}
                    />
                  }
                  viewMode={viewMode}
                  onViewModeChange={(mode) => {
                    setViewMode(mode);
                    if (mode === 'raw') {
                      if (diffChunkCount > 0) {
                        setDiffEnabled(true);
                        setDiffPending(false);
                      }
                    }
                  }}
                  hasDiffSnapshot={currentSnapshot != null}
                  diffEnabled={diffEnabled}
                  diffPending={diffPending}
                  diffChunkCount={diffChunkCount}
                  onDiffToggle={handleDiffToggle}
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
                      onBulkDelete={handleBulkDelete}
                      filePath={activeFilePath}
                    />
                  }
                  handOff={
                    // Steps aside while a user review owns sending (reviewOwnsSending).
                    activeFilePath && !reviewOwnsSending ? (
                      <HandOffButton
                        activeFilePath={activeFilePath}
                        commentCounts={handoffCountsOutsideReviews}
                        onCopyAgentPrompt={handleHandoff}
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
                    <DiffBar
                      diffEnabled={diffEnabled}
                      referenceLabel={
                        diffEnabled && currentReference && diffChunkCount > 0
                          ? formatReferenceLabel(currentReference)
                          : undefined
                      }
                      diffChunkCount={diffChunkCount}
                      onDiffPrev={() => {
                        if (viewMode === 'raw') rawViewRef.current?.diffPrev();
                        else renderedDiffRef.current?.prev();
                      }}
                      onDiffNext={() => {
                        if (viewMode === 'raw') rawViewRef.current?.diffNext();
                        else renderedDiffRef.current?.next();
                      }}
                      onMarkReviewed={handleMarkReviewed}
                      onDiffToggle={handleDiffToggle}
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
                              initialSummary={focusInitialSummary}
                              summaryRequest={focusSummaryRequest}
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
                          {!activeFilePath && startupTargetKnown && (
                            <NoFileOpen
                              recentFiles={recentFiles}
                              homeDir={homeDir}
                              explorerShown={explorerVisible}
                              onOpenPicker={openFilePicker}
                              onOpenRecent={handleOpenFile}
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
                          {viewMode === 'raw' ? (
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
                            />
                          ) : (
                            <div className="relative flex-1 min-h-0">
                              {railCapable && (
                                <SectionBreadcrumb
                                  chain={breadcrumbChain}
                                  containerRef={containerRef}
                                  onJump={handleHeadingNavigate}
                                  className="absolute top-2 -translate-x-1/2 z-20"
                                  // Centered over the prose column, not the body: the
                                  // page is centered and the column sits PAD_L into it,
                                  // so a body-centered pill would ride over the rail.
                                  style={{
                                    left: `calc(50% - ${geometry.pageWidth / 2}px + ${PAD_L + geometry.colWidth / 2}px)`,
                                    maxWidth: geometry.colWidth,
                                  }}
                                />
                              )}
                              <div
                                ref={containerRef}
                                className="h-full overflow-y-auto pt-3 relative"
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
                                  <div
                                    ref={proseRef}
                                    data-prose-column
                                    className={pageWidthTransition}
                                    style={{ marginLeft: PAD_L, width: geometry.colWidth }}
                                  >
                                    {diffEnabled && currentSnapshot != null && diffLines ? (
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
                                        hiddenCommentPrefixes={enabledHiddenCommentPrefixes}
                                      />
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
                                          onHighlightClick={handleHighlightClickWithPopover}
                                          // Fragment arg is intentionally ignored in v1; openTab
                                          // takes only the path. See spec §3 non-goals.
                                          onLocalLinkClick={openTab}
                                          onContextMenu={handleViewerContextMenuUnlessOverlay}
                                          searchQuery={showSearch ? searchQuery : undefined}
                                          searchActiveIndex={activeSearchIndex}
                                          onSearchCount={handleSearchCount}
                                          sentCommentIds={sentCommentIds}
                                          theme={persistedTheme}
                                          mermaidSvgMap={mermaidSvgMap}
                                          onOpenMermaidFullscreen={handleOpenMermaidFullscreen}
                                          onHighlightsPainted={handleHighlightsPainted}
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
                                      sentCommentIds={sentCommentIds}
                                      answeredCommentIds={answeredCommentIds}
                                      onActivate={handleSidebarActivate}
                                      onReply={handleReply}
                                      onResolve={settings.enableResolve ? handleResolve : undefined}
                                      onUnresolve={handleUnresolve}
                                      onDelete={handleDelete}
                                      onEdit={handleEdit}
                                      onEditReply={handleEditReply}
                                      onDeleteReply={handleDeleteReply}
                                      onBulkDelete={handleBulkDelete}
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
                                          sent={sentCommentIds.includes(c.id)}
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
                          layout="header"
                          compact={compact}
                          sessions={shownReviewSessions}
                          commentCounts={commentCounts}
                          agentCommentCounts={agentCommentCounts}
                          prepareSend={prepareBannerSend}
                          onResolved={handleReviewResolved}
                          onBatchSent={handleBatchSent}
                          optimisticSent={optimisticSent}
                          showToast={showToast}
                          commentIdsByFile={commentIdsByFile}
                          userRepliedLast={userRepliedLast}
                          pendingAskCountsBySession={pendingAskCountsBySession}
                          onJumpToAsk={handleJumpToAsk}
                          decisionCountsBySession={decisionCountsBySession}
                          openDeckSessionId={shownLiveDeck?.sessionId ?? null}
                          onOpenFocus={requestEnterFocusDeck}
                          onReviewAndSend={requestReviewAndSend}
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
            {commentSelection && viewMode === 'rendered' && !selectionStale && (
              <CommentForm
                key={draftFormKey}
                selection={commentSelection}
                isPending={isPending}
                autoExpand={autoExpandForm}
                initialDraft={restoredDraft ?? undefined}
                onDraftChange={reportDraft}
                failedReason={unplaceableReason ?? undefined}
                placeable={selectionPlaceable}
                hidden={viewerCtxMenu.isOpen}
                overlayOpen={activeModal !== null || drawerOpen}
                onSubmit={(anchor, text, ctxBefore, ctxAfter, hintOffset) =>
                  // A draft handed back on markdown that has changed since its
                  // selection was made: the anchor search would settle for
                  // other words, so it is refused the way an unplaceable one
                  // is. Checked again against the source being written, which
                  // a file-watcher update can reach before the screen does.
                  selectionUnplaceable ||
                  selectionStale ||
                  (selectionDoc !== null &&
                    draftDocKey(parseComments(rawMarkdownRef.current ?? '').cleanMarkdown, html) !==
                      selectionDoc)
                    ? false
                    : handleAddComment(anchor, text, ctxBefore, ctxAfter, hintOffset)
                }
                onCancel={() => {
                  clearSelection();
                  setAutoExpandForm(false);
                }}
                onLock={lockSelection}
                onUnlock={handleFormUnlock}
              />
            )}
          </>

          {/* Toast notification (Feature 8) */}
          <Toast
            toastId={toast.id}
            message={toast.message}
            visible={toast.visible}
            onDismiss={dismissToast}
            action={toast.action}
            kind={toast.kind}
          />

          {/* Update-available notice: persistent sibling of the toast */}
          <UpdateNotice
            latest={updateLatest}
            reloadReady={reloadReady}
            onDismiss={dismissUpdateNotice}
            showToast={showToast}
          />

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
            onActivate={handleSidebarActivate}
            onResolve={handleResolve}
            onUnresolve={handleUnresolve}
            onDelete={handleDelete}
            onEdit={handleEdit}
            onReply={handleReply}
            onEditReply={handleEditReply}
            onDeleteReply={handleDeleteReply}
            onBulkDelete={handleBulkDelete}
            onBulkResolve={handleBulkResolve}
            onBulkDeleteResolved={handleBulkDeleteResolved}
            onContextMenu={handleSidebarContextMenu}
            requestedEditor={requestedEditor}
            requestedFocus={drawerOpen ? requestedCommentFocus : null}
            onFocusHandled={() => setRequestedCommentFocus(null)}
            sentCommentIds={sentCommentIds}
            answeredCommentIds={answeredCommentIds}
            onOpenFocus={openFocusForMarker}
          />

          {/* Command palette */}
          <CommandPalette
            commands={paletteCommands}
            open={activeModal === 'commandPalette'}
            onClose={() => setActiveModal(null)}
          />

          {/* File opener */}
          <FileOpener
            open={activeModal === 'fileOpener'}
            onClose={() => setActiveModal(null)}
            onOpenFile={(path) => {
              handleOpenFile(path);
              setActiveModal(null);
            }}
            recentFiles={recentFiles}
            activeFilePath={activeFilePath}
            onClearRecent={clearRecentFiles}
          />

          {/* Mermaid fullscreen modal */}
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
          />
          <KeyboardShortcutsPanel
            open={activeModal === 'shortcuts'}
            onClose={() => setActiveModal(null)}
            resolveEnabled={settings.enableResolve}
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
            message="This will permanently delete all comments. This cannot be undone."
            confirmLabel="Delete All"
            onConfirm={() => {
              setConfirmDeleteAll(false);
              handleBulkDelete();
            }}
            onCancel={() => setConfirmDeleteAll(false)}
          />
        </div>
      </div>
      <StatusBar
        filePath={
          activeFilePath ? tildeShortenPath(activeFilePath, homeDir) || activeFilePath : null
        }
        error={error}
        errorKind={errorKind}
        accessRequestShown={showAccessRequest}
        onTrustFolder={() => handleTrustFolder(accessDeniedDir)}
        isLoading={isLoading}
        focusMode={focusMode}
        onExitFocus={focusDeckOpen ? exitFocusDeck : exitFocusMode}
        focusLabel={
          shownDeck
            ? `Critique · ${shownDeck.answeredCount} of ${shownDeck.ids.length} answered`
            : undefined
        }
        focusTitle={focusDeckOpen ? 'Leave critique' : undefined}
        onOpenPalette={openCommandPalette}
        onOpenShortcuts={() => setActiveModal('shortcuts')}
        hidden={!startupLaidOut}
      />
    </div>
  );
}
