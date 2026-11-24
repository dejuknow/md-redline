import { describe, expect, it } from 'vitest';
import {
  buildAddressCommentsPrompt,
  buildTriagePrompt,
  handoffComments,
  sendableComments,
} from './agent-prompts';
import type { MdComment } from '../types';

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
    replies: [{ id: 'r1', text: 'yes, rename it', author: 'Dennis', timestamp: 'x' }],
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

  // A clipboard handoff has no session, and Send & finish closes the one it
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
    expect(p).toContain('mdr_request_decisions');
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
    expect(p).toMatch(/at most 30/i);
    expect(p).not.toMatch(/—/);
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
