import { describe, it, expect, vi } from 'vitest';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import { renderMarkdown } from '../markdown/pipeline';
import remarkFrontmatter from 'remark-frontmatter';
import remarkGfm from 'remark-gfm';
import {
  parseComments,
  insertComment,
  removeComment,
  editComment,
  editReply,
  updateCommentAnchor,
  addReply,
  appendReply,
  removeReply,
  serializeComment,
  detectMissingAnchors,
  stripAnchorFormatting,
  decodeDiagramText,
  findRenderedAnchor,
  stripInlineFormatting,
  pickBestOccurrence,
  resolveComment,
  unresolveComment,
  removeAllComments,
  resolveAllComments,
  removeResolvedComments,
  backfillReplyTimestamps,
  findNewReplyIds,
  moveComment,
  orderCommentsByAnchor,
  transformCommentMarkers,
  extractMermaidText,
  resolveAnchorOffset,
  canPlaceAnchor,
  recoverAnchorAtOffset,
  setVerdict,
  clearVerdict,
} from './comment-parser';
import type { MdComment } from '../types';
import { decisionVerdict, getEffectiveStatus } from '../types';

// Helper to make a comment marker
function marker(overrides: Partial<MdComment> = {}): string {
  const comment: MdComment = {
    id: overrides.id ?? 'test-id',
    anchor: overrides.anchor ?? 'hello',
    text: overrides.text ?? 'my comment',
    author: overrides.author ?? 'User',
    timestamp: overrides.timestamp ?? '2024-01-01T00:00:00.000Z',
    replies: overrides.replies,
    ...overrides,
  };
  return serializeComment(comment);
}

describe('parseComments', () => {
  it('returns empty results for plain markdown', () => {
    const result = parseComments('# Hello\n\nSome text');
    expect(result.comments).toHaveLength(0);
    expect(result.cleanMarkdown).toBe('# Hello\n\nSome text');
  });

  it('extracts a single comment and strips its marker', () => {
    const raw = `Some ${marker({ anchor: 'text' })}text here`;
    const result = parseComments(raw);
    expect(result.comments).toHaveLength(1);
    expect(result.comments[0].id).toBe('test-id');
    expect(result.comments[0].anchor).toBe('text');
    expect(result.cleanMarkdown).toBe('Some text here');
  });

  it('extracts multiple comments', () => {
    const raw = `${marker({ id: 'a', anchor: 'Hello' })}Hello ${marker({ id: 'b', anchor: 'world' })}world`;
    const result = parseComments(raw);
    expect(result.comments).toHaveLength(2);
    expect(result.comments[0].id).toBe('a');
    expect(result.comments[1].id).toBe('b');
    expect(result.cleanMarkdown).toBe('Hello world');
  });

  it('computes correct cleanOffset for each comment', () => {
    const raw = `${marker({ id: 'a', anchor: 'Hello' })}Hello ${marker({ id: 'b', anchor: 'world' })}world`;
    const result = parseComments(raw);
    expect(result.comments[0].cleanOffset).toBe(0);
    expect(result.comments[1].cleanOffset).toBe(6); // "Hello " is 6 chars
  });

  it('skips malformed comment markers', () => {
    const raw = '<!-- @comment{invalid json} -->Some text';
    const result = parseComments(raw);
    expect(result.comments).toHaveLength(0);
    expect(result.cleanMarkdown).toBe('Some text');
  });

  it('drops replies missing the fields every render path assumes', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // A hand-edit or a confused agent can leave a reply with no author. It
    // used to reach usualAuthorColor, which hashes it, and take down the app.
    const raw =
      '<!-- @comment{"id":"c1","anchor":"hello","text":"why?","author":"Dennis","timestamp":"2024-01-01T00:00:00.000Z","replies":[{"id":"r1","text":"no author here"},{"id":"r2","text":"fine","author":"Claude","timestamp":"2024-01-01T00:00:00.000Z"}]} -->hello';
    const result = parseComments(raw);
    expect(result.comments).toHaveLength(1);
    expect(result.comments[0].replies?.map((r) => r.id)).toEqual(['r2']);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('keeps a comment whose replies are all well-formed untouched', () => {
    const replies = [
      { id: 'r1', text: 'a', author: 'Claude', timestamp: '2024-01-01T00:00:00.000Z' },
    ];
    const result = parseComments(`${marker({ id: 'c1', anchor: 'hello', replies })}hello`);
    expect(result.comments[0].replies).toEqual(replies);
  });

  it('ignores placeholder markers inside inline code spans', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const raw = 'Docs: `<!-- @comment{...} -->` explains the format.';
    const result = parseComments(raw);
    expect(result.comments).toHaveLength(0);
    expect(result.cleanMarkdown).toBe(raw);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('still parses real markers alongside inline-code placeholder markers', () => {
    const m = marker({ id: 'real', anchor: 'world' });
    const raw = `The format is \`<!-- @comment{...} -->\`. ${m}world`;
    const result = parseComments(raw);
    expect(result.comments).toHaveLength(1);
    expect(result.comments[0].id).toBe('real');
  });

  it('handles empty markdown', () => {
    const result = parseComments('');
    expect(result.comments).toHaveLength(0);
    expect(result.cleanMarkdown).toBe('');
  });

  it('cleanToRawOffset maps positions correctly', () => {
    const m = marker({ anchor: 'Hello' });
    const raw = `${m}Hello world`;
    const result = parseComments(raw);
    // Clean offset 0 should map to raw offset = marker length
    expect(result.cleanToRawOffset(0)).toBe(m.length);
    // Clean offset 5 ("Hello") should map to raw offset = marker length + 5
    expect(result.cleanToRawOffset(5)).toBe(m.length + 5);
  });

  it('handles comments with newlines in text (dotall regex)', () => {
    const comment: MdComment = {
      id: 'nl-test',
      anchor: 'hello',
      text: 'line one\nline two',
      author: 'User',
      timestamp: '2024-01-01T00:00:00.000Z',
    };
    const m = serializeComment(comment);
    const raw = `${m}hello world`;
    const result = parseComments(raw);
    expect(result.comments).toHaveLength(1);
    expect(result.comments[0].text).toBe('line one\nline two');
  });
});

describe('parseComments — agent-initiated fields', () => {
  it('round-trips agentInitiated and sessionId through parse', () => {
    const raw =
      'Some text <!-- @comment{"id":"abc","anchor":"Some text","text":"q?","author":"Claude","timestamp":"2026-04-26T00:00:00.000Z","agentInitiated":true,"sessionId":"rev_xyz"} -->Some text continues.';
    const { comments } = parseComments(raw);
    expect(comments).toHaveLength(1);
    expect(comments[0].agentInitiated).toBe(true);
    expect(comments[0].sessionId).toBe('rev_xyz');
  });

  it('treats markers without the new fields as non-agent (backwards compat)', () => {
    const raw =
      'Some text <!-- @comment{"id":"abc","anchor":"Some text","text":"hi","author":"User","timestamp":"2026-04-26T00:00:00.000Z"} -->Some text continues.';
    const { comments } = parseComments(raw);
    expect(comments[0].agentInitiated).toBeUndefined();
    expect(comments[0].sessionId).toBeUndefined();
    expect(comments[0].expectsReply).toBeUndefined();
  });

  it('round-trips expectsReply through parse (mdr_ask question)', () => {
    const raw =
      'Some text <!-- @comment{"id":"abc","anchor":"Some text","text":"q?","author":"Claude","timestamp":"2026-04-26T00:00:00.000Z","agentInitiated":true,"expectsReply":true,"sessionId":"rev_xyz"} -->Some text continues.';
    const { comments } = parseComments(raw);
    expect(comments).toHaveLength(1);
    expect(comments[0].agentInitiated).toBe(true);
    expect(comments[0].expectsReply).toBe(true);
    expect(comments[0].sessionId).toBe('rev_xyz');
  });

  it('agentInitiated without expectsReply (fire-and-forget mdr_comment) parses correctly', () => {
    const raw =
      'Some text <!-- @comment{"id":"abc","anchor":"Some text","text":"fyi","author":"Claude","timestamp":"2026-04-26T00:00:00.000Z","agentInitiated":true,"sessionId":"rev_xyz"} -->Some text continues.';
    const { comments } = parseComments(raw);
    expect(comments[0].agentInitiated).toBe(true);
    expect(comments[0].expectsReply).toBeUndefined();
  });
});

describe('insertComment', () => {
  it('inserts a comment marker before the anchor text', () => {
    const raw = 'Hello world';
    const result = insertComment(raw, 'world', 'fix this');
    expect(result).toContain('<!-- @comment');
    expect(result).toContain('"anchor":"world"');
    expect(result).toContain('"text":"fix this"');
    // The marker should appear before "world"
    const markerIdx = result.indexOf('<!-- @comment');
    const worldIdx = result.indexOf('world', markerIdx);
    expect(markerIdx).toBeLessThan(worldIdx);
  });

  it('returns raw markdown unchanged when anchor not found', () => {
    const raw = 'Hello world';
    const result = insertComment(raw, 'nonexistent', 'comment');
    expect(result).toBe(raw);
  });

  it('works with anchor text containing markdown formatting', () => {
    const raw = '# Heading\n\nSome **bold** text';
    const result = insertComment(raw, 'bold', 'needs italic');
    expect(result).toContain('"anchor":"bold"');
  });

  it('does not break existing comments', () => {
    const raw = `${marker({ id: 'existing' })}hello world`;
    const result = insertComment(raw, 'world', 'new comment');
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(2);
    expect(parsed.comments.find((c) => c.id === 'existing')).toBeTruthy();
  });

  it('handles duplicate anchor text (first match)', () => {
    const raw = 'hello hello hello';
    const result = insertComment(raw, 'hello', 'which one?');
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
    expect(parsed.cleanMarkdown).toBe('hello hello hello');
  });

  it('uses hintOffset to disambiguate duplicate anchor text', () => {
    const raw = 'foo bar foo bar foo';
    // "foo" appears at clean offsets 0, 8, 16; hintOffset=15 is closest to 16
    const result = insertComment(raw, 'foo', 'third one', 'User', undefined, undefined, 15);
    // The marker should be inserted before the third "foo", not the first
    const markerIdx = result.indexOf('<!-- @comment');
    const textBefore = result.slice(0, markerIdx);
    expect(textBefore).toBe('foo bar foo bar ');
  });

  it('uses hintOffset to select second occurrence of duplicate text', () => {
    const raw = 'The cat sat. The cat played.';
    // "The cat" appears at offsets 0 and 13; hintOffset=13 should pick the second
    const result = insertComment(raw, 'The cat', 'second one', 'User', undefined, undefined, 13);
    const markerIdx = result.indexOf('<!-- @comment');
    const textBefore = result.slice(0, markerIdx);
    expect(textBefore).toBe('The cat sat. ');
  });

  it('uses hintOffset to disambiguate duplicate cross-element selections', () => {
    // Anchor spans a newline, which triggers the segment-based fallback.
    // The same two-line pattern repeats, so hintOffset must disambiguate.
    const raw = 'hello\nworld\n\nhello\nworld';
    // Segments: ["hello", "world"]. Appear at clean offsets 0 and 13.
    // In plain text (same as clean here, no formatting), also at 0 and 13.
    // hintOffset=13 should pick the second occurrence.
    const result = insertComment(raw, 'hello\nworld', 'second', 'User', undefined, undefined, 13);
    const markerIdx = result.indexOf('<!-- @comment');
    const textBefore = result.slice(0, markerIdx);
    expect(textBefore).toBe('hello\nworld\n\n');
  });

  it('uses hintOffset when one occurrence is formatted and the other is not', () => {
    // **foo**\nbar\n\nfoo\nbar — only "foo\nbar" at position 13 is an exact match
    // in clean markdown; the first occurrence is inside **foo** so indexOf misses it.
    // hintOffset=0 (plain text position of first "foo") should pick the formatted one.
    const raw = '**foo**\nbar\n\nfoo\nbar';
    const result = insertComment(raw, 'foo', 'first one', 'User', undefined, undefined, 0);
    const markerIdx = result.indexOf('<!-- @comment');
    const textBefore = result.slice(0, markerIdx);
    // Marker should be before "foo" inside **foo** (after the ** formatting prefix)
    expect(textBefore).toBe('**');
  });

  it('uses hintOffset in plain-text space to handle formatted duplicates', () => {
    // **foo** x foo — clean markdown has "foo" at offsets 2 and 10,
    // but rendered/plain text has "foo" at offsets 0 and 6.
    // Selecting second "foo" gives hintOffset=6 (plain-text space).
    const raw = '**foo** x foo';
    const result = insertComment(raw, 'foo', 'second one', 'User', undefined, undefined, 6);
    const markerIdx = result.indexOf('<!-- @comment');
    const textBefore = result.slice(0, markerIdx);
    // Marker should be before the second "foo" (after "**foo** x ")
    expect(textBefore).toBe('**foo** x ');
  });
});

describe('removeComment', () => {
  it('removes a comment by id', () => {
    const raw = `${marker({ id: 'del-me' })}hello world`;
    const result = removeComment(raw, 'del-me');
    expect(result).toBe('hello world');
  });

  it('leaves other comments intact', () => {
    const raw = `${marker({ id: 'a' })}hello ${marker({ id: 'b' })}world`;
    const result = removeComment(raw, 'a');
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
    expect(parsed.comments[0].id).toBe('b');
  });

  it('does nothing when id not found', () => {
    const raw = `${marker({ id: 'a' })}hello`;
    const result = removeComment(raw, 'nonexistent');
    expect(result).toBe(raw);
  });

  it('preserves fenced code blocks when removing a standalone marker before them', () => {
    const original = '```mermaid\nflowchart LR\nA-->B\n```';
    const raw = `${marker({ id: 'code-1', anchor: 'A-->B' })}\n${original}`;
    expect(removeComment(raw, 'code-1')).toBe(original);
  });
});

describe('editComment', () => {
  it('updates the comment text', () => {
    const raw = `${marker({ id: 'e1', text: 'old text' })}hello`;
    const result = editComment(raw, 'e1', 'new text');
    const parsed = parseComments(result);
    expect(parsed.comments[0].text).toBe('new text');
  });

  it('does not change other fields', () => {
    const raw = `${marker({ id: 'e1', text: 'old', author: 'Alice' })}hello`;
    const result = editComment(raw, 'e1', 'new');
    const parsed = parseComments(result);
    expect(parsed.comments[0].author).toBe('Alice');
    expect(parsed.comments[0].id).toBe('e1');
  });
});

describe('updateCommentAnchor', () => {
  it('updates the anchor text', () => {
    const raw = `${marker({ id: 'a1', anchor: 'old anchor' })}old anchor text`;
    const result = updateCommentAnchor(raw, 'a1', 'new anchor');
    const parsed = parseComments(result);
    expect(parsed.comments[0].anchor).toBe('new anchor');
  });
});

describe('addReply', () => {
  it('adds a reply to an existing comment', () => {
    const raw = `${marker({ id: 'rp1' })}hello`;
    const result = addReply(raw, 'rp1', 'reply text', 'Bob');
    const parsed = parseComments(result);
    expect(parsed.comments[0].replies).toHaveLength(1);
    expect(parsed.comments[0].replies![0].text).toBe('reply text');
    expect(parsed.comments[0].replies![0].author).toBe('Bob');
  });

  it('appends to existing replies', () => {
    const raw = `${marker({ id: 'rp1', replies: [{ id: 'r1', text: 'first', author: 'A', timestamp: '2024-01-01T00:00:00.000Z' }] })}hello`;
    const result = addReply(raw, 'rp1', 'second', 'B');
    const parsed = parseComments(result);
    expect(parsed.comments[0].replies).toHaveLength(2);
    expect(parsed.comments[0].replies![1].text).toBe('second');
  });

  it('returns unchanged text when comment ID does not exist', () => {
    const raw = `${marker({ id: 'rp1' })}hello`;
    const result = addReply(raw, 'nonexistent', 'reply text', 'Bob');
    expect(result).toBe(raw);
  });
});

describe('appendReply', () => {
  it('appends a reply to an existing comment with no existing replies', () => {
    const raw = `${marker({ id: 'c1', anchor: 'hello', text: 'top comment' })}hello world`;
    const reply = {
      id: 'r1',
      text: 'a reply',
      author: 'Agent',
      timestamp: '2026-01-01T00:00:00.000Z',
    };
    const result = appendReply(raw, 'c1', reply);
    const parsed = parseComments(result);
    expect(parsed.comments[0].replies).toHaveLength(1);
    expect(parsed.comments[0].replies![0].text).toBe('a reply');
    expect(parsed.comments[0].replies![0].author).toBe('Agent');
    expect(parsed.comments[0].replies![0].id).toBe('r1');
    // Other fields must be preserved
    expect(parsed.comments[0].text).toBe('top comment');
    expect(parsed.comments[0].anchor).toBe('hello');
  });

  it('appends to an existing reply array', () => {
    const raw = `${marker({ id: 'c1', replies: [{ id: 'r0', text: 'first', author: 'User', timestamp: '2026-01-01T00:00:00.000Z' }] })}hello`;
    const reply = {
      id: 'r1',
      text: 'second',
      author: 'Agent',
      timestamp: '2026-01-02T00:00:00.000Z',
    };
    const result = appendReply(raw, 'c1', reply);
    const parsed = parseComments(result);
    expect(parsed.comments[0].replies).toHaveLength(2);
    expect(parsed.comments[0].replies![0].text).toBe('first');
    expect(parsed.comments[0].replies![1].text).toBe('second');
  });

  it('returns unchanged content when commentId is not found', () => {
    const raw = `${marker({ id: 'c1' })}hello`;
    const reply = {
      id: 'r1',
      text: 'orphan',
      author: 'Agent',
      timestamp: '2026-01-01T00:00:00.000Z',
    };
    const result = appendReply(raw, 'c_does_not_exist', reply);
    expect(result).toBe(raw);
  });

  it('preserves contextBefore, contextAfter, and other fields', () => {
    const raw = `${marker({ id: 'c1', anchor: 'foo', contextBefore: 'pre', contextAfter: 'post' })}foo`;
    const reply = {
      id: 'r1',
      text: 'reply',
      author: 'Agent',
      timestamp: '2026-01-01T00:00:00.000Z',
    };
    const result = appendReply(raw, 'c1', reply);
    const parsed = parseComments(result);
    expect(parsed.comments[0].contextBefore).toBe('pre');
    expect(parsed.comments[0].contextAfter).toBe('post');
    expect(parsed.comments[0].replies).toHaveLength(1);
  });

  it('preserves agentInitiated + sessionId but CLEARS expectsReply across appendReply', () => {
    // The agent-question marker must survive a reply so the UI keeps the
    // sidebar styling and the session linkage. But expectsReply is the
    // "still pending" flag — once any reply lands, the question is no
    // longer pending and the flag is cleared. selectAgentAsks also filters
    // by replies.length, but persisting a stale flag is misleading.
    const raw = `${marker({
      id: 'c1',
      anchor: 'foo',
      agentInitiated: true,
      expectsReply: true,
      sessionId: 'rev_xyz',
    })}foo`;
    const reply = {
      id: 'r1',
      text: 'my answer',
      author: 'User',
      timestamp: '2026-01-01T00:00:00.000Z',
    };
    const result = appendReply(raw, 'c1', reply);
    const parsed = parseComments(result);
    expect(parsed.comments[0].agentInitiated).toBe(true);
    expect(parsed.comments[0].expectsReply).toBeUndefined();
    expect(parsed.comments[0].sessionId).toBe('rev_xyz');
    expect(parsed.comments[0].replies).toHaveLength(1);
  });
});

describe('editReply', () => {
  it('updates an existing reply', () => {
    const raw = `${marker({
      id: 'rp1',
      replies: [
        { id: 'r1', text: 'old reply', author: 'A', timestamp: '2024-01-01T00:00:00.000Z' },
      ],
    })}hello`;
    const result = editReply(raw, 'rp1', 'r1', 'new reply');
    const parsed = parseComments(result);
    expect(parsed.comments[0].replies).toHaveLength(1);
    expect(parsed.comments[0].replies![0].text).toBe('new reply');
    expect(parsed.comments[0].replies![0].author).toBe('A');
  });

  it('returns unchanged text when reply ID does not exist', () => {
    const raw = `${marker({
      id: 'rp1',
      replies: [
        { id: 'r1', text: 'old reply', author: 'A', timestamp: '2024-01-01T00:00:00.000Z' },
      ],
    })}hello`;
    const result = editReply(raw, 'rp1', 'missing', 'new reply');
    expect(result).toBe(raw);
  });
});

describe('removeReply', () => {
  it('removes a reply from an existing comment', () => {
    const raw = `${marker({
      id: 'rp1',
      replies: [
        { id: 'r1', text: 'first', author: 'A', timestamp: '2024-01-01T00:00:00.000Z' },
        { id: 'r2', text: 'second', author: 'B', timestamp: '2024-01-02T00:00:00.000Z' },
      ],
    })}hello`;
    const result = removeReply(raw, 'rp1', 'r1');
    const parsed = parseComments(result);
    expect(parsed.comments[0].replies).toHaveLength(1);
    expect(parsed.comments[0].replies![0].id).toBe('r2');
  });

  it('removes the replies field when deleting the last reply', () => {
    const raw = `${marker({
      id: 'rp1',
      replies: [
        { id: 'r1', text: 'only reply', author: 'A', timestamp: '2024-01-01T00:00:00.000Z' },
      ],
    })}hello`;
    const result = removeReply(raw, 'rp1', 'r1');
    const parsed = parseComments(result);
    expect(parsed.comments[0].replies).toBeUndefined();
  });
});

describe('findNewReplyIds', () => {
  function makeComment(id: string, replies: { id: string; text: string }[] = []): MdComment {
    return {
      id,
      anchor: 'a',
      text: 't',
      author: 'User',
      timestamp: '2024-01-01T00:00:00.000Z',
      replies: replies.map((r) => ({
        id: r.id,
        text: r.text,
        author: 'A',
        timestamp: '2024-01-01T00:00:00.000Z',
      })),
    };
  }

  it('returns empty when nothing changed', () => {
    const old = [makeComment('c1', [{ id: 'r1', text: 'first' }])];
    const next = [makeComment('c1', [{ id: 'r1', text: 'first' }])];
    expect(findNewReplyIds(old, next).size).toBe(0);
  });

  it('finds replies added to an existing comment', () => {
    const old = [makeComment('c1', [{ id: 'r1', text: 'first' }])];
    const next = [
      makeComment('c1', [
        { id: 'r1', text: 'first' },
        { id: 'r2', text: 'second' },
      ]),
    ];
    const ids = findNewReplyIds(old, next);
    expect(ids.size).toBe(1);
    expect(ids.has('r2')).toBe(true);
  });

  it('finds replies on brand-new comments', () => {
    const old = [makeComment('c1', [{ id: 'r1', text: 'first' }])];
    const next = [
      makeComment('c1', [{ id: 'r1', text: 'first' }]),
      makeComment('c2', [{ id: 'r2', text: 'fresh' }]),
    ];
    const ids = findNewReplyIds(old, next);
    expect(ids.size).toBe(1);
    expect(ids.has('r2')).toBe(true);
  });

  it('counts replies added in the same edit that removed others', () => {
    // Agent removes r1 and adds r2 + r3 in the same edit. The naive
    // length-diff approach would say "1 new reply"; ID-based correctly
    // identifies 2 truly new replies.
    const old = [makeComment('c1', [{ id: 'r1', text: 'old' }])];
    const next = [
      makeComment('c1', [
        { id: 'r2', text: 'new1' },
        { id: 'r3', text: 'new2' },
      ]),
    ];
    const ids = findNewReplyIds(old, next);
    expect(ids.size).toBe(2);
    expect(ids.has('r2')).toBe(true);
    expect(ids.has('r3')).toBe(true);
  });

  it('ignores replies that were removed', () => {
    const old = [
      makeComment('c1', [
        { id: 'r1', text: 'one' },
        { id: 'r2', text: 'two' },
      ]),
    ];
    const next = [makeComment('c1', [{ id: 'r1', text: 'one' }])];
    expect(findNewReplyIds(old, next).size).toBe(0);
  });
});

describe('backfillReplyTimestamps', () => {
  const FALLBACK = '2026-04-06T23:00:00.000Z';

  it('overrides the timestamp on a reply whose ID is in forceIds', () => {
    const raw = `${marker({
      id: 'c1',
      replies: [
        { id: 'r1', text: 'reply', author: 'Gemini CLI', timestamp: '2026-04-06T12:07:00.000Z' },
      ],
    })}hello`;
    const result = backfillReplyTimestamps(raw, new Set(['r1']), FALLBACK);
    const parsed = parseComments(result);
    expect(parsed.comments[0].replies![0].timestamp).toBe(FALLBACK);
    // Other reply fields preserved.
    expect(parsed.comments[0].replies![0].text).toBe('reply');
    expect(parsed.comments[0].replies![0].author).toBe('Gemini CLI');
  });

  it('leaves replies whose ID is not in forceIds untouched', () => {
    const raw = `${marker({
      id: 'c1',
      replies: [
        { id: 'r1', text: 'old', author: 'A', timestamp: '2024-01-01T00:00:00.000Z' },
        { id: 'r2', text: 'new', author: 'B', timestamp: '2026-04-06T12:07:00.000Z' },
      ],
    })}hello`;
    const result = backfillReplyTimestamps(raw, new Set(['r2']), FALLBACK);
    const parsed = parseComments(result);
    expect(parsed.comments[0].replies![0].timestamp).toBe('2024-01-01T00:00:00.000Z');
    expect(parsed.comments[0].replies![1].timestamp).toBe(FALLBACK);
  });

  it('returns the original string when forceIds is empty', () => {
    const raw = `${marker({
      id: 'c1',
      replies: [{ id: 'r1', text: 'reply', author: 'A', timestamp: '2024-01-01T00:00:00.000Z' }],
    })}hello`;
    const result = backfillReplyTimestamps(raw, new Set(), FALLBACK);
    expect(result).toBe(raw);
  });

  it('returns the original string when no matching reply is found', () => {
    const raw = `${marker({
      id: 'c1',
      replies: [{ id: 'r1', text: 'reply', author: 'A', timestamp: '2024-01-01T00:00:00.000Z' }],
    })}hello`;
    const result = backfillReplyTimestamps(raw, new Set(['nonexistent']), FALLBACK);
    expect(result).toBe(raw);
  });

  it('fills in a missing timestamp when the ID is in forceIds', () => {
    // Build a raw marker by hand so the reply genuinely has no timestamp field.
    const json = JSON.stringify({
      id: 'c1',
      anchor: 'hello',
      text: 'comment',
      author: 'User',
      timestamp: '2024-01-01T00:00:00.000Z',
      replies: [{ id: 'r1', text: 'reply', author: 'Gemini CLI' }],
    });
    const raw = `<!-- @comment${json} -->hello`;
    const result = backfillReplyTimestamps(raw, new Set(['r1']), FALLBACK);
    const parsed = parseComments(result);
    expect(parsed.comments[0].replies![0].timestamp).toBe(FALLBACK);
  });

  it('preserves comment fields and other replies when patching one reply', () => {
    const raw = `${marker({
      id: 'c1',
      anchor: 'hello',
      text: 'a comment',
      author: 'User',
      replies: [
        { id: 'r1', text: 'first', author: 'A', timestamp: '2024-01-01T00:00:00.000Z' },
        { id: 'r2', text: 'second', author: 'Gemini CLI', timestamp: '2026-04-06T12:07:00.000Z' },
      ],
    })}hello`;
    const result = backfillReplyTimestamps(raw, new Set(['r2']), FALLBACK);
    const parsed = parseComments(result);
    expect(parsed.comments[0].id).toBe('c1');
    expect(parsed.comments[0].text).toBe('a comment');
    expect(parsed.comments[0].replies).toHaveLength(2);
    expect(parsed.comments[0].replies![0].timestamp).toBe('2024-01-01T00:00:00.000Z');
    expect(parsed.comments[0].replies![1].timestamp).toBe(FALLBACK);
  });
});

describe('serializeComment', () => {
  it('produces a valid comment marker', () => {
    const comment: MdComment = {
      id: 'ser-1',
      anchor: 'test',
      text: 'a comment',
      author: 'User',
      timestamp: '2024-01-01T00:00:00.000Z',
    };
    const result = serializeComment(comment);
    expect(result).toMatch(/^<!-- @comment\{.*\} -->$/);
    const parsed = parseComments(result + 'test');
    expect(parsed.comments[0].id).toBe('ser-1');
  });

  it('strips cleanOffset from serialization', () => {
    const comment: MdComment = {
      id: 'ser-2',
      anchor: 'test',
      text: 'comment',
      author: 'User',
      timestamp: '2024-01-01T00:00:00.000Z',
      cleanOffset: 42,
    };
    const result = serializeComment(comment);
    expect(result).not.toContain('cleanOffset');
  });

  it('escapes every pipe, and the parser reads the text back unchanged', () => {
    const comment: MdComment = {
      id: 'ser-pipe',
      anchor: 'b',
      text: 'use a | b, or `a || b`',
      author: 'User',
      timestamp: '2024-01-01T00:00:00.000Z',
      contextBefore: '| a | ',
      replies: [{ id: 'r1', text: 'or \\| escaped', author: 'Agent', timestamp: 'x' }],
    };
    const result = serializeComment(comment);
    expect(result).not.toContain('|');
    expect(result).toContain('\\u007c');
    const parsed = parseComments(result + 'b').comments[0];
    expect(parsed.text).toBe('use a | b, or `a || b`');
    expect(parsed.contextBefore).toBe('| a | ');
    expect(parsed.replies![0].text).toBe('or \\| escaped');
  });

  it('escapes --> and --!> so the marker cannot close early', () => {
    const comment: MdComment = {
      id: 'ser-close',
      anchor: 'test',
      text: 'quote } --> and --!> here',
      author: 'User',
      timestamp: '2024-01-01T00:00:00.000Z',
    };
    const result = serializeComment(comment);
    expect(result.indexOf('-->')).toBe(result.length - 3);
    expect(result).not.toContain('--!>');
    expect(parseComments(result + 'test').comments[0].text).toBe('quote } --> and --!> here');
  });
});

describe('a marker in a table row (#346)', () => {
  const gfm = unified().use(remarkParse).use(remarkGfm);
  /** Cells per row as a GFM renderer like GitHub's sees them. */
  function cellCounts(markdown: string): number[] {
    const tree = gfm.parse(markdown) as {
      children: { type: string; children: { children: unknown[] }[] }[];
    };
    const table = tree.children.find((n) => n.type === 'table');
    if (!table) throw new Error('not a table');
    return table.children.map((row) => row.children.length);
  }

  const doc = '| a | b |\n| --- | --- |\n| c | delta |\n';

  it('leaves the row cell count unchanged when the comment holds a pipe', () => {
    let raw = insertComment(doc, 'delta', 'use a | b here', 'User', '| c | ', ' |');
    const id = parseComments(raw).comments[0].id;
    raw = addReply(raw, id, 'or `x || y`', 'Agent');
    expect(raw).toContain('<!-- @comment');
    expect(cellCounts(raw)).toEqual(cellCounts(doc));
    const parsed = parseComments(raw);
    expect(parsed.cleanMarkdown).toBe(doc);
    expect(parsed.comments[0].text).toBe('use a | b here');
    expect(parsed.comments[0].replies![0].text).toBe('or `x || y`');
  });

  it('still parses an existing marker that holds a bare pipe', () => {
    const marker =
      '<!-- @comment{"id":"old","anchor":"delta","text":"use a | b","author":"User","timestamp":"2024-01-01T00:00:00.000Z"} -->';
    const raw = `| a | b |\n| --- | --- |\n| c | ${marker}delta |\n`;
    // The bare pipe is what splits the row outside md-redline.
    expect(cellCounts(raw)).not.toEqual(cellCounts(doc));
    const parsed = parseComments(raw);
    expect(parsed.comments).toHaveLength(1);
    expect(parsed.comments[0].text).toBe('use a | b');
    expect(parsed.cleanMarkdown).toBe(doc);
  });

  it('writes the bare-pipe marker back escaped on the next change', () => {
    const marker =
      '<!-- @comment{"id":"old","anchor":"delta","text":"use a | b","author":"User","timestamp":"2024-01-01T00:00:00.000Z"} -->';
    const raw = `| a | b |\n| --- | --- |\n| c | ${marker}delta |\n`;
    const next = resolveComment(raw, 'old');
    expect(cellCounts(next)).toEqual(cellCounts(doc));
    expect(parseComments(next).comments[0].text).toBe('use a | b');
  });
});

describe('edge cases', () => {
  it('handles special characters in comment text', () => {
    const raw = insertComment('Hello world', 'world', 'has "quotes" and <angle> brackets');
    const parsed = parseComments(raw);
    expect(parsed.comments[0].text).toBe('has "quotes" and <angle> brackets');
  });

  it('handles overlapping anchors (multiple comments on same text)', () => {
    let raw = 'Hello world';
    raw = insertComment(raw, 'Hello', 'comment 1');
    raw = insertComment(raw, 'Hello', 'comment 2');
    const parsed = parseComments(raw);
    expect(parsed.comments).toHaveLength(2);
    expect(parsed.cleanMarkdown).toBe('Hello world');
  });

  it('uses a provided comment ID when inserting a comment', () => {
    const result = insertComment(
      'Hello world',
      'world',
      'track me',
      'User',
      undefined,
      undefined,
      undefined,
      'comment-123',
    );
    const parsed = parseComments(result);

    expect(parsed.comments[0]?.id).toBe('comment-123');
  });

  it('handles very long anchor text', () => {
    const longText = 'a'.repeat(10000);
    const raw = `Start ${longText} end`;
    const result = insertComment(raw, longText, 'comment on long text');
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
    expect(parsed.cleanMarkdown).toBe(`Start ${longText} end`);
  });

  it('uses hintOffset to place repeated punctuation-heavy anchors in a large document', () => {
    const anchor = 'GET /api/files?dir=~/docs&mode=full';
    const raw = Array.from(
      { length: 220 },
      (_, index) =>
        `Section ${index + 1}\nRequest: ${anchor}\nNotes: keep section ${index + 1} in sync.\n`,
    ).join('\n');
    const occurrences: number[] = [];
    let searchFrom = 0;
    while (true) {
      const idx = raw.indexOf(anchor, searchFrom);
      if (idx === -1) break;
      occurrences.push(idx);
      searchFrom = idx + 1;
    }

    const targetOccurrence = 173;
    const result = insertComment(
      raw,
      anchor,
      'late duplicate anchor',
      'User',
      undefined,
      undefined,
      occurrences[targetOccurrence - 1],
    );
    const parsed = parseComments(result);

    expect(result.indexOf('<!-- @comment')).toBe(occurrences[targetOccurrence - 1]);
    expect(parsed.comments).toHaveLength(1);
    expect(parsed.comments[0].cleanOffset).toBe(occurrences[targetOccurrence - 1]);
  });

  it('round-trips: parse then re-serialize preserves comments', () => {
    const raw = `${marker({ id: 'rt1', text: 'hello' })}some text ${marker({ id: 'rt2', text: 'world' })}more text`;
    const { comments, cleanMarkdown } = parseComments(raw);
    // Re-insert comments back
    let rebuilt = cleanMarkdown;
    for (const c of comments.reverse()) {
      const m = serializeComment(c);
      const offset = c.cleanOffset ?? 0;
      rebuilt = rebuilt.slice(0, offset) + m + rebuilt.slice(offset);
    }
    const reparsed = parseComments(rebuilt);
    expect(reparsed.comments).toHaveLength(2);
    expect(reparsed.cleanMarkdown).toBe(cleanMarkdown);
  });
});

describe('orderCommentsByAnchor', () => {
  it('visits two frontmatter comments top-down even when written bottom-up', () => {
    const doc = '---\ntitle: Login flow\ndescription: A spec\n---\n\n# Body\n\nText.\n';
    let raw = insertComment(doc, 'A spec', 'lower field', 'User', 'description: ', '\n---');
    raw = insertComment(raw, 'Login flow', 'upper field', 'User', 'title: ', '\ndescription');
    const { comments, cleanMarkdown } = parseComments(raw);
    // Both markers park on the same offset, so array order is insertion order.
    expect(comments[0].cleanOffset).toBe(comments[1].cleanOffset);
    expect(comments.map((c) => c.text)).toEqual(['lower field', 'upper field']);
    expect(orderCommentsByAnchor(cleanMarkdown, comments).map((c) => c.text)).toEqual([
      'upper field',
      'lower field',
    ]);
  });

  it('leaves ordinary comments in document order untouched', () => {
    const doc = '# T\n\nAlpha here.\n\nBeta there.\n\nGamma too.\n';
    let raw = insertComment(doc, 'Gamma', 'third', 'User');
    raw = insertComment(raw, 'Alpha', 'first', 'User');
    raw = insertComment(raw, 'Beta', 'second', 'User');
    const { comments, cleanMarkdown } = parseComments(raw);
    expect(orderCommentsByAnchor(cleanMarkdown, comments).map((c) => c.text)).toEqual([
      'first',
      'second',
      'third',
    ]);
  });
  it('goes by the words of a comment that moved without its marker', () => {
    const at = 'Default timeout for interactive sessions is 15 minutes in production and staging.';
    let raw = insertComment(
      `${at}\n\nThe middle one.\n`,
      '15 minutes',
      'moved',
      'User',
      'interactive sessions is ',
      ' in production',
    );
    raw = insertComment(raw, 'middle', 'stayed', 'User');
    const marker = /<!-- @comment.*?-->/.exec(raw)![0];
    const moved = `${marker}See the handbook.\n\n${raw.split('\n\n')[1]}\n${at}\n`;
    const { comments, cleanMarkdown } = parseComments(moved);
    expect(comments.map((c) => c.text)).toEqual(['moved', 'stayed']);
    expect(orderCommentsByAnchor(cleanMarkdown, comments).map((c) => c.text)).toEqual([
      'stayed',
      'moved',
    ]);
  });
});

describe('a comment whose words are gone stays with its marker (#350)', () => {
  /**
   * The comment on copy `nth` of `anchor` in `before`, read back from `after`,
   * where `@@` is what became of its marker: what it is on (null for nothing),
   * and whether it is flagged as missing. An agent seldom says what is around
   * the words it comments on.
   */
  const read = (
    before: string,
    [anchor, nth]: [string, number],
    after: string,
    by: 'reader' | 'agent' = 'reader',
  ) => {
    const { plain } = stripInlineFormatting(before);
    let at = -1;
    for (let i = 0; i <= nth; i++) at = plain.indexOf(anchor, at + 1);
    expect(at).toBeGreaterThan(-1);
    const around =
      by === 'reader'
        ? {
            contextBefore: plain.slice(Math.max(0, at - 40), at),
            contextAfter: plain.slice(at + anchor.length).slice(0, 40),
          }
        : {};
    const raw = after.replace('@@', () => marker({ anchor, ...around }));
    const { comments, cleanMarkdown } = parseComments(raw);
    expect(cleanMarkdown).toBe(after.replace(/@@\n(?<=(?:^|\n)@@\n)|@@/, ''));
    const [c] = comments;
    const on = c.recoveredAnchor ?? (c.anchorStale ? null : c.anchor);
    expect(detectMissingAnchors(cleanMarkdown, comments).size).toBe(on === null ? 1 : 0);
    expect(serializeComment(c)).not.toContain('anchorElsewhere');
    return on;
  };
  const both = ['reader', 'agent'] as const;
  const twice = 'The token expires after 15 minutes.\n\nSessions last 15 minutes.\n';

  it.each(both)('on what replaced them, from a %s', (by) => {
    const start = 'The token expires after 15 minutes.\n\n';
    const on: [string, number] = ['15 minutes', 1];
    expect(read(twice, on, `${start}Sessions last @@an hour.\n`, by)).toBe('an hour.');
    expect(read(twice, on, `${start}@@Sessions last an hour.\n`, by)).toBe(
      'Sessions last an hour.',
    );
    expect(read(twice, on, `${start}Sessions last @@15 minutes.\n`, by)).toBe('15 minutes');
    expect(read(twice, on, `${start}@@Sessions now last\nonly 15 minutes.\n`, by)).toBe(
      '15 minutes',
    );
  });

  it.each(both)('flagged when nothing usable took their place, from a %s', (by) => {
    const after = 'The token expires after 15 minutes.\n\nSessions last @@1 h.\n\nMore.\n';
    expect(read(twice, ['15 minutes', 1], after, by)).toBeNull();
  });

  it.each(both)('with the copy right under or over them, from a %s', (by) => {
    const next = 'It ends after 15 minutes.\n';
    const on: [string, number] = ['15 minutes', 0];
    // Deleted from the end of the paragraph.
    expect(
      read(`Sessions last 15 minutes\n\n${next}`, on, `Sessions last @@\n\n${next}`, by),
    ).toBeNull();
    // A heading is a block of its own without a blank line around it.
    const heading = `## Take it\nWhy "Take it" is strange.\n`;
    expect(
      read(heading, ['Take it', 0], '## @@The new label\nWhy "Take it" is strange.\n', by),
    ).toBe('The new label');
    const under = '## Lasts 15 minutes\nSessions last 15 minutes.\n';
    expect(
      read(under, ['15 minutes', 1], '## Lasts 15 minutes\nSessions last @@one full hour.\n', by),
    ).toBe('one full hour.');
  });

  it('though the paragraph over it, or its own, says them before it', () => {
    const on: [string, number] = ['15 minutes', 1];
    const start = 'The token expires after 15 minutes.\n\n';
    // The sentence was deleted, and its marker left on a line of its own.
    expect(read(twice, on, `${start}@@\n\nMore.\n`)).toBeNull();
    expect(read(twice, on, `${start}@@\nSomething else.\n`)).toBe('Something else.');
    const row = 'A token lasts 15 minutes and a session lasts 15 minutes.\n';
    expect(read(row, on, 'A token lasts 15 minutes and a session lasts @@one hour.\n')).toBe(
      'one hour.',
    );
  });

  it('though a copy kept more of what was around them', () => {
    const says = (time: string, of: string) =>
      `The scheduler waits for ${time} before starting the ${of} cleanup.\n`;
    const same = says('15 minutes', 'scheduled');
    expect(
      read(`${same}\n${same}`, ['15 minutes', 0], `${says('@@one hour', 'nightly')}\n${same}`),
    ).toBe('one hour before starting the nightly cleanup.');
  });

  it('for each of two copies made with the marker', () => {
    const m = marker({ anchor: '15 minutes' });
    const raw = `Sessions last ${m}15 minutes.\n\nMore.\n\nSessions last ${m}one full hour.\n`;
    const { comments } = parseComments(raw);
    expect(comments.map((c) => c.recoveredAnchor)).toEqual([undefined, 'one full hour.']);
    expect(comments[0].anchorStale).toBeUndefined();
    // It is not missing while one of the two has its words.
    const short = parseComments(raw.replace('one full hour.', '1 h.'));
    expect(short.comments.map((c) => !!c.anchorElsewhere)).toEqual([false, true]);
    expect(detectMissingAnchors(short.cleanMarkdown, short.comments).size).toBe(0);
  });

  it('though every section says the same around them', () => {
    const section = (name: string, owner = 'to be decided') =>
      `## ${name}\n\n- Owner: ${owner}\n- Due date: Friday afternoon\n- Status: still open\n`;
    const before = [section('Import'), section('Export'), section('Search')].join('\n');
    const after = [
      section('Import'),
      section('Export', '@@Alice of the data team'),
      section('Search'),
    ].join('\n');
    for (const by of both) {
      expect(read(before, ['to be decided', 1], after, by)).toBe('Alice of the data team');
    }
  });

  it.each([
    ['list', '- Import: to be decided\n- Export: to be decided\n', 'Alice Smith'],
    ['numbered list', '1. Import: to be decided\n2. Export: to be decided\n', 'Alice Smith'],
    ['quoted list', '> - Import: to be decided\n> - Export: to be decided\n', 'Alice Smith'],
    // Cells run together on the page, so a row is never recovered from.
    [
      'table',
      '| Part | Owner |\n| --- | --- |\n| Import | to be decided |\n| Export | to be decided |\n',
      null,
    ],
    [
      'table with pipes in front of some rows',
      '| Part | Owner |\n| --- | --- |\n| Import | to be decided |\nExport | to be decided\n',
      'Alice Smith',
    ],
    [
      'table without outer pipes',
      'Part | Owner\n--- | ---\nImport | to be decided\nExport | to be decided\n',
      'Alice Smith',
    ],
  ])('in a %s that says them more than once', (_, before, on) => {
    const at = before.lastIndexOf('to be decided');
    const after = `${before.slice(0, at)}@@Alice Smith${before.slice(at + 13)}`;
    for (const by of both) {
      expect(read(before, ['to be decided', 1], after, by)).toBe(on);
      // Right before the bullet or the pipe, as an agent quoting the source has it.
      const line = after.lastIndexOf('\n', after.length - 2) + 1;
      const glued = `${after.slice(0, line)}@@${after.slice(line).replace('@@', '')}`;
      expect(read(before, ['to be decided', 1], glued, by)).not.toBe('to be decided');
    }
  });

  it.each(both)('and not for the address or the title of a link there, from a %s', (by) => {
    const manual = 'See [the manual](./help.md "15 minutes").\n\nIt ends after 15 minutes.\n';
    const after = manual.replace('See ', 'See @@');
    expect(read(`15 minutes.\n\n${manual}`, ['15 minutes', 0], after, by)).not.toBe('15 minutes');
  });

  it('in frontmatter and code, whose marker stands outside', () => {
    const yaml = '---\nttl: 15 minutes\n---\n# Limits\n\nIt ends after 15 minutes.\n';
    const ttl = '---\nttl: an hour\n---\n@@\n# Limits\n\nThen more.\n\nIt ends after 15 minutes.\n';
    expect(read(yaml, ['15 minutes', 0], ttl)).toBeNull();
    for (const lead of ['It ends after 15 minutes.\n\n', 'It ends after 15 minutes.\n']) {
      for (const [open, pad] of [
        ['', ''],
        ['- A list\n\n', '  '],
      ]) {
        const code = (ttl: string) => `${open}${pad}\`\`\`yaml\n${pad}ttl: ${ttl}\n${pad}\`\`\`\n`;
        const on: [string, number] = ['15 minutes', 1];
        const before = lead + code('15 minutes');
        expect(read(before, on, `${lead}@@\n${code('1h')}`)).toBeNull();
        expect(read(before, on, `${lead}@@\n${code('15 minutes')}`)).toBe('15 minutes');
      }
    }
  });

  describe('but follows text that was moved without it', () => {
    const intro = 'An introduction to the whole thing.\n\n';
    const moved = 'Every session lasts 15 minutes before it ends and asks again.\n';
    const rest = 'The rest of the text comes after it.\n';

    it('when what is around it says it is the same', () => {
      const before = `${intro}${moved}\n${rest}`;
      expect(read(before, ['15 minutes', 0], `${intro}@@${rest}\n${moved}`)).toBe('15 minutes');
      // Nothing says so from an agent, and the words are few.
      expect(read(before, ['15 minutes', 0], `${intro}@@${rest}\n${moved}`, 'agent')).toBe(
        rest.trim(),
      );
    });

    it.each(both)('or when it is long enough to know, from a %s', (by) => {
      const before = `${intro}${moved}\n${rest}`;
      const words = 'Every session lasts 15 minutes before it ends';
      expect(read(before, [words, 0], `${intro}@@${rest}\n${moved}`, by)).toBe(words);
    });

    it('though something much like it stands where it was', () => {
      const before = `15 minutes is all we need for the dry run and for cleanup.\n\n${rest}`;
      const after = `@@The estimate is all we need for planning tomorrow.\n\n${before}`;
      expect(read(before, ['15 minutes', 0], after)).toBe('15 minutes');
    });

    it('though no letters were saved from around it', () => {
      const m = marker({ anchor: 'Inspect every gasket before startup', contextAfter: '.' });
      const [c] = parseComments(
        `${m}Open the control panel.\n\nInspect every gasket before startup.\n`,
      ).comments;
      expect([c.anchorStale, c.recoveredAnchor]).toEqual([undefined, undefined]);
    });

    it('when a section moves with its heading', () => {
      const before = `# Plan\n\n## Limits\n\n${moved}\n## After\n\n${rest}`;
      const after = `# Plan\n\n@@## After\n\n${rest}\n## Limits\n\n${moved}`;
      expect(read(before, ['Limits', 0], after)).toBe('Limits');
    });
  });

  it.each(both)('and keeps the words above a marker written under them, from a %s', (by) => {
    const before = 'Sessions last 15 minutes.\n\nThe next part.\n';
    for (const after of [
      'Sessions last 15 minutes.\n@@\n\nThe next part.\n',
      'Sessions last 15 minutes.\n\n@@\nThe next part.\n',
      'Sessions last 15 minutes.\n\n@@\n\nThe next part.\n',
      'Sessions last 15 minutes.\n\nThe next part.\n\n@@\n'.replace('The next part.\n\n', ''),
      'Sessions last 15 minutes. @@\n\nThe next part.\n',
    ]) {
      expect(read(before, ['15 minutes', 0], after, by)).toBe('15 minutes');
    }
  });

  it.each(both)('and lets one in front of a block speak for all of it, from a %s', (by) => {
    const table = '| Path | Auth |\n| --- | --- |\n| /users | not at all |\n';
    expect(read(table, ['not at all', 0], `@@${table}`, by)).toBe('not at all');
    const section = '## The label\n\nWhy "Take it" is strange.\n';
    expect(read(section, ['Take it', 0], `@@\n${section}`, by)).toBe('Take it');
    const underlined = 'The label\n=========\n\nWhy "Take it" is strange.\n';
    expect(read(underlined, ['Take it', 0], `@@\n${underlined}`, by)).toBe('Take it');
    // In a heading, a marker is on the heading.
    const renamed = '## @@The new label\n\nWhy "Take it" is strange.\n';
    expect(read(`## Take it\n\nWhy "Take it" is strange.\n`, ['Take it', 0], renamed, by)).toBe(
      'The new label',
    );
  });

  it('leaves the text another comment is on to that comment', () => {
    const before = 'It ends after 15 minutes.\n\nIt starts again after 15 minutes.\n';
    const other = marker({ id: 'other', anchor: 'Never at all' });
    const raw = `It ends after 15 minutes.\n\n${marker({ anchor: '15 minutes' })}${other}Never at all.\n`;
    expect(before).toContain('15 minutes');
    const { comments, cleanMarkdown } = parseComments(raw);
    expect(comments[0].recoveredAnchor).toBe('Never at all.');
    expect(detectMissingAnchors(cleanMarkdown, comments).size).toBe(0);
  });
});

describe('anchor recovery after a rewrite', () => {
  // An agent that restructures a document while addressing comments leaves the
  // markers in place and rewrites the text around them. The marker's position
  // still points at whatever replaced the anchored text, which is the signal
  // recovery runs on.
  const rewritten = [
    '# Notes',
    '',
    '<!-- @comment{"id":"c1","anchor":"Is it already live?","text":"Turn this into a decision","author":"PM","timestamp":"2026-08-06T10:00:00Z"} -->',
    '### A1. One terminal screen at the end of setup',
    '',
    'It does not claim to be live.',
  ].join('\n');

  it('recovers a rewritten anchor from the text following the marker', () => {
    const { comments } = parseComments(rewritten);
    expect(comments[0].anchorStale).toBe(true);
    expect(comments[0].recoveredAnchor).toBe('A1. One terminal screen at the end of setup');
  });

  it('does not report a recovered comment as orphaned', () => {
    const { comments, cleanMarkdown } = parseComments(rewritten);
    expect(detectMissingAnchors(cleanMarkdown, comments).has('c1')).toBe(false);
  });

  it('leaves intact anchors untouched', () => {
    const intact = [
      '<!-- @comment{"id":"c1","anchor":"still here","text":"x","author":"PM","timestamp":"2026-08-06T10:00:00Z"} -->still here',
    ].join('\n');
    const { comments } = parseComments(intact);
    expect(comments[0].anchorStale).toBeUndefined();
    expect(comments[0].recoveredAnchor).toBeUndefined();
  });

  it('does not treat a formatting-only difference as a stale anchor', () => {
    // The anchor came from rendered text, so it carries no ** markers.
    const formatted =
      '<!-- @comment{"id":"c1","anchor":"the bold claim","text":"x","author":"PM","timestamp":"2026-08-06T10:00:00Z"} -->**the bold claim** follows';
    const { comments } = parseComments(formatted);
    expect(comments[0].anchorStale).toBeUndefined();
    expect(comments[0].recoveredAnchor).toBeUndefined();
  });

  it('reports a genuine orphan when nothing follows the marker', () => {
    const stranded =
      '# Notes\n\nSome kept text.\n\n<!-- @comment{"id":"c1","anchor":"deleted paragraph","text":"x","author":"PM","timestamp":"2026-08-06T10:00:00Z"} -->';
    const { comments, cleanMarkdown } = parseComments(stranded);
    expect(comments[0].anchorStale).toBe(true);
    expect(comments[0].recoveredAnchor).toBeUndefined();
    expect(detectMissingAnchors(cleanMarkdown, comments).has('c1')).toBe(true);
  });

  it('rejects replacement text too short to identify anything', () => {
    const tiny =
      '<!-- @comment{"id":"c1","anchor":"a long deleted sentence","text":"x","author":"PM","timestamp":"2026-08-06T10:00:00Z"} -->\n## Hi\n';
    const { comments } = parseComments(tiny);
    expect(comments[0].anchorStale).toBe(true);
    expect(comments[0].recoveredAnchor).toBeUndefined();
  });

  it('strips list scaffolding from the recovered anchor', () => {
    const list =
      '<!-- @comment{"id":"c1","anchor":"Ways to auto move a deal","text":"x","author":"PM","timestamp":"2026-08-06T10:00:00Z"} -->\n- **A quick way to move a lead to another stage**, likely in a kanban view\n';
    const { comments } = parseComments(list);
    expect(comments[0].recoveredAnchor).toBe(
      'A quick way to move a lead to another stage, likely in a kanban view',
    );
  });

  // Each of these produced a wrong anchor before its guard existed. The shape
  // they share: recovery attached the comment to text that was not its own,
  // and the recoveredAnchor then suppressed the orphan badge that would have
  // told the reviewer to look.
  describe('guards against attaching to the wrong text', () => {
    const stale = (anchor: string, extra = '') =>
      `<!-- @comment{"id":"c1","anchor":${JSON.stringify(anchor)},"text":"x","author":"PM","timestamp":"2026-08-06T10:00:00Z"${extra}} -->`;

    it('recovers from the marker position, not the fuzzy-relocated offset', () => {
      // The contextAfter-only fallback rewinds cleanOffset by the OLD anchor's
      // length, which a rewrite is exactly what invalidates. Following it
      // landed mid-word in the PRECEDING paragraph.
      const raw = `# Doc\n\nSome earlier paragraph with words words words words here.\n\n${stale(
        'the original anchor sentence that was deleted',
        ',"contextAfter":" and then the trailing context follows."',
      )} and then the trailing context follows.\n`;
      const { comments } = parseComments(raw);
      expect(comments[0].recoveredAnchor).toBe('and then the trailing context follows.');
    });

    it('does not cross a blank line onto an unrelated later section', () => {
      const raw = `# Doc\n\nKept paragraph.\n\n${stale('a paragraph that was deleted entirely')}\n\n## Unrelated Later Section\n\nBody.\n`;
      const { comments, cleanMarkdown } = parseComments(raw);
      expect(comments[0].recoveredAnchor).toBeUndefined();
      expect(detectMissingAnchors(cleanMarkdown, comments).has('c1')).toBe(true);
    });

    it('refuses a table row, whose cells run together in the DOM', () => {
      // An earlier pass collapsed the cell pipes to spaces and produced
      // "Metric Target Owner name here". Rendering the same document shows the
      // DOM concatenates adjacent cells with NO separator
      // ("MetricTargetOwnername here"), and flexibleIndexOf requires at least
      // one whitespace character between parts — so the spaced candidate could
      // never be located, while still suppressing the orphan badge. There is
      // no readable extraction that matches, so recovery declines the row.
      const raw = `# Doc\n\n${stale('the deleted sentence')}| Metric | Target | Owner name here |\n|---|---|---|\n| Revenue | 100 | Dana |\n`;
      const { comments, cleanMarkdown } = parseComments(raw);
      expect(comments[0].recoveredAnchor).toBeUndefined();
      expect(detectMissingAnchors(cleanMarkdown, comments).has('c1')).toBe(true);
    });

    it('still recovers a line whose only pipe is inside inline code', () => {
      // A union type or CLI flag in backticks is text the reader sees, so the
      // cell-separator check must not treat it as a table row.
      const raw = `# Doc\n\n${stale('the deleted sentence')}The mode field takes \`'ask' | 'review'\` and nothing else.\n`;
      const { comments } = parseComments(raw);
      expect(comments[0].recoveredAnchor).toBe(
        "The mode field takes 'ask' | 'review' and nothing else.",
      );
    });

    it('refuses a footnote definition, whose body renders elsewhere', () => {
      // rehype moves footnote bodies into a separate Footnotes section and
      // drops the `[^1]: ` marker, so the marker's position says nothing about
      // where the text lands and the extracted ": body" prefix matches nothing.
      const raw = `# Doc\n\nBody with a ref[^1].\n\n${stale('the deleted note')}[^1]: The footnote body text goes here.\n`;
      const { comments, cleanMarkdown } = parseComments(raw);
      expect(comments[0].recoveredAnchor).toBeUndefined();
      expect(detectMissingAnchors(cleanMarkdown, comments).has('c1')).toBe(true);
    });

    it('refuses to recover onto a table delimiter row', () => {
      // A `|---|` row is the shape that needs this guard specifically: it
      // survives the length floor, so without STRUCTURE_ONLY_LINE it would be
      // accepted as an anchor. A ```ts fence would be refused here too, but is
      // also caught by the floor, so it cannot tell the two apart.
      const raw = `# Doc\n\n${stale('the deleted caption')}\n|--------|--------|--------|\n| A | B | C |\n`;
      const { comments } = parseComments(raw);
      expect(comments[0].recoveredAnchor).toBeUndefined();
    });

    // insertComment moves a marker out of any container that cannot hold one,
    // which breaks the "immediately before its anchor" contract recovery runs
    // on. These build the marker with insertComment rather than by hand, so
    // the relocation actually happens rather than being assumed.
    describe('markers relocated out of protected containers', () => {
      it('does not recover a frontmatter comment onto the document title', () => {
        // Frontmatter is the container the marker TRAILS, so the text ahead of
        // it is the body, not the field the comment is about.
        const doc =
          '---\nstatus: draft\nowner: dana\n---\n# A Fully Written Out Document Title Right Here\n\nBody text here.\n';
        const withComment = insertComment(
          doc,
          'status: draft',
          'is this still draft?',
          'PM',
          undefined,
          undefined,
          undefined,
          'c1',
        );
        const rewritten = withComment.replace(/^status: draft$/m, 'status: shipped');
        const { comments, cleanMarkdown } = parseComments(rewritten);
        expect(comments[0].recoveredAnchor).toBeUndefined();
        expect(detectMissingAnchors(cleanMarkdown, comments).has('c1')).toBe(true);
      });

      it('does not recover an HTML-comment anchor into raw comment syntax', () => {
        // rehype drops HTML comments, so `<!-- ... -->` as an anchor could
        // never be located in the rendered document: the badge would say
        // re-anchored while no highlight existed anywhere.
        const doc = '# Doc\n\n<!-- TODO: secret note here -->\n\nVisible body paragraph.\n';
        const withComment = insertComment(
          doc,
          'TODO: secret note here',
          'still needed?',
          'PM',
          undefined,
          undefined,
          undefined,
          'c1',
        );
        const rewritten = withComment.replace(
          '<!-- TODO: secret note here -->',
          '<!-- TODO: totally different content now -->',
        );
        const { comments, cleanMarkdown } = parseComments(rewritten);
        expect(comments[0].recoveredAnchor).toBeUndefined();
        expect(detectMissingAnchors(cleanMarkdown, comments).has('c1')).toBe(true);
      });

      it('does not recover a fenced-code comment onto the fence line', () => {
        // Refused by NON_PROSE_LINE rather than by accident.
        const doc = '# Doc\n\n```ts\nconst answer = 42;\n```\n\nAfter.\n';
        const withComment = insertComment(
          doc,
          'const answer = 42;',
          'magic number',
          'PM',
          undefined,
          undefined,
          undefined,
          'c1',
        );
        const rewritten = withComment.replace('const answer = 42;', 'const answer = compute();');
        const { comments, cleanMarkdown } = parseComments(rewritten);
        expect(comments[0].recoveredAnchor).toBeUndefined();
        expect(detectMissingAnchors(cleanMarkdown, comments).has('c1')).toBe(true);
      });
    });

    it('refuses a candidate carrying an HTML entity, which the DOM never shows', () => {
      // Recovery is the only producer of anchors read out of SOURCE text, so
      // it is the only place `&amp;` can reach an anchor while the rendered
      // document holds `&`. anchorResolves compares against the source and
      // cannot see the divergence, so storing it would suppress the orphan
      // badge while the viewer matched nothing.
      const raw = `# Doc\n\n${stale('the old paragraph')}Tom &amp; Jerry are the canonical duo here\n`;
      const { comments, cleanMarkdown } = parseComments(raw);
      expect(comments[0].recoveredAnchor).toBeUndefined();
      expect(detectMissingAnchors(cleanMarkdown, comments).has('c1')).toBe(true);
    });

    it('points cleanOffset back at the marker once recovery succeeds', () => {
      // cleanOffset is the disambiguating hint for both the viewer's
      // occurrence picker and moveComment behind "Keep this anchor". The fuzzy
      // re-match aimed it at where it guessed the OLD anchor went, and that
      // anchor is gone by definition here.
      const raw = `# Doc\n\nEarlier paragraph with plenty of words in it here.\n\n${stale(
        'the deleted anchor sentence',
        ',"contextAfter":" and the trailing context follows on."',
      )} and the trailing context follows on.\n`;
      const { comments, cleanMarkdown } = parseComments(raw);
      const c = comments[0];
      expect(c.recoveredAnchor).toBe('and the trailing context follows on.');
      // The hint must land on the recovered text, not in the paragraph above it.
      expect(cleanMarkdown.slice(c.cleanOffset!).trimStart()).toMatch(/^and the trailing context/);
    });

    it('truncates a long line back to a word boundary, keeping it locatable', () => {
      const long =
        'This replacement paragraph runs well past the hundred and twenty character ceiling that the recovered anchor is allowed to occupy before it gets cut.';
      const raw = `# Doc\n\n${stale('the deleted sentence')}${long}\n`;
      const { comments, cleanMarkdown } = parseComments(raw);
      const recovered = comments[0].recoveredAnchor!;
      expect(recovered.length).toBeLessThanOrEqual(120);
      // Cut at a word boundary, not mid-word...
      expect(long.startsWith(recovered)).toBe(true);
      expect(long[recovered.length]).toBe(' ');
      // ...and still a prefix that resolves, which is what makes it usable as
      // an anchor at all.
      expect(stripInlineFormatting(cleanMarkdown).plain.includes(recovered)).toBe(true);
    });

    it('does not recover onto another comment’s still-live anchor', () => {
      const raw = `# Doc\n\n${stale('deleted one')}\n<!-- @comment{"id":"c2","anchor":"second anchor text","text":"y","author":"PM","timestamp":"2026-08-06T10:00:00Z"} -->second anchor text\n`;
      const { comments } = parseComments(raw);
      expect(comments.find((c) => c.id === 'c1')?.recoveredAnchor).toBeUndefined();
    });

    it('still recovers for comments clustered on one rewritten block', () => {
      // Neither anchor resolves any more, so the live-anchor guard must not
      // fire: both comments legitimately point at the text that replaced them.
      const raw = `# Doc\n\n${stale('first dead quote')}<!-- @comment{"id":"c2","anchor":"second dead quote","text":"y","author":"PM","timestamp":"2026-08-06T10:00:00Z"} -->### A3. The decision that replaced both\n`;
      const { comments } = parseComments(raw);
      expect(comments.map((c) => c.recoveredAnchor)).toEqual([
        'A3. The decision that replaced both',
        'A3. The decision that replaced both',
      ]);
    });
  });

  it('never writes the recovered anchor back into the marker', () => {
    const { comments } = parseComments(rewritten);
    const serialized = serializeComment(comments[0]);
    expect(serialized).not.toContain('recoveredAnchor');
    expect(serialized).not.toContain('anchorStale');
    expect(serialized).toContain('"anchor":"Is it already live?"');
  });
});

describe('detectMissingAnchors', () => {
  it('skips resolved comments by default but flags them on request', () => {
    const clean = 'Only this text survives';
    const comments = [
      { id: 'a', anchor: 'deleted text', status: 'resolved' },
    ] as unknown as MdComment[];
    expect(detectMissingAnchors(clean, comments).has('a')).toBe(false);
    expect(detectMissingAnchors(clean, comments, { includeResolved: true }).has('a')).toBe(true);
  });

  it('returns empty set when all anchors are present', () => {
    const clean = 'Hello world, this is a test';
    const comments = [
      { id: 'a', anchor: 'Hello world' },
      { id: 'b', anchor: 'this is a test' },
    ] as MdComment[];
    expect(detectMissingAnchors(clean, comments).size).toBe(0);
  });

  it('detects when anchor text is completely removed', () => {
    const clean = 'Hello world';
    const comments = [{ id: 'a', anchor: 'deleted text' }] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(true);
  });

  it('does not flag anchors with flexible whitespace match', () => {
    const clean = 'Hello\nworld';
    const comments = [{ id: 'a', anchor: 'Hello world' }] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(false);
  });

  it('does not flag an anchor that crosses table cells', () => {
    // The anchor comes from rendered text, where the cell pipes are invisible.
    const clean = [
      '| | Single-point tool | Full lead journey |',
      '|---|---|---|',
      '| **Autonomous** | Chatbase (chat) | **EasyMate (target)** |',
    ].join('\n');
    const comments = [
      { id: 'a', anchor: 'Single-point tool\nFull lead journey\nAutonomous\nChatbase (chat)' },
    ] as MdComment[];
    expect(detectMissingAnchors(clean, comments).has('a')).toBe(false);
  });

  it('does not flag an anchor that runs from a heading into a table', () => {
    const clean = [
      '### 1.1 The thesis',
      '',
      'Own the **complete lead journey** for SMBs.',
      '',
      '| | Single-point tool |',
      '|---|---|',
      '| **Autonomous** | Chatbase (chat) |',
    ].join('\n');
    const comments = [
      {
        id: 'a',
        anchor:
          '1.1 The thesis\nOwn the complete lead journey for SMBs.\nSingle-point tool\nAutonomous\nChatbase (chat)',
      },
    ] as MdComment[];
    expect(detectMissingAnchors(clean, comments).has('a')).toBe(false);
  });

  it('still flags an anchor whose words were changed inside a table', () => {
    const clean = '| **Autonomous** | Chatbase (chat) |';
    const comments = [{ id: 'a', anchor: 'Autonomous Smith.ai (voice)' }] as MdComment[];
    expect(detectMissingAnchors(clean, comments).has('a')).toBe(true);
  });

  it('does not flag an anchor whose word opens with a dash inside a blockquote', () => {
    // The scaffolding skip must not swallow the "-" that starts the next word.
    const clean = '> revenue\n> -20% YoY';
    const comments = [{ id: 'a', anchor: 'revenue -20% YoY' }] as MdComment[];
    expect(detectMissingAnchors(clean, comments).has('a')).toBe(false);
  });

  it('does not flag an anchor whose word opens with a dash inside a list', () => {
    const clean = '- revenue\n- -20% drop';
    const comments = [{ id: 'a', anchor: 'revenue -20% drop' }] as MdComment[];
    expect(detectMissingAnchors(clean, comments).has('a')).toBe(false);
  });

  it('does not flag an anchor whose table cell opens with a dash', () => {
    const clean = '| Cost | -20% |';
    const comments = [{ id: 'a', anchor: 'Cost -20%' }] as MdComment[];
    expect(detectMissingAnchors(clean, comments).has('a')).toBe(false);
  });

  it('flags an anchor whose words were separated by new punctuation', () => {
    // ": " between the words is visible content, not markdown scaffolding. The
    // viewer's matcher would not follow it either, so the comment must be
    // reported for re-anchoring rather than silently losing its highlight.
    expect(
      detectMissingAnchors('alpha: beta', [{ id: 'a', anchor: 'alpha beta' }] as MdComment[]).has(
        'a',
      ),
    ).toBe(true);
    expect(
      detectMissingAnchors('alpha -> beta', [{ id: 'a', anchor: 'alpha beta' }] as MdComment[]).has(
        'a',
      ),
    ).toBe(true);
    expect(
      detectMissingAnchors('alpha = beta', [{ id: 'a', anchor: 'alpha beta' }] as MdComment[]).has(
        'a',
      ),
    ).toBe(true);
  });

  it('does not flag an anchor containing a literal dash between words', () => {
    const clean = 'Trade-offs: speed - cost - quality';
    const comments = [{ id: 'a', anchor: 'speed - cost - quality' }] as MdComment[];
    expect(detectMissingAnchors(clean, comments).has('a')).toBe(false);
  });

  it('detects partially modified anchor', () => {
    const clean = 'Hello universe';
    const comments = [{ id: 'a', anchor: 'Hello world' }] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(true);
  });

  it('handles empty anchor gracefully', () => {
    const clean = 'Hello world';
    const comments = [{ id: 'a', anchor: '' }] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(false);
  });

  it('handles whitespace-only anchor gracefully', () => {
    const clean = 'Hello world';
    const comments = [{ id: 'a', anchor: '   ' }] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(false);
  });

  it('identifies multiple missing anchors', () => {
    const clean = 'Only this remains';
    const comments = [
      { id: 'a', anchor: 'gone text' },
      { id: 'b', anchor: 'also gone' },
      { id: 'c', anchor: 'Only this remains' },
    ] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.size).toBe(2);
    expect(missing.has('a')).toBe(true);
    expect(missing.has('b')).toBe(true);
    expect(missing.has('c')).toBe(false);
  });

  it('flags anchor when words appear non-contiguously in different sections', () => {
    const clean = 'API is great\n\nSome other stuff\n\ndesign guidelines here';
    const comments = [{ id: 'a', anchor: 'API design guidelines' }] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(true);
  });

  it('does not flag anchor when words appear contiguously with extra whitespace', () => {
    const clean = 'API  design\n\tguidelines';
    const comments = [{ id: 'a', anchor: 'API design guidelines' }] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(false);
  });

  it('flags every comment when nothing but markers is left', () => {
    // Clearing a document keeps its comments, so their text is gone.
    const comments = [{ id: 'a', anchor: 'test' }] as MdComment[];
    expect(detectMissingAnchors('', comments)).toEqual(new Set(['a']));
    expect(detectMissingAnchors('', []).size).toBe(0);
  });

  it('handles contiguous match at second occurrence', () => {
    const clean = 'API stuff\n\nAPI design guidelines here';
    const comments = [{ id: 'a', anchor: 'API design guidelines' }] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(false);
  });

  it('does not flag anchor spanning across list items', () => {
    const clean =
      '- System sends verification email within 30 seconds\n- User cannot access protected routes';
    const comments = [
      { id: 'a', anchor: 'System sends verification email within 30 seconds\nUser cannot acce' },
    ] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(false);
  });

  it('does not flag anchor spanning across blockquote lines', () => {
    const clean = '> First line of quote\n> Second line continues';
    const comments = [
      { id: 'a', anchor: 'First line of quote\nSecond line continues' },
    ] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(false);
  });

  it('does not flag anchor spanning a task list', () => {
    const clean = '- [ ] First task\n- [x] Done task';
    const comments = [{ id: 'a', anchor: 'First task\nDone task' }] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(false);
  });

  it('does not flag anchor spanning a nested (indented) list', () => {
    const clean = '- Outer item\n  - Inner item\n  - Another inner';
    const comments = [{ id: 'a', anchor: 'Outer item\nInner item\nAnother inner' }] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(false);
  });

  it('does not flag anchor spanning inline HTML tags', () => {
    const clean = 'Footnote<sup>1</sup> here.\nLine one<br>Line two.';
    const comments = [{ id: 'a', anchor: 'Footnote1 here.\nLine oneLine two.' }] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(false);
  });

  it('does not flag anchor spanning an autolink', () => {
    const clean = 'Visit <https://example.com> today.';
    const comments = [{ id: 'a', anchor: 'Visit https://example.com today.' }] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(false);
  });

  it('does not flag anchor spanning reference-style links and ref definitions', () => {
    const clean =
      'See [the docs][docs-ref] and [an example][ex] for info.\n\n[docs-ref]: https://example.com/docs\n[ex]: https://example.com/ex';
    const comments = [{ id: 'a', anchor: 'See the docs and an example for info.' }] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(false);
  });

  it('does not flag anchor with escaped punctuation', () => {
    const clean = 'Use \\*literal\\* not bold and \\_under\\_ not italic.';
    const comments = [
      { id: 'a', anchor: 'Use *literal* not bold and _under_ not italic.' },
    ] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(false);
  });

  it('does not flag anchor spanning footnote refs and definitions', () => {
    const clean = 'See the docs[^1] for more details.\n\n[^1]: footnote text here.';
    const comments = [{ id: 'a', anchor: 'See the docs for more details.' }] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(false);
  });

  it('does not flag anchor spanning a backslash hard break', () => {
    const clean = 'Line one\\\nLine two';
    const comments = [{ id: 'a', anchor: 'Line one\nLine two' }] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(false);
  });

  it('preserves [^] (empty footnote id) as literal text', () => {
    // `[^]` is not a valid footnote ref per CommonMark/GFM — id must be
    // non-empty. The handler must leave it in place so a comment whose
    // anchor includes the literal text still matches.
    const clean = 'Aside [^] continues here.';
    const comments = [{ id: 'a', anchor: 'Aside [^] continues here.' }] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(false);
  });

  it('preserves list-marker-like content inside indented code blocks', () => {
    // Repro: `    - bash command` after a blank line is an indented code
    // block in CommonMark, rendered as <pre><code>- bash command</code></pre>.
    // Stripping the `- ` would mismatch the DOM textContent and flag the
    // anchor as orphaned.
    const clean =
      'Run these commands:\n' +
      '\n' +
      '    - npm install\n' +
      '    - npm test\n' +
      '\n' +
      'Then continue.';
    const comments = [{ id: 'a', anchor: '- npm install\n- npm test' }] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(false);
  });

  it('does not flag anchor on a shortcut reference link', () => {
    // `[the docs]` with no `(url)` or `[ref]` after, but a matching
    // `[the docs]: url` definition elsewhere, is a shortcut reference link.
    // remark-gfm renders just `the docs` (no brackets) — the parser must
    // drop the brackets to match.
    const clean = 'See [the docs] for full details.\n\n[the docs]: https://example.com';
    const comments = [{ id: 'a', anchor: 'See the docs for full details.' }] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(false);
  });

  it('does not strip literal [Word] when no matching reference definition exists', () => {
    // Without a `[Note]: url` definition, remark-gfm renders `[Note]`
    // verbatim — the parser must NOT drop the brackets, otherwise an anchor
    // that includes them would fail to match.
    const clean = 'See [Note] for the warning. No reference defined.';
    const comments = [{ id: 'a', anchor: 'See [Note] for the warning.' }] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(false);
  });

  it('does not flag anchor spanning a doubly-nested blockquote', () => {
    // The blockquote-prefix loop must consume `> > ` (with space between
    // markers) and `>>` (no space) before falling through to inline
    // handling. DOM textContent omits both layers of `> ` plus the bullet
    // marker, so the anchor only has the inner prose.
    const clean = '> > - Inner bullet one\n> > - Inner bullet two';
    const comments = [{ id: 'a', anchor: 'Inner bullet one\nInner bullet two' }] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(false);
  });

  it('does not strip a sentence that just happens to start with [Word]:', () => {
    // Reference-link-definition handler must not fire on prose; the part
    // after `:` has multiple whitespace-separated word tokens, not a single
    // URL-like destination.
    const clean = '[Note]: this is just a sentence with prose.\nNext paragraph.';
    const comments = [
      { id: 'a', anchor: '[Note]: this is just a sentence with prose.\nNext paragraph.' },
    ] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(false);
  });

  it('strips reference definitions with quoted titles', () => {
    const clean = 'See [docs][r] today.\n\n[r]: https://example.com "title text"';
    const comments = [{ id: 'a', anchor: 'See docs today.' }] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(false);
  });

  it('handles mailto and tel autolinks', () => {
    const clean = 'Email <mailto:foo@bar.com> or call <tel:+1234>.';
    const comments = [
      { id: 'a', anchor: 'Email mailto:foo@bar.com or call tel:+1234.' },
    ] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(false);
  });

  it('keeps angle-bracketed text that does not look like a tag or autolink', () => {
    // `<3 km away`: starts with digit, no closing `>` nearby — the angle
    // bracket handler bails out and the text is preserved verbatim so users
    // can comment on it.
    const clean = 'Math: <3 km away';
    const comments = [{ id: 'a', anchor: 'Math: <3 km away' }] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(false);
  });

  it('strips collapsed reference links [text][]', () => {
    const clean = 'See [the docs][] for info.\n\n[the docs]: https://example.com';
    const comments = [{ id: 'a', anchor: 'See the docs for info.' }] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(false);
  });

  it('treats backslash before a non-punctuation char as literal', () => {
    // CommonMark only escapes ASCII punctuation; `\f`, `\foo`, etc. should
    // keep both the backslash and the following char.
    const clean = 'Path: C:\\foo and \\bar end';
    const comments = [{ id: 'a', anchor: 'Path: C:\\foo and \\bar end' }] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(false);
  });

  it('does not flag a blockquoted task list', () => {
    const clean = '> - [ ] Task in quote\n> - [x] Done in quote';
    const comments = [{ id: 'a', anchor: 'Task in quote\nDone in quote' }] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(false);
  });

  it('does not flag a deeply nested list (4-space indent)', () => {
    const clean = '- A\n    - B\n        - C';
    const comments = [{ id: 'a', anchor: 'A\nB\nC' }] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(false);
  });

  it('does not flag inline HTML with attributes', () => {
    const clean = 'See <a href="https://x.com" target="_blank">click here</a> please.';
    const comments = [{ id: 'a', anchor: 'See click here please.' }] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(false);
  });

  it('does not flag paragraph following a list-item-like indented line', () => {
    // Sanity: indented "- foo" should be stripped as nested list, not
    // misclassified as code block.
    const clean = '- Outer\n  - Inner one\n  - Inner two\n\nNext paragraph.';
    const comments = [
      { id: 'a', anchor: 'Inner one\nInner two\n\nNext paragraph.' },
    ] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(false);
  });

  it('does not flag anchor spanning a blockquoted bullet list', () => {
    // Repro: selecting three bullet points inside a blockquote produced an
    // anchor like "MUST — ship...\nSHOULD — add...\nLATER — defer..." with no
    // `> -` prefixes, but the markdown plaintext still has those nested
    // markers. The comment was immediately flagged as needing re-anchoring.
    const clean =
      '> **Priority** is tagged on every event:\n' +
      '> - **MUST** — ship before launch.\n' +
      '> - **SHOULD** — add in the first week.\n' +
      '> - **LATER** — defer to a future phase.';
    const comments = [
      {
        id: 'a',
        anchor:
          'MUST — ship before launch.\nSHOULD — add in the first week.\nLATER — defer to a future phase.',
      },
    ] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(false);
  });

  it('does not flag anchor spanning bold formatting', () => {
    const clean = 'the **initial** implementation is ready';
    const comments = [{ id: 'a', anchor: 'initial implementation' }] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(false);
  });

  it('does not flag anchor spanning italic with underscores', () => {
    const clean = 'the _initial_ implementation is ready';
    const comments = [{ id: 'a', anchor: 'initial implementation' }] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(false);
  });

  it('does not flag anchor spanning inline code', () => {
    const clean = 'use `myFunction` to process data';
    const comments = [{ id: 'a', anchor: 'use myFunction to process' }] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(false);
  });

  it('does not flag anchor with intra-word underscores in inline code', () => {
    // Repro: selecting `field_name` in a table cell anchored a comment that
    // was immediately flagged as needing re-anchoring because intra-word
    // underscores were being stripped as emphasis markers.
    const clean = '| `onboarding_field_changed` | `field_name` | Blur on key fields only |';
    const comments = [{ id: 'a', anchor: 'field_name' }] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(false);
  });

  it('does not flag anchor spanning strikethrough', () => {
    const clean = 'the ~~old~~ new approach works';
    const comments = [{ id: 'a', anchor: 'old new approach' }] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(false);
  });

  it('does not flag anchor spanning mixed formatting', () => {
    const clean = '> *Note: This is **important** and _critical_ for the `release` process.*';
    const comments = [
      { id: 'a', anchor: 'Note: This is important and critical for the release process.' },
    ] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(false);
  });

  it('does not flag anchor spanning link syntax', () => {
    const clean = 'See [the docs](https://example.com) for details';
    const comments = [{ id: 'a', anchor: 'See the docs for details' }] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(false);
  });

  it('does not flag punctuation-heavy anchors spanning links and inline code', () => {
    const clean =
      'Review [the beta spec](https://example.com/spec) at `C:\\docs\\review?.md` before release.';
    const comments = [
      { id: 'a', anchor: 'Review the beta spec at C:\\docs\\review?.md before release.' },
    ] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(false);
  });

  it('does not flag anchor from rendered mermaid diagram text', () => {
    const clean =
      '# Flow\n\n```mermaid\ngraph TD\n    A[Admin clicks Add] --> B[Admin enters name]\n```\n';
    const comments = [{ id: 'a', anchor: 'clicks Add Admin enters' }] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(false);
  });

  it('does not flag single-node mermaid anchor', () => {
    const clean = '```mermaid\ngraph TD\n    A[User submits form]\n```\n';
    const comments = [{ id: 'a', anchor: 'User submits form' }] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(false);
  });

  it('does not flag anchor from mermaid edge label', () => {
    const clean = '```mermaid\ngraph TD\n    A -->|Yes| B -->|No| C\n```\n';
    const comments = [{ id: 'a', anchor: 'Yes' }] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(false);
  });

  it('does not flag anchor in mermaid when file also has regular markdown', () => {
    const clean =
      '# Title\n\nSome **bold** paragraph.\n\n```mermaid\ngraph TD\n    A[User clicks button]\n```\n\nMore text here.\n';
    const comments = [{ id: 'a', anchor: 'User clicks button' }] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(false);
  });

  it('matches across multiple mermaid blocks', () => {
    const clean =
      '```mermaid\ngraph TD\n    A[First]\n```\n\nText\n\n```mermaid\ngraph TD\n    B[Second]\n```\n';
    const comments = [
      { id: 'a', anchor: 'First' },
      { id: 'b', anchor: 'Second' },
    ] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(false);
    expect(missing.has('b')).toBe(false);
  });

  it('matches anchors in mermaid-heavy documents with many diagrams', () => {
    const clean = `${Array.from(
      { length: 18 },
      (_, index) => `## Flow ${index + 1}

\`\`\`mermaid
flowchart TD
  A${index}[Stage ${index + 1} intake] --> B${index}[Stage ${index + 1} approved]
\`\`\`
`,
    ).join('\n')}
Final checklist is complete.
`;
    const comments = [
      { id: 'a', anchor: 'Stage 17 intake Stage 17 approved' },
      { id: 'b', anchor: 'Final checklist is complete.' },
    ] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);

    expect(missing.size).toBe(0);
  });

  it('flags truly missing anchor even with mermaid blocks present', () => {
    const clean = '```mermaid\ngraph TD\n    A[Step one]\n```\n';
    const comments = [{ id: 'a', anchor: 'completely unrelated text' }] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(true);
  });

  // --- Agent anchor formatting symmetry ---
  // Agent-authored anchors may contain markdown markup (e.g. **bold**) because
  // the agent reads the raw file content. File content is stripped before
  // comparison, so the anchor must be stripped too for a symmetric match.

  it('does not flag agent anchor with **bold** when file has same bold text', () => {
    // Agent selects `**Metric**: 30%` from the raw markdown and stores that
    // as the anchor. The file plain text is `Metric: 30%` after stripping.
    const clean = 'The **Metric**: 30% target is ambitious.';
    const comments = [{ id: 'a', anchor: '**Metric**: 30%' }] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(false);
  });

  it('does not flag agent anchor with **bold** markup when user anchor is already plain', () => {
    // User-authored anchor from DOM textContent (already plain) still works.
    const clean = 'The **Metric**: 30% target is ambitious.';
    const comments = [{ id: 'a', anchor: 'Metric: 30%' }] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(false);
  });

  it('flags agent anchor with **bold** markup when anchor text is genuinely absent', () => {
    // Even after stripping, the anchor content must exist in the file.
    const clean = 'The retention rate is unchanged.';
    const comments = [{ id: 'a', anchor: '**Metric**: 30%' }] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(true);
  });

  it('does not flag agent anchor with mixed formatting markers', () => {
    // `**Still selected + content changed**` → plain `Still selected + content changed`
    const clean = 'State: **Still selected + content changed** triggers a diff.';
    const comments = [{ id: 'a', anchor: '**Still selected + content changed**' }] as MdComment[];
    const missing = detectMissingAnchors(clean, comments);
    expect(missing.has('a')).toBe(false);
  });
});

describe('insertComment with formatted markdown (stripInlineFormatting)', () => {
  it('finds anchor inside bold formatting', () => {
    const raw = 'This has **important** details';
    const result = insertComment(raw, 'important', 'why bold?');
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
    expect(parsed.comments[0].anchor).toBe('important');
  });

  it('finds anchor inside italic formatting', () => {
    const raw = 'This has *emphasized* text';
    const result = insertComment(raw, 'emphasized', 'noted');
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
  });

  it('finds anchor inside heading', () => {
    const raw = '## My Heading\n\nSome body text';
    const result = insertComment(raw, 'My Heading', 'rename this');
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
  });

  it('finds anchor in list items', () => {
    const raw = '- first item\n- second item\n- third item';
    const result = insertComment(raw, 'second item', 'check this');
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
  });

  it('finds anchor in numbered list', () => {
    const raw = '1. alpha\n2. beta\n3. gamma';
    const result = insertComment(raw, 'beta', 'review');
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
  });

  it('finds anchor with backtick code', () => {
    const raw = 'Use `myFunction` here';
    const result = insertComment(raw, 'myFunction', 'rename');
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
  });

  it('handles cross-element anchor with newlines', () => {
    const raw = 'First line\nSecond line\nThird line';
    const result = insertComment(raw, 'First line\nSecond line', 'spans lines');
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
  });
});

describe('insertComment with context', () => {
  it('stores contextBefore and contextAfter in the comment marker', () => {
    const raw = 'Some text before the anchor text and after text.';
    const result = insertComment(
      raw,
      'anchor text',
      'my note',
      'User',
      'before the ',
      ' and after',
    );
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
    expect(parsed.comments[0].contextBefore).toBe('before the ');
    expect(parsed.comments[0].contextAfter).toBe(' and after');
  });

  it('works without context (backward compat)', () => {
    const raw = 'Hello world';
    const result = insertComment(raw, 'world', 'note');
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
    expect(parsed.comments[0].contextBefore).toBeUndefined();
    expect(parsed.comments[0].contextAfter).toBeUndefined();
  });
});

describe('fuzzy re-matching', () => {
  it('re-matches when anchor text has been rewritten but context remains', () => {
    // Simulate: comment was created on "old anchor" with context, then the text was changed
    const comment: MdComment = {
      id: 'fuzzy-1',
      anchor: 'old anchor text',
      text: 'rewrite this',
      author: 'User',
      timestamp: '2024-01-01T00:00:00.000Z',
      contextBefore: 'before the ',
      contextAfter: ' and after',
    };
    // The raw markdown has the comment marker, but the anchor text has changed
    const raw = `before the ${serializeComment(comment)}new rewritten text and after that.`;
    const parsed = parseComments(raw);
    expect(parsed.comments).toHaveLength(1);
    // The cleanOffset should point to where "new rewritten text" starts
    const clean = parsed.cleanMarkdown;
    expect(clean).toBe('before the new rewritten text and after that.');
    // cleanOffset should be at position of "new rewritten text" (after "before the ")
    expect(parsed.comments[0].cleanOffset).toBe('before the '.length);
  });

  it('does not re-match when anchor is still found exactly', () => {
    const comment: MdComment = {
      id: 'exact-1',
      anchor: 'exact text',
      text: 'note',
      author: 'User',
      timestamp: '2024-01-01T00:00:00.000Z',
      contextBefore: 'before ',
      contextAfter: ' after',
    };
    const raw = `before ${serializeComment(comment)}exact text after end.`;
    const parsed = parseComments(raw);
    expect(parsed.comments).toHaveLength(1);
    // cleanOffset should be at the exact position of "exact text"
    const clean = parsed.cleanMarkdown;
    expect(clean).toBe('before exact text after end.');
    expect(parsed.comments[0].cleanOffset).toBe('before '.length);
  });

  it('falls back gracefully when no context is stored (legacy comments)', () => {
    const comment: MdComment = {
      id: 'legacy-1',
      anchor: 'deleted text',
      text: 'note',
      author: 'User',
      timestamp: '2024-01-01T00:00:00.000Z',
    };
    const raw = `completely different content ${serializeComment(comment)}here now.`;
    const parsed = parseComments(raw);
    expect(parsed.comments).toHaveLength(1);
    // cleanOffset should remain at the marker's original position
    expect(parsed.comments[0].cleanOffset).toBe('completely different content '.length);
  });

  it('falls back when context is also gone', () => {
    const comment: MdComment = {
      id: 'gone-1',
      anchor: 'vanished text',
      text: 'note',
      author: 'User',
      timestamp: '2024-01-01T00:00:00.000Z',
      contextBefore: 'nonexistent before',
      contextAfter: 'nonexistent after',
    };
    const raw = `totally new content ${serializeComment(comment)}here.`;
    const parsed = parseComments(raw);
    expect(parsed.comments).toHaveLength(1);
    // cleanOffset stays at original position since fuzzy match failed
    expect(parsed.comments[0].cleanOffset).toBe('totally new content '.length);
  });

  it('uses contextBefore-only fallback when contextAfter is missing', () => {
    const comment: MdComment = {
      id: 'before-only-1',
      anchor: 'old text',
      text: 'note',
      author: 'User',
      timestamp: '2024-01-01T00:00:00.000Z',
      contextBefore: 'the beginning of ',
    };
    const raw = `the beginning of ${serializeComment(comment)}new text here.`;
    const parsed = parseComments(raw);
    expect(parsed.comments).toHaveLength(1);
    expect(parsed.comments[0].cleanOffset).toBe('the beginning of '.length);
  });

  it('uses contextAfter-only fallback when contextBefore is missing', () => {
    const comment: MdComment = {
      id: 'after-only-1',
      anchor: 'old text',
      text: 'note',
      author: 'User',
      timestamp: '2024-01-01T00:00:00.000Z',
      contextAfter: ' and the rest follows',
    };
    const raw = `prefix text ${serializeComment(comment)}changed text and the rest follows here.`;
    const parsed = parseComments(raw);
    expect(parsed.comments).toHaveLength(1);
    const clean = parsed.cleanMarkdown;
    expect(clean).toBe('prefix text changed text and the rest follows here.');
    // The fallback positions cleanOffset anchor.length chars before
    // contextAfter, which lands mid-word ("ged text") because it subtracts the
    // length of an anchor that no longer exists. Recovery succeeds for this
    // comment and supersedes that guess with the marker's own position, which
    // is where the replacement text actually starts. Asserting the old
    // mid-word offset would be pinning the artifact rather than the behavior.
    expect(parsed.comments[0].cleanOffset).toBe('prefix text '.length);
    expect(parsed.comments[0].recoveredAnchor).toBe('changed text and the rest follows here.');
  });

  it('keeps the contextAfter-only fallback offset when recovery cannot run', () => {
    // Same fallback, but the marker is stranded at end of file so recovery
    // returns null and does not override. This is what still exercises
    // fuzzyReMatch's own result.
    const comment: MdComment = {
      id: 'after-only-2',
      anchor: 'old text',
      text: 'note',
      author: 'User',
      timestamp: '2024-01-01T00:00:00.000Z',
      contextAfter: ' and the rest follows',
    };
    const raw = `prefix text and the rest follows here.\n\n${serializeComment(comment)}`;
    const parsed = parseComments(raw);
    const afterIdx = parsed.cleanMarkdown.indexOf(' and the rest follows');
    expect(parsed.comments[0].recoveredAnchor).toBeUndefined();
    expect(parsed.comments[0].cleanOffset).toBe(Math.max(0, afterIdx - comment.anchor.length));
  });

  it('rejects fuzzy match when gap between contexts is too large (>500 chars)', () => {
    const filler = 'x'.repeat(501);
    const comment: MdComment = {
      id: 'gap-1',
      anchor: 'old anchor',
      text: 'note',
      author: 'User',
      timestamp: '2024-01-01T00:00:00.000Z',
      contextBefore: 'context before ',
      contextAfter: ' context after',
    };
    const raw = `context before ${serializeComment(comment)}${filler} context after end.`;
    const parsed = parseComments(raw);
    // Both-context match fails (gap > 500), contextBefore-only fallback succeeds
    expect(parsed.comments[0].cleanOffset).toBe('context before '.length);
  });

  it('does not re-match when context exists but gap is zero', () => {
    const comment: MdComment = {
      id: 'zero-gap-1',
      anchor: 'old anchor',
      text: 'note',
      author: 'User',
      timestamp: '2024-01-01T00:00:00.000Z',
      contextBefore: 'before',
      contextAfter: 'after',
    };
    // Context is adjacent (gap = 0), so the both-context check fails (gap > 0 required)
    const raw = `before${serializeComment(comment)}after end.`;
    const parsed = parseComments(raw);
    // Falls through to contextBefore-only (length 6 < 10, skipped), then contextAfter-only (length 5 < 10, skipped)
    // cleanOffset stays at original marker position
    expect(parsed.comments[0].cleanOffset).toBe('before'.length);
  });
});

describe('insertComment with duplicate anchors', () => {
  it('inserts at the first occurrence when anchor appears multiple times', () => {
    const raw = 'foo bar foo baz foo';
    const result = insertComment(raw, 'foo', 'which foo?');
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
    expect(parsed.cleanMarkdown).toBe('foo bar foo baz foo');
    expect(parsed.comments[0].cleanOffset).toBe(0);
  });
});

describe('insertComment cross-element segments', () => {
  it('handles cross-element anchor with duplicate segment text', () => {
    const raw = 'item one\nitem two\nitem three';
    const result = insertComment(raw, 'item one\nitem two', 'spans items');
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
    expect(parsed.cleanMarkdown).toBe('item one\nitem two\nitem three');
    expect(parsed.comments[0].cleanOffset).toBe(0);
  });

  it('handles cross-paragraph selection where browser collapses newline to space', () => {
    // In markdown, bold header and body text are on separate lines (joined by \n).
    // The browser renders this as a space, so sel.toString() gives a space where
    // the source has a newline. The anchor must still be found.
    const raw =
      '**Primary: Builder**\nThe admin builds apps.\n\n**Secondary: User**\nThe user interacts.';
    // sel.toString() would give space (not \n) between "Secondary: User" and "The user"
    // because the browser collapses the line break. hintOffset is always provided by CommentForm.
    const result = insertComment(
      raw,
      'Secondary: User The user interacts',
      'test',
      'User',
      undefined,
      undefined,
      40,
    );
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
    expect(parsed.comments[0].anchor).toBe('Secondary: User The user interacts');
  });

  it('finds segments with tabs (table selections)', () => {
    const raw = 'Cell A\tCell B\tCell C';
    const result = insertComment(raw, 'Cell A\tCell B', 'spans cells');
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
    expect(parsed.comments[0].cleanOffset).toBe(0);
  });
});

describe('comments with nested JSON', () => {
  it('parses comments with replies containing braces in text', () => {
    const comment: MdComment = {
      id: 'nested-1',
      anchor: 'test',
      text: 'use {} syntax',
      author: 'User',
      timestamp: '2024-01-01T00:00:00.000Z',
      replies: [
        {
          id: 'r1',
          text: 'try {value: true}',
          author: 'Bob',
          timestamp: '2024-01-01T00:00:00.000Z',
        },
      ],
    };
    const raw = `${serializeComment(comment)}test content`;
    const parsed = parseComments(raw);
    expect(parsed.comments).toHaveLength(1);
    expect(parsed.comments[0].text).toBe('use {} syntax');
    expect(parsed.comments[0].replies).toHaveLength(1);
    expect(parsed.comments[0].replies![0].text).toBe('try {value: true}');
  });

  it('parses comments with deeply nested reply objects', () => {
    const comment: MdComment = {
      id: 'deep-1',
      anchor: 'hello',
      text: 'comment',
      author: 'User',
      timestamp: '2024-01-01T00:00:00.000Z',
      replies: [
        { id: 'r1', text: 'first reply', author: 'A', timestamp: '2024-01-01T00:00:00.000Z' },
        { id: 'r2', text: 'second reply', author: 'B', timestamp: '2024-01-02T00:00:00.000Z' },
        { id: 'r3', text: 'third reply', author: 'C', timestamp: '2024-01-03T00:00:00.000Z' },
      ],
    };
    const raw = `${serializeComment(comment)}hello world`;
    const parsed = parseComments(raw);
    expect(parsed.comments).toHaveLength(1);
    expect(parsed.comments[0].replies).toHaveLength(3);
  });
});

describe('updateCommentAnchor and cleanOffset after backward drag', () => {
  it('marker stays in place after anchor expansion — cleanOffset unchanged', () => {
    const raw = 'Some text before ' + `${marker({ id: 'drag-1', anchor: 'target' })}target end.`;

    const expanded = updateCommentAnchor(raw, 'drag-1', 'text before target');
    const parsed = parseComments(expanded);
    const comment = parsed.comments[0];
    const clean = parsed.cleanMarkdown;

    // Marker hasn't moved, so cleanOffset stays at the marker's position
    expect(comment.cleanOffset).toBe('Some text before '.length);
    // But the new anchor starts BEFORE cleanOffset
    expect(comment.anchor).toBe('text before target');
    expect(clean.indexOf(comment.anchor)).toBeLessThan(comment.cleanOffset!);
  });

  it('cleanOffset gap grows with formatting characters between anchor start and marker', () => {
    // In rendered HTML, formatting markers (**, *, ##) are stripped, so the
    // rendered-text position of "target" is closer to the start than
    // cleanOffset suggests. When the anchor expands backwards, the gap
    // between cleanOffset and the anchor's rendered position grows further.
    const raw =
      '## Heading\n\n' +
      'Has **bold** and *italic* and **more bold** ' +
      `${marker({ id: 'gap-1', anchor: 'target' })}target end.`;

    const parsed = parseComments(raw);
    const comment = parsed.comments[0];
    const clean = parsed.cleanMarkdown;

    // cleanOffset includes ## \n\n ** ** * * ** ** characters
    const targetInClean = clean.indexOf('target');
    // cleanOffset == targetInClean because marker is right before "target"
    expect(comment.cleanOffset).toBe(targetInClean);

    // In rendered text (no ##, **, *), "target" would be at a LOWER position.
    // The formatting chars add ~20+ chars of offset. wrapText must account
    // for this when searching, especially after anchor expansion.
    const formattingChars = clean.slice(0, targetInClean).replace(/[^#*_\n]/g, '').length;
    expect(formattingChars).toBeGreaterThan(10);
  });
});

describe('stripInlineFormatting via insertComment', () => {
  it('finds anchor inside strikethrough formatting', () => {
    const raw = 'This has ~~deleted~~ text';
    const result = insertComment(raw, 'deleted', 'why struck?');
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
    expect(parsed.comments[0].anchor).toBe('deleted');
  });

  it('finds anchor with multiple formatting markers', () => {
    const raw = 'This is **_really_ important** stuff';
    const result = insertComment(raw, 'really important', 'noted');
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
  });

  it('finds anchor in deeply nested list', () => {
    const raw = '1. first\n2. second\n3. third';
    const result = insertComment(raw, 'second', 'check');
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
  });

  it('preserves literal asterisks flanked by spaces', () => {
    const raw = 'Use a * as wildcard here';
    const result = insertComment(raw, 'a * as', 'clarify');
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
  });
});

describe('stripInlineFormatting with fenced code blocks', () => {
  it('strips fence markers but keeps code block content', () => {
    const md = '```\nhello\n```';
    const { plain } = stripInlineFormatting(md);
    expect(plain).toContain('hello');
    expect(plain).not.toContain('```');
  });

  it('strips info string along with opening fence', () => {
    const md = '```mermaid\ngraph TD\n```';
    const { plain } = stripInlineFormatting(md);
    expect(plain).toContain('graph TD');
    expect(plain).not.toContain('mermaid');
  });

  it('preserves backticks inside code blocks as literal text', () => {
    const md = '```\nuse `backticks` here\n```';
    const { plain } = stripInlineFormatting(md);
    expect(plain).toContain('`backticks`');
  });

  it('preserves asterisks inside code blocks as literal text', () => {
    const md = '```\n**not bold** and *not italic*\n```';
    const { plain } = stripInlineFormatting(md);
    expect(plain).toContain('**not bold**');
    expect(plain).toContain('*not italic*');
  });

  it('handles tilde-fenced code blocks', () => {
    const md = '~~~\ncode here\n~~~';
    const { plain } = stripInlineFormatting(md);
    expect(plain).toContain('code here');
    expect(plain).not.toContain('~~~');
  });

  it('handles text before and after code blocks', () => {
    const md = 'before\n\n```\ncode\n```\n\nafter';
    const { plain } = stripInlineFormatting(md);
    expect(plain).toContain('before');
    expect(plain).toContain('code');
    expect(plain).toContain('after');
    expect(plain).not.toContain('```');
  });

  it('maps code block content offsets back to correct clean-markdown positions', () => {
    const md = 'abc\n```\nxyz\n```\ndef';
    const { plain, toCleanOffset } = stripInlineFormatting(md);
    const xyzInPlain = plain.indexOf('xyz');
    expect(xyzInPlain).toBeGreaterThan(-1);
    const cleanOff = toCleanOffset(xyzInPlain);
    expect(md.slice(cleanOff, cleanOff + 3)).toBe('xyz');
  });

  it('handles multiple code blocks', () => {
    const md = '```\nfirst\n```\n\n```\nsecond\n```';
    const { plain } = stripInlineFormatting(md);
    expect(plain).toContain('first');
    expect(plain).toContain('second');
    expect(plain).not.toContain('```');
  });

  it('requires closing fence to match opening fence character', () => {
    // Backtick open should not be closed by tilde
    const md = '```\ncontent\n~~~\nmore\n```';
    const { plain } = stripInlineFormatting(md);
    // ~~~ inside backtick block is content, not a closing fence
    expect(plain).toContain('~~~');
    expect(plain).toContain('content');
    expect(plain).toContain('more');
  });

  it('requires closing fence length >= opening fence length', () => {
    const md = '````\nshort ``` not closing\n````';
    const { plain } = stripInlineFormatting(md);
    expect(plain).toContain('short ``` not closing');
  });

  it('still strips inline backticks outside code blocks', () => {
    const md = 'Use `code` here';
    const { plain } = stripInlineFormatting(md);
    expect(plain).toBe('Use code here');
  });

  it('preserves intra-word underscores per CommonMark', () => {
    // Underscores between alphanumerics are literal, not emphasis.
    // Without this, anchors like `field_name` from inline code fail to match
    // their stripped plain text and get flagged as needing re-anchoring.
    expect(stripInlineFormatting('`field_name`').plain).toBe('field_name');
    expect(stripInlineFormatting('snake_case_var').plain).toBe('snake_case_var');
    expect(stripInlineFormatting('an _italic_ word').plain).toBe('an italic word');
    expect(stripInlineFormatting('a_b _c d_ e_f').plain).toBe('a_b c d e_f');
  });

  it('handles code block at end of file without trailing newline', () => {
    const md = '```\ncode\n```';
    const { plain } = stripInlineFormatting(md);
    expect(plain).toContain('code');
    expect(plain).not.toContain('```');
  });

  it('preserves indented code block content verbatim (does not strip list markers)', () => {
    // `    - foo` after a blank line is an indented code block; the `- `
    // is part of the code text, not a list marker.
    const md = 'Intro line.\n\n    - foo\n    - bar\n\nOutro.';
    const { plain } = stripInlineFormatting(md);
    expect(plain).toContain('- foo');
    expect(plain).toContain('- bar');
  });

  it('treats indented code block as code at doc start (no preceding blank line needed)', () => {
    const md = '    code line one\n    code line two';
    const { plain } = stripInlineFormatting(md);
    expect(plain).toContain('    code line one');
    expect(plain).toContain('    code line two');
  });

  it('does NOT treat indented content inside a list item as a code block', () => {
    // Previous line is `- A` (not blank), so 4-space indent here is a
    // nested list, not a code block. List marker should still be stripped.
    const md = '- A\n    - B';
    const { plain } = stripInlineFormatting(md);
    expect(plain).toBe('A\nB');
  });

  it('strips shortcut reference links when a matching definition exists', () => {
    const md = 'See [docs] today.\n\n[docs]: https://example.com';
    const { plain } = stripInlineFormatting(md);
    expect(plain).toContain('See docs today.');
    expect(plain).not.toContain('[docs]');
  });

  it('keeps brackets on bare [text] when no matching reference definition exists', () => {
    const md = 'Look at [Note] please.';
    const { plain } = stripInlineFormatting(md);
    expect(plain).toContain('[Note]');
  });

  it('matches shortcut reference labels case-insensitively with whitespace collapse', () => {
    const md = 'See [The Docs] for info.\n\n[the   docs]: https://example.com';
    const { plain } = stripInlineFormatting(md);
    expect(plain).toContain('See The Docs for info.');
    expect(plain).not.toContain('[The Docs]');
  });
});

describe('insertComment inside fenced code blocks', () => {
  it('places marker before a mermaid code block, not inside it', () => {
    const raw = '# Diagram\n\n```mermaid\ngraph TD\n    A --> B\n```\n\nEnd.';
    const result = insertComment(raw, 'graph TD', 'fix diagram');
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
    expect(parsed.comments[0].anchor).toBe('graph TD');
    // The marker must NOT appear inside the code block (would be literal text)
    const codeBlockMatch = result.match(/```mermaid\n[\s\S]*?```/);
    expect(codeBlockMatch).toBeTruthy();
    expect(codeBlockMatch![0]).not.toContain('@comment');
  });

  it('places marker before a generic fenced code block', () => {
    const raw = 'Text before\n\n```js\nconst x = 1;\n```\n\nText after';
    const result = insertComment(raw, 'const x = 1;', 'refactor');
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
    const codeBlockMatch = result.match(/```js\n[\s\S]*?```/);
    expect(codeBlockMatch).toBeTruthy();
    expect(codeBlockMatch![0]).not.toContain('@comment');
  });

  it('places marker before a tilde-fenced code block', () => {
    const raw = 'Before\n\n~~~\nsome code\n~~~\n\nAfter';
    const result = insertComment(raw, 'some code', 'review');
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
    const codeBlockMatch = result.match(/~~~\n[\s\S]*?~~~/);
    expect(codeBlockMatch).toBeTruthy();
    expect(codeBlockMatch![0]).not.toContain('@comment');
  });

  it('places marker on its own line so the code fence stays at column 0', () => {
    const raw = '# Diagram\n\n```mermaid\ngraph TD\n    A[Start] --> B\n```\n\nEnd.';
    const result = insertComment(raw, 'graph TD', 'fix diagram');
    // The fence must still start at column 0 — the marker gets its own line
    expect(result).toMatch(/\n```mermaid\n/);
    // Marker should NOT be on the same line as the fence
    expect(result).not.toMatch(/@comment.*```mermaid/);
  });

  it('marker before fence preserves valid markdown for other renderers', () => {
    const raw = 'Intro\n\n```mermaid\ngraph TD\n    A[Start] --> B\n```\n\nEnd.';
    const result = insertComment(raw, 'A[Start]', 'rename node');
    // Every opening fence in the result should be at column 0
    for (const line of result.split('\n')) {
      if (line.includes('```') && !line.startsWith('<!--')) {
        expect(line).toMatch(/^`{3}/);
      }
    }
  });

  it('round-trips through insert+parse for tilde-fenced code blocks', () => {
    const raw = 'Before\n\n~~~python\nprint("hi")\n~~~\n\nAfter';
    const result = insertComment(raw, 'print("hi")', 'log instead');
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
    expect(parsed.cleanMarkdown).toBe(raw);
  });

  it('round-trips through insert+parse for mermaid blocks', () => {
    const raw = 'Title\n\n```mermaid\nsequenceDiagram\n    A->>B: Hello\n```\n\nDone.';
    const result = insertComment(raw, 'A->>B: Hello', 'wrong direction');
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
    expect(parsed.cleanMarkdown).toBe(raw);
  });

  it('multiple comments on different code blocks all round-trip', () => {
    const raw = '```js\nfoo()\n```\n\nText\n\n```py\nbar()\n```';
    let result = insertComment(raw, 'foo()', 'remove this');
    result = insertComment(result, 'bar()', 'rename');
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(2);
    expect(parsed.cleanMarkdown).toBe(raw);
  });

  it('does not consume trailing newline for inline markers (not before a fence)', () => {
    const raw = 'Hello world\nSecond line';
    const result = insertComment(raw, 'Hello world', 'rewrite');
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
    // The marker is inline (not on its own line before a fence), so no extra newline handling
    expect(parsed.cleanMarkdown).toBe(raw);
  });

  it('code block at the very start of the document round-trips', () => {
    const raw = '```js\nconst x = 1;\n```\n\nEnd.';
    const result = insertComment(raw, 'const x = 1;', 'use let');
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
    expect(parsed.cleanMarkdown).toBe(raw);
  });

  it('still handles inline backticks correctly', () => {
    const raw = 'Use `foo` for this';
    const result = insertComment(raw, 'foo', 'rename');
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
    expect(parsed.comments[0].anchor).toBe('foo');
  });

  it('comment on code block round-trips through parse', () => {
    const raw = 'Intro\n\n```python\ndef hello():\n    pass\n```\n\nOutro';
    const result = insertComment(raw, 'def hello():', 'add docstring');
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
    // Clean markdown should restore original content
    expect(parsed.cleanMarkdown).toBe(raw);
  });

  it('does not break fence syntax when placing marker before code block', () => {
    const raw = 'Text before\n\n```mermaid\ngraph TD\n    A --> B\n```\n\nText after';
    const result = insertComment(raw, 'graph TD', 'fix diagram');
    // The fence must remain at line start — the marker must NOT be on the same line as ```
    const lines = result.split('\n');
    const fenceLine = lines.find((l) => l.startsWith('```mermaid'));
    expect(fenceLine).toBe('```mermaid');
    // Marker should be on a separate line
    const markerLine = lines.find((l) => l.includes('@comment'));
    expect(markerLine).toBeTruthy();
    expect(markerLine).not.toContain('```');
  });

  it('preserves fence syntax with tilde code blocks', () => {
    const raw = 'Before\n\n~~~\nsome code\n~~~\n\nAfter';
    const result = insertComment(raw, 'some code', 'review');
    const lines = result.split('\n');
    const fenceLine = lines.find((l) => l.startsWith('~~~'));
    expect(fenceLine).toBe('~~~');
  });

  describe('inside frontmatter', () => {
    const skillFile =
      '---\nname: mcp2cli\ndescription: Use when an MCP server should be driven\n  from the shell.\n---\n\n# Overview\n\nBody text.\n';

    it('places the marker after the closing fence, not inside the block', () => {
      const result = insertComment(skillFile, 'Use when an MCP server should be driven', 'why?');
      const block = result.slice(0, result.indexOf('\n---\n') + 5);
      expect(block).not.toContain('@comment');
      expect(result).toContain('---\n<!-- @comment');
    });

    it('leaves the frontmatter block byte-identical', () => {
      const result = insertComment(skillFile, 'Use when an MCP server should be driven', 'why?');
      expect(result.startsWith(skillFile.slice(0, skillFile.indexOf('\n---\n') + 5))).toBe(true);
    });

    it('keeps the YAML parseable when the comment body contains a colon', () => {
      // `: ` inside the fences is what breaks a YAML parse outright, so this
      // is the case that matters most.
      const result = insertComment(skillFile, 'mcp2cli', 'Note: rename this');
      const fenceEnd = result.indexOf('\n---\n') + 5;
      expect(result.slice(0, fenceEnd)).not.toContain('@comment');
    });

    it('round-trips and keeps the anchor resolvable', () => {
      const result = insertComment(skillFile, 'Use when an MCP server should be driven', 'why?');
      const parsed = parseComments(result);
      expect(parsed.comments).toHaveLength(1);
      expect(parsed.comments[0].anchor).toBe('Use when an MCP server should be driven');
      expect(parsed.cleanMarkdown).toBe(skillFile);
      expect(detectMissingAnchors(parsed.cleanMarkdown, parsed.comments).size).toBe(0);
    });

    it('handles TOML frontmatter', () => {
      const raw = '+++\ntitle = "Post"\n+++\n\n# Heading\n';
      const result = insertComment(raw, 'Post', 'rename');
      expect(result.slice(0, result.indexOf('\n+++\n') + 5)).not.toContain('@comment');
      expect(parseComments(result).cleanMarkdown).toBe(raw);
    });

    it('handles a frontmatter-only document with no trailing newline', () => {
      const raw = '---\nname: stub\n---';
      const result = insertComment(raw, 'stub', 'flesh this out');
      expect(result.startsWith('---\nname: stub\n---\n')).toBe(true);
      // The marker can't share the closing fence's line, so the file gains a
      // final newline. Everything above it is untouched.
      expect(parseComments(result).cleanMarkdown).toBe(raw + '\n');
    });

    it('treats a mid-document --- as a thematic break, not frontmatter', () => {
      const raw = '# Title\n\nIntro text.\n\n---\n\nMore text.\n';
      const result = insertComment(raw, 'More text', 'expand');
      // No relocation: the marker sits inline immediately before the anchor.
      expect(result).toMatch(/@comment.*-->More text/);
      expect(parseComments(result).cleanMarkdown).toBe(raw);
    });
  });

  describe('two no-context comments on the same anchor', () => {
    it('resolve to the same occurrence, so sharing one highlight is correct', () => {
      // Agents over MCP pass no hint offset, so insertComment takes the first
      // match. Two such comments therefore refer to the SAME `false`, not to
      // one field each, and downstream merging them onto a single highlight is
      // right. Recorded because it looks like the offset-collapse bug and
      // isn't: the cure would be for the agent to pass context, which the MCP
      // route already forwards.
      const doc = '# Config\n\n```yaml\ndraft: false\narchived: false\n```\n';
      let raw = insertComment(doc, 'false', 'first', 'Agent');
      raw = insertComment(raw, 'false', 'second', 'Agent');
      const { comments, cleanMarkdown } = parseComments(raw);
      expect(comments).toHaveLength(2);
      const firstFalse = cleanMarkdown.indexOf('false');
      for (const c of comments) {
        expect(cleanMarkdown.startsWith('false', firstFalse)).toBe(true);
        expect(c.contextBefore).toBeUndefined();
      }
    });

    it('stay distinct when the agent does supply context', () => {
      const doc = '# Config\n\n```yaml\ndraft: false\narchived: false\n```\n';
      let raw = insertComment(doc, 'false', 'first', 'Agent', 'draft: ', '\narchived');
      raw = insertComment(raw, 'false', 'second', 'Agent', 'archived: ', '\n```');
      const { comments } = parseComments(raw);
      const keyOf = (c: (typeof comments)[number]) =>
        [c.cleanOffset, c.anchor, c.contextBefore ?? '', c.contextAfter ?? ''].join('|');
      expect(keyOf(comments[0])).not.toBe(keyOf(comments[1]));
    });
  });

  describe('inside HTML comments', () => {
    it('places the marker before a block-level comment, not nested inside it', () => {
      const raw = '# Notes\n\n<!-- TODO: decide on the retry loop -->\n\nBody.\n';
      const result = insertComment(raw, 'decide on the retry loop', 'why?');
      expect(result).toContain('<!-- TODO: decide on the retry loop -->');
      expect(result).not.toMatch(/<!-- TODO: <!--/);
      const parsed = parseComments(result);
      expect(parsed.comments).toHaveLength(1);
      expect(parsed.cleanMarkdown).toBe(raw);
    });

    it('gives a block-level comment marker its own line', () => {
      const raw = '# Notes\n\n<!-- TODO: decide on the retry loop -->\n\nBody.\n';
      const result = insertComment(raw, 'decide on the retry loop', 'why?');
      const markerLine = result.split('\n').find((l) => l.includes('@comment'));
      expect(markerLine).not.toContain('TODO');
    });

    it('keeps an inline comment inline', () => {
      const raw = 'Text before <!-- inline note --> text after.\n';
      const result = insertComment(raw, 'inline note', 'clarify');
      expect(result).not.toMatch(/<!-- <!--/);
      // The paragraph must stay on one line, with no newline injected mid-sentence.
      expect(result.split('\n')[0]).toContain('text after.');
      expect(parseComments(result).cleanMarkdown).toBe(raw);
    });

    it('keeps the anchor verbatim when it resolves inside a comment body', () => {
      // The rendered view emits the comment body byte-identical (AGENTS.md,
      // "HTML comments"), so what the DOM hands insertComment is source text.
      // Relocating the MARKER out of the block must not touch the ANCHOR: the
      // anchor is what highlighting, orphan detection and agent handoff all
      // search for, and a rewritten one matches nothing and fails silently.
      const anchor = 'retry loop & <timeout> "budget"';
      const raw = `# Notes\n\n<!-- TODO: ${anchor} -->\n\nBody.\n`;
      const result = insertComment(raw, anchor, 'why?');
      const [comment] = parseComments(result).comments;
      expect(comment.anchor).toBe(anchor);
      expect(parseComments(result).cleanMarkdown).toBe(raw);
    });

    it('preserves contextBefore/contextAfter through relocation', () => {
      // Context describes where the ANCHOR sits, not where the marker landed.
      // Relocation moves only the marker, so a round trip that rewrote context
      // to match the new position would disambiguate onto the wrong copy.
      const raw = '# T\n\n<!-- first: shared -->\n\n<!-- second: shared -->\n';
      const result = insertComment(raw, 'shared', 'note', 'Agent', 'second: ', ' -->');
      const [comment] = parseComments(result).comments;
      expect(comment.contextBefore).toBe('second: ');
      expect(comment.contextAfter).toBe(' -->');
      expect(parseComments(result).cleanMarkdown).toBe(raw);
    });

    it('round-trips a second comment on a body that already carries one', () => {
      // The select -> comment -> reload -> select -> comment path. The first
      // marker sits on its own line before the block; the second must resolve
      // against the reparsed clean text and land beside it, not inside the
      // block and not inside the first marker.
      const raw = '# T\n\n<!-- TODO: decide the retry loop -->\n\nBody.\n';
      const once = insertComment(raw, 'decide the retry loop', 'why?');
      expect(parseComments(once).cleanMarkdown).toBe(raw);

      const twice = insertComment(once, 'decide the retry loop', 'second pass');
      const parsed = parseComments(twice);
      expect(parsed.comments).toHaveLength(2);
      expect(parsed.cleanMarkdown).toBe(raw);
      expect(twice).not.toMatch(/<!-- TODO: <!--/);
      expect(twice).not.toMatch(/@comment[^>]*@comment/);
    });

    it('does not nest inside an UNCLOSED html comment', () => {
      // Every HTML parser reads an unclosed comment as running to EOF. A
      // marker placed inside would close it early with its own `-->` and spill
      // the remainder as visible text.
      const raw = '# T\n\n<!-- TODO: decide the retry loop\n\nBody.\n';
      const result = insertComment(raw, 'decide the retry loop', 'why?');
      expect(result).not.toMatch(/<!-- TODO: <!--/);
      expect(parseComments(result).comments).toHaveLength(1);
    });

    it('does not nest inside an UNCLOSED fence', () => {
      // The container the scanner could not see. It pushes a range only on
      // finding a CLOSING fence, so a fence with none protected nothing and the
      // marker went into the user's code as
      // `const secret = <!-- @comment{...} -->computeToken()`. Every renderer
      // reads an unclosed fence as running to the end of the document.
      const raw = '# T\n\nIntro.\n\n```js\nconst secret = computeToken();\nrun(secret);\n';
      const result = insertComment(raw, 'computeToken', 'why?');

      expect(result.slice(result.indexOf('```js'))).not.toContain('@comment');
      expect(parseComments(result).comments).toHaveLength(1);
      expect(parseComments(result).cleanMarkdown).toBe(raw);
    });

    it('still READS a marker written after an unclosed fence', () => {
      // The asymmetry, pinned. Placement treats an unclosed fence as running to
      // EOF; detection deliberately does not, and must not: teaching it would
      // make every marker below such a fence disappear from documents that
      // already contain them. Protecting more than detection sees is the safe
      // direction, because it can only push a marker OUT into text detection
      // does read.
      const existing =
        '# T\n\n```js\ncode();\n\n<!-- @comment{"id":"e1","anchor":"After","text":"n","author":"A"} -->After\n';

      expect(parseComments(existing).comments).toHaveLength(1);
      expect(parseComments(existing).comments[0].id).toBe('e1');
    });

    it('does not let a fence line inside frontmatter mis-pair the real fences', () => {
      // `  ```" in a YAML block scalar used to open a range that the real
      // ```js line closed. Everything between them counted as code and the
      // real block did not, so a body comment was hoisted out of its paragraph
      // and then skipped on the way back in: written to disk, parsed as zero
      // comments, marker text stranded in the document.
      const raw =
        '---\ncode: |\n  ```\n---\n\nPara one.\n\nPara two.\n\n```js\nconst x = 1;\n```\n';
      const result = insertComment(raw, 'Para two.', 'note');
      const parsed = parseComments(result);
      expect(parsed.comments).toHaveLength(1);
      expect(parsed.cleanMarkdown).toBe(raw);
      expect(result).toMatch(/@comment.*-->Para two\./);
    });

    it('still relocates a comment on code inside the real fence of that document', () => {
      const raw = '---\ncode: |\n  ```\n---\n\nPara one.\n\n```js\nconst x = 1;\n```\n';
      const result = insertComment(raw, 'const x = 1;', 'note');
      expect(result).not.toMatch(/```js\n<!-- @comment/);
      expect(parseComments(result).comments).toHaveLength(1);
    });

    it('keeps a marker out of frontmatter that contains an unclosed <!--', () => {
      // The container passes run in sequence over one mutable offset. An
      // unclosed `<!--` in a YAML value would otherwise open a protected range
      // reaching EOF, and the HTML pass would drag the offset back INTO the
      // frontmatter that the frontmatter pass had just moved it out of.
      const raw = '---\nnote: <!-- unclosed\ntitle: Spec\n---\n\n# Body\n\nSome body text.\n';
      const result = insertComment(raw, 'unclosed', 'why?');
      const fenceEnd = result.indexOf('\n---\n') + '\n---\n'.length;
      expect(result.slice(0, fenceEnd)).not.toContain('@comment');
      expect(result.startsWith('---\nnote: <!-- unclosed\ntitle: Spec\n---\n')).toBe(true);
      expect(parseComments(result).comments).toHaveLength(1);
    });

    it('treats a <!-- inside a code fence as sample text, not a comment', () => {
      // Otherwise an unclosed `<!--` in a code sample would mark the entire
      // rest of the document as protected.
      const raw = '# T\n\n```html\n<!-- sample\n```\n\nReal body text here.\n';
      const result = insertComment(raw, 'Real body text', 'note');
      const parsed = parseComments(result);
      expect(parsed.comments).toHaveLength(1);
      expect(parsed.cleanMarkdown).toBe(raw);
      // The marker belongs next to its anchor, not hoisted to the stray `<!--`.
      expect(result).toMatch(/@comment.*-->Real body text/);
    });

    it('does not nest inside a malformed @comment marker left in the document', () => {
      const raw = '# H\n\n<!-- @comment{"id":"x","text":"unclosed -->\n\nbody\n';
      const result = insertComment(raw, 'unclosed', 'broken marker');
      expect(result).not.toMatch(/<!-- @comment\{"id":"x","text":"<!--/);
      expect(parseComments(result).comments).toHaveLength(1);
    });
  });

  it('preserves fence when code block is at document start', () => {
    const raw = '```js\nconst x = 1;\n```\n\nEnd.';
    const result = insertComment(raw, 'const x = 1;', 'refactor');
    // Fence must be at line start (possibly after a marker line)
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
    // The code block should still render correctly
    const fenceMatch = result.match(/^```js$/m);
    expect(fenceMatch).toBeTruthy();
  });

  it('preserves fence when adding second comment on duplicate text inside code block', () => {
    // Simulates the user's scenario: "user account" appears both outside and
    // inside a mermaid code block. First comment is on the outside occurrence,
    // second comment targets the code block occurrence.
    const outsideText = 'System creates user account and assigns the User Type.';
    const mermaidBlock = '```mermaid\ngraph TD\n    A[creates user account] --> B\n```';
    const raw = `${outsideText}\n\n${mermaidBlock}\n\nEnd.`;

    // First comment on the outside "user account"
    let result = insertComment(raw, 'user account', 'first comment');
    // Second comment targeting code block "user account"
    const { plain } = stripInlineFormatting(parseComments(result).cleanMarkdown);
    const secondOcc = plain.indexOf('user account', plain.indexOf('user account') + 1);
    result = insertComment(
      result,
      'user account',
      'second comment',
      'User',
      undefined,
      undefined,
      secondOcc,
    );

    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(2);
    // The mermaid fence must still be at line start
    const fenceMatch = result.match(/^```mermaid$/m);
    expect(fenceMatch).toBeTruthy();
    // Neither marker should be inside the code block
    const codeBlockMatch = result.match(/```mermaid\n[\s\S]*?```/);
    expect(codeBlockMatch).toBeTruthy();
    expect(codeBlockMatch![0]).not.toContain('@comment');
  });

  it('handles anchor that appears both in and outside a code block with hintOffset', () => {
    const raw = 'hello world\n\n```\nhello world\n```';
    // hintOffset pointing to the code block occurrence (past the first "hello world")
    const { plain } = stripInlineFormatting(parseComments(raw).cleanMarkdown);
    const secondOccurrence = plain.indexOf('hello world', plain.indexOf('hello world') + 1);
    const result = insertComment(
      raw,
      'hello world',
      'inside code',
      'User',
      undefined,
      undefined,
      secondOccurrence,
    );
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
    // Marker should be placed before the code block, not inside it
    const codeBlockMatch = result.match(/```\n[\s\S]*?```/);
    expect(codeBlockMatch![0]).not.toContain('@comment');
  });

  it('does not interfere with comments on text outside code blocks', () => {
    const raw = 'Normal text\n\n```\ncode\n```\n\nMore text';
    const result = insertComment(raw, 'Normal text', 'edit this');
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
    // Marker should be before "Normal text", not near the code block
    expect(result.indexOf('@comment')).toBeLessThan(result.indexOf('Normal text'));
  });

  it('handles multiple code blocks in the same document', () => {
    const raw = '```\nfirst\n```\n\nMiddle\n\n```\nsecond\n```';
    const result = insertComment(raw, 'second', 'check this');
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
    // Marker should be before the second code block
    const markerIdx = result.indexOf('@comment');
    const secondFenceIdx = result.indexOf('```', result.indexOf('```\n\nMiddle') + 1);
    expect(markerIdx).toBeLessThanOrEqual(secondFenceIdx);
    // First code block should be untouched
    expect(result.slice(0, result.indexOf('\n\nMiddle'))).not.toContain('@comment');
  });
});

describe('comment text containing -->', () => {
  it('round-trips comment text with --> without breaking the marker', () => {
    const raw = 'Some text here';
    const result = insertComment(raw, 'text', 'Use <!-- summary{} --> for this');
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
    expect(parsed.comments[0].text).toBe('Use <!-- summary{} --> for this');
    expect(parsed.cleanMarkdown).toBe('Some text here');
  });

  it('handles multiple --> occurrences in comment text', () => {
    const raw = 'Hello world';
    const result = insertComment(raw, 'world', 'a --> b --> c');
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
    expect(parsed.comments[0].text).toBe('a --> b --> c');
  });

  it('handles --> in anchor text', () => {
    const raw = 'Use --> to indicate flow';
    const result = insertComment(raw, '--> to indicate', 'clarify arrow');
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
    expect(parsed.comments[0].anchor).toBe('--> to indicate');
  });

  it('handles } --> pattern that could trick the regex', () => {
    const raw = 'Some text here';
    const result = insertComment(raw, 'text', 'see <!-- @comment{fake} --> above');
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
    expect(parsed.comments[0].text).toBe('see <!-- @comment{fake} --> above');
    expect(parsed.cleanMarkdown).toBe('Some text here');
  });

  it('serializes --> as unicode escape in the marker', () => {
    const comment: MdComment = {
      id: 'test',
      anchor: 'text',
      text: 'has --> in it',
      author: 'User',
      timestamp: '2024-01-01T00:00:00.000Z',
    };
    const serialized = serializeComment(comment);
    expect(serialized).not.toContain('"has -->');
    expect(serialized).toContain('--\\u003e');
  });
});

describe('pickBestOccurrence', () => {
  it('returns the only occurrence when there is just one', () => {
    expect(pickBestOccurrence('hello world', [6], 'world', 6)).toBe(6);
  });

  it('falls back to nearest hintOffset when no context is provided', () => {
    // "foo" at 0, 8, 16; hintOffset=15 → pick 16
    expect(pickBestOccurrence('foo bar foo bar foo', [0, 8, 16], 'foo', 15)).toBe(16);
  });

  it('uses context to pick correct occurrence even when hintOffset is wrong', () => {
    const plain = 'alpha foo beta gamma foo delta';
    // "foo" at 6 and 21. Suppose hintOffset is wrong (say 5, closer to 1st "foo")
    // but context uniquely identifies the 2nd "foo"
    const result = pickBestOccurrence(plain, [6, 21], 'foo', 5, 'gamma ', ' delta');
    expect(result).toBe(21);
  });

  it('uses context to pick correct occurrence with many duplicates', () => {
    const plain = 'x foo y foo z foo w';
    // "foo" at 2, 8, 14. Context identifies 2nd one.
    const result = pickBestOccurrence(plain, [2, 8, 14], 'foo', 0, 'y ', ' z');
    expect(result).toBe(8);
  });

  it('handles whitespace-normalized context matching (blank line drift)', () => {
    // Plain text has \n\n between paragraphs (markdown), DOM has \n (rendered HTML).
    // The whitespace normalization in pickBestOccurrence should handle this drift.
    const plain = 'alpha foo beta\n\ngamma\n\ndelta foo epsilon';
    // "foo" at positions 6 and 29
    // In DOM text, 2nd "foo" would be preceded by "delta " (same after normalization)
    const result = pickBestOccurrence(
      plain,
      [6, 29],
      'foo',
      5, // hintOffset=5 is closer to 1st foo
      'delta ', // contextBefore from DOM (uniquely identifies 2nd occurrence)
      ' epsilon', // contextAfter
    );
    // Should pick 2nd "foo" despite wrong hintOffset, thanks to context matching
    expect(result).toBe(29);
  });

  it('uses hintOffset as tiebreaker when context scores are equal', () => {
    // Identical surrounding context — context can't disambiguate
    const plain = 'x foo y x foo y';
    const result = pickBestOccurrence(plain, [2, 10], 'foo', 9, 'x ', ' y');
    // Both have identical context ("x " before, " y" after), so hintOffset breaks tie
    expect(result).toBe(10);
  });

  it('handles empty context strings gracefully', () => {
    const plain = 'foo bar foo';
    const result = pickBestOccurrence(plain, [0, 8], 'foo', 7, '', '');
    // Empty context → fall back to hintOffset
    expect(result).toBe(8);
  });

  it('disambiguates duplicates inside table cells when DOM textContent omits cell separators', () => {
    // Reproduces a real bug: when an anchor (e.g. `duration_seconds`) appears
    // in two table rows, the DOM textContent concatenates table cells WITHOUT
    // separators ("...beginsbuild_completedMUST...") while the markdown
    // plaintext keeps `|` and spaces between cells. Whitespace-only normalization
    // can't bridge the gap, so previous logic scored every occurrence as 0
    // and fell back to a hintOffset distance comparison that picked the wrong
    // duplicate (since DOM offsets and plaintext offsets diverge in tables).
    const plain =
      '| Event | Priority | Properties | Trigger |\n' +
      '|---|---|---|---|\n' +
      '| onboarding_completed | MUST | duration_seconds, solution_ids | Continue from final step |\n' +
      '\n' +
      '## 3. Build phase\n' +
      '\n' +
      '| Event | Priority | Properties | Trigger |\n' +
      '|---|---|---|---|\n' +
      '| build_started | MUST | solution_count, solution_ids | Build animation begins |\n' +
      '| build_completed | MUST | duration_seconds | Animation hits 100% |\n' +
      '| setup_started | MUST | entry_solution_id | Start setup clicked |\n';
    const occA = plain.indexOf('duration_seconds');
    const occB = plain.indexOf('duration_seconds', occA + 1);
    // Hint offset: in DOM textContent space the section-3 occurrence is much
    // closer to the section-2 plaintext position than the section-3 plaintext
    // position because table pipes/spaces inflate plaintext offsets.
    const wrongHint = occA + 30;
    const result = pickBestOccurrence(
      plain,
      [occA, occB],
      'duration_seconds',
      wrongHint,
      // contextBefore from DOM (cells concatenated with no separators)
      'uild animation beginsbuild_completedMUST',
      // contextAfter from DOM
      'Animation hits 100%setup_startedMUSTentr',
    );
    expect(result).toBe(occB);
  });
});

describe('context-based disambiguation in insertComment', () => {
  it('uses context to pick correct duplicate when hintOffset has drift', () => {
    // Document with a link that causes offset drift between DOM and plain text.
    // "foo" appears twice. The link adds chars to plain text that aren't in DOM text.
    const raw = 'See [details](https://example.com/long-url) for foo info.\n\nAnother foo here.';
    // In DOM text: "See details for foo info.\n\nAnother foo here." (no link syntax)
    // hintOffset from DOM for 2nd "foo" ≈ 35 (in DOM text)
    // But in plain text (with link stripping), 2nd "foo" is also around 35
    // Without link stripping, 2nd "foo" would be at ~65 (much further from hintOffset=35)
    // Context uniquely identifies the 2nd "foo" regardless
    const result = insertComment(
      raw,
      'foo',
      'check this',
      'User',
      'Another ', // contextBefore (from DOM, last few chars before 2nd "foo")
      ' here.', // contextAfter
      35, // hintOffset in DOM space (may not match plain space exactly)
    );
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
    // The marker should be before the SECOND "foo" (in "Another foo here")
    const markerIdx = result.indexOf('<!-- @comment');
    const textBefore = result.slice(0, markerIdx);
    expect(textBefore).toContain('Another ');
    expect(textBefore).not.toContain('<!-- @comment');
  });

  it('uses context to pick correct duplicate across multiple paragraphs', () => {
    const raw =
      'First paragraph with target word.\n\nSecond paragraph.\n\nThird paragraph with target word.';
    // User selected "target" in the third paragraph
    const result = insertComment(
      raw,
      'target',
      'fix',
      'User',
      'with ', // contextBefore
      ' word.', // contextAfter
      70, // hintOffset (approximate, may have drift)
    );
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
    // Both "target" have "with " before and " word." after — identical local context!
    // So hintOffset breaks the tie. With hintOffset=70 (closer to 2nd occurrence):
    const markerIdx = result.indexOf('<!-- @comment');
    const textBefore = result.slice(0, markerIdx);
    expect(textBefore).toContain('Third paragraph with ');
  });

  it('context disambiguates when surrounding text differs', () => {
    // "the cat" appears at offsets 0 (as "The cat") and 38 (as "the cat")
    // But the clean text search is case-sensitive, so "the cat" only matches at 38
    // Let's use a proper duplicate:
    const raw2 = 'the cat sat on the mat.\nthe dog saw the cat run.';
    const result = insertComment(
      raw2,
      'the cat',
      'which one',
      'User',
      'saw ', // contextBefore: chars before 2nd "the cat"
      ' run.', // contextAfter
      39,
    );
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
    const markerIdx = result.indexOf('<!-- @comment');
    const textBefore = result.slice(0, markerIdx);
    expect(textBefore).toBe('the cat sat on the mat.\nthe dog saw ');
  });

  it('still works when only contextBefore is available', () => {
    const raw = 'start foo end\nstart foo end';
    const result = insertComment(
      raw,
      'foo',
      'note',
      'User',
      '\nstart ', // contextBefore identifies 2nd occurrence (has newline prefix)
      undefined,
      15,
    );
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
    const markerIdx = result.indexOf('<!-- @comment');
    const textBefore = result.slice(0, markerIdx);
    expect(textBefore).toBe('start foo end\nstart ');
  });

  it('still works when only contextAfter is available', () => {
    const raw = 'foo alpha\nfoo beta';
    const result = insertComment(
      raw,
      'foo',
      'note',
      'User',
      undefined,
      ' beta', // contextAfter identifies 2nd occurrence
      10,
    );
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
    const markerIdx = result.indexOf('<!-- @comment');
    const textBefore = result.slice(0, markerIdx);
    expect(textBefore).toBe('foo alpha\n');
  });
});

describe('stripInlineFormatting with links and images', () => {
  it('strips link syntax, keeping only text', () => {
    const md = 'See [click here](https://example.com) for details';
    const { plain } = stripInlineFormatting(md);
    expect(plain).toBe('See click here for details');
    expect(plain).not.toContain('[');
    expect(plain).not.toContain('](');
    expect(plain).not.toContain('example.com');
  });

  it('strips image syntax entirely', () => {
    const md = 'Before ![alt text](image.png) after';
    const { plain } = stripInlineFormatting(md);
    expect(plain).toBe('Before  after');
    expect(plain).not.toContain('alt text');
    expect(plain).not.toContain('image.png');
  });

  it('handles multiple links', () => {
    const md = '[a](u1) and [b](u2) and [c](u3)';
    const { plain } = stripInlineFormatting(md);
    expect(plain).toBe('a and b and c');
  });

  it('handles link with formatting inside', () => {
    const md = 'See [**bold link**](url) here';
    const { plain } = stripInlineFormatting(md);
    expect(plain).toBe('See bold link here');
  });

  it('maps link text offsets back correctly', () => {
    const md = 'before [link text](url) after';
    const { plain, toCleanOffset } = stripInlineFormatting(md);
    const linkIdx = plain.indexOf('link text');
    expect(linkIdx).toBeGreaterThan(-1);
    // "link text" in clean markdown is at position 8 (after "before [")
    const cleanOff = toCleanOffset(linkIdx);
    expect(md.slice(cleanOff, cleanOff + 9)).toBe('link text');
  });

  it('maps offsets correctly after image removal', () => {
    const md = 'before ![img](url) after';
    const { plain, toCleanOffset } = stripInlineFormatting(md);
    const afterIdx = plain.indexOf('after');
    expect(afterIdx).toBeGreaterThan(-1);
    const cleanOff = toCleanOffset(afterIdx);
    expect(md.slice(cleanOff, cleanOff + 5)).toBe('after');
  });

  it('does not strip brackets that are not links', () => {
    const md = 'array[0] is valid';
    const { plain } = stripInlineFormatting(md);
    // [0] is not followed by (...), so it stays as-is
    expect(plain).toBe('array[0] is valid');
  });

  it('handles link at start of document', () => {
    const md = '[first](url) rest';
    const { plain } = stripInlineFormatting(md);
    expect(plain).toBe('first rest');
  });

  it('handles link at end of document', () => {
    const md = 'start [last](url)';
    const { plain } = stripInlineFormatting(md);
    expect(plain).toBe('start last');
  });

  it('handles image next to link', () => {
    const md = '![img](pic.png)[link](url)';
    const { plain } = stripInlineFormatting(md);
    expect(plain).toBe('link');
  });

  it('preserves links inside fenced code blocks', () => {
    const md = '```\n[not a link](url)\n```';
    const { plain } = stripInlineFormatting(md);
    // Inside code blocks, content is preserved as-is
    expect(plain).toContain('[not a link](url)');
  });

  it('toPlainOffset handles link-adjusted positions', () => {
    const md = 'aa [link](url) bb';
    const { toPlainOffset } = stripInlineFormatting(md);
    // "bb" is at clean offset 15 (after "aa [link](url) ")
    // In plain text, it's at offset 8 (after "aa link " = 8 chars)
    const plainOff = toPlainOffset(15);
    expect(plainOff).toBe(8);
  });
});

describe('insertComment with links causing offset drift', () => {
  it('places marker correctly when links shift offsets', () => {
    // Without link stripping, "foo" positions in plain text would be wrong
    // because [text](url) keeps the full syntax. With link stripping,
    // the plain text more closely matches DOM textContent.
    const raw = '[intro](url1) has foo. Then [outro](url2) has foo too.';
    // In DOM text: "intro has foo. Then outro has foo too."
    // User selects 2nd "foo" — hintOffset in DOM is ~33
    const result = insertComment(
      raw,
      'foo',
      'second',
      'User',
      'has ', // contextBefore
      ' too.', // contextAfter
      33,
    );
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
    const markerIdx = result.indexOf('<!-- @comment');
    const textBefore = result.slice(0, markerIdx);
    expect(textBefore).toContain('has ');
    expect(textBefore).toContain('[outro]');
  });

  it('handles document with many links and duplicate text', () => {
    const raw = [
      '# [Project](url1) Overview',
      '',
      'The [system](url2) has a key component.',
      '',
      '## [Details](url3) Section',
      '',
      'The [framework](url4) has a key component.',
    ].join('\n');
    // "key" appears twice. User selects 2nd one.
    // Context: "has a " before, " component" after
    const result = insertComment(
      raw,
      'key',
      'review',
      'User',
      'has a ',
      ' component.',
      80, // approximate DOM offset
    );
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
    const markerIdx = result.indexOf('<!-- @comment');
    const textBefore = result.slice(0, markerIdx);
    // Should be in the second paragraph (after "Details Section")
    expect(textBefore).toContain('[framework]');
  });
});

describe('resolveComment', () => {
  it('sets resolved and status on a comment', () => {
    const raw = `${marker({ id: 'c1', anchor: 'hello' })}hello world`;
    const result = resolveComment(raw, 'c1');
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
    expect(parsed.comments[0].resolved).toBe(true);
    expect(parsed.comments[0].status).toBe('resolved');
    expect(parsed.cleanMarkdown).toBe('hello world');
  });

  it('does not modify other comments', () => {
    const raw =
      `${marker({ id: 'c1', anchor: 'hello' })}hello ` +
      `${marker({ id: 'c2', anchor: 'world' })}world`;
    const result = resolveComment(raw, 'c1');
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(2);
    expect(parsed.comments[0].resolved).toBe(true);
    expect(parsed.comments[1].resolved).toBeUndefined();
  });

  it('is idempotent — resolving an already resolved comment keeps it resolved', () => {
    const raw = `${marker({ id: 'c1', anchor: 'hi', resolved: true, status: 'resolved' })}hi`;
    const result = resolveComment(raw, 'c1');
    const parsed = parseComments(result);
    expect(parsed.comments[0].resolved).toBe(true);
    expect(parsed.comments[0].status).toBe('resolved');
  });
});

describe('unresolveComment', () => {
  it('sets resolved to false and status to open', () => {
    const raw = `${marker({ id: 'c1', anchor: 'hello', resolved: true, status: 'resolved' })}hello world`;
    const result = unresolveComment(raw, 'c1');
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
    expect(parsed.comments[0].resolved).toBe(false);
    expect(parsed.comments[0].status).toBe('open');
  });

  it('round-trips: resolve then unresolve restores open state', () => {
    const raw = `${marker({ id: 'c1', anchor: 'hello' })}hello world`;
    const resolved = resolveComment(raw, 'c1');
    const unresolved = unresolveComment(resolved, 'c1');
    const parsed = parseComments(unresolved);
    expect(parsed.comments[0].resolved).toBe(false);
    expect(parsed.comments[0].status).toBe('open');
  });
});

describe('removeAllComments', () => {
  it('removes all comment markers, leaving clean content', () => {
    const raw =
      `${marker({ id: 'c1', anchor: 'hello' })}hello ` +
      `${marker({ id: 'c2', anchor: 'world' })}world`;
    const result = removeAllComments(raw);
    expect(result).toBe('hello world');
    expect(result).not.toContain('<!-- @comment');
  });

  it('returns unchanged text when there are no comments', () => {
    const raw = '# Hello\n\nSome text';
    expect(removeAllComments(raw)).toBe(raw);
  });

  it('handles a single comment', () => {
    const raw = `${marker({ id: 'c1', anchor: 'test' })}test content`;
    const result = removeAllComments(raw);
    expect(result).toBe('test content');
  });

  it('keeps comment-looking examples inside fenced code blocks', () => {
    const codeExample =
      '<!-- @comment{"id":"example","anchor":"demo","text":"example","author":"Doc","timestamp":"2024-01-01T00:00:00.000Z"} -->demo';
    const raw = `\`\`\`md\n${codeExample}\n\`\`\`\n${marker({ id: 'c1', anchor: 'live' })}live comment`;
    const result = removeAllComments(raw);
    expect(result).toContain(codeExample);
    expect(result).toContain('```md');
    expect(result).not.toContain('"id":"c1"');
  });
});

describe('resolveAllComments', () => {
  it('resolves all open comments', () => {
    const raw =
      `${marker({ id: 'c1', anchor: 'hello' })}hello ` +
      `${marker({ id: 'c2', anchor: 'world' })}world`;
    const result = resolveAllComments(raw);
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(2);
    expect(parsed.comments[0].resolved).toBe(true);
    expect(parsed.comments[0].status).toBe('resolved');
    expect(parsed.comments[1].resolved).toBe(true);
    expect(parsed.comments[1].status).toBe('resolved');
  });

  it('does not double-resolve already resolved comments', () => {
    const raw = `${marker({ id: 'c1', anchor: 'hi', resolved: true, status: 'resolved' })}hi`;
    const result = resolveAllComments(raw);
    const parsed = parseComments(result);
    expect(parsed.comments[0].resolved).toBe(true);
  });

  it('preserves clean markdown content', () => {
    const raw = `${marker({ id: 'c1', anchor: 'hello' })}hello world`;
    const result = resolveAllComments(raw);
    const parsed = parseComments(result);
    expect(parsed.cleanMarkdown).toBe('hello world');
  });

  it('ignores comment-looking examples inside fenced code blocks', () => {
    const codeExample =
      '<!-- @comment{"id":"example","anchor":"demo","text":"example","author":"Doc","timestamp":"2024-01-01T00:00:00.000Z"} -->demo';
    const raw = `\`\`\`md\n${codeExample}\n\`\`\`\n${marker({ id: 'c1', anchor: 'hello' })}hello`;
    const result = resolveAllComments(raw);
    expect(result).toContain(codeExample);
    const parsed = parseComments(result);
    expect(parsed.comments[0].status).toBe('resolved');
  });
});

describe('removeResolvedComments', () => {
  it('removes only resolved comments', () => {
    const raw =
      `${marker({ id: 'c1', anchor: 'hello', resolved: true, status: 'resolved' })}hello ` +
      `${marker({ id: 'c2', anchor: 'world' })}world`;
    const result = removeResolvedComments(raw);
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
    expect(parsed.comments[0].id).toBe('c2');
    expect(parsed.cleanMarkdown).toBe('hello world');
  });

  it('does nothing when there are no resolved comments', () => {
    const raw = `${marker({ id: 'c1', anchor: 'hello' })}hello world`;
    const result = removeResolvedComments(raw);
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
  });

  it('removes all comments when all are resolved', () => {
    const raw =
      `${marker({ id: 'c1', anchor: 'a', resolved: true, status: 'resolved' })}a ` +
      `${marker({ id: 'c2', anchor: 'b', resolved: true, status: 'resolved' })}b`;
    const result = removeResolvedComments(raw);
    expect(result).toBe('a b');
    expect(result).not.toContain('<!-- @comment');
  });

  it('treats status-only resolved comments as resolved', () => {
    const raw =
      `${marker({ id: 'c1', anchor: 'hello', status: 'resolved' })}hello ` +
      `${marker({ id: 'c2', anchor: 'world' })}world`;
    const result = removeResolvedComments(raw);
    const parsed = parseComments(result);
    expect(parsed.comments).toHaveLength(1);
    expect(parsed.comments[0].id).toBe('c2');
    expect(parsed.cleanMarkdown).toBe('hello world');
  });
});

describe('isInsideCodeBlock boundary', () => {
  it('comment marker immediately after closing fence is NOT inside code block', () => {
    const raw = '```\ncode\n```\n' + `${marker({ id: 'c1', anchor: 'after' })}after the fence`;
    const parsed = parseComments(raw);
    expect(parsed.comments).toHaveLength(1);
    expect(parsed.comments[0].id).toBe('c1');
    expect(parsed.cleanMarkdown).toBe('```\ncode\n```\nafter the fence');
  });

  it('comment marker inside code block is ignored', () => {
    const raw = '```\n' + `${marker({ id: 'c1', anchor: 'inside' })}inside\n` + '```\nafter';
    const parsed = parseComments(raw);
    expect(parsed.comments).toHaveLength(0);
  });
});

describe('cleanToRawOffset multi-marker', () => {
  it('maps offsets correctly with multiple markers', () => {
    const m1 = marker({ id: 'c1', anchor: 'hello' });
    const m2 = marker({ id: 'c2', anchor: 'world' });
    const raw = `${m1}hello ${m2}world end`;
    const parsed = parseComments(raw);
    expect(parsed.comments).toHaveLength(2);
    // Clean text is "hello world end"
    expect(parsed.cleanMarkdown).toBe('hello world end');
    // cleanOffset 0 → start of "hello" → rawOffset should be after m1
    expect(parsed.comments[0].cleanOffset).toBe(0);
    expect(parsed.comments[1].cleanOffset).toBe(6); // "hello " = 6 chars
  });

  it('maps offsets correctly with trailing marker', () => {
    const m1 = marker({ id: 'c1', anchor: 'end' });
    const raw = `Some text at the ${m1}end`;
    const parsed = parseComments(raw);
    expect(parsed.comments).toHaveLength(1);
    expect(parsed.cleanMarkdown).toBe('Some text at the end');
    expect(parsed.comments[0].cleanOffset).toBe(17); // "Some text at the " = 17
  });
});

describe('moveComment', () => {
  it('relocates a comment marker to the new anchor while preserving id, author, timestamp, and replies', () => {
    const raw = insertComment(
      'before old phrase after, then new phrase here',
      'old phrase',
      'note',
      'Dennis',
    );
    const { comments: before } = parseComments(raw);
    const commentId = before[0].id;
    const originalTimestamp = before[0].timestamp;

    const withReply = addReply(raw, commentId, 'first reply', 'Claude');

    const moved = moveComment(withReply, commentId, 'new phrase');

    const { comments: after, cleanMarkdown } = parseComments(moved);
    expect(after).toHaveLength(1);
    const c = after[0];
    expect(c.id).toBe(commentId);
    expect(c.anchor).toBe('new phrase');
    expect(c.author).toBe('Dennis');
    expect(c.timestamp).toBe(originalTimestamp);
    expect(c.text).toBe('note');
    expect(c.replies).toHaveLength(1);
    expect(c.replies![0].text).toBe('first reply');

    expect(cleanMarkdown.indexOf('new phrase')).toBe(c.cleanOffset);
    expect(cleanMarkdown).toContain('old phrase');
  });

  it('refreshes contextBefore and contextAfter from the new surroundings', () => {
    const raw = insertComment(
      'AAAAA old phrase BBBBB and later CCCCC new phrase DDDDD',
      'old phrase',
      'note',
      'Dennis',
      'AAAAA ',
      ' BBBBB',
    );
    const { comments: before } = parseComments(raw);
    const commentId = before[0].id;

    const moved = moveComment(raw, commentId, 'new phrase');

    const { comments: after } = parseComments(moved);
    expect(after[0].contextBefore).toContain('CCCCC');
    expect(after[0].contextAfter).toContain('DDDDD');
    expect(after[0].contextBefore).not.toContain('AAAAA');
  });

  it('preserves resolved status across the move', () => {
    const raw = insertComment('before old after, and new here', 'old', 'note');
    const { comments: before } = parseComments(raw);
    const commentId = before[0].id;
    const resolved = resolveComment(raw, commentId);

    const moved = moveComment(resolved, commentId, 'new');
    const { comments: after } = parseComments(moved);
    expect(after[0].status).toBe('resolved');
  });

  it('is a no-op when the comment id is not found', () => {
    const raw = insertComment('before old after', 'old', 'note');
    const moved = moveComment(raw, 'nonexistent-id', 'old');
    expect(moved).toBe(raw);
  });

  it('is a no-op when the new anchor is not present in the markdown', () => {
    const raw = insertComment('before old after', 'old', 'note');
    const { comments } = parseComments(raw);
    const commentId = comments[0].id;
    const moved = moveComment(raw, commentId, 'phrase that does not exist');
    expect(moved).toBe(raw);
  });

  it('preserves the legacy resolved boolean when status field is absent', () => {
    // Build a raw comment by hand that has `resolved: true` but no `status` —
    // simulates legacy data written before the status field existed.
    const raw = insertComment('before old after, and new here', 'old', 'note');
    const { comments } = parseComments(raw);
    const commentId = comments[0].id;

    // Manually patch the comment to the legacy shape via transformCommentMarkers.
    const legacy = transformCommentMarkers(raw, (c) => {
      if (c?.id !== commentId) return { type: 'keep' };
      const { status, ...rest } = c;
      void status;
      return { type: 'replace', comment: { ...rest, resolved: true } };
    });

    const moved = moveComment(legacy, commentId, 'new');
    const { comments: after } = parseComments(moved);
    expect(after[0].resolved).toBe(true);
    expect(getEffectiveStatus(after[0])).toBe('resolved');
  });

  it('uses hintOffset to disambiguate duplicate anchor occurrences', () => {
    const raw = insertComment('first foo then second foo in doc', 'first foo', 'note');
    const { comments } = parseComments(raw);
    const commentId = comments[0].id;

    // Move to "foo" with a hintOffset near the second occurrence.
    // "first foo then second " is 22 chars, so second "foo" starts at offset 22.
    const moved = moveComment(raw, commentId, 'foo', 22);

    const { comments: after } = parseComments(moved);
    expect(after[0].anchor).toBe('foo');
    // The marker should now be near the second occurrence, not the first.
    expect(after[0].cleanOffset).toBeGreaterThan(10);
  });

  it('preserves agentInitiated and sessionId when moving anchor', () => {
    // Insert an agent-initiated comment, then move it to a new anchor.
    const raw = 'First sentence here.\nSecond sentence here.\n';
    const withAgent = insertComment(
      raw,
      'First sentence',
      'q?',
      'Claude',
      undefined,
      undefined,
      undefined,
      'cid-1',
      { agentInitiated: true, sessionId: 'rev_xyz' },
    );
    const moved = moveComment(withAgent, 'cid-1', 'Second sentence');
    const { comments } = parseComments(moved);
    expect(comments).toHaveLength(1);
    expect(comments[0].id).toBe('cid-1');
    expect(comments[0].anchor).toBe('Second sentence');
    expect(comments[0].agentInitiated).toBe(true);
    expect(comments[0].sessionId).toBe('rev_xyz');
  });
});

describe('extractMermaidText — sequence diagrams', () => {
  const fence = (body: string) => '```mermaid\n' + body + '\n```\n';

  it('extracts participant aliases (with `as`) and bare participant names', () => {
    const md = fence(
      'sequenceDiagram\n' +
        '  participant U as User Browser\n' +
        '  participant Bus\n' +
        '  actor Admin as Site Admin\n',
    );
    const out = extractMermaidText(md);
    expect(out).toContain('User Browser');
    expect(out).toContain('Bus');
    expect(out).toContain('Site Admin');
  });

  it('extracts message text after the colon for various arrow styles', () => {
    const md = fence(
      'sequenceDiagram\n' +
        '  participant A\n' +
        '  participant B\n' +
        '  A->>B: POST /checkout\n' +
        '  B-->>A: cart contents\n' +
        '  A->B: ChargeCard(amount)\n' +
        '  B-->A: payment confirmed\n',
    );
    const out = extractMermaidText(md);
    expect(out).toContain('POST /checkout');
    expect(out).toContain('cart contents');
    expect(out).toContain('ChargeCard(amount)');
    expect(out).toContain('payment confirmed');
  });

  it('extracts text from sequence-diagram notes', () => {
    const md = fence(
      'sequenceDiagram\n' +
        '  participant A\n' +
        '  participant B\n' +
        '  Note over A,B: shared state\n' +
        '  Note left of A: client side\n',
    );
    const out = extractMermaidText(md);
    expect(out).toContain('shared state');
    expect(out).toContain('client side');
  });
});

describe('insertComment — extraFields', () => {
  it('attaches agentInitiated and sessionId when extraFields is provided', () => {
    const raw = 'Some text continues here.';
    const out = insertComment(
      raw,
      'Some text',
      'q?',
      'Claude',
      undefined,
      undefined,
      undefined,
      'fixed-id',
      { agentInitiated: true, sessionId: 'rev_xyz' },
    );
    const { comments } = parseComments(out);
    expect(comments).toHaveLength(1);
    expect(comments[0].author).toBe('Claude');
    expect(comments[0].agentInitiated).toBe(true);
    expect(comments[0].sessionId).toBe('rev_xyz');
  });

  it('omits the new fields when extraFields is absent', () => {
    const raw = 'Some text continues here.';
    const out = insertComment(raw, 'Some text', 'hi', 'User');
    const { comments } = parseComments(out);
    expect(comments[0].agentInitiated).toBeUndefined();
    expect(comments[0].sessionId).toBeUndefined();
  });
});

describe('inline code spans (#123)', () => {
  const at = (raw: string, anchor: string, hint?: number) =>
    insertComment(raw, anchor, 'why?', 'A', undefined, undefined, hint, 'ID1');
  const shape = (raw: string) => raw.replace(/<!-- @comment\{.*?\} -->/gs, '[M]');

  describe('writing', () => {
    it('puts a marker for code text in front of the backticks, not inside', () => {
      const raw = 'Call `computeToken` first.\n';
      const result = at(raw, 'computeToken');
      expect(shape(result)).toBe('Call [M]`computeToken` first.\n');
      const parsed = parseComments(result);
      expect(parsed.comments.map((c) => c.id)).toEqual(['ID1']);
      expect(parsed.cleanMarkdown).toBe(raw);
      expect(detectMissingAnchors(parsed.cleanMarkdown, parsed.comments).size).toBe(0);
    });

    it("handles the issue's example, an HTML comment written as code", () => {
      const raw = 'The form `<!-- plain -->` is ordinary.\n';
      const result = at(raw, '<!-- plain -->');
      expect(shape(result)).toBe('The form [M]`<!-- plain -->` is ordinary.\n');
      expect(parseComments(result).cleanMarkdown).toBe(raw);
    });

    it('places correctly in a file that starts with a byte-order mark', () => {
      const raw = '\uFEFFcall `foobar` here.\n';
      expect(shape(at(raw, 'bar'))).toBe('\uFEFFcall [M]`foobar` here.\n');
    });

    it('pairs a double-backtick span by its own length', () => {
      const raw = 'Use ``a ` b`` here.\n';
      expect(shape(at(raw, 'a ` b'))).toBe('Use [M]``a ` b`` here.\n');
    });

    it('leaves a marker for plain text alone when the doc mentions <!-- in code', () => {
      // `<!--` inside backticks used to read as an unclosed comment running to
      // the end of the file, which dragged this marker up into the backticks,
      // paragraphs away from the text it belongs to.
      const raw = 'Use `<!--` to open a note.\n\nLater text here.\n';
      expect(shape(at(raw, 'Later text'))).toBe(
        'Use `<!--` to open a note.\n\n[M]Later text here.\n',
      );
    });

    it('does not pair stray backticks across a blank line', () => {
      const raw = 'Press the ` key.\n\nCall computeToken now.\n\nThen ` again.\n';
      expect(shape(at(raw, 'computeToken'))).toBe(
        'Press the ` key.\n\nCall [M]computeToken now.\n\nThen ` again.\n',
      );
    });

    it('does not let an escaped backtick open a span', () => {
      const raw = 'Type \\`, then computeToken, then `x`.\n';
      expect(shape(at(raw, 'computeToken'))).toBe('Type \\`, then [M]computeToken, then `x`.\n');
    });

    it('ignores a backtick inside an HTML comment when pairing', () => {
      // Same line, so only the comment winning keeps the ` in it from pairing
      // with the one before x. Pairing would span computeToken, and the marker
      // would be moved back INTO the HTML comment.
      const raw = 'Note <!-- the ` key --> then computeToken and `x` here.\n';
      const result = at(raw, 'computeToken');
      expect(shape(result)).toBe('Note <!-- the ` key --> then [M]computeToken and `x` here.\n');
      expect(parseComments(result).cleanMarkdown).toBe(raw);
    });

    // Code spans come from the renderer's parser, which knows what outranks
    // them and where they end. A stray backtick in any of these used to pair
    // with a later one, and the marker moved into the tag, URL or other block.
    it.each([
      ['an HTML attribute', '<span title="`">hi</span> there `x` y.\n', 'there'],
      ['an autolink', 'See <https://x.test/a`b> and then some prose then `code`.\n', 'prose'],
      [
        'another list item',
        '- press the ` key\n- second item here\n- third `code` item\n',
        'second',
      ],
      ['a heading above', '# Title with ` tick\n\nbody `x` text\n', 'body'],
      ['a table cell', '| a | b |\n|---|---|\n| `x | y` |\n', 'y'],
      ['a blockquote break', '> a `x\n>\n> y` b\n', 'y` b'],
    ])('does not pair a stray backtick in %s', (_where, raw, anchor) => {
      const result = at(raw, anchor);
      const idx = result.indexOf('<!-- @comment');
      expect(result.slice(idx).replace(/<!-- @comment\{.*?\} -->/s, '')).toBe(
        raw.slice(raw.indexOf(anchor)),
      );
      expect(parseComments(result).cleanMarkdown).toBe(raw);
    });

    it('keeps context right for an anchor in the middle of a code span', () => {
      const raw = `${marker({ id: 'c1', anchor: 'Run' })}Run \`npm install foo\` now.\n`;
      const moved = moveComment(raw, 'c1', 'foo');
      expect(shape(moved)).toBe('Run [M]`npm install foo` now.\n');
      const c = parseComments(moved).comments[0];
      expect(c.contextBefore?.endsWith('`npm install ')).toBe(true);
      expect(c.contextAfter?.startsWith('` now.')).toBe(true);
    });

    it('keeps the anchor context right when a comment is dragged onto code', () => {
      const raw = `${marker({ id: 'c1', anchor: 'Call' })}Call \`computeToken\` first.\n`;
      const moved = moveComment(raw, 'c1', 'computeToken');
      expect(shape(moved)).toBe('Call [M]`computeToken` first.\n');
      const c = parseComments(moved).comments[0];
      expect(c.anchor).toBe('computeToken');
      expect(c.contextBefore?.endsWith('`')).toBe(true);
      expect(c.contextAfter?.startsWith('` first.')).toBe(true);
    });
  });

  describe('reading', () => {
    it('leaves a documentation example of the marker format as literal text', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const raw = 'Write `<!-- @comment{"id":"x","anchor":"y"} -->` to leave a note.\n';
      const parsed = parseComments(raw);
      expect(parsed.comments).toHaveLength(0);
      expect(parsed.cleanMarkdown).toBe(raw);
      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it('does not let an unclosed example swallow the real marker after it', () => {
      // The lazy match ran from `<!-- @comment{` in the backticks to the real
      // marker's `} -->`, and the comment vanished with the example.
      const raw =
        'Every marker begins with `<!-- @comment{` and holds JSON.\n\nSome anchor text here.\n';
      const result = at(raw, 'anchor');
      const parsed = parseComments(result);
      expect(parsed.comments.map((c) => c.id)).toEqual(['ID1']);
      expect(parsed.cleanMarkdown).toBe(raw);
    });

    it('still strips and reports a corrupted marker in plain prose', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const parsed = parseComments('Text <!-- @comment{not json} -->here.\n');
      expect(parsed.cleanMarkdown).toBe('Text here.\n');
      expect(warn).toHaveBeenCalledTimes(1);
      warn.mockRestore();
    });

    it('keeps the example after an unclosed <!-- earlier in the document', () => {
      const raw = 'intro <!-- note\n\nthe `<!-- @comment{"id":"q"} -->` form\n';
      expect(parseComments(raw).cleanMarkdown).toBe(raw);
    });

    it('never deletes that example when every comment is cleared', () => {
      const raw = `Write \`<!-- @comment{"id":"x","anchor":"y"} -->\` to leave a note. ${marker({ anchor: 'note' })}note\n`;
      expect(removeAllComments(raw)).toBe(
        'Write `<!-- @comment{"id":"x","anchor":"y"} -->` to leave a note. note\n',
      );
    });

    it('still reads a complete marker mdr wrote inside backticks before this fix', () => {
      const raw = `Call \`${marker({ id: 'old', anchor: 'computeToken' })}computeToken\` first.\n`;
      const parsed = parseComments(raw);
      expect(parsed.comments.map((c) => c.id)).toEqual(['old']);
      expect(parsed.cleanMarkdown).toBe('Call `computeToken` first.\n');
    });

    it('is not fooled by backticks in a marker that sits inside a code span', () => {
      // A marker mdr wrote inside backticks, whose text has a backtick in it.
      // The renderer never sees that JSON, so neither may the span check:
      // pairing on it would shift every later span by one, and the
      // documentation example after it would be stripped.
      // One backtick, so it cannot pair off with another inside the JSON.
      const m = marker({ id: 'old', anchor: 'computeToken', text: 'the ` key' });
      const raw = `Call \`${m}computeToken\` and \`<!-- @comment{"id":"doc"} -->\` here.\n`;
      const parsed = parseComments(raw);
      expect(parsed.comments.map((c) => c.id)).toEqual(['old']);
      expect(parsed.cleanMarkdown).toBe(
        'Call `computeToken` and `<!-- @comment{"id":"doc"} -->` here.\n',
      );
    });
  });
});

describe('web addresses (#562)', () => {
  const at = (raw: string, anchor: string) =>
    insertComment(raw, anchor, 'why?', 'A', undefined, undefined, undefined, 'ID1');
  const shape = (raw: string) => raw.replace(/<!-- @comment\{.*?\} -->/gs, '[M]');

  it.each([
    [
      'all of one in angle brackets',
      'See <https://example.com/docs> for more.\n',
      'https://example.com/docs',
      'See [M]<https://example.com/docs> for more.\n',
    ],
    [
      'part of a bare one',
      'See https://example.com/docs for more.\n',
      'example.com',
      'See [M]https://example.com/docs for more.\n',
    ],
    [
      'an email address in angle brackets',
      'Ask <name@example.com> first.\n',
      'name@example.com',
      'Ask [M]<name@example.com> first.\n',
    ],
    [
      'part of a bare email address',
      'Ask name@example.com first.\n',
      'example.com',
      'Ask [M]name@example.com first.\n',
    ],
    [
      'one in bold',
      'Use **https://example.com** now.\n',
      'example',
      'Use **[M]https://example.com** now.\n',
    ],
    ['one in a heading', '# <https://example.com>\n', 'https', '# [M]<https://example.com>\n'],
    [
      'one after a task box',
      '- [ ] <https://example.com>\n',
      'https',
      '- [ ] [M]<https://example.com>\n',
    ],
    [
      'one in a table',
      '| a |\n|---|\n| <https://a.test> |\n',
      'https',
      '| a |\n|---|\n| [M]<https://a.test> |\n',
    ],
    [
      'one after a byte-order mark',
      '\uFEFFSee <https://a.test>.\n',
      'https',
      '\uFEFFSee [M]<https://a.test>.\n',
    ],
    [
      'a link named by its label',
      'Read [the docs][] or [the notes].\n\n[the docs]: /d\n[the notes]: /n\n',
      'notes',
      'Read [the docs][] or [M][the notes].\n\n[the docs]: /d\n[the notes]: /n\n',
    ],
  ])('goes in front of %s', (_what, raw, anchor, expected) => {
    const result = at(raw, anchor);
    expect(shape(result)).toBe(expected);
    const { comments, cleanMarkdown } = parseComments(result);
    expect(cleanMarkdown).toBe(raw);
    // The words are the ones picked, not the address the marker stands at.
    expect(comments[0].anchor).toBe(anchor);
    expect(comments[0].wordsAt).toBe(raw.indexOf(anchor));
  });

  // There a marker makes an HTML block of the line, and what GitHub then
  // reads as a tag, `<https://...>`, it leaves out.
  it.each([
    ['a line', '<https://a.test> is up.\n', '<[M]https://a.test> is up.\n'],
    ['a later line of a paragraph', 'See\n<https://a.test>.\n', 'See\n<[M]https://a.test>.\n'],
    ['a list item', '- <https://a.test>\n', '- <[M]https://a.test>\n'],
    [
      'a list item in a quote in a list',
      '1. > - <https://a.test>\n',
      '1. > - <[M]https://a.test>\n',
    ],
    ['a footnote', 'Up[^1].\n\n[^1]: <https://a.test>\n', 'Up[^1].\n\n[^1]: <[M]https://a.test>\n'],
    ['a file with a byte-order mark', '\uFEFF<https://a.test>.\n', '\uFEFF<[M]https://a.test>.\n'],
  ])('does not go in front of one that opens %s', (_what, raw, expected) => {
    expect(shape(at(raw, 'https'))).toBe(expected);
  });

  it.each([
    [
      'the words of a link',
      '[the docs](https://a.test/docs)',
      'docs',
      '[the [M]docs](https://a.test/docs)',
    ],
    [
      'the words of a link by reference',
      '[the docs][d]\n\n[d]: /d',
      'docs',
      '[the [M]docs][d]\n\n[d]: /d',
    ],
    ['an address in code', '`https://a.test`', 'a.test', '[M]`https://a.test`'],
    ['square brackets that name no link', 'a [side note] here', 'note', 'a [side [M]note] here'],
  ])('leaves a comment on %s where it was', (_what, raw, anchor, expected) => {
    expect(shape(at(`Now ${raw}\n`, anchor))).toBe(`Now ${expected}\n`);
  });

  it('keeps the comment on the words picked when the address has them twice', () => {
    const raw = 'See https://docs.example.com/docs for more.\n';
    const from = raw.lastIndexOf('docs');
    const result = insertComment(
      raw,
      'docs',
      'why?',
      'A',
      raw.slice(0, from),
      raw.slice(from + 4),
      from,
      'ID1',
    );
    expect(shape(result)).toBe('See [M]https://docs.example.com/docs for more.\n');
    expect(parseComments(result).comments[0].wordsAt).toBe(from);
  });

  describe('keeps what is around the words', () => {
    const on = (raw: string, words: string) => [raw.indexOf(words), raw.lastIndexOf(words)];
    const around = (raw: string) => {
      const c = parseComments(raw).comments[0];
      return `${c.contextBefore?.slice(-8)}[${c.anchor}]${c.contextAfter?.slice(0, 8)}`;
    };
    const raw = 'See https://docs.example.com/docs for more.\n';
    const noted = `${marker({ id: 'c1', anchor: 'See' })}${raw}`;

    it('when a comment is dragged into an address', () => {
      const [first, last] = on(raw, 'docs');
      const moved = (to: number) => moveComment(noted, 'c1', 'docs', to);
      expect(shape(moved(last))).toBe('See [M]https://docs.example.com/docs for more.\n');
      expect(around(moved(last))).toBe('ple.com/[docs] for mor');
      expect(parseComments(moved(last)).comments[0].wordsAt).toBe(last);
      expect(around(moved(first))).toBe('https://[docs].example');
      expect(parseComments(moved(first)).comments[0].wordsAt).toBe(first);
    });

    it('when it is dragged onto words that start in one and end after it', () => {
      const moved = moveComment(noted, 'c1', 'docs for', on(raw, 'docs for')[0]);
      expect(around(moved)).toBe('ple.com/[docs for] more.\n');
    });

    it('when its highlight is made longer or shorter', () => {
      const docs = moveComment(noted, 'c1', 'docs', on(raw, 'docs')[1]);
      const longer = updateCommentAnchor(docs, 'c1', 'docs for');
      expect(around(longer)).toBe('ple.com/[docs for] more.\n');
      expect(around(updateCommentAnchor(longer, 'c1', 'docs'))).toBe('ple.com/[docs] for mor');
      expect(around(updateCommentAnchor(docs, 'c1', 'com/docs'))).toBe(
        'example.[com/docs] for mor',
      );
    });
  });
});

describe('code blocks the fence regex misses (#136)', () => {
  const at = (raw: string, anchor: string) =>
    insertComment(raw, anchor, 'why?', 'A', undefined, undefined, undefined, 'ID1');
  const shape = (raw: string) => raw.replace(/<!-- @comment\{.*?\} -->/gs, '[M]');
  const roundTrips = (raw: string, result: string) => {
    const parsed = parseComments(result);
    expect(parsed.comments.map((c) => c.id)).toEqual(['ID1']);
    expect(parsed.cleanMarkdown).toBe(raw);
  };

  it('does not write into a real block after a backtick line that only looks like a fence', () => {
    const raw = 'Intro\n\n```js `x` inline\n\nprose A\n\n```\nreal code\n```\n\nprose B\n';
    const result = at(raw, 'prose B');
    expect(shape(result)).toBe(
      'Intro\n\n```js `x` inline\n\nprose A\n\n```\nreal code\n```\n\n[M]prose B\n',
    );
    roundTrips(raw, result);
  });

  it('keeps a comment on text inside such a real block out of it', () => {
    const raw = 'Intro\n\n```js `x` inline\n\nprose A\n\n```\nreal code\n```\n\nprose B\n';
    const result = at(raw, 'real code');
    // Before the look-alike line, not the real fence: detection's looser
    // regex still pairs that line with the real opener, so a marker right
    // above the real fence would sit where detection skips it.
    expect(shape(result)).toBe(
      'Intro\n\n[M]\n```js `x` inline\n\nprose A\n\n```\nreal code\n```\n\nprose B\n',
    );
    roundTrips(raw, result);
  });

  it('moves a marker out of a fence inside a list item, to before the list', () => {
    const raw = 'Intro.\n\n1. item\n\n    ```\n    some `code` here\n    ```\n\nAfter.\n';
    const result = at(raw, 'some');
    expect(shape(result)).toBe(
      'Intro.\n\n[M]\n1. item\n\n    ```\n    some `code` here\n    ```\n\nAfter.\n',
    );
    roundTrips(raw, result);
  });

  it('moves a marker out of a fence inside a blockquote, to before the quote', () => {
    const raw = 'Intro.\n\n> ```\n> `x` inside fence\n> ```\n\nAfter.\n';
    const result = at(raw, 'inside fence');
    expect(shape(result)).toBe('Intro.\n\n[M]\n> ```\n> `x` inside fence\n> ```\n\nAfter.\n');
    roundTrips(raw, result);
  });

  it('moves a marker out of an indented code block', () => {
    const raw = 'Intro.\n\n    const secret = computeToken();\n\nAfter.\n';
    const result = at(raw, 'computeToken');
    expect(shape(result)).toBe('Intro.\n\n[M]\n    const secret = computeToken();\n\nAfter.\n');
    roundTrips(raw, result);
  });

  it('keeps moving until the marker is outside every range, whichever finds it', () => {
    // The loose regex pairs the look-alike first line with the list's first
    // fence, so its range covers the list's start. The parser's move for the
    // deep code block lands exactly there, and one more pass has to carry it
    // out, or detection skips the marker and the comment is lost.
    const raw = '```js `x` inline\n\n- a\n\n  ```\n  c1\n  ```\n\n- b\n\n      deep code\n';
    const result = at(raw, 'deep code');
    expect(shape(result).startsWith('[M]\n```js `x` inline')).toBe(true);
    roundTrips(raw, result);
  });

  it('leaves a comment on list prose where it was, even when the list holds code', () => {
    const raw = '1. first item\n\n    ```\n    code\n    ```\n\n2. second item\n';
    expect(shape(at(raw, 'second item'))).toBe(
      '1. first item\n\n    ```\n    code\n    ```\n\n2. [M]second item\n',
    );
  });

  it('still puts a marker for an ordinary fence right before it', () => {
    const raw = 'Intro.\n\n```js\nconst x = computeToken();\n```\n';
    expect(shape(at(raw, 'computeToken'))).toBe(
      'Intro.\n\n[M]\n```js\nconst x = computeToken();\n```\n',
    );
  });
});

describe('placing a marker never changes how the document renders (#136)', () => {
  // What GitHub, an editor preview or an agent reading the raw file sees: the
  // renderer's tree, with mdr's own markers taken out. A marker line that
  // splits a list or paragraph, or that turns later text into code, changes
  // this even when mdr itself still round-trips the file.
  const parser = unified().use(remarkParse).use(remarkFrontmatter, ['yaml', 'toml']).use(remarkGfm);
  type Node = { type: string; value?: string; children?: Node[] };
  const shapeOf = (md: string): unknown => {
    const strip = (node: Node): unknown => ({
      type: node.type,
      ...(node.type === 'code' || node.type === 'inlineCode' ? { value: node.value } : {}),
      ...(node.children
        ? {
            children: node.children
              .filter((c) => !(c.type === 'html' && c.value?.includes('@comment')))
              .map(strip)
              // An inline marker splits one text node into two; the rendered
              // text is the same, so neighbouring text nodes count as one.
              .filter(
                (c, i, all) =>
                  !(i > 0 && (c as Node).type === 'text' && (all[i - 1] as Node).type === 'text'),
              ),
          }
        : {}),
    });
    return strip(parser.parse(md) as unknown as Node);
  };
  const at = (raw: string, anchor: string) =>
    insertComment(raw, anchor, 'why?', 'A', undefined, undefined, undefined, 'ID1');
  const unchanged = (raw: string, anchor: string) => {
    const result = at(raw, anchor);
    expect(result).toContain('@comment');
    expect(shapeOf(result)).toEqual(shapeOf(raw));
    const parsed = parseComments(result);
    expect(parsed.comments.map((c) => c.id)).toEqual(['ID1']);
    expect(parsed.cleanMarkdown).toBe(raw);
    return result;
  };

  it.each([
    [
      'a fence two spaces under a list item',
      '- item\n\n  ```\n  code here\n  ```\n\n- b\n',
      'code here',
    ],
    [
      'a fence under the second numbered item',
      '1. a\n\n2. b\n\n   ```\n   code here\n   ```\n',
      'code here',
    ],
    ['a fence one space into a list', ' - item\n\n   ```\n   code here\n   ```\n', 'code here'],
    [
      // Anchored mid-line: a marker at the very start of a paragraph line
      // opens an HTML block in CommonMark, which predates #136.
      'prose after an unclosed fence in a list item',
      'Intro\n\n- a\n\n  ```\n  code here\n\nAfter para\n',
      'para',
    ],
    [
      'a look-alike fence line inside a paragraph',
      'Para line one\n```js `x` inline\nstill para\n\n```\nreal code\n```\n',
      'real code',
    ],
    [
      'a look-alike fence line inside a list',
      '- item one\n  ```js `x` inline\n- item two\n\n```\nreal code\n```\n',
      'real code',
    ],
    ['a fence in a blockquote', 'Intro.\n\n> ```\n> `x` inside fence\n> ```\n', 'inside fence'],
    ['an indented code block', 'Intro.\n\n    const secret = computeToken();\n', 'computeToken'],
    ['a web address in angle brackets (#562)', 'See <https://example.com/docs>.\n', 'https'],
    ['part of a bare web address (#562)', 'See https://example.com/docs.\n', 'example.com'],
    ['a link named by its label (#562)', 'See [the docs].\n\n[the docs]: /d\n', 'docs'],
  ])('%s', (_name, raw, anchor) => {
    unchanged(raw, anchor);
  });

  it('keeps a byte-order mark first, ahead of the marker', () => {
    const result = unchanged('\uFEFF```js\ncode here\n```\n', 'code here');
    expect(result.charCodeAt(0)).toBe(0xfeff);
  });

  it("ends a marker line with the document's own CRLF", () => {
    const result = at('Intro\r\n\r\n> ```\r\n> code here\r\n> ```\r\n', 'code here');
    expect(result).toMatch(/--> ?\r\n> ```/);
    expect(result).not.toMatch(/-->\n/);
  });

  it('round-trips a CRLF file through repeated add and remove', () => {
    const raw = 'Intro\r\n\r\n```\r\ncode here\r\n```\r\n';
    let doc = raw;
    for (let i = 0; i < 3; i++) {
      doc = at(doc, 'code here');
      expect(parseComments(doc).cleanMarkdown).toBe(raw);
      doc = removeComment(doc, 'ID1');
      expect(doc).toBe(raw);
    }
  });

  it('parses a document whose only code is indented inside a quote', () => {
    // No backtick anywhere, and no line that starts with four spaces.
    unchanged('Intro\n\n>     const secret = computeToken();\n', 'computeToken');
  });

  it('does not recover an anchor after a marker was carried past a look-alike fence', () => {
    const raw = 'Para line number one\n```js `x` inline\nstill para\n\n```\nreal code here\n```\n';
    const placed = at(raw, 'real code here');
    const [comment] = parseComments(placed.replace('real code here', 'totally new stuff')).comments;
    expect(comment.recoveredAnchor).toBeUndefined();
  });

  it('orders a comment on code by where the code is, not where its marker went', () => {
    const raw = '1. first item text\n\n2. second item\n\n    ```\n    retries = 3\n    ```\n';
    let doc = at(raw, 'retries = 3');
    doc = insertComment(doc, 'first item text', 'n', 'A', undefined, undefined, undefined, 'ID2');
    const parsed = parseComments(doc);
    const ordered = orderCommentsByAnchor(parsed.cleanMarkdown, parsed.comments);
    expect(ordered.map((c) => c.id)).toEqual(['ID2', 'ID1']);
  });

  it('does not recover an anchor for a marker moved out of code', () => {
    const raw = '1. Configure the retry policy\n\n    ```\n    retries = 3\n    ```\n';
    const placed = at(raw, 'retries = 3');
    const edited = placed.replace('retries = 3', 'retries = 5');
    const [comment] = parseComments(edited).comments;
    expect(comment.recoveredAnchor).toBeUndefined();
  });

  it('tells two copies of the same code in one list apart when a comment is dragged there', () => {
    const list =
      '1. first\n\n   ```\n   retries = 3\n   ```\n\n2. second\n\n   ```\n   retries = 3\n   ```\n';
    const raw = `${marker({ id: 'c1', anchor: 'Intro' })}Intro.\n\n${list}`;
    const { cleanMarkdown } = parseComments(raw);
    const at = cleanMarkdown.lastIndexOf('retries = 3');
    const hint = stripInlineFormatting(cleanMarkdown).plain.lastIndexOf('retries = 3');
    const moved = parseComments(moveComment(raw, 'c1', 'retries = 3', hint)).comments[0];
    expect(moved.contextBefore).toContain('second');
    expect(moved.wordsAt).toBe(at);
  });

  it('records the context of code a comment is dragged onto, not of the list start', () => {
    const raw = `${marker({ id: 'c1', anchor: 'Intro' })}Intro.\n\n1. first\n\n    \`\`\`\n    retries = 3\n    \`\`\`\n`;
    const moved = moveComment(raw, 'c1', 'retries = 3');
    const c = parseComments(moved).comments[0];
    expect(c.contextBefore?.endsWith('```\n    ')).toBe(true);
    expect(c.contextAfter?.startsWith('\n    ```')).toBe(true);
  });
});

describe('stamping who wrote a reply (#102)', () => {
  const base = marker({ id: 'c1', anchor: 'hello' }) + 'hello';

  it("marks a reply from mdr's own UI as a person's", () => {
    const [c] = parseComments(addReply(base, 'c1', 'thanks', 'Priya')).comments;
    expect(c.replies?.[0].agent).toBe(false);
  });

  it("marks a reply that arrived by an edit to the file as an agent's, once", () => {
    const withReplies = base.replace(
      '"id":"c1"',
      '"id":"c1","replies":[{"id":"ra","text":"done","author":"Claude"},{"id":"rb","text":"x","author":"Me","timestamp":"2026-01-01T00:00:00.000Z","agent":false}]',
    );
    const out = backfillReplyTimestamps(
      withReplies,
      new Set(['ra', 'rb']),
      '2026-09-25T00:00:00.000Z',
    );
    const [c] = parseComments(out).comments;
    expect(c.replies?.find((r) => r.id === 'ra')?.agent).toBe(true);
    // An explicit stamp is never overwritten.
    expect(c.replies?.find((r) => r.id === 'rb')?.agent).toBe(false);
  });
});

describe('stripInlineFormatting literal contexts', () => {
  it('maps an escaped character to its backslash', () => {
    const md = 'a \\*b';
    const { plain, toCleanOffset } = stripInlineFormatting(md);
    expect(plain).toBe('a *b');
    expect(toCleanOffset(2)).toBe(2); // the backslash, not the *
  });

  it('places a comment on escaped text before the backslash', () => {
    const out = insertComment('x \\*star here', '*star', 'c', 'U', '', '', 2);
    expect(out).toMatch(/^x <!-- @comment\{.*\} -->\\\*star here$/);
  });

  it('copies code-span content verbatim', () => {
    expect(stripInlineFormatting('use `a_b *c* \\d` now').plain).toBe('use a_b *c* \\d now');
  });

  it('handles double-backtick spans', () => {
    expect(stripInlineFormatting('x ``a ` b`` y').plain).toBe('x a ` b y');
  });

  it('strips one padding space from each side of a code span', () => {
    expect(stripInlineFormatting('x ` a ` y').plain).toBe('x a y');
    expect(stripInlineFormatting('x `  a  ` y').plain).toBe('x  a  y');
    expect(stripInlineFormatting('x `  ` y').plain).toBe('x    y');
    expect(stripInlineFormatting('x ` a` y').plain).toBe('x  a y');
  });

  it('maps code-span characters to their source offsets', () => {
    const md = 'use `a_b` now';
    const { plain, toCleanOffset } = stripInlineFormatting(md);
    expect(plain).toBe('use a_b now');
    expect(toCleanOffset(4)).toBe(5); // a
    expect(toCleanOffset(5)).toBe(6); // _
    expect(toCleanOffset(7)).toBe(9); // the space after the closing backtick
  });

  it('places a comment on text inside a code span', () => {
    const out = insertComment('use `a_b *c*` now', 'a_b *c*', 'c', 'U', '', '', 4);
    // Markers cannot live inside a code span, so it lands just before it.
    expect(out).toMatch(/^use <!-- @comment\{.*\} -->`a_b \*c\*` now$/);
  });

  it('drops blockquote prefixes on continuation lines inside a code span', () => {
    const md = '> use `a\n> b` now';
    const { plain, toCleanOffset } = stripInlineFormatting(md);
    expect(plain).toBe('use a\nb now');
    expect(toCleanOffset(6)).toBe(md.indexOf('b'));
    expect(stripInlineFormatting('> > x `a\n> > b` y').plain).toBe('x a\nb y');
  });

  it('does not treat an escaped backtick as a code span opener', () => {
    expect(stripInlineFormatting('a \\`b_c\\` d').plain).toBe('a `b_c` d');
  });
});

describe('stripInlineFormatting character references', () => {
  it('keeps references literal inside code blocks nested in a quote or list', () => {
    expect(stripInlineFormatting('> ```\n> a &amp; b\n> ```\n').plain).toContain('a &amp; b');
    expect(stripInlineFormatting('- item\n\n  ```\n  a &amp; b\n  ```\n').plain).toContain(
      'a &amp; b',
    );
  });

  // Expectations are the rendered text content of renderMarkdown for each source.
  it.each([
    ['Tom &amp; Jerry', 'Tom & Jerry'],
    ['a&nbsp;b', 'a b'],
    ['&copy; 2026', '© 2026'],
    ['it&#39;s &#x27;q&#X27;', "it's 'q'"],
    ['&amp no semi', '&amp no semi'],
    ['&notanentity;', '&notanentity;'],
    ['&AMP; &Amp;', '& &Amp;'], // case-sensitive table: AMP exists, Amp does not
    ['&#0; &#xD800; &#x110000; &#128; &#xFFFF;', '� � � � �'],
    ['&#1234567; &#12345678; &#x1234567;', '� &#12345678; &#x1234567;'],
    ['&#x1F600;', '\u{1F600}'],
    ['&NotEqualTilde;', '≂̸'],
    ['&amp;amp;', '&amp;'],
    ['&#42;not emphasis&#42;', '*not emphasis*'],
    ['&lt;b&gt; tag', '<b> tag'],
    ['`a &amp; b`', 'a &amp; b'],
    ['\\&amp;', '&amp;'],
    ['<https://x.io/?a&amp;b>', 'https://x.io/?a&amp;b'],
    ['see https://x.io/?a&amp;b', 'see https://x.io/?a&amp;b'],
    ['[Q&amp;A](https://x.io/?a&amp;b)', 'Q&A'],
    ['<!-- a &amp; b -->', '<!-- a &amp; b -->'], // HTML comment bodies stay literal
  ])('%j renders as %j', (md, expected) => {
    expect(stripInlineFormatting(md).plain).toBe(expected);
  });

  it('keeps frontmatter literal', () => {
    const { plain } = stripInlineFormatting('---\ntitle: a &amp; b\n---\n\nx &amp; y');
    expect(plain).toContain('title: a &amp; b');
    expect(plain).toContain('x & y');
  });

  it('keeps fenced and indented code literal', () => {
    expect(stripInlineFormatting('```\na &amp; b\n```').plain).toBe('a &amp; b\n');
    expect(stripInlineFormatting('    a &amp; b').plain).toBe('    a &amp; b');
  });

  // GFM bare autolinks keep their source spelling, except where the renderer
  // does not see a link (no boundary before it, inside a link label) or drops a
  // trailing reference from the link.
  it.each([
    ['see www.x.io/?a&amp;b now', 'see www.x.io/?a&amp;b now'],
    ['HTTPS://x.io/?a&amp;b', 'HTTPS://x.io/?a&amp;b'],
    ['(https://x.io/?a&amp;b)', '(https://x.io/?a&amp;b)'],
    ['see **https://x.io/?a&amp;b**', 'see https://x.io/?a&amp;b'],
    ['see https://x.io/a&amp;', 'see https://x.io/a&'],
    ['see https://x.io/a&amp; more', 'see https://x.io/a& more'],
    ['see https://x.io/?a&amp;b<br>c&amp;d', 'see https://x.io/?a&amp;bc&d'],
    ['foohttps://x.io/?a&amp;b', 'foohttps://x.io/?a&b'],
    ['[https://x.io/?a&amp;b](u)', 'https://x.io/?a&b'],
    ['see https://&amp;', 'see https://&'],
    // A protocol link may follow any character but an ASCII letter.
    ['see "https://x.io/?a&amp;b" now', 'see "https://x.io/?a&amp;b" now'],
    ['Link:https://x.io/?a&amp;b', 'Link:https://x.io/?a&amp;b'],
    ['see <span>https://x.io/?a&amp;b</span>', 'see https://x.io/?a&amp;b'],
    ['n 1https://x.io/?a&amp;b', 'n 1https://x.io/?a&amp;b'],
    ['a;https://x.io/?a&amp;b', 'a;https://x.io/?a&amp;b'],
    ['a\\https://x.io/?a&amp;b', 'a\\https://x.io/?a&amp;b'],
    ['x ]https://x.io/?a&amp;b', 'x ]https://x.io/?a&amp;b'],
    // A `www.` link needs whitespace or one of `(*_~]` before it.
    ['x ]www.x.io/?a&amp;b', 'x ]www.x.io/?a&amp;b'],
    ['x "www.x.io/?a&amp;b', 'x "www.x.io/?a&b'],
    ['x:www.x.io/?a&amp;b', 'x:www.x.io/?a&b'],
    // An unclosed `[` turns literal autolinks off; an escaped one does not.
    ['x [https://x.io/?a&amp;b', 'x [https://x.io/?a&b'],
    ['x [www.x.io/?a&amp;b', 'x [www.x.io/?a&b'],
    ['x \\[https://x.io/?a&amp;b', 'x [https://x.io/?a&amp;b'],
  ])('bare autolink %j renders as %j', (md, expected) => {
    expect(stripInlineFormatting(md).plain).toBe(expected);
  });

  it('keeps an existing source-spelling anchor on a URL attached', () => {
    const comment: MdComment = {
      id: 'c1',
      anchor: 'https://x.io/?a&amp;b',
      text: 't',
      author: 'User',
      timestamp: '2024-01-01T00:00:00.000Z',
    };
    for (const md of [
      'see "https://x.io/?a&amp;b" now',
      'Link:https://x.io/?a&amp;b',
      'see <span>https://x.io/?a&amp;b</span>',
    ]) {
      expect(detectMissingAnchors(md, [comment]).has('c1')).toBe(false);
    }
  });

  it('maps every emitted unit to the reference and back', () => {
    const md = 'x &amp; y';
    const { plain, toCleanOffset, toPlainOffset } = stripInlineFormatting(md);
    expect(plain).toBe('x & y');
    expect(toCleanOffset(2)).toBe(2);
    expect(toCleanOffset(3)).toBe(7);
    expect(toPlainOffset(2)).toBe(2);
    expect(toPlainOffset(4)).toBe(2);
    expect(toPlainOffset(7)).toBe(3);
    expect(toPlainOffset(9)).toBe(plain.length);
    expect(toPlainOffset(100)).toBe(plain.length);
  });

  it('maps both units of an astral or two-code-point reference to the &', () => {
    for (const md of ['a &#x1F600; b', 'a &NotEqualTilde; b']) {
      const { plain, toCleanOffset, toPlainOffset } = stripInlineFormatting(md);
      expect(plain.length).toBe(6);
      expect(toCleanOffset(2)).toBe(2);
      expect(toCleanOffset(3)).toBe(2);
      expect(toCleanOffset(4)).toBe(md.length - 2);
      expect(toPlainOffset(5)).toBe(2);
    }
  });

  it('returns the first unit for an offset inside a trailing reference', () => {
    const { plain, toPlainOffset } = stripInlineFormatting('x &amp;');
    expect(plain).toBe('x &');
    expect(toPlainOffset(4)).toBe(2);
    expect(toPlainOffset(7)).toBe(3);
  });

  it('decodes prose but not a code span on the same line', () => {
    expect(stripInlineFormatting('Run `a &amp; b` then a &amp; b.').plain).toBe(
      'Run a &amp; b then a & b.',
    );
  });

  it('leaves an entity-free document unchanged', () => {
    const doc = [
      '---',
      'title: Regression sample',
      '---',
      '',
      '# Heading one',
      '',
      'Intro with **bold**, *italic*, _under_, ~~gone~~ and `code *span*`.',
      'A field_name stays, so does 2 * 3 and ~/docs.',
      '',
      '## Lists',
      '',
      '- first item',
      '  - nested item with [a link](https://x.io/page "Title")',
      '- [ ] open task',
      '- [x] done task',
      '1. ordered one',
      '2. ordered two',
      '',
      '> Quoted line with a [ref link][docs] inside.',
      '> - quoted bullet',
      '> # quoted heading',
      '',
      'See the [docs] and a footnote[^1] plus ![alt text](img.png) here.',
      'An autolink <https://x.io/a?b=c> and a bare https://x.io/path_x here.',
      'Wrapped **https://x.io/bold** and (www.x.io/p) and [https://x.io/l](https://x.io/l).',
      'Escapes: \\*not em\\* and \\[not link\\] and a <span>tag</span>.',
      '',
      '| Col A | Col B |',
      '| ----- | ----- |',
      '| cell *one* | `two` |',
      '',
      '```ts',
      'const x = a * b; // **kept**',
      '```',
      '',
      '    indented code - kept',
      '',
      '<!-- a plain html comment -->',
      '',
      '[docs]: https://x.io/docs',
      '[^1]: The footnote text.',
    ].join('\n');
    // Captured from stripInlineFormatting before character references were
    // decoded, but for the footnote's own label, which was read as a call.
    const expected =
      '---\ntitle: Regression sample\n---\n\nHeading one\n\nIntro with bold, italic, under, gone and code *span*.\nA field_name stays, so does 2 * 3 and ~/docs.\n\nLists\n\nfirst item\nnested item with a link\nopen task\ndone task\nordered one\nordered two\n\nQuoted line with a ref link inside.\nquoted bullet\nquoted heading\n\nSee the docs and a footnote plus  here.\nAn autolink https://x.io/a?b=c and a bare https://x.io/path_x here.\nWrapped https://x.io/bold and (www.x.io/p) and https://x.io/l.\nEscapes: *not em* and [not link] and a tag.\n\n| Col A | Col B |\n| ----- | ----- |\n| cell one | two |\n\nconst x = a * b; // **kept**\n\n    indented code - kept\n\n<!-- a plain html comment -->\n\nThe footnote text.';
    expect(stripInlineFormatting(doc).plain).toBe(expected);
  });
});

describe('footnotes in the plain text (#194)', () => {
  const plainOf = (md: string) => stripInlineFormatting(md).plain;

  it('has a note as the page draws it, without its label', () => {
    expect(plainOf('See[^a].\n\n[^a]: The *note*.')).toBe('See.\n\nThe note.');
    expect(plainOf('- one\n  [^a]:\tnote')).toMatch(/note$/);
    expect(plainOf('- one\n  [^a]:\tnote')).not.toContain(':');
    expect(plainOf('> [^a]: note')).toBe('note');
  });

  it('keeps a colon after a call, which is text', () => {
    expect(plainOf('As one[^a]: said.')).toBe('As one: said.');
    expect(plainOf('**[^a]: said.**')).toBe(': said.');
  });

  it('puts a marker neither in a call nor before a label, which would undo the note', () => {
    const doc =
      'Claim[^a], and [^b].\n\n[^a]: The later note.\n\n- one\n  [^b]: Second.\n\n[^c]: `[^a]: x`\n';
    const put = (anchor: string) =>
      insertComment(doc, anchor, 'x').replace(/<!-- @comment.*? -->/, '#');
    expect(put('[^a]: The later note.')).toContain('\n[^a]: #The later note.');
    expect(put(': The later')).toContain('\n[^a]: #The later');
    expect(put('^b]: Second')).toContain('\n  [^b]: #Second.');
    expect(put('^a]')).toContain('Claim#[^a], and');
    expect(put('[^a], and')).toContain('Claim#[^a], and');
    expect(put(', and')).toContain('Claim[^a]#, and');
    // Every note is still one, drawn as it was.
    const notes = (md: string) =>
      renderMarkdown(md.replace(/<!-- @comment.*? -->/, '')).match(/data-footnote-ref/g)?.length;
    expect(notes(insertComment(doc, '[^a]: The later note.', 'x'))).toBe(notes(doc));
  });

  it('leaves an escaped bracket to be text', () => {
    const doc = 'Read \\[^x] literally, not [^y].\n\n[^x]: One.\n\n[^y]: Two.\n';
    const put = (anchor: string) =>
      insertComment(doc, anchor, 'x').replace(/<!-- @comment.*? -->/, '#');
    expect(put('^x] lit')).toContain('Read \\[#^x] literally');
    expect(put('^y].')).toContain('not #[^y].');
  });

  it('has a note of one word, which a link could be defined like', () => {
    const doc = 'Solo elsewhere, as said[^a].\n\n[^a]: Solo\n\n[b]: Solo\n';
    const { plain, toCleanOffset } = stripInlineFormatting(doc);
    expect(plain).toBe('Solo elsewhere, as said.\n\nSolo\n\n');
    expect(toCleanOffset(plain.lastIndexOf('Solo'))).toBe(doc.indexOf('[^a]: Solo') + 6);
    expect(resolveAnchorOffset(doc, 'Solo', { hintOffset: plain.lastIndexOf('Solo') })).toBe(
      doc.indexOf('[^a]: Solo') + 6,
    );
  });

  it("puts a marker for a note's own code on a line above the note", () => {
    const doc =
      'A[^a].\n\n[^a]:\n    ```js\n    const x = 1;\n    ```\n\n[^b]: ```js\n    let y;\n    ```\n';
    const put = (anchor: string) =>
      insertComment(doc, anchor, 'x').replace(/<!-- @comment.*? -->/, '#');
    expect(put('const x')).toBe(doc.replace('\n[^a]:', '\n#\n[^a]:'));
    expect(put('let y')).toBe(doc.replace('\n[^b]:', '\n#\n[^b]:'));
  });

  it('places words with a call between them, and two notes in a row', () => {
    const doc = 'Claim one[^a] and two[^b].\n\n[^a]: First.\n[^b]: Second.\n';
    const at = (anchor: string) => resolveAnchorOffset(doc, anchor, { hintOffset: 0 });
    expect(at('one and two')).toBe(doc.indexOf('one'));
    expect(at('First.\nSecond.')).toBe(doc.indexOf('First'));
    expect(at('Second.\nFirst.')).toBeNull();
  });
});

describe('diagram labels with escaped characters (#194)', () => {
  const doc =
    'Tom & Jerry in prose.\n\n```mermaid\nflowchart LR\n  A[Tom #amp; Jerry] --> B[#quot;Go#quot; #35;1 &lt; #foo;]\n' +
    '  style A fill:#fff;\n```\n';

  it('reads them as the diagram draws them, each at its own place', () => {
    const { plain, toCleanOffset, toPlainOffset } = stripInlineFormatting(doc);
    expect(plain).toContain('A[Tom & Jerry] --> B["Go" #1 < #foo;]\n  style A fill:#fff;');
    const drawn = plain.lastIndexOf('& Jerry');
    expect(toCleanOffset(drawn)).toBe(doc.indexOf('#amp;'));
    expect(toCleanOffset(drawn + 1)).toBe(doc.indexOf('#amp;') + 5);
    expect(toPlainOffset(doc.indexOf('#amp;') + 2)).toBe(drawn);
  });

  it('reads them in a file with Windows line endings', () => {
    const { plain } = stripInlineFormatting(doc.replace(/\n/g, '\r\n'));
    expect(plain).toContain('A[Tom & Jerry] --> B["Go" #1 < #foo;]');
  });

  it('leaves one the page shows as code as it is written', () => {
    const source = 'flowchart LR\n  A[Tom #amp; Jerry]\n';
    for (const [open, close] of [
      ['~~~mermaid', '~~~'],
      ['````mermaid', '````'],
      ['```mermaid title', '```'],
      ['```mermaid', ''],
    ]) {
      expect(stripInlineFormatting(`${open}\n${source}${close}\n`).plain, open).toContain(
        'Tom #amp; Jerry',
      );
    }
  });

  it('ends a span on one where its spelling ends', () => {
    const end = (anchor: string, md = doc) => {
      const found = findRenderedAnchor(md, anchor, md.indexOf('A[Tom'))!;
      return md.slice(found.start, found.end);
    };
    expect(end('Tom &')).toBe('Tom #amp;');
    expect(end('"Go"')).toBe('#quot;Go#quot;');
    expect(end('Tom #', '~~~mermaid\nA[Tom #amp; Jerry]\n~~~\n')).toBe('Tom #');
  });

  it('reads one after a number sign of its own', () => {
    expect(decodeDiagramText('##35;1 and &#35;2, #fff')).toBe('##1 and #2, #fff');
  });

  it('leaves every other code block as it is written', () => {
    const code = '```css\na { color: #amp; } &amp;\n```\n';
    expect(stripInlineFormatting(code).plain).toBe('a { color: #amp; } &amp;\n');
  });

  it('finds a label by what it shows, and by its source', () => {
    const missing = (anchor: string, clean = doc) =>
      detectMissingAnchors(clean, [{ id: 'a', anchor } as MdComment]).has('a');
    const alone = doc.slice(doc.indexOf('```'));
    expect(missing('Tom & Jerry', alone)).toBe(false);
    expect(missing('Tom #amp; Jerry', alone)).toBe(false);
    expect(missing('"Go" #1')).toBe(false);
    expect(missing('Tom & Jenny')).toBe(true);
  });
});

describe('entity anchors', () => {
  it('places a rendered-text anchor over an encoded source before the reference text', () => {
    const out = insertComment(
      'Ship it once Tom &amp; Jerry sign off.',
      'Tom & Jerry',
      'c',
      'U',
      'Ship it once ',
      ' sign off.',
      13,
    );
    expect(out).toMatch(/^Ship it once <!-- @comment\{.*\} -->Tom &amp; Jerry sign off\.$/);
  });

  describe('shared anchor resolver', () => {
    function markerAt(out: string): number {
      return out.indexOf('<!-- @comment');
    }

    const cases: Array<{
      name: string;
      md: string;
      anchor: string;
      before?: string;
      after?: string;
      hint: number;
    }> = [
      { name: 'plain prose', md: 'Alpha beta gamma.', anchor: 'beta', hint: 6 },
      { name: 'formatted prose', md: 'Say **foo** now.', anchor: 'foo', hint: 4 },
      { name: 'entity prose', md: 'Ship Tom &amp; Jerry now.', anchor: 'Tom & Jerry', hint: 5 },
      {
        name: 'duplicate passages with context',
        md: 'one dup here. two dup there.',
        anchor: 'dup',
        before: 'two ',
        after: ' there.',
        hint: 18,
      },
      {
        name: 'cross-element selection',
        md: '# Head\n\nBody text here.',
        anchor: 'Head\nBody text',
        hint: 2,
      },
    ];

    for (const c of cases) {
      it(`resolves the offset insertComment writes at: ${c.name}`, () => {
        const offset = resolveAnchorOffset(c.md, c.anchor, {
          contextBefore: c.before,
          contextAfter: c.after,
          hintOffset: c.hint,
        });
        expect(offset).not.toBeNull();
        const out = insertComment(c.md, c.anchor, 'c', 'U', c.before, c.after, c.hint);
        expect(markerAt(out)).toBe(offset);
      });
    }

    it('refuses a selection whose later lines are missing', () => {
      const md = 'first only\n';
      expect(insertComment(md, 'first\nmissing', 'c', 'U', '', '', 0)).toBe(md);
      expect(resolveAnchorOffset(md, 'first\nmissing', { hintOffset: 0 })).toBeNull();
      expect(canPlaceAnchor(md, { text: 'first\nmissing', offset: 0 })).toBe(false);
    });

    it('canPlaceAnchor is true for a placeable selection', () => {
      expect(canPlaceAnchor('Ship Tom &amp; Jerry now.', { text: 'Tom & Jerry', offset: 5 })).toBe(
        true,
      );
    });

    it('picks the second occurrence when an entity differs from a literal ampersand', () => {
      const md = 'x & b here. y &amp; b there.';
      const hint = md.indexOf('y &amp;') + 2;
      const out = insertComment(md, '& b', 'c', 'U', 'y ', ' there.', hint);
      expect(out.indexOf('<!-- @comment')).toBe(md.indexOf('&amp; b'));
      expect(out).toMatch(/y <!-- @comment\{.*\} -->&amp; b there\.$/);
    });
  });

  describe('orphan detection with entities', () => {
    function comment(anchor: string): MdComment {
      return {
        id: 'c1',
        anchor,
        text: 'x',
        author: 'U',
        timestamp: '2026-01-01T00:00:00.000Z',
      };
    }

    it('does not orphan a rendered-text anchor over an encoded source', () => {
      expect(detectMissingAnchors('Tom &amp; Jerry run.', [comment('Tom & Jerry')]).size).toBe(0);
    });

    it('does not orphan an agent-supplied encoded anchor', () => {
      expect(detectMissingAnchors('Tom &amp; Jerry run.', [comment('Tom &amp; Jerry')]).size).toBe(
        0,
      );
    });

    it('accepts a literal source that only matches a decoded anchor (spec "Our call")', () => {
      // Accepted trade-off from the entity-anchors design spec ("Our call" on the
      // anchorResolves secondary pass): a comment anchored on `a &amp; b` still counts
      // as attached when the source reads `a & b`. This is pinned as accepted, not a bug.
      expect(detectMissingAnchors('a & b', [comment('a &amp; b')]).size).toBe(0);
    });
  });
});

describe('code spans in table cells', () => {
  // Expectations are the rendered text of renderMarkdown for each source: GFM
  // unescapes `\|` inside a table cell, code spans included.
  const row = "| Add `origin: 'user' \\| 'agent'` to the comment type | done |";
  const md = `| Change | Status |\n| --- | --- |\n${row}\n`;
  const anchor = "Add origin: 'user' | 'agent' to the comment type";

  function comment(text: string): MdComment {
    return {
      id: 'c1',
      anchor: text,
      text: 'x',
      author: 'U',
      timestamp: '2026-01-01T00:00:00.000Z',
    };
  }

  it('shows an escaped pipe in a table-cell code span as a bare pipe', () => {
    const { plain, toCleanOffset } = stripInlineFormatting(md);
    expect(plain).toContain(anchor);
    // The pipe maps to its backslash, like any other escape.
    expect(toCleanOffset(plain.indexOf("' | '") + 2)).toBe(md.indexOf('\\|'));
  });

  it('keeps an escaped backslash and unescapes only the pipe after it', () => {
    expect(stripInlineFormatting('| a |\n|---|\n| `x \\\\\\| y` z |\n').plain).toContain(
      'x \\\\| y z',
    );
  });

  it('unescapes the pipe in a table nested in a list item or blockquote', () => {
    expect(stripInlineFormatting('- | a |\n  |---|\n  | `p \\| q` |\n').plain).toContain('p | q');
    expect(stripInlineFormatting('> | a |\n> |---|\n> | `p \\| q` |\n').plain).toContain('p | q');
  });

  it('leaves an escaped pipe in a code span outside a table as written', () => {
    expect(stripInlineFormatting('Add `a \\| b` here').plain).toBe('Add a \\| b here');
  });

  it('keeps an existing comment on the cell attached', () => {
    expect(detectMissingAnchors(md, [comment(anchor)]).size).toBe(0);
  });

  it('places a new comment on the cell', () => {
    const hint = stripInlineFormatting(md).plain.indexOf(anchor);
    expect(canPlaceAnchor(md, { text: anchor, offset: hint })).toBe(true);
    const out = insertComment(md, anchor, 'c', 'U', '', '', hint);
    expect(out).not.toBe(md);
    expect(out).toContain('<!-- @comment');
  });
});

describe('stripInlineFormatting heading markers', () => {
  // Expectations are the rendered text of renderMarkdown for each source.
  it.each([
    ["#124's first version", "#124's first version"],
    ['See\n#124 for details', 'See\n#124 for details'],
    ['####### seven', '####### seven'],
    ['> #124 in a quote', '#124 in a quote'],
  ])('keeps a hash with no space after it: %j', (md, plain) => {
    expect(stripInlineFormatting(md).plain).toBe(plain);
  });

  it.each([
    ['# Title', 'Title'],
    ['###### Six', 'Six'],
    ['#\tTab', 'Tab'],
    ['#', ''],
    ['# A\n#\nB', 'A\n\nB'],
    ['> ## Quoted', 'Quoted'],
  ])('strips a real heading marker: %j', (md, plain) => {
    expect(stripInlineFormatting(md).plain).toBe(plain);
  });

  it('places a comment on prose that starts with a hash', () => {
    const md = "#124's first version shipped.";
    expect(canPlaceAnchor(md, { text: "#124's first", offset: 0 })).toBe(true);
    expect(insertComment(md, "#124's first", 'c', 'U', '', '', 0)).toMatch(
      /^<!-- @comment\{.*\} -->#124's first version shipped\.$/,
    );
  });
});

describe('resolveAnchorOffset stripped-segment fallback', () => {
  it('places a cross-element selection over formatted text with no hint', () => {
    // No hint skips the plain-text pass, the source holds neither the anchor
    // nor its first line as written (`**bold**`), so only the search in the
    // formatting-stripped text finds it.
    const md = '# The **bold** head\n\nBody _text_ here.\n';
    const anchor = 'The bold head\nBody text here';
    expect(md.includes('The bold head')).toBe(false);
    const offset = resolveAnchorOffset(md, anchor);
    expect(offset).toBe(md.indexOf('The'));
    expect(canPlaceAnchor(md, { text: anchor })).toBe(true);
    const out = insertComment(md, anchor, 'c', 'U');
    expect(out.indexOf('<!-- @comment')).toBe(offset);
    expect(out).toMatch(/^# <!-- @comment\{.*\} -->The \*\*bold\*\* head\n\nBody _text_ here\.\n$/);
  });
});

describe('stripInlineFormatting memo', () => {
  const doc = (n: number) => `# Doc ${n}\n\n` + 'Some `code` and **bold** prose. '.repeat(100);

  it('reuses the result for a document-sized text', () => {
    expect(stripInlineFormatting(doc(1))).toBe(stripInlineFormatting(doc(1)));
  });

  it('keeps a document memoized while short anchors with code are stripped', () => {
    const first = stripInlineFormatting(doc(2));
    for (let k = 0; k < 20; k++) stripInlineFormatting(`anchor \`x${k}\` y`);
    expect(stripInlineFormatting(doc(2))).toBe(first);
  });

  it('stays bounded', () => {
    const first = stripInlineFormatting(doc(3));
    for (let k = 0; k < 10; k++) stripInlineFormatting(doc(100 + k));
    const again = stripInlineFormatting(doc(3));
    expect(again).not.toBe(first);
    expect(again.plain).toBe(first.plain);
  });
});

describe('emphasis delimiters pair the way the renderer pairs them (#198)', () => {
  // Only a `*` or `_` the renderer pairs into emphasis disappears from the
  // rendered text. One left unpaired, as in a glob, renders literally.
  it.each([
    [
      'Copy the files under hosts/*/bin/ before the run.',
      'Copy the files under hosts/*/bin/ before the run.',
    ],
    ['You can modify_ the value later.', 'You can modify_ the value later.'],
    ['Use *.md and *.txt files', 'Use *.md and *.txt files'],
    ['Build src/**/*.ts first', 'Build src/**/*.ts first'],
    ['A footnote*', 'A footnote*'],
    ['_leading underscore', '_leading underscore'],
    ['**unclosed bold', '**unclosed bold'],
    ['file_*.txt', 'file_*.txt'],
    ['foo_bar_ baz', 'foo_bar_ baz'],
    ['\u00e9_\u00e0', '\u00e9_\u00e0'],
    ['See https://example.com/_foo_ now', 'See https://example.com/_foo_ now'],
    ['[a*b](url*)', 'a*b'],
    ['- see *.md and *em*', 'see *.md and em'],
    ['> quote *.md and _em_', 'quote *.md and em'],
  ])('keeps an unpaired delimiter in %j', (md, expected) => {
    expect(stripInlineFormatting(md).plain).toBe(expected);
  });

  it.each([
    ['This is **bold** and _em_ text', 'This is bold and em text'],
    ['__a__', 'a'],
    ['***x***', 'x'],
    ['*a **b** c*', 'a b c'],
    ['x ***b** c*', 'x b c'],
    ['*foo**bar*', 'foo**bar'],
    ['2*3*4 = 24', '234 = 24'],
    ['**two\nlines**', 'two\nlines'],
    ['**bold** and *.md', 'bold and *.md'],
    ['snake_case_name stays', 'snake_case_name stays'],
    ['a * b * c', 'a * b * c'],
  ])('drops only the paired delimiters in %j', (md, expected) => {
    expect(stripInlineFormatting(md).plain).toBe(expected);
  });

  it('drops the characters of a thematic break', () => {
    for (const rule of ['***', '___', '* * *']) {
      expect(stripInlineFormatting(`a\n\n${rule}\n\nb`).plain).not.toMatch(/[*_]/);
    }
  });

  it('maps a kept delimiter back to its source position', () => {
    const md = '**Note:** copy hosts/*/bin/ first';
    const { plain, toCleanOffset } = stripInlineFormatting(md);
    expect(toCleanOffset(plain.indexOf('*'))).toBe(md.indexOf('/*/') + 1);
  });

  it('accounts for a byte-order mark', () => {
    expect(stripInlineFormatting('\uFEFF**a** *.md').plain).toBe('\uFEFFa *.md');
  });

  it('keeps unpaired delimiters in a memoized document', () => {
    const md = 'Some `code` and **bold** prose. '.repeat(40) + '\n\nCopy hosts/*/bin/ now.';
    expect(md.length).toBeGreaterThanOrEqual(1024);
    expect(stripInlineFormatting(md).plain).toContain('Copy hosts/*/bin/ now.');
  });

  it('accepts a selection that crosses formatting and a glob', () => {
    expect(canPlaceAnchor('**bold** and *.md', { text: 'bold and *.md', offset: 0 })).toBe(true);
    const md = 'Use **hosts/*/bin/** now.';
    expect(canPlaceAnchor(md, { text: 'Use hosts/*/bin/ now.', offset: 0 })).toBe(true);
    const parsed = parseComments(
      insertComment(md, 'Use hosts/*/bin/ now.', 'which hosts?', 'User', undefined, undefined, 0),
    );
    expect(parsed.comments).toHaveLength(1);
    expect(parsed.cleanMarkdown).toBe(md);
  });

  it('places a comment on the selected occurrence, not the first raw match', () => {
    const md = '**bold** *.md; then bold *.md';
    expect(resolveAnchorOffset(md, 'bold *.md', { hintOffset: 0 })).toBe(2);
  });

  it('recovers an anchor that holds a glob', () => {
    expect(recoverAnchorAtOffset('Copy hosts/*/bin/ before the run.', 0, 0)).toBe(
      'Copy hosts/*/bin/ before the run.',
    );
  });

  it('recovers the first line of emphasis that closes on a later line', () => {
    const md = '**This is a sufficiently long first line\nwith the closing delimiter here.**';
    expect(recoverAnchorAtOffset(md, 0, 0)).toBe('This is a sufficiently long first line');
  });

  it('recovers a list continuation without its emphasis markers', () => {
    // The scanner reads a paragraph indented under a list item as indented
    // code, so the line is stripped on its own, with the document's pairing.
    const md = '- item\n\n    continuation **bold** paragraph here ok';
    expect(recoverAnchorAtOffset(md, md.indexOf('continuation'), 0)).toBe(
      'continuation bold paragraph here ok',
    );
  });

  it('recovers a line that a code span runs into or out of (#201)', () => {
    const md =
      'first `code starts\nhere` and **bold words** then `tail` end `runs *on\nto*` here.\n';
    expect(recoverAnchorAtOffset(md, md.indexOf('here'), 0)).toBe(
      'here and bold words then tail end runs *on',
    );
    expect(recoverAnchorAtOffset(md, md.indexOf('to*'), 0)).toBe('to* here.');
    const quoted = '> first ``code ` starts\n> right V<T> *x`` and *more* words\n';
    expect(recoverAnchorAtOffset(quoted, quoted.indexOf('> right'), 0)).toBe(
      'right V<T> *x and more words',
    );
    const piped = 'first `code starts\nleft | right` and more words\n';
    expect(recoverAnchorAtOffset(piped, piped.indexOf('left'), 0)).toBe(
      'left | right and more words',
    );
    // Opened by as many backticks as a fence.
    const fenced = 'see ```foo\nbar baz``` more words\n';
    expect(recoverAnchorAtOffset(fenced, fenced.indexOf('bar'), 0)).toBe('bar baz more words');
  });

  it('matches an agent anchor quoting markdown that holds a glob', () => {
    const md = 'Use **hosts/*/bin/** now.';
    const comments = [{ id: 'a', anchor: 'Use **hosts/*/bin/** now.' }] as MdComment[];
    expect(detectMissingAnchors(md, comments).has('a')).toBe(false);
  });

  it('matches an agent anchor that stops inside emphasis', () => {
    const md = '**Status: draft and pending review**';
    const comments = [{ id: 'a', anchor: '**Status: draft' }] as MdComment[];
    expect(detectMissingAnchors(md, comments).has('a')).toBe(false);
  });
});

describe('an anchor that quotes table rows reads as their cells (#536)', () => {
  it.each([
    ['| a1  | b1  |', ['a1', 'b1']],
    ['Col | Two |\n| --- | :-: |\n| a1', ['Col', 'Two', 'a1']],
    ['b1 |\n\nAfter **words**', ['b1', 'After', 'words']],
    ['`x \\| y` | z', ['x', '|', 'y', 'z']],
    ['bold** cell | b1 |\n\nAfter', ['bold', 'cell', 'b1', 'After']],
    ['Text\n\n| 1. One | # Two |', ['Text', '1.', 'One', '#', 'Two']],
  ])('%j', (anchor, words) => {
    expect(stripAnchorFormatting(anchor).map((t) => t.split(/\s+/).filter(Boolean))).toContainEqual(
      words,
    );
  });
  it('leaves an anchor with no cells alone', () => {
    expect(stripAnchorFormatting('a - b')).toEqual(['a - b']);
    expect(stripAnchorFormatting('one\n---\ntwo').join()).not.toContain('|');
  });
});

describe('strikethrough and list markers match the renderer (#200)', () => {
  it.each([
    ['Use ~a~ and b', 'Use a and b'],
    ['H~2~O', 'H2O'],
    ['Run ~~old~~ new', 'Run old new'],
    ['a ~~ b', 'a ~~ b'],
    ['x ~~~a~~~ y', 'x ~~~a~~~ y'],
    ['~~a~ b', '~~a~ b'],
    ['see ~/docs and ~/bin', 'see ~/docs and ~/bin'],
    ['approx ~5 min', 'approx ~5 min'],
  ])('drops only the paired tildes in %j', (md, expected) => {
    expect(stripInlineFormatting(md).plain).toBe(expected);
  });

  it.each([
    ['1. * foo*', 'foo*'],
    ['1. - foo', 'foo'],
    ['- 1. foo', 'foo'],
    ['- - - foo', 'foo'],
    ['* - [ ] task', 'task'],
    ['1. * [x] done', 'done'],
    ['> 1. - quoted', 'quoted'],
    ['1) foo', 'foo'],
    ['1. *foo*', 'foo'],
    ['\uFEFF1) x', '\uFEFFx'],
    ['-\n  foo', '\nfoo'],
    ['- # Title', 'Title'],
    ['1. ## Two', 'Two'],
    ['- > quote', 'quote'],
    ['- >\n  > two', '\ntwo'],
  ])('drops every list marker in %j', (md, expected) => {
    expect(stripInlineFormatting(md).plain).toBe(expected);
  });

  it.each([
    ['# Title ##', 'Title'],
    ['# Title #  \n\nNext', 'Title\n\nNext'],
    ['> ## Two ##', 'Two'],
    ['- # Title #', 'Title'],
    ['# **All bold** #', 'All bold'],
    ['# ###', ''],
    ['# a \\# b #\r\n\r\nNext', 'a # b\r\n\r\nNext'],
    // Text the parse gives no position for.
    ['# The [www.example.com] site ##', 'The [www.example.com] site'],
    ['# a\\_b@example.com', 'a_b@example.com'],
    ['#12 *fix*\n===', '#12 fix\n==='],
    // Not a closing run: no space before it, escaped, too many in front, or no
    // heading at all.
    ['####### Release ##\n===', '####### Release ##\n==='],
    ['# C#', 'C#'],
    ['# Title \\##', 'Title ##'],
    ['# Title #b', 'Title #b'],
    ['Press #', 'Press #'],
    ['```\n# Title ##\n```', '# Title ##\n'],
  ])('drops the hashes that close a heading in %j (#203)', (md, expected) => {
    expect(stripInlineFormatting(md).plain).toBe(expected);
  });

  it('keeps the anchor of a selection from a closed heading into the next block (#203)', () => {
    const md = '# Release plan ##\n\nBody text here.\n';
    const parsed = parseComments(
      insertComment(md, 'Release plan\n\nBody', 'why?', 'User', undefined, undefined, 0),
    );
    expect(parsed.cleanMarkdown).toBe(md);
    expect(parsed.comments[0].recoveredAnchor).toBeUndefined();
    expect(detectMissingAnchors(md, parsed.comments).size).toBe(0);
  });

  it.each([
    ['Release plan ##', 'Release plan'],
    ['Release plan ##\n\nBody', 'Release plan\n\nBody'],
    ['## Release plan ##', undefined],
    ['## Release plan ##\n\nBody', undefined],
  ])('keeps a quote of the source of a closed heading, %j, on it (#203)', (anchor, recovered) => {
    const md = '## Release plan ##\n\nBody text here.\n';
    const { comments } = parseComments(insertComment(md, anchor, 'why?', 'Agent'));
    expect(comments[0].recoveredAnchor).toBe(recovered);
    expect(detectMissingAnchors(md, comments).size).toBe(0);
  });

  it('keeps a quote of a short closed heading another comment is on too (#203)', () => {
    const md = '# Goals ##\n\nBody text here.\n';
    const one = insertComment(md, 'Goals', 'why?', 'User');
    const { comments } = parseComments(insertComment(one, 'Goals ##', 'and?', 'Agent'));
    expect(comments.map((c) => c.recoveredAnchor).sort()).toEqual(['Goals', undefined]);
    expect(detectMissingAnchors(md, comments).size).toBe(0);
  });

  it('does not take the words of a quote ending in hashes for the quote (#203)', () => {
    const md = 'Release plan is postponed.\n';
    const comments = [{ id: 'a', anchor: 'Release plan ##' }] as MdComment[];
    expect(detectMissingAnchors(md, comments)).toEqual(new Set(['a']));
  });

  it('accepts a selection across single-tilde strikethrough', () => {
    expect(canPlaceAnchor('Use ~a~ and b', { text: 'Use a and b', offset: 0 })).toBe(true);
  });

  it('accepts a selection in a nested list item', () => {
    expect(canPlaceAnchor('- 1. first step', { text: 'first step', offset: 0 })).toBe(true);
    const md = 'Intro\n\n1. - first step\n2. - second step';
    const parsed = parseComments(
      insertComment(md, 'first step', 'clarify', 'User', undefined, undefined, 0),
    );
    expect(parsed.comments).toHaveLength(1);
    expect(parsed.cleanMarkdown).toBe(md);
  });

  it('matches an agent anchor that stops inside strikethrough', () => {
    const md = '~~Status: draft and pending review~~';
    const comments = [{ id: 'a', anchor: '~~Status: draft' }] as MdComment[];
    expect(detectMissingAnchors(md, comments).has('a')).toBe(false);
  });
});

describe('setVerdict', () => {
  const marker =
    '<!-- @comment{"id":"d1","anchor":"cap at 3","text":"Cap?","author":"Claude","timestamp":"t","agentInitiated":true,"expectsReply":true,"sessionId":"s1","decision":{"why":"w","stakes":"blocks","options":[{"label":"Keep"},{"label":"Raise"}]}} -->';
  const doc = `# Spec\n\n${marker}cap at 3 seats.\n`;

  it('appends a verdict reply and keeps expectsReply', () => {
    const out = setVerdict(doc, 'd1', { option: 1, label: 'Raise' }, 'go to 5', 'Dennis');
    const c = parseComments(out).comments[0];
    expect(c.expectsReply).toBe(true);
    expect(c.decision?.options).toHaveLength(2);
    expect(c.replies).toHaveLength(1);
    expect(c.replies?.[0].verdict).toEqual({ option: 1, label: 'Raise' });
    expect(c.replies?.[0].text).toBe('go to 5');
    expect(c.replies?.[0].author).toBe('Dennis');
  });

  it('replaces the existing verdict reply instead of appending a second one', () => {
    const once = setVerdict(doc, 'd1', { option: 1, label: 'Raise' }, 'first', 'Dennis');
    const twice = setVerdict(once, 'd1', { discuss: true }, 'talk', 'Dennis');
    const c = parseComments(twice).comments[0];
    expect(c.replies).toHaveLength(1);
    expect(c.replies?.[0].verdict).toEqual({ discuss: true });
    expect(c.replies?.[0].text).toBe('talk');
  });

  it('leaves agent replies alone and returns input unchanged for an unknown id', () => {
    const withAgent = appendReply(doc, 'd1', {
      id: 'r-agent',
      text: 'context',
      author: 'Claude',
      timestamp: 't',
    });
    const out = setVerdict(withAgent, 'd1', { option: 0, label: 'Keep' }, '', 'Dennis');
    const c = parseComments(out).comments[0];
    expect(c.replies?.map((r) => r.id)).toContain('r-agent');
    expect(c.replies).toHaveLength(2);
    expect(setVerdict(doc, 'nope', { option: 0, label: 'Keep' }, '', 'Dennis')).toBe(doc);
  });

  it('replaces the last verdict reply when a hand edit left two', () => {
    // decisionVerdict reads the LAST verdict reply, so that is the one a new
    // choice has to overwrite: writing to the first would leave the deck
    // showing a verdict the user did not pick. Two verdict replies only
    // arrive by hand, so the fixture is written out as the file holds it.
    const replies =
      '"replies":[' +
      '{"id":"r-old","text":"stale","author":"Dennis","timestamp":"t","verdict":{"option":0}},' +
      '{"id":"r-new","text":"current","author":"Dennis","timestamp":"t","verdict":{"discuss":true}}]';
    const handEdited = doc.replace('"decision":', `${replies},"decision":`);
    expect(parseComments(handEdited).comments[0].replies).toHaveLength(2);

    const out = setVerdict(handEdited, 'd1', { option: 1, label: 'Raise' }, 'go to 5', 'Dennis');
    const c = parseComments(out).comments[0];
    expect(c.replies).toHaveLength(2);
    expect(c.replies?.[0]).toMatchObject({
      id: 'r-old',
      text: 'stale',
      verdict: { option: 0 },
    });
    expect(c.replies?.[1]).toMatchObject({
      id: 'r-new',
      text: 'go to 5',
      verdict: { option: 1, label: 'Raise' },
    });
    expect(decisionVerdict(c)).toMatchObject({
      verdict: { option: 1, label: 'Raise' },
      note: 'go to 5',
    });
  });

  describe('with a later reply', () => {
    const replies =
      '"replies":[' +
      '{"id":"r-v","text":"Q1","author":"Dennis","timestamp":"t0","agent":false,"verdict":{"discuss":true}},' +
      '{"id":"r-a","text":"A1","author":"Claude","timestamp":"t1"}]';
    const asked = doc.replace('"decision":', `${replies},"decision":`);

    it('moves a changed verdict below the agent reply', () => {
      const out = setVerdict(asked, 'd1', { discuss: true }, 'Q2', 'Dennis');
      const c = parseComments(out).comments[0];
      expect(c.replies?.map((r) => r.id)).toEqual(['r-a', 'r-v']);
      expect(c.replies?.[1]).toMatchObject({ text: 'Q2', verdict: { discuss: true } });
      expect(c.replies?.[1].timestamp).not.toBe('t0');
    });

    it('moves a switch from Discuss to an option', () => {
      const out = setVerdict(asked, 'd1', { option: 0, label: 'Keep' }, '', 'Dennis');
      const c = parseComments(out).comments[0];
      expect(c.replies?.map((r) => r.id)).toEqual(['r-a', 'r-v']);
      expect(c.replies?.[1].verdict).toEqual({ option: 0, label: 'Keep' });
    });

    it('leaves an unchanged verdict in place', () => {
      expect(setVerdict(asked, 'd1', { discuss: true }, 'Q1', 'Dennis')).toBe(asked);
    });

    it('keeps the slot when nothing follows', () => {
      const first = setVerdict(doc, 'd1', { discuss: true }, 'Q1', 'Dennis');
      const out = setVerdict(first, 'd1', { discuss: true }, 'Q2', 'Dennis');
      const before = parseComments(first).comments[0];
      const c = parseComments(out).comments[0];
      expect(c.replies).toHaveLength(1);
      expect(c.replies?.[0].id).toBe(before.replies?.[0].id);
      expect(c.replies?.[0].text).toBe('Q2');
    });
  });

  it('round-trips decision and verdict through serializeComment', () => {
    const out = setVerdict(doc, 'd1', { option: 0, label: 'Keep' }, 'ok', 'Dennis');
    const c = parseComments(out).comments[0];
    const again = parseComments(serializeComment(c) + 'cap at 3').comments[0];
    expect(again.decision).toEqual(c.decision);
    expect(again.replies?.[0].verdict).toEqual({ option: 0, label: 'Keep' });
  });
});

describe('decision markers and replies', () => {
  const dm =
    '<!-- @comment{"id":"d1","anchor":"cap at 3","text":"Cap?","author":"Claude","timestamp":"t","agentInitiated":true,"expectsReply":true,"sessionId":"s1","decision":{"why":"w","stakes":"blocks","options":[{"label":"Keep"},{"label":"Raise"}]}} -->';
  const doc = `# Spec\n\n${dm}cap at 3 seats, then more words.\n`;
  const ask =
    '<!-- @comment{"id":"a1","anchor":"cap at 3","text":"Cap?","author":"Claude","timestamp":"t","agentInitiated":true,"expectsReply":true,"sessionId":"s1"} -->';
  const askDoc = `# Spec\n\n${ask}cap at 3 seats.\n`;

  it('moveComment keeps the decision object', () => {
    const out = moveComment(doc, 'd1', 'more words');
    const c = parseComments(out).comments[0];
    expect(c.anchor).toBe('more words');
    expect(c.decision?.options).toHaveLength(2);
  });

  it('a user reply on a decision keeps expectsReply', () => {
    const c = parseComments(addReply(doc, 'd1', 'why?', 'Dennis')).comments[0];
    expect(c.expectsReply).toBe(true);
    expect(c.replies).toHaveLength(1);
  });

  it('an agent reply on a decision keeps expectsReply', () => {
    const out = appendReply(doc, 'd1', {
      id: 'r',
      text: 'because',
      author: 'Claude',
      timestamp: 't',
    });
    expect(parseComments(out).comments[0].expectsReply).toBe(true);
  });

  it('replies on a plain ask still clear expectsReply', () => {
    expect(
      parseComments(addReply(askDoc, 'a1', 'ok', 'Dennis')).comments[0].expectsReply,
    ).toBeUndefined();
    const out = appendReply(askDoc, 'a1', {
      id: 'r',
      text: 'ok',
      author: 'Claude',
      timestamp: 't',
    });
    expect(parseComments(out).comments[0].expectsReply).toBeUndefined();
  });
});

describe('moveComment carries decided', () => {
  it('keeps the decided record when the anchor moves', () => {
    const marker =
      '<!-- @comment{"id":"c1","anchor":"first","text":"t","author":"Claude","timestamp":"2026-01-01T00:00:00Z","decided":{"sentAt":"2026-11-20T10:00:00.000Z","stakes":"blocks","verdict":"option"}} -->';
    const doc = `# Doc\n\n${marker}first part and second part.\n`;
    const out = moveComment(doc, 'c1', 'second part');
    const c = parseComments(out).comments[0];
    expect(c.anchor).toBe('second part');
    expect(c.decided).toEqual({
      sentAt: '2026-11-20T10:00:00.000Z',
      stakes: 'blocks',
      verdict: 'option',
    });
  });
});

describe('clearVerdict', () => {
  const marker =
    '<!-- @comment{"id":"d1","anchor":"cap at 3","text":"Cap?","author":"Claude","timestamp":"t","agentInitiated":true,"expectsReply":true,"sessionId":"s1","decision":{"why":"w","stakes":"blocks","options":[{"label":"Keep"},{"label":"Raise"}]}} -->';
  const doc = `# Spec\n\n${marker}cap at 3 seats.\n`;

  it('takes back the answer and keeps the card pending', () => {
    const answered = setVerdict(doc, 'd1', { option: 1, label: 'Raise' }, 'go to 5', 'Dennis');
    const c = parseComments(clearVerdict(answered, 'd1')).comments[0];
    expect(decisionVerdict(c)).toBeNull();
    expect(c.replies ?? []).toHaveLength(0);
    expect(c.expectsReply).toBe(true);
    expect(c.decision?.options).toHaveLength(2);
  });

  it('drops every verdict reply a hand edit left, and keeps other replies', () => {
    const replies =
      '"replies":[' +
      '{"id":"r-old","text":"stale","author":"Dennis","timestamp":"t","verdict":{"option":0}},' +
      '{"id":"r-agent","text":"context","author":"Claude","timestamp":"t","agent":true},' +
      '{"id":"r-new","text":"current","author":"Dennis","timestamp":"t","verdict":{"discuss":true}}]';
    const handEdited = doc.replace('"decision":', `${replies},"decision":`);
    const c = parseComments(clearVerdict(handEdited, 'd1')).comments[0];
    expect(c.replies?.map((r) => r.id)).toEqual(['r-agent']);
    expect(decisionVerdict(c)).toBeNull();
  });

  it('returns the input unchanged with no verdict or an unknown id', () => {
    expect(clearVerdict(doc, 'd1')).toBe(doc);
    const answered = setVerdict(doc, 'd1', { own: true }, 'keep it', 'Dennis');
    expect(clearVerdict(answered, 'nope')).toBe(answered);
  });
});
