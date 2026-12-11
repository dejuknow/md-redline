// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { EditorState, StateEffect, Text } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { cursorCharLeft, cursorCharRight, deleteCharForward } from '@codemirror/commands';
import {
  richMarkdown,
  setFocus,
  frontmatterLines,
  caretOffSpans,
  setRevealFreeze,
  revealField,
  revealedSpans,
  quietReveal,
  visibleTextStart,
  INLINE_SPANS,
  inlineMarkSpan,
  markOpenLine,
  openLineField,
} from './richMarkdown';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';

// jsdom's Range has no geometry, which CodeMirror's mouse handling and line
// measuring ask for; zero-size rects instead of uncaught errors (the same
// stubs as LiveEditor.test.tsx).
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
}
if (!Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = () =>
    ({
      x: 0,
      y: 0,
      width: 0,
      height: 0,
      top: 0,
      right: 0,
      bottom: 0,
      left: 0,
      toJSON: () => {},
    }) as DOMRect;
}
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
    // The decorations' parse reaches the end (pushed here with a generous
    // budget, so the test does not depend on the 100ms one under load), while
    // the stored tree stops short of it, as right after a load.
    expect(ensureSyntaxTree(state, doc.length, 10_000)?.length).toBe(doc.length);
    expect(syntaxTree(state).length).toBeLessThan(doc.length);
    const start = doc.indexOf('**end');
    expect([...revealedSpans(state).values()]).toContainEqual({
      name: 'StrongEmphasis',
      from: start,
      to: start + '**end bold**'.length,
    });
  });
});

describe('the reveal against markers, lost events, syncs and scale', () => {
  const MARKER =
    '<!-- @comment{"id":"c1","text":"Note","author":"Reviewer","timestamp":"2026-01-01T00:00:00.000Z","anchor":"then plain"} -->';
  const shown = (v: EditorView) => v.contentDOM.textContent ?? '';
  const flush = () => new Promise<void>((r) => queueMicrotask(r));

  it('caretOffSpans steps over a review marker after a span (handle and entry)', () => {
    const doc = `- **Bold**${MARKER}, then plain text`;
    const state = EditorState.create({ doc, extensions: [markdown({ base: markdownLanguage })] });
    const line = state.doc.line(1);
    const after = doc.indexOf(', then');
    // The line handle searches from the text's start, past the list marker.
    expect(caretOffSpans(state, line, 2)).toBe(after);
    // The entry caret searches from the line's start.
    const bare = `**Bold**${MARKER}, then plain text`;
    const s2 = EditorState.create({
      doc: bare,
      extensions: [markdown({ base: markdownLanguage })],
    });
    expect(caretOffSpans(s2, s2.doc.line(1))).toBe(bare.indexOf(', then'));
    // Other atomic ranges the view supplies are stepped over too.
    expect(
      caretOffSpans(s2, s2.doc.line(1), 0, [{ from: 9, to: bare.indexOf(', then') + 2 }]),
    ).toBe(bare.indexOf(', then') + 2);
  });

  it('a composition with no compositionend ends on the next selection move', async () => {
    const doc = 'Say **bold** then more';
    const v = make(doc);
    const end = doc.indexOf('** then') + 2;
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: end } });
    v.dispatch({
      changes: { from: end, insert: 'k' },
      selection: { anchor: end + 1 },
      userEvent: 'input.type.compose',
    });
    expect(v.state.field(revealField).compose).toBe(true);
    expect(shown(v)).toContain('**bold**k');
    // No compositionend ever comes; the view is not composing.
    v.dispatch({ selection: { anchor: 1 }, userEvent: 'select' });
    await flush();
    expect(v.state.field(revealField).compose).toBe(false);
    expect(shown(v)).not.toContain('**');
    v.destroy();
  });

  it('focus moving ends a composition freeze', () => {
    const doc = 'Say **bold** then more';
    const v = make(doc);
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: 1 } });
    v.dispatch({ effects: setRevealFreeze.of({ compose: true }) });
    v.dispatch({ effects: setFocus.of(false) });
    expect(v.state.field(revealField).compose).toBe(false);
    v.destroy();
  });

  it('select-all over thousands of spans stays linear', () => {
    const doc = Array.from(
      { length: 5000 },
      (_, i) => `Line ${i} has **a** and *b* and \`c\` and [d](https://x.test/${i}).`,
    ).join('\n\n');
    const v = make(doc);
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: 0 } });
    const t0 = performance.now();
    v.dispatch({ selection: { anchor: 0, head: doc.length }, userEvent: 'select' });
    const took = performance.now() - t0;
    expect(revealedSpans(v.state).size).toBe(20000);
    // Linear takes tens of milliseconds here; the old pairwise scans took
    // seconds.
    expect(took).toBeLessThan(1000);
    v.destroy();
  });

  it('a sync that puts a line break before the caret drops the pin', () => {
    const doc = 'Say **bold** then more';
    const v = make(doc);
    const end = doc.indexOf('** then') + 2;
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: end } });
    v.dispatch({
      changes: { from: end, insert: 'X' },
      selection: { anchor: end + 1 },
      userEvent: 'input.type',
    });
    expect(shown(v)).toContain('**bold**X');
    // Like an external sync: no user event, no selection of its own.
    v.dispatch({ changes: { from: end, insert: '\n' } });
    expect(v.state.doc.lineAt(v.state.selection.main.head).number).toBe(2);
    expect(v.state.field(revealField).pinned).toBeNull();
    expect(shown(v)).not.toContain('**');
    v.destroy();
  });

  it('a sync that rewrites a pinned span drops the pin', () => {
    const doc = 'Say **bold** then more';
    const v = make(doc);
    const end = doc.indexOf('** then') + 2;
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: end } });
    v.dispatch({
      changes: { from: end, insert: 'X' },
      selection: { anchor: end + 1 },
      userEvent: 'input.type',
    });
    v.dispatch({
      changes: { from: doc.indexOf('bold'), to: doc.indexOf('bold') + 4, insert: 'heavy' },
    });
    expect(v.state.field(revealField).pinned).toBeNull();
    v.destroy();
  });

  it('the entry caret starts quiet: nothing inline reveals until the reader moves or types', () => {
    const doc = '[a link](https://example.test/a/long/path)';
    const v = make(doc);
    v.dispatch({ selection: { anchor: 0 }, effects: quietReveal() });
    v.dispatch({ effects: setFocus.of(true) });
    expect(shown(v)).toBe('a link');
    cursorCharRight(v);
    expect(shown(v)).toContain('https://example.test');
    v.destroy();
  });

  it('repeated presses with no release keep one listener set, and destroy removes it', () => {
    const added: string[] = [];
    const removed: string[] = [];
    const add = window.addEventListener.bind(window);
    const remove = window.removeEventListener.bind(window);
    window.addEventListener = ((type: string, ...rest: unknown[]) => {
      added.push(type);
      return (add as (...a: unknown[]) => void)(type, ...rest);
    }) as typeof window.addEventListener;
    window.removeEventListener = ((type: string, ...rest: unknown[]) => {
      removed.push(type);
      return (remove as (...a: unknown[]) => void)(type, ...rest);
    }) as typeof window.removeEventListener;
    try {
      const v = make('Say **bold** then more');
      v.dispatch({ effects: setFocus.of(true), selection: { anchor: 1 } });
      for (let i = 0; i < 3; i++)
        v.contentDOM.dispatchEvent(new MouseEvent('mousedown', { button: 0, bubbles: true }));
      expect(added.filter((t) => t === 'mouseup')).toHaveLength(1);
      expect(added.filter((t) => t === 'mousemove')).toHaveLength(1);
      v.destroy();
      expect(removed.filter((t) => t === 'mouseup')).toHaveLength(1);
      expect(removed.filter((t) => t === 'mousemove')).toHaveLength(1);
    } finally {
      window.addEventListener = add;
      window.removeEventListener = remove;
    }
  });

  it('a move with no button held ends a press whose release was lost', () => {
    const v = make('Say **bold** then more');
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: 1 } });
    v.contentDOM.dispatchEvent(new MouseEvent('mousedown', { button: 0, bubbles: true }));
    expect(v.state.field(revealField).drag).toBe(true);
    window.dispatchEvent(new MouseEvent('mousemove', { buttons: 0 }));
    expect(v.state.field(revealField).drag).toBe(false);
    v.destroy();
  });
});

describe('the reveal at the edges of quiet entry, composition and drags', () => {
  const shown = (v: EditorView) => v.contentDOM.textContent ?? '';
  const key = (v: EditorView, k: string) =>
    v.contentDOM.dispatchEvent(
      new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }),
    );
  const flush = () => new Promise<void>((r) => queueMicrotask(r));
  const compose = (v: EditorView, from: number, to: number, insert: string) =>
    v.dispatch({
      changes: { from, to, insert },
      selection: { anchor: from + insert.length },
      userEvent: 'input.type.compose',
    });

  it('a fallback caret goes on visible text, past hidden opening marks', () => {
    const at = (doc: string) => {
      const state = EditorState.create({ doc, extensions: [markdown({ base: markdownLanguage })] });
      return visibleTextStart(state, state.doc.line(1));
    };
    expect(at('[a link](https://example.test)')).toBe(1);
    expect(at('**Bold**')).toBe(2);
    expect(at('[**bold** link](https://example.test)')).toBe(3);
    expect(at('\\*escaped')).toBe(1);
    expect(at('Plain [a link](https://example.test)')).toBe(0);
  });

  it('quiet entry and the first key: deletions never take hidden syntax', () => {
    const doc = '[a link](https://example.test)';
    const enter = () => {
      const v = make(doc);
      v.dispatch({ selection: { anchor: 1 }, effects: quietReveal() });
      v.dispatch({ effects: setFocus.of(true) });
      expect(shown(v)).toBe('a link');
      return v;
    };
    // Backspace would take the hidden `[`: the key only reveals it.
    let v = enter();
    const bs = new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true });
    v.contentDOM.dispatchEvent(bs);
    expect(bs.defaultPrevented).toBe(true);
    expect(v.state.doc.toString()).toBe(doc);
    expect(shown(v)).toBe(doc);
    v.destroy();
    // Delete takes the visible `a`; its own edit ends quiet. (This editor
    // has no default keymap, so the command is run by hand.)
    v = enter();
    key(v, 'Delete');
    deleteCharForward(v);
    expect(v.state.doc.toString()).toBe('[ link](https://example.test)');
    expect(v.state.field(revealField).quiet).toBe(false);
    expect(shown(v)).toBe('[ link](https://example.test)');
    v.destroy();
    // Any other key ends quiet before it acts.
    v = enter();
    key(v, 'Shift');
    expect(v.state.field(revealField).quiet).toBe(false);
    expect(shown(v)).toBe(doc);
    v.destroy();
  });

  it('an input method replacing its candidate inside a revealed span keeps it revealed', () => {
    const doc = 'Say **bold** more';
    const v = make(doc);
    const at = doc.indexOf('ld');
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: at } });
    expect(shown(v)).toContain('**bold**');
    compose(v, at, at, 'k');
    compose(v, at, at + 1, 'ka');
    compose(v, at, at + 2, 'kan');
    expect(v.state.field(revealField).compose).toBe(true);
    expect(shown(v)).toContain('**bokanld**');
    v.destroy();
  });

  it("a stale composition's reset leaves a drag's held spans alone", () => {
    const doc = 'Say **bold** more';
    const v = make(doc);
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: doc.indexOf('old') } });
    v.dispatch({ effects: setRevealFreeze.of({ compose: true }) });
    v.dispatch({ effects: setRevealFreeze.of({ drag: true }) });
    v.dispatch({ effects: setRevealFreeze.of({ compose: false, reset: true }) });
    expect(v.state.field(revealField).pinned).not.toBeNull();
    expect(shown(v)).toContain('**bold**');
    v.destroy();
  });

  it('a click ends a composition even while the view still reports composing', async () => {
    const doc = 'Say **bold** more';
    const v = make(doc);
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: doc.indexOf('old') } });
    compose(v, doc.indexOf('old'), doc.indexOf('old'), 'k');
    expect(v.state.field(revealField).compose).toBe(true);
    v.dispatch({ selection: { anchor: 1 }, userEvent: 'select.pointer' });
    // Synchronously, from the transaction alone.
    expect(v.state.field(revealField).compose).toBe(false);
    await flush();
    expect(shown(v)).not.toContain('**');
    v.destroy();
  });

  it('a drag ended by a keyboard selection removes its window listeners', () => {
    const removed: string[] = [];
    const remove = window.removeEventListener.bind(window);
    window.removeEventListener = ((type: string, ...rest: unknown[]) => {
      removed.push(type);
      return (remove as (...a: unknown[]) => void)(type, ...rest);
    }) as typeof window.removeEventListener;
    try {
      const v = make('Say **bold** more');
      v.dispatch({ effects: setFocus.of(true), selection: { anchor: 1 } });
      v.contentDOM.dispatchEvent(new MouseEvent('mousedown', { button: 0, bubbles: true }));
      expect(v.state.field(revealField).drag).toBe(true);
      v.dispatch({ selection: { anchor: 2 }, userEvent: 'select' });
      expect(v.state.field(revealField).drag).toBe(false);
      expect(removed.filter((t) => t === 'mouseup')).toHaveLength(1);
      v.destroy();
      // Nothing left to remove on destroy.
      expect(removed.filter((t) => t === 'mouseup')).toHaveLength(1);
    } finally {
      window.removeEventListener = remove;
    }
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
describe('HTML comments', () => {
  const classed = (v: EditorView, cls: string) =>
    [...v.contentDOM.querySelectorAll(`.cm-line.${cls}`)].map((l) => l.textContent);

  it('classes the lines of a comment that is a block of its own', () => {
    const v = make('One\n\n<!-- note -->\n\n<!--\nfirst\n\nsecond\n-->\n\nTwo');
    expect(classed(v, 'cm-md-html-comment')).toEqual([
      '<!-- note -->',
      '<!--',
      'first',
      '',
      'second',
      '-->',
    ]);
    // A blank line inside a comment is its text, not the space between blocks.
    expect(classed(v, 'cm-md-blank')).toHaveLength(3);
    expect(classed(v, 'cm-md-html-comment-pre')).toHaveLength(5);
    v.destroy();
  });

  it('styles only the run of a comment beside text or inside a container', () => {
    const v = make('Text <!-- inline --> here.\n\n> <!-- quoted -->\n\n<!-- a --> trailing');
    expect(classed(v, 'cm-md-html-comment')).toEqual([]);
    const runs = [...v.contentDOM.querySelectorAll('.cm-md-html-comment-text')];
    expect(runs.map((r) => r.textContent)).toEqual([
      '<!-- inline -->',
      '<!-- quoted -->',
      '<!-- a -->',
    ]);
    // `trailing` is not among the runs: it keeps the paragraph's own style.
    v.destroy();
  });

  it('marks each comment on a line, and not the text around them', () => {
    const marker =
      '<!-- @comment{"id":"a","text":"t","author":"A","timestamp":"2026-01-01T00:00:00.000Z","anchor":"x"} -->';
    const v = make(`<!-- a --> between <!-- b --> trailing\n\n${marker}<!-- c --> after`);
    const runs = [...v.contentDOM.querySelectorAll('.cm-md-html-comment-text')];
    expect(runs.map((r) => r.textContent)).toEqual(['<!-- a -->', '<!-- b -->', '<!-- c -->']);
    v.destroy();
  });

  it('leaves a comment in a table row as source, like the row', () => {
    const v = make('Text\n\n| a <!-- note --> | b |\n|---|---|\n| c | d |\n');
    // A cell holding HTML opens the table to its source, where a second
    // 0.875em on the comment would put the pipes out of line.
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: 8, head: 12 } });
    expect(v.contentDOM.querySelectorAll('.cm-md-source').length).toBeGreaterThan(0);
    expect(v.contentDOM.querySelector('.cm-md-html-comment-text')).toBeNull();
    expect(v.contentDOM.querySelector('.cm-md-html-comment')).toBeNull();
    v.destroy();
  });

  it('leaves review markers alone', () => {
    const marker =
      '<!-- @comment{"id":"a","text":"t","author":"A","timestamp":"2026-01-01T00:00:00.000Z","anchor":"Two"} -->';
    const v = make(`One\n\n${marker}\nTwo ${marker}end\n\n${marker}<!-- note -->`);
    expect(classed(v, 'cm-md-html-comment')).toHaveLength(1);
    expect(v.contentDOM.querySelector('.cm-md-html-comment-text')).toBeNull();
    v.destroy();
  });
});

describe('blank lines in a quote', () => {
  const gaps = (doc: string) => {
    const v = make(doc);
    const count = v.contentDOM.querySelectorAll('.cm-md-quote-gap').length;
    v.destroy();
    return count;
  };

  it('are paragraph margins between two paragraphs', () => {
    expect(gaps('> a\n>\n> b\n>\n> c')).toBe(2);
    expect(gaps('> a\n>\n> <!-- note -->')).toBe(1);
    expect(gaps('> > a\n> >\n> > b')).toBe(1);
  });

  it('stay full lines beside a block that is only a review marker', () => {
    const marker =
      '<!-- @comment{"id":"a","text":"t","author":"A","timestamp":"2026-01-01T00:00:00.000Z","anchor":"a"} -->';
    expect(gaps(`> a\n>\n> ${marker}`)).toBe(0);
    expect(gaps(`> ${marker}\n>\n> a`)).toBe(0);
    expect(gaps(`> a\n>\n> ${marker}\n>\n> b`)).toBe(0);
  });

  it('stay full lines beside anything else', () => {
    expect(gaps('> ```\n> a\n>\n> b\n> ```')).toBe(0);
    expect(gaps('> a\n>\n> - item')).toBe(0);
    expect(gaps('> a\n>')).toBe(0);
  });
});

describe('quote glyphs', () => {
  const glyphs = (doc: string) => {
    const v = make(doc);
    const text = (cls: string) =>
      [...v.contentDOM.querySelectorAll(`.${cls}`)].map((e) => e.textContent);
    const out = { open: text('cm-md-quote-open'), close: text('cm-md-quote-close') };
    v.destroy();
    return out;
  };

  it('go to the first and last paragraph of a quote, as the reading view selects them', () => {
    expect(glyphs('> <!-- a -->\n>\n> first\n>\n> last\n>\n> <!-- b -->')).toEqual({
      open: ['first'],
      close: ['last'],
    });
    // Past a list, and past a fenced block.
    expect(glyphs('> <!-- note -->\n>\n> - Item\n>\n> Alpha')).toEqual({
      open: ['Alpha'],
      close: ['Alpha'],
    });
    expect(glyphs('> ```\n> code\n> ```\n>\n> Alpha\n>\n> ```\n> more\n> ```')).toEqual({
      open: ['Alpha'],
      close: ['Alpha'],
    });
  });

  it('are left off a quote with no paragraph, and off a comment', () => {
    expect(glyphs('> <!-- a -->\n>\n> - item')).toEqual({ open: [], close: [] });
    expect(glyphs('> - item\n>\n> <!-- a -->')).toEqual({ open: [], close: [] });
  });
});

describe('a line opened in a quote', () => {
  const gaps = (doc: string, caretLine: number, opened: boolean) => {
    const v = make(doc);
    v.dispatch({ effects: StateEffect.appendConfig.of(openLineField) });
    const line = v.state.doc.line(caretLine);
    v.dispatch({
      effects: [setFocus.of(true), ...(opened ? [markOpenLine.of({ afterBreak: false })] : [])],
      selection: { anchor: line.to },
    });
    const out = [...v.contentDOM.querySelectorAll('.cm-md-quote-gap')].length;
    v.destroy();
    return out;
  };

  it('counts as the paragraph it becomes, so the line before it is already a margin', () => {
    // Enter at the end of a quote's last paragraph.
    const doc = '> Alpha\n>\n> \n\nAfter';
    expect(gaps(doc, 3, true)).toBe(1);
    expect(gaps(doc, 3, false)).toBe(0);
  });

  it('between two paragraphs, leaves the opened line itself a full line', () => {
    expect(gaps('> a\n>\n> \n>\n> b', 3, true)).toBe(2);
  });
});
