// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { EditorView, keymap } from '@codemirror/view';
import { EditorState } from '@codemirror/state';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import {
  defaultKeymap,
  deleteCharBackward,
  deleteCharForward,
  deleteGroupBackward,
  deleteGroupForward,
  deleteLineBoundaryBackward,
  deleteToLineEnd,
} from '@codemirror/commands';
import { blockWidgets } from './blockWidgets';
import { commentLayer } from './comments';
import { openLineField, quietReveal, richMarkdown, setFocus } from './richMarkdown';

const open = (doc: string, at: number) => {
  const v = new EditorView({
    state: EditorState.create({
      doc,
      selection: { anchor: at },
      extensions: [
        openLineField,
        markdown({ base: markdownLanguage }),
        commentLayer(),
        blockWidgets(),
        richMarkdown(),
        keymap.of(defaultKeymap),
      ],
    }),
    parent: document.body,
  });
  v.dispatch({ effects: setFocus.of(true) });
  return v;
};
const BACK = { deleteCharBackward, deleteGroupBackward, deleteLineBoundaryBackward };
const FORWARD = { deleteCharForward, deleteGroupForward, deleteToLineEnd };

const cases = [
  ['---\ntitle: T\n---\nBody', 17, BACK, 16],
  ['+++\ntitle = "T"\n+++\nBody', 20, BACK, 19],
  ['```\ncode\n```\nBody', 13, BACK, 12],
  ['Body\n```\ncode\n```', 4, FORWARD, 5],
] as const;

it.each(
  cases.flatMap(([doc, at, commands, fence]) =>
    Object.entries(commands).map(([name, run]) => [name, doc, at, fence, run] as const),
  ),
)('%s never joins text onto a hidden fence: %j', (_name, doc, at, fence, run) => {
  const v = open(doc, at);
  run(v);
  // The caret goes to the fence instead, which shows it.
  expect(v.state.doc.toString()).toBe(doc);
  expect(v.state.selection.main.head).toBe(fence);
  expect(
    v.contentDOM.querySelector('.cm-md-fence-hidden, .cm-md-frontmatter-fence-hidden'),
  ).toBeNull();
  v.destroy();
});

it('still deletes a blank line beside a hidden fence, and a fence that shows', () => {
  let v = open('---\nt: T\n---\n\nBody', 13);
  deleteCharBackward(v);
  expect(v.state.doc.toString()).toBe('---\nt: T\n---\nBody');
  v.destroy();
  v = open('```\ncode\n```\nBody', 12);
  deleteCharBackward(v);
  expect(v.state.doc.toString()).toBe('```\ncode\n``\nBody');
  v.destroy();
});

const press = (v: EditorView, key: string, init: KeyboardEventInit = {}) =>
  v.contentDOM.dispatchEvent(
    new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }),
  );
const fencesShow = (v: EditorView) =>
  !v.contentDOM.querySelector('.cm-md-fence-hidden, .cm-md-frontmatter-fence-hidden');

it.each([
  ['Backspace', '---\ntitle: x\n---\n\ntext', 4],
  ['Delete', '---\ntitle: x\n---\n\ntext', 12],
  ['Backspace', '```js\ncode\n```', 6],
  ['Delete', '```js\ncode\n```', 10],
  // A caret carried in from the raw view can be on the fence itself.
  ['Backspace', '```js\ncode\n```', 14],
  ['Backspace', '- ```js\n  code\n  ```', 8],
  ['Backspace', '```\ncode\n```\nBody', 13],
])('a first %s that would break a hidden fence only shows it: %j at %i', (key, doc, at) => {
  const v = open(doc, at);
  v.dispatch({ effects: quietReveal() });
  expect(fencesShow(v)).toBe(false);
  // A modifier on its own is the start of a key, and ends nothing.
  press(v, 'Alt');
  expect(fencesShow(v)).toBe(false);
  press(v, key);
  expect(v.state.doc.toString()).toBe(doc);
  expect(fencesShow(v)).toBe(true);
  v.destroy();
});

it('a held key stops at a hidden fence, and not at one that shows', () => {
  let v = open('```\ncode\n```\nBody', 13);
  press(v, 'Backspace');
  press(v, 'Backspace', { repeat: true });
  expect(v.state.doc.toString()).toBe('```\ncode\n```\nBody');
  press(v, 'Backspace');
  expect(v.state.doc.toString()).toBe('```\ncode\n``\nBody');
  v.destroy();
  v = open('```javascript\ncode\n```', 13);
  press(v, 'Backspace');
  press(v, 'Backspace', { repeat: true });
  expect(v.state.doc.line(1).text).toBe('```javascri');
  v.destroy();
});

it('goes to an indented fence itself, past its indent', () => {
  const v = open('Body\n  ```js\n  code\n  ```', 4);
  deleteGroupForward(v);
  expect(v.state.selection.main.head).toBe(7);
  expect(fencesShow(v)).toBe(true);
  v.destroy();
});
