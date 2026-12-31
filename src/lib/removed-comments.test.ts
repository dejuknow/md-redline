import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DecisionSpec, MdComment } from '../types';
import { sentInSession, standingKeys } from './answered-comments';
import {
  addReply,
  editComment,
  insertComment,
  parseComments,
  resolveComment,
  transformCommentMarkers,
} from './comment-parser';
import { recordGiven, recordOpenedAgain, recordSending, type HandedOffRecord } from './handed-off';
import {
  isNewLoss,
  isStillUnsent,
  parseRemoved,
  putRemovedBack,
  removedMessage,
  removedUnsent,
  stillKept,
  withRemoved,
  type Loss,
  type Removed,
} from './removed-comments';

afterEach(() => vi.useRealTimers());

const PAGE = '# Plan\n\nThe beta opens in week one.\n\nInvites go out on Monday.\n';
const ADDED = insertComment(PAGE, 'week one', 'Which week?', 'Sam', '', '', undefined, 'c1');
const [C1] = parseComments(ADDED).comments;
const DECISION: DecisionSpec = {
  why: 'It sets the date.',
  stakes: 'shapes',
  options: [{ label: 'May' }, { label: 'June' }],
};
const ids = (list: readonly MdComment[]) => list.map((c) => c.id);
const loss = (comments: MdComment[], page = PAGE, ahead: string[] = []): Loss => ({
  comments,
  page,
  ahead: new Set(ahead),
});
const gone = (base: string, now: string, record?: HandedOffRecord, mine = base) =>
  ids(removedUnsent(base, mine, now, record).comments);

describe('removedUnsent', () => {
  it('finds a comment an older copy of the file is without', () => {
    const { comments, page } = removedUnsent(
      ADDED,
      ADDED,
      PAGE.replace('Monday', 'June'),
      undefined,
    );
    expect(comments).toEqual([C1]);
    expect(page).toBe(PAGE);
  });

  it('finds one that was there twice, pasted with its marker, once', () => {
    const [, marker] = /(<!-- @comment.*?-->)/.exec(ADDED)!;
    const twice = ADDED.replace('Monday', `${marker}Monday`);
    expect(parseComments(twice).comments).toHaveLength(2);
    expect(gone(twice, PAGE)).toEqual(['c1']);
  });

  it('leaves out one that is there, whatever became of it', () => {
    expect(gone(ADDED, ADDED)).toEqual([]);
    expect(gone(ADDED, resolveComment(ADDED, 'c1'))).toEqual([]);
  });

  it('leaves out one an agent was given, and not one changed since', () => {
    const given = recordGiven(undefined, { comments: [C1] }, 1);
    expect(gone(ADDED, PAGE, given)).toEqual([]);
    expect(gone(editComment(ADDED, 'c1', 'Make it June.'), PAGE, given)).toEqual(['c1']);
    expect(gone(addReply(ADDED, 'c1', 'Or June?', 'Sam'), PAGE, given)).toEqual(['c1']);
  });

  it('leaves out one the page opened again for the same words before', () => {
    const now = editComment(ADDED, 'c1', 'Make it June.');
    const given = recordGiven(undefined, { comments: [C1] }, 1);
    const opened = recordOpenedAgain(given, parseComments(now).comments, 2);
    expect(gone(now, PAGE, opened)).toEqual([]);
  });

  it('leaves out one the reader finished, on disk or not yet', () => {
    const deleted = recordSending(undefined, ADDED, PAGE);
    expect(gone(ADDED, PAGE, deleted)).toEqual([]);
    expect(gone(ADDED, PAGE, undefined, PAGE)).toEqual([]);
    expect(gone(ADDED, PAGE, undefined, resolveComment(ADDED, 'c1'))).toEqual([]);
    expect(gone(resolveComment(ADDED, 'c1'), PAGE)).toEqual([]);
  });

  it('finds one that was opened again after the reader finished it', () => {
    const deleted = recordSending(undefined, ADDED, PAGE);
    // Undone: the reader's save has it open again.
    expect(gone(ADDED, PAGE, recordSending(deleted, PAGE, ADDED))).toEqual(['c1']);
  });

  it('leaves out one that never was on disk, which has its draft', () => {
    expect(gone(PAGE, PAGE, undefined, ADDED)).toEqual([]);
  });

  it('takes the words the reader has, saved or not', () => {
    const mine = addReply(ADDED, 'c1', 'Or June?', 'Sam');
    const { comments, ahead } = removedUnsent(ADDED, mine, PAGE, undefined);
    expect(comments[0].replies?.map((r) => r.text)).toEqual(['Or June?']);
    expect([...ahead]).toEqual(['c1']);
    expect([...removedUnsent(mine, mine, PAGE, undefined).ahead]).toEqual([]);
  });

  it('counts an agent’s thread only once the reader had the last word, and no decision', () => {
    const marked = (more: Partial<MdComment>) =>
      transformCommentMarkers(ADDED, (c) => ({
        type: 'replace',
        comment: { ...c!, agentInitiated: true, ...more },
      }));
    const asked = marked({});
    expect(gone(asked, PAGE)).toEqual([]);
    expect(gone(addReply(asked, 'c1', 'June.', 'Sam'), PAGE)).toEqual(['c1']);
    const deck = marked({ decision: DECISION });
    expect(parseComments(deck).comments[0].decision).toBeDefined();
    expect(gone(addReply(deck, 'c1', 'June.', 'Sam'), PAGE)).toEqual([]);
  });
});

describe('isStillUnsent', () => {
  const PATH = '/docs/plan.md';
  const session = (c: MdComment, filePaths = [PATH]) => ({
    filePaths,
    sentCommentIds: [c.id],
    sentReplyIds: standingKeys([c], filePaths[0]).get(c.id),
  });

  it('is not once a review has it, as it stands and from this file', () => {
    expect(isStillUnsent(C1, PATH, undefined, [])).toBe(true);
    expect(isStillUnsent(C1, PATH, undefined, [session(C1)])).toBe(false);
    expect(isStillUnsent(C1, PATH, undefined, [session(C1, ['/docs/other.md'])])).toBe(true);
    const [reworded] = parseComments(editComment(ADDED, 'c1', 'Make it June.')).comments;
    expect(isStillUnsent(reworded, PATH, undefined, [session(C1)])).toBe(true);
  });

  it('is not once the record has it', () => {
    const given = recordGiven(undefined, { comments: [C1] }, 1);
    expect(isStillUnsent(C1, PATH, given, [])).toBe(false);
  });

  it('goes by the reply on an agent’s thread', () => {
    const reply = { id: 'r1', text: 'June.', author: 'Sam', timestamp: '', agent: false };
    const c: MdComment = { ...C1, agentInitiated: true, replies: [reply] };
    expect(isStillUnsent(c, PATH, undefined, [session(c)])).toBe(false);
    const other = { ...c, replies: [{ ...reply, id: 'r2' }] };
    expect(isStillUnsent(other, PATH, undefined, [session(c)])).toBe(true);
    expect(sentInSession(session(c)).keys.size).toBeGreaterThan(0);
  });
});

it('tells of one given before its last change apart', () => {
  const given = recordGiven(undefined, { comments: [C1] }, 1);
  const [reworded] = parseComments(editComment(ADDED, 'c1', 'Make it June.')).comments;
  expect(isNewLoss(C1, undefined)).toBe(true);
  expect(isNewLoss(C1, { comments: {}, replies: [] })).toBe(true);
  expect(isNewLoss(reworded, given)).toBe(false);
});

describe('putRemovedBack', () => {
  const removed = (raw: string, id = 'c1'): Removed => {
    const { comments, cleanMarkdown } = parseComments(raw);
    const found = comments.filter((c) => c.id === id);
    return withRemoved([], loss(found, cleanMarkdown), 1)[0];
  };
  const REPEATED = ['One', 'Two', 'Three']
    .map((n) => `## ${n}\n\nOwner: to be decided.\n`)
    .join('\n');
  const SECOND = insertComment(
    REPEATED,
    'to be decided',
    'Name someone.',
    'Sam',
    '## Two\n\nOwner: ',
    '.\n\n## Three',
    REPEATED.indexOf('to be decided', REPEATED.indexOf('## Two')),
    'c1',
  );

  for (const page of [undefined, PAGE]) {
    const how = page ? 'with the page it was on' : 'without it';
    it(`puts it at its words, as it was, ${how}`, () => {
      const now = PAGE.replace('# Plan', '# Plan, revised').replace('Monday', 'June');
      const back = putRemovedBack(now, removed(ADDED), page)!;
      expect(parseComments(back).cleanMarkdown).toBe(now);
      const { cleanOffset, wordsAt, ...own } = C1;
      expect(parseComments(back).comments).toMatchObject([own]);
      expect(cleanOffset).toBe(wordsAt);
      expect(back).toContain('-->week one');
    });
  }

  it('finds the right one of the same words, with the page or by what is around them', () => {
    expect(SECOND).toMatch(/## Two\n\nOwner: <!-- @comment/);
    const now = `A new first line.\n\n${REPEATED}`;
    for (const page of [REPEATED, undefined]) {
      expect(putRemovedBack(now, removed(SECOND), page)).toMatch(/## Two\n\nOwner: <!-- @comment/);
    }
  });

  it('goes to what its line became, with the page', () => {
    const now = PAGE.replace('The beta opens in week one.', 'We open the beta in June.');
    const back = putRemovedBack(now, removed(ADDED), PAGE)!;
    expect(back).toMatch(/<!-- @comment.*-->We open the beta/);
  });

  it('stays in the file when its words are gone and the page is not known', () => {
    for (const now of [PAGE.replace('week one', 'June'), 'Short.\n']) {
      const back = putRemovedBack(now, removed(ADDED))!;
      expect(parseComments(back).cleanMarkdown).toBe(now);
      expect(ids(parseComments(back).comments)).toEqual(['c1']);
    }
  });

  it('leaves a file alone that has it already', () => {
    expect(putRemovedBack(ADDED, removed(ADDED), PAGE)).toBe(ADDED);
  });

  it('gives the one that is there the words it is without', () => {
    const full = addReply(editComment(ADDED, 'c1', 'Make it June.'), 'c1', 'Or May?', 'Sam');
    expect(putRemovedBack(ADDED, removed(full), PAGE)).toBe(full);
    // And leaves it the others.
    const asked = addReply(ADDED, 'c1', 'Why June?', 'Agent');
    const [back] = parseComments(putRemovedBack(asked, removed(full), PAGE)!).comments;
    expect(back).toMatchObject({ text: 'Make it June.', anchor: 'week one' });
    expect(back.replies?.map((r) => r.text)).toEqual(['Why June?', 'Or May?']);
  });
});

describe('what is kept', () => {
  const list = (n: number, at: number) =>
    withRemoved([], loss(Array.from({ length: n }, (_, i) => ({ ...C1, id: `c${i}` }))), at);

  it('has the text around the words, and one entry for each comment', () => {
    const [first] = withRemoved([], loss([C1]), 1);
    expect(first).toMatchObject({ before: 'Plan\n\nThe beta opens in ', at: 1 });
    expect(first.after).toBe('.\n\nInvites go out on Monday.\n');
    const again = withRemoved([first, ...list(1, 2)], loss([C1]), 3);
    expect(again.map((r) => [r.comment.id, r.at])).toEqual([
      ['c0', 2],
      ['c1', 3],
    ]);
  });

  it('has the words of both when it is told of one twice', () => {
    const texts = (raw: string) => {
      const [c] = parseComments(raw).comments;
      return [c.text, ...(c.replies ?? []).map((r) => r.text)];
    };
    const told = (first: string, then: string, ahead: string[] = []) => {
      const once = withRemoved([], loss(parseComments(first).comments), 1);
      const [{ comment }] = withRemoved(once, loss(parseComments(then).comments, PAGE, ahead), 2);
      return [comment.text, ...(comment.replies ?? []).map((r) => r.text)];
    };
    const reworded = editComment(ADDED, 'c1', 'Make it June.');
    const said = addReply(ADDED, 'c1', 'Or June?', 'Sam');
    // A window that was behind leaves the newer words, and one ahead of the file brings them.
    expect(told(reworded, ADDED)).toEqual(texts(reworded));
    expect(told(ADDED, reworded, ['c1'])).toEqual(texts(reworded));
    expect(told(said, ADDED)).toEqual(texts(said));
    expect(told(said, reworded, ['c1'])).toEqual(['Make it June.', 'Or June?']);
    expect(told(said, addReply(said, 'c1', 'Yes.', 'Sam'))).toEqual([...texts(said), 'Yes.']);
  });

  it('is the newest 200 of a file, and all of the latest removal', () => {
    const kept = withRemoved(list(200, 1), loss([C1, { ...C1, id: 'new' }]), 2);
    expect(kept).toHaveLength(200);
    expect(kept.at(-1)!.comment.id).toBe('new');
    const left = ids(kept.map((r) => r.comment));
    expect([left.includes('c0'), left.includes('c2')]).toEqual([false, true]);

    const many = list(201, 2).map((r) => ({ ...r.comment, id: `many-${r.comment.id}` }));
    expect(ids(withRemoved(kept, loss(many), 3).map((r) => r.comment))).toEqual(ids(many));
  });

  it('is not shown past a week in a page left open', () => {
    const [old, recent] = [list(1, 1)[0], { ...list(1, Date.now())[0] }];
    expect(stillKept([old, recent])).toEqual([recent]);
    // The same list while there is nothing to leave out: it is asked at every render.
    const all = [recent];
    expect(stillKept(all)).toBe(all);
  });

  it('comes back from storage as it was, for a week', () => {
    const now = Date.now();
    const kept = withRemoved([], loss([C1]), now);
    const stored: unknown = JSON.parse(JSON.stringify(kept));
    expect(parseRemoved(stored)).toEqual(kept);
    vi.useFakeTimers({ now: now + 7 * 24 * 60 * 60 * 1000 - 1000 });
    expect(parseRemoved(stored)).toEqual(kept);
    vi.setSystemTime(now + 7 * 24 * 60 * 60 * 1000 + 1000);
    expect(parseRemoved(stored)).toBeUndefined();
  });

  it('is only what reads as a comment', () => {
    const [good] = withRemoved([], loss([C1]), Date.now());
    const bad = [
      null,
      'text',
      { ...good, at: 'today' },
      { ...good, before: undefined },
      { ...good, comment: null },
      { ...good, comment: { text: 'No id' } },
    ];
    expect(parseRemoved([...bad, good])).toEqual([good]);
    expect(parseRemoved(bad)).toBeUndefined();
    expect(parseRemoved({ 0: good })).toBeUndefined();
    // An agent's marker can be without a time, and what is none is left out of it.
    const { timestamp, ...timeless } = C1;
    expect(timestamp).toBeDefined();
    for (const comment of [timeless, { ...C1, timestamp: { toString: 1 } }]) {
      const [read] = parseRemoved([{ ...good, comment }])!;
      expect(read.comment).toEqual(timeless);
    }
  });
});

it('says what was removed, and from where', () => {
  const [here, there] = ['/docs/plan.md', 'C:\\docs\\notes.md'];
  const said = (paths: string[]) =>
    removedMessage(
      paths.map((path) => ({ path })),
      here,
    );
  expect(said([here])).toEqual({
    message: 'A comment you had not handed off was removed.',
    label: 'Put it back',
  });
  expect(said([here, here])).toEqual({
    message: '2 comments you had not handed off were removed.',
    label: 'Put them back',
  });
  expect(said([there]).message).toBe('notes.md: A comment you had not handed off was removed.');
  expect(said([here, there]).message).toBe(
    '2 comments you had not handed off were removed in 2 files.',
  );
});
