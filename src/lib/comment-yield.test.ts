import { describe, expect, it } from 'vitest';
import {
  addReply,
  clearVerdict,
  editComment,
  editReply,
  insertComment,
  moveComment,
  parseComments,
  removeComment,
  removeReply,
  resolveComment,
  setVerdict,
  transformCommentMarkers,
} from './comment-parser';
import {
  builtOn,
  carryCommentWork,
  commentYieldMessage,
  isCommentOnlyChange,
  wordsOf,
} from './comment-yield';
import type { CommentReply, MdComment } from '../types';

const base = '# Plan\n\nThe first paragraph.\n\nThe second paragraph.\n';
const add = (raw: string, id: string, anchor = 'first', text = 'Why?') =>
  insertComment(raw, anchor, text, 'Dennis', undefined, undefined, undefined, id);
const withA = add(base, 'a');
/** The same file, with prose an agent rewrote. */
const byAgent = (raw: string) => raw.replace('The second paragraph.', 'An agent rewrote this.');
const get = (raw: string, id = 'a') => parseComments(raw).comments.find((c) => c.id === id);
const replies = (raw: string, id = 'a') => (get(raw, id)?.replies ?? []).map((r) => r.text);
const change = (raw: string, id: string, fn: (c: MdComment) => MdComment) =>
  transformCommentMarkers(raw, (c) =>
    c?.id === id ? { type: 'replace', comment: fn(c) } : { type: 'keep' },
  );
const clean = { added: [], stranded: [], keptDeletes: 0, dropped: 0 };

describe('isCommentOnlyChange', () => {
  it('is true for a comment added, replied to, resolved or deleted', () => {
    expect(isCommentOnlyChange(base, withA)).toBe(true);
    expect(isCommentOnlyChange(withA, addReply(withA, 'a', 'Because.', 'Dennis'))).toBe(true);
    expect(isCommentOnlyChange(withA, resolveComment(withA, 'a'))).toBe(true);
    expect(isCommentOnlyChange(withA, removeComment(withA, 'a'))).toBe(true);
  });

  it('is false when prose changed too, or nothing did', () => {
    expect(isCommentOnlyChange(base, withA.replace('second', 'other'))).toBe(false);
    expect(isCommentOnlyChange(base, base.replace('first', 'opening'))).toBe(false);
    expect(isCommentOnlyChange(withA, withA)).toBe(false);
  });
});

describe('carryCommentWork', () => {
  it('hands back a new comment the disk version lacks, and leaves the text alone', () => {
    const disk = byAgent(base);
    const out = carryCommentWork(base, withA, disk);
    expect(out).toMatchObject({ ...clean, added: [{ id: 'a', text: 'Why?' }], text: disk });
  });

  it('puts a reply, an edit, a resolve and a delete back on the new version', () => {
    const two = add(withA, 'b', 'second paragraph', 'Shorter?');
    const disk = two.replace('# Plan', '# Plan by the agent');
    const reply = carryCommentWork(two, addReply(two, 'a', 'Ok.', 'Dennis'), disk);
    expect(reply).toMatchObject(clean);
    expect(replies(reply.text)).toEqual(['Ok.']);
    expect(reply.text).toContain('# Plan by the agent');

    const edit = carryCommentWork(two, editComment(two, 'a', 'Why this?'), disk);
    expect(edit).toMatchObject(clean);
    expect(get(edit.text)?.text).toBe('Why this?');

    const resolve = carryCommentWork(two, resolveComment(two, 'a'), disk);
    expect(resolve).toMatchObject(clean);
    expect(get(resolve.text)?.status).toBe('resolved');

    const gone = carryCommentWork(two, removeComment(two, 'a'), disk);
    expect(gone).toMatchObject(clean);
    expect(gone.text).toBe(removeComment(disk, 'a'));
  });

  it('keeps what an agent did to the same comment beside the reader’s change', () => {
    const disk = byAgent(addReply(withA, 'a', 'Agent answer.', 'Claude'));
    const reply = carryCommentWork(withA, addReply(withA, 'a', 'Mine.', 'Dennis'), disk);
    expect(reply).toMatchObject(clean);
    expect(replies(reply.text)).toEqual(['Agent answer.', 'Mine.']);
    const edit = carryCommentWork(withA, editComment(withA, 'a', 'Why this?'), disk);
    expect(edit).toMatchObject(clean);
    expect(get(edit.text)?.text).toBe('Why this?');
    expect(replies(edit.text)).toEqual(['Agent answer.']);
  });

  it('keeps a deleted comment someone has replied to since', () => {
    const disk = addReply(withA, 'a', 'Agent answer.', 'Claude');
    const out = carryCommentWork(withA, removeComment(withA, 'a'), disk);
    expect(out).toMatchObject({ ...clean, keptDeletes: 1, text: disk });
  });

  it('does nothing about a change the disk version already has, or a delete it also made', () => {
    const resolved = resolveComment(withA, 'a');
    expect(carryCommentWork(withA, resolved, resolved)).toEqual({ ...clean, text: resolved });
    const replied = addReply(withA, 'a', 'Ok.', 'Dennis');
    expect(carryCommentWork(withA, replied, replied)).toEqual({ ...clean, text: replied });
    const disk = byAgent(base);
    expect(carryCommentWork(withA, removeComment(withA, 'a'), disk)).toEqual({
      ...clean,
      text: disk,
    });
    expect(carryCommentWork(base, withA, withA)).toEqual({ ...clean, text: withA });
  });

  it('hands back a reply or an edit whose comment is gone, and lets a resolve go', () => {
    const disk = byAgent(base);
    const reply = carryCommentWork(withA, addReply(withA, 'a', 'Ok.', 'Dennis'), disk);
    expect(reply).toMatchObject({
      ...clean,
      text: disk,
      stranded: [{ target: { mode: 'reply-compose', commentId: 'a' }, text: 'Ok.', base: '' }],
    });
    const edit = carryCommentWork(withA, editComment(withA, 'a', 'Why this?'), disk);
    expect(edit).toMatchObject({
      ...clean,
      stranded: [
        { target: { mode: 'comment-edit', commentId: 'a' }, text: 'Why this?', base: 'Why?' },
      ],
    });
    expect(carryCommentWork(withA, resolveComment(withA, 'a'), disk)).toEqual({
      ...clean,
      text: disk,
    });
  });

  it('hands back an edit to a comment both reworded, keeping theirs in the file', () => {
    const disk = editComment(withA, 'a', 'Theirs.');
    const out = carryCommentWork(withA, editComment(withA, 'a', 'Mine.'), disk);
    expect(out).toMatchObject({
      ...clean,
      text: disk,
      stranded: [{ target: { mode: 'comment-edit' }, text: 'Mine.', base: 'Why?' }],
    });
  });

  it('puts back an edited or deleted reply, and hands back one both reworded', () => {
    const mine: CommentReply = {
      id: 'r1',
      text: 'Ok.',
      author: 'Dennis',
      timestamp: '2026-01-01T00:00:00.000Z',
    };
    const before = change(withA, 'a', (c) => ({ ...c, replies: [mine] }));
    const reword = (raw: string, text: string) =>
      change(raw, 'a', (c) => ({
        ...c,
        replies: c.replies?.map((r) => (r.id === 'r1' ? { ...r, text } : r)),
      }));
    const without = change(before, 'a', (c) => ({ ...c, replies: undefined }));
    const disk = byAgent(before);
    const edited = carryCommentWork(before, reword(before, 'Fine.'), disk);
    expect(edited).toMatchObject(clean);
    expect(replies(edited.text)).toEqual(['Fine.']);
    const deleted = carryCommentWork(before, without, disk);
    expect(deleted).toMatchObject(clean);
    expect(replies(deleted.text)).toEqual([]);
    const both = carryCommentWork(before, reword(before, 'Fine.'), reword(before, 'Theirs.'));
    expect(both).toMatchObject({
      ...clean,
      stranded: [{ target: { mode: 'reply-edit', replyId: 'r1' }, text: 'Fine.', base: 'Ok.' }],
    });
    expect(replies(both.text)).toEqual(['Theirs.']);
    // Edited here, deleted there.
    expect(carryCommentWork(before, reword(before, 'Fine.'), without)).toMatchObject({
      ...clean,
      text: without,
      stranded: [{ target: { mode: 'reply-edit', replyId: 'r1' }, text: 'Fine.', base: 'Ok.' }],
    });
    // Deleted here, reworded there: theirs stays, and the reader is told.
    expect(carryCommentWork(before, without, reword(before, 'Theirs.'))).toMatchObject({
      ...clean,
      dropped: 1,
    });
  });

  it('takes a reply whose stamp alone changed on disk for unchanged', () => {
    const reply: CommentReply = { id: 'r1', text: 'Ok.', author: 'Claude', timestamp: 'soon' };
    const before = change(withA, 'a', (c) => ({ ...c, replies: [reply] }));
    const stamped = { ...reply, timestamp: '2026-01-01T00:00:00.000Z', agent: true };
    const disk = byAgent(change(withA, 'a', (c) => ({ ...c, replies: [stamped] })));
    const all = carryCommentWork(before, removeComment(before, 'a'), disk);
    expect(all).toMatchObject(clean);
    expect(get(all.text)).toBeUndefined();
    const one = carryCommentWork(before, removeReply(before, 'a', 'r1'), disk);
    expect(one).toMatchObject(clean);
    expect(replies(one.text)).toEqual([]);
    const edited = carryCommentWork(before, editReply(before, 'a', 'r1', 'Okay.'), disk);
    expect(edited).toMatchObject(clean);
    expect(get(edited.text)?.replies).toEqual([{ ...stamped, text: 'Okay.' }]);
  });

  it('says nothing of a reply whose time alone was put right', () => {
    const reply = (timestamp: string) => ({ id: 'r1', text: 'Done.', author: 'Claude', timestamp });
    const before = change(withA, 'a', (c) => ({ ...c, replies: [reply('soon')] }));
    const local = change(withA, 'a', (c) => ({
      ...c,
      replies: [reply('2026-01-01T00:00:00.000Z')],
    }));
    expect(carryCommentWork(before, local, byAgent(base))).toMatchObject(clean);
    expect(carryCommentWork(before, local, byAgent(withA))).toMatchObject(clean);
  });

  it('puts back an answer given by a button, which has no words, or counts it', () => {
    const verdict: CommentReply = {
      id: 'r1',
      text: '',
      author: 'Dennis',
      timestamp: '2026-01-01T00:00:00.000Z',
      verdict: { option: 0, label: 'Yes' },
    };
    const asking = change(withA, 'a', (c) => ({ ...c, expectsReply: true }));
    const answered = change(withA, 'a', (c) => ({
      ...c,
      replies: [verdict],
    }));
    const out = carryCommentWork(asking, answered, byAgent(asking));
    expect(out).toMatchObject(clean);
    expect(get(out.text)).toMatchObject({ replies: [{ verdict: verdict.verdict }] });
    expect(get(out.text)).not.toHaveProperty('expectsReply');
    expect(carryCommentWork(asking, answered, byAgent(base))).toMatchObject({
      ...clean,
      dropped: 1,
    });
  });

  it('moves a comment again where its new place came through, and counts one that did not', () => {
    const local = moveComment(withA, 'a', 'second');
    const moved = carryCommentWork(withA, local, withA.replace('# Plan', '# A plan'));
    expect(moved).toMatchObject(clean);
    expect(moved.text).toContain('-->second paragraph');
    const rewritten = byAgent(withA);
    expect(carryCommentWork(withA, local, rewritten)).toMatchObject({
      ...clean,
      dropped: 1,
      text: rewritten,
    });
  });

  it('moves a comment again to another copy of the same words, beside a reply', () => {
    const doc =
      'One user signs in.\n\nThen a user pays.\n\n' +
      'Nothing else happens here for quite a while.\n\nThe last user leaves.\n';
    const before = add(doc, 'a', 'user');
    const local = moveComment(before, 'a', 'user', doc.lastIndexOf('user'));
    expect(local).toContain('The last <!--');
    const disk = addReply(before, 'a', 'Agent answer.', 'Claude').replace('pays', 'pays twice');
    const out = carryCommentWork(before, local, disk);
    expect(out).toMatchObject(clean);
    expect(out.text).toContain('One user signs in.');
    expect(out.text).toContain('The last <!--');
    expect(replies(out.text)).toEqual(['Agent answer.']);
    // With the text around it changed too, the words alone could be any copy.
    const unsure = disk.replace('quite a while', 'days');
    expect(carryCommentWork(before, local, unsure)).toMatchObject({ dropped: 1, text: unsure });
  });

  it('counts a move between copies with the same text around them, which nothing tells apart', () => {
    const block = 'Every request must name the user who made it, in full.\n\n';
    const doc = `# Plan\n\n${block}Second part.\n\n${block}The end.\n`;
    const context = (raw: string) =>
      change(raw, 'a', (c) => ({ ...c, contextBefore: 'name the ', contextAfter: ' who made' }));
    const before = context(add(doc, 'a', 'user'));
    const local = context(moveComment(before, 'a', 'user', doc.lastIndexOf('user')));
    const disk = before.replace('The end.', 'The very end.');
    expect(carryCommentWork(before, local, disk)).toMatchObject({
      ...clean,
      dropped: 1,
      text: disk,
    });
  });
});

describe('builtOn', () => {
  const sent = addReply(withA, 'a', 'And how?', 'Dennis');

  it('is the write that landed unheard, whatever was added to it since', () => {
    expect(builtOn(base, [withA], byAgent(withA))).toBe(withA);
    expect(builtOn(base, [withA, sent], byAgent(withA))).toBe(withA);
    expect(builtOn(base, [withA, sent], resolveComment(sent, 'a'))).toBe(sent);
    expect(builtOn(withA, [sent], addReply(sent, 'a', 'Agent answer.', 'Claude'))).toBe(sent);
    expect(builtOn(withA, [editComment(withA, 'a', 'Why this?')], byAgent(withA))).toBe(withA);
    const reworded = editComment(withA, 'a', 'Why this?');
    expect(builtOn(withA, [reworded], byAgent(reworded))).toBe(reworded);
    const without = removeComment(withA, 'a');
    expect(builtOn(withA, [without], byAgent(without))).toBe(without);
    expect(builtOn(withA, [without], byAgent(withA))).toBe(withA);
  });

  it('is still that write when someone changed what it sent', () => {
    expect(builtOn(base, [withA, sent], editComment(withA, 'a', 'By an agent'))).toBe(withA);
    // The first never arrived: a reply only the second has is on disk.
    const two = add(withA, 'b', 'second');
    const one = editComment(two, 'a', 'Why this?');
    const both = addReply(one, 'b', 'And how?', 'Dennis');
    expect(
      builtOn(
        two,
        [one, both],
        change(both, 'b', (c) => ({ ...c, anchor: 'The' })),
      ),
    ).toBe(both);
  });

  it('is not a write whose reopen or reply delete the disk does not show', () => {
    const resolved = resolveComment(withA, 'a');
    const reopened = change(resolved, 'a', (c) => {
      const next = { ...c };
      delete next.resolved;
      delete next.status;
      return next;
    });
    expect(builtOn(resolved, [reopened], byAgent(resolved))).toBe(resolved);
    expect(builtOn(resolved, [reopened], byAgent(reopened))).toBe(reopened);
    const without = removeReply(sent, 'a', get(sent)!.replies![0].id);
    expect(builtOn(sent, [without], byAgent(sent))).toBe(sent);
    expect(builtOn(sent, [without], byAgent(without))).toBe(without);
  });

  it('is the version it was sent over when nothing landed, or it changed the prose too', () => {
    expect(builtOn(base, [], withA)).toBe(base);
    expect(builtOn(base, [withA], byAgent(base))).toBe(base);
    expect(builtOn(base, [withA.replace('# Plan', '# Plans')], withA)).toBe(base);
  });
});

describe('carryCommentWork: a save that landed without the page hearing of it', () => {
  const carry = (sent: string, local: string, disk: string, over = base) =>
    carryCommentWork(builtOn(over, [sent], disk), local, disk);

  it('takes what the reader changed on their own comment since', () => {
    const disk = byAgent(addReply(withA, 'a', 'Agent answer.', 'Claude'));
    const local = addReply(editComment(withA, 'a', 'Why this?'), 'a', 'And how?', 'Dennis');
    const out = carry(withA, local, disk);
    expect(out).toMatchObject(clean);
    expect(get(out.text)?.text).toBe('Why this?');
    expect(replies(out.text)).toEqual(['Agent answer.', 'And how?']);
    expect(get(carry(withA, resolveComment(withA, 'a'), disk).text)?.status).toBe('resolved');
    // Taken back, too.
    expect(carry(withA, base, byAgent(withA))).toMatchObject({ ...clean, text: byAgent(base) });
  });

  it('leaves what someone else changed on it since', () => {
    // An agent that rewrote the words also re-anchors the comment on them.
    const mine = change(withA, 'a', (c) => ({ ...c, contextBefore: 'x', contextAfter: 'y' }));
    const theirs = change(mine.replace('first', 'opening'), 'a', (c) => {
      const next = { ...c, anchor: 'opening', text: 'By an agent' };
      delete next.contextBefore;
      delete next.contextAfter;
      return next;
    });
    expect(carry(mine, mine, theirs)).toMatchObject({ ...clean, text: theirs });
    const out = carry(mine, addReply(mine, 'a', 'And how?', 'Dennis'), theirs);
    expect(out).toMatchObject(clean);
    expect(get(out.text)).toMatchObject({ anchor: 'opening', replies: [{ text: 'And how?' }] });
    const resolved = resolveComment(byAgent(withA), 'a');
    expect(carry(withA, withA, resolved)).toMatchObject({ ...clean, text: resolved });
  });

  it('takes a reply reworded since', () => {
    const posted = addReply(withA, 'a', 'Use the short one.', 'Dennis');
    const id = get(posted)!.replies![0].id;
    const local = editReply(posted, 'a', id, 'Use the long one.');
    const out = carry(posted, local, byAgent(posted), withA);
    expect(out).toMatchObject(clean);
    expect(replies(out.text)).toEqual(['Use the long one.']);
  });

  it('keeps words aside when nothing says how the comment came to be on disk', () => {
    const local = addReply(editComment(withA, 'a', 'Why this?'), 'a', 'And how?', 'Dennis');
    const out = carryCommentWork(base, local, withA);
    expect(out).toMatchObject({ ...clean, stranded: [{ text: 'Why this?' }] });
    expect(get(out.text)?.text).toBe('Why?');
    expect(replies(out.text)).toEqual(['And how?']);
    expect(carryCommentWork(base, withA, withA)).toMatchObject({ ...clean, text: withA });
  });
});

describe('carryCommentWork: two people at one comment', () => {
  it('keeps the answer given first, and the words of the other as a reply', () => {
    const asking = change(withA, 'a', (c) => ({ ...c, expectsReply: true }));
    const pick = (n: number, note: string) =>
      setVerdict(asking, 'a', { option: n, label: `Option ${n}` }, note, 'Dennis');
    const disk = pick(0, 'Ship it');
    const out = carryCommentWork(asking, pick(1, 'Not yet'), disk);
    expect(out).toMatchObject({ ...clean, dropped: 1 });
    expect(get(out.text)?.replies?.map((r) => [r.text, r.verdict])).toEqual([
      ['Ship it', { option: 0, label: 'Option 0' }],
      ['Not yet', undefined],
    ]);
    expect(carryCommentWork(asking, pick(1, ''), disk)).toMatchObject({ dropped: 1, text: disk });
  });

  it('never mixes two answers into one', () => {
    const asking = change(withA, 'a', (c) => ({ ...c, expectsReply: true }));
    const pick = (raw: string, n: number, note = '') =>
      setVerdict(raw, 'a', { option: n, label: `Option ${n}` }, note, 'Dennis');
    const first = pick(asking, 0);
    const theirs = pick(first, 1);
    const out = carryCommentWork(first, pick(first, 2, 'Only with a rollback'), theirs);
    expect(out).toMatchObject({
      ...clean,
      text: theirs,
      dropped: 1,
      stranded: [{ target: { mode: 'reply-edit' }, text: 'Only with a rollback' }],
    });
    // A note taken off while the other window reworded it.
    const noted = pick(asking, 0, 'Ship it');
    expect(carryCommentWork(noted, pick(noted, 0), pick(noted, 0, 'Ship it now'))).toMatchObject({
      ...clean,
      dropped: 1,
    });
    // One that was sent since stays what was sent.
    const sentOff = change(first, 'a', (c) => ({
      ...c,
      replies: c.replies!.map((r) => ({ ...r, text: 'Decided: Option 0' })),
    }));
    expect(carryCommentWork(first, pick(first, 2), sentOff)).toMatchObject({
      ...clean,
      text: sentOff,
      dropped: 1,
    });
    // Theirs untouched: the answer and its words both go.
    const mine = pick(first, 2, 'Only with a rollback');
    expect(carryCommentWork(first, mine, byAgent(first))).toMatchObject({
      ...clean,
      text: byAgent(mine),
    });
  });

  it('takes an answer given in place of one taken back', () => {
    const asking = change(withA, 'a', (c) => ({ ...c, expectsReply: true }));
    const pick = (raw: string, n: number) =>
      setVerdict(raw, 'a', { option: n, label: `Option ${n}` }, '', 'Dennis');
    const answered = pick(asking, 0);
    const out = carryCommentWork(answered, pick(clearVerdict(answered, 'a'), 1), byAgent(answered));
    expect(out).toMatchObject(clean);
    expect(get(out.text)?.replies?.map((r) => r.verdict)).toEqual([
      { option: 1, label: 'Option 1' },
    ]);
  });

  it('leaves a comment someone else moved where they put it', () => {
    const theirs = moveComment(withA, 'a', 'paragraph', withA.lastIndexOf('paragraph'));
    expect(carryCommentWork(withA, moveComment(withA, 'a', 'Plan'), theirs)).toMatchObject({
      ...clean,
      dropped: 1,
      text: theirs,
    });
    expect(carryCommentWork(withA, removeComment(withA, 'a'), theirs)).toMatchObject({
      ...clean,
      keptDeletes: 1,
      text: theirs,
    });
    expect(carryCommentWork(withA, theirs, theirs)).toMatchObject({ ...clean, text: theirs });
  });
});

describe('carryCommentWork: places and markers that look the same', () => {
  const block = 'Every request must name the user who made it, in full.\n\n';
  const doc = `# Plan\n\n${block}Second part.\n\n${block}The end.\n`;
  const second = doc.lastIndexOf('user');
  const move = (raw: string, at?: number) =>
    change(moveComment(raw, 'a', 'user', at), 'a', (c) => ({
      ...c,
      contextBefore: 'name the ',
      contextAfter: ' who made',
    }));

  it('says so when a comment was moved to two such places', () => {
    const before = add(doc, 'a', 'Second part');
    const theirs = move(before, second);
    expect(carryCommentWork(before, move(before), theirs)).toMatchObject({
      ...clean,
      dropped: 1,
      text: theirs,
    });
    expect(carryCommentWork(before, theirs, theirs)).toMatchObject({ ...clean, text: theirs });
  });

  it('keeps a comment moved to such a place from being deleted', () => {
    const before = move(add(doc, 'a', 'user'));
    const theirs = move(before, second);
    expect(carryCommentWork(before, removeComment(before, 'a'), theirs)).toMatchObject({
      ...clean,
      keptDeletes: 1,
      text: theirs,
    });
  });

  it('keeps one moved to the only copy of its words left from being deleted', () => {
    const [m] = add('15 minutes.\n', 'a', '15 minutes').split('15 minutes.');
    const at = (marked: string, copy: string) =>
      `Old section: ${marked}1 h.\n\nDifferent section: ${copy}15 minutes.\n`;
    const theirs = at('', m);
    expect(parseComments(at(m, '')).comments[0].anchorElsewhere).toBe(true);
    expect(carryCommentWork(at(m, ''), at('', ''), theirs)).toMatchObject({
      ...clean,
      keptDeletes: 1,
      text: theirs,
    });
    expect(carryCommentWork(at(m, ''), at('', ''), at(m, ''))).toMatchObject({
      ...clean,
      text: at('', ''),
    });
  });

  it('keeps the thread of each copy when a marker was copied along with its words', () => {
    const copy = withA.replace('The second paragraph.', withA.split('\n')[2]);
    const [head, tail] = [copy.lastIndexOf('The <!--'), copy.length];
    const disk =
      addReply(copy.slice(0, head), 'a', 'On the first.', 'Claude') +
      addReply(copy.slice(head, tail), 'a', 'On the copy.', 'Claude');
    const out = carryCommentWork(withA, addReply(withA, 'a', 'And how?', 'Dennis'), disk);
    expect(out).toMatchObject(clean);
    expect(
      parseComments(out.text).comments.map((c) => (c.replies ?? []).map((r) => r.text)),
    ).toEqual([
      ['On the first.', 'And how?'],
      ['On the copy.', 'And how?'],
    ]);
    expect(carryCommentWork(withA, base, disk)).toMatchObject({ keptDeletes: 1, text: disk });
  });
});

describe('carryCommentWork: a comment with no draft to bring it back', () => {
  const noDraft = () => false;
  it('is put back with its thread where its words came through', () => {
    const undone = addReply(withA, 'a', 'Agent answer.', 'Claude');
    const disk = base.replace('# Plan', '# A plan');
    const out = carryCommentWork(base, undone, disk, noDraft);
    expect(out).toMatchObject(clean);
    expect(out.text).toBe(undone.replace('# Plan', '# A plan'));
  });
  it('is counted where they did not', () => {
    const disk = base.replace('first', 'opening');
    expect(carryCommentWork(base, withA, disk, noDraft)).toMatchObject({
      ...clean,
      dropped: 1,
      text: disk,
    });
  });
});

describe('wordsOf', () => {
  it('is the comment and the replies on it, for a draft to hold', () => {
    const c = get(addReply(withA, 'a', 'And how?', 'Dennis'))!;
    expect(wordsOf(c)).toBe('Why?\n\nAnd how?');
    expect(wordsOf(get(withA)!)).toBe('Why?');
  });
});

describe('commentYieldMessage', () => {
  const none = { unchanged: false, drafts: 0, stranded: [], keptDeletes: 0, dropped: 0 };
  const stranded = (mode: 'reply-compose' | 'comment-edit') => ({
    target: { mode, commentId: 'a' },
    text: 'x',
    base: '',
  });

  it('says nothing when all of it was put back', () => {
    expect(commentYieldMessage(none)).toBeNull();
  });

  it('says what came back as a draft, what was kept and what to make again', () => {
    expect(commentYieldMessage({ ...none, unchanged: true })).toBe(
      'The file changed on disk. Showing the new version.',
    );
    expect(commentYieldMessage({ ...none, drafts: 1 })).toBe(
      "The file changed on disk before your comment saved. It's back as a draft.",
    );
    expect(commentYieldMessage({ ...none, stranded: [stranded('reply-compose')] })).toBe(
      'The file changed on disk before your change saved. Your reply is kept aside at the top of the page.',
    );
    expect(
      commentYieldMessage({ ...none, stranded: [stranded('comment-edit')], keptDeletes: 1 }),
    ).toBe(
      'The file changed on disk before your changes saved. Your edit is kept aside at the top of the page. A comment you deleted has changed since, so it was kept.',
    );
    expect(commentYieldMessage({ ...none, dropped: 1 })).toBe(
      'The file changed on disk before your change saved. Make it again on the new version.',
    );
    expect(commentYieldMessage({ ...none, drafts: 2, dropped: 1 })).toBe(
      'The file changed on disk before your changes saved. Your new comments are back as drafts. Make the rest again.',
    );
  });
});
