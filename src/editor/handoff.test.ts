import { describe, it, expect } from 'vitest';
import { EditorState } from '@codemirror/state';
import { history, historyField, isolateHistory, undo } from '@codemirror/commands';
import { handoffTarget, stateFromHandoff, type EditorHandoff } from './handoff';

/** Runs `undo` against a bare state (no view), returning the new state. */
function undone(state: EditorState): EditorState {
  let next = state;
  undo({
    state,
    dispatch: (tr) => {
      next = tr.state;
    },
  });
  return next;
}

/** A handoff taken from `state`, as captureHandoff takes it from a view. */
function handoffOf(state: EditorState, extra: Partial<EditorHandoff> = {}): EditorHandoff {
  return {
    doc: state.doc.toString(),
    caret: state.selection.main.head,
    caretTop: 40,
    topPos: 0,
    history: state.toJSON({ history: historyField }).history,
    ...extra,
  };
}

/** 'One two.' with ' A' then ' B' typed at its end, as two undo steps. */
function typedTwice(): EditorState {
  let s = EditorState.create({ doc: 'One two.', extensions: [history()] });
  s = s.update({
    changes: { from: 8, insert: ' A' },
    selection: { anchor: 10 },
    annotations: isolateHistory.of('full'),
    userEvent: 'input.type',
  }).state;
  s = s.update({
    changes: { from: 10, insert: ' B' },
    selection: { anchor: 12 },
    annotations: isolateHistory.of('full'),
    userEvent: 'input.type',
  }).state;
  return s;
}

describe('stateFromHandoff', () => {
  it('stateFromHandoff restores undo history', () => {
    const a = typedTwice();
    expect(a.doc.toString()).toBe('One two. A B');
    const b = stateFromHandoff(handoffOf(a), 'One two. A B', [history()]);
    expect(b).not.toBeNull();
    expect(b!.selection.main.head).toBe(12);
    const once = undone(b!);
    expect(once.doc.toString()).toBe('One two. A');
    expect(undone(once).doc.toString()).toBe('One two.');
  });

  it('stateFromHandoff refuses a different doc', () => {
    const a = typedTwice();
    expect(stateFromHandoff(handoffOf(a), 'One two. A B C', [history()])).toBeNull();
  });

  it('CRLF doc matches its LF handoff', () => {
    let s = EditorState.create({ doc: 'One.\n\nTwo.', extensions: [history()] });
    s = s.update({ changes: { from: 10, insert: '!' }, selection: { anchor: 11 } }).state;
    const b = stateFromHandoff(handoffOf(s), 'One.\r\n\r\nTwo.!', [history()]);
    expect(b).not.toBeNull();
    // The editor's buffer splits on either line ending, so positions agree.
    expect(b!.doc.toString()).toBe('One.\n\nTwo.!');
    expect(b!.selection.main.head).toBe(11);
    expect(undone(b!).doc.toString()).toBe('One.\n\nTwo.');
  });

  it('falls back to the same doc and caret, without history, when the history does not load', () => {
    const a = typedTwice();
    const bad = handoffOf(a, { history: { done: 'not a list' } });
    const b = stateFromHandoff(bad, 'One two. A B', [history()]);
    expect(b).not.toBeNull();
    expect(b!.doc.toString()).toBe('One two. A B');
    expect(b!.selection.main.head).toBe(12);
    // Nothing to undo: the fresh state has no history.
    expect(undone(b!).doc.toString()).toBe('One two. A B');
  });

  it('falls back with the caret kept inside the doc', () => {
    const a = typedTwice();
    const b = stateFromHandoff(handoffOf(a, { caret: 99, history: null }), 'One two. A B', [
      history(),
    ]);
    expect(b!.selection.main.head).toBe(12);
  });
});

describe('handoffTarget', () => {
  it('puts the caret back at its own height when it was on screen', () => {
    const h = handoffOf(typedTwice(), { caretTop: 120, topPos: 3 });
    expect(handoffTarget(h)).toEqual({ pos: 12, y: 120 });
  });

  it('handoffTarget falls back to the top line when the caret is off screen', () => {
    const h = handoffOf(typedTwice(), { caretTop: null, topPos: 3 });
    expect(handoffTarget(h)).toEqual({ pos: 3, y: 0 });
  });
});
