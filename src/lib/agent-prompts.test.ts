import { describe, expect, it } from 'vitest';
import {
  buildAddressCommentsPrompt,
  buildEditedFilesPrompt,
  buildResumedDecisionsPrompt,
  buildTriagePrompt,
  handoffComments,
  sendableComments,
} from './agent-prompts';
import type { DecisionSpec, MdComment } from '../types';
import { againKey } from './answered-comments';
import before from './__fixtures__/hand-off-prompts-before-resume.json';

function comment(overrides: Partial<MdComment>): MdComment {
  return {
    id: 'c',
    anchor: 'a',
    text: 't',
    author: 'Dennis',
    timestamp: '2026-01-01T00:00:00.000Z',
    ...overrides,
  } as MdComment;
}

describe('sendableComments and handoffComments', () => {
  const mine = comment({ id: 'mine' });
  const mineResolved = comment({ id: 'mine-resolved', status: 'resolved' });
  const note = comment({ id: 'note', author: 'Claude', agentInitiated: true });
  const noteIAnswered = comment({
    id: 'note-answered',
    author: 'Claude',
    agentInitiated: true,
    replies: [{ id: 'r1', text: 'yes, rename it', author: 'Dennis', timestamp: 'x', agent: false }],
  });
  const noteAgentHasLastWord = comment({
    id: 'note-agent-last',
    author: 'Claude',
    agentInitiated: true,
    replies: [
      { id: 'r1', text: 'yes', author: 'Dennis', timestamp: 'x' },
      { id: 'r2', text: 'done', author: 'Claude', timestamp: 'y', agent: true },
    ],
  });
  const noteAnsweredResolved = comment({
    ...noteIAnswered,
    id: 'note-resolved',
    status: 'resolved',
  });
  const all = [mine, mineResolved, note, noteIAnswered, noteAgentHasLastWord, noteAnsweredResolved];

  it("sendable is the reviewer's own open comments", () => {
    expect(sendableComments(all).map((c) => c.id)).toEqual(['mine']);
  });

  // A clipboard handoff has no live mdr_ask to carry a reply on an agent's
  // thread, so the thread goes with the handoff while the reviewer has the
  // last word on it.
  it('a handoff adds open agent threads where the reviewer replied last, in document order', () => {
    expect(handoffComments(all).map((c) => c.id)).toEqual(['mine', 'note-answered']);
  });

  // An answered mdr_ask question looks exactly like a note the reviewer
  // replied to, and its answer already went back through mdr_ask.
  it('leaves out an agent thread whose review is still open', () => {
    const inLiveReview = comment({ ...noteIAnswered, id: 'live', sessionId: 'rev_live' });
    const fromEndedReview = comment({ ...noteIAnswered, id: 'ended', sessionId: 'rev_old' });
    const ids = handoffComments([mine, inLiveReview, fromEndedReview], new Set(['rev_live']));
    expect(ids.map((c) => c.id)).toEqual(['mine', 'ended']);
  });

  // A decision card belongs to the reader's deck, answered or not, so a
  // handoff never carries it; once sent it is a `decided` thread like any other.
  it('leaves out a decision card whose verdict is the last reply', () => {
    const decision = {
      why: 'w',
      stakes: 'shapes' as const,
      options: [{ label: 'A' }, { label: 'B' }],
    };
    const card = comment({ ...noteIAnswered, id: 'card', sessionId: 'deck_old', decision });
    const sent = comment({
      ...noteIAnswered,
      id: 'sent',
      sessionId: 'deck_old',
      decided: { sentAt: '2026-01-01T00:00:00.000Z', stakes: 'shapes', verdict: 'discuss' },
    });
    expect(handoffComments([mine, card, sent]).map((c) => c.id)).toEqual(['mine', 'sent']);
  });

  describe('with a hold for what open reviews carry', () => {
    const none = new Set<string>();
    const ids = (list: MdComment[], hold: Parameters<typeof handoffComments>[3]) =>
      handoffComments(list, undefined, undefined, hold).map((c) => c.id);

    it('leaves out a comment an open review has sent', () => {
      const sent = comment({ id: 'sent' });
      const hold = { file: '/a.md', sent: [{ commentIds: new Set(['sent']), keys: none }] };
      expect(ids([mine, sent], hold)).toEqual(['mine']);
    });

    it('hands off a sent comment again once the reader replies after the send', () => {
      const repliedSince = comment({
        id: 'replied',
        replies: [{ id: 'r1', text: 'one more thing', author: 'Dennis', timestamp: 'x' }],
      });
      const hold = { file: '/a.md', sent: [{ commentIds: new Set(['replied']), keys: none }] };
      expect(ids([repliedSince], hold)).toEqual(['replied']);
    });

    it('hands off a sent comment again once the reader wants it looked at again', () => {
      const [reopened, settled] = [comment({ id: 'reopened' }), comment({ id: 'settled' })];
      const hold = {
        file: '/a.md',
        sent: [{ commentIds: new Set(['reopened', 'settled']), keys: none }],
        revisit: (c: MdComment) => (c.id === 'reopened' ? againKey(c.id, 'r1~x') : null),
      };
      expect(ids([reopened, settled], hold)).toEqual(['reopened']);
    });

    it("leaves out the reader's comments written since the live deck was posted", () => {
      const before = comment({ id: 'before', timestamp: '2026-01-01T00:00:00.000Z' });
      const during = comment({ id: 'during', timestamp: '2026-01-02T00:00:00.000Z' });
      const hold = {
        file: '/a.md',
        sent: [{ commentIds: none, keys: none }],
        deckSince: Date.parse('2026-01-01T12:00:00.000Z'),
      };
      expect(ids([before, during], hold)).toEqual(['before']);
    });

    it("keeps an agent's thread the reader answered, whatever the deck's time", () => {
      const hold = { file: '/a.md', sent: [{ commentIds: none, keys: none }], deckSince: 0 };
      expect(ids([noteIAnswered], hold)).toEqual(['note-answered']);
    });
  });

  // A reply written before the `agent` stamp (#102) has only its author name
  // to go on. Only the reviewer's own name makes it theirs (#227).
  describe('a reply written before the agent stamp', () => {
    const legacy = (id: string, author: string) =>
      comment({
        id,
        author: 'Claude',
        agentInitiated: true,
        replies: [{ id: 'r1', text: 'reply', author, timestamp: 'x' }],
      });

    it("counts as the reviewer's when it carries the reviewer's name", () => {
      expect(handoffComments([legacy('mine', 'Dennis')], undefined, 'Dennis')).toHaveLength(1);
    });

    it('leaves out a thread a second agent replied to', () => {
      expect(handoffComments([legacy('other-agent', 'Codex')], undefined, 'Dennis')).toEqual([]);
    });

    it('leaves out a thread the same agent replied to under another name', () => {
      expect(
        handoffComments([legacy('renamed-agent', 'Claude Code')], undefined, 'Dennis'),
      ).toEqual([]);
    });

    it('leaves the thread out when the reviewer is not known', () => {
      expect(handoffComments([legacy('unknown', 'Dennis')])).toEqual([]);
    });

    it("does not count a reviewer who shares the agent author's name", () => {
      expect(handoffComments([legacy('same-name', 'Claude')], undefined, 'Claude')).toEqual([]);
    });
  });
});

describe('buildAddressCommentsPrompt', () => {
  it('builds a single-file handoff prompt', () => {
    const prompt = buildAddressCommentsPrompt({
      filePaths: ['/tmp/spec.md'],
      commentCounts: new Map([['/tmp/spec.md', 2]]),
      enableResolve: false,
    });

    expect(prompt).toContain("I've left review comments in /tmp/spec.md");
    expect(prompt).toContain('Read /tmp/spec.md');
    expect(prompt).toContain('remove the entire `<!-- @comment{...} -->` marker');
    expect(prompt).not.toContain('## Files to review');
  });

  it('includes multi-file counts and resolve instructions', () => {
    const prompt = buildAddressCommentsPrompt({
      filePaths: ['/tmp/a.md', '/tmp/b.md'],
      commentCounts: new Map([
        ['/tmp/a.md', 1],
        ['/tmp/b.md', 3],
      ]),
      enableResolve: true,
    });

    expect(prompt).toContain('## Files to review');
    expect(prompt).toContain('/tmp/a.md (1 comment)');
    expect(prompt).toContain('/tmp/b.md (3 comments)');
    // One the page has no text of may hold some all the same.
    const oneClosed = buildAddressCommentsPrompt({
      filePaths: ['/tmp/a.md', '/tmp/closed.md'],
      commentCounts: new Map([['/tmp/a.md', 1]]),
      enableResolve: true,
    });
    expect(oneClosed).toMatch(/^2\. \/tmp\/closed\.md$/m);
    expect(prompt).toContain('"status":"resolved"');
    expect(prompt).toContain('add a reply to the `replies` array');
  });

  it('scopes to specific comment IDs when commentIds is provided', () => {
    const prompt = buildAddressCommentsPrompt({
      filePaths: ['/tmp/spec.md'],
      commentCounts: new Map([['/tmp/spec.md', 5]]),
      enableResolve: false,
      commentIds: ['c1', 'c2', 'c3'],
    });

    expect(prompt).toContain('c1');
    expect(prompt).toContain('c2');
    expect(prompt).toContain('c3');
    expect(prompt).toContain('ONLY');
    expect(prompt).toContain('Do not reply to, resolve, or remove any other comment marker');
    // A shared anchor: editing for a listed comment can rewrite text another
    // marker points at, and "leave it untouched" would forbid keeping it valid.
    expect(prompt).toContain(
      'update that marker\'s `anchor` and its context fields as "Keeping anchors valid"',
    );
  });

  it('addresses all comments when commentIds is absent (backward compat)', () => {
    const prompt = buildAddressCommentsPrompt({
      filePaths: ['/tmp/spec.md'],
      commentCounts: new Map([['/tmp/spec.md', 2]]),
      enableResolve: false,
    });

    expect(prompt).toContain('find all');
    expect(prompt).not.toContain('ONLY');
  });

  it('does not ask the agent to fill in a timestamp (md-redline assigns it)', () => {
    const prompt = buildAddressCommentsPrompt({
      filePaths: ['/tmp/spec.md'],
      commentCounts: new Map([['/tmp/spec.md', 1]]),
      enableResolve: true,
    });
    // The example reply schema must NOT include a timestamp field, since
    // agents can't reliably know "now" and tend to hallucinate stale values.
    expect(prompt).not.toContain('"timestamp"');
    expect(prompt).toContain('Do NOT include a `timestamp` field');
  });
});

describe('buildAddressCommentsPrompt — anchor maintenance', () => {
  // A rewrite that leaves anchors pointing at text it deleted detaches the
  // review from the document, and the reviewer only finds out afterwards. The
  // prompt has to say the anchor is a lookup key, not just a description.
  it.each([true, false])(
    'tells the agent to keep anchors in sync (resolve=%s)',
    (enableResolve) => {
      const prompt = buildAddressCommentsPrompt({
        filePaths: ['/tmp/spec.md'],
        commentCounts: new Map([['/tmp/spec.md', 3]]),
        enableResolve,
      });

      expect(prompt).toContain('## Keeping anchors valid');
      expect(prompt).toContain('lookup key');
      expect(prompt).toContain('contextBefore');
      expect(prompt).toMatch(
        /Never leave an `anchor` pointing at text that is no longer in the file/,
      );
    },
  );

  it('covers resolved comments, not just the ones left open', () => {
    const prompt = buildAddressCommentsPrompt({
      filePaths: ['/tmp/spec.md'],
      commentCounts: new Map([['/tmp/spec.md', 1]]),
      enableResolve: true,
    });
    expect(prompt).toContain('comments you resolve as well as ones you leave open');
  });

  it('tells the agent to say so rather than re-point a deleted anchor', () => {
    const prompt = buildAddressCommentsPrompt({
      filePaths: ['/tmp/spec.md'],
      commentCounts: new Map([['/tmp/spec.md', 1]]),
      enableResolve: true,
    });
    expect(prompt).toContain('re-pointing the anchor at unrelated text');
  });
});

describe('buildAddressCommentsPrompt: the reader edited the text too', () => {
  const build = (editedFiles?: string[]) =>
    buildAddressCommentsPrompt({
      filePaths: ['/tmp/a.md', '/tmp/b.md'],
      commentCounts: new Map([
        ['/tmp/a.md', 1],
        ['/tmp/b.md', 2],
      ]),
      enableResolve: false,
      editedFiles,
    });

  it('names the edited file and asks for it to be read again, before the steps', () => {
    const prompt = build(['/tmp/b.md']);
    expect(prompt).toContain('## I also edited the text');
    expect(prompt).toContain('I changed the text of `/tmp/b.md` directly');
    expect(prompt).toContain('Read that file again before you change it, and keep my edits');
    expect(prompt.indexOf('## I also edited the text')).toBeLessThan(
      prompt.indexOf('## What to do'),
    );
  });

  it('names every edited file', () => {
    const prompt = build(['/tmp/a.md', '/tmp/b.md']);
    expect(prompt).toContain('I changed the text of `/tmp/a.md`, `/tmp/b.md` directly');
    expect(prompt).toContain('Read those files again before you change them');
  });

  it('says nothing of edits when there were none', () => {
    expect(build([])).not.toContain('I also edited');
    expect(build([])).toBe(build(undefined));
  });
});

describe('buildAddressCommentsPrompt: comments the reader changed after an answer', () => {
  const build = (revisitIds?: string[], enableResolve = false) =>
    buildAddressCommentsPrompt({
      filePaths: ['/tmp/a.md'],
      commentCounts: new Map([['/tmp/a.md', 3]]),
      enableResolve,
      commentIds: ['c1', 'c2', 'c3'],
      revisitIds,
    });

  it('names them as not settled, right after the rule that would skip them', () => {
    expect(build(['c1'])).toContain(
      'add a new reply. An answer of yours does not settle `c1`, though: I reworded, reopened or replied on it since you first got it. Unless its marker has `"status":"resolved"`, address it again as it reads now, and add a new reply.',
    );
    expect(build(['c1', 'c3'])).toContain(
      'An answer of yours does not settle `c1`, `c3`, though: I reworded, reopened or replied on them since you first got them. Unless its marker has `"status":"resolved"`, address each one again as it reads now',
    );
  });

  // Its resolve can land on words it never read (#525); the reader's own means done.
  it("tells an agent that may resolve to undo its own resolve, never the reader's", () => {
    expect(build(['c1'], true)).toContain(
      'A resolve of your own does not settle it either, if you set it before you had read what the comment says now, my latest reply included: set `"status":"open"` and `"resolved":false`, and address it too. Leave it alone if I resolved it.',
    );
    expect(build(['c1', 'c3'], true)).toContain(
      'A resolve of your own does not settle one of them either, if you set it before',
    );
    expect(build(['c1'])).not.toContain('A resolve of your own');
    expect(build([], true)).not.toContain('A resolve of your own');
  });

  it('says nothing of it when there are none', () => {
    expect(build([])).not.toContain('does not settle');
    expect(build([])).toBe(build(undefined));
  });
});

describe('buildEditedFilesPrompt', () => {
  it('asks for the file to be read again, and for nothing to be addressed', () => {
    const prompt = buildEditedFilesPrompt({ filePaths: ['/tmp/spec.md'] });
    expect(prompt).toContain('I edited the text of `/tmp/spec.md` directly');
    expect(prompt).toContain('Read the file again now, before you change or rely on it');
    expect(prompt).toContain('Keep my edits');
    expect(prompt).toContain('Leave every `<!-- @comment{...} -->` marker as it is');
    expect(prompt).not.toContain('address the feedback');
    expect(prompt).not.toContain('handed to you earlier');
  });

  it('names every file when several were edited', () => {
    const prompt = buildEditedFilesPrompt({ filePaths: ['/tmp/a.md', '/tmp/b.md'] });
    expect(prompt).toContain('I edited the text of `/tmp/a.md`, `/tmp/b.md` directly');
    expect(prompt).toContain('Read each file again now, before you change or rely on them');
  });

  it('mentions comments handed over earlier, in case they were never pasted', () => {
    const prompt = buildEditedFilesPrompt({ filePaths: ['/tmp/a.md'], commentsGiven: true });
    expect(prompt).toContain('My open review comments were handed to you earlier');
    expect(prompt).toContain('If you never got them, tell me');
  });
});

describe('buildAddressCommentsPrompt — comment scope', () => {
  it('treats an empty id list as unscoped rather than scoping to nothing', () => {
    const prompt = buildAddressCommentsPrompt({
      filePaths: ['/tmp/a.md'],
      commentCounts: new Map([['/tmp/a.md', 0]]),
      enableResolve: false,
      commentIds: [],
    });
    expect(prompt).not.toContain('Address ONLY');
    expect(prompt).toContain('find all `<!-- @comment{...} -->` markers');
  });
});

describe('buildAddressCommentsPrompt — mdr_ask hint', () => {
  it('mentions the mdr_ask tool and names the session when one is live', () => {
    const prompt = buildAddressCommentsPrompt({
      filePaths: ['/tmp/a.md'],
      commentCounts: new Map([['/tmp/a.md', 1]]),
      enableResolve: false,
      askSessionId: 'sess-123',
    });
    expect(prompt).toContain('mdr_ask');
    expect(prompt.toLowerCase()).toMatch(/anchored.*question/);
    expect(prompt).toContain('"sess-123"');
  });

  // A clipboard handoff has no session, and Send and end closes the one it
  // had, so an agent told to pass "the sessionId from this review" has
  // nothing it could pass.
  it('leaves mdr_ask out when there is no live session to ask in', () => {
    const prompt = buildAddressCommentsPrompt({
      filePaths: ['/tmp/a.md'],
      commentCounts: new Map([['/tmp/a.md', 1]]),
      enableResolve: false,
    });
    expect(prompt).not.toContain('mdr_ask');
    expect(prompt).not.toContain('sessionId');
    expect(prompt).toContain('leave the marker in place and ask me about it');
  });
});

describe('buildAddressCommentsPrompt - answering versus editing', () => {
  // A comment can ask for an edit or ask a question. Non-resolve mode used to
  // instruct removal of the marker for every comment addressed, and gave no
  // reply step at all, so a question had two possible outcomes: deleted with
  // no answer recorded, or left untouched with no answer recorded. Real
  // reviews lost their questions this way.
  it('gives non-resolve mode a reply step, not only resolve mode', () => {
    const prompt = buildAddressCommentsPrompt({
      filePaths: ['/tmp/spec.md'],
      commentCounts: new Map([['/tmp/spec.md', 1]]),
      enableResolve: false,
    });
    expect(prompt).toContain('add a reply to the `replies` array');
  });

  it('tells non-resolve mode to keep the marker when a comment only needed an answer', () => {
    const prompt = buildAddressCommentsPrompt({
      filePaths: ['/tmp/spec.md'],
      commentCounts: new Map([['/tmp/spec.md', 1]]),
      enableResolve: false,
    });
    expect(prompt).toContain('leave the marker in place so I can read that answer');
  });

  it('no longer tells non-resolve mode to remove the marker unconditionally', () => {
    const prompt = buildAddressCommentsPrompt({
      filePaths: ['/tmp/spec.md'],
      commentCounts: new Map([['/tmp/spec.md', 1]]),
      enableResolve: false,
    });
    // The old wording. Removal is now scoped to comments that required an edit.
    expect(prompt).not.toContain('After addressing a comment, remove the entire');
    expect(prompt).toContain('changed the document, remove the entire');
  });

  it.each([true, false])(
    'tells the agent to skip a comment it already answered (resolve=%s)',
    (enableResolve) => {
      // A question's marker now survives, and remove mode has no durable
      // "answered" state, so a later review session re-sends it: a new session
      // starts with an empty sentCommentIds and the marker is still in the
      // file. Without this the agent answers the same question twice and
      // stacks a duplicate reply.
      const prompt = buildAddressCommentsPrompt({
        filePaths: ['/tmp/spec.md'],
        commentCounts: new Map([['/tmp/spec.md', 1]]),
        enableResolve,
      });
      expect(prompt).toContain('already carried a reply from you');
      expect(prompt).toContain('without replying');
    },
  );

  it.each([true, false])(
    'judges what is settled from the file as first read (resolve=%s)',
    (enableResolve) => {
      // Step 3 replies to every addressed comment (and resolve mode resolves
      // it), so by step 4 a comment just handled looks settled by either rule
      // unless the rules are judged from the file as first read (#167).
      const prompt = buildAddressCommentsPrompt({
        filePaths: ['/tmp/spec.md'],
        commentCounts: new Map([['/tmp/spec.md', 1]]),
        enableResolve,
      });
      expect(prompt).toContain('as you first read it, before any of your edits');
      expect(prompt).not.toContain('already carries a reply authored by you');
    },
  );

  it.each([true, false])(
    'leaves resolved markers alone in both modes (resolve=%s)',
    (enableResolve) => {
      // Remove mode never mentioned status, and neither mode said a resolved
      // thread was finished, so agents replied to the reader's closing reply
      // (eval cases 22 and 23).
      const prompt = buildAddressCommentsPrompt({
        filePaths: ['/tmp/spec.md'],
        commentCounts: new Map([['/tmp/spec.md', 1]]),
        enableResolve,
      });
      expect(prompt).toContain('a comment whose marker has `"status":"resolved"` is finished');
      expect(prompt).toContain('even if my reply is the latest in its thread');
    },
  );

  it.each([true, false])(
    'scopes marker disposal to edit-type comments in both modes (resolve=%s)',
    (enableResolve) => {
      const prompt = buildAddressCommentsPrompt({
        filePaths: ['/tmp/spec.md'],
        commentCounts: new Map([['/tmp/spec.md', 1]]),
        enableResolve,
      });
      // Keyed on the document, never on whether a reply was written. Every
      // comment gets a reply now, so "only needed a reply" stopped
      // distinguishing anything and every marker was kept.
      expect(prompt).toContain('changed the document');
      expect(prompt).toContain('If the document did not change');
      expect(prompt).not.toContain('only needed a reply');
      expect(prompt).toContain('add a reply to the `replies` array');
    },
  );
});

describe('buildTriagePrompt', () => {
  it('names the file, the tool, every field, and the framing rules', () => {
    const p = buildTriagePrompt({ filePath: '/abs/prd.md' });
    expect(p).toContain('/abs/prd.md');
    expect(p).toContain('mdr_critique');
    for (const f of [
      'anchor',
      'question',
      'why',
      'stakes',
      'options',
      'suggested',
      'cites',
      'author',
    ])
      expect(p).toContain(`\`${f}\``);
    expect(p).toMatch(/one decision per card/i);
    expect(p).toMatch(/gaps, contradictions, unstated choices, scope calls/);
    expect(p).toMatch(/30 is the hard limit, not a target/);
    expect(p).toMatch(/already answers/);
    expect(p).toMatch(/If none qualify, tell me so and do not call the tool/);
    expect(p).not.toMatch(/—/);
  });
  it('sends an agent that is in a review of the file to that review (#503)', () => {
    const p = buildTriagePrompt({ filePath: '/abs/prd.md' });
    expect(p).toMatch(/already in an md-redline review with me .* pass its `sessionId` too/);
  });
  it('documents unless and the five-cite cap, and routes Discuss to mdr_ask', () => {
    const p = buildTriagePrompt({ filePath: '/abs/prd.md' });
    expect(p).toContain('`unless`');
    expect(p).toMatch(/at most 5/i);
    expect(p).toContain('mdr_ask');
    expect(p).toContain('commentId');
    expect(p).not.toContain('mdr_comment');
  });
});

describe('buildAddressCommentsPrompt - focus decks', () => {
  it.each([true, false])(
    'leaves decision markers alone, decided threads normal (resolve=%s)',
    (enableResolve) => {
      const p = buildAddressCommentsPrompt({
        filePaths: ['/tmp/spec.md'],
        commentCounts: new Map([['/tmp/spec.md', 1]]),
        enableResolve,
      });
      expect(p).toMatch(/`decision` object/);
      expect(p).toMatch(/pending or unsent/i);
      expect(p).toContain('`decided`');
      expect(p).toMatch(/like any (other )?comment thread/);
    },
  );
});

describe('buildAddressCommentsPrompt after the shared-section refactor', () => {
  const REWORDED = 'For this handoff, skip every marker that has a `decision` object, whether';
  const OLD = 'Leave every marker that has a `decision` object alone, whether';
  it('is unchanged apart from the decisionRule opening', () => {
    const single = buildAddressCommentsPrompt({
      filePaths: ['/a/spec.md'],
      commentCounts: new Map(),
      enableResolve: true,
      commentIds: ['c1', 'c2'],
    });
    const multi = buildAddressCommentsPrompt({
      filePaths: ['/a/x.md', '/a/y.md'],
      commentCounts: new Map([
        ['/a/x.md', 1],
        ['/a/y.md', 0],
      ]),
      enableResolve: false,
      askSessionId: 's1',
    });
    // The marker escape rule (#334) was added to the shared format section after.
    const withRule = (p: string) =>
      p.replace(OLD, REWORDED).replace(FORMAT_END, `${FORMAT_END}\n\n${ESCAPE_RULE}`);
    expect(single).toBe(withRule(before.single));
    expect(multi).toBe(withRule(before.multi));
  });
});

const FORMAT_END = 'used to disambiguate repeated text';
const ESCAPE_RULE =
  "Whenever you write or edit a marker's JSON, write `-->` as `--\\u003e`, `--!>` as `--!\\u003e` and every `|` as `\\u007c`. " +
  'A bare `-->` or `--!>` ends the marker early and a bare `|` splits a table row; JSON reads the escapes back unchanged.';

describe('the marker escape rule (#334, #346)', () => {
  const handoff = buildAddressCommentsPrompt({
    filePaths: ['/a/spec.md'],
    commentCounts: new Map(),
    enableResolve: true,
  });
  const resume = buildResumedDecisionsPrompt({ filePath: '/a/spec.md', decisions: [] });

  it.each([
    ['hand-off', handoff],
    ['resume', resume],
  ])('the %s prompt tells agents to escape --> and |', (_name, prompt) => {
    expect(prompt).toContain('write `-->` as `--\\u003e`');
    expect(prompt).toContain('`--!>` as `--!\\u003e`');
    expect(prompt).toContain('every `|` as `\\u007c`');
    expect(prompt).toContain(ESCAPE_RULE);
  });

  it('names escapes JSON.parse reads back as the characters they replace', () => {
    expect(JSON.parse('"--\\u003e"')).toBe('-->');
    expect(JSON.parse('"\\u007c"')).toBe('|');
  });
});

describe('buildResumedDecisionsPrompt', () => {
  const decision: DecisionSpec = {
    why: 'Two flows disagree about retries.',
    stakes: 'blocks',
    options: [
      { label: 'Retry twice', detail: 'matches the API doc' },
      { label: 'Never retry', detail: 'simplest' },
    ],
    suggested: 0,
    unless: 'the vendor charges per call',
    cites: [{ anchor: 'Retries are best effort', note: 'conflicts' }],
  };
  const mk = (id: string, text: string, reply: object) =>
    comment({
      id,
      text,
      anchor: `anchor-${id}`,
      agentInitiated: true,
      decision,
      replies: [{ id: `r-${id}`, author: 'Dennis', timestamp: 'x', agent: false, ...reply }],
    } as Partial<MdComment>) as MdComment & { decision: DecisionSpec };
  const decisions = [
    mk('d-opt', 'How many retries?', {
      text: 'go with it',
      verdict: { option: 0, label: 'Retry twice' },
    }),
    mk('d-own', 'Which timeout?', { text: 'use 30 seconds flat', verdict: { own: true } }),
    mk('d-disc', 'Is this safe?', { text: 'what about idempotency?', verdict: { discuss: true } }),
  ];
  const prompt = buildResumedDecisionsPrompt({ filePath: '/a/spec.md', decisions });

  it('lists the file, ids and every card field', () => {
    for (const s of [
      '/a/spec.md',
      'd-opt',
      'd-own',
      'd-disc',
      'How many retries?',
      'Which timeout?',
      'Is this safe?',
      'Two flows disagree about retries.',
      'Retry twice',
      'matches the API doc',
      'Never retry',
      'simplest',
      'the vendor charges per call',
      'Retries are best effort',
      'go with it',
      'use 30 seconds flat',
      'what about idempotency?',
    ]) {
      expect(prompt).toContain(s);
    }
    expect(prompt).toContain('- My note: go with it');
    expect(prompt).toContain('- My answer: use 30 seconds flat');
    expect(prompt).toContain('- My question: what about idempotency?');
  });

  it('carries the rules', () => {
    for (const s of [
      'act only on the listed decision IDs',
      '"status":"resolved"',
      'leave the marker open',
      'report',
      '## Keeping anchors valid',
      '## Identifying yourself',
      '## Important: edit the original files',
      '"id":',
      '"author":',
      '"text":',
      'Do NOT include a `timestamp`',
      'Do not set `"agent": false`',
    ]) {
      expect(prompt.toLowerCase()).toContain(s.toLowerCase());
    }
  });

  it('rechecks before writing and skips a Discuss another agent answered', () => {
    expect(prompt).toContain('immediately before you write each card');
    expect(prompt).toContain('already has a reply after my question');
    expect(prompt).toContain('a reply whose `agent` is not `false`');
  });

  it('names the picked and suggested option by label and 0-based index', () => {
    expect(prompt).toContain('picked "Retry twice" (index 0 in the marker)');
    expect(prompt).toContain('Suggested: "Retry twice" (index 0 in the marker)');
    expect(prompt).toContain('"Never retry" (index 1 in the marker)');
    expect(prompt).not.toContain('picked option 1');
  });

  it('has no live session', () => {
    expect(prompt).not.toContain('mdr_ask');
    expect(prompt.toLowerCase()).not.toContain('session');
  });

  it('has no em or en dashes', () => {
    expect(prompt).not.toMatch(/[\u2013\u2014]/);
  });
});
