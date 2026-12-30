import { describe, expect, it } from 'vitest';
import {
  againKey,
  computeAnsweredCommentIds,
  computeUserRepliedLast,
  isCommentSent,
  isWordingKnown,
  replyKey,
  type Sent,
  standingKeys,
  toRevisit,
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
  const at = (comments: MdComment[], revisit?: (c: MdComment) => string | null) =>
    standingKeys(comments, '/a.md', revisit);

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

  it('is judged in the file it stands in, though a copy holds the same ids', () => {
    const [was, now] = [own(), own({ text: 'Shorten it' })];
    const [here, there] = [standingKeys([was], '/a.md'), standingKeys([now], '/copy.md')];
    const both = sentAs(here, there);
    expect(isCommentSent('c1', [both], here)).toBe(true);
    expect(isCommentSent('c1', [both], there)).toBe(true);
    // Reworded here to what the copy says: that never went out about this file.
    expect(isCommentSent('c1', [both], standingKeys([now], '/a.md'))).toBe(false);
    // A copy the review took on after the send has had nothing sent from it.
    expect(isCommentSent('c1', [sentAs(here)], there)).toBe(false);
    expect(isCommentSent('c1', [sentAs(here)], standingKeys([was], '/copy.md'))).toBe(false);
  });

  it('takes the keys of an earlier version, which named no file', () => {
    const replied = (text: string) =>
      own({ replies: [stamped(true, 'r1'), stamped(false, 'r2', text)] });
    const sent = {
      commentIds: new Set(['c1']),
      keys: new Set([replyKey(replied('one').replies![1])]),
    };
    expect(isCommentSent('c1', [sent], at([replied('one')]))).toBe(true);
    expect(isCommentSent('c1', [sent], at([replied('two')]))).toBe(false);
  });
});

describe('isWordingKnown', () => {
  const keys = (file: string, text: string) => standingKeys([comment({ text })], file).get('c1')!;
  const sent = (...sentKeys: string[]): Sent => ({
    commentIds: new Set(['c1']),
    keys: new Set(sentKeys),
  });

  it('is for the file it was sent from, in whichever wording', () => {
    const now = keys('/a.md', 'now');
    expect(isWordingKnown(sent(), now)).toBe(false);
    expect(isWordingKnown(sent(...keys('/a.md', 'was')), now)).toBe(true);
    expect(isWordingKnown(sent(...keys('/copy.md', 'now')), now)).toBe(false);
    expect(isWordingKnown(sent(...now), undefined)).toBe(false);
  });
});

describe('toRevisit', () => {
  const keys = (file: string, id = 'c1', text = 'Cut this') =>
    standingKeys([comment({ id, text })], file).get(id)!;
  const before = (ids: string[], ...sent: string[]): Sent => ({
    commentIds: new Set(ids),
    keys: new Set(sent),
  });

  it('names the reopened comments, whatever their ids hold', () => {
    const ids = ['c1', 'a~b', 'text~1~c'];
    const again = ids.flatMap((id) =>
      ['r~1', 'r~2'].flatMap(
        (wish) => standingKeys([comment({ id })], '/a.md', (c) => againKey(c.id, wish)).get(id)!,
      ),
    );
    expect(toRevisit(ids, again, before([]))).toEqual(ids);
    expect(toRevisit(ids, ['r1~abc', ...keys('/a.md')], before([]))).toEqual([]);
  });

  // An answer to what it said before can still land after this send.
  it('names the ones that were sent before, whatever has changed on them', () => {
    const batch = [...keys('/a.md', 'c1', 'Shorten this'), ...keys('/a.md', 'c2')];
    const sent = before(['c1', 'c3'], ...keys('/a.md'), ...keys('/a.md', 'c3'));
    expect(toRevisit(['c1', 'c2'], batch, sent)).toEqual(['c1']);
    const replied = standingKeys([comment({ replies: [reply('Dennis', 'r2')] })], '/a.md');
    const sentOnce = before(['c1'], ...standingKeys([comment()], '/a.md').get('c1')!);
    expect(toRevisit(['c1'], replied.get('c1')!, sentOnce)).toEqual(['c1']);
  });

  // Sent from a window that had not heard that another one sent it.
  it('leaves out one that stands as it last went out', () => {
    const thread = comment({ replies: [reply('Claude')] });
    const again = standingKeys([thread], '/a.md', (c) => againKey(c.id, 'r1')).get('c1')!;
    expect(toRevisit(['c1'], again, before(['c1'], ...again))).toEqual([]);
    // Put back as it once was, it has changed since.
    const other = keys('/a.md', 'c1', 'Shorten this');
    const sent = before(['c1'], ...keys('/a.md'), ...other);
    expect(toRevisit(['c1'], other, sent)).toEqual([]);
    expect(toRevisit(['c1'], keys('/a.md'), sent)).toEqual(['c1']);
  });

  it('takes a reply for news on its own comment only, and once', () => {
    const of = (...comments: MdComment[]) => [...standingKeys(comments, '/a.md').values()].flat();
    const [one, two] = [comment(), comment({ id: 'c2' })];
    const replied = { ...two, replies: [reply('Dennis')] };
    const sent = before(['c1', 'c2'], ...of(one, two));
    expect(toRevisit(['c1', 'c2'], of(one, replied), sent)).toEqual(['c2']);
    // It answered a question of the agent's, which goes on record with no file.
    const answered = before(['c1', 'c2'], ...of(one, two), replyKey(reply('Dennis')));
    expect(toRevisit(['c1', 'c2'], of(one, replied), answered)).toEqual([]);
  });

  // The prompt names a comment by its id, which the file the agent answered in
  // has too: it would answer there again.
  it('leaves out one that was only sent from a copy of its file', () => {
    const sent = before(['c1'], ...keys('/a.md'));
    expect(toRevisit(['c1'], keys('/copy.md'), sent)).toEqual([]);
    const both = [...keys('/copy.md'), ...keys('/a.md', 'c1', 'Shorten this')];
    expect(toRevisit(['c1'], both, sent)).toEqual(['c1']);
    // Nor for a reply in the copy.
    const replied = comment({ text: 'Cut this', replies: [reply('Dennis')] });
    const inCopy = standingKeys([replied], '/copy.md').get('c1')!;
    expect(toRevisit(['c1'], [...inCopy, ...keys('/a.md')], sent)).toEqual([]);
  });

  it('goes by the id where no wording is on record, or none came along', () => {
    expect(toRevisit(['c1'], keys('/a.md'), before(['c1']))).toEqual(['c1']);
    expect(toRevisit(['c1'], [], before(['c1'], ...keys('/a.md')))).toEqual(['c1']);
  });
});
