import { useState, useCallback, type RefObject, type Dispatch, type SetStateAction } from 'react';
import type { ContextMenuEntry } from '../components/ContextMenu';
import type { ViewerContextMenuInfo, MarkdownViewerHandle } from '../components/MarkdownViewer';
import type { LiveEditorHandle } from '../editor/LiveEditor';
import type { ExplorerContextMenuInfo } from '../components/FileExplorer';
import type { TabContextMenuInfo } from '../components/TabBar';
import type { SidebarContextMenuInfo } from '../components/CommentListSurface';
import type { MdComment, SelectionInfo } from '../types';
import { displayAnchor, getEffectiveStatus } from '../types';
import { getParentDir, getPathBasename } from '../lib/path-utils';
import { copyText } from '../lib/clipboard';

type ContextMenuInstance = {
  open: (x: number, y: number, opts?: { focusFirst?: boolean }) => void;
  close: () => void;
};

/** New file, rename, duplicate and Move to Trash, while "Editing (beta)" is on. */
export interface MenuFileActions {
  /** `inPlace`: asked from a folder row, so the folder opens in place. */
  newFile: (dir: string, opts?: { inPlace?: boolean }) => void;
  rename: (path: string) => void;
  duplicate: (path: string) => void;
  trash: (path: string) => void;
  /** False where the host has no Trash this app can use: no Move to Trash anywhere. */
  canTrash: boolean;
  /** What the host calls it: "Trash", or "Recycle Bin" on Windows. */
  trashName: string;
}

/** Add to Favorites / Remove from Favorites, once the favorites list has been read. */
export interface MenuFavoriteActions {
  isFavorite: (path: string) => boolean;
  toggle: (path: string) => void;
}

export interface UseContextMenuItemsParams {
  comments: MdComment[];
  enableResolve: boolean;
  handleResolve: (id: string) => void;
  handleUnresolve: (id: string) => void;
  handleDelete: (id: string) => void;
  setActiveCommentId: Dispatch<SetStateAction<string | null>>;
  /**
   * Opens whichever comment surface can currently show one (the rail when it
   * fits, otherwise the comments drawer). Edit/Reply/Jump to Sidebar all set
   * activeCommentId and/or a requestedEditor that only a mounted surface
   * consumes; at a narrow width the rail cannot render regardless of
   * sidebarVisible, so bare `setSidebarVisible(true)` would strand the
   * request until some later surface mount fired it unprompted.
   */
  ensureCommentSurface: (commentId?: string) => void;
  selectionRef: RefObject<SelectionInfo | null>;
  /** Commit and lock a selection the menu captured when it opened. */
  adoptSelection: (info: SelectionInfo) => void;
  /** Whether the file can place a comment on this selection. */
  canPlaceSelection: (sel: SelectionInfo) => boolean;
  /**
   * The selection as the document's markdown, or null when there is nothing
   * painted and no live range to read it from. `sel` is the selection the
   * menu opened on, found again by its text when nothing else is left.
   */
  selectionAsMarkdown: (sel?: SelectionInfo) => string | null;
  /** The live native selection, resolved now: a right-click selects a bare
   *  word (or a word in the editor) before the app's own capture, which
   *  trails the selection by a debounce, has run. */
  resolveLiveSelection: () => SelectionInfo | null;
  setAutoExpandForm: Dispatch<SetStateAction<boolean>>;
  triggerEdit: (id: string) => void;
  triggerReply: (id: string) => void;
  viewerRef: RefObject<MarkdownViewerHandle | null>;
  /** The live editor's handle when edit mode is on; "Scroll to Highlight" on
   * a sidebar card goes through it instead of the rendered viewer then. */
  liveEditorRef: RefObject<LiveEditorHandle | null>;
  editMode: boolean;
  handleExplorerOpenFile: (path: string) => void;
  openTabInBackground: (path: string) => void;
  addRecentFile: (path: string) => void;
  revealInFinder: (path: string) => void;
  revealLabel: string;
  /** Whether the page is served from this machine (a UI hint). */
  pageIsLocal: boolean;
  /** Called when a Copy item could not reach the clipboard. */
  onCopyFailed: () => void;
  /** Open the explorer panel on a directory (re-browses even if unchanged). */
  revealDirInExplorer: (dir: string, filePath?: string) => void;
  tabs: Array<{ filePath: string }>;
  closeTab: (path: string) => void;
  closeOtherTabs: (path: string) => void;
  closeAllTabs: () => void;
  closeTabsToRight: (path: string) => void;
  /** Brings back the most recently closed tab. */
  reopenClosedTab: () => void;
  /** Whether any closed tab is left to reopen. */
  canReopenClosedTab: boolean;
  viewerCtxMenu: ContextMenuInstance;
  explorerCtxMenu: ContextMenuInstance;
  tabCtxMenu: ContextMenuInstance;
  sidebarCtxMenu: ContextMenuInstance;
  /** Null while the setting is off: the menus offer none of the file actions. */
  fileActions?: MenuFileActions | null;
  /** Null until the favorites list has loaded: which way a toggle goes is unknown before. */
  favoriteActions?: MenuFavoriteActions | null;
}

/**
 * Put a viewer selection on the clipboard with the same two flavors the
 * Cmd/Ctrl+C path writes, so right-click Copy does not silently flatten a
 * table or a nested list that the keyboard copy would have preserved.
 * Falls back to plain text when the richer API is unavailable or rejects.
 */
function copySelectionToClipboard(sel: SelectionInfo): void {
  const text = sel.shown ?? sel.text;
  const writePlain = () => void navigator.clipboard.writeText(text).catch(() => {});
  if (!sel.html || typeof ClipboardItem === 'undefined' || !navigator.clipboard.write) {
    writePlain();
    return;
  }
  try {
    const item = new ClipboardItem({
      'text/plain': new Blob([text], { type: 'text/plain' }),
      'text/html': new Blob([sel.html], { type: 'text/html' }),
    });
    navigator.clipboard.write([item]).catch(writePlain);
  } catch {
    writePlain();
  }
}

export function useContextMenuItems(params: UseContextMenuItemsParams) {
  const {
    comments,
    enableResolve,
    handleResolve,
    handleUnresolve,
    handleDelete,
    setActiveCommentId,
    ensureCommentSurface,
    selectionRef,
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
    pageIsLocal,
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
    fileActions = null,
    favoriteActions = null,
  } = params;

  const [ctxMenuItems, setCtxMenuItems] = useState<ContextMenuEntry[]>([]);
  const copy = useCallback(
    (text: string) => {
      void copyText(text).then((ok) => {
        if (!ok) onCopyFailed();
      });
    },
    [onCopyFailed],
  );

  const [explorerCtxMenuItems, setExplorerCtxMenuItems] = useState<ContextMenuEntry[]>([]);
  const [tabCtxMenuItems, setTabCtxMenuItems] = useState<ContextMenuEntry[]>([]);
  const [sidebarCtxMenuItems, setSidebarCtxMenuItems] = useState<ContextMenuEntry[]>([]);

  /**
   * Returns whether a menu was opened. The viewer suppresses the browser's own
   * menu only when this says yes: a right-click that opens nothing and also
   * eats the native menu is a dead gesture, with no Copy, no spellcheck and no
   * Inspect, and nothing on screen to explain it.
   */
  const handleViewerContextMenu = useCallback(
    (info: ViewerContextMenuInfo): boolean => {
      explorerCtxMenu.close();
      tabCtxMenu.close();
      sidebarCtxMenu.close();

      // Every menu over a code block can copy the block, the same text its
      // hover button copies: the one way to it without hovering.
      const codeText = info.codeText;
      const codeItems: ContextMenuEntry[] =
        codeText !== undefined ? [{ label: 'Copy Code Block', onClick: () => copy(codeText) }] : [];

      if (info.type === 'code') {
        if (codeText === undefined) return false;
        setCtxMenuItems(codeItems);
        viewerCtxMenu.open(info.x, info.y);
        return true;
      }

      if (info.type === 'highlight' && info.commentIds?.length) {
        const commentId = info.commentIds[0];
        const comment = comments.find((c) => c.id === commentId);
        if (!comment) return false;

        const isResolved = getEffectiveStatus(comment) === 'resolved';

        // A resolved comment can be reopened, deleted or copied, but not edited
        // or replied to: every card surface hides both affordances while the
        // thread is settled (see CommentCard's isResolved gates). Resolved
        // anchors became right-clickable when they started painting a trace,
        // so offering the items here would be the only place in the app that
        // promises an action nothing can carry out.
        // A comment the agent wrote gets no Edit, matching its card.
        const threadItems: ContextMenuEntry[] = isResolved
          ? []
          : [
              ...(comment.agentInitiated
                ? []
                : [
                    {
                      label: 'Edit',
                      onClick: () => {
                        setActiveCommentId(commentId);
                        ensureCommentSurface(commentId);
                        triggerEdit(commentId);
                      },
                    },
                  ]),
              {
                label: 'Reply',
                onClick: () => {
                  setActiveCommentId(commentId);
                  ensureCommentSurface(commentId);
                  triggerReply(commentId);
                },
              },
            ];

        // Reopen in either mode, Resolve only with the workflow on (#159).
        const resolveItems: ContextMenuEntry[] =
          isResolved || enableResolve
            ? [
                // No leading rule when Edit/Reply are absent: it would open the
                // menu on a divider.
                ...(threadItems.length ? [{ type: 'divider' as const }] : []),
                isResolved
                  ? { label: 'Reopen', onClick: () => handleUnresolve(commentId) }
                  : { label: 'Resolve', onClick: () => handleResolve(commentId) },
              ]
            : [];

        const items: ContextMenuEntry[] = [
          ...threadItems,
          ...resolveItems,
          { type: 'divider' as const },
          {
            label: 'Delete',
            danger: true,
            onClick: () => handleDelete(commentId),
          },
          { type: 'divider' as const },
          {
            label: 'Copy Anchor Text',
            onClick: () => navigator.clipboard.writeText(displayAnchor(comment)),
          },
          {
            label: 'Copy Comment Text',
            onClick: () => navigator.clipboard.writeText(comment.text),
          },
          ...codeItems,
          {
            label: 'Jump to Sidebar',
            onClick: () => {
              setActiveCommentId(commentId);
              ensureCommentSurface(commentId);
            },
          },
        ];

        setCtxMenuItems(items);
        viewerCtxMenu.open(info.x, info.y);
        return true;
      } else if (info.type === 'selection') {
        let sel = selectionRef.current;
        // When the viewer resolved this from a live range rather than the
        // painted mark, the live range is what the reader pointed at, and it
        // wins over an older committed selection that still holds other text
        // or another occurrence of the same text (#87; a locked selection never
        // sees a fresh drag or a right-click on a bare word).
        if (info.liveText) {
          const live = resolveLiveSelection();
          if (
            live &&
            (!sel || live.text.trim() !== sel.text.trim() || live.offset !== sel.offset)
          ) {
            sel = live;
          } else if (
            !live &&
            sel &&
            (info.liveText.trim() !== (sel.shown ?? sel.text).trim() ||
              (info.liveOffset !== undefined && info.liveOffset !== sel.offset))
          ) {
            return false;
          }
        }
        // Nothing captured yet (a word the right-click just selected): read
        // the live selection now rather than wait for the capture.
        if (!sel) sel = resolveLiveSelection();
        if (!sel) return false;
        const captured = sel;

        // Resolved to text now rather than on click. A touch or pen selection
        // is never painted, so its live range is all there is to read (#101),
        // and by the click that range may be gone: the tap can move the native
        // selection, and a repaint while the menu is open (a Mermaid diagram
        // finishing, a file reload) replaces the nodes it points into. With
        // nothing to read, the item would copy nothing, so it is left out.
        const markdown = selectionAsMarkdown(captured);

        const items: ContextMenuEntry[] = [
          {
            label: 'Comment',
            // Off for text the file cannot place: the pill already says why,
            // and opening the form would only lead to a failed submit.
            disabled: !canPlaceSelection(captured),
            onClick: () => {
              // The captured selection, not live state: the other items in this
              // menu already act on `captured`, and locking whatever happens to
              // be selected at click time is how a cleared selection wedged the
              // lock and made the document unselectable.
              adoptSelection(captured);
              setAutoExpandForm(true);
            },
          },
          { type: 'divider' as const },
          {
            label: 'Copy',
            onClick: () => {
              copySelectionToClipboard(captured);
            },
          },
          ...(markdown !== null
            ? [
                {
                  label: 'Copy as Markdown',
                  onClick: () => {
                    void navigator.clipboard.writeText(markdown).catch(() => {});
                  },
                },
              ]
            : []),
          ...codeItems,
        ];

        setCtxMenuItems(items);
        viewerCtxMenu.open(info.x, info.y);
        return true;
      }
      return false;
    },
    [
      comments,
      copy,
      enableResolve,
      handleResolve,
      handleUnresolve,
      handleDelete,
      adoptSelection,
      canPlaceSelection,
      selectionAsMarkdown,
      resolveLiveSelection,
      ensureCommentSurface,
      triggerEdit,
      triggerReply,
      selectionRef,
      setActiveCommentId,
      setAutoExpandForm,
      viewerCtxMenu,
      explorerCtxMenu,
      tabCtxMenu,
      sidebarCtxMenu,
    ],
  );

  /** Never an Open item: other files only reveal or copy. */
  const otherFileMenuItems = useCallback(
    (info: ExplorerContextMenuInfo): ContextMenuEntry[] => {
      const copyPath = { label: 'Copy Path', onClick: () => copy(info.path) };
      const copyName = { label: 'Copy File Name', onClick: () => copy(info.name) };
      const reveal = (label: string) => ({ label, onClick: () => revealInFinder(info.path) });
      return pageIsLocal
        ? [reveal(revealLabel), copyPath, copyName]
        : [copyPath, copyName, { type: 'divider' as const }, reveal(`${revealLabel} on Host`)];
    },
    [pageIsLocal, revealLabel, revealInFinder, copy],
  );

  /** Add to Favorites / Remove from Favorites with the divider after it, or nothing before favorites load. */
  const favoriteItems = useCallback(
    (path: string): ContextMenuEntry[] => {
      if (!favoriteActions) return [];
      const wasFavorite = favoriteActions.isFavorite(path);
      return [
        {
          label: wasFavorite ? 'Remove from Favorites' : 'Add to Favorites',
          // Do what the label said: if the list changed while the menu was
          // open (another window, a focus refresh), the file is already there.
          onClick: () => {
            if (favoriteActions.isFavorite(path) === wasFavorite) favoriteActions.toggle(path);
          },
        },
        { type: 'divider' as const },
      ];
    },
    [favoriteActions],
  );

  const handleExplorerContextMenu = useCallback(
    (info: ExplorerContextMenuInfo) => {
      viewerCtxMenu.close();
      tabCtxMenu.close();
      sidebarCtxMenu.close();

      const reveal = { label: revealLabel, onClick: () => revealInFinder(info.path) };
      const copyPath = { label: 'Copy Path', onClick: () => copy(info.path) };
      const newFile: ContextMenuEntry[] = fileActions
        ? [
            {
              label: 'New File…',
              onClick: () =>
                info.type === 'directory'
                  ? fileActions.newFile(info.path, { inPlace: true })
                  : fileActions.newFile(info.path),
            },
          ]
        : [];
      let items: ContextMenuEntry[];
      if (info.type === 'other') {
        items = otherFileMenuItems(info);
      } else if (info.type === 'file') {
        items = [
          { label: 'Open', onClick: () => handleExplorerOpenFile(info.path) },
          {
            label: 'Open in Background Tab',
            onClick: () => {
              openTabInBackground(info.path);
              addRecentFile(info.path);
            },
          },
          { type: 'divider' as const },
          ...favoriteItems(info.path),
          ...(fileActions
            ? [
                { label: 'Rename…', onClick: () => fileActions.rename(info.path) },
                { label: 'Duplicate', onClick: () => fileActions.duplicate(info.path) },
                { type: 'divider' as const },
              ]
            : []),
          reveal,
          copyPath,
          { label: 'Copy File Name', onClick: () => copy(info.name) },
          ...(fileActions?.canTrash
            ? [
                { type: 'divider' as const },
                {
                  label: `Move to ${fileActions.trashName}`,
                  danger: true,
                  onClick: () => fileActions.trash(info.path),
                },
              ]
            : []),
        ];
      } else if (info.type === 'directory') {
        items = [
          {
            label: 'Open in Explorer',
            onClick: () => revealDirInExplorer(info.path),
          },
          ...newFile,
          { type: 'divider' as const },
          reveal,
          copyPath,
        ];
      } else {
        items = [
          ...newFile,
          ...(newFile.length ? [{ type: 'divider' as const }] : []),
          reveal,
          copyPath,
        ];
      }
      setExplorerCtxMenuItems(items);
      // Asked for from the keyboard (the Menu key, Shift+F10): the first item
      // takes focus, so the menu can be worked without a pointer.
      if (info.viaKeyboard) explorerCtxMenu.open(info.x, info.y, { focusFirst: true });
      else explorerCtxMenu.open(info.x, info.y);
    },
    [
      handleExplorerOpenFile,
      openTabInBackground,
      addRecentFile,
      revealInFinder,
      revealLabel,
      copy,
      revealDirInExplorer,
      otherFileMenuItems,
      fileActions,
      favoriteItems,
      viewerCtxMenu,
      explorerCtxMenu,
      tabCtxMenu,
      sidebarCtxMenu,
    ],
  );

  /**
   * Activating a non-markdown row. A local page reveals it at once; a remote
   * page would reveal on the host's desktop, so it gets the menu to choose.
   */
  const handleOtherFileActivate = useCallback(
    (info: ExplorerContextMenuInfo, viaKeyboard: boolean) => {
      if (pageIsLocal) {
        revealInFinder(info.path);
        return;
      }
      viewerCtxMenu.close();
      tabCtxMenu.close();
      sidebarCtxMenu.close();
      setExplorerCtxMenuItems(otherFileMenuItems(info));
      explorerCtxMenu.open(info.x, info.y, { focusFirst: viaKeyboard });
    },
    [
      pageIsLocal,
      revealInFinder,
      otherFileMenuItems,
      viewerCtxMenu,
      tabCtxMenu,
      sidebarCtxMenu,
      explorerCtxMenu,
    ],
  );

  const handleTabContextMenu = useCallback(
    (info: TabContextMenuInfo) => {
      viewerCtxMenu.close();
      explorerCtxMenu.close();
      sidebarCtxMenu.close();

      const tabIndex = tabs.findIndex((t) => t.filePath === info.filePath);
      const hasTabsToRight = tabIndex >= 0 && tabIndex < tabs.length - 1;
      const hasOtherTabs = tabs.length > 1;
      const fileName = getPathBasename(info.filePath) || info.filePath;
      // Separator-agnostic: a Windows path has no forward slashes, and a file
      // at the POSIX root still has a parent to reveal.
      const parentDir = getParentDir(info.filePath) || null;

      const items: ContextMenuEntry[] = [
        { label: 'Close', onClick: () => closeTab(info.filePath) },
        {
          label: 'Close Others',
          onClick: () => closeOtherTabs(info.filePath),
          disabled: !hasOtherTabs,
        },
        {
          label: 'Close Tabs to the Right',
          onClick: () => closeTabsToRight(info.filePath),
          disabled: !hasTabsToRight,
        },
        { label: 'Close All', onClick: () => closeAllTabs() },
        {
          label: 'Reopen Closed Tab',
          onClick: () => reopenClosedTab(),
          disabled: !canReopenClosedTab,
        },
        { type: 'divider' as const },
        ...favoriteItems(info.filePath),
        {
          label: 'Reveal in Explorer Sidebar',
          disabled: parentDir === null,
          onClick: () => {
            if (parentDir === null) return;
            revealDirInExplorer(parentDir, info.filePath);
          },
        },
        { label: revealLabel, onClick: () => revealInFinder(info.filePath) },
        { label: 'Copy Path', onClick: () => copy(info.filePath) },
        { label: 'Copy File Name', onClick: () => copy(fileName) },
        ...(fileActions
          ? [
              { type: 'divider' as const },
              { label: 'Rename…', onClick: () => fileActions.rename(info.filePath) },
              { label: 'Duplicate', onClick: () => fileActions.duplicate(info.filePath) },
              ...(fileActions.canTrash
                ? [
                    { type: 'divider' as const },
                    {
                      label: `Move to ${fileActions.trashName}`,
                      danger: true,
                      onClick: () => fileActions.trash(info.filePath),
                    },
                  ]
                : []),
            ]
          : []),
      ];
      setTabCtxMenuItems(items);
      tabCtxMenu.open(info.x, info.y);
    },
    [
      tabs,
      closeTab,
      closeOtherTabs,
      closeAllTabs,
      closeTabsToRight,
      reopenClosedTab,
      canReopenClosedTab,
      revealInFinder,
      revealLabel,
      copy,
      revealDirInExplorer,
      fileActions,
      favoriteItems,
      viewerCtxMenu,
      explorerCtxMenu,
      tabCtxMenu,
      sidebarCtxMenu,
    ],
  );

  const handleSidebarContextMenu = useCallback(
    (info: SidebarContextMenuInfo) => {
      viewerCtxMenu.close();
      explorerCtxMenu.close();
      tabCtxMenu.close();

      const comment = comments.find((c) => c.id === info.commentId);
      if (!comment) return;

      const isResolved = getEffectiveStatus(comment) === 'resolved';
      const resolveItems: ContextMenuEntry[] =
        isResolved || enableResolve
          ? [
              isResolved
                ? { label: 'Reopen', onClick: () => handleUnresolve(info.commentId) }
                : { label: 'Resolve', onClick: () => handleResolve(info.commentId) },
            ]
          : [];

      const items: ContextMenuEntry[] = [
        ...resolveItems,
        { label: 'Delete', danger: true, onClick: () => handleDelete(info.commentId) },
        { type: 'divider' as const },
        {
          label: 'Copy Anchor Text',
          onClick: () => navigator.clipboard.writeText(displayAnchor(comment)),
        },
        { label: 'Copy Comment Text', onClick: () => navigator.clipboard.writeText(comment.text) },
        { type: 'divider' as const },
        {
          label: 'Scroll to Highlight',
          onClick: () => {
            setActiveCommentId(info.commentId);
            if (editMode) {
              liveEditorRef.current?.scrollToComment(info.commentId);
            } else {
              viewerRef.current?.scrollToComment(info.commentId);
            }
          },
        },
      ];
      setSidebarCtxMenuItems(items);
      sidebarCtxMenu.open(info.x, info.y);
    },
    [
      comments,
      enableResolve,
      handleResolve,
      handleUnresolve,
      handleDelete,
      setActiveCommentId,
      viewerRef,
      liveEditorRef,
      editMode,
      viewerCtxMenu,
      explorerCtxMenu,
      tabCtxMenu,
      sidebarCtxMenu,
    ],
  );

  return {
    ctxMenuItems,
    explorerCtxMenuItems,
    tabCtxMenuItems,
    sidebarCtxMenuItems,
    handleViewerContextMenu,
    handleExplorerContextMenu,
    handleOtherFileActivate,
    handleTabContextMenu,
    handleSidebarContextMenu,
  };
}
