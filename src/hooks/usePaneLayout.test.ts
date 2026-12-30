// @vitest-environment jsdom
import { afterEach, describe, it, expect, beforeEach, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import { load, save, usePaneLayout } from './usePaneLayout';

const store: Record<string, string> = {};
const localStorageMock = {
  getItem: vi.fn((key: string) => store[key] ?? null),
  setItem: vi.fn((key: string, value: string) => {
    store[key] = value;
  }),
  removeItem: vi.fn((key: string) => {
    delete store[key];
  }),
  clear: vi.fn(() => {
    for (const key in store) delete store[key];
  }),
  get length() {
    return Object.keys(store).length;
  },
  key: vi.fn((i: number) => Object.keys(store)[i] ?? null),
};
Object.defineProperty(globalThis, 'localStorage', { value: localStorageMock, writable: true });

const DEFAULTS = {
  explorerVisible: true,
  sidebarVisible: true,
  leftPanelView: 'explorer' as const,
  viewMode: 'rendered' as const,
  railDensity: 'anchored' as const,
};

beforeEach(() => {
  localStorageMock.clear();
  vi.clearAllMocks();
});
afterEach(cleanup);

describe('load', () => {
  it('returns defaults when localStorage is empty', () => {
    expect(load()).toEqual(DEFAULTS);
  });

  it('returns defaults on invalid JSON', () => {
    store['md-redline-pane-layout'] = 'not-json!!!';
    expect(load()).toEqual(DEFAULTS);
  });

  it('preserves valid boolean explorerVisible', () => {
    store['md-redline-pane-layout'] = JSON.stringify({ explorerVisible: false });
    expect(load().explorerVisible).toBe(false);
  });

  it('falls back to default for non-boolean explorerVisible', () => {
    store['md-redline-pane-layout'] = JSON.stringify({ explorerVisible: 'yes' });
    expect(load().explorerVisible).toBe(true);
  });

  it('preserves valid boolean sidebarVisible', () => {
    store['md-redline-pane-layout'] = JSON.stringify({ sidebarVisible: false });
    expect(load().sidebarVisible).toBe(false);
  });

  it('only accepts "outline" or "explorer" for leftPanelView', () => {
    store['md-redline-pane-layout'] = JSON.stringify({ leftPanelView: 'outline' });
    expect(load().leftPanelView).toBe('outline');

    store['md-redline-pane-layout'] = JSON.stringify({ leftPanelView: 'invalid' });
    expect(load().leftPanelView).toBe('explorer');
  });

  it('only accepts valid viewMode values', () => {
    for (const mode of ['rendered', 'raw']) {
      store['md-redline-pane-layout'] = JSON.stringify({ viewMode: mode });
      expect(load().viewMode).toBe(mode);
    }

    // Legacy 'diff' migrates to 'raw'
    store['md-redline-pane-layout'] = JSON.stringify({ viewMode: 'diff' });
    expect(load().viewMode).toBe('raw');

    store['md-redline-pane-layout'] = JSON.stringify({ viewMode: 'invalid' });
    expect(load().viewMode).toBe('rendered');
  });

  it('only accepts "anchored" or "list" for railDensity', () => {
    store['md-redline-pane-layout'] = JSON.stringify({ railDensity: 'list' });
    expect(load().railDensity).toBe('list');

    store['md-redline-pane-layout'] = JSON.stringify({ railDensity: 'invalid' });
    expect(load().railDensity).toBe('anchored');
  });
});

describe('save', () => {
  it('persists layout to localStorage', () => {
    const layout = {
      explorerVisible: false,
      sidebarVisible: true,
      leftPanelView: 'outline' as const,
      viewMode: 'raw' as const,
      railDensity: 'list' as const,
    };
    save(layout);
    expect(localStorageMock.setItem).toHaveBeenCalledWith(
      'md-redline-pane-layout',
      JSON.stringify(layout),
    );
  });

  it('round-trips through load', () => {
    const layout = {
      explorerVisible: false,
      sidebarVisible: false,
      leftPanelView: 'outline' as const,
      viewMode: 'raw' as const,
      railDensity: 'list' as const,
    };
    save(layout);
    expect(load()).toEqual(layout);
  });
});

describe('panes hidden for focus mode', () => {
  const panes = (l: { explorerVisible: boolean; sidebarVisible: boolean }) => [
    l.explorerVisible,
    l.sidebarVisible,
  ];

  it('are saved as they were before it, and come back when it is left', () => {
    save({ ...DEFAULTS, sidebarVisible: false });
    const { result } = renderHook(() => usePaneLayout());
    act(() => result.current.hidePanesForFocus());
    expect(panes(result.current)).toEqual([false, false]);
    expect(panes(load())).toEqual([true, false]);
    // Hidden again meanwhile, and another setting saved: still the same panes.
    act(() => result.current.hidePanesForFocus());
    act(() => result.current.setRailDensity('list'));
    expect(load()).toEqual({ ...DEFAULTS, sidebarVisible: false, railDensity: 'list' });

    // Asked for while hidden (the server names a folder to open at start).
    act(() => result.current.setSidebarVisible((shown) => !shown));
    expect(panes(result.current)).toEqual([false, false]);
    act(() => result.current.restorePanesAfterFocus());
    expect(panes(result.current)).toEqual([true, true]);
    act(() => result.current.setExplorerVisible(false));
    expect(panes(load())).toEqual([false, true]);
  });
});
