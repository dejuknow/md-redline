// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useEditMode } from './useEditMode';

describe('useEditMode', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function setup(path: string | null = '/doc.md') {
    const updateTab = vi.fn();
    const saveFileAt = vi.fn();
    const rawMarkdownRef = { current: 'orig' };
    const hook = renderHook(() =>
      useEditMode({ activeFilePath: path, updateTab, saveFileAt, rawMarkdownRef }),
    );
    return { hook, updateTab, saveFileAt, rawMarkdownRef };
  }

  it('updates the ref at once and trails state and save by 300ms', () => {
    const { hook, updateTab, saveFileAt, rawMarkdownRef } = setup();
    act(() => hook.result.current.handleEditorChange('a'));
    expect(rawMarkdownRef.current).toBe('a');
    expect(updateTab).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(299));
    expect(saveFileAt).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(updateTab).toHaveBeenCalledWith('/doc.md', { rawMarkdown: 'a', dirty: true });
    expect(saveFileAt).toHaveBeenCalledWith('/doc.md', 'a');
  });

  it('reports saving from a keystroke until the save is handed off', () => {
    const { hook } = setup();
    expect(hook.result.current.saving).toBe(false);
    act(() => hook.result.current.handleEditorChange('a'));
    expect(hook.result.current.saving).toBe(true);
    act(() => vi.advanceTimersByTime(300));
    expect(hook.result.current.saving).toBe(false);
  });

  it('coalesces a burst into one save of the last value', () => {
    const { hook, saveFileAt } = setup();
    act(() => {
      hook.result.current.handleEditorChange('a');
      hook.result.current.handleEditorChange('ab');
      hook.result.current.handleEditorChange('abc');
    });
    act(() => vi.advanceTimersByTime(300));
    expect(saveFileAt).toHaveBeenCalledTimes(1);
    expect(saveFileAt).toHaveBeenCalledWith('/doc.md', 'abc');
  });

  it('flush saves immediately to the path captured at change time and is a no-op after', () => {
    const { hook, saveFileAt } = setup();
    act(() => hook.result.current.handleEditorChange('x'));
    act(() => hook.result.current.flush());
    expect(saveFileAt).toHaveBeenCalledWith('/doc.md', 'x');
    act(() => vi.advanceTimersByTime(300));
    act(() => hook.result.current.flush());
    expect(saveFileAt).toHaveBeenCalledTimes(1);
  });

  it('flushes on unmount', () => {
    const { hook, saveFileAt } = setup();
    act(() => hook.result.current.handleEditorChange('x'));
    hook.unmount();
    expect(saveFileAt).toHaveBeenCalledWith('/doc.md', 'x');
  });

  it('does nothing without an active file', () => {
    const { hook, saveFileAt } = setup(null);
    act(() => hook.result.current.handleEditorChange('x'));
    act(() => vi.advanceTimersByTime(300));
    expect(saveFileAt).not.toHaveBeenCalled();
  });
});
