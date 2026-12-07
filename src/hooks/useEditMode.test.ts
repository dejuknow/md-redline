// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { matchLineEndings, useEditMode } from './useEditMode';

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
    expect(saveFileAt).toHaveBeenCalledWith('/doc.md', 'a');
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

describe('matchLineEndings', () => {
  it('gives an edit back the \\r\\n line endings its file was written with', () => {
    expect(matchLineEndings('a\nb\n', 'x\r\ny\r\n')).toBe('a\r\nb\r\n');
  });
  it('leaves an \\n file alone', () => {
    expect(matchLineEndings('a\nb', 'x\ny')).toBe('a\nb');
  });
  it('goes with the majority in a mixed file', () => {
    expect(matchLineEndings('a\nb', 'x\r\ny\nz\n')).toBe('a\nb');
    expect(matchLineEndings('a\nb', 'x\r\ny\r\nz\n')).toBe('a\r\nb');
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
    expect(saveFileAt).toHaveBeenCalledWith('/doc.md', '# T\r\n\r\nBody!\r\n');
    expect(rawMarkdownRef.current).toBe('# T\r\n\r\nBody!\r\n');
    vi.useRealTimers();
  });
});
