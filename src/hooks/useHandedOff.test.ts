// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { useMemo } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { replyKey, standingKeys } from '../lib/answered-comments';
import { serializeComment } from '../lib/comment-parser';
import { givenMark, isGiven, revisitKey } from '../lib/handed-off';
import { textKeyOf } from '../lib/reader-edits';
import type { MdComment } from '../types';
import { HANDED_OFF_STORAGE_KEY, useHandedOff, useSentToHandedOff } from './useHandedOff';
import type { ReviewSession } from './useReviewSession';

const comment = (id: string, over: Partial<MdComment> = {}): MdComment => ({
  id,
  anchor: 'x',
  text: `text of ${id}`,
  author: 'Dana',
  timestamp: '2026-01-01T00:00:00.000Z',
  ...over,
});
const stored = () => JSON.parse(localStorage.getItem(HANDED_OFF_STORAGE_KEY) ?? '{}');

beforeEach(() => localStorage.clear());
afterEach(() => vi.restoreAllMocks());

describe('useHandedOff', () => {
  it('still knows after a reload', () => {
    const first = renderHook(() => useHandedOff());
    act(() => first.result.current.give([{ path: '/a.md', comments: [comment('c1')] }]));
    first.unmount();

    const { result } = renderHook(() => useHandedOff());
    expect(isGiven(result.current.records.get('/a.md'), comment('c1'))).toBe(true);
    expect(result.current.records.get('/b.md')).toBeUndefined();
  });

  it('starts over from storage it cannot read', () => {
    localStorage.setItem(HANDED_OFF_STORAGE_KEY, '{"/a.md": {"comments": 4}, "/b.md"');
    const { result } = renderHook(() => useHandedOff());
    act(() => result.current.give([{ path: '/a.md', comments: [comment('c1')] }]));
    expect(Object.keys(stored())).toEqual(['/a.md']);
  });

  it("agrees with another window, and adds to that window's writes", () => {
    const here = renderHook(() => useHandedOff());
    const there = renderHook(() => useHandedOff());
    act(() => there.result.current.give([{ path: '/a.md', comments: [comment('c1')] }]));
    // A window's own writes raise no event in it; the browser tells the others.
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: HANDED_OFF_STORAGE_KEY }));
    });
    expect(isGiven(here.result.current.read('/a.md'), comment('c1'))).toBe(true);

    // Written before this window has heard: both must survive.
    act(() => there.result.current.give([{ path: '/a.md', comments: [comment('c2')] }]));
    act(() => here.result.current.give([{ path: '/a.md', comments: [comment('c3')] }]));
    expect(Object.keys(stored()['/a.md'].comments)).toEqual(['c1', 'c2', 'c3']);
  });

  it('goes on in memory when storage refuses a write', () => {
    const { result } = renderHook(() => useHandedOff());
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });
    act(() => result.current.give([{ path: '/a.md', comments: [comment('c1')] }]));
    act(() => result.current.give([{ path: '/a.md', comments: [comment('c2')] }]));
    const record = result.current.records.get('/a.md');
    expect(isGiven(record, comment('c1')) && isGiven(record, comment('c2'))).toBe(true);
  });

  it('asks for the same second look when storage takes the wish only later', () => {
    const reply = { id: 'r1', text: 'Done.', author: 'Claude', timestamp: '', agent: true };
    const answered = comment('c1', { replies: [reply] });
    const [here, there] = [renderHook(() => useHandedOff()), renderHook(() => useHandedOff())];
    act(() => here.result.current.give([{ path: '/a.md', comments: [answered] }]));
    const [clock, refuse] = [
      vi.spyOn(Date, 'now').mockReturnValue(1000),
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new Error('QuotaExceededError');
      }),
    ];
    act(() => here.result.current.noteReopened('/a.md', answered));
    const wish = revisitKey(here.result.current.read('/a.md'), answered);
    expect(wish).not.toBeNull();
    refuse.mockRestore();
    clock.mockReturnValue(2000);
    act(() => there.result.current.give([{ path: '/b.md', comments: [comment('c2')] }]));
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: HANDED_OFF_STORAGE_KEY }));
    });
    expect(here.result.current.read('/b.md')).toBeDefined();
    expect(revisitKey(here.result.current.read('/a.md'), answered)).toBe(wish);
  });

  it('leaves its records alone for a save that only touched comments', () => {
    const { result } = renderHook(() => useHandedOff());
    const before = result.current.records;
    const marker = '<!-- @comment{"id":"c1","anchor":"A","text":"t","author":"a"} -->';
    act(() => result.current.noteWrite('/a.md', 'A plan.', `${marker}A plan.`));
    expect(result.current.records).toBe(before);
    act(() => result.current.noteWrite('/a.md', `${marker}A plan.`, `${marker}A better plan.`));
    expect(result.current.read('/a.md')?.edit).toBeDefined();
  });

  it('notes a save once, or again when it landed after all', () => {
    const { result } = renderHook(() => useHandedOff());
    const file = (text: string) => serializeComment(comment('c1', { text })) + 'A plan.';
    const [one, two, three] = ['one', 'two', 'three'].map(file);
    const read = () => result.current.read('/a.md');
    act(() => void result.current.noteSending('/a.md', one, two));
    act(() => result.current.noteWrite('/a.md', one, two));
    act(() => void result.current.noteSending('/a.md', two, three));
    // Someone put the file back before the answer to that save came in.
    act(() => result.current.noteUndone('/a.md', three, two));
    const undone = read();
    act(() => result.current.noteWrite('/a.md', two, three));
    expect(read()).toBe(undone);

    let takeBack = () => {};
    act(() => void (takeBack = result.current.noteSending('/b.md', one, two)));
    const sent = result.current.read('/b.md');
    act(() => takeBack());
    expect(result.current.read('/b.md')?.settled).toBeUndefined();
    act(() => result.current.noteWrite('/b.md', one, two));
    expect(result.current.read('/b.md')).toEqual(sent);
  });

  it('counts how often it put the same older copy right', () => {
    const [here, there] = [renderHook(() => useHandedOff()), renderHook(() => useHandedOff())];
    const file = (text: string, words = 'A plan.') =>
      serializeComment(comment('c1', { text })) + words;
    const [copy, right] = [file('one', 'New.'), file('two', 'New.')];
    const send = (before: string, after: string, { result } = here) => {
      let takeBack = () => {};
      act(() => void (takeBack = result.current.noteSending('/a.md', before, after)));
      return () => act(() => takeBack());
    };
    const isTwice = ({ result } = here) => result.current.isPutRightTwice('/a.md', copy);
    send(file('one'), file('two'));
    // Another window does so too, once each time, and one save is refused.
    send(copy, right, there);
    send(copy, right);
    send(copy, right)();
    expect([isTwice(), isTwice(there)]).toEqual([false, false]);
    send(copy, right);
    expect([isTwice(), isTwice(there)]).toEqual([true, false]);
    expect(here.result.current.isPutRightTwice('/b.md', copy)).toBe(false);
    // Any other text a save goes over is no older copy.
    for (let i = 0; i < 3; i++) send(file('two', 'More.'), file('three', 'More.'));
    expect(here.result.current.isPutRightTwice('/a.md', file('two', 'More.'))).toBe(false);
  });

  it('follows a renamed file and forgets a trashed one', () => {
    const { result } = renderHook(() => useHandedOff());
    act(() =>
      result.current.give([
        { path: '/a.md', comments: [comment('c1')] },
        { path: '/old-b.md', comments: [comment('c9')] },
      ]),
    );
    act(() => result.current.rename('/a.md', '/old-b.md'));
    expect(Object.keys(stored())).toEqual(['/old-b.md']);
    expect(isGiven(result.current.read('/old-b.md'), comment('c1'))).toBe(true);
    expect(isGiven(result.current.read('/old-b.md'), comment('c9'))).toBe(false);
    act(() => result.current.forget('/old-b.md'));
    expect(stored()).toEqual({});
  });

  it('keeps the files touched last', () => {
    const { result } = renderHook(() => useHandedOff());
    act(() => {
      for (let i = 0; i < 200; i++) result.current.give([{ path: `/${i}.md`, comments: [] }]);
      result.current.give([{ path: '/0.md', comments: [] }]);
      result.current.give([{ path: '/new.md', comments: [] }]);
    });
    expect(Object.keys(stored())).toHaveLength(200);
    expect(result.current.read('/0.md')).toBeDefined();
    expect(result.current.read('/1.md')).toBeUndefined();
  });
});

describe('useSentToHandedOff', () => {
  const session = (over: Partial<ReviewSession>): ReviewSession => ({
    id: 'rev_1',
    filePaths: ['/a.md'],
    enableResolve: false,
    status: 'open',
    sentCommentIds: [],
    waitingForAgent: false,
    origin: 'agent',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...over,
  });
  const setup = (comments: MdComment[], sessions: ReviewSession[]) =>
    renderHook(
      (props: { comments: MdComment[]; sessions: ReviewSession[] }) => {
        const handedOff = useHandedOff();
        const byFile = useMemo(() => new Map([['/a.md', props.comments]]), [props.comments]);
        const rememberEnded = useSentToHandedOff(props.sessions, byFile, handedOff);
        return { ...handedOff, rememberEnded };
      },
      { initialProps: { comments, sessions } },
    );
  const toldB = { text: textKeyOf('B'), at: 1_000 };
  const answer = { id: 'r1', text: 'Yes', author: 'Dana', timestamp: 't', agent: false };
  const question = comment('q1', { author: 'Claude', agentInitiated: true, replies: [answer] });

  it('remembers comments and answers a review reports as delivered', () => {
    const own = comment('c1');
    const { result, rerender } = setup([own, comment('c2'), question], [session({})]);
    expect(result.current.read('/a.md')).toBeUndefined();

    rerender({
      comments: [own, comment('c2'), question],
      sessions: [session({ sentCommentIds: ['c1'], sentReplyIds: [replyKey(answer)] })],
    });
    const record = result.current.read('/a.md');
    expect([own, comment('c2'), question].map((c) => isGiven(record, c))).toEqual([
      true,
      false,
      true,
    ]);
    // Kept after the review ends, when no session says so any more.
    rerender({ comments: [own, comment('c2'), question], sessions: [] });
    expect(givenMark(result.current.read('/a.md'), question)).toBe('sent');
    expect(givenMark(result.current.read('/a.md'), own)).toBe('sent');
  });

  it('says a review sent one that Hand off had copied before', () => {
    const own = comment('c1');
    const { result, rerender } = setup([own], []);
    act(() => result.current.give([{ path: '/a.md', comments: [own] }]));
    expect(givenMark(result.current.read('/a.md'), own)).toBe('handed-off');
    rerender({ comments: [own], sessions: [session({ sentCommentIds: ['c1'] })] });
    expect(givenMark(result.current.read('/a.md'), own)).toBe('sent');
  });

  it("does not take a comment's later wording for the one that was sent", () => {
    const keys = standingKeys([comment('c1')], '/a.md').get('c1');
    const sent = [session({ sentCommentIds: ['c1'], sentReplyIds: keys })];
    const { result, rerender } = setup([comment('c1')], sent);
    const reworded = comment('c1', { text: 'reworded' });
    rerender({ comments: [reworded], sessions: sent });
    expect(isGiven(result.current.read('/a.md'), reworded)).toBe(false);
  });

  it("leaves a comment waiting on the reader's newer reply", () => {
    const { result } = setup(
      [comment('c1', { replies: [answer] })],
      [session({ sentCommentIds: ['c1'] })],
    );
    expect(result.current.read('/a.md')).toBeUndefined();
  });

  it('remembers what the end of a review delivered, once it has left the list', () => {
    const { result, rerender } = setup([question], [session({})]);
    act(() => result.current.noteWrite('/a.md', 'A', 'B'));
    rerender({ comments: [question], sessions: [] });
    act(() =>
      result.current.rememberEnded(
        session({ sentReplyIds: [replyKey(answer)], toldEdits: { '/a.md': toldB } }),
      ),
    );
    expect(isGiven(result.current.read('/a.md'), question)).toBe(true);
    expect(result.current.read('/a.md')?.edit).toBeUndefined();
  });

  describe("the reader's edits", () => {
    const edit = () => result.current.read('/a.md')?.edit;
    let result: ReturnType<typeof setup>['result'];

    it('stay until the review says its agent was told', () => {
      const hook = setup([question], [session({})]);
      result = hook.result;
      // Made before the review opened, say: the server knows nothing of it.
      act(() => result.current.noteWrite('/a.md', 'A', 'B'));
      const answered = session({ sentCommentIds: ['c1'], sentReplyIds: [replyKey(answer)] });
      hook.rerender({ comments: [question, comment('c1')], sessions: [answered] });
      expect(isGiven(result.current.read('/a.md'), question)).toBe(true);
      expect(edit()).toBeDefined();

      const told = { ...answered, toldEdits: { '/a.md': toldB } };
      hook.rerender({ comments: [question, comment('c1')], sessions: [told] });
      expect(edit()).toBeUndefined();
    });

    it('stay when made after the agent was told', () => {
      const hook = setup([question], [session({})]);
      result = hook.result;
      act(() => result.current.noteWrite('/a.md', 'A', 'B'));
      act(() => result.current.noteWrite('/a.md', 'B', 'C'));
      const told = session({ toldEdits: { '/a.md': toldB } });
      hook.rerender({ comments: [question], sessions: [told] });
      expect(edit()).toEqual({ before: textKeyOf('B'), after: textKeyOf('C') });
    });

    it('are told of once: the review still lists it when the same text is back', () => {
      const told = session({ toldEdits: { '/a.md': toldB } });
      const hook = setup([question], [told]);
      result = hook.result;
      // The agent rewrote it since, and the reader put their text back.
      act(() => result.current.noteWrite('/a.md', 'X', 'B'));
      hook.rerender({ comments: [question], sessions: [{ ...told, waitingForAgent: true }] });
      expect(edit()).toBeDefined();
      // Nor does it take the listing for a new one after a reload.
      hook.unmount();
      result = setup([question], [told]).result;
      expect(edit()).toBeDefined();
    });
  });

  it('goes by the newest telling when two reviews cover the file', () => {
    const newer = { text: textKeyOf('X'), at: 2_000 };
    const { result, rerender } = setup([question], []);
    // Both were told while the page was not looking, and the reader went back to B.
    act(() => result.current.noteWrite('/a.md', 'X', 'B'));
    const sessions = [
      session({ toldEdits: { '/a.md': toldB } }),
      session({ id: 'rev_2', toldEdits: { '/a.md': newer } }),
    ];
    rerender({ comments: [question], sessions });
    expect(result.current.read('/a.md')?.edit).toEqual({
      before: textKeyOf('X'),
      after: textKeyOf('B'),
    });
  });

  it('waits with a queued batch until the agent has taken it', () => {
    const queued = session({ sentCommentIds: ['c1'], hasQueuedBatch: true });
    const { result, rerender } = setup([comment('c1')], [queued]);
    expect(result.current.read('/a.md')).toBeUndefined();
    rerender({ comments: [comment('c1')], sessions: [{ ...queued, hasQueuedBatch: false }] });
    expect(isGiven(result.current.read('/a.md'), comment('c1'))).toBe(true);
  });

  it('goes by the wording that went out', () => {
    const [was, now] = [comment('c1'), comment('c1', { text: 'reworded' })];
    const sentAs = (c: MdComment) =>
      session({ sentCommentIds: ['c1'], sentReplyIds: standingKeys([c], '/a.md').get('c1') });
    // Reworded before the page heard it went out: the agent has the old one.
    const { result, rerender } = setup([now], [sentAs(was)]);
    expect(isGiven(result.current.read('/a.md'), now)).toBe(false);
    // Sent again, from another window say.
    rerender({ comments: [now], sessions: [sentAs(now)] });
    expect(isGiven(result.current.read('/a.md'), now)).toBe(true);
  });

  it('keeps a reworded comment waiting when the review never said which wording it sent', () => {
    const [was, now] = [comment('c1'), comment('c1', { text: 'reworded' })];
    const sent = [session({ sentCommentIds: ['c1'] })];
    const { result, rerender } = setup([was], sent);
    expect(isGiven(result.current.read('/a.md'), was)).toBe(true);
    rerender({ comments: [now], sessions: sent });
    expect(isGiven(result.current.read('/a.md'), now)).toBe(false);
  });

  it('does not take the wording of one review for what another says it sent', () => {
    const [was, now] = [comment('c1'), comment('c1', { text: 'reworded' })];
    // One from before wordings were recorded, and a newer one that sent it as
    // it was. Reworded since, neither has it as it reads now.
    const old = session({ sentCommentIds: ['c1'] });
    const newer = session({
      id: 'rev_2',
      sentCommentIds: ['c1'],
      sentReplyIds: standingKeys([was], '/a.md').get('c1'),
    });
    const { result, rerender } = setup([was], [old, newer]);
    expect(isGiven(result.current.read('/a.md'), was)).toBe(true);
    rerender({ comments: [now], sessions: [old, newer] });
    expect(isGiven(result.current.read('/a.md'), now)).toBe(false);
    // Nor of a copy of the file, which holds the same ids.
    const ofCopy = session({
      id: 'rev_3',
      filePaths: ['/a.md', '/copy.md'],
      sentCommentIds: ['c1'],
      sentReplyIds: [
        ...standingKeys([was], '/a.md').get('c1')!,
        ...standingKeys([now], '/copy.md').get('c1')!,
      ],
    });
    rerender({ comments: [now], sessions: [ofCopy] });
    expect(isGiven(result.current.read('/a.md'), now)).toBe(false);
  });

  it('counts a comment sent again after the reader reopened it', () => {
    const answered = comment('c1', { replies: [{ ...answer, author: 'Claude', agent: true }] });
    const sent = (keys?: string[]) => session({ sentCommentIds: ['c1'], sentReplyIds: keys });
    const { result, rerender } = setup(
      [answered],
      [sent(standingKeys([answered], '/a.md').get('c1'))],
    );
    act(() => result.current.noteReopened('/a.md', answered));
    rerender({
      comments: [answered],
      sessions: [sent(standingKeys([answered], '/a.md').get('c1'))],
    });
    expect(isGiven(result.current.read('/a.md'), answered)).toBe(false);
    const again = standingKeys([answered], '/a.md', (c) =>
      revisitKey(result.current.read('/a.md'), c),
    );
    rerender({ comments: [answered], sessions: [sent(again.get('c1'))] });
    expect(isGiven(result.current.read('/a.md'), answered)).toBe(true);
  });

  it('counts a reopened comment whose send the agent answered before the page heard of it', () => {
    const says = (id: string, agent: boolean) => ({
      ...answer,
      id,
      author: agent ? 'Claude' : 'Dana',
      agent,
    });
    const thread = (...replies: MdComment['replies'] & object) => comment('c1', { replies });
    const before = thread(says('r1', true));
    const keys = standingKeys([before], '/a.md').get('c1')!;
    const sent = session({ sentCommentIds: ['c1'], sentReplyIds: keys });
    const { result, rerender } = setup([before], [sent]);
    act(() => result.current.noteReopened('/a.md', before));
    const replied = thread(says('r1', true), says('r2', false));
    const queued = {
      ...sent,
      sentReplyIds: standingKeys([replied], '/a.md').get('c1')!,
      hasQueuedBatch: true,
    };
    rerender({ comments: [replied], sessions: [queued] });
    expect(isGiven(result.current.read('/a.md'), replied)).toBe(false);
    const answeredAgain = thread(says('r1', true), says('r2', false), says('r3', true));
    rerender({ comments: [answeredAgain], sessions: [{ ...queued, hasQueuedBatch: false }] });
    expect(isGiven(result.current.read('/a.md'), answeredAgain)).toBe(true);
  });

  it('does not take a reply edited since for the one that went out', () => {
    const says = (id: string, text: string, agent: boolean) => ({
      ...answer,
      id,
      text,
      author: agent ? 'Claude' : 'Dana',
      agent,
    });
    const thread = (...replies: MdComment['replies'] & object) => comment('c1', { replies });
    const keys = standingKeys([thread(says('r1', 'two weeks', false))], '/a.md').get('c1')!;
    // The agent answered the old words before the page heard they went out.
    const edited = says('r1', 'three weeks', false);
    const { result } = setup(
      [thread(edited, says('r2', 'Done', true))],
      [session({ sentCommentIds: ['c1'], sentReplyIds: keys })],
    );
    expect(isGiven(result.current.read('/a.md'), thread(edited))).toBe(false);
  });

  it('nor one put back to words that went out before the last ones', () => {
    const says = (text: string) => comment('c1', { replies: [{ ...answer, text }] });
    const keys = ['Two weeks', 'Three weeks'].flatMap(
      (text) => standingKeys([says(text)], '/a.md').get('c1')!,
    );
    // Resolved without a send, so only its wording is asked about.
    const over = { ...says('Two weeks'), status: 'resolved' as const };
    const { result } = setup([over], [session({ sentCommentIds: ['c1'], sentReplyIds: keys })]);
    expect(isGiven(result.current.read('/a.md'), over)).toBe(false);
  });

  it('leaves storage alone while a review lists nothing new', () => {
    const told = session({ toldEdits: { '/a.md': toldB } });
    const { rerender } = setup([question], [told]);
    const reads = vi.spyOn(Storage.prototype, 'getItem');
    rerender({ comments: [comment('c1'), question], sessions: [told] });
    expect(reads).not.toHaveBeenCalled();
  });

  it('settles on a file with more delivered comments than it keeps', () => {
    const many = Array.from({ length: 700 }, (_, i) => comment(`c${i}`));
    const all = [session({ sentCommentIds: many.map((c) => c.id) })];
    const { result, rerender } = setup(many, all);
    const given = () => many.filter((c) => isGiven(result.current.read('/a.md'), c)).length;
    expect(given()).toBe(700);

    // One more goes out: the ones already in the file are still given.
    const late = comment('late');
    const sentCommentIds = [...all[0].sentCommentIds, late.id];
    rerender({ comments: [...many, late], sessions: [session({ sentCommentIds })] });
    expect(isGiven(result.current.read('/a.md'), late)).toBe(true);
    expect(given()).toBe(700);
  });
});
