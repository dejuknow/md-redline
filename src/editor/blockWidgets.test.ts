// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { type Extension, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { blockWidgets, blockWidgetsField, matchLabel, richContext } from './blockWidgets';
import { focusField, setFocus } from './richMarkdown';
import { commentLayer } from './comments';
import { openMatch, searchConfig } from './search';

const TABLE = '| a | b |\n|---|---|\n| 1 | 2 |';
const MERMAID = '```mermaid\ngraph TD; A-->B\n```';

function make(doc: string, ctx = {}, extra: Extension[] = []) {
  const view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [
        markdown({ base: markdownLanguage }),
        focusField,
        commentLayer(),
        blockWidgets(),
        richContext.of(ctx),
        ...extra,
      ],
    }),
    parent: document.body,
  });
  return view;
}

function replacedSpans(view: EditorView) {
  const out: Array<[number, number]> = [];
  view.state.field(blockWidgetsField).between(0, view.state.doc.length, (f, t) => {
    out.push([f, t]);
  });
  return out;
}

describe('blockWidgets', () => {
  it('replaces a table when the selection is elsewhere', () => {
    const v = make(`intro\n\n${TABLE}\n\nafter`);
    expect(replacedSpans(v)).toHaveLength(1);
    v.destroy();
  });
  it('shows no comment marker that is in the code of a cell', () => {
    const marker =
      '<!-- @comment{"id":"c1","anchor":"b","text":"t","author":"A","timestamp":"2026-01-01T00:00:00.000Z"} -->';
    const v = make(`| A |\n|---|\n| \`a ${marker}b\` c |`);
    expect(v.contentDOM.querySelector('td')?.textContent).toBe('a b c');
    v.destroy();
  });
  it("draws a table in a list item as its grid, set in to the item's text", () => {
    const v = make('- a\n  - b\n\n    | A | B |\n    |---|---|\n    | c | d |\n\n- two');
    const grid = v.contentDOM.querySelector<HTMLElement>('.cm-md-block-table')!;
    expect(grid.classList).toContain('cm-md-nested');
    expect(grid.style.getPropertyValue('--mdr-in')).toBe('2');
    expect([...grid.querySelectorAll('td')].map((c) => c.textContent)).toEqual(['c', 'd']);
    v.destroy();
  });
  it('keeps the top margin of a table only where nothing but blank lines is above it', () => {
    const first = (doc: string) => {
      const v = make(doc);
      const out = v.contentDOM
        .querySelector('.cm-md-block-table')!
        .classList.contains('cm-md-block-first');
      v.destroy();
      return out;
    };
    expect(first(`${TABLE}\n\nafter`)).toBe(true);
    expect(first(`\n\n${TABLE}\n\nafter`)).toBe(true);
    expect(first(`intro\n\n${TABLE}\n\nafter`)).toBe(false);
  });
  // A table is edited in its rendered grid, so a caret in a cell keeps it
  // drawn; only a selection reaching into it, or a cell the grid cannot
  // edit (it holds HTML), opens the source.
  it('keeps the table drawn for a focused caret in a cell', () => {
    const v = make(`intro\n\n${TABLE}\n\nafter`);
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: 10 } });
    expect(replacedSpans(v)).toHaveLength(1);
    v.destroy();
  });
  it('reveals the table when a focused selection reaches into it', () => {
    const v = make(`intro\n\n${TABLE}\n\nafter`);
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: 2, head: 10 } });
    expect(replacedSpans(v)).toHaveLength(0);
    v.destroy();
  });
  it('reveals the table for a focused caret in a cell holding HTML', () => {
    const v = make(`intro\n\n| a | b |\n|---|---|\n| <b>1</b> | 2 |\n\nafter`);
    v.dispatch({ effects: setFocus.of(true), selection: { anchor: 32 } });
    expect(replacedSpans(v)).toHaveLength(0);
    v.destroy();
  });
  it('keeps the table as a widget when unfocused even if the selection is inside', () => {
    const v = make(`intro\n\n${TABLE}\n\nafter`);
    v.dispatch({ selection: { anchor: 10 } });
    expect(replacedSpans(v)).toHaveLength(1);
    v.destroy();
  });
  it('opens the table for a search match only when told nothing drawn shows it', () => {
    const v = make(`intro\n\n${TABLE}\n\nafter`, {}, [
      searchConfig.of({ query: 'a', activeIndex: 0 }),
    ]);
    v.dispatch({ selection: { anchor: 10 } });
    expect(replacedSpans(v)).toHaveLength(1);
    v.dispatch({ selection: { anchor: 10 }, effects: openMatch.of(10) });
    expect(replacedSpans(v)).toHaveLength(0);
    v.dispatch({ selection: { anchor: 0 } });
    expect(replacedSpans(v)).toHaveLength(1);
    v.destroy();
  });
  it('replaces a mermaid fence only when the map has its svg', () => {
    const none = make(MERMAID);
    expect(replacedSpans(none)).toHaveLength(0);
    none.destroy();
    const map = new Map([['graph TD; A-->B', { svg: '<svg></svg>' }]]);
    const some = make(MERMAID, { mermaidSvgMap: map });
    expect(replacedSpans(some)).toHaveLength(1);
    some.destroy();
  });
  it('replaces a lone image paragraph', () => {
    const v = make('![alt](https://x/y.png)');
    expect(replacedSpans(v)).toHaveLength(1);
    v.destroy();
  });
  it('does not emit overlapping replaces for a table that contains a marker', () => {
    const marker =
      '<!-- @comment{"id":"c","anchor":"1","text":"t","author":"A","timestamp":"2026-01-01T00:00:00.000Z"} -->';
    const v = make(`| a | b |\n|---|---|\n| ${marker}1 | 2 |`);
    // Rendering must not throw (CodeMirror raises on nested block replaces).
    expect(() => v.requestMeasure()).not.toThrow();
    expect(replacedSpans(v)).toHaveLength(1);
    v.destroy();
  });
  it('resolves the click position from the DOM after an edit shifts the block', () => {
    const v = make(`intro\n\n${TABLE}\n\nafter`);
    // Insert before the table; the table's own source text is unchanged, so
    // CodeMirror's eq() says the widget is unchanged and reuses the existing
    // DOM node (and whatever position the mousedown closure captured).
    v.dispatch({ changes: { from: 0, insert: 'xx' } });
    const el = v.dom.querySelector('.cm-md-block-table') as HTMLElement;
    expect(el).toBeTruthy();
    el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    expect(v.state.selection.main.head).toBe('xxintro\n\n'.length);
    v.destroy();
  });
  it('renders the mermaid expand button with source and index', () => {
    const map = new Map([['graph TD; A-->B', { svg: '<svg></svg>' }]]);
    const v = make(`${MERMAID}\n\n${MERMAID}`, { mermaidSvgMap: map });
    const btns = v.dom.querySelectorAll('.mermaid-block-expand');
    expect(btns).toHaveLength(2);
    expect((btns[1] as HTMLElement).dataset.mermaidBlockIndex).toBe('1');
    expect((btns[1] as HTMLElement).dataset.mermaidSource).toBe('graph TD; A-->B');
    v.destroy();
  });
});

describe('matchLabel', () => {
  it('finds words a long label splits across rows with no space between', () => {
    expect(
      matchLabel(['Admin navigates toKnowledge Vaults'], 'A[Admin navigates ', 'to Knowledge'),
    ).toEqual({
      label: 0,
      from: 16,
      to: 27,
    });
  });

  it('takes the same copy of repeated words as the anchor is in the source', () => {
    const labels = ['Submit credentials', 'Validate credentials'];
    const source = 'U->>C: Submit credentials\nS->>DB: Validate ';
    expect(matchLabel(labels, source, 'credentials')?.label).toBe(1);
    expect(matchLabel(labels, 'U->>C: Submit ', 'credentials')?.label).toBe(0);
  });

  it('does not count the words in a Mermaid comment line as a copy', () => {
    const labels = ['Ready now', 'Ready now'];
    expect(
      matchLabel(labels, 'sequenceDiagram\n  %% Ready now\n  A->>B: ', 'Ready now')?.label,
    ).toBe(0);
  });

  it('falls back to the last copy, and to nothing when no label has the words', () => {
    expect(matchLabel(['Login'], 'Login Login Login ', 'Login')?.label).toBe(0);
    expect(matchLabel(['Login'], '', 'Logout')).toBeNull();
  });
});
