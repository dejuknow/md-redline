// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { EditorView, keymap, runScopeHandlers } from '@codemirror/view';
import { EditorSelection, EditorState } from '@codemirror/state';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import {
  defaultKeymap,
  deleteCharBackward,
  deleteCharForward,
  deleteGroupBackward,
  deleteGroupForward,
  deleteToLineEnd,
  deleteToLineStart,
  history,
  indentWithTab,
  insertNewlineAndIndent,
  redo,
  undo,
} from '@codemirror/commands';
import { blockWidgets } from './blockWidgets';
import { commentLayer } from './comments';
import { richMarkdown, setFocus } from './richMarkdown';
import { softBreaks } from './softBreaks';

let view: EditorView | null = null;
afterEach(() => {
  view?.destroy();
  view = null;
});

/** An editor on `text`, whose `|` is the caret and `[` `]` a selection. With
 *  neither, the caret is at the start. */
const open = (text: string) => {
  const at = text.indexOf('|');
  const [from, to] =
    at < 0 && text.includes('[')
      ? [text.indexOf('['), text.indexOf(']') - 1]
      : [Math.max(at, 0), Math.max(at, 0)];
  view = new EditorView({
    state: EditorState.create({
      doc: text.replace(/[|[\]]/g, ''),
      selection: EditorSelection.range(from, to),
      extensions: [
        history(),
        keymap.of([...defaultKeymap, indentWithTab]),
        markdown({ base: markdownLanguage }),
        // In LiveEditor's order, which is the order the filters run in.
        softBreaks(),
        richMarkdown(),
        blockWidgets(),
        commentLayer(),
      ],
    }),
    parent: document.body,
  });
  view.dispatch({ effects: setFocus.of(true) });
  return view;
};
const shown = (v: EditorView) => {
  const { from, to } = v.state.selection.main;
  const s = v.state.doc.toString();
  return from === to
    ? `${s.slice(0, from)}|${s.slice(from)}`
    : `${s.slice(0, from)}[${s.slice(from, to)}]${s.slice(to)}`;
};
const press = (v: EditorView, key: string, mods: KeyboardEventInit = {}) =>
  runScopeHandlers(v, new KeyboardEvent('keydown', { key, ...mods }), 'editor');

/** The same code block in each kind of container: what stands before each of
 *  its lines, and before the first. */
const containers: [string, string, string][] = [
  ['a list item', 'Text\n\n- Item\n\n', '  '],
  ['a numbered item', 'Text\n\n1. Item\n\n', '   '],
  ['a nested item', '- Item\n  - Inner\n\n', '    '],
  ['a quote', 'Text\n\n> Said\n>\n', '> '],
  ['a quote in a quote', '> Said\n>\n', '> > '],
  ['a quote in an item', '- Item\n\n', '  > '],
  ['an item in a quote', '> - Item\n>\n', '>   '],
  ['a block set in by two spaces', 'Text\n\n', '  '],
];

describe.each(containers)('code in %s', (_name, head, p) => {
  /** What a blank line of the block has in most files. */
  const bare = p.includes('>') ? p.trimEnd() : '';
  const block = (...lines: string[]) =>
    `${head}${['```js', ...lines, '```'].map((l) => p + l).join('\n')}\n\nAfter\n`;

  it.each([
    ['Backspace', (v: EditorView) => press(v, 'Backspace')],
    ['a character', deleteCharBackward],
    ['a word', deleteGroupBackward],
    ['to the line start', deleteToLineStart],
  ])('%s deleted back from a line start joins it to the line above', (_key, run) => {
    const v = open(block('alpha', '|beta'));
    run(v);
    expect(shown(v)).toBe(block('alpha|beta'));
  });

  it.each([
    ['Delete', (v: EditorView) => press(v, 'Delete')],
    ['a character', deleteCharForward],
    ['a word', deleteGroupForward],
    ['to the line end', deleteToLineEnd],
  ])('%s deleted at a line end joins the line below, without its indent', (_key, run) => {
    const v = open(block('alpha|', 'beta'));
    run(v);
    expect(shown(v)).toBe(block('alpha|beta'));
  });

  it('a delete to the line start stops at the hidden indent', () => {
    const v = open(block('alpha', '  beta|'));
    deleteToLineStart(v);
    expect(shown(v)).toBe(block('alpha', '|'));
  });

  it('Backspace on an empty line takes the line', () => {
    const v = open(block('alpha', '|', 'beta'));
    press(v, 'Backspace');
    expect(shown(v)).toBe(block('alpha|', 'beta'));
  });

  it('Backspace at the opening fence leaves the block alone', () => {
    const text = block('alpha').replace('```js', '|```js');
    const v = open(text);
    press(v, 'Backspace');
    expect(shown(v)).toBe(text);
  });

  it('Backspace in the code’s own spaces takes only those', () => {
    const v = open(block('alpha', '  |beta'));
    press(v, 'Backspace');
    press(v, 'Backspace');
    // A step of indent or a space at a time, then the join.
    expect([block('alpha', '|beta'), block('alpha|beta')]).toContain(shown(v));
  });

  it('a selection across lines keeps the indents of the lines left', () => {
    const v = open(block('al[pha', 'be]ta'));
    deleteCharBackward(v);
    expect(shown(v)).toBe(block('al|ta'));
  });

  it('Enter opens a line in the block, at the code’s own indent', () => {
    const v = open(block('  alpha|', 'beta'));
    press(v, 'Enter');
    v.dispatch(v.state.replaceSelection('x'));
    expect(shown(v)).toBe(block('  alpha', '  x|', 'beta'));
  });

  it('Enter after the opening fence starts the code', () => {
    const v = open(block('alpha').replace('```js', '```js|'));
    press(v, 'Enter');
    v.dispatch(v.state.replaceSelection('x'));
    expect(shown(v)).toBe(block('x|', 'alpha'));
  });

  it('Tab and Shift+Tab move the code, not the block', () => {
    const v = open(block('alpha', 'be|ta'));
    press(v, 'Tab');
    expect(shown(v)).toBe(block('alpha', '  be|ta'));
    press(v, 'Tab', { shiftKey: true });
    expect(shown(v)).toBe(block('alpha', 'be|ta'));
    press(v, 'Tab', { shiftKey: true });
    expect(shown(v)).toBe(block('alpha', 'be|ta'));
  });

  it('Tab at a line start leaves the caret after the new indent', () => {
    const v = open(block('alpha', '|'));
    press(v, 'Tab');
    expect(shown(v)).toBe(block('alpha', '  |'));
  });

  it('Tab moves only the lines a whole-line selection covers', () => {
    const text = block('alpha', 'beta');
    const v = open(text);
    const line = v.state.doc.lineAt(text.indexOf('alpha'));
    v.dispatch({ selection: { anchor: line.from, head: line.to + 1 } });
    press(v, 'Tab');
    expect(v.state.doc.toString()).toBe(block('  alpha', 'beta'));
  });

  it('Enter over a whole selected line keeps the block', () => {
    const text = block('alpha', 'beta');
    const v = open(text);
    const line = v.state.doc.lineAt(text.indexOf('alpha'));
    v.dispatch({ selection: { anchor: line.from, head: line.to + 1 } });
    press(v, 'Enter');
    expect(shown(v)).toBe(block('', '|beta'));
  });

  it('the closing fence keeps what is before it', () => {
    const text = block('alpha');
    const close = text.lastIndexOf('```');
    const v = open(text);
    // Right from the code's end, and typing there.
    v.dispatch({
      selection: { anchor: v.state.doc.lineAt(close).from },
      userEvent: 'select',
    });
    expect(v.state.selection.main.head).toBe(close);
    press(v, 'Backspace');
    expect(v.state.doc.toString()).toBe(block('alpha').replace(`alpha\n${p}`, 'alpha'));
  });

  it('Delete before the closing fence takes no quote mark into the code', () => {
    const v = open(block('alpha|'));
    press(v, 'Delete');
    expect(v.state.doc.toString()).toBe(block('alpha').replace(`alpha\n${p}`, 'alpha'));
  });

  it('typing on a blank line with no indent stays in the block', () => {
    const text = block('alpha', '', 'beta').replace(`alpha\n${p}\n`, `alpha\n${bare}\n`);
    for (const key of ['x', 'Tab']) {
      const v = open(text);
      const at = text.indexOf('alpha') + 6 + bare.length;
      v.dispatch({ selection: { anchor: at } });
      if (key === 'Tab') press(v, 'Tab');
      else v.dispatch(v.state.update(v.state.replaceSelection('x'), { userEvent: 'input.type' }));
      // The one space after a quote mark is optional.
      expect(shown(v).replace(/^([ >]*>)(?=x)/m, '$1 ')).toBe(
        block('alpha', key === 'x' ? 'x|' : '  |', 'beta'),
      );
      v.destroy();
      view = null;
    }
  });

  it('Backspace takes out a blank line with no indent, not the line’s own', () => {
    const text = block('alpha', '', '|beta').replace(`alpha\n${p}\n`, `alpha\n${bare}\n`);
    const v = open(text);
    press(v, 'Backspace');
    expect(shown(v)).toBe(block('alpha', '|beta'));
    v.destroy();
    // A selection from there too.
    const w = open(text);
    const at = w.state.selection.main.head;
    w.dispatch({ selection: { anchor: at - p.length - 1, head: at + 2 } });
    press(w, 'Backspace');
    expect(shown(w)).toBe(block('alpha', '|ta'));
  });

  it('after a whole line is deleted the caret is at the next one’s text', () => {
    const v = open(block('alpha', 'beta'));
    const line = v.state.doc.lineAt(v.state.doc.toString().indexOf('alpha'));
    v.dispatch({ selection: { anchor: line.from, head: line.to + 1 } });
    press(v, 'Backspace');
    expect(shown(v)).toBe(block('|beta'));
    press(v, 'Delete');
    expect(shown(v)).toBe(block('|eta'));
  });

  it('Mod-[ and Mod-] move the code as Tab does', () => {
    const v = open(block('alpha', '|beta'));
    press(v, '[', { ctrlKey: true });
    expect(shown(v)).toBe(block('alpha', '|beta'));
    press(v, ']', { ctrlKey: true });
    expect(shown(v)).toBe(block('alpha', '  |beta'));
    press(v, '[', { ctrlKey: true });
    expect(shown(v)).toBe(block('alpha', '|beta'));
  });

  /** Puts `text` in over the selection, as typing or a paste does. */
  const put = (v: EditorView, text: string, userEvent = 'input.type') =>
    v.dispatch(v.state.update(v.state.replaceSelection(text), { userEvent }));
  const selectLine = (v: EditorView, word: string) => {
    const line = v.state.doc.lineAt(v.state.doc.toString().indexOf(word));
    v.dispatch({ selection: { anchor: line.from, head: line.to + 1 } });
  };

  it('typing over a whole selected line keeps the block', () => {
    const v = open(block('alpha', 'beta'));
    selectLine(v, 'alpha');
    put(v, 'x');
    expect(shown(v)).toBe(block('x|beta'));
    selectLine(v, 'xbeta');
    put(v, 'y');
    expect(shown(v)).toBe(block('y|'));
  });

  it('Enter ahead of the opening fence, and a paste there, keep the block', () => {
    const at = block('alpha').indexOf('```js');
    const v = open(block('alpha'));
    v.dispatch({ selection: { anchor: at } });
    if (!press(v, 'Enter')) insertNewlineAndIndent(v);
    const down = v.state.doc.toString();
    expect(down.endsWith(block('alpha').slice(at - p.length))).toBe(true);
    v.destroy();
    const w = open(block('alpha'));
    w.dispatch({ selection: { anchor: at } });
    put(w, 'new\n', 'input.paste');
    expect(w.state.doc.toString()).toBe(block('alpha').replace('```js', `new\n${p}\`\`\`js`));
    w.destroy();
    const x = open(block('alpha'));
    x.dispatch({ selection: { anchor: at, head: block('alpha').indexOf('pha') } });
    put(x, '```ts\ny', 'input.paste');
    expect(x.state.doc.toString()).toBe(block('ypha').replace('```js', '```ts'));
  });

  it('Mod-Enter opens a line at the block’s indent, once', () => {
    const v = open(block('al|pha', '  beta'));
    press(v, 'Enter', { ctrlKey: true });
    put(v, 'x');
    expect(v.state.doc.toString()).toBe(block('alpha', 'x', '  beta'));
  });

  it('typed text leaves the caret after it, wherever the view had put it', () => {
    const v = open(block('alpha', '', 'beta'));
    const line = v.state.doc.lineAt(v.state.doc.toString().indexOf('alpha'));
    v.dispatch({
      changes: { from: line.from, to: line.to + 1, insert: 'x' },
      selection: { anchor: line.from + p.length },
      userEvent: 'input.type',
    });
    expect(shown(v)).toBe(block('x|', 'beta'));
  });

  it('typing over the whole opening fence keeps its indent', () => {
    const v = open(block('alpha', 'beta'));
    selectLine(v, '```js');
    put(v, 'x');
    expect(v.state.doc.toString()).toBe(
      block('alpha', 'beta').replace(`\`\`\`js\n${p}alpha`, 'xalpha'),
    );
  });

  it('a paste of several lines stays in the block', () => {
    const v = open(block('alpha|', 'beta'));
    put(v, '1\n\n  2\n3', 'input.paste');
    const blank = p.includes('>') ? p.trimEnd() : '';
    const pasted = block('alpha1', '', '  2', '3|', 'beta');
    expect(shown(v)).toBe(pasted.replace(`alpha1\n${p}\n`, `alpha1\n${blank}\n`));
  });

  it('a new line put in behind the caret keeps the indent', () => {
    const v = open(block('al|pha'));
    const at = v.state.selection.main.head;
    v.dispatch({
      changes: { from: at, insert: '\n' },
      selection: { anchor: at },
      userEvent: 'input',
    });
    expect(shown(v)).toBe(block('al|', 'pha'));
  });

  it('copied code leaves its indents behind', () => {
    const copied = (v: EditorView) => {
      const { from, to } = v.state.selection.main;
      return v.state
        .facet(EditorView.clipboardOutputFilter)
        .reduce((text, f) => f(text, v.state), v.state.sliceDoc(from, to));
    };
    const v = open(block('al[pha', '  beta', 'ga]mma'));
    expect(copied(v)).toBe('pha\n  beta\nga');
    selectLine(v, 'alpha');
    expect(copied(v)).toBe('alpha\n');
    // The whole block keeps what it needs to be put back as it was.
    const text = v.state.doc.toString();
    v.dispatch({ selection: { anchor: 0, head: text.length } });
    expect(copied(v)).toBe(text);
  });

  it('Left from a line start goes to the end of the line above', () => {
    const v = open(block('alpha', '|beta'));
    press(v, 'ArrowLeft');
    expect(shown(v)).toBe(block('alpha|', 'beta'));
  });

  it('a caret put before a line’s hidden indent lands at its text', () => {
    const v = open(block('alph|a', '  beta'));
    const line = v.state.doc.lineAt(v.state.selection.main.head + 3);
    v.dispatch({ selection: { anchor: line.from }, userEvent: 'select' });
    expect(shown(v)).toBe(block('alpha', '|  beta'));
  });
});

it('text that looks like a marker is code', () => {
  const v = open('- Item\n\n  ```\n  alph|a\n  - beta\n  ```\n');
  const line = v.state.doc.line(5);
  v.dispatch({ selection: { anchor: line.from }, userEvent: 'select' });
  expect(shown(v)).toBe('- Item\n\n  ```\n  alpha\n  |- beta\n  ```\n');
});

it('a fence that opens its item takes Enter and Backspace inside the item', () => {
  const v = open('- ```js|\n  alpha\n  ```\n');
  press(v, 'Enter');
  v.dispatch(v.state.replaceSelection('x'));
  expect(shown(v)).toBe('- ```js\n  x|\n  alpha\n  ```\n');
});

it('whole lines of nested code go with their indents', () => {
  const v = open('> ```\n[> alpha\n]> beta\n> ```\n');
  deleteCharBackward(v);
  expect(shown(v)).toBe('> ```\n> |beta\n> ```\n');
});

describe('edits that meet hidden indents', () => {
  const put = (v: EditorView, text: string, userEvent = 'input.type') =>
    v.dispatch(v.state.update(v.state.replaceSelection(text), { userEvent }));
  const copied = (v: EditorView, from: number, to: number) =>
    v.state
      .facet(EditorView.clipboardOutputFilter)
      .reduce((text, f) => f(text, v.state), v.state.sliceDoc(from, to));

  it('a > in the code is code, not the quote’s', () => {
    const v = open('>   ~~~\n>>|\n>   ~~~');
    put(v, 'x');
    expect(shown(v)).toBe('>   ~~~\n>>x|\n>   ~~~');
    const w = open('>   ~~~\n>>|\n>   ~~~');
    press(w, 'Tab');
    expect(w.state.doc.toString()).toBe('>   ~~~\n>  >\n>   ~~~');
    v.destroy();
  });

  it('a paste over a comment’s own words keeps the indents, and undoes at once', () => {
    const marker =
      '<!-- @comment{"id":"c1","anchor":"alpha","text":"t","author":"A","timestamp":"2026-01-01T00:00:00.000Z"} -->';
    const code = (...lines: string[]) =>
      ['- Item', '', ...['~~~', ...lines, '~~~'].map((l) => `  ${l}`), ''].join('\n');
    const before = `${marker}\n${code('al|pha')}`;
    const v = open(before);
    put(v, 'X\nY', 'input.paste');
    const after = v.state.doc.toString();
    expect(after.slice(after.indexOf('- Item'))).toBe(code('alX', 'Ypha'));
    expect(after).toContain('"id":"c1"');
    undo(v);
    expect(v.state.doc.toString()).toBe(before.replace('|', ''));
    redo(v);
    expect(v.state.doc.toString()).toBe(after);
  });

  it('code dragged to another place in the block stays in it', () => {
    const v = open('> ~~~\n> al[pha\n> be]ta\n> gamma\n> ~~~');
    const { from, to } = v.state.selection.main;
    const at = v.state.doc.toString().indexOf('gamma') + 5;
    // As CodeMirror's own drop does it.
    const changes = v.state.changes([
      { from, to },
      { from: at, insert: copied(v, from, to) },
    ]);
    v.dispatch({
      changes,
      selection: { anchor: changes.mapPos(at, -1), head: changes.mapPos(at, 1) },
      userEvent: 'move.drop',
    });
    expect(shown(v)).toBe('> ~~~\n> alta\n> gamma[pha\n> be]\n> ~~~');
  });

  it('code dropped on a blank line is selected', () => {
    const v = open('> ~~~\n> al[pha]\n>\n> ~~~');
    const { from, to } = v.state.selection.main;
    const at = v.state.doc.line(3).to;
    const changes = v.state.changes([
      { from, to },
      { from: at, insert: 'pha' },
    ]);
    v.dispatch({ changes, userEvent: 'move.drop' });
    expect(shown(v)).toBe('> ~~~\n> al\n> [pha]\n> ~~~');
  });

  it('lines indented or outdented around a block leave its indents, unless its item moves', () => {
    const text = 'Intro\n\n- Item\n\n  ~~~\n  alpha\n  ~~~\n';
    const all = open(`[${text}]`);
    press(all, 'Tab', { shiftKey: true });
    expect(all.state.doc.toString()).toBe(text);
    all.destroy();
    const nested = (p: string) => `- Outer\n${p}- Inner\n\n${p}  ~~~\n${p}  alpha\n${p}  ~~~\n`;
    const v = open(`[${nested('  ')}]`);
    press(v, 'Tab', { shiftKey: true });
    expect(v.state.doc.toString()).toBe(nested(''));
  });

  it('a line of code cut with nothing selected goes back as it was', () => {
    const text = '> ~~~\n>al|pha\n> beta\n> ~~~';
    const v = open(text);
    const line = v.state.doc.lineAt(v.state.selection.main.head);
    const clip = copied(v, line.from, line.to);
    expect(clip).toBe('alpha');
    v.dispatch({ changes: { from: line.from, to: line.to + 1 }, userEvent: 'delete.cut' });
    expect(v.state.doc.toString()).toBe('> ~~~\n> beta\n> ~~~');
    // CodeMirror puts a whole line back at the first column.
    v.dispatch({
      changes: { from: line.from, insert: `${clip}\n` },
      selection: { anchor: v.state.selection.main.head + clip.length + 1 },
      userEvent: 'input.paste',
    });
    expect(shown(v)).toBe('> ~~~\n> alpha\n> |beta\n> ~~~');
  });

  it('a cut comes through as a cut', () => {
    const v = open('- Item\n\n  ~~~\n[  alpha\n  be]ta\n  ~~~\n');
    const { from, to } = v.state.selection.main;
    const tr = v.state.update({ changes: { from, to }, userEvent: 'delete.cut' });
    expect(tr.isUserEvent('delete.cut')).toBe(true);
    expect(tr.state.doc.toString()).toBe('- Item\n\n  ~~~\n  ta\n  ~~~\n');
  });
});
