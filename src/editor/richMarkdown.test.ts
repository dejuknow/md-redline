// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { EditorState, Text } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { cursorCharLeft, cursorCharRight } from '@codemirror/commands';
import { richMarkdown, setFocus, frontmatterLines, caretOffSpans } from './richMarkdown';
import { blockWidgets } from './blockWidgets';
import { commentLayer } from './comments';

function make(doc: string) {
  return new EditorView({
    state: EditorState.create({
      doc,
      extensions: [
        markdown({ base: markdownLanguage }),
        commentLayer(),
        blockWidgets(),
        richMarkdown(),
      ],
    }),
    parent: document.body,
  });
}

describe('richMarkdown', () => {
  it('hides heading hashes when unfocused', () => {
    const v = make('# Title\n\ntext');
    expect(v.contentDOM.textContent).not.toContain('#');
    v.destroy();
  });
  it('reveals hashes beside the focused cursor line, not in it', () => {
    const v = make('# Title\n\ntext');
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: 3 } });
    // The marker draws in the margin so the heading text keeps its place.
    const mark = v.contentDOM.querySelector('.cm-md-mark-margin');
    expect(mark?.textContent).toBe('#');
    expect(v.contentDOM.textContent).toContain('Title');
    v.destroy();
  });
  it('never hides inside a fence', () => {
    const v = make('```\n# not a heading\n```');
    expect(v.contentDOM.textContent).toContain('# not a heading');
    v.destroy();
  });
  it('decorates the document after frontmatter', () => {
    const v = make('---\ntitle: x\nowner: y\n---\n\n# Title\n\ntext');
    expect(v.contentDOM.querySelector('.cm-md-h1')?.textContent).toBe('Title');
    expect(v.contentDOM.textContent).toContain('owner: y');
    v.destroy();
  });
  it('classes frontmatter lines', () => {
    const doc = (str: string) => Text.of(str.split('\n'));
    expect(frontmatterLines(doc('---\na: 1\n---\n# H'))).toEqual({ from: 1, to: 3 });
    expect(frontmatterLines(doc('# H\n---\n'))).toBeNull();
    expect(frontmatterLines(doc('---\nnever closed'))).toBeNull();
  });
});

describe('editing block markers', () => {
  const press = (v: EditorView, key: string) =>
    v.contentDOM.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
    );
  it('Backspace at a heading text start peels one level, then removes the marker', () => {
    const v = make('## Title');
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: 3 } });
    press(v, 'Backspace');
    expect(v.state.doc.toString()).toBe('# Title');
    press(v, 'Backspace');
    expect(v.state.doc.toString()).toBe('Title');
    v.destroy();
  });
  it('a hash typed at the heading text start deepens the heading', () => {
    const v = make('# Title');
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: 2 } });
    const handled = v.state
      .facet(EditorView.inputHandler)
      .some((h) => h(v, 2, 2, '#', () => v.state.update({})));
    expect(handled).toBe(true);
    expect(v.state.doc.toString()).toBe('## Title');
    expect(v.state.selection.main.head).toBe(3);
    v.destroy();
  });
  it('a seventh hash is swallowed, at the text start and inside the run', () => {
    const v = make('###### Title');
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: 7 } });
    const handlers = v.state.facet(EditorView.inputHandler);
    expect(handlers.some((h) => h(v, 7, 7, '#', () => v.state.update({})))).toBe(true);
    expect(handlers.some((h) => h(v, 3, 3, '#', () => v.state.update({})))).toBe(true);
    expect(v.state.doc.toString()).toBe('###### Title');
    v.destroy();
  });
  it('the hashes are editable text placed in the margin', () => {
    const v = make('## Title');
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: 3 } });
    expect(v.contentDOM.querySelector('.cm-md-mark-margin')?.textContent).toBe('##');
    v.dispatch({ changes: { from: 1, to: 2 } });
    expect(v.contentDOM.querySelector('.cm-md-mark-margin')?.textContent).toBe('#');
    v.destroy();
  });
  it('Backspace at a bullet text start removes the dash and its space', () => {
    const v = make('- item');
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: 2 } });
    press(v, 'Backspace');
    expect(v.state.doc.toString()).toBe('item');
    v.destroy();
  });
});

describe('inline syntax reveals per span', () => {
  const LINE = 'One **bold** and **more** plain [a link](https://x.test) end';
  const at = (doc: string, text: string, offset = 0) => doc.indexOf(text) + offset;
  const focusAt = (v: EditorView, anchor: number, head = anchor) =>
    v.dispatch({ effects: setFocus.of(true), selection: { anchor, head } });
  const shown = (v: EditorView) => v.contentDOM.textContent ?? '';

  it('a caret inside one bold span reveals only that span', () => {
    const v = make(LINE);
    focusAt(v, at(LINE, 'bold', 2));
    expect(shown(v)).toContain('**bold**');
    expect(shown(v)).not.toContain('**more**');
    expect(shown(v)).not.toContain('https://x.test');
    v.destroy();
  });
  it("a caret on a span's closing edge reveals it", () => {
    const v = make(LINE);
    focusAt(v, at(LINE, 'bold**') + 'bold**'.length);
    expect(shown(v)).toContain('**bold**');
    expect(shown(v)).not.toContain('**more**');
    v.destroy();
  });
  it("a caret on a span's opening edge reveals it", () => {
    const v = make(LINE);
    focusAt(v, at(LINE, '**more'));
    expect(shown(v)).toContain('**more**');
    expect(shown(v)).not.toContain('**bold**');
    v.destroy();
  });
  it('a caret in plain text reveals nothing inline on its line', () => {
    const v = make(LINE);
    focusAt(v, at(LINE, 'plain', 2));
    expect(shown(v)).not.toContain('*');
    expect(shown(v)).not.toContain('https://x.test');
    expect(shown(v)).not.toContain('[');
    expect(shown(v)).toContain('One bold and more plain a link end');
    v.destroy();
  });
  it('a selection across two spans reveals both and nothing else', () => {
    const v = make(LINE);
    focusAt(v, at(LINE, 'bold', 1), at(LINE, 'more', 1));
    expect(shown(v)).toContain('**bold**');
    expect(shown(v)).toContain('**more**');
    expect(shown(v)).not.toContain('https://x.test');
    v.destroy();
  });
  it('a selection that ends at a span does not reveal it', () => {
    const v = make(LINE);
    focusAt(v, at(LINE, 'plain'), at(LINE, '[a link'));
    expect(shown(v)).not.toContain('https://x.test');
    expect(shown(v)).not.toContain('**');
    v.destroy();
  });
  it('a caret in bold inside a link reveals both spans', () => {
    const doc = 'See [**bold** words](https://x.test) and **after**.';
    const v = make(doc);
    focusAt(v, at(doc, 'bold', 2));
    expect(shown(v)).toContain('[**bold** words](https://x.test)');
    expect(shown(v)).not.toContain('**after**');
    // In the link but outside the bold: the link's syntax only.
    focusAt(v, at(doc, 'words', 2));
    expect(shown(v)).toContain('[bold words](https://x.test)');
    v.destroy();
  });
  it('inline code, strikethrough and escapes reveal per span too', () => {
    const doc = 'Run `npm ci` then ~~drop~~ it \\* now';
    const v = make(doc);
    focusAt(v, at(doc, 'npm', 1));
    expect(shown(v)).toContain('`npm ci`');
    expect(shown(v)).not.toContain('~~');
    expect(shown(v)).not.toContain('\\');
    focusAt(v, at(doc, 'it'));
    expect(shown(v)).toBe('Run npm ci then drop it * now');
    focusAt(v, at(doc, '\\*', 1));
    expect(shown(v)).toContain('\\*');
    v.destroy();
  });
  it('nothing reveals while the editor is not focused', () => {
    const v = make(LINE);
    v.dispatch({ selection: { anchor: at(LINE, 'bold', 2) } });
    expect(shown(v)).not.toContain('**');
    v.destroy();
  });
  it('block markers still reveal for the whole line', () => {
    const doc = '## Head **bold**\n\n- item **bold**\n\n> quote **bold**';
    const v = make(doc);
    focusAt(v, at(doc, 'Head', 1));
    expect(v.contentDOM.querySelector('.cm-md-mark-heading')?.textContent).toBe('##');
    expect(shown(v)).not.toContain('**');
    focusAt(v, at(doc, 'item', 1));
    expect(v.contentDOM.querySelector('.cm-md-bullet-source')?.textContent).toBe('-');
    expect(shown(v)).not.toContain('**');
    focusAt(v, at(doc, 'quote', 1));
    expect(v.contentDOM.querySelector('.cm-md-mark-quote')?.textContent).toBe('>');
    expect(shown(v)).not.toContain('**');
    v.destroy();
  });
  it('the caret walks into revealed marks one character at a time', () => {
    const doc = 'ab **cd** ef';
    const v = make(doc);
    focusAt(v, 2);
    const right: number[] = [];
    for (let i = 0; i < 9; i++) {
      cursorCharRight(v);
      right.push(v.state.selection.main.head);
    }
    expect(right).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11]);
    const left: number[] = [];
    for (let i = 0; i < 9; i++) {
      cursorCharLeft(v);
      left.push(v.state.selection.main.head);
    }
    expect(left).toEqual([10, 9, 8, 7, 6, 5, 4, 3, 2]);
    v.destroy();
  });
});

describe('caretOffSpans', () => {
  const pos = (text: string) => {
    const state = EditorState.create({
      doc: text,
      extensions: [markdown({ base: markdownLanguage })],
    });
    return caretOffSpans(state, state.doc.line(1));
  };
  it('keeps the line start when it touches no span', () => {
    expect(pos('Plain then **bold**')).toBe(0);
    // The list marker comes first: the bold starts after it.
    expect(pos('- **Bold** item')).toBe(0);
  });
  it('moves past a span the line opens with', () => {
    expect(pos('**Bold** start')).toBe('**Bold** '.length);
    expect(pos('[a link](https://x.test) and more')).toBe('[a link](https://x.test) '.length);
  });
  it('moves past spans that follow each other', () => {
    expect(pos('**a** _b_ c')).toBe('**a** _b_ '.length);
  });
  it('gives up on a line that is all span', () => {
    expect(pos('**Only bold**')).toBeNull();
    expect(pos('**Bold**.')).toBeNull();
  });
});
