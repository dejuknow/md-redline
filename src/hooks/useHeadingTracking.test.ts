// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useHeadingTracking, type HeadingSource } from './useHeadingTracking';

describe('useHeadingTracking', () => {
  it('takes headings and the active id from the source when it provides one', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const source = {
      getHeadings: () => [
        { id: 'a', text: 'A', level: 1 },
        { id: 'b', text: 'B', level: 2 },
      ],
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

  it('reads the source ref at effect time, not a value captured when the ref was made', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    // Mirrors App.tsx's headingSourceRef: a stable object whose `current`
    // getter resolves lazily, unlike a plain `{ current }` snapshot that
    // would still see the previous view's handle in the same commit a new
    // one mounts.
    let source: HeadingSource | null = null;
    const sourceRef = {
      get current() {
        return source;
      },
    };
    const { result, rerender } = renderHook(
      ({ sourceKey }: { sourceKey: string }) =>
        useHeadingTracking({ current: el }, sourceRef, '<h1>A</h1>', sourceKey),
      { initialProps: { sourceKey: 'a' } },
    );
    expect(result.current.tocHeadings).toEqual([]);

    source = {
      getHeadings: () => [
        { id: 'a', text: 'A', level: 1 },
        { id: 'b', text: 'B', level: 2 },
      ],
      // Not under test here; jsdom has no CSS.escape, which the DOM-query
      // fallback (taken when this is absent) needs.
      activeHeadingId: () => null,
    };
    rerender({ sourceKey: 'b' });
    expect(result.current.tocHeadings.map((h) => h.id)).toEqual(['a', 'b']);
  });

  it('keeps the list when a source swap leaves nothing mounted, and clears it on new content', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    // With no source the spy queries the DOM, which needs CSS.escape (not in jsdom).
    (globalThis as { CSS?: { escape: (s: string) => string } }).CSS ??= { escape: (s) => s };
    // Done in the raw view: the source editor goes, and RawView has no
    // heading source, so the outline keeps what the editor read.
    let source: HeadingSource | null = {
      getHeadings: () => [{ id: 'a', text: 'A', level: 1 }],
      activeHeadingId: () => null,
    };
    const sourceRef = {
      get current() {
        return source;
      },
    };
    const { result, rerender } = renderHook(
      ({ sourceKey, html }: { sourceKey: string; html: string }) =>
        useHeadingTracking({ current: el }, sourceRef, html, sourceKey),
      { initialProps: { sourceKey: 'source', html: '<h1>A</h1>' } },
    );
    expect(result.current.tocHeadings.map((h) => h.id)).toEqual(['a']);
    source = null;
    rerender({ sourceKey: 'viewer', html: '<h1>A</h1>' });
    expect(result.current.tocHeadings.map((h) => h.id)).toEqual(['a']);
    // Another document with nothing mounted to read it: no stale outline.
    rerender({ sourceKey: 'viewer', html: '<h1>B</h1>' });
    expect(result.current.tocHeadings).toEqual([]);
  });
});
