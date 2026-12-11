// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { EditorState, Text } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { ensureSyntaxTree } from '@codemirror/language';
import { Tree } from '@lezer/common';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import {
  richMarkdown,
  setFocus,
  frontmatterLines,
  listSpacing,
  buildRichDecorations,
  markOpenLine,
  openLineField,
} from './richMarkdown';
import { blockWidgets } from './blockWidgets';
import { commentLayer } from './comments';
import { parseComments } from '../lib/comment-parser';
import { renderMarkdown } from '../markdown/pipeline';

function make(doc: string) {
  return new EditorView({
    state: EditorState.create({
      doc,
      extensions: [
        openLineField,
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

  it('a tight list stays tight', () => {
    expect(looseness('- a\n- b\n- c')).toEqual({ 1: false, 2: false, 3: false });
  });
  it('one blank line between two items makes every item loose', () => {
    expect(looseness('- a\n- b\n\n- c\n- d')).toEqual({ 1: true, 2: true, 4: true, 5: true });
  });
  it('a blank line between two blocks in one item makes the list loose', () => {
    expect(looseness('1. a\n\n   second\n2. b')).toEqual({ 1: true, 4: true });
    expect(spacing('1. a\n\n   second\n2. b').paraStarts).toEqual(new Set([3]));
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
    expect(out.items.get(1)).toEqual({ list: 0, loose: true, para: false, ulRoot: true });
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
    expect(lineOf(v, 'a').style).toContain('padding-top: calc(0px + 0.35 * var(--mdr-prose))');
    expect(lineOf(v, 'c').classes).toContain('cm-md-quote-last');
    expect(lineOf(v, 'c').style).toContain('padding-bottom: calc(0.35 * var(--mdr-prose))');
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
