import { describe, expect, it } from 'vitest';
import type { MdComment } from '../types';
import {
  canHandOff,
  changedSinceGiven,
  finishedBy,
  copiedMessage,
  formatGivenAt,
  givenMark,
  givenMarks,
  handoffState,
  hasEditsToTell,
  isGiven,
  isReplaced,
  isSendNews,
  isUndone,
  revisitKey,
  parseRecord,
  recordEditTold,
  recordGiven,
  recordNotSent,
  recordOpenedAgain,
  recordReopened,
  recordReworded,
  recordSending,
  recordUndone,
  recordWrite,
  wasOlderCopy,
  wasVersion,
  wentOn,
  wordsKey,
  type HandedOffRecord,
} from './handed-off';
import { replyKey } from './answered-comments';
import { hashDocKey } from './comment-drafts';
import { serializeComment } from './comment-parser';
import { textKeyOf } from './reader-edits';

const comment = (id: string, over: Partial<MdComment> = {}): MdComment => ({
  id,
  anchor: 'x',
  text: `text of ${id}`,
  author: 'Dana',
  timestamp: '2026-01-01T00:00:00.000Z',
  ...over,
});
const reply = (id: string, text: string, agent: boolean) => ({
  id,
  text,
  author: agent ? 'Claude' : 'Dana',
  timestamp: '2026-01-01T00:00:00.000Z',
  agent,
});
const AT = 1_000;
const given = (...comments: MdComment[]) => recordGiven(undefined, { comments }, AT);
/** What a review sent, by key. */
const went =
  (...keys: string[]) =>
  (key: string) =>
    keys.includes(key);

describe('what counts as given', () => {
  it('counts only comments added since the handoff', () => {
    const [a, b, c] = [comment('a'), comment('b'), comment('c')];
    expect(handoffState(undefined, [a, b], '')).toEqual({ fresh: 2, edited: false, givenAt: null });
    const record = given(a, b);
    expect(handoffState(record, [a, b], '')).toEqual({ fresh: 0, edited: false, givenAt: AT });
    expect(handoffState(record, [a, b, c], '')).toEqual({ fresh: 1, edited: false, givenAt: null });
  });

  it('counts a comment again once its text changes', () => {
    const record = given(comment('a'));
    expect(isGiven(record, comment('a', { text: 'reworded' }))).toBe(false);
    // So is a review that sent the new text.
    expect(isSendNews(record, comment('a', { text: 'reworded' }), went())).toBe(true);
    // Unless the review cannot say which text that was.
    expect(isSendNews(record, comment('a', { text: 'reworded' }), went(), false)).toBe(false);
    expect(isSendNews(record, comment('b'), went(), false)).toBe(true);
  });

  it("counts a comment again for the reader's next reply, not for the agent's", () => {
    const record = given(comment('a', { replies: [reply('r1', 'also this', false)] }));
    const answered = [reply('r1', 'also this', false), reply('r2', 'Done', true)];
    expect(isGiven(record, comment('a', { replies: answered }))).toBe(true);
    const back = comment('a', { replies: [...answered, reply('r3', 'Not quite', false)] });
    expect(isGiven(record, back)).toBe(false);
    expect(isSendNews(record, back, went())).toBe(true);
    // An edited reply reads differently, so it is new too, and so is the first
    // one put back once the edited one went out.
    const edited = comment('a', { replies: [reply('r1', 'and that', false)] });
    expect(isGiven(record, edited)).toBe(false);
    const both = recordGiven(record, { comments: [edited] }, AT);
    expect(isGiven(both, edited)).toBe(true);
    const first = comment('a', { replies: [reply('r1', 'also this', false)] });
    expect(isGiven(both, first)).toBe(false);
    expect(isGiven(recordGiven(both, { comments: [first] }, AT), first)).toBe(true);
  });

  // The reader said thanks and resolved it, and no Send took that.
  it('has nothing to hear about a reply that stayed behind', () => {
    const thanks = reply('r2', 'Thanks', false);
    const over = comment('a', { replies: [reply('r1', 'Done', true), thanks], status: 'resolved' });
    const record = recordGiven(undefined, { comments: [comment('a')], byReview: true }, AT);
    expect(isGiven(record, over)).toBe(false);
    expect(isSendNews(record, over, went())).toBe(false);
    expect(isSendNews(record, over, went(replyKey(thanks)))).toBe(true);
    // That it was a review that sent it still is, when Hand off had copied it.
    expect(isSendNews(given(comment('a')), over, went())).toBe(true);
  });

  it("knows an agent's thread by the reader's reply on it", () => {
    const thread = (text: string) =>
      comment('q', { author: 'Claude', agentInitiated: true, replies: [reply('r1', text, false)] });
    const record = given(thread('Yes'));
    expect(isGiven(record, thread('Yes'))).toBe(true);
    expect(isGiven(record, thread('No'))).toBe(false);
    expect(isGiven(record, comment('q', { agentInitiated: true }))).toBe(false);
  });

  it('counts a reopened comment again, until it goes out again', () => {
    const own = comment('a');
    const thread = comment('q', { agentInitiated: true, replies: [reply('r1', 'Yes', false)] });
    for (const c of [own, thread]) {
      const record = recordReopened(given(own, thread), c, AT);
      expect(isGiven(record, c)).toBe(false);
      // A review that sent it before it was reopened has not sent it since.
      expect(isSendNews(record, c, went(replyKey(reply('r1', 'Yes', false))))).toBe(false);
      expect(isGiven(recordGiven(record, { comments: [c] }, AT), c)).toBe(true);
    }
    // Replied on since, it goes out for that: the reopening is over with.
    const more = reply('r2', 'Once more', false);
    const replied = comment('a', { replies: [more] });
    const reopened = recordReopened(given(own), own, AT);
    expect(isSendNews(reopened, replied, went())).toBe(false);
    expect(isSendNews(reopened, replied, went(replyKey(more)))).toBe(true);
    const sentAgain = recordGiven(reopened, { comments: [replied], byReview: true }, AT);
    expect(isGiven(sentAgain, replied)).toBe(true);
    expect(isSendNews(sentAgain, replied, went(replyKey(more)))).toBe(false);
    // One never given has nothing to forget.
    const record = given(own);
    expect(recordReopened(record, comment('b'), AT)).toBe(record);
  });

  // The page can hear of the send and of the agent's answer to it at once.
  it('counts a reopened comment that went out as given, answered already or not', () => {
    const thread = (...replies: ReturnType<typeof reply>[]) => comment('a', { replies });
    const [ask, done] = [reply('r1', 'Also this', false), reply('r2', 'Done', true)];
    const [more, again] = [reply('r3', 'Not quite', false), reply('r4', 'Fixed', true)];
    const answered = thread(ask, done);
    const record = recordReopened(given(answered), answered, AT)!;
    // What went out before it was reopened is not news.
    expect(isSendNews(record, answered, went(replyKey(ask)))).toBe(false);
    const wish = revisitKey(record, answered)!;
    expect(isSendNews(record, thread(ask, done, again), went(wish))).toBe(true);
    const both = went(replyKey(ask), replyKey(more));
    expect(isSendNews(record, thread(ask, done, more, again), both)).toBe(true);
    const settled = recordGiven(record, { comments: [thread(ask, done, more, again)] }, AT);
    expect(isGiven(settled, thread(ask, done, more, again))).toBe(true);
  });

  it('keeps what an earlier handoff gave when a review sends more', () => {
    const record = recordGiven(given(comment('a')), { comments: [comment('b')] }, AT + 1);
    expect(isGiven(record, comment('a'))).toBe(true);
    expect(isGiven(record, comment('b'))).toBe(true);
    expect(record.at).toBe(AT + 1);
  });

  it('forgets the longest unseen first when a file has a great many', () => {
    const many = Array.from({ length: 500 }, (_, i) => comment(`c${i}`));
    let record = recordGiven(given(...many), { comments: [many[0]] }, AT);
    record = recordGiven(record, { comments: [comment('last')] }, AT);
    expect(isGiven(record, many[0])).toBe(true);
    expect(isGiven(record, many[1])).toBe(false);
    expect(isGiven(record, comment('last'))).toBe(true);
  });
});

describe('the mark a card carries', () => {
  const [a, b] = [comment('a'), comment('b')];

  it('tells what a review sent from what was copied, by the last way out', () => {
    const sent = recordGiven(given(a), { comments: [b], byReview: true }, AT + 1);
    expect([a, b].map((c) => givenMark(sent, c))).toEqual(['handed-off', 'sent']);
    const copied = recordGiven(sent, { comments: [a, b] }, AT + 2);
    expect([a, b].map((c) => givenMark(copied, c))).toEqual(['handed-off', 'handed-off']);
    const again = recordGiven(copied, { comments: [a], byReview: true }, AT + 3);
    expect(givenMark(again, a)).toBe('sent');
  });

  it('comes off once the comment is not what the agent has', () => {
    const record = recordGiven(undefined, { comments: [a], byReview: true }, AT);
    expect(givenMark(undefined, a)).toBeNull();
    expect(givenMark(record, b)).toBeNull();
    expect(givenMark(record, { ...a, text: 'reworded' })).toBeNull();
    expect(givenMark(record, { ...a, replies: [reply('r1', 'more', false)] })).toBeNull();
    expect(givenMark(recordReopened(record, a, AT), a)).toBeNull();
  });

  it('goes by what the open review sent while that review offers the rest again', () => {
    const question = comment('q', { agentInitiated: true, replies: [reply('r1', 'yes', false)] });
    const before = recordGiven(undefined, { comments: [a, b, question], byReview: true }, 1);
    const marks = (onOffer: boolean) =>
      Object.fromEntries(givenMarks([a, b, question], before, new Set(['b']), onOffer));
    expect(marks(false)).toEqual({ a: 'sent', b: 'sent', q: 'sent' });
    // An answer is not on offer: it went back with the question.
    expect(marks(true)).toEqual({ b: 'sent', q: 'sent' });
  });
});

describe('a comment to look at again', () => {
  const answer = reply('r1', 'Done', true);
  const thread = comment('a', { replies: [answer] });

  it.each([
    ['reworded', recordReworded],
    ['reopened', recordReopened],
  ])("is one the reader %s after the agent's answer, until the agent answers again", (_h, note) => {
    for (const before of [undefined, given(thread)]) {
      const record = note(before, thread, AT);
      expect(revisitKey(before, thread)).toBeNull();
      expect(revisitKey(record, thread)).not.toBeNull();
      // A copy may never be pasted, so handing it off settles nothing.
      const handed = recordGiven(record, { comments: [thread] }, AT);
      expect(revisitKey(handed, thread)).not.toBeNull();
      const back = (...more: ReturnType<typeof reply>[]) =>
        comment('a', { replies: [answer, ...more] });
      expect(revisitKey(handed, back(reply('r2', 'Fixed', true)))).toBeNull();
      expect(revisitKey(handed, back(reply('r2', 'Also', false)))).toBeNull();
    }
  });

  it('is a new wish each time, also after the same answer', () => {
    const once = recordReopened(given(thread), thread, AT);
    const twice = recordReopened(once, thread, AT + 1);
    expect(revisitKey(twice, thread)).not.toBe(revisitKey(once, thread));
  });

  it('is read from a record that noted the answer alone', () => {
    const record = { ...given(thread), again: { a: replyKey(answer) } };
    expect(revisitKey(record, thread)).not.toBeNull();
    expect(revisitKey({ ...record, again: { a: 'r0~x' } }, thread)).toBeNull();
  });

  it('is not one the agent has yet to answer', () => {
    for (const c of [comment('a'), comment('a', { replies: [reply('r1', 'And this', false)] })]) {
      expect(recordReworded(undefined, c, AT)).toBeUndefined();
      expect(revisitKey(recordReopened(given(c), c, AT), c)).toBeNull();
    }
  });

  it('is remembered on a file nothing was handed off from, past an edit undone', () => {
    let record = recordReworded(undefined, thread, AT);
    record = recordWrite(recordWrite(record, 'A', 'B'), 'B', 'A');
    expect(revisitKey(record, thread)).not.toBeNull();
  });
});

describe('a comment changed since it was given', () => {
  const reworded = comment('a', { text: 'reworded' });

  it('is one of the reader, reworded, answered back or reopened, that no agent has as it is', () => {
    const record = given(comment('a'), comment('q', { agentInitiated: true }));
    expect(changedSinceGiven(record, comment('a'))).toBe(false);
    expect(changedSinceGiven(record, reworded)).toBe(true);
    const back = comment('a', { replies: [reply('r', 'And this?', false)] });
    expect(changedSinceGiven(record, back)).toBe(true);
    // An answer after it can still be to what the agent was given before.
    const answered = { ...back, replies: [...back.replies!, reply('r2', 'Done', true)] };
    expect(changedSinceGiven(record, answered)).toBe(true);
    expect(changedSinceGiven(recordReopened(record, comment('a'), 5)!, comment('a'))).toBe(true);
    // Never given, or the agent's own question.
    expect(changedSinceGiven(record, comment('b'))).toBe(false);
    const asked = comment('q', { agentInitiated: true, replies: [reply('r', 'Yes', false)] });
    expect(changedSinceGiven(record, asked)).toBe(false);
  });

  it('is not one whose newest reply went out, unless an earlier one was edited since', () => {
    // A send notes the newest reply only.
    const [r1, r2] = [reply('r1', 'One', false), reply('r2', 'Two', false)];
    const thread = comment('a', { replies: [r1, r2] });
    const wentOut = (key: string) => key === replyKey(r2);
    const record = recordGiven(undefined, { comments: [thread], wentOut }, AT);
    expect(changedSinceGiven(record, thread)).toBe(false);
    // The one before it went out with it, so a correction to that is news.
    const corrected = comment('a', { replies: [reply('r1', 'One, no', false), r2] });
    expect(changedSinceGiven(record, corrected)).toBe(true);
    const more = comment('a', { replies: [r1, r2, reply('r3', 'Three', false)] });
    expect(changedSinceGiven(record, more)).toBe(true);

    // The page hears of a send some seconds after it: a first reply that reads otherwise
    // than it was last given may have been put right after the agent read it.
    const first = given(comment('a', { replies: [r1] }));
    const heard = recordGiven(first, { comments: [corrected], wentOut }, AT);
    expect(changedSinceGiven(heard, corrected)).toBe(true);
    expect(changedSinceGiven(recordGiven(first, { comments: [thread], wentOut }, AT), thread)).toBe(
      false,
    );

    const all = given(thread);
    const edited = comment('a', { replies: [reply('r1', 'One, that is', false), r2] });
    expect(changedSinceGiven(all, thread)).toBe(false);
    expect(changedSinceGiven(all, edited)).toBe(true);
  });

  it('has a key of its own for each wording, whatever the agent says or does', () => {
    const { a } = { a: comment('a', { replies: [reply('r1', 'Or June?', false)] }) };
    const same = { ...a, resolved: true, replies: [...a.replies!, reply('r2', 'Done', true)] };
    expect(wordsKey(same)).toBe(wordsKey(a));
    const others = [
      { ...a, text: 'new' },
      { ...a, id: 'b' },
      { ...a, replies: [reply('r1', 'Or July?', false)] },
      { ...a, replies: [reply('r1', 'Or July?', false), reply('r3', 'Or May?', false)] },
      { ...a, replies: [...a.replies!, reply('r3', 'Or May?', false)] },
      { ...a, replies: undefined },
    ];
    expect(new Set([a, ...others].map(wordsKey)).size).toBe(7);
  });
});

describe('what stays finished', () => {
  const DOC = 'Ship in Q2.\n';
  const file = (...comments: MdComment[]) => comments.map(serializeComment).join('') + DOC;
  const reworded = comment('a', { text: 'new words' });
  const key = wordsKey(reworded);
  const closed = { ...reworded, status: 'resolved' as const, resolved: true };

  it('is what the reader resolved or deleted, once their save goes out', () => {
    const record = given(comment('a'));
    for (const [after, how] of [
      [file(closed), 'resolved'],
      [file(), 'deleted'],
    ]) {
      const sent = recordSending(record, file(reworded), after)!;
      expect(sent.settled![key]).toBe('finished');
      expect(finishedBy(sent, reworded)).toBe(how);
    }
    // One an agent has as it stands, or never had, comes back only from an older copy.
    const [a, b] = [comment('a'), comment('b')];
    for (const [had, c] of [
      [record, a],
      [record, b],
      [undefined, closed],
    ] as const) {
      const sent = recordSending(had, file(c), file())!;
      expect(finishedBy(sent, c)).toBe('deleted');
      expect(sent.settled![wordsKey(c)]).toBeUndefined();
    }
    // Nothing was saved, or it is open still.
    expect(recordSending(record, file(reworded), file(reworded))).toBe(record);
    expect(recordSending(undefined, file(reworded), file(reworded, b))!.settled).toBeUndefined();
  });

  it('is told by the reader’s words, and by the answers it had', () => {
    const [r1, r2, r3] = [
      reply('r1', 'Done', true),
      reply('r2', 'Or June?', false),
      reply('r3', 'June', true),
    ];
    const [asked, all] = [comment('a', { replies: [r2] }), comment('a', { replies: [r1, r2, r3] })];
    for (const [after, how] of [
      [file({ ...all, status: 'resolved' as const }), 'resolved'],
      [file(), 'deleted'],
    ]) {
      const record = recordSending(undefined, file(all), after)!;
      expect(finishedBy(record, all)).toBe(how);
      expect(finishedBy(record, asked)).toBe(how);
      const more = { ...all, replies: [...all.replies!, reply('r4', 'Or May', true)] };
      expect(finishedBy(record, more)).toBeUndefined();
      expect(finishedBy(record, comment('a'))).toBeUndefined();
      expect(finishedBy(record, comment('b'))).toBeUndefined();
    }
    // Reworded before they deleted it.
    const old = comment('a', { text: 'old' });
    const record = recordSending(
      recordSending(undefined, file(old), file(all)),
      file(all),
      file(),
    )!;
    expect(finishedBy(record, old)).toBe('deleted');
    expect(finishedBy(record, { ...old, replies: [r1] })).toBe('deleted');
    expect(finishedBy(record, { ...old, replies: [reply('r4', 'Or May', true)] })).toBeUndefined();
    // Not once they brought it back.
    expect(finishedBy(recordSending(record, file(), file(all))!, all)).toBeUndefined();
  });

  it('keeps the versions the file had, the newest hundred', () => {
    const texts = Array.from({ length: 120 }, (_, i) => file(comment('b')) + i);
    const record = texts
      .slice(1)
      .reduce<HandedOffRecord | undefined>((r, text, i) => recordSending(r, texts[i], text), {
        comments: {},
        replies: [],
      })!;
    expect(record.versions).toEqual(texts.slice(19, 119).map(hashDocKey));
    expect(texts.map((text) => wasVersion(record, text)).indexOf(true)).toBe(19);
    expect(wasVersion(undefined, texts[50])).toBe(false);
    expect(recordSending(record, texts[118], texts[119])).toBe(record);
    expect(recordSending(record, texts[50], texts[51])!.versions?.at(-1)).toBe(
      hashDocKey(texts[50]),
    );
    // An edit undone again leaves them.
    const [was, now] = texts;
    const edited = recordWrite(recordSending(undefined, was, now), was, now);
    expect(edited?.edit).toBeDefined();
    const versions = [hashDocKey(was)];
    expect(recordWrite(edited, now, was)).toEqual({ comments: {}, replies: [], versions });
    // Without comments there is nothing in it to come back.
    expect(recordSending(undefined, 'A', file(comment('b')))).toBeUndefined();
  });

  it('keeps no older copy a save went over, until the reader saves the same', () => {
    const record = recordSending(undefined, file(comment('a')), file(reworded))!;
    // Someone saved it from before those words, with something of their own.
    const copy = file(comment('a'), comment('b'));
    const right = file(reworded, comment('b'));
    const put = recordSending(record, copy, right)!;
    expect(wasVersion(put, copy)).toBe(false);
    expect(wasOlderCopy(put, copy)).toBe(true);
    expect(recordSending(put, copy, right)).toBe(put);
    // Until whoever saves it means it.
    expect(wasVersion(recordUndone(put, right, copy)!, copy)).toBe(true);
    // One from before they deleted a comment.
    const gone = recordSending(record, file(reworded), file())!;
    expect(wasOlderCopy(recordSending(gone, right, file())!, right)).toBe(true);
    // Theirs, and gone over again.
    const own = recordSending(recordSending(put, right, copy)!, copy, right)!;
    expect(wasVersion(own, copy)).toBe(true);
    expect(wasOlderCopy(own, copy)).toBe(false);
  });

  it('is not what someone else undid on purpose', () => {
    const last = comment('a', { text: 'newest words' });
    const steps = [file(comment('a')), file(reworded), file(last), file(closed)];
    const record = steps
      .slice(1)
      .reduce<
        HandedOffRecord | undefined
      >((r, text, i) => recordSending(r, steps[i], text), given());
    expect(isReplaced(record!.settled![key])).toBe(false);
    const back = recordUndone(
      recordSending(record, file(closed), file())!,
      file(),
      file(reworded),
    )!;
    expect(back.settled).toMatchObject({
      [wordsKey(comment('a'))]: 'replaced',
      [wordsKey(last)]: 'replaced',
    });
    expect(finishedBy(back, reworded, { stands: true })).toBeUndefined();
    expect(finishedBy(back, reworded)).toBe('deleted');
    expect(recordUndone(back, file(), file(reworded))).toBe(back);
    // Old again once the reader writes something else, or brings back what they had.
    const undone = recordUndone(
      recordSending(undefined, file(reworded), file(last)),
      file(last),
      file(reworded),
    )!;
    expect(isUndone(undone.settled![key])).toBe(true);
    expect(recordSending(undone, file(reworded), file(last))!.settled![key]).toBe('replaced');
    expect(recordGiven(undone, { comments: [last] }, 5).settled![key]).toBe('replaced');
    expect(recordGiven(undone, { comments: [reworded] }, 5).settled).toBeUndefined();
    expect(wasVersion(back, file(reworded))).toBe(true);
    // What it went back from comes after it, however long ago the file was first that.
    expect(wentOn(back, file(reworded), file())).toBe(true);
    expect(wentOn(back, file(), file(reworded))).toBe(false);
    expect(wentOn(back, file(comment('b')), file())).toBe(false);
    expect(recordUndone(undefined, file(), file(reworded))).toBeUndefined();
    // Forward and back again.
    const forward = recordUndone(back, file(reworded), file());
    expect(forward).toBe(back);
    expect(wentOn(forward!, file(), file(reworded))).toBe(false);
    // Loaded once more as it is.
    expect(recordUndone(back, file(reworded), file(reworded))).toBe(back);
    // An older copy is one still.
    const copy = file(comment('a'), comment('b'));
    expect(wasOlderCopy(recordSending(back, copy, file(comment('b')))!, copy)).toBe(true);
  });

  it('is not what they brought back', () => {
    const done = recordSending(given(comment('a')), file(reworded), file())!;
    expect(recordSending(done, file(reworded), file())).toBe(done);
    expect(recordSending(done, file(), file(reworded))!.settled).toBeUndefined();
    expect(recordReopened(done, closed, 5)!.settled).toBeUndefined();
    expect(recordGiven(done, { comments: [reworded] }, 6).settled).toBeUndefined();
    expect(recordGiven(done, { comments: [comment('b')] }, 6).settled).toEqual(done.settled);
  });

  it('is not brought back by word of it going out that comes once it is resolved', () => {
    const done = recordSending(given(comment('a')), file(reworded), file(closed))!;
    expect(finishedBy(done, reworded)).toBe('resolved');
    const told = recordGiven(done, { comments: [closed], byReview: true }, 6);
    expect(finishedBy(told, reworded)).toBe('resolved');
  });

  it('is no answer that was only marked as an agent’s, or given another time', () => {
    // Signed as a person's, as an agent can.
    const plain = { ...reply('r1', 'Done', false), agent: undefined };
    const answered = comment('a', { replies: [plain] });
    const time = '2026-01-02T00:00:00.000Z';
    const marked = comment('a', { replies: [{ ...plain, timestamp: time, agent: true }] });
    expect(wordsKey(marked)).not.toBe(wordsKey(answered));
    expect(recordSending(undefined, file(answered), file(marked))!.settled).toBeUndefined();
  });

  it('takes other words for the newest once they are, and for old ones after that', () => {
    const last = comment('a', { text: 'newest words' });
    const opened = recordOpenedAgain(given(comment('a')), [reworded], 5)!;
    const later = recordSending(opened, file(reworded), file(last))!;
    expect(later.settled).toEqual({ [key]: 'opened-replaced' });
    // Opened once for these words already.
    const back = recordSending(later, file(last), file(reworded))!;
    expect(back.settled).toEqual({ [key]: 'opened', [wordsKey(last)]: 'replaced' });
    expect(isReplaced(later.settled![key])).toBe(true);
    expect(isReplaced(back.settled![key])).toBe(false);
  });

  it('is not what a save that never landed was to finish', () => {
    const record = given(comment('a'));
    const sent = recordSending(record, file(reworded), file())!;
    expect(recordNotSent(sent, record, sent)!.settled).toBeUndefined();
    // Another window had finished it before: that stands, whatever becomes of this save.
    const again = recordSending(sent, file(reworded), file(closed));
    expect(again!.settled![key]).toBe('finished');
    expect(recordNotSent(again, sent, again)!.settled).toEqual(sent.settled);
    // A window that has not heard of it yet saves something else, with it open still.
    const [one, two] = [comment('b'), comment('b', { text: 'more' })];
    const late = recordSending(sent, file(reworded, one), file(reworded, two))!;
    expect(late.settled).toEqual({ ...sent.settled, [wordsKey(one)]: 'replaced' });
    // An undo that never landed leaves it finished.
    const undone = recordSending(sent, file(closed), file(reworded))!;
    expect(undone.settled).toBeUndefined();
    expect(recordNotSent(undone, sent, undone)!.settled).toEqual(sent.settled);
  });

  it('knows the versions as before a save that never landed', () => {
    const copy = file(comment('a'), comment('b'));
    const right = file(reworded, comment('b'));
    const first = recordSending(undefined, file(comment('a')), file(reworded))!;
    expect(recordNotSent(first, undefined, first)!.versions).toBeUndefined();
    const put = recordSending(first, copy, right)!;
    const refused = recordSending(put, right, copy)!;
    expect(wasOlderCopy(refused, copy)).toBe(false);
    expect(wasOlderCopy(recordNotSent(refused, put, refused)!, copy)).toBe(true);
    // Another window's save since then stays.
    const other = recordSending(refused, copy, file(reworded))!;
    expect(recordNotSent(other, put, refused)!.versions).toEqual(other.versions);
  });

  it('stays opened once, whatever the reader writes there and takes back', () => {
    const opened = recordOpenedAgain(given(comment('a')), [reworded], 5)!;
    expect(recordSending(opened, file(reworded), file())!.settled![key]).toBe('opened');
    const other = file(comment('a', { text: 'other' }));
    const back = recordSending(
      recordSending(opened, file(reworded), other),
      other,
      file(reworded),
    )!;
    expect(back.settled?.[key]).toBe('opened');
  });

  it('is what the reader has written something else for since', () => {
    // For a window that missed the new words: it holds the old ones, given or not.
    const [first, last] = [comment('a'), comment('a', { text: 'newest' })];
    let record = recordSending(given(first), file(first), file(reworded))!;
    record = recordSending(record, file(reworded), file(last))!;
    const replaced = { [wordsKey(first)]: 'replaced', [key]: 'replaced' };
    expect(record.settled).toEqual(replaced);
    // Also once the new ones went out, or were opened again.
    expect(recordGiven(record, { comments: [last] }, 6).settled).toEqual(replaced);
    expect(recordReopened(record, last, 6)!.settled).toEqual(replaced);
    // Until it reads as it did.
    const back = recordSending(record, file(last), file(reworded))!;
    expect(back.settled).toEqual({ [wordsKey(first)]: 'replaced', [wordsKey(last)]: 'replaced' });
  });

  it('knows an older copy by all the reader has written over', () => {
    const [first, last] = [comment('a'), comment('a', { text: 'newest' })];
    const [old, now] = [wordsKey(first), wordsKey(last)];
    const later = (r: HandedOffRecord | undefined) => recordSending(r, file(reworded), file(last))!;
    // One opened again once, reworded then, and opened again.
    let record = later(recordOpenedAgain(given(first), [reworded], 5));
    record = recordOpenedAgain(record, [last], 6)!;
    expect(record.settled).toEqual({ [key]: 'replaced', [now]: 'opened' });
    expect(recordGiven(record, { comments: [last] }, 7).settled).toEqual({ [key]: 'replaced' });
    // One finished, reworded while it was, and reopened.
    const done = { ...last, status: 'resolved' as const };
    record = recordSending(given(first), file(reworded), file(closed))!;
    record = recordSending(record, file(closed), file(done))!;
    record = recordSending(record, file(done), file(last))!;
    expect(record.settled).toEqual({ [key]: 'replaced' });
    expect(record.settled![old]).toBeUndefined();
  });

  it('is what was opened again once, which still has to go out', () => {
    // The agent has the last word, so the comment itself does not show it.
    const thread = comment('a', {
      replies: [reply('r1', 'Or June?', false), reply('r2', 'Done', true)],
    });
    const record = given(comment('a'));
    expect(isGiven(record, thread)).toBe(true);
    const opened = recordOpenedAgain(record, [thread], 5)!;
    expect(opened.settled).toEqual({ [wordsKey(thread)]: 'opened' });
    expect(isGiven(opened, thread)).toBe(false);
    expect(handoffState(opened, [thread], '').fresh).toBe(1);
    // The save that opens it does not count as the reader bringing it back.
    const save = file({ ...thread, status: 'resolved', resolved: true });
    expect(recordSending(opened, save, file(thread))!.settled).toEqual(opened.settled);
    expect(recordReopened(opened, thread, 6)!.settled).toBeUndefined();
  });
});

describe('the reader edits', () => {
  const marker =
    '<!-- @comment{"id":"c1","anchor":"Ship","text":"t","author":"a","timestamp":"t"} -->';
  const A = 'Ship in Q2.\n';
  const B = 'Ship in Q3.\n';
  const C = 'Ship in Q4.\n';

  it('counts a change to the text, not a comment, and not one undone', () => {
    expect(recordWrite(undefined, A, marker + A)).toBeUndefined();
    const edited = recordWrite(undefined, A, marker + B);
    expect(handoffState(edited, [], B)).toEqual({ fresh: 0, edited: true, givenAt: null });
    expect(recordWrite(edited, marker + B, A)).toBeUndefined();
  });

  it('keeps what was given when an edit is undone', () => {
    const record = given(comment('a'));
    expect(recordWrite(recordWrite(record, A, B), B, A)).toEqual(record);
  });

  it('reports a file the reader put back', () => {
    expect(recordWrite(undefined, null, A)?.edit).toEqual({ before: null, after: textKeyOf(A) });
  });

  it('is told once, and told again only while the file still holds it', () => {
    const edited = recordWrite(given(comment('a')), A, B)!;
    const told = recordGiven(edited, { comments: [], edit: edited.edit }, AT + 1);
    expect(told.edit).toBeUndefined();
    // Copying again covers a paste that never happened, even with no comments left.
    expect(hasEditsToTell(told, B)).toBe(true);
    expect(handoffState(told, [], B)).toEqual({ fresh: 0, edited: false, givenAt: AT + 1 });
    // The agent has changed the file since, so it has read it.
    expect(hasEditsToTell(told, C)).toBe(false);
    expect(handoffState(told, [], C).givenAt).toBeNull();
  });

  it('keeps an edit that landed after the one told', () => {
    const first = recordWrite(undefined, A, B)!;
    const second = recordWrite(first, B, C)!;
    const left = { before: textKeyOf(B), after: textKeyOf(C) };
    expect(recordGiven(second, { comments: [], edit: first.edit }, AT).edit).toEqual(left);
    expect(recordEditTold(second, { text: textKeyOf(B), at: AT })?.edit).toEqual(left);
  });

  it('told by a review, can be copied again: its agent may have been gone', () => {
    const edited = recordWrite(undefined, A, B)!;
    const told = recordEditTold(edited, { text: textKeyOf(B), at: AT });
    expect(handoffState(told, [], B)).toEqual({ fresh: 0, edited: false, givenAt: AT });
    // The page may hear of it only after a later handoff.
    const later = recordEditTold({ ...edited, at: AT + 5 }, { text: textKeyOf(B), at: AT });
    expect(later?.at).toBe(AT + 5);
  });

  it('goes by a handoff over what a review told before it', () => {
    const edited = recordWrite(undefined, A, C)!;
    const copied = recordGiven(edited, { comments: [], edit: edited.edit }, AT + 5);
    const back = recordWrite(copied, C, B)!;
    expect(recordEditTold(back, { text: textKeyOf(B), at: AT })).toBe(back);
    expect(recordEditTold(back, { text: textKeyOf(B), at: AT + 6 })?.edit).toBeUndefined();
  });

  it('takes each telling once, however long the review lists it', () => {
    const told = { text: textKeyOf(B), at: AT };
    // With nothing on record, and with an edit made and told of before.
    for (const start of [undefined, recordWrite(undefined, A, B)]) {
      const heard = recordEditTold(start, told)!;
      expect(recordEditTold(heard, told)).toBe(heard);
      // The agent rewrote it since, and the reader put their text back.
      const again = recordWrite(heard, C, B)!;
      expect(recordEditTold(again, told)).toBe(again);
      expect(recordEditTold(again, { ...told, at: AT + 1 })?.edit).toBeUndefined();
    }
    // An edit undone does not bring the old telling back.
    const undone = recordWrite(recordWrite(recordEditTold(undefined, told), A, C), C, A);
    expect(recordEditTold(undone, told)).toBe(undone);
  });
});

describe('the cap on what is remembered', () => {
  const many = Array.from({ length: 600 }, (_, i) =>
    comment(`c${i}`, { replies: [reply(`r${i}`, 'and this', false)] }),
  );

  it('never forgets a comment that is still in the file', () => {
    const record = given(...many);
    expect(handoffState(record, many, '').fresh).toBe(0);
    // One more handed off, with the rest still there.
    const next = comment('next');
    const after = recordGiven(record, { comments: [next], inFile: [...many, next] }, AT);
    expect(handoffState(after, [...many, next], '').fresh).toBe(0);
  });

  it('lets the oldest go once they are out of the file', () => {
    const after = recordGiven(given(...many), { comments: [comment('next')] }, AT);
    expect(Object.keys(after.comments)).toHaveLength(500);
    expect(after.replies).toHaveLength(500);
    expect(isGiven(after, comment('next'))).toBe(true);
    expect(isGiven(after, many[0])).toBe(false);
    expect(isGiven(after, many[599])).toBe(true);
  });
});

describe('canHandOff', () => {
  it('needs something new, or something to copy again', () => {
    const nothing = { fresh: 0, edited: false, givenAt: null };
    expect(canHandOff(undefined)).toBe(false);
    expect(canHandOff(nothing)).toBe(false);
    expect(canHandOff({ ...nothing, fresh: 1 })).toBe(true);
    expect(canHandOff({ ...nothing, edited: true })).toBe(true);
    expect(canHandOff({ ...nothing, givenAt: AT })).toBe(true);
  });
});

describe('parseRecord', () => {
  it('reads back what is stored', () => {
    const edited = recordWrite(given(comment('a')), 'A', 'B')!;
    const record: HandedOffRecord = {
      ...edited,
      sent: ['a'],
      told: 'k',
      heard: AT,
      again: { a: 'r' },
      settled: { 'a~k': 'finished' },
      versions: ['v'],
    };
    expect(parseRecord(JSON.parse(JSON.stringify(record)))).toEqual(record);
  });

  it.each([null, 'x', {}, { comments: {}, replies: [1] }, { comments: { a: 1 }, replies: [] }])(
    'drops one it cannot read: %j',
    (stored) => expect(parseRecord(stored)).toBeUndefined(),
  );

  it('keeps the comments of one it can only partly read', () => {
    const stored = { comments: { a: 'h' }, replies: [], sent: 'a', edit: { after: 3 }, at: 'x' };
    expect(parseRecord(stored)).toEqual({ comments: { a: 'h' }, replies: [] });
  });
});

describe('wording', () => {
  it.each([
    [{ comments: 1, files: 1, edits: false }, 'Copied 1 comment. Now paste into your agent.'],
    [
      { comments: 2, files: 1, edits: true },
      'Copied 2 comments and your edits. Now paste into your agent.',
    ],
    [
      { comments: 5, files: 2, edits: false },
      'Copied 5 comments in 2 files. Now paste into your agent.',
    ],
    [
      { comments: 5, files: 2, edits: true },
      'Copied 5 comments in 2 files and your edits. Now paste into your agent.',
    ],
    [
      { comments: 0, files: 1, edits: true },
      'Copied a note about your edits. Now paste into your agent.',
    ],
  ])('says what was copied: %j', (copied, message) => {
    expect(copiedMessage(copied)).toBe(message);
  });

  it('names the day only when it was not today', () => {
    const at = new Date(2026, 11, 27, 14, 14).getTime();
    const time = new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    expect(formatGivenAt(at, new Date(2026, 11, 27, 23, 59).getTime())).toBe(`at ${time}`);
    expect(formatGivenAt(at, new Date(2026, 11, 28, 0, 1).getTime())).toMatch(/27.* at /);
  });
});
