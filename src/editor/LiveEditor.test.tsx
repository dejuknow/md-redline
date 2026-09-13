// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, act, cleanup } from '@testing-library/react';
import { EditorView } from '@codemirror/view';
import { undo } from '@codemirror/commands';
import { LiveEditor } from './LiveEditor';

// Unmounts after every test so LiveEditor's cleanup effect destroys the
// EditorView; otherwise its pending measurement rAF fires after teardown
// against a jsdom that doesn't implement getClientRects.
afterEach(cleanup);

function viewOf(container: HTMLElement): EditorView {
  const el = container.querySelector('.cm-editor') as HTMLElement;
  return EditorView.findFromDOM(el)!;
}

describe('LiveEditor', () => {
  it('applies a prop change as one replace, keeps the cursor, and is not undoable', () => {
    const onChange = vi.fn();
    const { container, rerender } = render(
      <LiveEditor rawMarkdown="hello world" onChange={onChange} activeCommentId={null} onHighlightClick={() => {}} />,
    );
    const view = viewOf(container);
    act(() => view.dispatch({ selection: { anchor: 11 } }));
    // A real keystroke's transaction carries its own new selection (the
    // input handler computes it); a bare `changes` spec has no such handler
    // to derive one from, so it is given explicitly here too, placing the
    // cursor after the typed character rather than CodeMirror's default of
    // leaving an insertion-at-cursor mapping stay put.
    act(() => view.dispatch({ changes: { from: 11, insert: '!' }, selection: { anchor: 12 } }));
    expect(onChange).toHaveBeenLastCalledWith('hello world!');
    // A JSX attribute string doesn't support backslash escapes, so the marker
    // JSON is built as a JS string and passed through an expression container.
    const withMarker =
      'hello <!-- @comment{"id":"a","anchor":"world","text":"t","author":"A","timestamp":"2026-01-01T00:00:00.000Z"} -->world!';
    rerender(
      <LiveEditor rawMarkdown={withMarker} onChange={onChange} activeCommentId={null} onHighlightClick={() => {}} />,
    );
    expect(view.state.doc.toString()).toContain('@comment');
    // The cursor stays after the exclamation mark.
    expect(view.state.selection.main.head).toBe(view.state.doc.length);
    act(() => { undo(view); });
    // Undo removed the typed "!" but the marker (external) stays.
    expect(view.state.doc.toString()).toContain('@comment');
    expect(view.state.doc.toString().endsWith('world')).toBe(true);
  });
});
