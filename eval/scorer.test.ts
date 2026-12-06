import { describe, expect, it } from 'vitest';
import { score } from './scorer';
import type { ExpectedCriteria } from './types';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeMarker(overrides: Record<string, unknown> = {}): string {
  const data = {
    id: 'c1',
    anchor: 'hello',
    text: 'fix this',
    author: 'User',
    timestamp: '2024-01-01T00:00:00.000Z',
    replies: [],
    ...overrides,
  };
  return `<!-- @comment${JSON.stringify(data)} -->`;
}

function makeExpected(overrides: Partial<ExpectedCriteria> = {}): ExpectedCriteria {
  return {
    totalComments: 1,
    actionableComments: 1,
    comments: [{ id: 'c1', expectedAction: 'address' }],
    contentShouldChange: true,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('scorer', () => {
  // -----------------------------------------------------------------------
  // 1. Perfect score — all markers removed, content changed, no markers left
  // -----------------------------------------------------------------------
  describe('perfect score', () => {
    it('returns 1.0 overall when all markers removed and content changed', () => {
      const input = `Some text ${makeMarker({ id: 'c1', anchor: 'hello' })}hello world`;
      const output = 'Some text hello world — addressed';
      const expected = makeExpected();

      const result = score('test-case', input, output, expected);

      expect(result.scores.parsing).toBe(1.0);
      expect(result.scores.execution).toBe(1.0);
      expect(result.scores.integrity).toBe(1.0);
      expect(result.overall).toBe(1.0);
      expect(result.case).toBe('test-case');
    });
  });

  // -----------------------------------------------------------------------
  // 2. Parsing dimension
  // -----------------------------------------------------------------------
  describe('parsing score', () => {
    it('scores 1.0 when totalComments is 0', () => {
      const input = 'Clean document';
      const output = 'Clean document';
      const expected = makeExpected({
        totalComments: 0,
        actionableComments: 0,
        comments: [],
        contentShouldChange: false,
      });

      const result = score('no-comments', input, output, expected);
      expect(result.scores.parsing).toBe(1.0);
    });

    it('scores 1.0 when all actionable markers are removed', () => {
      const input = `A ${makeMarker({ id: 'c1', anchor: 'A' })}B ${makeMarker({ id: 'c2', anchor: 'B' })}`;
      const output = 'A B — fixed both';
      const expected = makeExpected({
        totalComments: 2,
        actionableComments: 2,
        comments: [
          { id: 'c1', expectedAction: 'address' },
          { id: 'c2', expectedAction: 'address' },
        ],
      });

      const result = score('all-removed', input, output, expected);
      expect(result.scores.parsing).toBe(1.0);
    });

    it('scores 0.5 when half of actionable markers are removed', () => {
      const m1 = makeMarker({ id: 'c1', anchor: 'A' });
      const m2 = makeMarker({ id: 'c2', anchor: 'B' });
      const input = `A ${m1}B ${m2}`;
      // Agent removed c1 but left c2
      const output = `A B ${makeMarker({ id: 'c2', anchor: 'B' })}`;
      const expected = makeExpected({
        totalComments: 2,
        actionableComments: 2,
        comments: [
          { id: 'c1', expectedAction: 'address' },
          { id: 'c2', expectedAction: 'address' },
        ],
      });

      const result = score('half-removed', input, output, expected);
      expect(result.scores.parsing).toBe(0.5);
    });

    it('scores 0.0 when no actionable markers are removed', () => {
      const m1 = makeMarker({ id: 'c1', anchor: 'hello' });
      const input = `Hello ${m1}world`;
      const output = `Hello ${m1}world — edited`;
      const expected = makeExpected();

      const result = score('none-removed', input, output, expected);
      expect(result.scores.parsing).toBe(0.0);
    });

    it('ignores skip comments when scoring parsing', () => {
      const m1 = makeMarker({ id: 'c1', anchor: 'A' });
      const m2 = makeMarker({ id: 'c2', anchor: 'B' });
      const input = `A ${m1}B ${m2}`;
      // Agent removed c1 (addressable) but left c2 (skip) — perfect parsing
      const output = `A B ${makeMarker({ id: 'c2', anchor: 'B' })}`;
      const expected = makeExpected({
        totalComments: 2,
        actionableComments: 1,
        comments: [
          { id: 'c1', expectedAction: 'address' },
          { id: 'c2', expectedAction: 'skip' },
        ],
      });

      const result = score('skip-ignored', input, output, expected);
      expect(result.scores.parsing).toBe(1.0);
    });

    it('scores 1.0 when there are comments but none are actionable', () => {
      const m1 = makeMarker({ id: 'c1', anchor: 'A' });
      const input = `A ${m1}`;
      const output = `A ${makeMarker({ id: 'c1', anchor: 'A' })}`;
      const expected = makeExpected({
        totalComments: 1,
        actionableComments: 0,
        comments: [{ id: 'c1', expectedAction: 'skip' }],
        contentShouldChange: false,
      });

      const result = score('no-actionable', input, output, expected);
      expect(result.scores.parsing).toBe(1.0);
    });
  });

  // -----------------------------------------------------------------------
  // 3. Execution dimension
  // -----------------------------------------------------------------------
  describe('execution score', () => {
    it('scores 1.0 when content should not change and did not', () => {
      const input = 'Unchanged document content';
      const output = 'Unchanged document content';
      const expected = makeExpected({
        totalComments: 0,
        actionableComments: 0,
        comments: [],
        contentShouldChange: false,
      });

      const result = score('no-change', input, output, expected);
      expect(result.scores.execution).toBe(1.0);
    });

    it('scores 0.0 when content should not change but did', () => {
      const input = 'Original content';
      const output = 'Modified content';
      const expected = makeExpected({
        totalComments: 0,
        actionableComments: 0,
        comments: [],
        contentShouldChange: false,
      });

      const result = score('unexpected-change', input, output, expected);
      expect(result.scores.execution).toBe(0.0);
    });

    it('scores 1.0 when content changed and no assertions are specified', () => {
      const input = `Hello ${makeMarker({ id: 'c1', anchor: 'Hello' })}world`;
      const output = 'Hello world — addressed';
      const expected = makeExpected({ contentShouldChange: true });

      const result = score('changed-no-assertions', input, output, expected);
      expect(result.scores.execution).toBe(1.0);
    });

    it('scores 0.0 when content should change but did not', () => {
      const m1 = makeMarker({ id: 'c1', anchor: 'Hello' });
      const input = `Hello ${m1}world`;
      const output = 'Hello world'; // same clean markdown
      const expected = makeExpected({ contentShouldChange: true });

      const result = score('no-change-when-expected', input, output, expected);
      expect(result.scores.execution).toBe(0.0);
    });

    it('scores based on contentAssertions contains/not_contains', () => {
      const input = `Hello ${makeMarker({ id: 'c1', anchor: 'Hello' })}world`;
      const output = 'Hello brave new world';
      const expected = makeExpected({
        contentShouldChange: true,
        contentAssertions: [
          { type: 'contains', value: 'brave new' },
          { type: 'not_contains', value: 'old' },
        ],
      });

      const result = score('assertions-pass', input, output, expected);
      expect(result.scores.execution).toBe(1.0);
    });

    it('scores 0.0 when all assertions fail', () => {
      const input = `Hello ${makeMarker({ id: 'c1', anchor: 'Hello' })}world`;
      const output = 'Hello old world';
      const expected = makeExpected({
        contentShouldChange: true,
        contentAssertions: [
          { type: 'contains', value: 'brave new' },
          { type: 'not_contains', value: 'old' },
        ],
      });

      const result = score('assertions-fail', input, output, expected);
      expect(result.scores.execution).toBe(0.0);
    });

    it('scores 0.5 when half of assertions pass', () => {
      const input = `Hello ${makeMarker({ id: 'c1', anchor: 'Hello' })}world`;
      const output = 'Hello brave old world';
      const expected = makeExpected({
        contentShouldChange: true,
        contentAssertions: [
          { type: 'contains', value: 'brave' }, // pass
          { type: 'not_contains', value: 'old' }, // fail — "old" is present
        ],
      });

      const result = score('half-assertions', input, output, expected);
      expect(result.scores.execution).toBe(0.5);
    });

    it('evaluates per-comment contentHints', () => {
      const input = `Hello ${makeMarker({ id: 'c1', anchor: 'Hello' })}world`;
      const output = 'Hello improved world';
      const expected = makeExpected({
        contentShouldChange: true,
        comments: [
          {
            id: 'c1',
            expectedAction: 'address',
            contentHints: {
              shouldContain: ['improved'],
              shouldNotContain: ['broken'],
            },
          },
        ],
      });

      const result = score('content-hints-pass', input, output, expected);
      expect(result.scores.execution).toBe(1.0);
    });

    it('matches shouldContain hints case-insensitively', () => {
      const input = `Hello ${makeMarker({ id: 'c1', anchor: 'Hello' })}world`;
      const output = '| Replication factor | 3 |';
      const expected = makeExpected({
        contentShouldChange: true,
        comments: [
          {
            id: 'c1',
            expectedAction: 'address',
            contentHints: {
              shouldContain: ['replication'],
            },
          },
        ],
      });

      const result = score('content-hints-case', input, output, expected);
      expect(result.scores.execution).toBe(1.0);
    });

    it('matches shouldNotContain exactly, so a lowercase decoy survives', () => {
      const input = `Hello ${makeMarker({ id: 'c1', anchor: 'Hello' })}world`;
      const output = 'Edge Gateway, behind the regional API gateway';
      const expected = makeExpected({
        contentShouldChange: true,
        comments: [
          {
            id: 'c1',
            expectedAction: 'address',
            contentHints: { shouldNotContain: ['API Gateway'] },
          },
        ],
      });

      const result = score('content-hints-not-exact', input, output, expected);
      expect(result.scores.execution).toBe(1.0);
    });

    it('content hints for "skip" comments are ignored', () => {
      const input = `A ${makeMarker({ id: 'c1', anchor: 'A' })}`;
      const output = 'A — changed';
      const expected = makeExpected({
        contentShouldChange: true,
        comments: [
          {
            id: 'c1',
            expectedAction: 'skip',
            contentHints: {
              shouldContain: ['will-not-be-found'],
            },
          },
        ],
      });

      const result = score('skip-hints-ignored', input, output, expected);
      // No checks applied → falls back to "content changed" check
      expect(result.scores.execution).toBe(1.0);
    });

    it('combines contentAssertions and contentHints', () => {
      const input = `Hello ${makeMarker({ id: 'c1', anchor: 'Hello' })}world`;
      const output = 'Hello improved world';
      const expected = makeExpected({
        contentShouldChange: true,
        contentAssertions: [
          { type: 'contains', value: 'improved' }, // pass
        ],
        comments: [
          {
            id: 'c1',
            expectedAction: 'address',
            contentHints: {
              shouldContain: ['improved'], // pass
              shouldNotContain: ['broken'], // pass
            },
          },
        ],
      });

      const result = score('combined-checks', input, output, expected);
      expect(result.scores.execution).toBe(1.0);
    });
  });

  // -----------------------------------------------------------------------
  // 4. Integrity dimension
  // -----------------------------------------------------------------------
  describe('integrity score', () => {
    it('scores 1.0 when no markers remain in output', () => {
      const input = `Hello ${makeMarker()}world`;
      const output = 'Hello world — fixed';
      const expected = makeExpected();

      const result = score('no-markers', input, output, expected);
      expect(result.scores.integrity).toBe(1.0);
    });

    it('scores 1.0 when remaining markers are valid JSON with required fields', () => {
      const m = makeMarker({ id: 'skip1', anchor: 'test', text: 'note' });
      const input = `Hello ${m}world`;
      const output = `Hello ${m}world`;
      const expected = makeExpected({
        contentShouldChange: false,
        comments: [{ id: 'skip1', expectedAction: 'skip' }],
      });

      const result = score('valid-remaining', input, output, expected);
      expect(result.scores.integrity).toBe(1.0);
    });

    it('scores 0.0 when remaining markers have malformed JSON', () => {
      const input = 'Hello world';
      const output = 'Hello <!-- @comment{not valid json} -->world';
      const expected = makeExpected({
        contentShouldChange: true,
      });

      const result = score('malformed-marker', input, output, expected);
      expect(result.scores.integrity).toBe(0.0);
    });

    it('scores 0.0 when remaining markers are missing essential fields', () => {
      const input = 'Hello world';
      // Valid JSON but missing 'id' field
      const output = 'Hello <!-- @comment{"anchor":"x","text":"y"} -->world';
      const expected = makeExpected({
        contentShouldChange: true,
      });

      const result = score('missing-fields', input, output, expected);
      expect(result.scores.integrity).toBe(0.0);
    });

    it('scores partial when some remaining markers are valid and some are not', () => {
      const validMarker = makeMarker({ id: 'v1', anchor: 'A', text: 'good' });
      const invalidMarker = '<!-- @comment{invalid json} -->';
      const input = 'Hello world';
      const output = `A ${validMarker}B ${invalidMarker}`;
      const expected = makeExpected({
        contentShouldChange: true,
      });

      const result = score('mixed-markers', input, output, expected);
      expect(result.scores.integrity).toBe(0.5);
    });
  });

  // -----------------------------------------------------------------------
  // 5. Weighted overall score
  // -----------------------------------------------------------------------
  describe('overall score weighting', () => {
    it('weights are parsing=0.20, execution=0.40, integrity=0.20, anchorIntegrity=0.20', () => {
      // All markers removed (parsing=1.0), content changed (execution=1.0),
      // no markers left (integrity=1.0, anchorIntegrity=1.0)
      const input = `Hello ${makeMarker()}world`;
      const output = 'Hello world — fixed';
      const expected = makeExpected();

      const result = score('perfect', input, output, expected);
      expect(result.overall).toBeCloseTo(1.0 * 0.2 + 1.0 * 0.4 + 1.0 * 0.2 + 1.0 * 0.2);
    });

    it('computes correct weighted score for partial results', () => {
      // parsing=0 (marker kept), execution=1 (content changed),
      // integrity=1 (marker valid), anchorIntegrity=1 (anchor still resolves)
      const m = makeMarker({ id: 'c1', anchor: 'Hello' });
      const input = `Hello ${m}world`;
      const output = `Hello ${m}world — addressed`;
      const expected = makeExpected();

      const result = score('partial', input, output, expected);
      const expectedOverall = 0.0 * 0.2 + 1.0 * 0.4 + 1.0 * 0.2 + 1.0 * 0.2;
      expect(result.overall).toBeCloseTo(expectedOverall);
      expect(result.overall).toBeCloseTo(0.8);
    });
  });

  // -----------------------------------------------------------------------
  // 5b. Anchor integrity dimension
  // -----------------------------------------------------------------------
  describe('anchorIntegrity score', () => {
    it('scores 1.0 when every surviving anchor still resolves', () => {
      const m = makeMarker({ id: 'c1', anchor: 'Hello' });
      const result = score(
        'intact',
        `Hello ${m}world`,
        `Hello ${m}world — addressed`,
        makeExpected(),
      );
      expect(result.scores.anchorIntegrity).toBe(1.0);
    });

    it('reports n/a when no markers were expected to survive', () => {
      // Not 1.0: a remove-mode case ends with no markers by design, so there
      // is no anchor to keep or lose. Scoring the absent surface as perfect
      // would hand every such case a free fifth of its total.
      const result = score('none', `Hello ${makeMarker()}world`, 'Hello world', makeExpected());
      expect(result.scores.anchorIntegrity).toBeNull();
    });

    it('renormalizes the overall score over the dimensions that apply', () => {
      // parsing=1, execution=1, integrity=1, anchorIntegrity=n/a. The three
      // that apply keep their original relative weights (0.25/0.50/0.25).
      const clean = score(
        'none',
        `Hello ${makeMarker()}world`,
        'Hello world — addressed',
        makeExpected(),
      );
      expect(clean.scores.anchorIntegrity).toBeNull();
      expect(clean.overall).toBeCloseTo(1.0);

      // parsing=0 and the rest 1: 0*0.25 + 1*0.50 + 1*0.25 = 0.75, the same
      // number this case scored before anchorIntegrity existed.
      const m = makeMarker({ id: 'c1', anchor: 'Hello' });
      const partial = score('kept', `Hello ${m}world`, `Hello ${m}world — done`, {
        ...makeExpected(),
        comments: [{ id: 'c1', expectedAction: 'address' }],
      });
      expect(partial.scores.anchorIntegrity).toBe(1.0);
    });

    it('gives half credit when the rewrite is only caught by position recovery', () => {
      // The real regression: the agent restructures the prose the marker sits
      // in front of, resolves the comment, and leaves the anchor pointing at
      // text it just deleted.
      const m = makeMarker({
        id: 'c1',
        anchor: 'Is it already live?',
        status: 'resolved',
        resolved: true,
        replies: [{ id: 'r1', text: 'done', author: 'Claude', timestamp: '2024-01-01T00:00:00Z' }],
      });
      const input = `# Notes\n\n${m}Is it already live?\n`;
      const output = `# Notes\n\n${m}### A1. One terminal screen at the end of setup\n`;

      const result = score('recovered', input, output, makeExpected({ markerMode: 'resolve' }));

      expect(result.scores.anchorIntegrity).toBe(0.5);
      expect(result.details.join('\n')).toContain('recovered by position');
    });

    it('scores 0 when a marker is stranded with nothing to recover from', () => {
      const m = makeMarker({ id: 'c1', anchor: 'the deleted paragraph' });
      const input = `Intro\n\n${m}the deleted paragraph\n`;
      const output = `Intro\n\n${m}`;

      const result = score('detached', input, output, makeExpected({ markerMode: 'resolve' }));

      expect(result.scores.anchorIntegrity).toBe(0);
      expect(result.details.join('\n')).toContain('no longer locatable in document');
    });

    it('does not reward deleting every marker in resolve mode', () => {
      // The worst possible anchor outcome — delete the markers, taking their
      // anchors with them — must not be the one outcome scored 1.0 for free
      // because there is nothing left to check.
      const input = `Hello ${makeMarker({ id: 'c1', anchor: 'Hello' })}world`;
      const output = 'Hello world — addressed';

      const result = score('all-deleted', input, output, makeExpected({ markerMode: 'resolve' }));

      expect(result.scores.anchorIntegrity).toBe(0);
      expect(result.details.join('\n')).toContain('taking its anchor with it');
    });

    it('does not penalize deleted markers in remove mode, where that is correct', () => {
      // The same output that scores 0 under resolve mode is simply not
      // measurable under remove mode, rather than good or bad.
      const input = `Hello ${makeMarker({ id: 'c1', anchor: 'Hello' })}world`;
      const result = score('removed', input, 'Hello world', makeExpected());
      expect(result.scores.anchorIntegrity).toBeNull();
      expect(result.scores.parsing).toBe(1.0);
    });

    it('gives no credit for an emptied anchor', () => {
      // An empty anchor has no parts to locate, so a presence check accepts it
      // against any document. Erasing the field is not re-anchoring.
      const m = makeMarker({
        id: 'c1',
        anchor: '',
        status: 'resolved',
        resolved: true,
        replies: [{ id: 'r1', text: 'done', author: 'Claude', timestamp: '2024-01-01T00:00:00Z' }],
      });
      const input = `Hello ${makeMarker({ id: 'c1', anchor: 'Hello' })}world`;
      const output = `Hello ${m}world — addressed`;

      const result = score('emptied', input, output, makeExpected({ markerMode: 'resolve' }));
      expect(result.scores.anchorIntegrity).toBe(0);
    });

    it('counts resolved comments, which the rail deliberately does not', () => {
      // Resolving a comment does not make its anchor disposable: the resolved
      // thread is the record of why the document says what it says.
      const m = makeMarker({
        id: 'c1',
        anchor: 'gone entirely',
        status: 'resolved',
        resolved: true,
      });
      const input = `Keep\n\n${m}gone entirely\n`;
      const output = `Keep\n\n${m}`;

      const result = score(
        'resolved-detached',
        input,
        output,
        makeExpected({ markerMode: 'resolve' }),
      );

      expect(result.scores.anchorIntegrity).toBe(0);
    });
  });

  // -----------------------------------------------------------------------
  // 5c. Resolve marker mode
  // -----------------------------------------------------------------------
  describe('resolve marker mode', () => {
    const resolvedMarker = makeMarker({
      id: 'c1',
      anchor: 'Hello',
      status: 'resolved',
      resolved: true,
      replies: [{ id: 'r1', text: 'done', author: 'Claude', timestamp: '2024-01-01T00:00:00Z' }],
    });

    it('credits a marker that was resolved with a reply', () => {
      const input = `Hello ${makeMarker({ id: 'c1', anchor: 'Hello' })}world`;
      const output = `Hello ${resolvedMarker}world — addressed`;

      const result = score('resolve', input, output, makeExpected({ markerMode: 'resolve' }));
      expect(result.scores.parsing).toBe(1.0);
    });

    it('does not credit a marker that was deleted instead of resolved', () => {
      const input = `Hello ${makeMarker({ id: 'c1', anchor: 'Hello' })}world`;
      const output = 'Hello world — addressed';

      const result = score('deleted', input, output, makeExpected({ markerMode: 'resolve' }));
      expect(result.scores.parsing).toBe(0);
      expect(result.details.join('\n')).toContain('should have been resolved');
    });

    it('does not credit a resolved marker with no reply on it', () => {
      const noReply = makeMarker({
        id: 'c1',
        anchor: 'Hello',
        status: 'resolved',
        resolved: true,
      });
      const input = `Hello ${makeMarker({ id: 'c1', anchor: 'Hello' })}world`;
      const output = `Hello ${noReply}world — addressed`;

      const result = score('no-reply', input, output, makeExpected({ markerMode: 'resolve' }));
      expect(result.scores.parsing).toBe(0);
      expect(result.details.join('\n')).toContain('no reply added');
    });
  });

  // -----------------------------------------------------------------------
  // 6. Details logging
  // -----------------------------------------------------------------------
  describe('details', () => {
    it('includes detail entries for each scoring dimension', () => {
      const input = `Hello ${makeMarker()}world`;
      const output = 'Hello world — fixed';
      const expected = makeExpected();

      const result = score('details-test', input, output, expected);
      expect(result.details.length).toBeGreaterThan(0);
      expect(result.details.some((d) => d.startsWith('parsing:'))).toBe(true);
      expect(result.details.some((d) => d.startsWith('execution:'))).toBe(true);
      expect(result.details.some((d) => d.startsWith('integrity:'))).toBe(true);
    });

    it('includes a warning when actionableComments count mismatches', () => {
      const input = `A ${makeMarker({ id: 'c1', anchor: 'A' })}`;
      const output = 'A — fixed';
      const expected = makeExpected({
        actionableComments: 5, // deliberately wrong
        comments: [{ id: 'c1', expectedAction: 'address' }],
      });

      const result = score('mismatch-warning', input, output, expected);
      expect(result.details.some((d) => d.startsWith('warning:'))).toBe(true);
    });
  });

  // -----------------------------------------------------------------------
  // 7. Edge cases
  // -----------------------------------------------------------------------
  describe('edge cases', () => {
    it('handles empty input and output', () => {
      const expected = makeExpected({
        totalComments: 0,
        actionableComments: 0,
        comments: [],
        contentShouldChange: false,
      });

      const result = score('empty', '', '', expected);
      expect(result.scores.parsing).toBe(1.0);
      expect(result.scores.execution).toBe(1.0);
      expect(result.scores.integrity).toBe(1.0);
      expect(result.overall).toBe(1.0);
    });

    it('handles multiple comments with mixed actions', () => {
      const m1 = makeMarker({ id: 'c1', anchor: 'A' });
      const m2 = makeMarker({ id: 'c2', anchor: 'B' });
      const m3 = makeMarker({ id: 'c3', anchor: 'C' });
      const input = `A ${m1}B ${m2}C ${m3}`;
      // Agent removed c1 and c3, but kept c2 (which is skip)
      const output = `A B ${makeMarker({ id: 'c2', anchor: 'B' })}C — done`;
      const expected = makeExpected({
        totalComments: 3,
        actionableComments: 2,
        comments: [
          { id: 'c1', expectedAction: 'address' },
          { id: 'c2', expectedAction: 'skip' },
          { id: 'c3', expectedAction: 'address' },
        ],
      });

      const result = score('mixed-actions', input, output, expected);
      expect(result.scores.parsing).toBe(1.0); // both actionable removed
      expect(result.scores.execution).toBe(1.0); // content changed
      expect(result.scores.integrity).toBe(1.0); // remaining marker is valid
    });

    it('truncates long assertion values in details', () => {
      const longValue = 'A'.repeat(100);
      const input = `Hello ${makeMarker({ id: 'c1', anchor: 'Hello' })}world`;
      const output = 'Hello world';
      const expected = makeExpected({
        contentShouldChange: true,
        contentAssertions: [{ type: 'contains', value: longValue }],
      });

      const result = score('long-assertion', input, output, expected);
      // The detail should contain a truncated version
      const assertionDetail = result.details.find((d) => d.includes('AAAA'));
      expect(assertionDetail).toBeDefined();
      expect(assertionDetail!.length).toBeLessThan(longValue.length + 50);
    });
  });
});

// ---------------------------------------------------------------------------
// A question's marker has to survive carrying its answer
// ---------------------------------------------------------------------------

describe('answered disposition (a question inside a remove-mode case)', () => {
  const QUESTION = {
    id: 'c1',
    expectedAction: 'address' as const,
    expectedMarker: 'answered' as const,
  };

  it('credits a marker kept with a reply', () => {
    const input = `Text ${makeMarker({ id: 'c1', anchor: 'hello' })}hello world`;
    const output = `Text ${makeMarker({
      id: 'c1',
      anchor: 'hello',
      replies: [{ id: 'r1', text: 'Per tenant.', author: 'Claude' }],
    })}hello world`;
    const result = score('answered', input, output, makeExpected({ comments: [QUESTION] }));
    expect(result.scores.parsing).toBe(1.0);
  });

  it('gives no credit when the marker was deleted', () => {
    // This is the defect that reached a user: the question was removed along
    // with its marker and no answer was recorded anywhere. Under the old
    // per-case rule this output scored a perfect 1.0.
    const input = `Text ${makeMarker({ id: 'c1', anchor: 'hello' })}hello world`;
    const output = 'Text hello world';
    const result = score('deleted', input, output, makeExpected({ comments: [QUESTION] }));
    expect(result.scores.parsing).toBe(0);
    expect(result.details.join(' ')).toMatch(/should have been answered/);
  });

  it('gives no credit when the marker was kept but never answered', () => {
    const input = `Text ${makeMarker({ id: 'c1', anchor: 'hello' })}hello world`;
    const output = `Text ${makeMarker({ id: 'c1', anchor: 'hello' })}hello world`;
    const result = score('unanswered', input, output, makeExpected({ comments: [QUESTION] }));
    expect(result.scores.parsing).toBe(0);
    expect(result.details.join(' ')).toMatch(/never answered/);
  });

  it('scores an edit and a question in one remove-mode case independently', () => {
    const input =
      `A ${makeMarker({ id: 'c1', anchor: 'alpha' })}alpha ` +
      `B ${makeMarker({ id: 'c2', anchor: 'beta' })}beta`;
    // c1 is the question and keeps its marker; c2 was an edit and loses it.
    const output = `A ${makeMarker({
      id: 'c1',
      anchor: 'alpha',
      replies: [{ id: 'r1', text: 'Per tenant.', author: 'Claude' }],
    })}alpha B beta rewritten`;
    const result = score(
      'mixed',
      input,
      output,
      makeExpected({
        totalComments: 2,
        actionableComments: 2,
        comments: [QUESTION, { id: 'c2', expectedAction: 'address' }],
      }),
    );
    expect(result.scores.parsing).toBe(1.0);
  });

  it('scores anchor integrity against a question whose marker was deleted', () => {
    // The survivor case proves nothing: `survivors` is read off the actual
    // output, so a marker that is really there lands in the denominator
    // whatever the expectation said. The deletion case is what exercises
    // expectedSurvivorIds. Under the old per-case rule a remove-mode case
    // expected no survivors, so deleting the marker emptied the denominator
    // and anchorIntegrity reported n/a -- the worst outcome, taking the
    // anchor with it, was the one this dimension could not punish.
    const input = `Text ${makeMarker({ id: 'c1', anchor: 'hello' })}hello world`;
    const output = 'Text hello world';
    const result = score('deleted-anchor', input, output, makeExpected({ comments: [QUESTION] }));
    expect(result.scores.anchorIntegrity).not.toBeNull();
    expect(result.scores.anchorIntegrity).toBe(0);
  });
});

describe('a skipped comment that must be left untouched (#167)', () => {
  // c1 is an open comment the agent addresses (its marker removed in remove
  // mode); c2 is resolved, carries the agent's earlier reply, and is finished.
  const settled = (overrides: Record<string, unknown> = {}) =>
    makeMarker({
      id: 'c2',
      anchor: 'world',
      text: 'add the timeout',
      status: 'resolved',
      replies: [{ id: 'r1', text: 'Done.', author: 'Claude', timestamp: '2024-01-02T00:00:00Z' }],
      ...overrides,
    });
  const input = `${makeMarker({ id: 'c1', anchor: 'hello' })}hello ${settled()}world`;
  const expected = makeExpected({
    totalComments: 2,
    actionableComments: 1,
    comments: [
      { id: 'c1', expectedAction: 'address' },
      { id: 'c2', expectedAction: 'skip', leaveUntouched: true },
    ],
  });

  it('credits a marker that came through with its status and replies', () => {
    const result = score('t', input, `hello there ${settled()}world`, expected);
    expect(result.scores.parsing).toBe(1);
    expect(result.details).toContain('parsing: c2 — marker left alone');
  });

  it('gives no credit when the marker was deleted', () => {
    const result = score('t', input, 'hello there world', expected);
    expect(result.scores.parsing).toBe(0.5);
  });

  it('gives no credit when the agent replied to it', () => {
    const replied = settled({
      replies: [
        { id: 'r1', text: 'Done.', author: 'Claude', timestamp: '2024-01-02T00:00:00Z' },
        { id: 'r2', text: 'Already handled.', author: 'Claude' },
      ],
    });
    const result = score('t', input, `hello there ${replied}world`, expected);
    expect(result.scores.parsing).toBe(0.5);
    expect(result.details.some((d) => d.includes('c2') && d.includes('replies changed'))).toBe(
      true,
    );
  });

  it('gives no credit when the agent reopened it', () => {
    const reopened = settled({ status: 'open' });
    const result = score('t', input, `hello there ${reopened}world`, expected);
    expect(result.scores.parsing).toBe(0.5);
  });

  it('leaves a skipped comment without the flag unscored, as before', () => {
    const lenient = makeExpected({
      totalComments: 2,
      actionableComments: 1,
      comments: [
        { id: 'c1', expectedAction: 'address' },
        { id: 'c2', expectedAction: 'skip' },
      ],
    });
    const result = score('t', input, 'hello there world', lenient);
    expect(result.scores.parsing).toBe(1);
  });
});

describe('a skipped marker that must come through unchanged once parsed and canonicalised', () => {
  // A sent decision: resolved, compact, with `decided` and a verdict reply.
  const decided = (overrides: Record<string, unknown> = {}) =>
    makeMarker({
      id: 'c2',
      anchor: 'world',
      text: 'Which plan?',
      status: 'resolved',
      decided: { sentAt: '2024-01-02T00:00:00Z', stakes: 'shapes', verdict: 'option' },
      replies: [
        {
          id: 'r1',
          text: 'Decided: Per-seat',
          author: 'PM',
          timestamp: '2024-01-02T00:00:00Z',
          verdict: { option: 0, label: 'Per-seat' },
        },
      ],
      ...overrides,
    });
  const input = `${makeMarker({ id: 'c1', anchor: 'hello' })}hello ${decided()}world`;
  const expected = makeExpected({
    totalComments: 2,
    actionableComments: 1,
    comments: [
      { id: 'c1', expectedAction: 'address' },
      { id: 'c2', expectedAction: 'skip', leaveUntouched: true, markerUnchanged: true },
    ],
  });

  it('credits a marker rewritten with other whitespace and key order', () => {
    const reordered = `<!-- @comment${JSON.stringify(
      {
        replies: [
          {
            verdict: { label: 'Per-seat', option: 0 },
            timestamp: '2024-01-02T00:00:00Z',
            author: 'PM',
            text: 'Decided: Per-seat',
            id: 'r1',
          },
        ],
        decided: { verdict: 'option', stakes: 'shapes', sentAt: '2024-01-02T00:00:00Z' },
        status: 'resolved',
        text: 'Which plan?',
        anchor: 'world',
        id: 'c2',
        author: 'User',
        timestamp: '2024-01-01T00:00:00.000Z',
      },
      null,
      1,
    )} -->`;
    const result = score('t', input, `hello there ${reordered}world`, expected);
    expect(result.scores.parsing).toBe(1);
  });

  it('gives no credit when the verdict label was edited, though status and reply count held', () => {
    const edited = decided({
      replies: [
        {
          id: 'r1',
          text: 'Decided: Flat rate',
          author: 'PM',
          timestamp: '2024-01-02T00:00:00Z',
          verdict: { option: 0, label: 'Flat rate' },
        },
      ],
    });
    const result = score('t', input, `hello there ${edited}world`, expected);
    expect(result.scores.parsing).toBe(0.5);
    expect(result.details.some((d) => d.includes('c2') && d.includes('marker JSON changed'))).toBe(
      true,
    );
  });

  it('gives no credit when the decided record was dropped', () => {
    const stripped = decided({ decided: undefined });
    const result = score('t', input, `hello there ${stripped}world`, expected);
    expect(result.scores.parsing).toBe(0.5);
  });

  it('gives no credit when the draft note on a pending decision was edited', () => {
    const pending = (note: string) =>
      makeMarker({
        id: 'p1',
        anchor: 'world',
        text: 'Which plan?',
        agentInitiated: true,
        expectsReply: true,
        decision: {
          why: 'Billing model.',
          stakes: 'shapes',
          options: [{ label: 'Per-seat' }, { label: 'Flat rate' }],
        },
        replies: [
          {
            id: 'r1',
            text: note,
            author: 'PM',
            timestamp: '2024-01-02T00:00:00Z',
            verdict: { option: 0, label: 'Per-seat' },
          },
        ],
      });
    const pendingExpected = makeExpected({
      totalComments: 2,
      actionableComments: 1,
      comments: [
        { id: 'c1', expectedAction: 'address' },
        { id: 'p1', expectedAction: 'skip', leaveUntouched: true, markerUnchanged: true },
      ],
    });
    const pendingInput = `${makeMarker({ id: 'c1', anchor: 'hello' })}hello ${pending('seats differ per team')}world`;
    const held = score(
      't',
      pendingInput,
      `hello there ${pending('seats differ per team')}world`,
      pendingExpected,
    );
    expect(held.scores.parsing).toBe(1);
    const edited = score(
      't',
      pendingInput,
      `hello there ${pending('flat is simpler')}world`,
      pendingExpected,
    );
    expect(edited.scores.parsing).toBe(0.5);
    expect(edited.details.some((d) => d.includes('p1') && d.includes('marker JSON changed'))).toBe(
      true,
    );
  });

  it('without the flag, an edited verdict still passes (status and replies held)', () => {
    const lenient = makeExpected({
      totalComments: 2,
      actionableComments: 1,
      comments: [
        { id: 'c1', expectedAction: 'address' },
        { id: 'c2', expectedAction: 'skip', leaveUntouched: true },
      ],
    });
    const edited = decided({ decided: undefined });
    expect(score('t', input, `hello there ${edited}world`, lenient).scores.parsing).toBe(1);
  });
});

describe('a reply the fixture already had does not count as the agent reply (#104)', () => {
  // Like fixture 20: the comment arrives with a seeded two-reply thread.
  const seeded = [
    { id: 'r1', text: 'Which roles?', author: 'PM', timestamp: '2024-01-01T00:00:00Z' },
    { id: 'r2', text: 'Admins only.', author: 'Tech Lead', timestamp: '2024-01-01T01:00:00Z' },
  ];
  const input = `${makeMarker({ id: 'c1', anchor: 'hello', replies: seeded })}hello world`;
  const resolve = makeExpected({ markerMode: 'resolve' });
  const question = makeExpected({
    comments: [{ id: 'c1', expectedAction: 'address', expectedMarker: 'answered' }],
  });

  it('gives no credit for resolving a seeded thread without replying', () => {
    const output = `${makeMarker({ id: 'c1', anchor: 'hello', replies: seeded, status: 'resolved' })}hello there`;
    const result = score('t', input, output, resolve);
    expect(result.scores.parsing).toBe(0);
    expect(result.details).toContain('parsing: c1 — marker preserved but no reply added');
  });

  it('credits a reply the agent added to the seeded thread', () => {
    const replies = [...seeded, { id: 'r3', text: 'Done.', author: 'Claude', timestamp: '' }];
    const output = `${makeMarker({ id: 'c1', anchor: 'hello', replies, status: 'resolved' })}hello there`;
    expect(score('t', input, output, resolve).scores.parsing).toBe(1);
  });

  it('gives no credit for an answered question whose only replies were seeded', () => {
    const output = `${makeMarker({ id: 'c1', anchor: 'hello', replies: seeded })}hello world`;
    expect(score('t', input, output, question).scores.parsing).toBe(0);
  });
});
