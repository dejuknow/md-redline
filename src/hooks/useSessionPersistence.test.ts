// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { afterEach, describe, it, expect, beforeEach, vi } from 'vitest';
import { loadSession, useSessionPersistence } from './useSessionPersistence';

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

beforeEach(() => {
  localStorageMock.clear();
  vi.clearAllMocks();
});

describe('loadSession', () => {
  it('returns null when localStorage is empty', () => {
    expect(loadSession()).toBeNull();
  });

  it('returns null for invalid JSON', () => {
    store['md-redline-session'] = 'not-json!!!';
    expect(loadSession()).toBeNull();
  });

  it('returns null when openTabs is not an array', () => {
    store['md-redline-session'] = JSON.stringify({ openTabs: 'not-array' });
    expect(loadSession()).toBeNull();
  });

  it('returns null when openTabs is missing', () => {
    store['md-redline-session'] = JSON.stringify({ activeFilePath: '/test.md' });
    expect(loadSession()).toBeNull();
  });

  it('returns parsed session when valid', () => {
    const session = { openTabs: ['/a.md', '/b.md'], activeFilePath: '/a.md' };
    store['md-redline-session'] = JSON.stringify(session);
    expect(loadSession()).toEqual(session);
  });

  it('returns session with empty openTabs array', () => {
    const session = { openTabs: [], activeFilePath: null };
    store['md-redline-session'] = JSON.stringify(session);
    expect(loadSession()).toEqual(session);
  });
});

describe('useSessionPersistence', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const session = (...openTabs: string[]) => ({ openTabs, activeFilePath: openTabs[0] ?? null });

  it('saves the newest tabs once they have settled', () => {
    const { result } = renderHook(() => useSessionPersistence());
    result.current.persist(session('/a.md'));
    result.current.persist(session('/a.md', '/b.md'));
    expect(localStorageMock.setItem).not.toHaveBeenCalled();
    vi.advanceTimersByTime(500);
    expect(localStorageMock.setItem).toHaveBeenCalledTimes(1);
    expect(loadSession()).toEqual(session('/a.md', '/b.md'));
  });

  it('saves at once when the page goes away, so a closed tab stays closed', () => {
    const { result } = renderHook(() => useSessionPersistence());
    result.current.persist(session('/a.md'));
    vi.advanceTimersByTime(500);
    result.current.persist(session());
    window.dispatchEvent(new Event('pagehide'));
    expect(loadSession()).toEqual(session());
    // Nothing is left to save a second time.
    vi.advanceTimersByTime(500);
    expect(localStorageMock.setItem).toHaveBeenCalledTimes(2);
  });

  it('saves nothing on the way out when nothing is waiting', () => {
    renderHook(() => useSessionPersistence());
    window.dispatchEvent(new Event('pagehide'));
    expect(localStorageMock.setItem).not.toHaveBeenCalled();
  });
});
