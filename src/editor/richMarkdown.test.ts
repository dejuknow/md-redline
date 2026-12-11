// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { EditorState, StateEffect, Text } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import {
  richMarkdown,
  setFocus,
  frontmatterLines,
  markOpenLine,
  openLineField,
} from './richMarkdown';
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
