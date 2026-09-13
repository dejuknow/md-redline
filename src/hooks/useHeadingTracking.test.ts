// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useHeadingTracking } from './useHeadingTracking';

describe('useHeadingTracking', () => {
  it('takes headings and the active id from the source when it provides one', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const source = {
      getHeadings: () => [{ id: 'a', text: 'A', level: 1 }, { id: 'b', text: 'B', level: 2 }],
      activeHeadingId: () => 'b',
    };
    const { result } = renderHook(() =>
      useHeadingTracking({ current: el }, { current: source }, '<h1>A</h1>', 'editor'),
    );
    expect(result.current.tocHeadings.map((h) => h.id)).toEqual(['a', 'b']);
    return new Promise<void>((done) =>
      requestAnimationFrame(() => {
        expect(result.current.activeHeadingId).toBe('b');
        done();
      }),
    );
  });
});
