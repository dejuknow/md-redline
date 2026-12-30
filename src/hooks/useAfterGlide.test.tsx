// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useAfterGlide } from './useAfterGlide';

const SAFARI =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15';
const CHROME =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

describe('useAfterGlide', () => {
  let scroller: HTMLElement;
  let frames: FrameRequestCallback[];
  let now: number;
  const frame = () => frames.splice(0).forEach((f) => f(now));
  const inBrowser = (ua: string) => vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(ua);
  const hook = () => renderHook(() => useAfterGlide({ current: scroller })).result.current;

  beforeEach(() => {
    frames = [];
    now = 1000;
    scroller = document.createElement('div');
    scroller.scrollTo = vi.fn() as unknown as typeof scroller.scrollTo;
    document.body.append(scroller);
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.stubGlobal('requestAnimationFrame', (f: FrameRequestCallback) => frames.push(f));
  });
  afterEach(() => {
    scroller.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('ends a glide under way and makes the change two frames later', () => {
    inBrowser(SAFARI);
    const afterGlide = hook();
    const change = vi.fn();
    scroller.scrollTop = 40;
    scroller.dispatchEvent(new Event('scroll'));
    afterGlide(change);
    expect(scroller.scrollTo).toHaveBeenCalledWith({ top: 40, behavior: 'instant' });
    frame();
    expect(change).not.toHaveBeenCalled();
    frame();
    expect(change).toHaveBeenCalledTimes(1);
  });

  it('makes the change at once when the document is still', () => {
    inBrowser(SAFARI);
    const afterGlide = hook();
    const change = vi.fn();
    afterGlide(change);
    expect(change).toHaveBeenCalledTimes(1);
    scroller.dispatchEvent(new Event('scroll'));
    now += 400;
    afterGlide(change);
    expect(change).toHaveBeenCalledTimes(2);
    expect(scroller.scrollTo).not.toHaveBeenCalled();
  });

  it('pays no mind to something else scrolling', () => {
    inBrowser(SAFARI);
    const afterGlide = hook();
    const change = vi.fn();
    const other = document.createElement('div');
    document.body.append(other);
    other.dispatchEvent(new Event('scroll'));
    afterGlide(change);
    expect(change).toHaveBeenCalledTimes(1);
    other.remove();
  });

  it('never waits in other engines', () => {
    inBrowser(CHROME);
    const afterGlide = hook();
    const change = vi.fn();
    scroller.dispatchEvent(new Event('scroll'));
    afterGlide(change);
    expect(change).toHaveBeenCalledTimes(1);
  });
});
