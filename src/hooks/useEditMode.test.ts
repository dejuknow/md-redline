// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { lineEndingOf, useEditMode, withLineEnding } from './useEditMode';

describe('useEditMode', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const DEBOUNCED = { delay: 300 };

  function setup(path: string | null = '/doc.md') {
    const updateTab = vi.fn();
    const saveFileAt = vi.fn();
    const flushSave = vi.fn();
    const rawMarkdownRef = { current: 'orig' };
    const hook = renderHook(() =>
      useEditMode({ activeFilePath: path, updateTab, saveFileAt, flushSave, rawMarkdownRef }),
    );
    return { hook, updateTab, saveFileAt, flushSave, rawMarkdownRef };
  }

  it('hands each keystroke to the writer at once and trails the tab by 300ms', () => {
    const { hook, updateTab, saveFileAt, rawMarkdownRef } = setup();
    act(() => hook.result.current.handleEditorChange('a'));
    expect(rawMarkdownRef.current).toBe('a');
    // The writer has the typing now (it debounces the write itself), so a
    // change on disk landing mid-typing finds it already counted.
    expect(saveFileAt).toHaveBeenCalledWith('/doc.md', 'a', DEBOUNCED);
    expect(updateTab).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(299));
    expect(updateTab).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(updateTab).toHaveBeenCalledWith('/doc.md', { rawMarkdown: 'a' });
  });

  it('reports saving from a keystroke until the tab holds it', () => {
    const { hook } = setup();
    expect(hook.result.current.saving).toBe(false);
    act(() => hook.result.current.handleEditorChange('a'));
    expect(hook.result.current.saving).toBe(true);
    act(() => vi.advanceTimersByTime(300));
    expect(hook.result.current.saving).toBe(false);
  });

  it('coalesces a burst into one tab update of the last value', () => {
    const { hook, updateTab, saveFileAt } = setup();
    act(() => {
      hook.result.current.handleEditorChange('a');
      hook.result.current.handleEditorChange('ab');
      hook.result.current.handleEditorChange('abc');
    });
    act(() => vi.advanceTimersByTime(300));
    expect(updateTab).toHaveBeenCalledTimes(1);
    expect(updateTab).toHaveBeenCalledWith('/doc.md', { rawMarkdown: 'abc' });
    expect(saveFileAt).toHaveBeenLastCalledWith('/doc.md', 'abc', DEBOUNCED);
  });

  it('flush puts the typing in its tab and sends the write now, and is a no-op after', () => {
    const { hook, updateTab, flushSave } = setup();
    act(() => hook.result.current.handleEditorChange('x'));
    act(() => hook.result.current.flush());
    expect(updateTab).toHaveBeenCalledWith('/doc.md', { rawMarkdown: 'x' });
    expect(flushSave).toHaveBeenCalledWith('/doc.md');
    act(() => vi.advanceTimersByTime(300));
    act(() => hook.result.current.flush());
    expect(flushSave).toHaveBeenCalledTimes(1);
  });

  it('flushes on unmount', () => {
    const { hook, flushSave } = setup();
    act(() => hook.result.current.handleEditorChange('x'));
    hook.unmount();
    expect(flushSave).toHaveBeenCalledWith('/doc.md');
  });

  it('does nothing without an active file', () => {
    const { hook, saveFileAt, updateTab } = setup(null);
    act(() => hook.result.current.handleEditorChange('x'));
    act(() => vi.advanceTimersByTime(300));
    expect(saveFileAt).not.toHaveBeenCalled();
    expect(updateTab).not.toHaveBeenCalled();
  });

  it('discardPending drops the trailing tab update so a superseded copy never lands', () => {
    const { hook, updateTab } = setup();
    act(() => hook.result.current.handleEditorChange('x'));
    act(() => hook.result.current.discardPending());
    expect(hook.result.current.saving).toBe(false);
    act(() => vi.advanceTimersByTime(300));
    expect(updateTab).not.toHaveBeenCalled();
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
    expect(saveFileAt).toHaveBeenLastCalledWith('/doc.md', 'a\r\nb', { delay: 300 });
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
    expect(saveFileAt).toHaveBeenLastCalledWith('/a.md', 'a\r\nb', { delay: 300 });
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
    expect(saveFileAt).toHaveBeenCalledWith('/doc.md', '# T\r\n\r\nBody!\r\n', { delay: 300 });
    expect(rawMarkdownRef.current).toBe('# T\r\n\r\nBody!\r\n');
    vi.useRealTimers();
  });
});

describe('useEditMode: a file renamed or trashed', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function setup(path: string) {
    const updateTab = vi.fn();
    const saveFileAt = vi.fn();
    const flushSave = vi.fn();
    const rawMarkdownRef = { current: 'a\r\nb' };
    const hook = renderHook(
      ({ path }) =>
        useEditMode({ activeFilePath: path, updateTab, saveFileAt, flushSave, rawMarkdownRef }),
      { initialProps: { path } },
    );
    return { hook, updateTab, saveFileAt, flushSave, rawMarkdownRef };
  }

  it('moves the pending tab update and the line ending to the new name', () => {
    const { hook, updateTab, saveFileAt, rawMarkdownRef } = setup('/a.md');
    act(() => hook.result.current.handleEditorChange('ab'));
    act(() => hook.result.current.movePath('/a.md', '/z.md'));
    expect(hook.result.current.hasPending('/z.md')).toBe(true);
    expect(hook.result.current.hasPending('/a.md')).toBe(false);
    act(() => vi.advanceTimersByTime(300));
    expect(updateTab).toHaveBeenCalledWith('/z.md', { rawMarkdown: 'ab' });
    expect(updateTab).not.toHaveBeenCalledWith('/a.md', expect.anything());

    hook.rerender({ path: '/z.md' });
    rawMarkdownRef.current = 'ab';
    act(() => hook.result.current.handleEditorChange('a\nb'));
    expect(saveFileAt).toHaveBeenLastCalledWith('/z.md', 'a\r\nb', { delay: 300 });
  });

  it('forgets the pending tab update and the line ending of a trashed file', () => {
    const { hook, updateTab, saveFileAt, rawMarkdownRef } = setup('/a.md');
    act(() => hook.result.current.handleEditorChange('ab'));
    act(() => hook.result.current.forgetPath('/a.md'));
    expect(hook.result.current.hasPending('/a.md')).toBe(false);
    expect(hook.result.current.saving).toBe(false);
    act(() => vi.advanceTimersByTime(300));
    expect(updateTab).not.toHaveBeenCalled();

    // A new file of the same name starts with no remembered ending.
    rawMarkdownRef.current = 'ab';
    act(() => hook.result.current.handleEditorChange('a\nb'));
    expect(saveFileAt).toHaveBeenLastCalledWith('/a.md', 'a\nb', { delay: 300 });
  });

  it('sends a keystroke made before the next render to the new name', () => {
    // The rename re-keys the tab at once, but the editor's handler is the
    // last render's until React renders again.
    const { hook, updateTab, saveFileAt } = setup('/a.md');
    act(() => hook.result.current.movePath('/a.md', '/z.md'));
    act(() => hook.result.current.handleEditorChange('typed'));
    expect(saveFileAt).toHaveBeenLastCalledWith('/z.md', 'typed', { delay: 300 });
    act(() => vi.advanceTimersByTime(300));
    expect(updateTab).toHaveBeenCalledWith('/z.md', { rawMarkdown: 'typed' });
    expect(updateTab).not.toHaveBeenCalledWith('/a.md', expect.anything());
  });

  it('leaves a pending update for another file alone', () => {
    const { hook, updateTab } = setup('/b.md');
    act(() => hook.result.current.handleEditorChange('typed'));
    act(() => hook.result.current.movePath('/a.md', '/z.md'));
    act(() => hook.result.current.forgetPath('/c.md'));
    act(() => vi.advanceTimersByTime(300));
    expect(updateTab).toHaveBeenCalledWith('/b.md', { rawMarkdown: 'typed' });
  });
});
