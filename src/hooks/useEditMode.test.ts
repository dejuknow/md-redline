// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { lineEndingOf, useEditMode, withLineEnding } from './useEditMode';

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
    // The keystroke that opens the debounce window marks the tab dirty right
    // away; the rest of the save (rawMarkdown + disk) still trails by 300ms.
    expect(updateTab).toHaveBeenCalledTimes(1);
    expect(updateTab).toHaveBeenCalledWith('/doc.md', { dirty: true });
    act(() => vi.advanceTimersByTime(299));
    expect(saveFileAt).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(updateTab).toHaveBeenCalledTimes(2);
    expect(updateTab).toHaveBeenLastCalledWith('/doc.md', { rawMarkdown: 'a', dirty: true });
    expect(saveFileAt).toHaveBeenCalledWith('/doc.md', 'a', { requireBase: true });
  });

  it('hands typing begun before a disk change to onStale instead of saving it', () => {
    const updateTab = vi.fn();
    const saveFileAt = vi.fn();
    const onStale = vi.fn();
    let epoch = 0;
    const rawMarkdownRef = { current: 'orig' };
    const hook = renderHook(() =>
      useEditMode({
        activeFilePath: '/doc.md',
        updateTab,
        saveFileAt,
        rawMarkdownRef,
        diskEpoch: () => epoch,
        onStale,
      }),
    );
    act(() => hook.result.current.handleEditorChange('a'));
    epoch = 1; // an agent's text replaced the tab inside the debounce
    act(() => hook.result.current.handleEditorChange('ab'));
    act(() => vi.advanceTimersByTime(300));
    expect(onStale).toHaveBeenCalledWith('/doc.md', 'ab');
    expect(saveFileAt).not.toHaveBeenCalled();
    expect(updateTab).toHaveBeenLastCalledWith('/doc.md', { rawMarkdown: 'ab', dirty: true });
    // Typing begun after it builds on it and saves.
    act(() => hook.result.current.handleEditorChange('abc'));
    act(() => vi.advanceTimersByTime(300));
    expect(saveFileAt).toHaveBeenCalledWith('/doc.md', 'abc', { requireBase: true });
  });

  it('does not re-mark dirty for every keystroke within the same burst', () => {
    const { hook, updateTab } = setup();
    act(() => {
      hook.result.current.handleEditorChange('a');
      hook.result.current.handleEditorChange('ab');
      hook.result.current.handleEditorChange('abc');
    });
    expect(updateTab).toHaveBeenCalledTimes(1);
    expect(updateTab).toHaveBeenCalledWith('/doc.md', { dirty: true });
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
    expect(saveFileAt).toHaveBeenCalledWith('/doc.md', 'abc', { requireBase: true });
  });

  it('flush saves immediately to the path captured at change time and is a no-op after', () => {
    const { hook, saveFileAt } = setup();
    act(() => hook.result.current.handleEditorChange('x'));
    act(() => hook.result.current.flush());
    expect(saveFileAt).toHaveBeenCalledWith('/doc.md', 'x', { requireBase: true });
    act(() => vi.advanceTimersByTime(300));
    act(() => hook.result.current.flush());
    expect(saveFileAt).toHaveBeenCalledTimes(1);
  });

  it('flushes on unmount', () => {
    const { hook, saveFileAt } = setup();
    act(() => hook.result.current.handleEditorChange('x'));
    hook.unmount();
    expect(saveFileAt).toHaveBeenCalledWith('/doc.md', 'x', { requireBase: true });
  });

  it('does nothing without an active file', () => {
    const { hook, saveFileAt } = setup(null);
    act(() => hook.result.current.handleEditorChange('x'));
    act(() => vi.advanceTimersByTime(300));
    expect(saveFileAt).not.toHaveBeenCalled();
  });

  it('discardPending cancels the timer so a superseded edit never lands', () => {
    const { hook, updateTab, saveFileAt } = setup();
    act(() => hook.result.current.handleEditorChange('x'));
    act(() => hook.result.current.discardPending());
    expect(hook.result.current.saving).toBe(false);
    updateTab.mockClear();
    saveFileAt.mockClear();
    act(() => vi.advanceTimersByTime(300));
    expect(updateTab).not.toHaveBeenCalled();
    expect(saveFileAt).not.toHaveBeenCalled();
  });
});

describe('line endings', () => {
  it('reads the line ending a file mostly uses', () => {
    expect(lineEndingOf('x\r\ny\r\n')).toBe('\r\n');
    expect(lineEndingOf('x\ny')).toBe('\n');
    expect(lineEndingOf('x\ry\r')).toBe('\r');
    expect(lineEndingOf('x\r\ny\nz\n')).toBe('\n');
    expect(lineEndingOf('x\r\ny\r\nz\n')).toBe('\r\n');
    expect(lineEndingOf('one line')).toBeNull();
  });
  it('gives an editor buffer the line ending asked for', () => {
    expect(withLineEnding('a\nb\n', '\r\n')).toBe('a\r\nb\r\n');
    expect(withLineEnding('a\nb', '\r')).toBe('a\rb');
    expect(withLineEnding('a\nb', '\n')).toBe('a\nb');
  });
  it("keeps a \\r\\n file's ending through an edit that leaves it one line", () => {
    vi.useFakeTimers();
    const saveFileAt = vi.fn();
    const rawMarkdownRef = { current: 'a\r\nb' };
    const hook = renderHook(() =>
      useEditMode({ activeFilePath: '/doc.md', updateTab: vi.fn(), saveFileAt, rawMarkdownRef }),
    );
    act(() => hook.result.current.handleEditorChange('ab'));
    act(() => hook.result.current.handleEditorChange('a\nb'));
    act(() => vi.advanceTimersByTime(300));
    expect(saveFileAt).toHaveBeenLastCalledWith('/doc.md', 'a\r\nb', { requireBase: true });
    vi.useRealTimers();
  });
  it("remembers each file's line ending across an edit to another tab", () => {
    vi.useFakeTimers();
    const saveFileAt = vi.fn();
    const rawMarkdownRef = { current: 'a\r\nb' };
    const hook = renderHook(
      ({ path }) =>
        useEditMode({ activeFilePath: path, updateTab: vi.fn(), saveFileAt, rawMarkdownRef }),
      { initialProps: { path: '/a.md' } },
    );
    act(() => hook.result.current.handleEditorChange('ab'));
    act(() => vi.advanceTimersByTime(300));
    hook.rerender({ path: '/b.md' });
    rawMarkdownRef.current = 'x\ny';
    act(() => hook.result.current.handleEditorChange('x\ny!'));
    act(() => vi.advanceTimersByTime(300));
    hook.rerender({ path: '/a.md' });
    rawMarkdownRef.current = 'ab';
    act(() => hook.result.current.handleEditorChange('a\nb'));
    act(() => vi.advanceTimersByTime(300));
    expect(saveFileAt).toHaveBeenLastCalledWith('/a.md', 'a\r\nb', { requireBase: true });
    vi.useRealTimers();
  });
  it('saves an edit to a \\r\\n file with its line endings', () => {
    vi.useFakeTimers();
    const updateTab = vi.fn();
    const saveFileAt = vi.fn();
    const rawMarkdownRef = { current: '# T\r\n\r\nBody\r\n' };
    const hook = renderHook(() =>
      useEditMode({ activeFilePath: '/doc.md', updateTab, saveFileAt, rawMarkdownRef }),
    );
    act(() => hook.result.current.handleEditorChange('# T\n\nBody!\n'));
    act(() => vi.advanceTimersByTime(300));
    expect(saveFileAt).toHaveBeenCalledWith('/doc.md', '# T\r\n\r\nBody!\r\n', {
      requireBase: true,
    });
    expect(rawMarkdownRef.current).toBe('# T\r\n\r\nBody!\r\n');
    vi.useRealTimers();
  });
});
