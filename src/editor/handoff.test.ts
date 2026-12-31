import { describe, it, expect } from 'vitest';
import { EditorState } from '@codemirror/state';
import { history, historyField, isolateHistory, undo } from '@codemirror/commands';
import type { EditorView } from '@codemirror/view';
import { captureHandoff, handoffTarget, stateFromHandoff, type EditorHandoff } from './handoff';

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
    outside: undefined,
    homes: undefined,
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

describe('captureHandoff', () => {
  // A scroller whose viewport runs from y 100 to 600 on screen, over a
  // document scrolled so its top is at y -400. Line 2 is a long wrapped
  // paragraph whose first row is above the viewport (its block runs from
  // document y 300, screen y -100); the caret is on one of its later rows.
  const doc = 'Title\n' + 'word '.repeat(400) + '\nEnd';
  const state = EditorState.create({ doc, extensions: [history()] });
  const line2 = state.doc.line(2);
  const caret = line2.from + 1500;
  const blocks = [
    { from: 0, to: 5, top: 0, bottom: 300 },
    { from: line2.from, to: line2.to, top: 300, bottom: 1300 },
    { from: line2.to + 1, to: state.doc.length, top: 1300, bottom: 1330 },
  ];
  const blockAt = (pos: number) => blocks.find((b) => pos >= b.from && pos <= b.to)!;
  const view = (caretRow: { top: number; bottom: number } | null) =>
    ({
      state: state.update({ selection: { anchor: caret } }).state,
      documentTop: -400,
      lineBlockAt: blockAt,
      lineBlockAtHeight: (h: number) => blocks.find((b) => h >= b.top && h < b.bottom)!,
      coordsAtPos: () => (caretRow ? { ...caretRow, left: 0, right: 0 } : null),
    }) as unknown as EditorView;
  const scrollEl = {
    getBoundingClientRect: () => ({ top: 100, bottom: 600 }),
  } as unknown as HTMLElement;

  it("keeps the caret row's own height, not its line's, when the line starts above", () => {
    const h = captureHandoff(view({ top: 250, bottom: 270 }), scrollEl);
    expect(h.caret).toBe(caret);
    // The row sat 150px below the scroller's top; the line's top was 200px
    // above it, which the arriving editor, wrapping differently, cannot use.
    expect(h.caretTop).toBe(150);
    expect(h.topPos).toBe(line2.to + 1);
  });

  it('hands a row cut by the top edge as starting at the top', () => {
    expect(captureHandoff(view({ top: 90, bottom: 110 }), scrollEl).caretTop).toBe(0);
  });

  it('hands a row cut by the bottom edge as ending at the bottom', () => {
    expect(captureHandoff(view({ top: 590, bottom: 610 }), scrollEl).caretTop).toBe(480);
  });

  it('has no height for a caret row outside the viewport', () => {
    expect(captureHandoff(view({ top: 700, bottom: 720 }), scrollEl).caretTop).toBeNull();
  });
});
