import { useState, useCallback, useEffect, useRef } from 'react';
import type { ViewMode } from '../lib/view-mode';

export type LeftPanelView = 'explorer' | 'outline';
export type RailDensity = 'anchored' | 'list';

interface PaneLayout {
  explorerVisible: boolean;
  sidebarVisible: boolean;
  leftPanelView: LeftPanelView;
  viewMode: ViewMode;
  railDensity: RailDensity;
}

const STORAGE_KEY = 'md-redline-pane-layout';

const DEFAULTS: PaneLayout = {
  explorerVisible: true,
  sidebarVisible: true,
  leftPanelView: 'explorer',
  viewMode: 'rendered',
  railDensity: 'anchored',
};

export function load(): PaneLayout {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULTS;
    const parsed = JSON.parse(raw);
    return {
      explorerVisible:
        typeof parsed.explorerVisible === 'boolean'
          ? parsed.explorerVisible
          : DEFAULTS.explorerVisible,
      sidebarVisible:
        typeof parsed.sidebarVisible === 'boolean'
          ? parsed.sidebarVisible
          : DEFAULTS.sidebarVisible,
      leftPanelView: parsed.leftPanelView === 'outline' ? 'outline' : 'explorer',
      viewMode: parsed.viewMode === 'raw' || parsed.viewMode === 'diff' ? 'raw' : 'rendered',
      railDensity: parsed.railDensity === 'list' ? 'list' : 'anchored',
    };
  } catch {
    return DEFAULTS;
  }
}

export function save(layout: PaneLayout) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(layout));
  } catch {
    /* ignore */
  }
}

/** The layout, with what was open before focus mode hid the two side panes. */
interface PaneState extends PaneLayout {
  beforeFocus?: Pick<PaneLayout, 'explorerVisible' | 'sidebarVisible'>;
}

export function usePaneLayout() {
  const [layout, setLayout] = useState<PaneState>(load);
  const layoutRef = useRef(layout);
  layoutRef.current = layout;

  // Persist on every change. Panes hidden by focus mode are saved as they were
  // before it: a reload leaves the mode, and would find them closed for good.
  useEffect(() => {
    const { beforeFocus, ...shown } = layout;
    save({ ...shown, ...beforeFocus });
  }, [layout]);

  const hidePanesForFocus = useCallback(() => {
    setLayout((prev) => ({
      ...prev,
      beforeFocus: prev.beforeFocus ?? {
        explorerVisible: prev.explorerVisible,
        sidebarVisible: prev.sidebarVisible,
      },
      explorerVisible: false,
      sidebarVisible: false,
    }));
  }, []);

  const restorePanesAfterFocus = useCallback(() => {
    setLayout(({ beforeFocus, ...shown }) => ({ ...shown, ...beforeFocus }));
  }, []);

  // While focus mode hides the panes, a change is to what it goes back to.
  const setPane = useCallback(
    (pane: 'explorerVisible' | 'sidebarVisible', v: boolean | ((prev: boolean) => boolean)) => {
      setLayout((prev) => {
        const { beforeFocus } = prev;
        const next = typeof v === 'function' ? v((beforeFocus ?? prev)[pane]) : v;
        return beforeFocus
          ? { ...prev, beforeFocus: { ...beforeFocus, [pane]: next } }
          : { ...prev, [pane]: next };
      });
    },
    [],
  );
  const setExplorerVisible = useCallback(
    (v: boolean | ((prev: boolean) => boolean)) => setPane('explorerVisible', v),
    [setPane],
  );
  const setSidebarVisible = useCallback(
    (v: boolean | ((prev: boolean) => boolean)) => setPane('sidebarVisible', v),
    [setPane],
  );

  const setLeftPanelView = useCallback((v: LeftPanelView) => {
    setLayout((prev) => ({ ...prev, leftPanelView: v }));
  }, []);

  const setViewMode = useCallback((v: ViewMode | ((prev: ViewMode) => ViewMode)) => {
    setLayout((prev) => {
      const next = typeof v === 'function' ? v(prev.viewMode) : v;
      return { ...prev, viewMode: next };
    });
  }, []);

  const setRailDensity = useCallback((v: RailDensity) => {
    setLayout((prev) => ({ ...prev, railDensity: v }));
  }, []);

  // Diff overlay is transient — not persisted to localStorage
  const [diffEnabled, setDiffEnabled] = useState(false);

  return {
    explorerVisible: layout.explorerVisible,
    sidebarVisible: layout.sidebarVisible,
    leftPanelView: layout.leftPanelView,
    viewMode: layout.viewMode,
    railDensity: layout.railDensity,
    diffEnabled,
    setExplorerVisible,
    setSidebarVisible,
    setLeftPanelView,
    setViewMode,
    setRailDensity,
    setDiffEnabled,
    hidePanesForFocus,
    restorePanesAfterFocus,
  };
}
