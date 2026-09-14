// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { setHeading, toggleList, toggleInline, formatStateAt, runFormat } from './blockCommands';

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

describe('formatStateAt', () => {
  const stateOf = (doc: string, anchor: number, head = anchor) =>
    EditorState.create({
      doc,
      selection: { anchor, head },
      extensions: [markdown({ base: markdownLanguage })],
    });
  it('reads the block kind of the line under the head', () => {
    expect(formatStateAt(stateOf('## Title', 3)).block).toBe('h2');
    expect(formatStateOf('- item', 2).block).toBe('bullet');
    expect(formatStateOf('1. item', 3).block).toBe('ordered');
    expect(formatStateOf('> quote', 2).block).toBe('quote');
    expect(formatStateOf('plain', 2).block).toBe('text');
  });
  it('reads the inline spans around the selection', () => {
    const s = stateOf('a **bold** and _it_ and `c` and [l](u)', 4, 6);
    expect(formatStateAt(s).bold).toBe(true);
    expect(formatStateAt(stateOf('a **bold** and _it_', 16)).italic).toBe(true);
    expect(formatStateAt(stateOf('a `c` b', 3)).code).toBe(true);
    expect(formatStateAt(stateOf('see [l](u) now', 5)).link).toBe(true);
    expect(formatStateAt(stateOf('plain', 2)).bold).toBe(false);
  });
  function formatStateOf(doc: string, at: number) {
    return formatStateAt(stateOf(doc, at));
  }
});

describe('runFormat', () => {
  const viewOf = (doc: string, anchor: number, head = anchor) =>
    new EditorView({
      state: EditorState.create({
        doc,
        selection: { anchor, head },
        extensions: [markdown({ base: markdownLanguage })],
      }),
    });
  it('unwraps a bold span from a selection inside it', () => {
    const v = viewOf('a **bold word** b', 6, 8);
    runFormat(v, 'bold');
    expect(v.state.doc.toString()).toBe('a bold word b');
  });
  it('makes a link and leaves the caret between the parentheses', () => {
    const v = viewOf('see docs now', 4, 8);
    runFormat(v, 'link');
    expect(v.state.doc.toString()).toBe('see [docs]() now');
    expect(v.state.selection.main.head).toBe(11);
  });
  it('selects the URL of a link the selection is in', () => {
    const v = viewOf('see [docs](http://x) now', 6);
    runFormat(v, 'link');
    expect(v.state.sliceDoc(v.state.selection.main.from, v.state.selection.main.to)).toBe(
      'http://x',
    );
  });
  it('toggles a quote on the selected lines', () => {
    const v = viewOf('a\nb', 0, 3);
    runFormat(v, 'quote');
    expect(v.state.doc.toString()).toBe('> a\n> b');
    runFormat(v, 'quote');
    expect(v.state.doc.toString()).toBe('a\nb');
  });
});
