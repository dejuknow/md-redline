// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { commentVisibility, hiddenCommentRanges, hiddenComments } from './hiddenComments';
import { deleteGroupForward } from '@codemirror/commands';
import { openLineField, quietReveal, revealField, richMarkdown } from './richMarkdown';
import { blockWidgets } from './blockWidgets';
import { commentLayer } from './comments';
import { setFocus } from './focus';
import type { HtmlCommentVisibility } from '../markdown/pipeline';

// jsdom's Range has no geometry, which CodeMirror's line measuring asks
// for (the same stubs as richMarkdown.test.ts).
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

const PREFIXES: HtmlCommentVisibility = {
  renderHtmlComments: true,
  hiddenCommentPrefixes: ['markdownlint-disable', 'vale', 'omit from toc'],
};

function state(doc: string, visibility: HtmlCommentVisibility = PREFIXES) {
  return EditorState.create({
    doc,
    extensions: [markdown({ base: markdownLanguage }), commentVisibility.of(visibility)],
  });
}

/** The hidden ranges as the text they cover. */
function hidden(doc: string, visibility?: HtmlCommentVisibility) {
  const s = state(doc, visibility);
  return hiddenComments(s).map((h) => ({
    hide: s.sliceDoc(h.hideFrom, h.hideTo),
    lines: h.lines,
  }));
}

describe('hiddenComments', () => {
  it('finds the comments the reading view hides and leaves the rest', () => {
    const doc = 'A <!-- vale off --> b <!-- a note --> c <!-- --> d.';
    expect(hidden(doc).map((h) => h.hide)).toEqual(['<!-- vale off --> ', '<!-- --> ']);
  });

  it('hides every comment with Render HTML comments off', () => {
    const off = { renderHtmlComments: false, hiddenCommentPrefixes: [] };
    expect(hidden('A <!-- a note --> b.', off).map((h) => h.hide)).toEqual(['<!-- a note --> ']);
  });

  it('takes one space with a comment in a line, the one before it at the line end', () => {
    expect(hidden('Alpha <!-- vale off --> bravo.')[0].hide).toBe('<!-- vale off --> ');
    expect(hidden('Alpha <!-- vale on -->\nnext')[0].hide).toBe(' <!-- vale on -->');
    expect(hidden('## Setup <!-- omit from toc -->')[0].hide).toBe(' <!-- omit from toc -->');
    expect(hidden('Alpha<!-- vale -->bravo.')[0].hide).toBe('<!-- vale -->');
    // Hard against the word before it, the space after it is the words' own.
    expect(hidden('Alpha<!-- vale off --> bravo.')[0].hide).toBe('<!-- vale off -->');
    // Beside another hidden one, the space before both counts.
    expect(hidden('Alpha <!-- vale --><!-- --> bravo.').map((h) => h.hide)).toEqual([
      '<!-- vale -->',
      '<!-- --> ',
    ]);
    expect(hidden('Alpha <!-- vale --><!-- -->').map((h) => h.hide)).toEqual([
      '<!-- vale -->',
      '<!-- -->',
    ]);
    // A comment the reader sees is text: the space after the hidden one stays.
    expect(hidden('Alpha <!-- Note --><!-- vale off --> Bravo').map((h) => h.hide)).toEqual([
      '<!-- vale off -->',
    ]);
    // A review marker takes no room, so the space before it counts.
    const marker = '<!-- @comment{"id":"m1","text":"x","author":"A","timestamp":"t"} -->';
    expect(hidden(`Alpha ${marker}<!-- vale --> bravo.`)[0].hide).toBe('<!-- vale --> ');
  });

  it('hides a block of its own by its lines, quoted and over several lines too', () => {
    expect(hidden('A.\n\n<!-- markdownlint-disable -->\n\nB.')).toEqual([
      { hide: '<!-- markdownlint-disable -->', lines: [3] },
    ]);
    expect(hidden('> A.\n>\n> <!-- markdownlint-disable -->\n>\n> B.')).toEqual([
      { hide: '<!-- markdownlint-disable -->', lines: [3] },
    ]);
    const off = { renderHtmlComments: false, hiddenCommentPrefixes: [] };
    expect(hidden('A.\n\n<!--\nlong\n-->\n\nB.', off)[0].lines).toEqual([3, 4, 5]);
  });

  it('keeps a review marker out, and counts a line with one as the comment’s own', () => {
    const marker =
      '<!-- @comment{"id":"c1","text":"t","author":"A","timestamp":"2026-01-01T00:00:00.000Z","anchor":"A."} -->';
    expect(hidden(`A.\n\n${marker} <!-- markdownlint-disable -->\n\nB.`)).toEqual([
      { hide: '<!-- markdownlint-disable -->', lines: [3] },
    ]);
  });

  it('lists a table cell’s hidden comments for search, not for the decorations', () => {
    const s = state('| A |\n| --- |\n| x <!-- vale secret --> |\n');
    expect(hiddenComments(s)).toEqual([]);
    expect(hiddenCommentRanges(s).map((r) => s.sliceDoc(r.from, r.to))).toEqual([
      '<!-- vale secret -->',
    ]);
  });

  it('leaves code, frontmatter and a shown comment beside one alone', () => {
    expect(hidden('```\n<!-- vale off -->\n```')).toEqual([]);
    expect(hidden('---\nx: <!-- vale -->\n---\n\nA.')).toEqual([]);
    // Text after `-->` on the block's line stays, so the comment is hidden
    // as in a line of text.
    expect(hidden('<!-- a note --> <!-- vale off -->')).toEqual([
      { hide: ' <!-- vale off -->', lines: [] },
    ]);
  });
});

describe('hidden comments in the editor', () => {
  function make(doc: string) {
    return new EditorView({
      state: EditorState.create({
        doc,
        extensions: [
          openLineField,
          markdown({ base: markdownLanguage }),
          commentVisibility.of(PREFIXES),
          commentLayer(),
          blockWidgets(),
          richMarkdown(),
        ],
      }),
      parent: document.body,
    });
  }
  const lineOf = (v: EditorView, n: number) =>
    v.contentDOM.querySelectorAll('.cm-line')[n - 1] as HTMLElement;

  it('draws the space between the blocks on the comment line, and folds the blank lines', () => {
    const v = make('Alpha.\n\n<!-- markdownlint-disable -->\n\nBravo.');
    expect(v.contentDOM.textContent).not.toContain('markdownlint');
    expect(lineOf(v, 2).classList.contains('cm-md-hidden-fold')).toBe(true);
    expect(lineOf(v, 3).classList.contains('cm-md-blank')).toBe(true);
    expect(lineOf(v, 4).classList.contains('cm-md-hidden-fold')).toBe(true);
    v.destroy();
  });

  it('takes no room at the top of the document', () => {
    const v = make('<!-- markdownlint-disable -->\n\n# Title');
    expect(lineOf(v, 1).classList.contains('cm-md-hidden-fold')).toBe(true);
    expect(lineOf(v, 2).classList.contains('cm-md-hidden-fold')).toBe(true);
    v.destroy();
  });

  it('shows the comment as source while the caret is on its line', () => {
    const v = make('Alpha.\n\n<!-- markdownlint-disable -->\n\nBravo.');
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: 10 } });
    expect(v.contentDOM.textContent).toContain('<!-- markdownlint-disable -->');
    expect(v.contentDOM.querySelectorAll('.cm-md-hidden-fold')).toHaveLength(0);
    v.dispatch({ selection: { anchor: 0 } });
    expect(v.contentDOM.textContent).not.toContain('markdownlint');
    v.destroy();
  });

  it('stays open while the reader types beside it', () => {
    const doc = '## Setup <!-- omit from toc -->';
    const v = make(doc);
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: doc.length } });
    expect(v.contentDOM.textContent).toContain('omit from toc');
    for (const ch of [' ', 'x'])
      v.dispatch({
        changes: { from: v.state.doc.length, insert: ch },
        selection: { anchor: v.state.doc.length + 1 },
        userEvent: 'input.type',
      });
    expect(v.contentDOM.textContent).toContain('omit from toc');
    v.destroy();
  });

  it('folds one at a quote’s edge, which the quote then starts and ends past', () => {
    const v = make('> <!-- markdownlint-disable -->\n> Alpha.\n> <!-- vale on -->');
    expect(lineOf(v, 1).classList.contains('cm-md-quote-fold')).toBe(true);
    expect(lineOf(v, 2).classList.contains('cm-md-quote-first')).toBe(true);
    expect(lineOf(v, 2).classList.contains('cm-md-quote-last')).toBe(true);
    expect(lineOf(v, 3).classList.contains('cm-md-quote-fold')).toBe(true);
    v.destroy();
  });

  it('folds one between a quoted paragraph and a quoted heading', () => {
    const v = make('> Alpha.\n> <!-- vale off -->\n> ## Bravo');
    expect(lineOf(v, 2).classList.contains('cm-md-quote-fold')).toBe(true);
    v.destroy();
  });

  it('never folds the line the caret is on between two quoted blocks', () => {
    const v = make('> ## Head\n>\n> <!-- vale off -->\n>\n> - item');
    expect(lineOf(v, 4).classList.contains('cm-md-quote-fold')).toBe(true);
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: v.state.doc.line(4).to } });
    expect(lineOf(v, 4).classList.contains('cm-md-quote-fold')).toBe(false);
    expect(lineOf(v, 2).classList.contains('cm-md-quote-fold')).toBe(true);
    v.destroy();
  });

  it('a word delete that would take one goes to it instead', () => {
    const doc = 'Alpha <!-- vale off --> Bravo.';
    const v = make(doc);
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: 5 } });
    deleteGroupForward(v);
    expect(v.state.doc.toString()).toBe(doc);
    expect(v.state.selection.main.head).toBe(6);
    expect(v.contentDOM.textContent).toBe(doc);
    v.destroy();
  });

  it('during quiet entry, a word delete at one only shows it, Option first or not', () => {
    const doc = '<!-- vale off --> Alpha.';
    const v = make(doc);
    v.dispatch({ selection: { anchor: 0 }, effects: quietReveal() });
    v.dispatch({ effects: setFocus.of(true) });
    expect(v.contentDOM.textContent).toBe('Alpha.');
    const press = (key: string, altKey: boolean) => {
      const e = new KeyboardEvent('keydown', { key, altKey, bubbles: true, cancelable: true });
      v.contentDOM.dispatchEvent(e);
      return e;
    };
    press('Alt', true);
    expect(v.state.field(revealField).quiet).toBe(true);
    expect(v.contentDOM.textContent).toBe('Alpha.');
    expect(press('Delete', true).defaultPrevented).toBe(true);
    expect(v.state.doc.toString()).toBe(doc);
    expect(v.contentDOM.textContent).toBe(doc);
    v.destroy();
    // One that deletes away from it is left to its command.
    const after = make(doc);
    after.dispatch({ selection: { anchor: doc.indexOf('Alpha') }, effects: quietReveal() });
    after.dispatch({ effects: setFocus.of(true) });
    const e = new KeyboardEvent('keydown', {
      key: 'Delete',
      altKey: true,
      bubbles: true,
      cancelable: true,
    });
    after.contentDOM.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(false);
    expect(after.state.field(revealField).quiet).toBe(false);
    after.destroy();
  });

  it('a delete across several goes to the one nearest the caret', () => {
    const doc = 'A <!-- vale off --> B <!-- vale on --> C';
    const v = make(doc);
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: doc.length } });
    v.dispatch({ changes: { from: 0, to: doc.length }, userEvent: 'delete.backward' });
    expect(v.state.doc.toString()).toBe(doc);
    expect(v.state.selection.main.head).toBe(doc.indexOf(' C'));
    v.destroy();
  });

  it('never folds the line the caret is on at a quote’s edge', () => {
    const v = make('> <!-- vale off -->\n>\n> Alpha.');
    expect(lineOf(v, 2).classList.contains('cm-md-quote-fold')).toBe(true);
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: v.state.doc.line(2).to } });
    expect(lineOf(v, 1).classList.contains('cm-md-quote-fold')).toBe(true);
    expect(lineOf(v, 2).classList.contains('cm-md-quote-fold')).toBe(false);
    v.destroy();
  });

  it('leaves the document’s last empty line alone', () => {
    const v = make('Alpha.\n\n<!-- vale off -->\n');
    expect(lineOf(v, 3).classList.contains('cm-md-hidden-fold')).toBe(true);
    expect(lineOf(v, 4).classList.contains('cm-md-hidden-fold')).toBe(false);
    v.destroy();
  });

  it('opens a comment in a line of text from either edge', () => {
    const doc = 'Alpha <!-- vale off --> bravo.';
    const v = make(doc);
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: 5 } });
    expect(v.contentDOM.textContent).toBe('Alpha bravo.');
    v.dispatch({ selection: { anchor: 6 } });
    expect(v.contentDOM.textContent).toBe(doc);
    v.dispatch({ selection: { anchor: doc.indexOf('bravo') } });
    expect(v.contentDOM.textContent).toBe(doc);
    v.dispatch({ selection: { anchor: doc.length } });
    expect(v.contentDOM.textContent).toBe('Alpha bravo.');
    v.destroy();
  });
});
