// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { EditorState, Transaction } from '@codemirror/state';
import { history, historyField, redo, undo } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';
import { commentLayer } from './comments';
import { externalSync, minimalReplaces } from './sync';
import { stateFromHandoff } from './handoff';
import { keepMarkersOnUndo, outsideHistory } from './undoMarkers';
import {
  addReply,
  editComment,
  insertComment,
  moveComment,
  parseComments,
  removeComment,
  removeReply,
  resolveComment,
} from '../lib/comment-parser';

const BASE = [
  '# Plan',
  '',
  'We send a verification email within 30 seconds.',
  '',
  'The second paragraph is here.',
  '',
  '- The first item',
  '- The end.',
  '',
].join('\n');
const note = (raw: string, anchor: string, id: string) =>
  insertComment(raw, anchor, `About ${anchor}`, 'D', 'before', 'after', undefined, id);
const DOC = note(BASE, 'verification email', 'c1');

let view: EditorView;
/** The text of every update the page would save, in order. */
let saved: string[];
afterEach(() => view.destroy());

function open(doc = DOC) {
  saved = [];
  show(EditorState.create({ doc, extensions }));
}
const extensions = [
  history(),
  commentLayer(),
  outsideHistory,
  EditorView.updateListener.of((u) => {
    if (u.docChanged) saved.push(u.state.doc.toString());
  }),
];
function show(state: EditorState) {
  view = new EditorView({
    parent: document.body,
    dispatchTransactions: keepMarkersOnUndo,
    state,
  });
}
/** Edit to Raw or back: a new editor that takes over from this one. */
function switchView() {
  const handed = { doc: text(), caret: 0, caretTop: 0, topPos: 0 };
  const { history: past, outside } = view.state.toJSON({
    history: historyField,
    outside: outsideHistory,
  });
  const json = JSON.parse(JSON.stringify({ history: past, outside }));
  view.destroy();
  show(stateFromHandoff({ ...handed, ...json }, handed.doc, extensions)!);
}
const text = () => view.state.doc.toString();
const clean = () => parseComments(text()).cleanMarkdown;
const comments = () => parseComments(text()).comments;
const replies = () => comments().map((c) => (c.replies ?? []).map((r) => r.text));

/** A version of the file from disk, as the editors take one in. */
function fromDisk(next: string) {
  view.dispatch({
    changes: minimalReplaces(text(), next)!,
    annotations: [externalSync.of(true), Transaction.addToHistory.of(false)],
  });
  expect(text()).toBe(next);
}
const agentReplies = (id = 'c1') => fromDisk(addReply(text(), id, 'The welcome one.', 'Claude'));

function type(at: string, words: string, offset = 0) {
  const from = text().indexOf(at) + offset;
  view.dispatch({ changes: { from, insert: words }, userEvent: 'input.type' });
}
function cut(from: string, to: string) {
  view.dispatch({
    changes: { from: text().indexOf(from), to: text().indexOf(to) },
    userEvent: 'delete.selection',
  });
}

describe('undo after the file changed on disk', () => {
  it('keeps an agent’s reply on a comment whose words were typed in, both ways', () => {
    open();
    type('email within', 'XX', 2);
    expect(comments()[0].anchor).toBe('verification emXXail');
    agentReplies();
    undo(view);
    expect(clean()).toBe(BASE);
    expect(comments()).toMatchObject([{ id: 'c1', anchor: 'verification email' }]);
    expect(replies()).toEqual([['The welcome one.']]);
    redo(view);
    expect(clean()).toBe(BASE.replace('email', 'emXXail'));
    expect(comments()).toMatchObject([{ id: 'c1', anchor: 'verification emXXail' }]);
    expect(replies()).toEqual([['The welcome one.']]);
    undo(view);
    expect(clean()).toBe(BASE);
    expect(comments()).toMatchObject([{ id: 'c1', anchor: 'verification email' }]);
    expect(replies()).toEqual([['The welcome one.']]);
    redo(view);
    expect(comments()).toMatchObject([{ id: 'c1', anchor: 'verification emXXail' }]);
  });

  it('keeps it when a deleted paragraph comes back, the comment on its words again', () => {
    open();
    cut('We send', 'The second');
    agentReplies();
    undo(view);
    expect(clean()).toBe(BASE);
    expect(text()).toMatch(/We send a <!-- @comment[^\n]* -->verification email within/);
    expect(replies()).toEqual([['The welcome one.']]);
    redo(view);
    expect(clean()).toBe(BASE.replace('We send a verification email within 30 seconds.\n\n', ''));
    expect(replies()).toEqual([['The welcome one.']]);
  });

  it('never hands the page a text with the old marker in it', () => {
    open();
    cut('We send', 'The second');
    agentReplies();
    saved = [];
    undo(view);
    expect(saved).toEqual([text()]);
  });

  it('keeps every other change to the comment: reworded, resolved, a reply taken back', () => {
    open(addReply(DOC, 'c1', 'Old.', 'Claude'));
    type('email within', 'XX', 2);
    const reply = comments()[0].replies![0].id;
    fromDisk(removeReply(resolveComment(editComment(text(), 'c1', 'Reworded'), 'c1'), 'c1', reply));
    undo(view);
    expect(clean()).toBe(BASE);
    expect(comments()).toMatchObject([
      { text: 'Reworded', status: 'resolved', anchor: 'verification email' },
    ]);
    expect(replies()).toEqual([[]]);
  });

  it('keeps a reworded comment whole both ways, whatever characters it has', () => {
    const bodies = ['A\nB', 'A"B', 'A\\B', 'A\\"B', 'x --> y', '"b": {1}, [', 'true', '\ue000'];
    for (const from of bodies) {
      for (const to of bodies) {
        open(editComment(DOC, 'c1', from));
        type('email within', 'XX', 2);
        fromDisk(editComment(text(), 'c1', to));
        for (const step of [undo, redo, undo, redo]) {
          step(view);
          const typed = step === redo;
          expect(clean()).toBe(typed ? BASE.replace('email', 'emXXail') : BASE);
          expect(comments()).toMatchObject([
            { id: 'c1', text: to, anchor: `verification em${typed ? 'XX' : ''}ail` },
          ]);
        }
        view.destroy();
      }
    }
  });

  it('gives a typed word back when an agent has replied on the same line', () => {
    open(note('foo bar tail\n', 'tail', 'c1'));
    type(' bar', 'bar');
    fromDisk(addReply(text(), 'c1', 'Yes.', 'Claude').replace('foobar', 'foo bar'));
    undo(view);
    expect(clean()).toBe('foo  bar tail\n');
    expect(replies()).toEqual([['Yes.']]);
  });

  it('does not bring back a comment deleted since', () => {
    open();
    cut('We send', 'The second');
    fromDisk(removeComment(text(), 'c1'));
    undo(view);
    expect(text()).toBe(BASE);
    redo(view);
    expect(comments()).toEqual([]);
  });

  it('keeps the other of two comments left side by side when one is deleted', () => {
    open(note(DOC, 'second paragraph', 'c2'));
    cut('verification email', 'end.');
    fromDisk(removeComment(text(), 'c1'));
    const cutText = text();
    undo(view);
    expect(clean()).toBe(BASE);
    expect(comments().map((c) => c.id)).toEqual(['c2']);
    redo(view);
    expect(text()).toBe(cutText);
  });

  it('keeps one marker for a comment moved elsewhere since', () => {
    open();
    cut('We send', 'The second');
    fromDisk(moveComment(text(), 'c1', 'second paragraph'));
    undo(view);
    expect(clean()).toBe(BASE);
    expect(comments().map((c) => c.id)).toEqual(['c1']);
  });

  it('handles two comments in one step, each with its own reply', () => {
    open(note(DOC, 'second paragraph', 'c2'));
    cut('We send', '- The first');
    agentReplies('c1');
    agentReplies('c2');
    undo(view);
    expect(clean()).toBe(BASE);
    expect(comments().map((c) => [c.id, c.anchor])).toEqual([
      ['c1', 'verification email'],
      ['c2', 'second paragraph'],
    ]);
    expect(replies()).toEqual([['The welcome one.'], ['The welcome one.']]);
  });

  it('puts the marker back as it was, byte for byte, when nothing else changed it', () => {
    open();
    type('email within', 'XX', 2);
    undo(view);
    expect(text()).toBe(DOC);
    cut('We send', 'The second');
    undo(view);
    expect(text()).toBe(DOC);
  });

  it('puts deleted words back where they were when an agent wrote on both sides of them', () => {
    open();
    cut('second ', 'paragraph is');
    fromDisk(text().replace('# Plan', '# The plan').replace('The end.', 'The very end.'));
    undo(view);
    expect(clean()).toBe(BASE.replace('# Plan', '# The plan').replace('The end.', 'The very end.'));
  });

  it('takes back only the typed words when an agent wrote in the same paragraph', () => {
    open();
    type('paragraph is', 'long ');
    fromDisk(text().replace('The second', 'This second').replace('is here', 'sits here'));
    undo(view);
    expect(clean()).toBe(
      BASE.replace('The second paragraph is here', 'This second paragraph sits here'),
    );
  });

  it('leaves a comment on the words an agent put in place of the ones it was on', () => {
    open();
    type('email within', 'XX', 2);
    const reworded = text().replace('verification emXXail within', 'welcome message within');
    fromDisk(reworded.replace('"anchor":"verification emXXail"', '"anchor":"welcome message"'));
    undo(view);
    expect(clean()).toContain('We send a welcome message within');
    expect(comments()).toMatchObject([{ id: 'c1', anchor: 'welcome message' }]);
  });

  it('does the same where the page shows those words another way', () => {
    open();
    type('email within', 'XX', 2);
    const reworded = text().replace('verification emXXail within', '**welcome** message within');
    fromDisk(reworded.replace('"anchor":"verification emXXail"', '"anchor":"welcome message"'));
    undo(view);
    expect(comments()).toMatchObject([{ id: 'c1', anchor: 'welcome message' }]);
  });

  it('leaves it on words an agent put it on that its marker cannot stand at', () => {
    const inside = (block: string, was: string, now: string) => {
      open(note(block, was, 'c1'));
      type(was, 'XX', 2);
      fromDisk(moveComment(text(), 'c1', now));
      undo(view);
      expect(clean()).toBe(block);
      expect(comments()).toMatchObject([{ id: 'c1', anchor: now }]);
    };
    inside('---\ntitle: Launch\nowner: Support\n---\n\nText.\n', 'Launch', 'Support');
    view.destroy();
    inside('Text.\n\n```\nfirst line\nsecond line\n```\n', 'first line', 'second line');
  });

  it('leaves it on the part of the words an agent put it on', () => {
    open();
    type('email within', 'XX', 2);
    fromDisk(text().replace('"anchor":"verification emXXail"', '"anchor":"verification"'));
    undo(view);
    expect(clean()).toBe(BASE);
    expect(comments()).toMatchObject([{ id: 'c1', anchor: 'verification' }]);
    redo(view);
    expect(comments()).toMatchObject([{ id: 'c1', anchor: 'verification' }]);
  });

  it('keeps the reply after a switch between the Edit and Raw views', () => {
    open();
    type('email within', 'XX', 2);
    agentReplies();
    switchView();
    undo(view);
    expect(clean()).toBe(BASE);
    expect(replies()).toEqual([['The welcome one.']]);
  });

  it('does not bring back a reply deleted before the comment was moved elsewhere', () => {
    open(addReply(DOC, 'c1', 'Old.', 'Claude'));
    cut('We send', 'The second');
    const reply = comments()[0].replies![0].id;
    fromDisk(moveComment(removeReply(text(), 'c1', reply), 'c1', 'second paragraph'));
    undo(view);
    expect(clean()).toBe(BASE);
    expect(comments().map((c) => c.id)).toEqual(['c1']);
    expect(replies()).toEqual([[]]);
  });

  it('leaves no blank line where a deleted comment had a line of its own', () => {
    const own = DOC.match(/<!-- @comment.* -->/)![0];
    open(`Intro.\n\nFirst sentence.\n${own}\nSecond sentence.\n\nMore.\n`);
    cut('<!--', 'sentence.\n\nMore.');
    fromDisk(removeComment(text(), 'c1'));
    undo(view);
    expect(text()).toBe('Intro.\n\nFirst sentence.\nSecond sentence.\n\nMore.\n');
    redo(view);
    expect(text()).toBe('Intro.\n\nFirst sentence.\nsentence.\n\nMore.\n');
  });

  it('puts the comment on all its words again when part of them comes back', () => {
    open();
    cut('email within', 'within');
    expect(comments()[0].anchor).toBe('verification ');
    agentReplies();
    undo(view);
    expect(comments()).toMatchObject([{ id: 'c1', anchor: 'verification email' }]);
    expect(replies()).toEqual([['The welcome one.']]);
  });

  describe('in a file with two markers of one comment', () => {
    const marker = DOC.match(/<!-- @comment.* -->/)![0];
    const second = addReply(marker, 'c1', 'Only on the second.', 'Claude');
    const TWICE = DOC.replace('The second', `The ${second}second`);

    it('gives both back as they were', () => {
      open(TWICE);
      cut('We send', '- The first');
      undo(view);
      expect(text()).toBe(TWICE);
      type('email within', 'XX', 2);
      undo(view);
      expect(text()).toBe(TWICE);
    });

    it('gives back the second when an agent has replied on the first', () => {
      open(TWICE);
      cut('The <!--', '- The first');
      expect(text()).not.toContain('Only on the second.');
      agentReplies();
      undo(view);
      expect(clean()).toBe(BASE);
      expect(text()).toContain('The welcome one.');
      expect(text()).toContain('Only on the second.');
    });

    it('gives back a second that says no more than the first', () => {
      open(DOC.replace('The second', `The ${marker}second`));
      cut('The <!--', '- The first');
      agentReplies();
      undo(view);
      expect(text().match(/<!-- @comment/g)).toHaveLength(2);
    });

    it('does not give back the one an agent took out', () => {
      for (const gone of [0, 1]) {
        open(TWICE);
        cut('We send', '- The first');
        const both = [...text().matchAll(/<!-- @comment.*? -->/g)].map((m) => m[0]);
        expect(both).toHaveLength(2);
        fromDisk(text().replace(both[gone], ''));
        undo(view);
        const now = [...text().matchAll(/<!-- @comment.*? -->/g)].map((m) => m[0]);
        expect(now).toEqual([both[1 - gone]]);
        expect(text().indexOf(now[0]) < text().indexOf('The second')).toBe(gone === 1);
        view.destroy();
      }
      open();
    });

    it('gives back each with its own reply when an agent has replied on both', () => {
      open(TWICE);
      type('email within', 'XX', 2);
      type('paragraph is', 'YY');
      const both = [...text().matchAll(/<!-- @comment.*? -->/g)].map((m) => m[0]);
      fromDisk(
        text()
          .replace(both[1], addReply(both[1], 'c1', 'Two.', 'Claude'))
          .replace(both[0], addReply(both[0], 'c1', 'One.', 'Claude')),
      );
      undo(view);
      undo(view);
      expect(clean()).toBe(BASE);
      const now = [...text().matchAll(/<!-- @comment.*? -->/g)].map((m) => m[0]);
      expect(now).toHaveLength(2);
      expect(now[0]).toContain('One.');
      expect(now[1]).toContain('Only on the second.');
      expect(now[1]).toContain('Two.');
    });
  });

  it('keeps the reply on a comment whatever its id is', () => {
    open(note(BASE, 'verification email', '__proto__'));
    type('email within', 'XX', 2);
    agentReplies('__proto__');
    switchView();
    undo(view);
    expect(clean()).toBe(BASE);
    expect(replies()).toEqual([['The welcome one.']]);
  });

  it('takes back and gives again a marker typed by hand', () => {
    open(BASE);
    const typed = note(BASE, 'second paragraph', 'c9').match(/<!-- @comment.* -->/)![0];
    type('second paragraph', typed);
    const after = text();
    fromDisk(text().replace('# Plan', '# The plan'));
    undo(view);
    expect(text()).toBe(BASE.replace('# Plan', '# The plan'));
    redo(view);
    expect(text()).toBe(after.replace('# Plan', '# The plan'));
  });
});
