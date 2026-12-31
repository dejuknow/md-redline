import { describe, expect, it } from 'vitest';
import {
  addReply,
  editComment,
  editReply,
  insertComment,
  parseComments,
  removeComment,
  resolveComment,
} from './comment-parser';
import {
  recordGiven,
  recordOpenedAgain,
  recordReopened,
  recordSending,
  type HandedOffRecord,
} from './handed-off';
import { standingKeys } from './answered-comments';
import { keepUnheardWords, keptWordsMessage, waitsInReview } from './unheard-words';

const DOC = '# Plan\n\nThe beta opens in week one.\n\nInvites go out on Monday.\n';
const READER = 'Sam';

/** `raw` with the reader's comment on `anchor`. */
const commented = (raw: string, anchor: string, id: string) =>
  insertComment(raw, anchor, `about ${anchor}`, READER, undefined, undefined, undefined, id);
const inFile = (raw: string, id: string) => parseComments(raw).comments.find((c) => c.id === id);
const given = (raw: string) =>
  recordGiven(undefined, { comments: parseComments(raw).comments }, 1_000)!;
const keep = (
  mine: string,
  disk: string,
  record: HandedOffRecord | undefined,
  { base = mine, waits }: { base?: string; waits?: () => boolean } = {},
) => keepUnheardWords({ base, mine, disk }, record, waits);
const ids = (kept: { opened: { id: string }[] } | null) => kept?.opened.map((c) => c.id);

const SENT = commented(DOC, 'week one', 'a');
const REPLY = { id: 'r-agent', text: 'Done.', author: 'Claude', agent: true };

describe('a comment changed since an agent was given it', () => {
  const mine = editComment(SENT, 'a', 'week two, surely');

  it('opens again with the new words when the agent resolves the old ones', () => {
    // It read the file before the new words were saved.
    const kept = keep(mine, resolveComment(SENT, 'a'), given(SENT))!;
    expect(ids(kept)).toEqual(['a']);
    expect(kept.lost).toEqual([]);
    expect(inFile(kept.text, 'a')).toMatchObject({
      text: 'week two, surely',
      status: 'open',
      resolved: false,
      anchor: 'week one',
    });
    // And after, with the new words in its marker.
    expect(inFile(keep(mine, resolveComment(mine, 'a'), given(SENT))!.text, 'a')).toMatchObject({
      text: 'week two, surely',
      status: 'open',
    });
  });

  it('opens again on a reply, and keeps what the agent answered', () => {
    const replied = addReply(SENT, 'a', 'Or week two?', READER);
    const agents = resolveComment(transform(SENT, 'a', REPLY), 'a');
    const kept = keep(replied, agents, given(SENT))!;
    const back = inFile(kept.text, 'a')!;
    expect(back.status).toBe('open');
    expect(back.replies?.map((r) => r.text)).toEqual(['Done.', 'Or week two?']);
  });

  it('goes back where it was when the agent took its marker out', () => {
    const disk = removeComment(mine, 'a').replace('Monday', 'Tuesday');
    const kept = keep(mine, disk, given(SENT))!;
    expect(ids(kept)).toEqual(['a']);
    const { comments, cleanMarkdown } = parseComments(kept.text);
    expect(cleanMarkdown).toBe(parseComments(disk).cleanMarkdown);
    expect(comments).toMatchObject([{ id: 'a', anchor: 'week one', text: 'week two, surely' }]);
    expect(cleanMarkdown.slice(comments[0].cleanOffset)).toMatch(/^week one/);
  });

  it('goes on what its line became when the agent rewrote it', () => {
    const disk = removeComment(mine, 'a').replace(
      'The beta opens in week one.',
      'We open the beta in June.',
    );
    const kept = keep(mine, disk, given(SENT))!;
    expect(kept.lost).toEqual([]);
    // As a comment whose words the agent rewrote and left open: "Re-anchored".
    expect(parseComments(kept.text).comments).toMatchObject([
      {
        id: 'a',
        text: 'week two, surely',
        anchor: 'week one',
        recoveredAnchor: 'We open the beta in June.',
      },
    ]);
  });

  it('goes to the end when nothing is left to put it on', () => {
    for (const disk of ['', '***\n', '***']) {
      const kept = keep(mine, disk, given(SENT))!;
      expect(ids(kept), disk).toEqual(['a']);
      expect(kept.text.startsWith(disk), disk).toBe(true);
      expect(inFile(kept.text, 'a'), disk).toMatchObject({ text: 'week two, surely' });
    }
  });

  it('adds no line break to a text that ends without one, where it can', () => {
    /** The text without comments, once the commented paragraph above `tail` was cut. */
    const cut = (tail: string) => {
      const sent = commented(`The beta opens in week one.\n\n${tail}`, 'week one', 'a');
      const reworded = editComment(sent, 'a', 'week two');
      const { text } = keep(reworded, tail, given(sent))!;
      expect(text.startsWith(tail), tail).toBe(true);
      return parseComments(text).cleanMarkdown;
    };
    expect(cut('Invites go out.')).toBe('Invites go out.');
    // A marker on these lines would change what they are.
    for (const tail of ['```\nx\n```', '| 1 |', '[a]: https://example.com', '***', '    x']) {
      expect(cut(tail), tail).toBe(`${tail}\n`);
    }
  });

  it('leaves out the replies the reader deleted since', () => {
    const replied = addReply(SENT, 'a', 'Or week two?', READER);
    const texts = (kept: ReturnType<typeof keep>) =>
      inFile(kept!.text, 'a')?.replies?.map((r) => r.text);
    // Deleted and saved, but in the agent's copy still, or deleted and not saved yet.
    const deleted = recordSending(given(replied), replied, mine);
    expect(texts(keep(mine, resolveComment(replied, 'a'), deleted))).toBeUndefined();
    const old = { base: editComment(replied, 'a', 'week two') };
    expect(texts(keep(mine, resolveComment(old.base, 'a'), given(SENT), old))).toBeUndefined();
    // One from before replies said whose they are comes in marked as an agent's (#102).
    const legacy = replied.replace(',"agent":false', '');
    const stamped = replied.replace('"agent":false', '"agent":true');
    expect(stamped).not.toBe(replied);
    const gone = recordSending(given(legacy), legacy, mine);
    for (const copy of [legacy, stamped])
      expect(texts(keep(mine, resolveComment(copy, 'a'), gone))).toBeUndefined();
    // One this page never had was written in another window, whether it went out or not.
    for (const record of [given(SENT), given(replied)]) {
      const news = keep(mine, resolveComment(replied, 'a'), record, { base: SENT });
      expect(texts(news)).toEqual(['Or week two?']);
    }
  });

  it('goes above code that runs on to the end of the file', () => {
    const cases: [string, string][] = [
      ['```\nsample\n', '```'],
      ['Text\n\n~~~js\nsample', '~~~js'],
      ['<!-- a note\nleft open', '<!-- a note'],
    ];
    // A byte order mark is no such thing.
    const bom = '\uFEFFInvites go out.\n';
    const sentBom = commented(`${bom}\nThe beta opens in week one.\n`, 'week one', 'a');
    const end = keep(editComment(sentBom, 'a', 'week two'), bom, given(sentBom))!;
    expect(end.text.startsWith(bom)).toBe(true);

    for (const [tail, opener] of cases) {
      const sent = commented(`The beta opens in week one.\n\n${tail}`, 'week one', 'a');
      const { text } = keep(editComment(sent, 'a', 'week two'), tail, given(sent))!;
      expect(parseComments(text).cleanMarkdown, tail).toBe(tail);
      expect(text.indexOf('@comment'), tail).toBeLessThan(text.indexOf(opener));
      expect(inFile(text, 'a')?.text, tail).toBe('week two');
    }
  });

  it('is told apart from one another window has reworded since', () => {
    // This window missed `later`, which the agent finished: nothing old over it.
    const later = editComment(mine, 'a', 'week three');
    const record = recordSending(given(SENT), mine, later);
    for (const disk of [resolveComment(later, 'a'), removeComment(later, 'a')]) {
      expect(keep(mine, disk, record)).toBeNull();
      expect(ids(keep(later, disk, record))).toEqual(['a']);
    }
  });

  it('opens again when the agent answered first and finished it after', () => {
    const replied = addReply(SENT, 'a', 'Or week two?', READER);
    const [own] = parseComments(replied).comments[0].replies!;
    const answered = replied.replace(/"replies":\[(.*?)\]/, (_, r: string) => {
      const time = { timestamp: '2026-01-02T00:00:00.000Z' };
      return `"replies":[${r},${JSON.stringify({ ...REPLY, ...time })}]`;
    });
    for (const disk of [resolveComment(answered, 'a'), removeComment(answered, 'a')]) {
      const kept = keep(answered, disk, given(SENT))!;
      expect(inFile(kept.text, 'a')?.replies?.map((r) => r.id)).toEqual([own.id, REPLY.id]);
    }
    // From a copy without the answer: what the agent said is kept too.
    const kept = keep(answered, resolveComment(SENT, 'a'), given(SENT))!;
    expect(inFile(kept.text, 'a')?.replies?.map((r) => r.id)).toEqual([own.id, REPLY.id]);
  });

  it('keeps the line ends of the file', () => {
    const windows = removeComment(mine, 'a').replaceAll('\n', '\r\n');
    const kept = keep(mine.replaceAll('\n', '\r\n'), windows, given(SENT))!;
    expect(kept.text.replaceAll('\r\n', '')).not.toContain('\n');
    expect(inFile(kept.text, 'a')?.text).toBe('week two, surely');
  });

  it('opens again once: finished after that, the new words were there to be read', () => {
    const first = keep(mine, resolveComment(mine, 'a'), given(SENT))!;
    const record = recordOpenedAgain(given(SENT), first.opened, 2_000)!;
    // Open again on this page only: the agent can not have seen it.
    const again = resolveComment(mine, 'a');
    expect(ids(keep(first.text, again, record, { base: again }))).toEqual(['a']);
    // It was saved, and the agent finished it all the same.
    expect(keep(first.text, again, record)).toBeNull();
    // Also after it said something first.
    const answered = transform(first.text, 'a', REPLY);
    expect(keep(answered, resolveComment(answered, 'a'), record)).toBeNull();
    // Other words since are news again.
    const reworded = editComment(first.text, 'a', 'week three');
    expect(ids(keep(reworded, resolveComment(reworded, 'a'), record))).toEqual(['a']);
  });

  it('keeps the reader’s words over an older copy of them', () => {
    // The agent took its copy between two changes, or before the comment was reopened.
    const later = editComment(mine, 'a', 'week three');
    const text = (kept: ReturnType<typeof keep>) => inFile(kept!.text, 'a')?.text;
    expect(text(keep(later, resolveComment(mine, 'a'), given(SENT)))).toBe('week three');
    const reopened = recordReopened(given(SENT), parseComments(SENT).comments[0], 2_000);
    expect(text(keep(mine, resolveComment(SENT, 'a'), reopened))).toBe('week two, surely');

    const replied = addReply(SENT, 'a', 'Or week two?', READER);
    const reply = parseComments(replied).comments[0].replies![0];
    const changed = editReply(replied, 'a', reply.id, 'Or week four?');
    const kept = keep(changed, resolveComment(replied, 'a'), given(SENT))!;
    expect(inFile(kept.text, 'a')?.replies?.map((r) => r.text)).toEqual(['Or week four?']);
  });
});

describe('a comment that stays finished', () => {
  const resolved = resolveComment(SENT, 'a');

  it('is one the agent has as it stands', () => {
    expect(keep(SENT, resolved, given(SENT))).toBeNull();
    expect(keep(SENT, DOC, given(SENT))).toBeNull();
  });

  it('is one no agent was given', () => {
    const two = commented(SENT, 'Monday', 'b');
    expect(keep(SENT, resolved, undefined)).toBeNull();
    expect(keep(two, resolveComment(two, 'b'), given(SENT))).toBeNull();
  });

  it('is one the reader resolved or deleted, here or in another window', () => {
    const mine = editComment(SENT, 'a', 'week two');
    for (const after of [resolveComment(mine, 'a'), removeComment(mine, 'a')]) {
      expect(keep(mine, after, recordSending(given(SENT), mine, after))).toBeNull();
    }
  });

  it('is one whose words wait in a review, while its marker is there', () => {
    const mine = editComment(SENT, 'a', 'week two');
    const [c] = parseComments(mine).comments;
    const path = '/w/plan.md';
    const session = {
      filePaths: [path],
      sentCommentIds: ['a'],
      sentReplyIds: standingKeys([c], path).get('a'),
      queuedRevisitIds: ['a'],
    };
    const waiting = (s: Partial<typeof session>) =>
      waitsInReview(c, path, [{ ...session, ...s }], given(SENT));
    expect(waiting({})).toBe(true);
    // The batch says to leave what is finished alone.
    expect(waiting({ queuedRevisitIds: ['b'] })).toBe(false);
    expect(waiting({ queuedRevisitIds: undefined })).toBe(false);
    expect(waiting({ filePaths: ['/w/other.md'] })).toBe(false);
    const old = standingKeys(parseComments(SENT).comments, path).get('a');
    expect(waiting({ sentReplyIds: old })).toBe(false);

    const waits = () => true;
    expect(keep(mine, resolveComment(mine, 'a'), given(SENT), { waits })).toBeNull();
    // Resolved from an older copy: the new words would not be there to look at.
    const stale = keep(mine, resolveComment(SENT, 'a'), given(SENT), { waits })!;
    expect(inFile(stale.text, 'a')).toMatchObject({ text: 'week two', status: 'open' });
    // The agent would find nothing under that id.
    expect(ids(keep(mine, removeComment(mine, 'a'), given(SENT), { waits }))).toEqual(['a']);
  });

  it('is one that was finished here already', () => {
    const mine = resolveComment(editComment(SENT, 'a', 'week two'), 'a');
    expect(keep(mine, removeComment(mine, 'a'), given(SENT))).toBeNull();
  });
});

it('leaves the comments beside it as the agent left them', () => {
  const two = commented(SENT, 'Monday', 'b');
  const mine = editComment(two, 'a', 'week two');
  const disk = resolveComment(resolveComment(mine, 'a'), 'b');
  const kept = keep(mine, disk, given(two))!;
  expect(ids(kept)).toEqual(['a']);
  expect(inFile(kept.text, 'b')?.status).toBe('resolved');
});

it('says how many', () => {
  expect(keptWordsMessage(1)).toMatch(/^The agent finished a comment .* It's open again\.$/);
  expect(keptWordsMessage(2)).toMatch(/^The agent finished 2 comments .* They're open again\.$/);
});

/** `raw` with `reply` put on comment `id`, as an agent writes it. */
function transform(raw: string, id: string, reply: Record<string, unknown>): string {
  return raw.replace(/<!-- @comment(\{.*?\}) -->/g, (all, json: string) => {
    const c = JSON.parse(json) as Record<string, unknown>;
    if (c.id !== id) return all;
    const timestamp = '2026-01-02T00:00:00.000Z';
    return `<!-- @comment${JSON.stringify({ ...c, replies: [{ timestamp, ...reply }] })} -->`;
  });
}
