// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { EditorState } from '@codemirror/state';
import { history, redo, undo } from '@codemirror/commands';
import { insertNewlineContinueMarkup, markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { EditorView, runScopeHandlers } from '@codemirror/view';
import { blockWidgets } from './blockWidgets';
import { commentAnchorRanges, commentLayer } from './comments';
import { renumberOnDelete } from './listRenumber';
import { richMarkdown, setFocus } from './richMarkdown';
import { softBreaks } from './softBreaks';

const MARKER =
  '<!-- @comment{"id":"c1","anchor":"x","text":"t","author":"A","timestamp":"2026-01-01T00:00:00Z"} -->';

const make = (doc: string) =>
  new EditorView({
    state: EditorState.create({
      doc,
      extensions: [markdown({ base: markdownLanguage }), history(), renumberOnDelete],
    }),
  });

/** `source` (`M` for a comment marker) once the text between its two `|` is
 *  deleted, by an edit named `userEvent`. */
function cut(source: string, userEvent = 'delete.selection', insert = '') {
  const parts = source.split('|').map((p) => p.replaceAll('M', MARKER));
  const from = parts[0].length;
  const v = make(parts.join(''));
  v.dispatch({ changes: { from, to: from + parts[1].length, insert }, userEvent });
  const out = v.state.doc.toString().replaceAll(MARKER, 'M');
  v.destroy();
  return out;
}

describe('deleting a numbered item numbers the ones below on', () => {
  it.each([
    ['its line', '1. a\n|2. b\n|3. c\n4. d', '1. a\n2. c\n3. d'],
    ['from the end of the item above', '1. a|\n2. b|\n3. c', '1. a\n2. c'],
    ['its marker only', '1. a\n|2. |b\n3. c', '1. a\nb\n2. c'],
    ['two at once', '1. a\n|2. b\n3. c\n|4. d', '1. a\n2. d'],
    ['the first', '|1. a\n|2. b\n3. c', '1. b\n2. c'],
    ['the first of a list from 5', '|5. a\n|6. b\n7. c', '5. b\n6. c'],
    ['the last', '1. a\n2. b|\n3. c|', '1. a\n2. b'],
    ['back under ten', '8. a\n|9. b\n|10. c\n11. d', '8. a\n9. c\n10. d'],
    ['leading zeros', '01. a\n|02. b\n|03. c', '01. a\n02. c'],
    ['a parenthesis', '1) a\n|2) b\n|3) c', '1) a\n2) c'],
    ['a nested item', '1. a\n   1. x\n|   2. y\n|   3. z\n2. b', '1. a\n   1. x\n   2. z\n2. b'],
    ['an item with a nested list', '1. a\n|2. b\n   1. x\n   2. y\n|3. c', '1. a\n2. c'],
    ['in a quote', '> 1. a\n|> 2. b\n|> 3. c', '> 1. a\n> 2. c'],
    ['past a comment marker', '1. a\n|2. b\n|M\n3. c', '1. a\nM\n2. c'],
    ['padding back under ten', '08. a\n|09. b\n|10. c\n11. d', '08. a\n09. c\n10. d'],
    [
      'a list joined to the one above',
      '1. a\n|2. b\n\ntext\n\n1. x\n|2. y\n3. z',
      '1. a\n2. y\n3. z',
    ],
    ['a longer list above', '1. a\n2. b\n|3. c\n\ntext\n\n1. x\n|2. y', '1. a\n2. b\n3. y'],
    ['padding on past the next one', '07. a\n|08. b\n09. c\n|10. d\n11. e', '07. a\n08. d\n09. e'],
    // Straight under a paragraph only a 1 opens a list: at 2 the rest is text.
    ['the first, under a paragraph', 'Steps:\n|1. a\n|2. b\n3. c', 'Steps:\n1. b\n2. c'],
    [
      'an item above one with a code block',
      '8. a\n|9. b\n|10. c\n\n    ```\n    x\n    ```\n11. d',
      '8. a\n9. c\n\n    ```\n    x\n    ```\n10. d',
    ],
    ['a gap already there', '1. a\n|3. b\n|4. c\n5. d', '1. a\n2. c\n3. d'],
  ])('%s', (_name, source, want) => {
    expect(cut(source)).toBe(want);
  });

  it.each([
    ['a list that repeats one number', '1. a\n|1. b\n|1. c', '1. a\n1. c'],
    ['items past a break in the count', '1. a\n|2. b\n|3. c\n9. d', '1. a\n2. c\n9. d'],
    [
      'an item its number would widen',
      '9. a\n|1. b\n|2. c\n   - n\n3. d',
      '9. a\n2. c\n   - n\n3. d',
    ],
    // Not a list to the reading view: a zero cannot interrupt a paragraph.
    [
      'text that looks like a list',
      '1. See\n   01. x\n|   02. y\n|   03. z\n2. b',
      '1. See\n   01. x\n   03. z\n2. b',
    ],
    ['a number with a comment inside it', '8. a\n|9. b\n|1M0. c\n11. d', '8. a\n1M0. c\n11. d'],
    // At `9.` the bullet's seven spaces would make it code.
    [
      'a number that would change what is nested in it',
      '8. a\n|9. b\n|10. c\n\n       - n\n11. d',
      '8. a\n10. c\n\n       - n\n11. d',
    ],
    // And code indented for `10.` would gain a space.
    [
      'a number that would shift the code in it',
      '8. a\n|9. b\n|10. c\n\n        code\n11. d',
      '8. a\n10. c\n\n        code\n11. d',
    ],
    [
      'a number that would shift the fenced code in it',
      '8. a\n|9. b\n|10. ```\n    x\n    ```',
      '8. a\n10. ```\n    x\n    ```',
    ],
    // `x` moves up into the outer list, where c is the third item already.
    ['a list a nested item joins', '1. a\n|2. b\n   |1. x\n3. c', '1. a\n1. x\n3. c'],
    [
      'a list whose item above becomes text',
      '5. a\n\n6. b\n\n7.| c\n\n8. |d\n\n9. e',
      '5. a\n\n6. b\n\n7.d\n\n9. e',
    ],
    // A `0.` straight under a paragraph is text; a `1.` is a list.
    ['a number that would end the list', '|0. |a\n1. b\n2. c', 'a\n1. b\n2. c'],
    ['another list', '1. a\n|2. b\n|\ntext\n\n3. c', '1. a\n\ntext\n\n3. c'],
    ['text deleted inside an item', '1. a\n2. b|cd|\n3. c', '1. a\n2. b\n3. c'],
    ['part of a marker', '1. a\n2|.| b\n3. c', '1. a\n2 b\n3. c'],
    ['code', '```\n1. a\n|2. b\n|3. c\n```', '```\n1. a\n3. c\n```'],
  ])('leaves %s alone', (_name, source, want) => {
    expect(cut(source)).toBe(want);
  });

  it('runs for a cut, not for other edits', () => {
    const source = '1. a\n|2. |\n3. c';
    expect(cut(source, 'delete.cut')).toBe('1. a\n\n2. c');
    for (const event of ['input', 'input.type', 'input.paste', 'input.format', 'move.drop', 'undo'])
      expect(cut(source, event), event).toBe('1. a\n\n3. c');
  });

  it('drops every number when one would be wider', () => {
    const v = make('9. a\n1. b\n2. c\n3. d\n10. e\n11. f');
    v.dispatch({
      changes: [
        { from: 5, to: 10 },
        { from: 20, to: 26 },
      ],
      userEvent: 'delete',
    });
    expect(v.state.doc.toString()).toBe('9. a\n2. c\n3. d\n11. f');
    v.destroy();
  });

  it('is one step to undo and redo, with the caret where the delete left it', () => {
    const doc = '1. a\n2. b\n3. c';
    const v = make(doc);
    v.dispatch({ selection: { anchor: 5, head: 10 } });
    v.dispatch({ changes: { from: 5, to: 10 }, userEvent: 'delete.line' });
    expect(v.state.doc.toString()).toBe('1. a\n2. c');
    expect(v.state.selection.main.head).toBe(5);
    undo(v);
    expect(v.state.doc.toString()).toBe(doc);
    redo(v);
    expect(v.state.doc.toString()).toBe('1. a\n2. c');
    v.destroy();
  });
});

// The filters beside it in the editor: they can add to a delete or refuse it.
describe('with the rest of the editor', () => {
  const full = (doc: string, anchor: number) => {
    const v = new EditorView({
      state: EditorState.create({
        doc,
        selection: { anchor },
        extensions: [
          markdown({ base: markdownLanguage }),
          history(),
          softBreaks(),
          richMarkdown(),
          blockWidgets(),
          commentLayer(),
        ],
      }),
    });
    v.dispatch({ effects: setFocus.of(true), selection: { anchor } });
    return v;
  };
  const press = (v: EditorView, key: string) =>
    runScopeHandlers(v, new KeyboardEvent('keydown', { key }), 'editor');

  it('numbers on past a deleted item whose comment is kept', () => {
    const marker = MARKER.replace('00:00:00Z', '00:00:00.000Z').replace('"x"', '"b"');
    const doc = `1. a\n2. ${marker}b\n3. c`;
    const v = full(doc, 0);
    v.dispatch({
      changes: { from: 5, to: doc.indexOf('3. c') },
      userEvent: 'delete.selection',
    });
    expect(v.state.doc.toString().replace(/<!--.*?-->/, 'M')).toBe('1. a\n2. Mc');
    v.destroy();
  });

  it('writes a number that copies the words a comment is on, which stays on its own', () => {
    const marker = MARKER.replace('"x"', '"2. c"');
    const doc = `1. a\n2. b\n3. c\n\n${marker}\n\`\`\`\nprefix\n2. c\n\`\`\``;
    const v = full(doc, 0);
    v.dispatch({ changes: { from: 5, to: 10 }, userEvent: 'delete.selection' });
    const after = doc.replace('2. b\n3. c', '2. c');
    expect(v.state.doc.toString()).toBe(after);
    expect(commentAnchorRanges(after).get('c1')?.from).toBe(after.lastIndexOf('2. c'));
    v.destroy();
  });

  it.each(['"anchor":"10. c"', '"anchor": "10. c"', '"anchor":"\\u0031\\u0030. c"'])(
    'leaves numbers a comment quotes (%s)',
    (a) => {
      const marker = MARKER.replace('"anchor":"x"', a);
      const doc = `8. a\n9. b\n${marker}\n10. c\n11. d\n\ntext 10. c`;
      const v = full(doc, 0);
      v.dispatch({ changes: { from: 5, to: 10 }, userEvent: 'delete.selection' });
      expect(v.state.doc.toString()).toBe(doc.replace('9. b\n', ''));
      v.destroy();
    },
  );

  it('Backspace takes an item away above one that opens with a code block', () => {
    const doc = '1. a\n2. b\n3. ```js\n   x\n   ```\n4. d';
    const v = full(doc, doc.indexOf('b'));
    press(v, 'Backspace');
    expect(v.state.doc.toString()).toBe('1. a\nb\n2. ```js\n   x\n   ```\n3. d');
    v.destroy();
  });

  it('Enter on an empty item leaves the numbering to the markdown keymap', () => {
    const doc = '7. z\n8. a\n9. \n10. c\n11. d';
    const v = full(doc, doc.indexOf('9. ') + 3);
    insertNewlineContinueMarkup(v);
    expect(v.state.doc.toString()).toBe('7. z\n8. a\n\n9. c\n10. d');
    v.destroy();
  });
});
