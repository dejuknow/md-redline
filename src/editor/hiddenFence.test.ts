// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { EditorView } from '@codemirror/view';
import { EditorState } from '@codemirror/state';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import {
  deleteCharBackward,
  deleteCharForward,
  deleteGroupBackward,
  deleteGroupForward,
  deleteLineBoundaryBackward,
  deleteToLineEnd,
} from '@codemirror/commands';
import { blockWidgets } from './blockWidgets';
import { commentLayer } from './comments';
import { openLineField, richMarkdown, setFocus } from './richMarkdown';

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
