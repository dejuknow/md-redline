import { describe, expect, it } from 'vitest';
import {
  addReply,
  editComment,
  editReply,
  insertComment,
  parseComments,
  removeComment,
  removeReply,
  resolveComment,
} from './comment-parser';
import {
  recordGiven,
  recordOpenedAgain,
  recordReopened,
  recordSending,
  recordUndone,
  type HandedOffRecord,
} from './handed-off';
import { standingKeys } from './answered-comments';
import { keepUnheardWords, keptWordsMessages, waitsInReview } from './unheard-words';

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

describe('an older copy saved over what the reader did since', () => {
  const later = editComment(SENT, 'a', 'week two');
  /** `text` as an agent leaves it that read it a while ago. */
  const stale = (text: string) => text.replace('Monday', 'Tuesday');
  const saved = (...texts: string[]) =>
    texts.slice(1).reduce<HandedOffRecord | undefined>((r, text, i) => {
      return recordSending(r, texts[i], text);
    }, undefined);

  it('gets their newest words back, whether an agent was given the comment or not', () => {
    for (const record of [saved(SENT, later), recordSending(given(SENT), SENT, later)]) {
      const kept = keep(later, stale(SENT), record)!;
      expect(kept).toMatchObject({ opened: [], lost: [], restored: 1, undone: 0 });
      expect(kept.text).toBe(stale(later));
    }
    // From before any of several changes, too.
    const last = editComment(later, 'a', 'week three');
    expect(keep(last, stale(SENT), saved(SENT, later, last))!.text).toBe(stale(last));
    expect(keep(last, stale(later), saved(SENT, later, last))!.text).toBe(stale(last));
  });

  it('gets their replies back beside what the agent answered', () => {
    const replied = addReply(SENT, 'a', 'Or week two?', READER);
    const kept = keep(replied, transform(SENT, 'a', REPLY), saved(SENT, replied))!;
    expect(kept.restored).toBe(1);
    const back = inFile(kept.text, 'a')!;
    expect(back.status).toBeUndefined();
    expect(back.replies?.map((r) => r.text)).toEqual(['Done.', 'Or week two?']);
    // Also when it signs its answer as a person's.
    const signed = addReply(stale(SENT), 'a', 'Week one it is.', READER);
    expect(
      inFile(keep(replied, signed, saved(SENT, replied))!.text, 'a')?.replies?.map((r) => r.text),
    ).toEqual(['Week one it is.', 'Or week two?']);
    expect(keep(replied, signed, saved(SENT, replied), { base: SENT })).toBeNull();
    // One they changed, and one they deleted.
    const { id } = inFile(replied, 'a')!.replies![0];
    const changed = editReply(replied, 'a', id, 'Or week four?');
    const one = keep(changed, stale(replied), saved(SENT, replied, changed))!;
    expect(one.text).toBe(stale(changed));
    expect(keep(SENT, stale(replied), saved(replied, SENT))!.text).toBe(stale(SENT));
  });

  it('gets an answer to a question of the agent’s back', () => {
    const asked = insertComment(
      DOC,
      'week one',
      'Which week?',
      'Claude',
      undefined,
      undefined,
      0,
      'q',
    ).replace('"id":"q"', '"id":"q","agentInitiated":true');
    const answered = addReply(asked, 'q', 'The first.', READER);
    const kept = keep(answered, stale(asked), saved(asked, answered))!;
    expect(kept.text).toBe(stale(answered));
  });

  it('keeps what they finished finished, unless the agent said something new', () => {
    for (const after of [resolveComment(SENT, 'a'), removeComment(SENT, 'a')]) {
      const record = saved(SENT, after);
      const kept = keep(after, stale(SENT), record)!;
      expect(kept).toMatchObject({ opened: [], restored: 1 });
      expect(kept.text).toBe(stale(after));
      // An answer on it, or a question that opens it again.
      expect(keep(after, transform(SENT, 'a', REPLY), record)).toBeNull();
    }
    // Deleted once it was resolved: it comes back either way.
    const [closed, none] = [resolveComment(SENT, 'a'), removeComment(SENT, 'a')];
    for (const copy of [SENT, closed]) {
      expect(keep(none, stale(copy), saved(closed, none))!.text).toBe(stale(none));
    }
    // Reworded first and resolved then.
    const done = resolveComment(later, 'a');
    expect(keep(done, stale(SENT), saved(SENT, later, done))!.text).toBe(stale(done));
    // Reworded first and deleted then, unless the agent said something on it.
    const gone = saved(SENT, later, none);
    expect(keep(none, stale(SENT), gone)!.text).toBe(stale(none));
    expect(keep(none, transform(SENT, 'a', REPLY), gone)).toBeNull();
    // Finished once the agent had answered, in a copy from before it did.
    const answered = transform(SENT, 'a', REPLY);
    for (const after of [resolveComment(answered, 'a'), none]) {
      const record = saved(answered, after);
      for (const copy of [SENT, answered]) {
        expect(keep(after, stale(copy), record)!.text).toBe(stale(after));
      }
    }
    // Reworded first and resolved then, with a question on it from before those words.
    const asked = keep(done, transform(SENT, 'a', REPLY), saved(SENT, later, done))!;
    expect(inFile(asked.text, 'a')).toMatchObject({
      text: 'week two',
      replies: [{ text: 'Done.' }],
    });
    expect(inFile(asked.text, 'a')?.status).toBeUndefined();
    // The agent finished it as well.
    expect(keep(done, stale(closed), saved(SENT, later, done))!.text).toBe(stale(done));
  });

  it('opens one again that the agent finished in it, unless it was given the newest words', () => {
    const closed = stale(resolveComment(SENT, 'a'));
    const kept = keep(later, closed, saved(SENT, later))!;
    expect(ids(kept)).toEqual(['a']);
    expect(kept.restored).toBe(0);
    expect(kept.text).toBe(
      stale(resolveComment(later, 'a')).replace(
        /"resolved":true,"status":"resolved"/,
        '"resolved":false,"status":"open"',
      ),
    );
    // It was: only the words go back.
    const told = recordGiven(saved(SENT, later), { comments: parseComments(later).comments }, 5);
    const back = keep(later, closed, told)!;
    expect(back).toMatchObject({ opened: [], restored: 1 });
    expect(back.text).toBe(stale(resolveComment(later, 'a')));
  });

  it('is not one that reads as the last version did', () => {
    // Another program saved the text, and the reader has not saved the comment yet.
    expect(keep(later, stale(SENT), saved(SENT, later), { base: SENT })).toBeNull();
    expect(keep(DOC, stale(SENT), saved(SENT, DOC), { base: SENT })).toBeNull();
    // What they have not saved yet goes in with the rest.
    const last = editComment(later, 'a', 'week three');
    expect(keep(last, stale(SENT), saved(SENT, later), { base: later })!.text).toBe(stale(last));
    // Deleted on the page only: as it was saved, for that delete to be made on.
    expect(keep(DOC, stale(SENT), saved(SENT, later), { base: later })!.text).toBe(stale(later));
  });

  it('is no words the reader never wrote, nor any they went back to', () => {
    expect(keep(later, stale(editComment(SENT, 'a', 'Done.')), saved(SENT, later))).toBeNull();
    expect(keep(SENT, stale(later), saved(SENT, later, SENT))!.text).toBe(stale(SENT));
    expect(keep(later, stale(SENT), saved(SENT, later, SENT))).toBeNull();
    // Brought back by an undo.
    expect(keep(DOC, stale(SENT), saved(SENT, DOC, SENT))).toBeNull();
    expect(keep(DOC, stale(SENT), undefined)).toBeNull();
  });

  it('is left to the window that has the newest words', () => {
    const last = editComment(later, 'a', 'week three');
    const record = saved(SENT, later, last);
    expect(keep(later, stale(SENT), record)).toBeNull();
    // Finished in another window, which this one has not heard of.
    const gone = recordSending(recordSending(given(SENT), SENT, later), later, DOC);
    expect(keep(later, stale(SENT), gone)).toBeNull();
    // Resolved there, both do the same.
    const done = resolveComment(later, 'a');
    for (const mine of [later, done]) {
      expect(keep(mine, stale(SENT), saved(SENT, later, done))!.text).toBe(stale(done));
    }
    // One this window never had: another one resolved it, and this copy has it so.
    expect(keep(DOC, resolveComment(SENT, 'a'), saved(SENT, resolveComment(SENT, 'a')))).toBeNull();
  });

  it('is told apart from the file put back as it was, which is only said', () => {
    const two = commented(later, 'Monday', 'b');
    const record = saved(SENT, later, two);
    for (const version of [SENT, later]) {
      const kept = keep(two, version, record);
      if (version === later) expect(kept).toBeNull();
      else expect(kept).toMatchObject({ text: version, opened: [], restored: 0, undone: 1 });
    }
    // Resolved in it, whether an agent had the comment or not.
    const closed = resolveComment(SENT, 'a');
    for (const first of [undefined, given(SENT)]) {
      const steps = [closed, SENT, later].slice(1);
      const r = steps.reduce((x, text, i) => recordSending(x, [closed, SENT][i], text), first);
      expect(keep(later, closed, r)).toMatchObject({ text: closed, opened: [], undone: 1 });
    }
    // One an agent saved, and saved the same way again once it was put right.
    const copy = stale(SENT);
    const put = recordSending(saved(SENT, later), copy, stale(later));
    expect(keep(stale(later), copy, put)).toMatchObject({ restored: 1, undone: 0 });
  });

  it('is only told of once it was put right often enough, whatever else it did', () => {
    const two = commented(SENT, 'Monday', 'b');
    const [one, own] = [resolveComment(two, 'b'), resolveComment(two, 'a')].map((text) =>
      text.replace('Invites go', 'Invites went'),
    );
    const mine = editComment(editComment(own, 'a', 'new a'), 'b', 'new b');
    const record = saved(own, mine);
    const texts = { base: mine, mine, disk: one };
    expect(keepUnheardWords(texts, record)?.text).not.toBe(one);
    expect(keepUnheardWords({ ...texts, isMeant: true }, record)).toEqual({
      text: one,
      opened: [],
      lost: [],
      restored: 0,
      undone: 2,
    });
    // What the agent finished without having read it opens still, which it does once.
    const finished = resolveComment(own, 'b');
    const next = editComment(own, 'b', 'new b');
    const after = recordSending(given(own), own, next);
    const last = { base: next, mine: next, disk: finished, isMeant: true };
    expect(ids(keepUnheardWords(last, after))).toEqual(['b']);
  });

  it('stays out of a file put back as it was before there was a comment', () => {
    const two = commented(SENT, 'Monday', 'b');
    const own = editComment(two, 'b', 'or Friday');
    const record = recordSending(recordSending(given(two), SENT, two), two, own);
    // That is also all an agent leaves that only takes out what it finished.
    expect(ids(keep(own, SENT, record))).toEqual(['b']);
    const cases = [
      [editComment(own, 'a', 'week two'), 2],
      [own.replace('Invites go', 'Invites went'), 1],
    ] as const;
    for (const [now, undone] of cases) {
      const kept = keep(now, SENT, recordSending(record, own, now));
      expect(kept).toEqual({ text: SENT, opened: [], lost: [], restored: 0, undone });
    }
  });

  it('leaves out a reply they deleted, whoever signed the answer below it', () => {
    const texts = (raw: string) => inFile(raw, 'a')?.replies?.map((r) => r.text);
    /** Without word of whose the last reply is, as in older files or by an agent. */
    const plain = (raw: string) => {
      const at = raw.lastIndexOf(',"agent":false');
      return raw.slice(0, at) + raw.slice(at + ',"agent":false'.length);
    };
    for (const [older, newer] of [
      [String, String],
      [String, plain],
      [plain, plain],
    ]) {
      const replied = older(addReply(SENT, 'a', 'Or week two?', READER));
      const both = newer(addReply(stale(replied), 'a', 'Week two it is.', READER));
      expect(texts(both)).toEqual(['Or week two?', 'Week two it is.']);
      const kept = keep(SENT, both, saved(SENT, replied, SENT))!;
      expect(texts(kept.text)).toEqual(['Week two it is.']);
    }
  });

  it('is told apart from the one change another app of theirs made, which is only said', () => {
    const none = removeComment(SENT, 'a');
    const done = resolveComment(later, 'a');
    // Reworded back, reopened, and brought back: nothing else in the file is new.
    for (const [mine, disk, record] of [
      [later, SENT, saved(SENT, later)],
      [done, later, saved(later, done)],
      [none, SENT, saved(SENT, none)],
    ] as const) {
      expect(keep(mine, disk, record)).toMatchObject({ text: disk, restored: 0, undone: 1 });
    }
    // The same with the marker written another way.
    const closed = '"resolved":true,"status":"resolved"';
    expect(done).toContain(closed);
    const older = done.replace(closed, '"status":"resolved"');
    expect(keep(older, later, saved(later, older))).toMatchObject({ restored: 0, undone: 1 });
    // With unsaved work on another comment, too.
    const two = commented(later, 'Monday', 'b');
    const mine = editComment(two, 'b', 'or Friday');
    const back = editComment(two, 'a', 'about week one');
    const kept = keep(mine, back, saved(SENT, later, two), { base: two });
    expect(kept).toMatchObject({ text: back, restored: 0, undone: 1 });
  });

  it('keeps what the reader undid in another app, after it was told of', () => {
    const last = editComment(later, 'a', 'week three');
    const told = recordGiven(
      saved(SENT, later, last),
      { comments: parseComments(last).comments },
      5,
    );
    const record = recordUndone(told, last, later);
    // Words from before those are old still, and the agent has not read these.
    expect(keep(later, stale(SENT), record)!.text).toBe(stale(later));
    expect(ids(keep(later, resolveComment(later, 'a'), record))).toEqual(['a']);
    // A comment they brought back there is not finished in yet another window.
    const none = removeComment(later, 'a');
    const brought = recordUndone(saved(SENT, later, none), none, later);
    expect(keep(later, stale(SENT), brought)!.text).toBe(stale(later));
  });

  it('knows older copies still once git took the file back and forward', () => {
    const none = removeComment(later, 'a');
    const done = resolveComment(later, 'a');
    const cases = [editComment(later, 'a', 'week three'), done, none].flatMap((now) =>
      [undefined, given(SENT)].map((first) => ({ now, first })),
    );
    for (const { now, first } of cases) {
      const record = recordSending(recordSending(first, SENT, later), later, now)!;
      expect(keep(now, SENT, record)).toMatchObject({ text: SENT, undone: 1 });
      const back = recordUndone(record, now, SENT)!;
      expect(keep(SENT, now, back)).toBeNull();
      expect(recordUndone(back, SENT, now)).toBe(back);
      for (const copy of [SENT, later]) {
        expect(keep(now, stale(copy), back)!.text).toBe(stale(now));
      }
      expect(keep(now, SENT, back)).toMatchObject({ text: SENT, undone: 1 });
    }
  });

  it('is known by the marks its answers have since, when it has none', () => {
    const texts = (raw: string) => inFile(raw, 'a')?.replies?.map((r) => [r.text, r.agent]);
    // An agent's answer, signed as the reader and marked as its own once it came in.
    const plain = transform(SENT, 'a', { id: 'r-agent', text: 'Done.', author: READER });
    const marked = transform(SENT, 'a', { ...REPLY, author: READER });
    const own = editComment(marked, 'a', 'week two');
    const kept = keep(own, stale(plain), saved(marked, own))!;
    expect(kept).toMatchObject({ restored: 1, undone: 0 });
    expect(inFile(kept.text, 'a')?.text).toBe('week two');
    expect(texts(kept.text)).toEqual([['Done.', true]]);
    // One they resolved or deleted since stays so, unless there is another answer.
    for (const now of [resolveComment(marked, 'a'), removeComment(marked, 'a')]) {
      const record = saved(marked, now);
      expect(keep(now, stale(plain), record)!.text).toBe(stale(now));
      const more = addReply(stale(plain), 'a', 'And this.', READER);
      expect(keep(now, more, record)).toBeNull();
    }
  });

  it('leaves the replies in the order they were in', () => {
    const replied = addReply(later, 'a', 'Or week two?', READER);
    const both = addReply(replied, 'a', 'Two it is.', 'Claude').replace(
      /("author":"Claude","timestamp":"[^"]*","agent":)false/,
      '$1true',
    );
    const [own, answer] = inFile(both, 'a')!.replies!;
    const record = saved(SENT, later, replied);
    // Theirs deleted in another app: nothing else is new, answer below it or not.
    const without = removeReply(both, 'a', own.id);
    expect(inFile(without, 'a')?.replies).toEqual([{ ...answer, agent: true }]);
    expect(keep(both, without, record)).toMatchObject({ restored: 0, undone: 1 });
    expect(inFile(keep(both, stale(without), record)!.text, 'a')?.replies).toEqual([own, answer]);
  });

  it('has the answer the reader gave to a decision, although the words with it stayed', () => {
    const verdict = (raw: string, how: string) =>
      raw.replace(/"verdict":"[^"]*"/, `"verdict":"${how}"`);
    const asked = SENT.replace('"id":"a"', '"id":"a","agentInitiated":true');
    const yes = addReply(asked, 'a', 'As we said.', READER).replace(
      '"text":"As we said."',
      '"text":"As we said.","verdict":"approved"',
    );
    const no = verdict(yes, 'rejected');
    expect(no).not.toBe(yes);
    expect(keep(no, stale(yes), saved(yes, no))!.text).toBe(stale(no));
  });

  it('opens a comment again for its newest words, not once more for older ones', () => {
    const last = editComment(later, 'a', 'week three');
    const opened = recordOpenedAgain(given(SENT), parseComments(later).comments, 5)!;
    const record = recordSending(opened, later, last);
    // The words it was opened for are old now, so a copy that has them is older.
    const kept = keep(last, stale(resolveComment(later, 'a')), record)!;
    expect(ids(kept)).toEqual(['a']);
    expect(inFile(kept.text, 'a')?.text).toBe('week three');
  });

  it('is judged marker by marker', () => {
    const two = commented(SENT, 'Monday', 'b');
    const mine = removeComment(editComment(two, 'a', 'week two'), 'b');
    const kept = keep(mine, two.replace('# Plan', '# The plan'), saved(two, mine))!;
    expect(kept.restored).toBe(2);
    expect(kept.text).toBe(mine.replace('# Plan', '# The plan'));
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

it('says what it did, and to how many', () => {
  const said = (opened: number, restored = 0, undone = 0) =>
    keptWordsMessages({ opened: { length: opened }, restored, undone });
  expect(said(1)).toEqual([
    "The agent finished a comment before you sent your change to it. It's open again.",
  ]);
  expect(said(2)).toEqual([
    "The agent finished 2 comments before you sent your changes to them. They're open again.",
  ]);
  expect(said(0, 1)).toEqual([
    'An older copy of this file was saved over your change to a comment. Your change is back.',
  ]);
  expect(said(0, 3)).toEqual([
    'An older copy of this file was saved over your changes to 3 comments. Your changes are back.',
  ]);
  expect(said(0, 0, 1)).toEqual(['Your change to a comment was undone in the file.']);
  expect(said(0, 0, 2)).toEqual(['Your changes to 2 comments were undone in the file.']);
  expect(said(1, 1)).toHaveLength(2);
  expect(keptWordsMessages(null)).toEqual([]);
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
