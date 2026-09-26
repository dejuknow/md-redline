// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useContextMenuItems, type UseContextMenuItemsParams } from './useContextMenuItems';
import type { SelectionInfo } from '../types';

function menu() {
  return { isOpen: false, x: 0, y: 0, open: vi.fn(), close: vi.fn() };
}

function setup(committed: SelectionInfo, live: SelectionInfo | null = null) {
  const viewerCtxMenu = menu();
  const adoptSelection = vi.fn();
  const params = {
    comments: [],
    enableResolve: false,
    handleResolve: vi.fn(),
    handleUnresolve: vi.fn(),
    handleDelete: vi.fn(),
    setActiveCommentId: vi.fn(),
    ensureCommentSurface: vi.fn(),
    selectionRef: { current: committed },
    adoptSelection,
    resolveLiveSelection: () => live,
    copySelectionAsMarkdown: vi.fn(),
    setAutoExpandForm: vi.fn(),
    triggerEdit: vi.fn(),
    triggerReply: vi.fn(),
    viewerRef: { current: null },
    handleExplorerOpenFile: vi.fn(),
    openTabInBackground: vi.fn(),
    addRecentFile: vi.fn(),
    revealInFinder: vi.fn(),
    revealLabel: 'Reveal',
    revealDirInExplorer: vi.fn(),
    tabs: [],
    closeTab: vi.fn(),
    closeOtherTabs: vi.fn(),
    closeAllTabs: vi.fn(),
    closeTabsToRight: vi.fn(),
    viewerCtxMenu,
    explorerCtxMenu: menu(),
    tabCtxMenu: menu(),
    sidebarCtxMenu: menu(),
  } as unknown as UseContextMenuItemsParams;
  const { result } = renderHook(() => useContextMenuItems(params));
  return { result, viewerCtxMenu, adoptSelection };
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
    const { result, viewerCtxMenu, adoptSelection } = setup(committed, second);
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
