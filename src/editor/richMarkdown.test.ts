// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { EditorState, Text } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { cursorCharLeft, cursorCharRight } from '@codemirror/commands';
import {
  richMarkdown,
  setFocus,
  frontmatterLines,
  caretOffSpans,
  setRevealFreeze,
  revealField,
  revealedSpans,
  INLINE_SPANS,
  inlineMarkSpan,
} from './richMarkdown';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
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

describe('a revealed span holds still while it is typed beside or dragged over', () => {
  const shown = (v: EditorView) => v.contentDOM.textContent ?? '';
  const type = (v: EditorView, text: string, userEvent = 'input.type') => {
    const at = v.state.selection.main.head;
    v.dispatch({
      changes: { from: at, insert: text },
      selection: { anchor: at + text.length },
      userEvent,
    });
  };

  it('typing right after a closing mark keeps the marks shown until the caret moves', () => {
    const doc = 'Say **bold** then more';
    const v = make(doc);
    const end = doc.indexOf('** then') + 2;
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: end } });
    expect(shown(v)).toContain('**bold**');
    type(v, 'X');
    type(v, 'Y');
    expect(shown(v)).toContain('**bold**XY');
    // Backspace is an edit too.
    v.dispatch({
      changes: { from: end + 1, to: end + 2 },
      selection: { anchor: end + 1 },
      userEvent: 'delete.backward',
    });
    expect(shown(v)).toContain('**bold**X');
    // An arrow key lets go: the caret no longer touches the span.
    cursorCharRight(v);
    expect(shown(v)).not.toContain('**');
    expect(shown(v)).toContain('Say boldX then');
    v.destroy();
  });
  it('a click elsewhere after typing hides the marks', () => {
    const doc = 'Say **bold** then more';
    const v = make(doc);
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: doc.indexOf('** then') + 2 } });
    type(v, 'X');
    v.dispatch({ selection: { anchor: 1 }, userEvent: 'select.pointer' });
    expect(shown(v)).not.toContain('**');
    v.destroy();
  });
  it('Enter after the span lets go of it on the new line', () => {
    const doc = 'Say **bold**';
    const v = make(doc);
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: doc.length } });
    type(v, '\n\nNext');
    expect(shown(v)).not.toContain('**');
    v.destroy();
  });
  it('an input method composition keeps the reveal, selection moves included', () => {
    const doc = 'Say **bold** then more';
    const v = make(doc);
    const end = doc.indexOf('** then') + 2;
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: end } });
    v.dispatch({ effects: setRevealFreeze.of({ compose: true }) });
    type(v, 'k', 'input.type.compose');
    v.dispatch({ selection: { anchor: end + 1 }, userEvent: 'select' });
    expect(shown(v)).toContain('**bold**k');
    v.dispatch({ effects: setRevealFreeze.of({ compose: false }) });
    // The composed text is typing: it stays shown until the caret moves.
    expect(shown(v)).toContain('**bold**k');
    cursorCharRight(v);
    expect(shown(v)).not.toContain('**');
    v.destroy();
  });
  it('a mouse selection shows nothing new until the button is released', () => {
    const doc = 'Start [a link](https://example.test/long/path) and end';
    const v = make(doc);
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: 2 } });
    v.dispatch({ effects: setRevealFreeze.of({ drag: true }) });
    v.dispatch({
      selection: { anchor: 2, head: doc.indexOf('end') },
      userEvent: 'select.pointer',
    });
    expect(shown(v)).not.toContain('https://example.test');
    v.dispatch({ effects: setRevealFreeze.of({ drag: false }) });
    expect(shown(v)).toContain('[a link](https://example.test/long/path)');
    v.destroy();
  });
  it('a span revealed when the drag began stays revealed through it', () => {
    const doc = 'Start **bold** and [a link](https://example.test) end';
    const v = make(doc);
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: doc.indexOf('bold') + 1 } });
    v.dispatch({ effects: setRevealFreeze.of({ drag: true }) });
    v.dispatch({ selection: { anchor: 1 }, userEvent: 'select.pointer' });
    expect(shown(v)).toContain('**bold**');
    v.dispatch({ effects: setRevealFreeze.of({ drag: false }) });
    expect(shown(v)).not.toContain('**');
    v.destroy();
  });
  it('keyboard selection reveals as it goes', () => {
    const doc = 'Start [a link](https://example.test) end';
    const v = make(doc);
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: 2 } });
    v.dispatch({ selection: { anchor: 2, head: doc.indexOf('a link') + 1 }, userEvent: 'select' });
    expect(shown(v)).toContain('https://example.test');
    v.destroy();
  });
});

describe('a mouse selection whose release never arrives', () => {
  const DOC = 'Say **bold** then more';
  const END = DOC.indexOf('** then') + 2;
  // Frozen while the caret was in plain text, then moved (by the pointer)
  // to just after the closing marks, which stay hidden while frozen.
  const stuck = () => {
    const v = make(DOC);
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: 1 } });
    v.dispatch({ effects: setRevealFreeze.of({ drag: true }) });
    v.dispatch({ selection: { anchor: END }, userEvent: 'select.pointer' });
    expect(v.contentDOM.textContent).not.toContain('**');
    return v;
  };
  const released = (v: EditorView) => {
    expect(v.state.field(revealField).drag).toBe(false);
    expect(v.contentDOM.textContent).toContain('**bold**');
  };

  for (const type of ['dragstart', 'dragend', 'drop', 'pointercancel', 'contextmenu']) {
    it(`ends on ${type}`, () => {
      const v = stuck();
      v.contentDOM.dispatchEvent(new Event(type, { bubbles: true, cancelable: true }));
      released(v);
      v.destroy();
    });
  }
  it('ends on a key, before the key acts', () => {
    const v = stuck();
    v.contentDOM.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Shift', bubbles: true, cancelable: true }),
    );
    released(v);
    v.destroy();
  });
  it('ends on a selection the keyboard moves', () => {
    const v = stuck();
    v.dispatch({ selection: { anchor: END }, userEvent: 'select' });
    released(v);
    v.destroy();
  });
  it('ends on an edit', () => {
    const v = stuck();
    v.dispatch({
      changes: { from: END, insert: 'X' },
      selection: { anchor: END + 1 },
      userEvent: 'input.type',
    });
    expect(v.state.field(revealField).drag).toBe(false);
    v.destroy();
  });
  it('ends on the mouse button coming up', () => {
    const v = make(DOC);
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: 1 } });
    v.contentDOM.dispatchEvent(new MouseEvent('mousedown', { button: 0, bubbles: true }));
    expect(v.state.field(revealField).drag).toBe(true);
    v.dispatch({ selection: { anchor: END }, userEvent: 'select.pointer' });
    window.dispatchEvent(new MouseEvent('mouseup', { button: 0 }));
    released(v);
    v.destroy();
  });
});

describe('the reveal reads the tree the decorations are drawn from', () => {
  it('reveals a span past the end of the stored parse in a large file', () => {
    const doc =
      'A plain paragraph of words.\n\n'.repeat(20000) + 'Last line with **end bold** here.';
    const at = doc.indexOf('end bold') + 2;
    const state = EditorState.create({
      doc,
      selection: { anchor: at },
      extensions: [markdown({ base: markdownLanguage }), richMarkdown()],
    }).update({ effects: setFocus.of(true) }).state;
    // The stored tree stops short of the end, as right after a load.
    expect(syntaxTree(state).length).toBeLessThan(doc.length);
    const start = doc.indexOf('**end');
    expect(revealedSpans(state)).toContainEqual({ from: start, to: start + '**end bold**'.length });
  });
});

describe('the spans the caret rules know', () => {
  const RICH = [
    '*em* **strong** ~~gone~~ `code` [inline](https://a.test "T") [full][ref] [collapsed][]',
    '![img](https://i.test "I") <https://auto.test> https://bare.test \\* x^sup^ ~sub~',
    '[**bold** in a link](https://n.test) and *emphasis with `code` inside*',
    '',
    '[ref]: https://r.test "Ref title"',
    '[collapsed]: <https://c.test>',
  ].join('\n');

  it('include every span a hidden mark belongs to', () => {
    const state = EditorState.create({
      doc: RICH,
      extensions: [markdown({ base: markdownLanguage })],
    });
    const tree = ensureSyntaxTree(state, RICH.length, 5000)!;
    const missing = new Set<string>();
    let marks = 0;
    tree.iterate({
      enter: (n) => {
        const span = inlineMarkSpan(n.node);
        if (!span) return;
        marks++;
        if (!INLINE_SPANS.has(span.name)) missing.add(`${n.name} in ${span.name}`);
      },
    });
    expect(marks).toBeGreaterThan(20);
    expect([...missing]).toEqual([]);
  });
  it("a reference definition's syntax reveals while the caret is on it", () => {
    const doc = 'Text [ref] here.\n\n[ref]: https://r.test "Ref title"';
    const v = make(doc);
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: 1 } });
    expect(v.contentDOM.textContent).not.toContain('Ref title');
    v.dispatch({ selection: { anchor: doc.indexOf('https') + 2 } });
    expect(v.contentDOM.textContent).toContain('"Ref title"');
    const line = v.state.doc.line(3);
    expect(caretOffSpans(v.state, line)).toBeNull();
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
  it('starts the search where it is told to', () => {
    const state = EditorState.create({
      doc: '- **Bold** item',
      extensions: [markdown({ base: markdownLanguage })],
    });
    const line = state.doc.line(1);
    // From the text's start, past the list marker: past the bold.
    expect(caretOffSpans(state, line, 2)).toBe('- **Bold** '.length);
  });
  it('gives up on a line that is all span', () => {
    expect(pos('**Only bold**')).toBeNull();
    expect(pos('**Bold**.')).toBeNull();
  });
});
