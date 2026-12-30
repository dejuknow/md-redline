// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useContextMenuItems, type UseContextMenuItemsParams } from './useContextMenuItems';
import type { MdComment, SelectionInfo } from '../types';

function menu() {
  return { isOpen: false, x: 0, y: 0, open: vi.fn(), close: vi.fn() };
}

function setup(
  committed: SelectionInfo,
  selectionAsMarkdown = vi.fn(() => null as string | null),
  comments: MdComment[] = [],
  canPlaceSelection: (sel: SelectionInfo) => boolean = () => true,
  overrides: Partial<UseContextMenuItemsParams> = {},
) {
  const viewerCtxMenu = menu();
  const adoptSelection = vi.fn();
  const params = {
    comments,
    enableResolve: false,
    handleResolve: vi.fn(),
    handleUnresolve: vi.fn(),
    handleDelete: vi.fn(),
    setActiveCommentId: vi.fn(),
    ensureCommentSurface: vi.fn(),
    selectionRef: { current: committed },
    adoptSelection,
    resolveLiveSelection: () => null,
    canPlaceSelection,
    selectionAsMarkdown,
    setAutoExpandForm: vi.fn(),
    triggerEdit: vi.fn(),
    triggerReply: vi.fn(),
    viewerRef: { current: null },
    handleExplorerOpenFile: vi.fn(),
    openTabInBackground: vi.fn(),
    addRecentFile: vi.fn(),
    revealInFinder: vi.fn(),
    revealLabel: 'Reveal',
    pageIsLocal: true,
    onCopyFailed: vi.fn(),
    revealDirInExplorer: vi.fn(),
    tabs: [],
    closeTab: vi.fn(),
    closeOtherTabs: vi.fn(),
    closeAllTabs: vi.fn(),
    closeTabsToRight: vi.fn(),
    reopenClosedTab: vi.fn(),
    canReopenClosedTab: false,
    viewerCtxMenu,
    explorerCtxMenu: menu(),
    tabCtxMenu: menu(),
    sidebarCtxMenu: menu(),
    ...overrides,
  } as unknown as UseContextMenuItemsParams;
  const { result } = renderHook(() => useContextMenuItems(params));
  return { result, viewerCtxMenu, params, adoptSelection };
}

describe('the selection menu over a live range (#87)', () => {
  const committed = {
    text: 'phrase repeated twice',
    offset: 12,
    contextBefore: '',
    contextAfter: '',
  } as unknown as SelectionInfo;

  it('opens when the live range is the committed selection', () => {
    const { result, viewerCtxMenu } = setup(committed);
    const opened = result.current.handleViewerContextMenu({
      type: 'selection',
      liveText: 'phrase repeated twice',
      liveOffset: 12,
      x: 0,
      y: 0,
    });
    expect(opened).toBe(true);
    expect(viewerCtxMenu.open).toHaveBeenCalled();
  });

  it('refuses the same words at another place when the live range cannot be read', () => {
    const { result, viewerCtxMenu } = setup(committed);
    const opened = result.current.handleViewerContextMenu({
      type: 'selection',
      liveText: 'phrase repeated twice',
      liveOffset: 480,
      x: 0,
      y: 0,
    });
    expect(opened).toBe(false);
    expect(viewerCtxMenu.open).not.toHaveBeenCalled();
  });

  it('binds to the copy the reader pointed at, never the first one', () => {
    const second = { ...committed, offset: 480 } as SelectionInfo;
    const { result, viewerCtxMenu, adoptSelection } = setup(committed, undefined, [], undefined, {
      resolveLiveSelection: () => second,
    });
    let opened = false;
    act(() => {
      opened = result.current.handleViewerContextMenu({
        type: 'selection',
        liveText: 'phrase repeated twice',
        liveOffset: 480,
        x: 0,
        y: 0,
      });
    });
    expect(opened).toBe(true);
    expect(viewerCtxMenu.open).toHaveBeenCalled();
    const comment = result.current.ctxMenuItems.find(
      (item) => 'label' in item && item.label === 'Comment',
    );
    act(() => (comment as { onClick: () => void }).onClick());
    expect(adoptSelection).toHaveBeenCalledWith(second);
  });
});

describe('Comment in the selection menu on text the file cannot place', () => {
  const committed = {
    text: 'Tom & Jerry',
    offset: 0,
    contextBefore: '',
    contextAfter: '',
  } as unknown as SelectionInfo;

  function commentItem(canPlace: boolean) {
    const canPlaceSelection = vi.fn(() => canPlace);
    const { result } = setup(committed, undefined, [], canPlaceSelection);
    act(() => {
      result.current.handleViewerContextMenu({ type: 'selection', x: 0, y: 0 });
    });
    expect(canPlaceSelection).toHaveBeenCalledWith(committed);
    return result.current.ctxMenuItems.find(
      (item) => (item as { label?: string }).label === 'Comment',
    ) as { disabled?: boolean } | undefined;
  }

  it('disables Comment when the selection cannot be placed', () => {
    expect(commentItem(false)?.disabled).toBe(true);
  });

  it('keeps Comment enabled when the selection can be placed', () => {
    expect(commentItem(true)?.disabled).toBeFalsy();
  });
});

describe('Copy as Markdown in the selection menu (#101)', () => {
  const committed = {
    text: 'phrase repeated twice',
    offset: 12,
    contextBefore: '',
    contextAfter: '',
  } as unknown as SelectionInfo;

  type Hook = { current: ReturnType<typeof useContextMenuItems> };

  function copyItem(result: Hook) {
    act(() => {
      result.current.handleViewerContextMenu({ type: 'selection', x: 0, y: 0 });
    });
    return result.current.ctxMenuItems.find(
      (item) => (item as { label?: string }).label === 'Copy as Markdown',
    ) as { onClick: () => void } | undefined;
  }

  it('copies the markdown resolved when the menu opened, even once the selection is gone', () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const selectionAsMarkdown = vi.fn(() => '- the **list**' as string | null);
    const { result } = setup(committed, selectionAsMarkdown);
    const item = copyItem(result);

    // A repaint or the tap itself has taken the live range by the click.
    selectionAsMarkdown.mockReturnValue(null);
    item!.onClick();
    expect(writeText).toHaveBeenCalledWith('- the **list**');
  });

  it('leaves the item out when there is nothing to copy', () => {
    const { result } = setup(committed);
    expect(copyItem(result)).toBeUndefined();
  });
});

describe('Copy Code Block in the viewer menu', () => {
  const committed = {
    text: 'npm install',
    offset: 0,
    contextBefore: '',
    contextAfter: '',
  } as unknown as SelectionInfo;
  const labels = (result: { current: ReturnType<typeof useContextMenuItems> }) =>
    result.current.ctxMenuItems.map((item) => (item as { label?: string }).label ?? '-');

  it('opens a menu of just Copy Code Block on a code block with nothing else under the click', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const { result, viewerCtxMenu } = setup(committed);
    let opened = false;
    act(() => {
      opened = result.current.handleViewerContextMenu({
        type: 'code',
        codeText: 'npm install\nnpm run dev',
        x: 0,
        y: 0,
      });
    });
    expect(opened).toBe(true);
    expect(viewerCtxMenu.open).toHaveBeenCalled();
    expect(labels(result)).toEqual(['Copy Code Block']);
    (result.current.ctxMenuItems[0] as { onClick: () => void }).onClick();
    await Promise.resolve();
    expect(writeText).toHaveBeenCalledWith('npm install\nnpm run dev');
  });

  it('ends the selection menu with Copy Code Block inside a code block, and only there', () => {
    const { result } = setup(committed);
    act(() => {
      result.current.handleViewerContextMenu({ type: 'selection', codeText: 'x', x: 0, y: 0 });
    });
    expect(labels(result).at(-1)).toBe('Copy Code Block');
    act(() => {
      result.current.handleViewerContextMenu({ type: 'selection', x: 0, y: 0 });
    });
    expect(labels(result)).not.toContain('Copy Code Block');
  });

  it('offers it on a comment highlight inside a code block', () => {
    const comment = {
      id: 'c1',
      anchor: 'npm install',
      text: 'Keep it handy?',
      author: 'Reader',
      timestamp: '2026-01-01T00:00:00Z',
    } as unknown as MdComment;
    const { result } = setup(committed, undefined, [comment]);
    act(() => {
      result.current.handleViewerContextMenu({
        type: 'highlight',
        commentIds: ['c1'],
        codeText: 'npm install',
        x: 0,
        y: 0,
      });
    });
    expect(labels(result)).toContain('Copy Code Block');
  });

  it('refuses a code menu with no code to copy', () => {
    const { result, viewerCtxMenu } = setup(committed);
    expect(result.current.handleViewerContextMenu({ type: 'code', x: 0, y: 0 })).toBe(false);
    expect(viewerCtxMenu.open).not.toHaveBeenCalled();
  });
});

describe('the highlight menu on a comment the agent wrote (#174)', () => {
  const comment = (agentInitiated: boolean): MdComment => ({
    id: 'c1',
    anchor: 'cached per tenant',
    text: 'Should this be per tenant or global?',
    author: agentInitiated ? 'Claude' : 'Alice',
    timestamp: new Date().toISOString(),
    agentInitiated,
  });

  function labels(comments: MdComment[]) {
    const { result } = setup({} as SelectionInfo, undefined, comments);
    act(() => {
      result.current.handleViewerContextMenu({ type: 'highlight', commentIds: ['c1'], x: 0, y: 0 });
    });
    return result.current.ctxMenuItems.map((item) => (item as { label?: string }).label);
  }

  it('offers no Edit, but keeps Reply and Delete', () => {
    const items = labels([comment(true)]);
    expect(items).not.toContain('Edit');
    expect(items).toContain('Reply');
    expect(items).toContain('Delete');
  });

  it('keeps Edit on the reader’s own comment', () => {
    expect(labels([comment(false)])).toContain('Edit');
  });
});

describe('Reopen with the resolve workflow off (#159)', () => {
  // setup() runs with enableResolve off. A resolved marker is finished in
  // either mode, so its menus offer Reopen; Resolve stays a resolve-mode action.
  const comment = (status: 'open' | 'resolved'): MdComment => ({
    id: 'c1',
    anchor: 'cached per tenant',
    text: 'Should this be per tenant or global?',
    author: 'Alice',
    timestamp: new Date().toISOString(),
    status,
  });

  function highlightLabels(c: MdComment) {
    const { result } = setup({} as SelectionInfo, undefined, [c]);
    act(() => {
      result.current.handleViewerContextMenu({ type: 'highlight', commentIds: ['c1'], x: 0, y: 0 });
    });
    return result.current.ctxMenuItems.map((item) => (item as { label?: string }).label);
  }

  function cardLabels(c: MdComment) {
    const { result } = setup({} as SelectionInfo, undefined, [c]);
    act(() => {
      result.current.handleSidebarContextMenu({ commentId: 'c1', x: 0, y: 0 });
    });
    return result.current.sidebarCtxMenuItems.map((item) => (item as { label?: string }).label);
  }

  it('offers Reopen, not Edit or Reply, on a resolved highlight', () => {
    const items = highlightLabels(comment('resolved'));
    expect(items).toContain('Reopen');
    expect(items).not.toContain('Edit');
    expect(items).not.toContain('Reply');
    expect(items[0]).toBe('Reopen');
  });

  it('offers neither Resolve nor Reopen on an open highlight', () => {
    const items = highlightLabels(comment('open'));
    expect(items).not.toContain('Resolve');
    expect(items).not.toContain('Reopen');
  });

  it('offers Reopen on a resolved card and no Resolve on an open one', () => {
    expect(cardLabels(comment('resolved'))).toContain('Reopen');
    expect(cardLabels(comment('open'))).not.toContain('Resolve');
  });
});

describe('Reopen Closed Tab in the tab menu', () => {
  function tabMenu(canReopenClosedTab: boolean) {
    const reopenClosedTab = vi.fn();
    const { result } = setup({} as SelectionInfo, undefined, [], undefined, {
      tabs: [{ filePath: '/docs/a.md' }],
      reopenClosedTab,
      canReopenClosedTab,
    });
    act(() => {
      result.current.handleTabContextMenu({ filePath: '/docs/a.md', x: 0, y: 0 });
    });
    const item = result.current.tabCtxMenuItems.find(
      (entry) => (entry as { label?: string }).label === 'Reopen Closed Tab',
    ) as { onClick: () => void; disabled?: boolean } | undefined;
    return { item, reopenClosedTab };
  }

  it('reopens the most recent closed tab', () => {
    const { item, reopenClosedTab } = tabMenu(true);
    expect(item?.disabled).toBe(false);
    item!.onClick();
    expect(reopenClosedTab).toHaveBeenCalledTimes(1);
  });

  it('is disabled when no tab has closed', () => {
    const { item } = tabMenu(false);
    expect(item?.disabled).toBe(true);
  });
});

describe('explorer Copy items when the copy fails', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    delete (document as unknown as { execCommand?: unknown }).execCommand;
  });

  it('reports it once through onCopyFailed', async () => {
    vi.stubGlobal('navigator', { clipboard: { writeText: () => Promise.reject(new Error('no')) } });
    Object.defineProperty(document, 'execCommand', { value: () => false, configurable: true });
    const onCopyFailed = vi.fn();
    const { result } = setup({ text: '' } as SelectionInfo, undefined, [], undefined, {
      onCopyFailed,
    });
    act(() => {
      result.current.handleExplorerContextMenu({
        type: 'file',
        path: '/docs/a.md',
        name: 'a.md',
        x: 0,
        y: 0,
      } as never);
    });
    const item = result.current.explorerCtxMenuItems.find(
      (entry) => (entry as { label?: string }).label === 'Copy Path',
    ) as { onClick: () => void };
    item.onClick();
    await vi.waitFor(() => expect(onCopyFailed).toHaveBeenCalledTimes(1));
  });
});

describe('other files in the explorer', () => {
  const info = { type: 'other', path: '/docs/a.png', name: 'a.png', x: 10, y: 20 } as const;
  const labels = (items: unknown[]) =>
    items.map((entry) =>
      (entry as { type?: string }).type === 'divider' ? '-' : (entry as { label: string }).label,
    );
  const setupOther = (overrides: Partial<UseContextMenuItemsParams>) =>
    setup({ text: '' } as SelectionInfo, undefined, [], undefined, overrides);

  it('a local page reveals an other file on activation', () => {
    const revealInFinder = vi.fn();
    const explorerCtxMenu = menu();
    const { result } = setupOther({ pageIsLocal: true, revealInFinder, explorerCtxMenu });
    act(() => result.current.handleOtherFileActivate(info, false));
    expect(revealInFinder).toHaveBeenCalledWith('/docs/a.png');
    expect(explorerCtxMenu.open).not.toHaveBeenCalled();
  });

  it('a remote page opens the menu on activation, focused when from the keyboard', () => {
    const revealInFinder = vi.fn();
    const explorerCtxMenu = menu();
    const { result } = setupOther({ pageIsLocal: false, revealInFinder, explorerCtxMenu });
    act(() => result.current.handleOtherFileActivate(info, true));
    expect(revealInFinder).not.toHaveBeenCalled();
    expect(explorerCtxMenu.open).toHaveBeenCalledWith(10, 20, { focusFirst: true });
  });

  it('other-file menu order on a local page', () => {
    const { result } = setupOther({ pageIsLocal: true, revealLabel: 'Show in Finder' });
    act(() => result.current.handleExplorerContextMenu(info));
    expect(labels(result.current.explorerCtxMenuItems)).toEqual([
      'Show in Finder',
      'Copy Path',
      'Copy File Name',
    ]);
  });

  it('other-file menu order on a remote page', () => {
    const { result } = setupOther({ pageIsLocal: false, revealLabel: 'Show in Finder' });
    act(() => result.current.handleExplorerContextMenu(info));
    expect(labels(result.current.explorerCtxMenuItems)).toEqual([
      'Copy Path',
      'Copy File Name',
      '-',
      'Show in Finder on Host',
    ]);
  });

  it('other-file menus never offer Open', () => {
    for (const pageIsLocal of [true, false]) {
      const { result } = setupOther({ pageIsLocal });
      act(() => result.current.handleExplorerContextMenu(info));
      expect(labels(result.current.explorerCtxMenuItems).some((l) => /^Open/.test(l))).toBe(false);
    }
  });

  describe('item actions', () => {
    type Item = { label: string; onClick: () => void };
    const itemsOf = (result: { current: { explorerCtxMenuItems: unknown[] } }) =>
      result.current.explorerCtxMenuItems.filter(
        (entry) => (entry as { type?: string }).type !== 'divider',
      ) as Item[];
    const click = (items: Item[], label: string) => items.find((i) => i.label === label)!.onClick();
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    afterEach(() => {
      if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard);
      else delete (navigator as unknown as Record<string, unknown>).clipboard;
    });

    it('local Reveal reveals the path', () => {
      const revealInFinder = vi.fn();
      const { result } = setupOther({
        pageIsLocal: true,
        revealInFinder,
        revealLabel: 'Show in Finder',
      });
      act(() => result.current.handleExplorerContextMenu(info));
      click(itemsOf(result), 'Show in Finder');
      expect(revealInFinder).toHaveBeenCalledWith('/docs/a.png');
    });

    it('remote Reveal on Host reveals the path', () => {
      const revealInFinder = vi.fn();
      const { result } = setupOther({
        pageIsLocal: false,
        revealInFinder,
        revealLabel: 'Show in Finder',
      });
      act(() => result.current.handleExplorerContextMenu(info));
      click(itemsOf(result), 'Show in Finder on Host');
      expect(revealInFinder).toHaveBeenCalledWith('/docs/a.png');
    });

    it('Copy Path and Copy File Name write the path and the name', () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
      const { result } = setupOther({ pageIsLocal: true });
      act(() => result.current.handleExplorerContextMenu(info));
      click(itemsOf(result), 'Copy Path');
      click(itemsOf(result), 'Copy File Name');
      expect(writeText).toHaveBeenNthCalledWith(1, '/docs/a.png');
      expect(writeText).toHaveBeenNthCalledWith(2, 'a.png');
    });

    it('remote activation closes the viewer, tab and sidebar menus', () => {
      const tabCtxMenu = menu();
      const sidebarCtxMenu = menu();
      const { result, viewerCtxMenu } = setupOther({
        pageIsLocal: false,
        tabCtxMenu,
        sidebarCtxMenu,
      });
      act(() => result.current.handleOtherFileActivate(info, false));
      expect(viewerCtxMenu.close).toHaveBeenCalled();
      expect(tabCtxMenu.close).toHaveBeenCalled();
      expect(sidebarCtxMenu.close).toHaveBeenCalled();
    });
  });
});

describe('file actions in the explorer and tab menus', () => {
  type Entry = { type?: string; label?: string; danger?: boolean; onClick?: () => void };
  const labels = (items: unknown[]) =>
    (items as Entry[]).map((entry) => (entry.type === 'divider' ? '-' : entry.label));
  const fileInfo = { type: 'file', path: '/docs/a.md', name: 'a.md', x: 10, y: 20 } as const;
  const dirInfo = { type: 'directory', path: '/docs/sub', name: 'sub', x: 10, y: 20 } as const;
  const blankInfo = { type: 'blank', path: '/docs', name: 'docs', x: 10, y: 20 } as const;

  function actions(canTrash = true, trashName = 'Trash') {
    return {
      newFile: vi.fn(),
      rename: vi.fn(),
      duplicate: vi.fn(),
      trash: vi.fn(),
      canTrash,
      trashName,
    };
  }

  function setupWith(fileActions: ReturnType<typeof actions> | null) {
    const explorerCtxMenu = menu();
    const tabCtxMenu = menu();
    const { result } = setup({ text: '' } as SelectionInfo, undefined, [], undefined, {
      revealLabel: 'Show in Finder',
      tabs: [{ filePath: '/docs/a.md' }],
      explorerCtxMenu,
      tabCtxMenu,
      fileActions,
    } as Partial<UseContextMenuItemsParams>);
    return { result, explorerCtxMenu, tabCtxMenu };
  }

  it('calls the Trash what the host does', () => {
    const { result } = setupWith(actions(true, 'Recycle Bin'));
    act(() => result.current.handleExplorerContextMenu(fileInfo));
    expect(labels(result.current.explorerCtxMenuItems)).toContain('Move to Recycle Bin');
    act(() => result.current.handleTabContextMenu({ filePath: '/docs/a.md', x: 0, y: 0 }));
    expect(labels(result.current.tabCtxMenuItems)).toContain('Move to Recycle Bin');
  });

  it('offers none of them while the setting is off', () => {
    const { result } = setupWith(null);
    act(() => result.current.handleExplorerContextMenu(fileInfo));
    const file = labels(result.current.explorerCtxMenuItems);
    expect(file).not.toContain('Rename…');
    expect(file).not.toContain('Duplicate');
    expect(file).not.toContain('Move to Trash');
    act(() => result.current.handleExplorerContextMenu(dirInfo));
    expect(labels(result.current.explorerCtxMenuItems)).not.toContain('New File…');
    act(() => result.current.handleExplorerContextMenu(blankInfo));
    expect(labels(result.current.explorerCtxMenuItems)).not.toContain('New File…');
    act(() => result.current.handleTabContextMenu({ filePath: '/docs/a.md', x: 0, y: 0 }));
    const tab = labels(result.current.tabCtxMenuItems);
    expect(tab).not.toContain('Rename…');
    expect(tab).not.toContain('Duplicate');
    expect(tab).not.toContain('Move to Trash');
  });

  it('orders the file menu with the actions and ends on a danger Move to Trash', () => {
    const { result } = setupWith(actions());
    act(() => result.current.handleExplorerContextMenu(fileInfo));
    expect(labels(result.current.explorerCtxMenuItems)).toEqual([
      'Open',
      'Open in Background Tab',
      '-',
      'Rename…',
      'Duplicate',
      '-',
      'Show in Finder',
      'Copy Path',
      'Copy File Name',
      '-',
      'Move to Trash',
    ]);
    const trash = (result.current.explorerCtxMenuItems as Entry[]).at(-1)!;
    expect(trash.danger).toBe(true);
  });

  it('leaves out Move to Trash and its divider where the host cannot trash', () => {
    const { result } = setupWith(actions(false));
    act(() => result.current.handleExplorerContextMenu(fileInfo));
    const file = labels(result.current.explorerCtxMenuItems);
    expect(file).not.toContain('Move to Trash');
    expect(file.at(-1)).toBe('Copy File Name');
    act(() => result.current.handleTabContextMenu({ filePath: '/docs/a.md', x: 0, y: 0 }));
    const tab = labels(result.current.tabCtxMenuItems);
    expect(tab).not.toContain('Move to Trash');
    expect(tab.at(-1)).toBe('Duplicate');
  });

  it('adds New File… to the folder and blank menus', () => {
    const { result } = setupWith(actions());
    act(() => result.current.handleExplorerContextMenu(dirInfo));
    expect(labels(result.current.explorerCtxMenuItems)).toEqual([
      'Open in Explorer',
      'New File…',
      '-',
      'Show in Finder',
      'Copy Path',
    ]);
    act(() => result.current.handleExplorerContextMenu(blankInfo));
    expect(labels(result.current.explorerCtxMenuItems)).toEqual([
      'New File…',
      '-',
      'Show in Finder',
      'Copy Path',
    ]);
  });

  it('puts Rename…, Duplicate and Move to Trash after Reveal in Explorer Sidebar in the tab menu', () => {
    const { result } = setupWith(actions());
    act(() => result.current.handleTabContextMenu({ filePath: '/docs/a.md', x: 0, y: 0 }));
    const tab = labels(result.current.tabCtxMenuItems);
    const reveal = tab.indexOf('Reveal in Explorer Sidebar');
    const rename = tab.indexOf('Rename…');
    expect(reveal).toBeGreaterThan(-1);
    expect(rename).toBeGreaterThan(reveal);
    // A divider before Move to Trash, as in the explorer's file menu.
    expect(tab.slice(rename)).toEqual(['Rename…', 'Duplicate', '-', 'Move to Trash']);
    const trash = (result.current.tabCtxMenuItems as Entry[]).find(
      (e) => e.label === 'Move to Trash',
    );
    expect(trash?.danger).toBe(true);
  });

  it('runs each action on the item’s path', () => {
    const fa = actions();
    const { result } = setupWith(fa);
    const click = (items: unknown[], label: string) =>
      (items as Entry[]).find((e) => e.label === label)!.onClick!();
    act(() => result.current.handleExplorerContextMenu(fileInfo));
    click(result.current.explorerCtxMenuItems, 'Rename…');
    click(result.current.explorerCtxMenuItems, 'Duplicate');
    click(result.current.explorerCtxMenuItems, 'Move to Trash');
    expect(fa.rename).toHaveBeenCalledWith('/docs/a.md');
    expect(fa.duplicate).toHaveBeenCalledWith('/docs/a.md');
    expect(fa.trash).toHaveBeenCalledWith('/docs/a.md');
    act(() => result.current.handleExplorerContextMenu(dirInfo));
    click(result.current.explorerCtxMenuItems, 'New File…');
    // A folder row's New File… opens the folder in place; blank space is the folder on screen.
    expect(fa.newFile).toHaveBeenCalledWith('/docs/sub', { inPlace: true });
    act(() => result.current.handleExplorerContextMenu(blankInfo));
    click(result.current.explorerCtxMenuItems, 'New File…');
    expect(fa.newFile).toHaveBeenLastCalledWith('/docs');
    act(() => result.current.handleTabContextMenu({ filePath: '/docs/a.md', x: 0, y: 0 }));
    click(result.current.tabCtxMenuItems, 'Duplicate');
    expect(fa.duplicate).toHaveBeenCalledTimes(2);
  });

  it('opens a keyboard-asked explorer menu with its first item focused', () => {
    const { result, explorerCtxMenu } = setupWith(actions());
    act(() => result.current.handleExplorerContextMenu({ ...fileInfo, viaKeyboard: true }));
    expect(explorerCtxMenu.open).toHaveBeenLastCalledWith(10, 20, { focusFirst: true });
    act(() => result.current.handleExplorerContextMenu({ ...dirInfo, viaKeyboard: true }));
    expect(explorerCtxMenu.open).toHaveBeenLastCalledWith(10, 20, { focusFirst: true });
    act(() => result.current.handleExplorerContextMenu(blankInfo));
    expect(explorerCtxMenu.open).toHaveBeenLastCalledWith(10, 20);
  });
});

describe('Add to Favorites in the explorer and tab menus', () => {
  type Entry = { type?: string; label?: string; onClick?: () => void };
  const labels = (items: unknown[]) =>
    (items as Entry[]).map((entry) => (entry.type === 'divider' ? '-' : entry.label));
  const fileInfo = { type: 'file', path: '/docs/a.md', name: 'a.md', x: 10, y: 20 } as const;
  const dirInfo = { type: 'directory', path: '/docs/sub', name: 'sub', x: 10, y: 20 } as const;
  const otherInfo = { type: 'other', path: '/docs/a.png', name: 'a.png', x: 10, y: 20 } as const;
  const tabInfo = { filePath: '/docs/a.md', x: 0, y: 0 };

  function setupWith(favorited: string[] | null, withFileActions = false) {
    const toggle = vi.fn();
    const favoriteActions =
      favorited === null ? null : { isFavorite: (p: string) => favorited.includes(p), toggle };
    const { result } = setup({ text: '' } as SelectionInfo, undefined, [], undefined, {
      revealLabel: 'Show in Finder',
      tabs: [{ filePath: '/docs/a.md' }],
      favoriteActions,
      fileActions: withFileActions
        ? {
            newFile: vi.fn(),
            rename: vi.fn(),
            duplicate: vi.fn(),
            trash: vi.fn(),
            canTrash: true,
            trashName: 'Trash',
          }
        : null,
    } as Partial<UseContextMenuItemsParams>);
    return { result, toggle };
  }

  it('puts Add to Favorites in its own group after the open items in the file menu', () => {
    const { result } = setupWith([]);
    act(() => result.current.handleExplorerContextMenu(fileInfo));
    expect(labels(result.current.explorerCtxMenuItems)).toEqual([
      'Open',
      'Open in Background Tab',
      '-',
      'Add to Favorites',
      '-',
      'Show in Finder',
      'Copy Path',
      'Copy File Name',
    ]);
  });

  it('keeps Add to Favorites ahead of the editing actions', () => {
    const { result } = setupWith([], true);
    act(() => result.current.handleExplorerContextMenu(fileInfo));
    expect(labels(result.current.explorerCtxMenuItems).slice(0, 7)).toEqual([
      'Open',
      'Open in Background Tab',
      '-',
      'Add to Favorites',
      '-',
      'Rename…',
      'Duplicate',
    ]);
  });

  it('puts Add to Favorites in its own group after the close items in the tab menu', () => {
    const { result } = setupWith([]);
    act(() => result.current.handleTabContextMenu(tabInfo));
    const tab = labels(result.current.tabCtxMenuItems);
    const reopen = tab.indexOf('Reopen Closed Tab');
    expect(tab.slice(reopen, reopen + 5)).toEqual([
      'Reopen Closed Tab',
      '-',
      'Add to Favorites',
      '-',
      'Reveal in Explorer Sidebar',
    ]);
  });

  it('reads Remove from Favorites for a favorite in both menus', () => {
    const { result } = setupWith(['/docs/a.md']);
    act(() => result.current.handleExplorerContextMenu(fileInfo));
    expect(labels(result.current.explorerCtxMenuItems)).toContain('Remove from Favorites');
    expect(labels(result.current.explorerCtxMenuItems)).not.toContain('Add to Favorites');
    act(() => result.current.handleTabContextMenu(tabInfo));
    expect(labels(result.current.tabCtxMenuItems)).toContain('Remove from Favorites');
  });

  it('toggles the item’s path', () => {
    const { result, toggle } = setupWith([]);
    const click = (items: unknown[], label: string) =>
      (items as Entry[]).find((e) => e.label === label)!.onClick!();
    act(() => result.current.handleExplorerContextMenu(fileInfo));
    click(result.current.explorerCtxMenuItems, 'Add to Favorites');
    act(() => result.current.handleTabContextMenu({ ...tabInfo, filePath: '/docs/b.md' }));
    click(result.current.tabCtxMenuItems, 'Add to Favorites');
    expect(toggle.mock.calls).toEqual([['/docs/a.md'], ['/docs/b.md']]);
  });

  it('does nothing when the list already changed the way the label asked', () => {
    const favorited: string[] = [];
    const toggle = vi.fn();
    const { result } = setup({ text: '' } as SelectionInfo, undefined, [], undefined, {
      tabs: [{ filePath: '/docs/a.md' }],
      favoriteActions: { isFavorite: (p: string) => favorited.includes(p), toggle },
    } as Partial<UseContextMenuItemsParams>);
    act(() => result.current.handleExplorerContextMenu(fileInfo));
    const item = (result.current.explorerCtxMenuItems as Entry[]).find(
      (e) => e.label === 'Add to Favorites',
    )!;
    // Another window favorites it while the menu is open.
    favorited.push('/docs/a.md');
    item.onClick!();
    expect(toggle).not.toHaveBeenCalled();
  });

  it('offers nothing before favorites load', () => {
    const { result } = setupWith(null);
    act(() => result.current.handleExplorerContextMenu(fileInfo));
    expect(labels(result.current.explorerCtxMenuItems)).not.toContain('Add to Favorites');
    expect(labels(result.current.explorerCtxMenuItems)).toEqual([
      'Open',
      'Open in Background Tab',
      '-',
      'Show in Finder',
      'Copy Path',
      'Copy File Name',
    ]);
    act(() => result.current.handleTabContextMenu(tabInfo));
    expect(labels(result.current.tabCtxMenuItems)).not.toContain('Add to Favorites');
  });

  it('never offers it on folders or other files', () => {
    const { result } = setupWith([]);
    act(() => result.current.handleExplorerContextMenu(dirInfo));
    expect(labels(result.current.explorerCtxMenuItems)).not.toContain('Add to Favorites');
    act(() => result.current.handleExplorerContextMenu(otherInfo));
    expect(labels(result.current.explorerCtxMenuItems)).not.toContain('Add to Favorites');
  });
});
