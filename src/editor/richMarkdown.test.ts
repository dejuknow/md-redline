// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { Compartment, EditorState, StateEffect, Text, type Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import { Tree } from '@lezer/common';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { cursorCharLeft, cursorCharRight, deleteCharForward } from '@codemirror/commands';
import {
  richMarkdown,
  setFocus,
  frontmatterLines,
  isFenceLine,
  listSpacing,
  buildRichDecorations,
  markOpenLine,
  openLineField,
  caretOffSpans,
  setRevealFreeze,
  revealField,
  revealedSpans,
  quietReveal,
  visibleTextStart,
  INLINE_SPANS,
  inlineMarkSpan,
} from './richMarkdown';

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
import { searchConfig, searchExtension } from './search';
import { keepMarkerLinesInParagraphs } from './softBreaks';
import { getVisibleTextContent } from '../lib/visible-text';
import { parseComments } from '../lib/comment-parser';
import { renderMarkdown } from '../markdown/pipeline';

function make(doc: string, support: Extension = markdown({ base: markdownLanguage })) {
  return new EditorView({
    state: EditorState.create({
      doc,
      extensions: [openLineField, support, commentLayer(), blockWidgets(), richMarkdown()],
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
  it('draws frontmatter as the reading view box, its fences shown only from inside', () => {
    const v = make('---\ntitle: x\n---\n\n# Title');
    const line = (n: number) => v.contentDOM.querySelectorAll<HTMLElement>('.cm-line')[n];
    const shown = () => !line(0).classList.contains('cm-md-frontmatter-fence-hidden');
    expect(line(1).querySelector('.cm-md-frontmatter-key')?.textContent).toBe('title');
    expect(line(3).style.getPropertyValue('--mdr-gap')).toContain('--mdr-space-frontmatter');
    expect(shown()).toBe(false);
    // Not for the caret edit mode opens with, only once the reader moves it.
    v.dispatch({
      effects: [setFocus.of(true), quietReveal()],
      selection: { anchor: 5 },
    });
    expect(shown()).toBe(false);
    v.dispatch({ selection: { anchor: 6 }, userEvent: 'select' });
    expect(shown()).toBe(true);
    v.dispatch({ selection: { anchor: v.state.doc.length }, userEvent: 'select' });
    expect(shown()).toBe(false);
    v.destroy();
  });
  it('keeps room below frontmatter with no blank line after it', () => {
    const v = make('---\ntitle: x\n---\ntext');
    const close = v.contentDOM.querySelector<HTMLElement>('.cm-md-frontmatter-close');
    expect(close?.style.getPropertyValue('--mdr-frontmatter-gap')).toContain(
      '--mdr-space-frontmatter',
    );
    v.destroy();
  });
  it('shows an empty frontmatter block as source, as the reading view draws nothing', () => {
    const v = make('---\n---\n\n# Title');
    expect(v.contentDOM.querySelectorAll('.cm-md-frontmatter-source')).toHaveLength(2);
    expect(v.contentDOM.querySelector('.cm-md-frontmatter')).toBeNull();
    v.destroy();
  });
  it('keeps code fences hidden for the caret edit mode opens with', () => {
    const v = make('```\ncode\n```');
    const hidden = () => v.contentDOM.querySelectorAll('.cm-md-fence-hidden').length;
    v.dispatch({ effects: [setFocus.of(true), quietReveal()], selection: { anchor: 5 } });
    expect(hidden()).toBe(2);
    v.dispatch({ selection: { anchor: 6 }, userEvent: 'select' });
    expect(hidden()).toBe(0);
    v.destroy();
  });
  it('knows a fence line from any other', () => {
    const v = make('---\na: b\n---\n\n- ```js\n  x\n  ```\n\nA `chip`.\n\n> ~~~\n> y\n> ~~~');
    const fences = [];
    for (let n = 1; n <= v.state.doc.lines; n++)
      if (isFenceLine(v.state, v.state.doc.line(n))) fences.push(n);
    expect(fences).toEqual([1, 3, 5, 7, 11, 13]);
    v.destroy();
  });
  it('leaves a fence left open without a closing line', () => {
    const v = make('```\none\ntwo');
    expect(v.contentDOM.querySelectorAll('.cm-md-fence-hidden')).toHaveLength(1);
    const code = [...v.contentDOM.querySelectorAll('.cm-md-code-scroll > .cm-line')];
    expect(code.map((l) => l.classList.contains('cm-md-code-unclosed'))).toEqual([false, true]);
    v.destroy();
  });
  it('wraps a code block with a line too long for CodeMirror to keep whole', () => {
    const v = make(`\`\`\`\nshort\n${'x '.repeat(10_000)}\n\`\`\``);
    expect(v.contentDOM.querySelector('.cm-md-code-scroll')).toBeNull();
    v.destroy();
  });
  it('puts every line of a fence in a list item in its scroll box', () => {
    const v = make('- item\n\n  ```js\n  one\n  two\n\n  three\n  ```');
    const box = v.contentDOM.querySelector('.cm-md-code-scroll')!;
    expect([...box.children].map((l) => l.textContent!.trim())).toEqual([
      'one',
      'two',
      '',
      'three',
    ]);
    v.destroy();
  });
  it("sets a code block's width on its lines, so it outlives its longest line", () => {
    const v = make(`\`\`\`\n${'y'.repeat(100)}\nx\n\`\`\``);
    const lines = [...v.contentDOM.querySelectorAll<HTMLElement>('.cm-md-code-scroll > .cm-line')];
    expect(lines.map((l) => l.style.getPropertyValue('--mdr-code-columns'))).toEqual(['96', '96']);
    v.destroy();
  });
  it('puts the code lines of a fence, not its fences, in one scroll box', () => {
    const v = make('```\none\ntwo\n```\n\n> ```\n> quoted\n> ```\n\n```\nthree\n```\n\n```\n```');
    const boxes = [...v.contentDOM.querySelectorAll('.cm-md-code-scroll')];
    expect(boxes.map((b) => [...b.children].map((l) => l.textContent))).toEqual([
      ['one', 'two'],
      ['quoted'],
      ['three'],
    ]);
    // A line typed at the end joins the box.
    v.dispatch({ changes: { from: 11, insert: '\nmore' } });
    expect(v.contentDOM.querySelector('.cm-md-code-scroll')?.children).toHaveLength(3);
    v.destroy();
  });
});

describe('editing block markers', () => {
  const press = (v: EditorView, key: string) =>
    v.contentDOM.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
    );
  it('Backspace at the indent of a heading or rule in a list takes it out of one item', () => {
    for (const [doc, at, line] of [
      ['- a\n  - b\n\n    ### H\n\n    c', '###', '  ### H'],
      ['- a\n  - b\n\n    ***\n\n    c', '***', '  ***'],
      ['1. a\n   - b\n\n     ### H', '###', '   ### H'],
      ['- a\n\n  ### H', '###', '### H'],
      ['> - a\n>   - b\n>\n>     ### H', '###', '>   ### H'],
    ]) {
      const v = make(doc);
      const from = doc.indexOf(at);
      v.dispatch({ selection: { anchor: from }, effects: setFocus.of(true) });
      const number = v.state.doc.lineAt(from).number;
      press(v, 'Backspace');
      expect(v.state.doc.line(number).text).toBe(line);
      expect(v.state.selection.main.head).toBe(v.state.doc.line(number).from + line.indexOf(at));
      v.destroy();
    }
  });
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

describe('list numbers', () => {
  const COMMENT =
    '<!-- @comment{"id":"c1","anchor":"x","text":"t","author":"A","timestamp":"2026-01-01T00:00:00Z"} -->';
  const drawn = (v: EditorView) =>
    [...v.contentDOM.querySelectorAll('.cm-md-num')].map((n) => n.textContent);
  const numbers = (doc: string) => {
    const v = make(doc);
    const out = drawn(v);
    v.destroy();
    return out;
  };

  it('counts up from the first number, whatever the file has', () => {
    expect(numbers('1. a\n3. b\n4. c')).toEqual(['1.', '2.', '3.']);
    expect(numbers('1. a\n1. b\n1. c')).toEqual(['1.', '2.', '3.']);
    expect(numbers('7. a\n7. b')).toEqual(['7.', '8.']);
    expect(numbers('0. a\n5. b')).toEqual(['0.', '1.']);
    expect(numbers('01. a\n02. b')).toEqual(['1.', '2.']);
    expect(numbers('1) a\n3) b')).toEqual(['1.', '2.']);
  });
  it('counts each list on its own: nested, quoted, or after other text', () => {
    expect(numbers('1. a\n   1. x\n   9. y\n5. b')).toEqual(['1.', '1.', '2.', '2.']);
    expect(numbers('> 1. a\n> 3. b')).toEqual(['1.', '2.']);
    expect(numbers('1. a\n3. b\n\nText\n\n5. c\n9. d')).toEqual(['1.', '2.', '5.', '6.']);
    expect(numbers('1. a\n3. b\n\n4) c')).toEqual(['1.', '2.', '4.']);
  });
  it('counts on past a comment marker on its own line', () => {
    expect(numbers(`1. a\n${COMMENT}\n3. b\n4. c`)).toEqual(['1.', '2.', '3.']);
  });
  it("shows the file's own number on the caret's line, as editable text", () => {
    const doc = '1. a\n3. b\n4. c';
    const v = make(doc);
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: doc.indexOf('b') } });
    expect(drawn(v)).toEqual(['1.', '3.', '3.']);
    v.dispatch({ changes: { from: 5, to: 6, insert: '2' } });
    expect(v.state.doc.line(2).text).toBe('2. b');
    v.dispatch({ selection: { anchor: 0 } });
    expect(drawn(v)).toEqual(['1.', '2.', '3.']);
    // Only the drawing changes: the last item's number is still the file's.
    expect(v.state.doc.line(3).text).toBe('4. c');
    v.destroy();
  });
});

describe('loose lists', () => {
  const spacing = (doc: string) => {
    const v = make(doc);
    const out = listSpacing(v.state);
    v.destroy();
    return out;
  };
  /** Each item's first line: whether its list is loose. */
  const looseness = (doc: string) =>
    Object.fromEntries([...spacing(doc).items].map(([line, item]) => [line, item.loose]));
  /** The line holding `text`, with its classes and inline style. */
  const lineOf = (v: EditorView, text: string) => {
    const line = [...v.contentDOM.querySelectorAll<HTMLElement>('.cm-line')].find((l) =>
      l.textContent?.includes(text),
    )!;
    return { classes: [...line.classList], style: line.getAttribute('style') ?? '' };
  };

  it('in a quote, a list is loose where remark takes a blank line below it for its own', () => {
    expect(looseness('> - a\n>\n> > quote')).toEqual({ 1: true });
    expect(looseness('> - a\n>\n> 1. b')).toEqual({ 1: true, 3: false });
    expect(looseness('> - a\n>   - b\n>\n> > quote')).toEqual({ 1: false, 2: true });
    expect(looseness('> - a\n>   - b\n>\n> - c')).toEqual({ 1: false, 2: false, 4: false });
    expect(looseness('> - a\n>\n> text')).toEqual({ 1: false });
    // Only in a quote.
    expect(looseness('- a\n\n> quote')).toEqual({ 1: false });
    expect(looseness('- a\n  - b\n\n- c')).toEqual({ 1: true, 2: false, 4: true });
  });
  it('a tight list stays tight', () => {
    expect(looseness('- a\n- b\n- c')).toEqual({ 1: false, 2: false, 3: false });
  });
  it('one blank line between two items makes every item loose', () => {
    expect(looseness('- a\n- b\n\n- c\n- d')).toEqual({ 1: true, 2: true, 4: true, 5: true });
  });
  it('a blank line between two blocks in one item makes the list loose', () => {
    expect(looseness('1. a\n\n   second\n2. b')).toEqual({ 1: true, 4: true });
    expect(spacing('1. a\n\n   second\n2. b').paraStarts).toEqual(new Map([[3, 1]]));
  });
  it('a blank line after the last item leaves the list tight', () => {
    expect(looseness('- a\n- b\n\nAfter')).toEqual({ 1: false, 2: false });
  });
  it('a nested list is loose or tight on its own', () => {
    // The blank line is between the nested items: the parent list stays tight.
    expect(looseness('- a\n  - x\n\n  - y\n- b')).toEqual({
      1: false,
      2: true,
      4: true,
      5: false,
    });
    // Between the parent's items, past a nested list: the nested one stays tight.
    expect(looseness('- a\n  - x\n\n- b')).toEqual({ 1: true, 2: false, 4: true });
  });
  it('the empty line Shift+Enter just opened in an item does not loosen its list', () => {
    const v = make('- one\n- two');
    v.dispatch({
      changes: { from: 5, insert: '  \n  ' },
      selection: { anchor: 10 },
      effects: [setFocus.of(true), markOpenLine.of({ afterBreak: true })],
    });
    expect([...listSpacing(v.state).items.values()].map((i) => i.loose)).toEqual([false, false]);
    v.destroy();
  });
  it("sets the line Shift+Enter opens in a loose item as the item's paragraph", () => {
    const v = make('- a\n\n- b');
    v.dispatch({
      changes: { from: 3, insert: '  \n  ' },
      selection: { anchor: 8 },
      effects: [setFocus.of(true), markOpenLine.of({ afterBreak: true })],
    });
    expect(listSpacing(v.state).looseText.has(2)).toBe(true);
    // Drawn at the paragraph's line height before the first keystroke, as
    // after it, so nothing below moves.
    const open = v.contentDOM.querySelectorAll<HTMLElement>('.cm-line')[1];
    expect([...open.classList]).toEqual(
      expect.arrayContaining(['cm-md-li-cont', 'cm-md-li-loose']),
    );
    v.destroy();
  });
  it('reuses the last result while only the caret moves', () => {
    const v = make('- a\n\n- b\n\nAfter');
    const first = listSpacing(v.state);
    expect(listSpacing(v.state)).toBe(first);
    v.dispatch({ selection: { anchor: 7 } });
    expect(listSpacing(v.state)).toBe(first);
    // An edit, or a line a key opens, works it out again.
    v.dispatch({ changes: { from: 3, insert: 'x' } });
    const edited = listSpacing(v.state);
    expect(edited).not.toBe(first);
    expect(edited.items.get(3)?.loose).toBe(true);
    v.dispatch({
      changes: { from: 4, insert: '  \n  ' },
      selection: { anchor: 9 },
      effects: [setFocus.of(true), markOpenLine.of({ afterBreak: true })],
    });
    const opened = listSpacing(v.state);
    expect(opened.looseText.has(2)).toBe(true);
    v.dispatch({ selection: { anchor: 0 } });
    expect(listSpacing(v.state)).not.toBe(opened);
    expect(listSpacing(v.state).looseText.has(2)).toBe(false);
    v.destroy();
  });
  it('a task list is loose like any other', () => {
    expect(looseness('- [ ] a\n\n- [x] b')).toEqual({ 1: true, 3: true });
  });
  it('a comment marker between items does not split the list', () => {
    const marker = '<!-- @comment{"id":"c1","text":"x","author":"A","anchor":"c"} -->';
    const out = spacing(`- a\n\n- b\n${marker}\n- c`);
    expect([...out.items.values()].map((i) => i.loose)).toEqual([true, true, true]);
    expect(new Set([...out.items.values()].map((i) => i.list)).size).toBe(1);
    // A different bullet starts a list of its own, in the reading view too.
    expect(looseness(`- a\n\n- b\n${marker}\n* c`)).toEqual({ 1: true, 3: true, 5: false });
  });
  it('reads a comment marker line as the reading view gets it once the parser strips it', () => {
    const marker =
      '<!-- @comment{"id":"c1","text":"x","author":"A","timestamp":"2026-01-01T00:00:00.000Z","anchor":"b"} -->';
    /** Each item: whether the reading view's pipeline sets its text as a
     *  paragraph (a loose list's item), from the HTML it renders. */
    const rendered = (doc: string) => {
      const html = renderMarkdown(parseComments(doc).cleanMarkdown);
      const dom = new DOMParser().parseFromString(html, 'text/html');
      return [...dom.querySelectorAll('li')].map((li) => li.firstElementChild?.tagName === 'P');
    };
    const editor = (doc: string) => [...spacing(doc).items.values()].map((i) => i.loose);
    for (const doc of [
      // A marker alone from the first column goes, line break and all: tight.
      `- a\n${marker}\n- b`,
      // An indented one leaves its line blank: loose.
      `- a\n  ${marker}\n- b`,
      // A blank line, then an indented one closing the item: loose.
      `- a\n\n  ${marker}\n- b`,
    ]) {
      expect(editor(doc), doc).toEqual(rendered(doc));
    }
    expect(editor(`- a\n${marker}\n- b`)).toEqual([false, false]);
    expect(editor(`- a\n  ${marker}\n- b`)).toEqual([true, true]);
    // The indented one is drawn as a blank line, not collapsed; the one in
    // the first column collapses as before.
    const v = make(`- a\n  ${marker}\n- b\n\nP\n\n- c\n${marker}\n- d`);
    const lines = [...v.contentDOM.querySelectorAll<HTMLElement>('.cm-line')];
    expect(lines[1].classList).toContain('cm-md-blank');
    expect(lines[1].classList).not.toContain('cm-md-marker-line');
    expect(v.contentDOM.querySelectorAll('.cm-md-marker-line')).toHaveLength(1);
    v.destroy();
  });
  it('sets an item that opens with no paragraph apart from its loose list', () => {
    const out = spacing('- a\n\n- ```\n  code\n  ```\n\n-\n\n- b');
    expect(out.items.get(1)).toMatchObject({ loose: true, para: true });
    // A fence first, or nothing: the list is loose, the item's line no
    // paragraph.
    expect(out.items.get(3)).toMatchObject({ loose: true, para: false });
    expect(out.items.get(7)).toMatchObject({ loose: true, para: false });
    expect([...out.looseText].sort((x, y) => x - y)).toEqual([1, 9]);
    const v = make('- a\n\n- ```\n  code\n  ```\n\n-\n\n- b');
    expect(
      v.contentDOM.querySelectorAll('.cm-md-loose-strut:not(.cm-md-loose-strut-code)'),
    ).toHaveLength(2);
    expect(v.contentDOM.querySelectorAll('.cm-md-li-loose')).toHaveLength(2);
    // The fence's first code line carries the marker, as in the reading view.
    const code = v.contentDOM.querySelector('.cm-md-loose-strut-code')!;
    expect(code.closest('.cm-line')!.textContent).toContain('code');
    expect(spacing('- a\n\n- ```\n  code\n  ```').fenceFirst).toEqual(new Set([4]));
    v.destroy();
  });
  it('reads two items opening one line as the outer one', () => {
    const out = spacing('- - a\n\n- b');
    expect(out.items.get(1)).toMatchObject({ list: 0, loose: true, para: false, ulRoot: true });
    expect(out.items.get(1)?.inner).toMatchObject({ list: 2, loose: false, para: true, deeper: 1 });
    expect(out.items.get(3)?.list).toBe(0);
    expect(out.looseText.has(1)).toBe(false);
  });
  it("spaces a fence after a quote's empty line in one item as inside the quote", () => {
    const v = make('> - item\n>\n>   ```\n>   code\n>   ```');
    const gap = v.contentDOM.querySelectorAll<HTMLElement>('.cm-line')[1].getAttribute('style');
    // The paragraph's and the fence's margins: the quote's edges are not here.
    expect(gap).toContain('max(var(--mdr-space-text), var(--mdr-space-code))');
    expect(gap).not.toContain('--mdr-space-quote');
    expect(gap).not.toContain('0.35');
    // Its edges stay on its own first and last lines, the fence's last.
    const lines = [...v.contentDOM.querySelectorAll<HTMLElement>('.cm-line')];
    expect(lines.map((l) => l.classList.contains('cm-md-quote-first'))).toEqual([
      true,
      false,
      false,
      false,
      false,
    ]);
    expect(lines[4].classList.contains('cm-md-quote-last')).toBe(true);
    v.destroy();
  });
  it("a quote's empty line between two items loosens its list and draws the gap", () => {
    const out = spacing('> - a\n> - b\n>\n> - c');
    expect([...out.items.values()].map((i) => i.loose)).toEqual([true, true, true]);
    expect(out.quoteGaps).toEqual(new Set([3]));
    const v = make('Intro\n\n> - a\n> - b\n>\n> - c\n\nAfter');
    const gap = [...v.contentDOM.querySelectorAll<HTMLElement>('.cm-line')][4];
    expect(gap.classList).toContain('cm-md-blank');
    expect(gap.getAttribute('style')).toContain('--mdr-gap: var(--mdr-space-text)');
    // The item after it draws no gap of its own; the one before it draws a
    // paragraph's above it.
    expect(lineOf(v, 'c').style).toContain('padding-top: 0px');
    expect(lineOf(v, 'b').style).toContain('padding-top: var(--mdr-space-text)');
    // The list opens and closes the quote: the quote's edges are on its items.
    expect(lineOf(v, 'a').classes).toContain('cm-md-quote-first');
    expect(lineOf(v, 'a').style).toContain(
      'padding-top: var(--mdr-quote-top, calc(0.35 * var(--mdr-prose)))',
    );
    expect(lineOf(v, 'c').classes).toContain('cm-md-quote-last');
    expect(lineOf(v, 'c').style).toContain('padding-bottom: calc(0.35 * var(--mdr-prose))');
    v.destroy();
  });
  it("keeps to one pair of curly quotes when a mark in the quote's text comes", () => {
    const query = new Compartment();
    const v = make('> **Plan 2.** Then the plan here.', [
      markdown({ base: markdownLanguage }),
      query.of([]),
      searchExtension(),
    ]);
    v.dispatch({
      effects: query.reconfigure(searchConfig.of({ query: 'plan', activeIndex: 0 })),
    });
    expect(v.contentDOM.querySelectorAll('mark')).toHaveLength(2);
    for (const cls of ['open', 'close'])
      expect(v.contentDOM.querySelectorAll(`.cm-md-quote-${cls}`)).toHaveLength(1);
    v.destroy();
  });
  it("puts a quote's curly quotes on its paragraphs, a loose list's items included", () => {
    const marks = (doc: string) => {
      const v = make(doc);
      const out = (cls: string) =>
        [...v.contentDOM.querySelectorAll(`.${cls}`)].map((m) => m.textContent);
      const res = { open: out('cm-md-quote-open'), close: out('cm-md-quote-close') };
      v.destroy();
      return res;
    };
    // Each loose item's paragraph is the first and last of its item.
    expect(marks('> - a\n>\n> - b')).toEqual({ open: ['a', 'b'], close: ['a', 'b'] });
    // A tight item holds no paragraph.
    expect(marks('> - a\n> - b')).toEqual({ open: [], close: [] });
    // A paragraph then a tight list: the paragraph is the quote's only one.
    expect(marks('> Lead\n>\n> - a\n> - b')).toEqual({ open: ['Lead'], close: ['Lead'] });
    expect(marks('> one\n>\n> two')).toEqual({ open: ['one'], close: ['two'] });
  });
  it('knows which lists the plugin narrows to 0.75em paragraphs', () => {
    const items = (doc: string) => [...spacing(doc).items.values()].map((i) => i.ulRoot);
    expect(items('- a\n  1. x\n\n  2. y')).toEqual([true, true, true]);
    expect(items('1. a\n   - x\n\n   - y')).toEqual([false, false, false]);
    expect(items('> - a\n>\n> - b')).toEqual([false, false]);
  });

  it('sets every item of a loose list as a paragraph, the gap above as one length', () => {
    const v = make('Intro\n\n- one\n- two\n\n- three\n- four\n\nAfter');
    for (const t of ['one', 'two', 'three', 'four'])
      expect(lineOf(v, t).classes).toContain('cm-md-li-loose');
    // The first item and the one after the blank line: the blank line above
    // is the gap. The others carry a paragraph's margin.
    expect(lineOf(v, 'one').style).toContain('padding-top: 0px');
    expect(lineOf(v, 'two').style).toContain('padding-top: var(--mdr-space-text)');
    expect(lineOf(v, 'three').style).toContain('padding-top: 0px');
    expect(lineOf(v, 'four').style).toContain('padding-top: var(--mdr-space-text)');
    // Each item's first line starts with the marker's strut.
    expect(v.contentDOM.querySelectorAll('.cm-md-loose-strut')).toHaveLength(4);
    const blank = [...v.contentDOM.querySelectorAll<HTMLElement>('.cm-md-blank')][1];
    expect(blank.getAttribute('style')).toContain('--mdr-gap: var(--mdr-space-text)');
    v.destroy();
  });
  it('leaves a tight list to its classes', () => {
    const v = make('Intro\n\n- one\n- two\n  - nested\n- three');
    for (const t of ['one', 'two', 'nested', 'three']) {
      expect(lineOf(v, t).classes).not.toContain('cm-md-li-loose');
      expect(lineOf(v, t).style).toBe('');
    }
    expect(v.contentDOM.querySelector('.cm-md-loose-strut')).toBeNull();
    v.destroy();
  });
  it('spaces nested loose items and a second paragraph as the plugin does', () => {
    const v = make('- a\n  - x\n\n  - y\n- b\n\nP\n\n1. c\n\n   more\n2. d');
    // A nested loose list in a bullet list: 0.75em between its items.
    const blanks = [...v.contentDOM.querySelectorAll<HTMLElement>('.cm-md-blank')];
    expect(blanks[0].getAttribute('style')).toContain('--mdr-gap: calc(0.75 * var(--mdr-prose))');
    expect(lineOf(v, 'b').classes).not.toContain('cm-md-li-loose');
    // A second paragraph in a numbered list's item: a paragraph's margins,
    // and its lines set as one.
    expect(blanks[3].getAttribute('style')).toContain('--mdr-gap: var(--mdr-space-text)');
    expect(lineOf(v, 'more').classes).toContain('cm-md-li-loose');
    // The next item looks past that paragraph to its own item.
    expect(lineOf(v, 'd').style).toContain('padding-top: var(--mdr-space-text)');
    v.destroy();
  });
  it('spaces an item with thousands of paragraphs in time linear in its lines', () => {
    const v = make(
      '- Intro' +
        '\n\n  Another paragraph\n  that runs on\n  over four\n  lines.'.repeat(3000) +
        '\n- Next',
    );
    // Each blank line looks back past the item's earlier paragraphs to the
    // item; done once per blank line, that was quadratic (about 0.8s here).
    const t = performance.now();
    const { decorations } = buildRichDecorations(v);
    expect(performance.now() - t).toBeLessThan(400);
    // And the item after them still takes its gap from the item above.
    const next = v.state.doc.line(v.state.doc.lines).from;
    let style = '';
    decorations.between(next, next, (from, _to, deco) => {
      if (from === next) style ||= String(deco.spec.attributes?.style ?? '');
    });
    expect(style).toContain('padding-top: var(--mdr-space-text)');
    v.destroy();
  });
  it("hides an item's later line's indent past the quote marks the parser reads", () => {
    const text = (v: EditorView, n: number) =>
      v.contentDOM.querySelectorAll<HTMLElement>('.cm-line')[n].textContent;
    // Six spaces put the `>` past where it could open a quote: it is text,
    // and the indent before it is hidden as on any later line.
    const literal = make('- alpha  \n      > literal\n- omega');
    expect(text(literal, 1)).toBe('> literal');
    literal.destroy();
    // In a quote, the indent after its mark is hidden too.
    const quoted = make('> - alpha  \n>   more\n\nP');
    expect(text(quoted, 1)).toBe('more');
    quoted.destroy();
  });
  it('reads the lists from the tree it is given, one result per tree', () => {
    const v = make('- a\n\n- b');
    const full = ensureSyntaxTree(v.state, v.state.doc.length, 1000)!;
    const out = listSpacing(v.state, full);
    expect(listSpacing(v.state, full)).toBe(out);
    expect(out.items.size).toBe(2);
    // Another tree (here an empty one) is read on its own.
    expect(listSpacing(v.state, Tree.empty).items.size).toBe(0);
    v.destroy();
  });
  it('looks past a later paragraph after more than one blank line', () => {
    const v = make('1. a\n\n\n   more\n2. b');
    expect(lineOf(v, 'b').classes).not.toContain('cm-md-li-first');
    expect(lineOf(v, 'b').style).toContain('padding-top: var(--mdr-space-text)');
    v.destroy();
  });
  it("gives a heading item's gaps the heading's margins beside loose items", () => {
    const v = make('- one\n\n- two\n- ## Head\n- after\n\nP\n\n- a\n\n  - ## Sub\n  - more');
    // The heading's own top and bottom margins collapse with the items' and
    // the paragraphs'.
    expect(lineOf(v, 'Head').style).toContain(
      'padding-top: max(calc(0.5 * var(--mdr-prose)), var(--mdr-space-text), var(--mdr-space-h2-top))',
    );
    expect(lineOf(v, 'after').style).toContain(
      'padding-top: max(calc(0.5 * var(--mdr-prose)), var(--mdr-space-h2-bottom), var(--mdr-space-text))',
    );
    // Into a nested heading item after a blank line: the heading's top
    // margin and the nested list's 0.75em.
    const blank = [...v.contentDOM.querySelectorAll<HTMLElement>('.cm-md-blank')].at(-1)!;
    expect(blank.getAttribute('style')).toContain(
      '--mdr-gap: max(calc(0.75 * var(--mdr-prose)), var(--mdr-space-h2-top))',
    );
    // The heading item's marker strut grows its line as the rendered one.
    expect(v.contentDOM.querySelectorAll('.cm-md-loose-strut')).toHaveLength(6);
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
  it('goes on when the browser moves the caret before the press does', () => {
    // WebKit, where the press also brings the focus back to the editor.
    const v = make(DOC);
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: 1 } });
    v.dispatch({ effects: setRevealFreeze.of({ drag: true }) });
    v.dispatch({ selection: { anchor: 2 }, userEvent: 'select' });
    expect(v.state.field(revealField).drag).toBe(true);
    v.dispatch({ selection: { anchor: 2, head: END }, userEvent: 'select.pointer' });
    expect(v.contentDOM.textContent).not.toContain('**');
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
    // The same for the spaces that make a line code.
    const code = '    alpha\n\nEnd.';
    v = make(code);
    v.dispatch({ selection: { anchor: 4 }, effects: quietReveal() });
    v.dispatch({ effects: setFocus.of(true) });
    expect(v.contentDOM.querySelector('.cm-line')!.textContent).toBe('alpha');
    key(v, 'Backspace');
    expect(v.state.field(revealField).quiet).toBe(false);
    expect(v.contentDOM.querySelector('.cm-line')!.textContent).toBe(code.split('\n')[0]);
    expect(v.state.doc.toString()).toBe(code);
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
      v.dispatch({ selection: { anchor: 1 }, userEvent: 'select.pointer' });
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
  it('a marker alone on its line sits inside a wrapper that holds the line open', () => {
    for (const mark of ['#', '##', '>']) {
      const v = make(`First.\n\n${mark}`);
      v.dispatch({ effects: setFocus.of(true), selection: { anchor: v.state.doc.length } });
      const holder = v.contentDOM.querySelector('.cm-md-mark-alone');
      expect(holder?.querySelector('.cm-md-mark-margin')?.textContent, mark).toBe(mark);
      // With the space typed, its hidden span does that.
      v.dispatch({ changes: { from: v.state.doc.length, insert: ' ' } });
      expect(v.contentDOM.querySelector('.cm-md-mark-margin')?.textContent, mark).toBe(mark);
      expect(v.contentDOM.querySelector('.cm-md-mark-alone'), mark).toBeNull();
      v.destroy();
    }
  });
  it('a link whose text is an address shows the text and hides only the target', () => {
    // The parser makes the address in the text a URL node of the link too.
    for (const [link, text] of [
      ['[https://a.test/x](https://b.test/y)', 'https://a.test/x'],
      ['[go to https://a.test now](https://b.test "T")', 'go to https://a.test now'],
      ['[www.a.test](https://b.test)', 'www.a.test'],
      ['[me@a.test](mailto:me@b.test)', 'me@a.test'],
      ['[**https://a.test**](https://b.test)', 'https://a.test'],
      ['[https://a.test][ref]', 'https://a.test'],
      ['[https://b.test]', 'https://b.test'],
    ]) {
      const v = make(`First.\n\nSee ${link} here.\n\n[ref]: https://b.test\n[https://b.test]: /y`);
      const line = [...v.contentDOM.querySelectorAll('.cm-line')].find((l) =>
        l.textContent!.startsWith('See'),
      )!;
      expect(line.textContent, link).toBe(`See ${text} here.`);
      v.destroy();
    }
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

  it('puts the delimiters of a comment over several lines on rows of their own', () => {
    const rows = (doc: string) => {
      const v = make(doc);
      for (const br of v.contentDOM.querySelectorAll('br')) br.replaceWith('|');
      const out = classed(v, 'cm-md-html-comment');
      v.destroy();
      return out;
    };
    expect(rows('One\n\n<!-- first\nsecond -->\n\nTwo')).toEqual(['<!--|first', 'second|-->']);
    expect(rows('One\n\n<!--\nfirst\n-->\n\nTwo')).toEqual(['<!--', 'first', '-->']);
    // Whatever stands beside the comment, or opens again inside it.
    const marker = '<!-- @comment{"id":"a","anchor":"Two","text":"t"} -->';
    expect(rows(`One\n\n<!--\nfirst\n-->${marker}\n\nTwo`)).toEqual([
      '<!--',
      'first',
      expect.stringMatching(/^-->[^|]*$/),
    ]);
    expect(rows('One\n\n<!-- first\n<!-- second\n-->\n\nTwo')).toEqual([
      '<!--|first',
      '<!-- second',
      '-->',
    ]);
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
  });

  it('are one margin between two paragraphs, a review marker line among them', () => {
    const marker =
      '<!-- @comment{"id":"a","text":"t","author":"A","timestamp":"2026-01-01T00:00:00.000Z","anchor":"b"} -->';
    // The reading view strips the marker and closes the blank lines up.
    for (const doc of [`> a\n>\n> ${marker}\n>\n> b`, `> a\n> ${marker}\n> b`, '> a\n>\n>\n> b']) {
      const v = make(doc);
      const lines = [...v.contentDOM.querySelectorAll('.cm-line')];
      const runs = lines.slice(1, -1);
      expect(
        runs.filter((l) => l.classList.contains('cm-md-quote-gap')),
        doc,
      ).toHaveLength(1);
      expect(runs[0].classList.contains('cm-md-quote-gap'), doc).toBe(true);
      expect(
        runs.slice(1).every((l) => l.classList.contains('cm-md-quote-fold')),
        doc,
      ).toBe(true);
      v.destroy();
    }
  });

  it('pad a comment straight against a paragraph by the margin between them', () => {
    const v = make('> a\n> <!-- note -->\n> b');
    const lines = [...v.contentDOM.querySelectorAll('.cm-line')];
    expect(lines.map((l) => l.classList.contains('cm-md-quote-tight'))).toEqual([
      false,
      true,
      true,
    ]);
    v.destroy();
    const pre = make('> a\n>\n> <!--\n> body\n> -->\n>\n> b');
    expect(pre.contentDOM.querySelectorAll('.cm-md-quote-gap-pre')).toHaveLength(2);
    expect(pre.contentDOM.querySelectorAll('.cm-md-quote-comment-pre')).toHaveLength(3);
    // The `>` of each line after the first is the quote's, not the comment's.
    for (const run of pre.contentDOM.querySelectorAll('.cm-md-html-comment-text'))
      expect(run.textContent).not.toMatch(/^\s*>/);
    pre.destroy();
  });

  it('stay full lines beside anything else', () => {
    expect(gaps('> ```\n> a\n>\n> b\n> ```')).toBe(0);
    expect(gaps('> a\n>\n> - item')).toBe(0);
    expect(gaps('> a\n>')).toBe(0);
  });

  it('leave the lines inside a list in the quote to the list, so none counts twice', () => {
    const v = make('> One.\n>\n> Two.\n>\n> - a\n>\n> - b\n>\n> Three.');
    const all = [...v.contentDOM.querySelectorAll('.cm-line')];
    const gapLines = all
      .map((el, i) => (el.classList.contains('cm-md-quote-gap') ? i + 1 : 0))
      .filter(Boolean);
    // Line 2 sits between two paragraphs. Line 6, between the items, is the
    // list's own blank line (listSpacing.quoteGaps); lines 4 and 8 stay full.
    expect(gapLines).toEqual([2]);
    expect([...listSpacing(v.state).quoteGaps]).toEqual([6]);
    v.destroy();
  });

  it("draw a nested list's margin where the blank line leaves the lists tight", () => {
    const v = make('> - a\n>   - b\n>\n> - c\n\nEnd.');
    const gap = v.contentDOM.querySelectorAll('.cm-line')[2];
    expect(gap.getAttribute('style')).toContain('--mdr-gap: calc(0.75 *');
    v.destroy();
  });
});

describe('spacing the source writes in other ways', () => {
  const lineOf = (v: EditorView, text: string) => {
    const line = [...v.contentDOM.querySelectorAll<HTMLElement>('.cm-line')].find((l) =>
      l.textContent?.includes(text),
    )!;
    return { text: getVisibleTextContent(line), style: line.getAttribute('style') ?? '' };
  };
  it('draws a list set in by a space or three at the margin', () => {
    const v = make('Text.\n\n  - one\n  - two\n\n   1. three\n');
    expect(lineOf(v, 'one').text).toBe('one');
    expect(lineOf(v, 'two').text).toBe('two');
    expect(lineOf(v, 'three').text).not.toMatch(/^ /);
    v.destroy();
  });
  it('gives the first of several blank lines the gap to the block they lead to', () => {
    const gapOf = (doc: string) => {
      const v = make(doc);
      const el = [...v.contentDOM.querySelectorAll<HTMLElement>('.cm-md-blank')][0];
      const gap = /--mdr-gap: [^;]+/.exec(el.getAttribute('style') ?? '')?.[0];
      v.destroy();
      return gap;
    };
    for (const next of ['## Head', '- item', '```\ncode\n```', '> quote'])
      expect(gapOf(`Text.\n\n\n\n${next}\n`), next).toBe(gapOf(`Text.\n\n${next}\n`));
  });
  it("keeps an item's own gap above its later paragraph, whatever follows the list", () => {
    const gapOf = (doc: string) => {
      const v = make(doc);
      const el = v.contentDOM.querySelector<HTMLElement>('.cm-md-blank')!;
      const gap = /--mdr-gap: [^;]+/.exec(el.getAttribute('style') ?? '')?.[0];
      v.destroy();
      return gap;
    };
    const one = gapOf('- a\n\n  b\n\nText.\n');
    expect(one).toBeTruthy();
    for (const next of ['## Head', '```\ncode\n```', 'Text.'])
      expect(gapOf(`- a\n\n\n\n  b\n\n${next}\n`), next).toBe(one);
  });
  it('puts a paragraph gap above a list of another kind that touches the last', () => {
    const v = make('- dash\n1. first\n2. second\n* star\n');
    expect(lineOf(v, 'first').style).toContain('padding-top: ');
    expect(lineOf(v, 'star').style).toContain('padding-top: ');
    expect(lineOf(v, 'second').style).not.toContain('padding-top: ');
    v.destroy();
  });
  it('drops the margin of a small heading any number of blank lines below another', () => {
    for (const blank of ['\n\n', '\n\n\n\n']) {
      const v = make(`Text.\n\n## First${blank}### Second\n\n> ## First\n> ### Second\n`);
      const el = [...v.contentDOM.querySelectorAll('.cm-line')].find((l) =>
        l.textContent?.includes('Second'),
      );
      expect(el?.classList).toContain('cm-md-h-flush');
      v.destroy();
    }
  });
  const lineClass = (v: EditorView, n: number) =>
    v.contentDOM.querySelectorAll('.cm-line')[n - 1].classList;
  it('gives blank lines at the top no room, but for the one the caret is on', () => {
    const v = make('\n\nText.\n');
    expect(lineClass(v, 1)).toContain('cm-md-hidden-fold');
    expect(lineClass(v, 2)).toContain('cm-md-hidden-fold');
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: 1 } });
    expect(lineClass(v, 1)).toContain('cm-md-hidden-fold');
    expect(lineClass(v, 2)).not.toContain('cm-md-hidden-fold');
    v.destroy();
  });
  it('hides link definitions until the caret is in one, and not a footnote', () => {
    const v = make('See [b] and more.\n\n[b]: https://example.com\n\n[^1]: note\n');
    expect(getVisibleTextContent(v.contentDOM)).not.toContain('example.com');
    expect(v.contentDOM.textContent).toContain('note');
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: 22 } });
    expect(lineOf(v, 'example.com').text).toBe('[b]: https://example.com');
    v.destroy();
  });
  it('draws code set in by four spaces as a slab, its spaces shown while it is edited', () => {
    const v = make('Run:\n\n    one\n      two\n\nEnd.\n');
    expect(lineOf(v, 'one').text).toBe('one');
    expect(lineOf(v, 'two').text).toBe('  two');
    expect(lineClass(v, 3)).toContain('cm-md-code-opened');
    expect(lineClass(v, 4)).toContain('cm-md-code-unclosed');
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: 12 } });
    expect(lineOf(v, 'one').text).toBe('    one');
    v.destroy();
  });
  it('keeps the marker of an item that opens with such code, or holds only a definition', () => {
    const v = make('1.      code\n2. two\n\ntext\n\n- [a]: https://example.com\n- b\n');
    expect(v.contentDOM.querySelector('.cm-line .cm-md-num')?.textContent).toBe('1.');
    const item = v.contentDOM.querySelectorAll('.cm-line')[5];
    expect(item.classList).not.toContain('cm-md-hidden-fold');
    expect(item.querySelector('.cm-md-bullet')).not.toBeNull();
    expect(getVisibleTextContent(item)).not.toContain('example');
    v.destroy();
  });
  it("hides a quote's marks on every line of such code in it", () => {
    const v = make('>     one\n>       two\n\nEnd.\n');
    expect(lineOf(v, 'one').text).toBe('one');
    expect(lineOf(v, 'two').text).toBe('  two');
    v.destroy();
  });
  it('keeps the spaces before such code hidden as edit mode opens in it', () => {
    const v = make('Run:\n\n    one\n\nEnd.\n');
    v.dispatch({
      effects: [setFocus.of(true), setRevealFreeze.of({ quiet: true })],
      selection: { anchor: 12 },
    });
    expect(lineOf(v, 'one').text).toBe('one');
    v.destroy();
  });
  it('sets every line of a heading over two lines as the heading', () => {
    const v = make('One\ntwo\n---\n\nText.\n');
    expect([...v.contentDOM.querySelectorAll('.cm-md-h2')].map((l) => l.textContent)).toEqual([
      'One',
      'two',
    ]);
    v.destroy();
  });
  it("counts a quote's levels on the lines of the inner one only", () => {
    const v = make('> a\n>\n> > b\n> > > c\n');
    const levels = [...v.contentDOM.querySelectorAll('.cm-line')].map(
      (l) => /--mdr-quotes: (\d)/.exec(l.getAttribute('style') ?? '')?.[1],
    );
    expect(levels.slice(0, 4)).toEqual([undefined, undefined, '2', '3']);
    v.destroy();
  });
  it('gives an item that holds only a list no height, until the caret is on it', () => {
    const v = make('- one\n- \n  - in\n- two\n');
    expect(lineClass(v, 2)).toContain('cm-md-li-bare');
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: 8 } });
    expect(lineClass(v, 2)).not.toContain('cm-md-li-bare');
    v.destroy();
    // The caret edit mode opens with moves nothing.
    const first = make('- \n  - in\n');
    first.dispatch({ effects: [setFocus.of(true), setRevealFreeze.of({ quiet: true })] });
    expect(lineClass(first, 1)).toContain('cm-md-li-bare');
    first.destroy();
    const plain = make('- one\n- \n- two\n');
    expect(lineClass(plain, 2)).not.toContain('cm-md-li-bare');
    plain.destroy();
  });
  it('spaces the item under two that open on one line as one of the inner list', () => {
    const v = make('- - a\n  - b\n- c\n');
    expect(lineClass(v, 2)).not.toContain('cm-md-li-nest-in');
    expect(lineClass(v, 3)).toContain('cm-md-li-after-nest');
    v.destroy();
  });
  it('links the same part of a bare address as the reading view', () => {
    for (const text of [
      'See https://example.com/a now',
      'See https://example.com/a. Now',
      'See (https://example.com/a_(b)) now',
      'See https://example.com/a?b=1&c=2, now',
      'See www.example.com/a now',
      'See example.com/a now',
      'Mail me@example.com now',
      'Mail mailto:me@example.com now',
      'Chat xmpp:me@example.com/room now',
      'See https://example.com/**bold** now',
      'See xhttps://example.com now',
      'See **https://example.com** now',
      'See ftp://example.com/a now',
    ]) {
      const page = document.createElement('div');
      page.innerHTML = renderMarkdown(text + '\n');
      const v = make(text + '\n');
      const editing = [...v.contentDOM.querySelectorAll('.cm-md-link')].map((e) => e.textContent);
      v.destroy();
      expect(editing, text).toEqual([...page.querySelectorAll('a')].map((a) => a.textContent));
    }
  });
  it("draws a bare address as a link, and a link's own address once", () => {
    const links = (doc: string) => {
      const v = make(doc);
      const out = [...v.contentDOM.querySelectorAll('.cm-md-link')].map((e) => e.textContent);
      v.destroy();
      return out;
    };
    expect(links('See https://example.com/a now\n')).toEqual(['https://example.com/a']);
    expect(links('See <https://example.com/a> now\n')).toHaveLength(1);
    expect(links('[https://example.com](https://example.com)\n')).toEqual(['https://example.com']);
    expect(links('a [https://example.com] b\n')).toEqual(['https://example.com']);
    expect(links('`https://example.com`\n\n[ref]: https://example.com\n')).toEqual([]);
  });
});

describe('quote glyphs', () => {
  const glyphs = (doc: string, support?: ReturnType<typeof markdown>) => {
    const v = make(doc, support);
    const text = (cls: string) =>
      [...v.contentDOM.querySelectorAll(`.${cls}`)].map((e) => e.textContent);
    const out = { open: text('cm-md-quote-open'), close: text('cm-md-quote-close') };
    v.destroy();
    return out;
  };

  it('are drawn once when bold text, a link or code runs over a line break', () => {
    for (const [inline, last] of [
      ['`code\n> more`', ' end'],
      ['**bold\n> more**', ' end'],
      ['[link\n> more](x)', ' end'],
      ['**bold `code\n> more` text**', ' end'],
    ])
      expect(glyphs(`> Lead ${inline} end`), inline).toEqual({ open: ['Lead '], close: [last] });
    // The whole paragraph is one piece: the mark goes inside it.
    expect(glyphs('> **bold\n> more**')).toEqual({ open: ['bold'], close: ['more'] });
    expect(glyphs('> **bold `code\n> more`**')).toEqual({ open: ['bold '], close: ['more'] });
    expect(glyphs('> **`code\n> more` text**')).toEqual({ open: ['code'], close: [' text'] });
    expect(glyphs('> [**bold\n> more**](x)')).toEqual({ open: ['bold'], close: ['more'] });
    expect(glyphs('> One.\n> Two.')).toEqual({ open: ['One.'], close: ['Two.'] });
    // Only a comment's marker is beside the piece: nothing is drawn there.
    const m = '<!-- @comment{"id":"a","anchor":"x","text":"t"} -->';
    const app = markdown({ base: markdownLanguage });
    keepMarkerLinesInParagraphs(app.language);
    expect(glyphs(`> ${m}**bold\n> more** end`, app)).toEqual({
      open: ['bold'],
      close: [' end'],
    });
    expect(glyphs(`> Lead \`code\n> more\`${m}`)).toEqual({ open: ['Lead '], close: ['more'] });
    // Code can close on a line of its own.
    expect(glyphs('> `alpha\n> `')).toEqual({ open: ['alpha'], close: ['alpha'] });
    expect(glyphs('> > Run `alpha\n> > `').close.join('')).toContain('alpha');
    // Brackets with no address are plain text.
    expect(glyphs('> [Note: long\n> text] more')).toEqual({
      open: ['[Note: long'],
      close: ['text] more'],
    });
    expect(glyphs('> Lead [`code\n> more`]')).toEqual({ open: ['Lead ['], close: [']'] });
  });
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

  it('stays a full line between two margins while a selection sits on it', () => {
    const v = make('> a\n>\n> \n>\n> b');
    v.dispatch({ effects: StateEffect.appendConfig.of(openLineField) });
    v.dispatch({
      effects: [setFocus.of(true), markOpenLine.of({ afterBreak: false })],
      selection: { anchor: v.state.doc.line(3).to },
    });
    // Shift+Left: openQuoteLine no longer sees a paragraph in waiting.
    v.dispatch({ selection: { anchor: v.state.doc.line(3).to, head: v.state.doc.line(3).to - 1 } });
    const lines = [...v.contentDOM.querySelectorAll('.cm-line')].slice(1, 4);
    expect(lines.map((l) => l.classList.contains('cm-md-quote-gap'))).toEqual([true, false, true]);
    expect(v.contentDOM.querySelectorAll('.cm-md-quote-fold')).toHaveLength(0);
    v.destroy();
  });

  it('after Shift+Enter in a paragraph takes no margin, as typing keeps it in that paragraph', () => {
    for (const [doc, at] of [
      ['> a', 3],
      ['> a\n> b', 3],
    ] as const) {
      const v = make(doc);
      v.dispatch({
        changes: { from: at, insert: '  \n> ' },
        selection: { anchor: at + 5 },
        effects: [setFocus.of(true), markOpenLine.of({ afterBreak: true })],
      });
      expect(v.contentDOM.querySelectorAll('.cm-md-quote-tight'), doc).toHaveLength(0);
      v.destroy();
    }
  });
});

describe('links drawn as the reading view draws them', () => {
  /** The text the reading view draws for `doc`'s first block. */
  const reading = (doc: string) => {
    const html = renderMarkdown(parseComments(doc).cleanMarkdown);
    const dom = new DOMParser().parseFromString(html, 'text/html');
    return dom.body.firstElementChild?.textContent ?? '';
  };
  /** The text the editor draws on `doc`'s first line, unfocused. */
  const editing = (doc: string) => {
    const v = make(doc);
    const text = v.contentDOM.querySelector('.cm-line')?.textContent ?? '';
    v.destroy();
    return text;
  };
  const linked = (doc: string) => {
    const v = make(doc);
    const links = [...v.contentDOM.querySelectorAll('.cm-md-link')].map((el) => el.textContent);
    v.destroy();
    return links;
  };

  it("hides a titled link's whole tail, the space before the title included", () => {
    for (const doc of [
      'Ask [#1](/notes/file.md:68 "1. The first question"). Next.',
      "Ask [#1](/notes/file.md:68 '1. The first question'). Next.",
      'Ask [#1](/notes/file.md:68 (1. The first question)). Next.',
      'Ask [#1](</notes/a file.md>   "Spaced title"). Next.',
    ]) {
      expect(editing(doc), doc).toBe('Ask #1. Next.');
      expect(editing(doc), doc).toBe(reading(doc));
    }
  });
  it('reveals the whole tail while the caret is in the link', () => {
    const doc = 'Ask [#1](/notes/file.md:68 "1. The first question"). Next.';
    const v = make(doc);
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: doc.indexOf('#1') + 1 } });
    expect(v.contentDOM.textContent).toBe(doc);
    v.dispatch({ selection: { anchor: doc.indexOf('Next') + 2 } });
    expect(v.contentDOM.textContent).toBe('Ask #1. Next.');
    v.destroy();
  });
  it("hides a full or collapsed reference's label, as the reading view does", () => {
    const doc = 'See [the guide][ref] and [Guide][] now.\n\n[ref]: https://r.test "T"\n[guide]: /g';
    expect(editing(doc)).toBe('See the guide and Guide now.');
    expect(editing(doc)).toBe(reading(doc));
    expect(linked(doc)).toEqual(['the guide', 'Guide']);
  });
  it('draws a reference with no definition as the literal text it is', () => {
    for (const doc of [
      'products people trust. [Bridge]',
      'An [undefined][label] here.',
      'A [collapsed][] one.',
      'An image ![alt] too.',
      'Mid [x] and [ ] boxes.',
    ]) {
      expect(editing(doc), doc).toBe(reading(doc));
      expect(linked(doc), doc).toEqual([]);
    }
  });
  it('matches labels as CommonMark does: case-insensitive, whitespace collapsed', () => {
    const doc = 'A [foo   BAR] and [Straße][] link.\n\n[Foo bar]: /fb\n[STRASSE]: /s';
    expect(editing(doc)).toBe('A foo BAR and Straße link.');
    expect(linked(doc)).toEqual(['foo BAR', 'Straße']);
  });
  it('reads definitions anywhere in the document, but not in code', () => {
    const doc = [
      'Links [quoted] [listed] [coded] [fenced].',
      '',
      '    [coded]: /c',
      '',
      '> [quoted]: /q',
      '',
      '- [listed]: /l',
      '',
      '```',
      '[fenced]: /f',
      '```',
    ].join('\n');
    expect(editing(doc)).toBe(reading(doc));
    expect(linked(doc)).toEqual(['quoted', 'listed']);
  });
  it('keeps a footnote reference with a definition as it was, and one without literal', () => {
    const doc = 'Claim [^1] and [^2].\n\n[^1]: The note.';
    expect(editing(doc)).toBe('Claim ^1 and [^2].');
    expect(linked(doc)).toEqual(['^1', '^1']);
  });
  it("tells a footnote's calls and labels from the words", () => {
    const doc =
      'Claim [^1]: so, [^2] and [a][b].\n\n[^1]: The *note*.\n\n- one\n  [^3]:  more\n\n[^4]: word\n\n[b]: /x';
    const v = make(doc);
    const marked = () =>
      [...v.contentDOM.querySelectorAll('.cm-line')].flatMap((line) => {
        const text = [...line.querySelectorAll('.cm-md-footnote')].map((el) => el.textContent);
        return text.length ? [text.join('')] : [];
      });
    expect(marked()).toEqual(['^1', '^1: ', '^3: ', '[^4] ']);
    v.dispatch({ selection: { anchor: doc.indexOf('^1') }, effects: setFocus.of(true) });
    expect(marked()[0]).toBe('[^1]');
  });
  it('reads a definition whose label runs over quoted lines', () => {
    const doc = 'See [long label].\n\n> [long\n> label]: /guide';
    expect(editing(doc)).toBe(reading(doc));
    expect(linked(doc)).toEqual(['long label']);
  });
  it('reads no definition in frontmatter', () => {
    const doc = '---\n[guide]: /wrong\n\n---\n\nSee [guide].';
    expect(linked(doc)).toEqual([]);
    expect(renderMarkdown(doc)).toContain('[guide]');
  });
  it('reads a caret label with whitespace as an ordinary reference, as GFM does', () => {
    const doc = 'A [use][^two words] link.\n\n[^two words]: /guide';
    expect(editing(doc)).toBe(reading(doc));
    expect(linked(doc)).toEqual(['use']);
  });
  it('takes no footnote definition from a collapsed reference', () => {
    const doc = 'A [^lost] call.\n\n[^lost][]: note';
    expect(editing(doc)).toBe(reading(doc));
    expect(linked(doc)).toEqual([]);
  });
  it('draws a definition whose title runs over a line break', () => {
    const v = make('A [ref] here.\n\n[ref]: /u "first\nsecond"');
    expect(v.contentDOM.textContent).toContain('A ref here.');
    v.destroy();
  });
  it('leaves task boxes alone', () => {
    const v = make('- [ ] open\n- [x] done');
    expect(v.contentDOM.querySelectorAll('.cm-md-checkbox-wrap').length).toBe(2);
    expect(v.contentDOM.textContent).not.toContain('[');
    v.destroy();
  });
  it('a reference with no definition is not a span: the caret rules skip it', () => {
    const doc = '[Bridge] starts the line';
    const state = EditorState.create({ doc, extensions: [markdown({ base: markdownLanguage })] });
    expect(caretOffSpans(state, state.doc.line(1))).toBe(0);
    expect(visibleTextStart(state, state.doc.line(1))).toBe(0);
    const v = make(doc);
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: 3 } });
    expect(revealedSpans(v.state).size).toBe(0);
    v.destroy();
  });
  it('draws an image inside a link as the image, its URLs hidden', () => {
    const doc = 'Badge [![npm version](https://img.test/v/pkg)](https://pkg.test/p) here.';
    expect(editing(doc)).toBe('Badge here.');
    const v = make(doc);
    expect(v.contentDOM.querySelectorAll('img.cm-md-image')).toHaveLength(1);
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: doc.indexOf('npm') + 1 } });
    expect(v.contentDOM.textContent).toBe(doc);
    v.destroy();
  });
  it('draws a link whose tail runs over a line break without failing', () => {
    for (const doc of [
      'See [a](/url\n"title") end.',
      'See [a](\n/url) end.',
      'See [t][long\nlabel] end.\n\n[long label]: /u',
    ]) {
      const v = make(doc);
      // Line by line (the soft-break field that joins them is not here).
      const lines = [...v.contentDOM.querySelectorAll('.cm-line')].map((l) => l.textContent);
      expect(lines[0], doc).toMatch(/^See \w$/);
      // The break is in the hidden part, and joins as the space after it.
      expect(lines[1], doc).toBe('end.');
      v.dispatch({ effects: setFocus.of(true), selection: { anchor: doc.indexOf('end') } });
      v.destroy();
    }
  });
  it("hides an inline image's URL and title", () => {
    expect(editing('An ![alt text](https://img.test/a.png "Title") inline.')).toBe('An inline.');
  });
});
