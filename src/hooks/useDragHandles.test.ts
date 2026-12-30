// @vitest-environment jsdom

import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { MarkdownViewerHandle } from '../components/MarkdownViewer';
import { isSvgTextMark, useDragHandles } from './useDragHandles';

const SVG_NS = 'http://www.w3.org/2000/svg';

describe('isSvgTextMark', () => {
  it('returns true for an SVG <text> element', () => {
    const el = document.createElementNS(SVG_NS, 'text');
    expect(isSvgTextMark(el)).toBe(true);
  });

  it('returns false for an HTML element', () => {
    const el = document.createElement('mark');
    expect(isSvgTextMark(el)).toBe(false);
  });

  it('returns false for SVG elements that are not <text>', () => {
    expect(isSvgTextMark(document.createElementNS(SVG_NS, 'rect'))).toBe(false);
    expect(isSvgTextMark(document.createElementNS(SVG_NS, 'g'))).toBe(false);
    expect(isSvgTextMark(document.createElementNS(SVG_NS, 'tspan'))).toBe(false);
  });

  it('returns false for an HTML <text> (should not exist, but guards namespace check)', () => {
    // createElement creates an HTML unknown element, not an SVG one
    const el = document.createElement('text');
    expect(isSvgTextMark(el)).toBe(false);
  });
});

describe('a drag whose handle is taken away', () => {
  function drag() {
    const container = document.createElement('div');
    container.innerHTML =
      '<p>Some <mark class="comment-highlight comment-highlight-active" data-comment-ids="c1">old words</mark>.</p>';
    document.body.replaceChildren(container);
    const viewer = {
      getContainer: () => container,
      getActiveMarks: () => [...container.querySelectorAll('mark')],
      forgetPage: vi.fn(),
    } as unknown as MarkdownViewerHandle;
    const { result } = renderHook(() =>
      useDragHandles({
        viewerRef: { current: viewer },
        scrollContainerRef: { current: null },
        pageRef: { current: null },
        activeCommentId: 'c1',
        comments: [],
        onAnchorChange: vi.fn(),
      }),
    );
    act(() => void result.current.onHandlePointerDown('end', 1));
    return { container, viewer };
  }
  const takeAway = () => act(() => void document.dispatchEvent(new Event('lostpointercapture')));

  it('puts the page back as it was, and has the viewer build it anew', () => {
    const { container, viewer } = drag();
    const before = container.innerHTML;
    container.querySelector('mark')!.append(' and more');
    takeAway();
    expect(container.innerHTML).toBe(before);
    expect(viewer.forgetPage).toHaveBeenCalled();
  });

  it('leaves a page the viewer has built since', () => {
    const { container } = drag();
    container.innerHTML = '<p>The new words.</p>';
    takeAway();
    expect(container.textContent).toBe('The new words.');
  });
});
