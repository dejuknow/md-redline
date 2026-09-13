// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useMarginLayout } from './useMarginLayout';
import type { MdComment } from '../types';

const c = (id: string): MdComment => ({ id, anchor: 'a', text: 't', author: 'A', timestamp: '' });

// jsdom has no ResizeObserver; the hook's card-height observer mounts
// unconditionally, so every test needs a stub in place regardless of what
// it's exercising.
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('useMarginLayout', () => {
  it('uses measureAnchors when given instead of the DOM', () => {
    const page = document.createElement('div');
    document.body.appendChild(page);
    const pageRef = { current: page };
    const measure = () => new Map([['x', 120], ['y', 400]]);
    const { result } = renderHook(() =>
      useMarginLayout({ current: null }, pageRef, [c('x'), c('y')], null, true, 0, measure),
    );
    expect(result.current.anchorTops.get('x')).toBe(120);
    expect(result.current.anchorTops.get('y')).toBe(400);
    expect(result.current.orphanIds).toEqual([]);
  });
});
