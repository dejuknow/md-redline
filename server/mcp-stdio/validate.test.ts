import { describe, it, expect } from 'vitest';
import {
  validateAddFilesInput,
  validateAskInput,
  validateBaselineInput,
  validateFocusInput,
  validateReviewInput,
  validateWaitInput,
} from './validate';

describe('validateReviewInput', () => {
  it('accepts comments-only input', () => {
    const res = validateReviewInput({
      filePaths: ['/tmp/a.md'],
      comments: [{ filePath: '/tmp/a.md', anchor: 'hi', text: 't' }],
    });
    expect(res.ok).toBe(true);
  });

  it('accepts replies-only input', () => {
    const res = validateReviewInput({
      filePaths: ['/tmp/a.md'],
      replies: [{ filePath: '/tmp/a.md', commentId: 'cmt_1', text: 'r' }],
    });
    expect(res.ok).toBe(true);
  });

  it('accepts sessionId in place of filePaths', () => {
    const res = validateReviewInput({
      sessionId: 'rev_1',
      replies: [{ filePath: '/tmp/a.md', commentId: 'cmt_1', text: 'r' }],
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value).toMatchObject({ sessionId: 'rev_1' });
      expect(res.value).not.toHaveProperty('filePaths');
    }
  });

  it('accepts a comment whose filePath is unknown when attaching by sessionId', () => {
    // With no filePaths to cross-check against, session membership is the
    // server's call (it rejects paths outside session.filePaths).
    const res = validateReviewInput({
      sessionId: 'rev_1',
      comments: [{ filePath: '/tmp/anything.md', anchor: 'hi', text: 't' }],
    });
    expect(res.ok).toBe(true);
  });

  it('rejects sessionId and filePaths together', () => {
    const res = validateReviewInput({
      sessionId: 'rev_1',
      filePaths: ['/tmp/a.md'],
      replies: [{ filePath: '/tmp/a.md', commentId: 'cmt_1', text: 'r' }],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatch(/either filePaths or sessionId/);
  });

  it('rejects input with neither filePaths nor sessionId', () => {
    const res = validateReviewInput({
      comments: [{ filePath: '/tmp/a.md', anchor: 'hi', text: 't' }],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatch(/filePaths/);
  });

  it('still requires comments or replies when attaching by sessionId', () => {
    const res = validateReviewInput({ sessionId: 'rev_1' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatch(/comments or replies/);
  });

  it('rejects a malformed sessionId instead of falling through to the create form', () => {
    // The dangerous shape: an agent whose sessionId came back empty, passing
    // filePaths alongside it. Selecting the form on validity rather than
    // presence made this mint the very duplicate session sessionId prevents.
    for (const bad of ['', 123, null as unknown, {} as unknown]) {
      const res = validateReviewInput({
        sessionId: bad,
        filePaths: ['/tmp/a.md'],
        replies: [{ filePath: '/tmp/a.md', commentId: 'cmt_1', text: 'r' }],
      });
      expect(res.ok, `sessionId ${JSON.stringify(bad)} should be rejected`).toBe(false);
    }
  });

  it('rejects an empty filePaths array alongside sessionId', () => {
    const res = validateReviewInput({
      sessionId: 'rev_1',
      filePaths: [],
      replies: [{ filePath: '/tmp/a.md', commentId: 'cmt_1', text: 'r' }],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatch(/either filePaths or sessionId/);
  });

  it('rejects enableResolve alongside sessionId rather than dropping it', () => {
    // An existing session keeps the mode it was created with, so silently
    // discarding the flag would tell the caller nothing went wrong.
    const res = validateReviewInput({
      sessionId: 'rev_1',
      enableResolve: true,
      replies: [{ filePath: '/tmp/a.md', commentId: 'cmt_1', text: 'r' }],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatch(/enableResolve/);
  });

  it('preserves an explicit enableResolve: false in the filePaths form', () => {
    // The server falls back to the reader's saved mode when the field is
    // absent, so collapsing false into "absent" hands an agent that asked for
    // remove mode a resolve-mode session.
    const res = validateReviewInput({
      filePaths: ['/tmp/a.md'],
      enableResolve: false,
      comments: [{ filePath: '/tmp/a.md', anchor: 'hi', text: 't' }],
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.value.enableResolve).toBe(false);
  });

  it('names both forms when neither filePaths nor sessionId is given', () => {
    const res = validateReviewInput({
      comments: [{ filePath: '/tmp/a.md', anchor: 'hi', text: 't' }],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatch(/sessionId/);
  });

  it('rejects when both comments and replies are empty', () => {
    const res = validateReviewInput({ filePaths: ['/tmp/a.md'] });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatch(/comments or replies/);
  });

  it('rejects comment filePath not in filePaths', () => {
    const res = validateReviewInput({
      filePaths: ['/tmp/a.md'],
      comments: [{ filePath: '/tmp/other.md', anchor: 'hi', text: 't' }],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatch(/not in filePaths/);
  });

  it('silently ignores waitForResponse if a stale client sends it', () => {
    const res = validateReviewInput({
      filePaths: ['/tmp/a.md'],
      comments: [{ filePath: '/tmp/a.md', anchor: 'hi', text: 't' }],
      waitForResponse: true,
    });
    expect(res.ok).toBe(true);
    // waitForResponse is no longer part of ReviewInput; the field must not appear
    if (res.ok) expect(Object.keys(res.value)).not.toContain('waitForResponse');
  });

  it('rejects empty filePaths', () => {
    const res = validateReviewInput({
      filePaths: [],
      comments: [{ filePath: '/tmp/a.md', anchor: 'hi', text: 't' }],
    });
    expect(res.ok).toBe(false);
  });

  it('rejects malformed comment shape', () => {
    const res = validateReviewInput({
      filePaths: ['/tmp/a.md'],
      comments: [{ filePath: '/tmp/a.md' }],
    });
    expect(res.ok).toBe(false);
  });

  it('rejects oversize comment anchor (DoS guard)', () => {
    const huge = 'x'.repeat(8 * 1024 + 1);
    const res = validateReviewInput({
      filePaths: ['/tmp/a.md'],
      comments: [{ filePath: '/tmp/a.md', anchor: huge, text: 't' }],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatch(/anchor.*maximum/);
  });

  it('rejects oversize reply text', () => {
    const huge = 'x'.repeat(64 * 1024 + 1);
    const res = validateReviewInput({
      filePaths: ['/tmp/a.md'],
      replies: [{ filePath: '/tmp/a.md', commentId: 'cmt_1', text: huge }],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatch(/text.*maximum/);
  });
});

describe('validateAskInput', () => {
  const validQuestion = { filePath: '/tmp/a.md', anchor: 'hi', text: 'q?' };

  it('accepts a valid ask payload', () => {
    const res = validateAskInput({ sessionId: 'rev_x', questions: [validQuestion] });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.sessionId).toBe('rev_x');
      expect(res.value.questions).toHaveLength(1);
    }
  });

  it('accepts optional author / contextBefore / contextAfter', () => {
    const res = validateAskInput({
      sessionId: 'rev_x',
      questions: [
        { ...validQuestion, author: 'Claude', contextBefore: 'before', contextAfter: 'after' },
      ],
    });
    expect(res.ok).toBe(true);
  });

  it('rejects non-object input', () => {
    const res = validateAskInput('rev_x');
    expect(res.ok).toBe(false);
  });

  it('rejects missing sessionId', () => {
    const res = validateAskInput({ questions: [validQuestion] });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatch(/sessionId/);
  });

  it('rejects empty sessionId', () => {
    const res = validateAskInput({ sessionId: '', questions: [validQuestion] });
    expect(res.ok).toBe(false);
  });

  it('rejects empty questions array', () => {
    const res = validateAskInput({ sessionId: 'rev_x', questions: [] });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatch(/non-empty/);
  });

  it('rejects question with non-string filePath', () => {
    const res = validateAskInput({
      sessionId: 'rev_x',
      questions: [{ ...validQuestion, filePath: 42 }],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatch(/filePath/);
  });

  it('rejects question with empty anchor', () => {
    const res = validateAskInput({
      sessionId: 'rev_x',
      questions: [{ ...validQuestion, anchor: '' }],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatch(/anchor/);
  });

  it('accepts a question on an existing thread (commentId instead of anchor)', () => {
    const res = validateAskInput({
      sessionId: 'rev_x',
      questions: [{ filePath: '/tmp/a.md', commentId: 'cmt_1', text: 'q?' }],
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.value.questions[0].commentId).toBe('cmt_1');
  });

  it('rejects a question with both anchor and commentId', () => {
    const res = validateAskInput({
      sessionId: 'rev_x',
      questions: [validQuestion, { ...validQuestion, commentId: 'cmt_1' }],
    });
    expect(res).toEqual({
      ok: false,
      error: 'questions[1] needs either anchor or commentId, not both',
    });
  });

  it('rejects a question with neither anchor nor commentId', () => {
    const res = validateAskInput({
      sessionId: 'rev_x',
      questions: [{ filePath: '/tmp/a.md', text: 'q?' }],
    });
    expect(res).toEqual({ ok: false, error: 'questions[0] needs an anchor or a commentId' });
  });

  it('rejects an empty commentId', () => {
    const res = validateAskInput({
      sessionId: 'rev_x',
      questions: [{ filePath: '/tmp/a.md', commentId: '', text: 'q?' }],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatch(/commentId/);
  });

  it('rejects non-string author', () => {
    const res = validateAskInput({
      sessionId: 'rev_x',
      questions: [{ ...validQuestion, author: 42 }],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatch(/author/);
  });

  it('rejects non-string contextBefore', () => {
    const res = validateAskInput({
      sessionId: 'rev_x',
      questions: [{ ...validQuestion, contextBefore: 42 }],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatch(/contextBefore/);
  });

  it('rejects non-object element in questions array', () => {
    const res = validateAskInput({ sessionId: 'rev_x', questions: ['not-an-object'] });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatch(/must be an object/);
  });

  it('rejects oversize anchor (DoS guard)', () => {
    const huge = 'x'.repeat(8 * 1024 + 1);
    const res = validateAskInput({
      sessionId: 'rev_x',
      questions: [{ ...validQuestion, anchor: huge }],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatch(/anchor.*maximum/);
  });

  it('rejects oversize text', () => {
    const huge = 'x'.repeat(64 * 1024 + 1);
    const res = validateAskInput({
      sessionId: 'rev_x',
      questions: [{ ...validQuestion, text: huge }],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatch(/text.*maximum/);
  });
});

describe('validateWaitInput', () => {
  it('accepts a valid sessionId', () => {
    const res = validateWaitInput({ sessionId: 'rev_abc123' });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.value.sessionId).toBe('rev_abc123');
  });

  it('rejects missing sessionId', () => {
    const res = validateWaitInput({});
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatch(/sessionId/);
  });

  it('rejects empty sessionId', () => {
    const res = validateWaitInput({ sessionId: '' });
    expect(res.ok).toBe(false);
  });

  it('rejects non-string sessionId', () => {
    const res = validateWaitInput({ sessionId: 42 });
    expect(res.ok).toBe(false);
  });

  it('rejects non-object input', () => {
    const res = validateWaitInput('rev_abc');
    expect(res.ok).toBe(false);
  });
});

describe('validateBaselineInput', () => {
  it('accepts filePaths with an optional agentName', () => {
    const res = validateBaselineInput({ filePaths: ['/tmp/a.md'], agentName: 'Claude' });
    expect(res).toEqual({ ok: true, value: { filePaths: ['/tmp/a.md'], agentName: 'Claude' } });
  });

  it('omits agentName when not given', () => {
    const res = validateBaselineInput({ filePaths: ['/tmp/a.md'] });
    expect(res).toEqual({ ok: true, value: { filePaths: ['/tmp/a.md'] } });
  });

  it('rejects a missing or empty filePaths', () => {
    expect(validateBaselineInput({}).ok).toBe(false);
    expect(validateBaselineInput({ filePaths: [] }).ok).toBe(false);
    expect(validateBaselineInput({ filePaths: [''] }).ok).toBe(false);
    expect(validateBaselineInput({ filePaths: [1] }).ok).toBe(false);
  });

  it('drops a non-string, null, or empty agentName', () => {
    for (const agentName of [3, null, '', '   ']) {
      expect(validateBaselineInput({ filePaths: ['/a.md'], agentName })).toEqual({
        ok: true,
        value: { filePaths: ['/a.md'] },
      });
    }
  });

  it('truncates agentName to 64 characters', () => {
    const res = validateBaselineInput({ filePaths: ['/a.md'], agentName: 'x'.repeat(80) });
    expect(res.ok).toBe(true);
    expect(res.ok && (res.value.agentName as string).length).toBe(64);
  });

  it('rejects more than 64 filePaths', () => {
    expect(validateBaselineInput({ filePaths: Array(65).fill('/a.md') }).ok).toBe(false);
  });

  it('rejects a non-object', () => {
    expect(validateBaselineInput(null).ok).toBe(false);
  });
});

describe('validateAddFilesInput (#117)', () => {
  it('accepts a session id and files', () => {
    expect(validateAddFilesInput({ sessionId: 'rev_1', filePaths: ['/d/b.md'] })).toEqual({
      ok: true,
      value: { sessionId: 'rev_1', filePaths: ['/d/b.md'] },
    });
  });

  it.each([
    [null, 'input must be an object'],
    [{ filePaths: ['/d/b.md'] }, 'sessionId must be a non-empty string'],
    [{ sessionId: '', filePaths: ['/d/b.md'] }, 'sessionId must be a non-empty string'],
    [{ sessionId: 'rev_1', filePaths: [] }, 'filePaths must be a non-empty array'],
    [{ sessionId: 'rev_1', filePaths: [''] }, 'filePaths must contain non-empty strings'],
    [{ sessionId: 'rev_1', filePaths: Array(65).fill('/d/x.md') }, 'at most 64'],
  ])('rejects %j', (input, error) => {
    const result = validateAddFilesInput(input);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain(error);
  });
});

describe('validateFocusInput', () => {
  const good = {
    filePath: '/abs/spec.md',
    decisions: [
      {
        anchor: 'cap is 3',
        question: 'Cap?',
        why: 'lever',
        stakes: 'blocks',
        options: [{ label: 'Keep' }, { label: 'Raise', detail: 'to 5' }],
        suggested: 0,
        unless: 'Seats stop mattering.',
        cites: [{ anchor: 'invites', note: 'day 1' }],
      },
    ],
    author: 'Claude',
  };

  it('accepts a full deck', () => {
    const r = validateFocusInput(good);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.decisions[0].options[1].detail).toBe('to 5');
  });

  it('takes the session to post into, and passes none on when there is none', () => {
    const joined = validateFocusInput({ ...good, sessionId: 'rev_1' });
    expect(joined).toMatchObject({ ok: true, value: { sessionId: 'rev_1' } });
    const alone = validateFocusInput(good);
    expect(alone.ok && alone.value).not.toHaveProperty('sessionId');
  });

  it('drops an enableResolve an agent still passes, rather than refusing the deck', () => {
    const r = validateFocusInput({ ...good, enableResolve: 'yes' });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).not.toHaveProperty('enableResolve');
  });

  it.each([
    [{ ...good, filePath: '' }, /filePath/],
    [{ ...good, sessionId: '' }, /sessionId must be a non-empty string/],
    [{ ...good, sessionId: null }, /sessionId must be a non-empty string/],
    [{ ...good, decisions: [] }, /decisions must have 1 to 30/],
    [{ ...good, decisions: Array.from({ length: 31 }, () => good.decisions[0]) }, /1 to 30/],
    [
      { ...good, decisions: [{ ...good.decisions[0], options: [{ label: 'a' }] }] },
      /options must have 2 to 4/,
    ],
    [{ ...good, decisions: [{ ...good.decisions[0], suggested: 5 }] }, /suggested/],
    [{ ...good, decisions: [{ ...good.decisions[0], stakes: 'big' }] }, /stakes/],
    [{ ...good, decisions: [{ ...good.decisions[0], why: '' }] }, /why/],
    [
      { ...good, decisions: [{ ...good.decisions[0], cites: [{ note: 'x' }] }] },
      /cites\[0\].anchor/,
    ],
    [
      {
        ...good,
        decisions: [
          { ...good.decisions[0], cites: Array.from({ length: 6 }, () => ({ anchor: 'a' })) },
        ],
      },
      /decisions\[0\]\.cites must have at most 5 entries/,
    ],
    [
      { ...good, decisions: [{ ...good.decisions[0], unless: undefined }] },
      /decisions\[0\]\.unless is required when suggested is set/,
    ],
    [
      { ...good, decisions: [{ ...good.decisions[0], unless: '  ' }] },
      /decisions\[0\]\.unless is required when suggested is set/,
    ],
    [
      { ...good, decisions: [{ ...good.decisions[0], unless: 'x'.repeat(8 * 1024 + 1) }] },
      /unless exceeds maximum length/,
    ],
    [{ ...good, author: 3 }, /author/],
  ])('rejects %j', (input, re) => {
    const r = validateFocusInput(input);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(re);
  });

  it('rejects an oversize options[].detail (DoS guard)', () => {
    const huge = 'x'.repeat(9000);
    const r = validateFocusInput({
      ...good,
      decisions: [
        { ...good.decisions[0], options: [{ label: 'Keep' }, { label: 'Raise', detail: huge }] },
      ],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/decisions\[0\]\.options\[1\]\.detail/);
  });

  it('rejects an oversize contextBefore (DoS guard)', () => {
    const huge = 'x'.repeat(9000);
    const r = validateFocusInput({
      ...good,
      decisions: [{ ...good.decisions[0], contextBefore: huge }],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/decisions\[0\]\.contextBefore/);
  });

  it('trims the author and caps it at 64 chars', () => {
    // The author is a byline on every card the deck writes, so an agent
    // cannot push an essay into the user's file through it.
    const r = validateFocusInput({ ...good, author: `  ${'a'.repeat(200)}  ` });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.author).toBe('a'.repeat(64));
  });

  it('drops a blank author so the route falls back to its default', () => {
    const r = validateFocusInput({ ...good, author: '   ' });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.author).toBeUndefined();
  });
});
