import { describe, expect, it } from 'vitest';
import {
  againKey,
  computeAnsweredCommentIds,
  computeUserRepliedLast,
  hasCaughtUp,
  isCommentSent,
  replyKey,
  revisitedIds,
  shownAsSent,
  type Sent,
  standingKeys,
} from './answered-comments';
import type { MdComment, CommentReply } from '../types';

function comment(over: Partial<MdComment> = {}): MdComment {
  return {
    id: 'c1',
    anchor: 'the rate limit',
    text: 'Is this per tenant?',
    author: 'Dennis',
    timestamp: '2026-08-26T09:00:00.000Z',
    ...over,
  };
}

const reply = (author: string, id = 'r1'): CommentReply => ({
  id,
  text: 'text',
  author,
  timestamp: '2026-08-26T09:05:00.000Z',
});

// `author` is a required string on CommentReply, so the parser will not
// produce this. Markers are hand-editable and agent-written, though, and this
// is a render path, so the guard defends against a file the types say cannot
// exist. The cast is the only way to say that in a test.
const unattributedReply = {
  id: 'r1',
  text: 'text',
  timestamp: '2026-08-26T09:05:00.000Z',
} as unknown as CommentReply;

describe('computeAnsweredCommentIds', () => {
  it('marks a comment an agent replied to', () => {
    const ids = computeAnsweredCommentIds([comment({ replies: [reply('Claude')] })]);
    expect([...ids]).toEqual(['c1']);
  });

  it('does not mark a comment whose only reply is from its own author', () => {
    const ids = computeAnsweredCommentIds([comment({ replies: [reply('Dennis')] })]);
    expect(ids.size).toBe(0);
  });

  it('does not mark a comment with no replies', () => {
    expect(computeAnsweredCommentIds([comment()]).size).toBe(0);
  });

  it('ignores an unattributed reply rather than counting it as an answer', () => {
    // A false positive hides a question that never got answered, which is the
    // failure this whole indicator exists to prevent.
    const ids = computeAnsweredCommentIds([comment({ replies: [unattributedReply] })]);
    expect(ids.size).toBe(0);
    const empty = computeAnsweredCommentIds([comment({ replies: [reply('')] })]);
    expect(empty.size).toBe(0);
  });

  it('marks an agent-raised question once the reader answers it', () => {
    // mdr_ask posts a question authored by the agent. The reader's inline
    // reply answers it, and the thread is settled in that direction too.
    const ids = computeAnsweredCommentIds([
      comment({ author: 'Claude', replies: [reply('Dennis')] }),
    ]);
    expect([...ids]).toEqual(['c1']);
  });

  it('does not depend on who is reading, so a rename cannot rewrite history', () => {
    // The earlier version compared against the reader's live display name.
    // Renaming yourself made every comment you had self-replied to flip to
    // answered at once. Both names now come from the file, so the result is a
    // function of the document alone.
    const doc = [comment({ replies: [reply('Dennis')] })];
    expect(computeAnsweredCommentIds(doc).size).toBe(0);
    expect(computeAnsweredCommentIds(doc).size).toBe(0);
    expect(computeAnsweredCommentIds.length).toBe(1);
  });
});

describe('the agent stamp on a reply (#102)', () => {
  it("does not count a colleague's reply, which mdr's own UI stamps as a person's", () => {
    const withColleague = comment({ replies: [{ ...reply('Priya'), agent: false }] });
    expect(computeAnsweredCommentIds([withColleague]).has('c1')).toBe(false);
  });

  it('does not count your own follow-up after a rename', () => {
    const afterRename = comment({ replies: [{ ...reply('Dennis J'), agent: false }] });
    expect(computeAnsweredCommentIds([afterRename]).has('c1')).toBe(false);
  });

  it("counts an agent's reply, even one that happens to share the comment's author name", () => {
    const sameName = comment({ replies: [{ ...reply('Dennis'), agent: true }] });
    expect(computeAnsweredCommentIds([sameName]).has('c1')).toBe(true);
  });

  it('falls back to comparing names for a reply written before the stamp existed', () => {
    expect(computeAnsweredCommentIds([comment({ replies: [reply('Claude')] })]).has('c1')).toBe(
      true,
    );
    expect(computeAnsweredCommentIds([comment({ replies: [reply('Dennis')] })]).has('c1')).toBe(
      false,
    );
  });

  it('falls back to names when a hand-edited stamp is not a boolean', () => {
    const odd = { ...reply('Claude'), agent: 'true' } as unknown as CommentReply;
    expect(computeAnsweredCommentIds([comment({ replies: [odd] })]).has('c1')).toBe(true);
  });
});

const stamped = (agent: boolean, id: string, text = 'text'): CommentReply => ({
  ...reply(agent ? 'Claude' : 'Dennis', id),
  text,
  agent,
});

describe('replyKey', () => {
  it('starts with the reply id and is stable for the same reply', () => {
    const r = stamped(false, 'r1', 'Please keep the old name.');
    expect(replyKey(r)).toMatch(/^r1~[0-9a-z]+$/);
    expect(replyKey(r)).toBe(replyKey({ ...r }));
  });

  it('changes when the text is edited, though the id stays', () => {
    const before = stamped(false, 'r1', 'Please keep the old name.');
    const after = { ...before, text: 'Please keep the old name, but add an alias.' };
    expect(replyKey(after)).not.toBe(replyKey(before));
  });

  it('ignores everything but the id and the text', () => {
    const r = stamped(false, 'r1', 'same');
    expect(replyKey({ ...r, timestamp: '2030-01-01T00:00:00.000Z', author: 'Someone' })).toBe(
      replyKey(r),
    );
  });

  it('tells apart texts that differ by one character, and an empty text from a missing one', () => {
    expect(replyKey(stamped(false, 'r1', 'a'))).not.toBe(replyKey(stamped(false, 'r1', 'b')));
    const missing = { id: 'r1', author: 'Dennis', timestamp: 't' } as unknown as CommentReply;
    expect(replyKey(missing)).toBe(replyKey(stamped(false, 'r1', '')));
  });
});

describe('computeUserRepliedLast', () => {
  it('maps a thread whose last reply is the reviewer’s to that reply’s key', () => {
    const last = stamped(false, 'r2');
    const c = comment({ replies: [stamped(true, 'r1'), last] });
    expect(computeUserRepliedLast([c])).toEqual(new Map([['c1', replyKey(last)]]));
  });

  it('maps to the newest reply when the reviewer replied more than once', () => {
    const newest = stamped(false, 'r3');
    const c = comment({ replies: [stamped(true, 'r1'), stamped(false, 'r2'), newest] });
    expect(computeUserRepliedLast([c])).toEqual(new Map([['c1', replyKey(newest)]]));
  });

  it('gives an edited reply a new key', () => {
    const sent = comment({ replies: [stamped(true, 'r1'), stamped(false, 'r2', 'first draft')] });
    const edited = comment({
      replies: [stamped(true, 'r1'), stamped(false, 'r2', 'corrected draft')],
    });
    expect(computeUserRepliedLast([edited]).get('c1')).not.toBe(
      computeUserRepliedLast([sent]).get('c1'),
    );
  });

  it('excludes a thread the agent answered last', () => {
    const c = comment({ replies: [stamped(false, 'r1'), stamped(true, 'r2')] });
    expect(computeUserRepliedLast([c])).toEqual(new Map());
  });

  it('excludes a resolved thread the reviewer replied to last', () => {
    const c = comment({
      replies: [stamped(true, 'r1'), stamped(false, 'r2')],
      status: 'resolved',
      resolved: true,
    });
    expect(computeUserRepliedLast([c])).toEqual(new Map());
  });

  it('excludes a thread with no replies', () => {
    expect(computeUserRepliedLast([comment()])).toEqual(new Map());
  });

  it('falls back to author comparison for unstamped replies', () => {
    const last = reply('Dennis', 'r2');
    const own = comment({ replies: [reply('Claude', 'r1'), last] });
    expect(computeUserRepliedLast([own])).toEqual(new Map([['c1', replyKey(last)]]));
  });
});

describe('isCommentSent', () => {
  const own = (over: Partial<MdComment> = {}) => comment(over);
  /** One review's record, after it sent the comment as each of these in turn. */
  const sentAs = (...states: Map<string, string[]>[]): Sent => ({
    commentIds: new Set(['c1']),
    keys: new Set(states.flatMap((s) => s.get('c1')!)),
  });
  const at = standingKeys;

  it('is false for an id that was never sent, and true once it was', () => {
    expect(isCommentSent('c1', [], at([own()]))).toBe(false);
    expect(isCommentSent('c1', [sentAs(at([own()]))], at([own()]))).toBe(true);
  });

  it('is false once it is reworded, until that goes out', () => {
    const reworded = at([own({ text: 'Shorten it' })]);
    expect(isCommentSent('c1', [sentAs(at([own()]))], reworded)).toBe(false);
    expect(isCommentSent('c1', [sentAs(at([own()]), reworded)], reworded)).toBe(true);
    // Put back: the agent has the other wording now.
    expect(isCommentSent('c1', [sentAs(at([own()]), reworded)], at([own()]))).toBe(false);
  });

  it('goes by the id alone for one sent before wordings were recorded', () => {
    const sent = { commentIds: new Set(['c1']), keys: new Set<string>() };
    expect(isCommentSent('c1', [sent], at([own({ text: 'anything' })]))).toBe(true);
  });

  it("is false for the reviewer's new or edited reply, until that goes out", () => {
    const first = at([own({ replies: [stamped(true, 'r1'), stamped(false, 'r2', 'one')] })]);
    const edited = at([own({ replies: [stamped(true, 'r1'), stamped(false, 'r2', 'two')] })]);
    expect(isCommentSent('c1', [sentAs(at([own()]))], first)).toBe(false);
    expect(isCommentSent('c1', [sentAs(at([own()]), first)], first)).toBe(true);
    expect(isCommentSent('c1', [sentAs(first)], edited)).toBe(false);
    // Put back: the agent has the other one now.
    expect(isCommentSent('c1', [sentAs(first, edited)], first)).toBe(false);
    expect(isCommentSent('c1', [sentAs(edited, first)], first)).toBe(true);
  });

  it('is false once the reader wants it looked at again, until that goes out', () => {
    const answered = own({ replies: [stamped(true, 'r1')] });
    const again = at([answered], (c) => againKey(c.id, 'r1~x'));
    expect(isCommentSent('c1', [sentAs(at([answered]))], again)).toBe(false);
    expect(isCommentSent('c1', [sentAs(again)], again)).toBe(true);
    // The agent answers it anew.
    expect(isCommentSent('c1', [sentAs(again)], at([answered]))).toBe(true);
    // Reopened, then resolved after all: nothing to look at.
    const closed = own({ replies: [stamped(true, 'r1')], status: 'resolved', resolved: true });
    expect(at([closed], (c) => againKey(c.id, 'r1~x'))).toEqual(at([closed]));
  });

  it('asks one review for all of it, not each for a part', () => {
    const reworded = at([own({ text: 'Shorten it' })]);
    const [old, now] = [sentAs(at([own()])), sentAs(reworded)];
    expect(isCommentSent('c1', [old, now], reworded)).toBe(true);
    expect(isCommentSent('c1', [now, old], reworded)).toBe(true);
    expect(isCommentSent('c1', [old, { ...now, commentIds: new Set() }], reworded)).toBe(false);
  });
});

describe('revisitedIds', () => {
  it('names the comments to look at again, whatever their ids hold', () => {
    const ids = ['c1', 'a~b', 'text~1~c'];
    const keys = ids.flatMap((id) => [
      ...standingKeys([comment({ id })]).get(id)!,
      againKey(id, 'r~1'),
      againKey(id, 'r~2'),
    ]);
    expect(revisitedIds([...keys, 'r1~abc'])).toEqual(ids);
  });
});

describe('hasCaughtUp', () => {
  const sent = (ids: string[], ...keys: string[]): Sent => ({
    commentIds: new Set(ids),
    keys: new Set(keys),
  });
  const [a, b] = ['text~a~c1', 'text~b~c1'];

  it('is once the review reports the comments, each as it was sent last', () => {
    expect(hasCaughtUp(sent(['c1']), sent(['c1', 'c2']))).toBe(false);
    expect(hasCaughtUp(sent(['c1']), sent(['c1'], a))).toBe(false);
    expect(hasCaughtUp(sent(['c1'], a), sent(['c1'], a))).toBe(true);
    // Put back and sent again: the review has only heard of it from before.
    expect(hasCaughtUp(sent(['c1'], a, b), sent(['c1'], a))).toBe(false);
    expect(hasCaughtUp(sent(['c1'], b, a), sent(['c1'], a))).toBe(true);
  });
});

describe('shownAsSent', () => {
  const [A, COPY] = ['/a.md', '/copy.md'];
  const review = (id: string, filePaths: string[], ids: string[], ...keys: string[]) => ({
    id,
    filePaths,
    sentCommentIds: ids,
    sentReplyIds: keys,
  });
  const file = (...entries: [string, string[]][]) => new Map(entries);
  const none = new Map<string, Sent>();

  it('lists what any review or this tab has sent as it stands, once each', () => {
    const standing = new Map([
      [A, file(['c1', []], ['c2', ['r2~b']], ['c3', ['r3~a']], ['c4', []])],
    ]);
    const reviews = [
      review('one', [A], ['c1', 'c2'], 'r2~a'),
      review('two', [A], ['c1', 'c3'], 'r3~a'),
    ];
    expect(shownAsSent(A, reviews, none, standing)).toEqual(['c1', 'c3']);
    const justSent = new Map([['two', { commentIds: new Set(['c2']), keys: new Set(['r2~b']) }]]);
    expect(shownAsSent(A, reviews, justSent, standing).sort()).toEqual(['c1', 'c2', 'c3']);
  });

  it('goes by the file it is asked about, not by a copy with the same ids', () => {
    const [was, now] = ['text~a~c1', 'text~b~c1'];
    const standing = new Map([
      [A, file(['c1', [was]])],
      [COPY, file(['c1', [now]])],
    ]);
    expect(shownAsSent(A, [review('one', [A], ['c1'], was)], none, standing)).toEqual(['c1']);
    const both = (...keys: string[]) => [review('one', [A, COPY], ['c1'], ...keys)];
    // A review of both sent the comment as each has it, so neither is behind.
    expect(shownAsSent(A, both(was, now), none, standing)).toEqual(['c1']);
    expect(shownAsSent(COPY, both(was, now), none, standing)).toEqual(['c1']);
    // Reworded in one, it has to go out again.
    expect(shownAsSent(COPY, both(was), none, standing)).toEqual([]);
  });
});
