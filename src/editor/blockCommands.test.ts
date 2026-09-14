// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { setHeading, toggleList, toggleInline } from './blockCommands';

function view(doc: string, cursor = 0) {
  return new EditorView({ state: EditorState.create({ doc, selection: { anchor: cursor } }) });
}

describe('setHeading', () => {
  it('changes a heading level in place', () => {
    const v = view('## Overview\nbody', 3);
    setHeading(3)(v);
    expect(v.state.doc.toString()).toBe('### Overview\nbody');
  });
  it('turns a list item into a heading and a heading into a paragraph', () => {
    const v = view('  - [ ] task', 6);
    setHeading(1)(v);
    expect(v.state.doc.toString()).toBe('  # task');
    setHeading(0)(v);
    expect(v.state.doc.toString()).toBe('  task');
  });
  it('skips blank lines and covers every selected line', () => {
    const v = view('a\n\nb');
    v.dispatch({ selection: { anchor: 0, head: 4 } });
    setHeading(2)(v);
    expect(v.state.doc.toString()).toBe('## a\n\n## b');
  });
});

describe('toggleList', () => {
  it('numbers the selected lines and toggles them back', () => {
    const v = view('a\nb');
    v.dispatch({ selection: { anchor: 0, head: 3 } });
    toggleList('ordered')(v);
    expect(v.state.doc.toString()).toBe('1. a\n2. b');
    toggleList('ordered')(v);
    expect(v.state.doc.toString()).toBe('a\nb');
  });
  it('switches a numbered item to a bullet', () => {
    const v = view('1. a', 3);
    toggleList('bullet')(v);
    expect(v.state.doc.toString()).toBe('- a');
  });
});

describe('toggleInline', () => {
  it('wraps the word at the caret and unwraps it again', () => {
    const v = view('some word here', 6);
    toggleInline('**')(v);
    expect(v.state.doc.toString()).toBe('some **word** here');
    toggleInline('**')(v);
    expect(v.state.doc.toString()).toBe('some word here');
  });
  it('unwraps a selection that includes the marks', () => {
    const v = view('a _b_ c');
    v.dispatch({ selection: { anchor: 2, head: 5 } });
    toggleInline('_')(v);
    expect(v.state.doc.toString()).toBe('a b c');
  });
});
