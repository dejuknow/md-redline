import { describe, it, expect, vi, beforeEach } from 'vitest';
import { handleRequestReviewToolCall } from './mcp-stdio';
import type { AskWaitResult, MdrClient } from './mcp-stdio/types';
import {
  handleAddFilesToolCall,
  handleAskToolCall,
  handleBaselineToolCall,
  handleFocusToolCall,
  handleReviewToolCall,
  handleWaitToolCall,
  __resetOpenedBrowserUrlsForTests,
} from './mcp-stdio/handler';
import { createMdrClient, ServerUnreachableError } from './mcp-stdio/client';

// The handler module keeps a process-scoped set of URLs it has already
// opened the browser for. Reset between tests so reused session IDs
// (rev_1 etc.) don't cross-contaminate.
beforeEach(() => __resetOpenedBrowserUrlsForTests());

describe('handleRequestReviewToolCall', () => {
  function makeReviewClient(overrides: Partial<MdrClient> = {}): MdrClient {
    return {
      grantAccess: vi.fn(),
      createSession: vi.fn(),
      waitForSession: vi.fn(),
      abortSession: vi.fn(),
      postAgentComments: vi.fn(),
      waitForAsk: vi.fn(),
      postReview: vi.fn(),
      releaseAsk: vi.fn(),
      waitForReview: vi.fn(),
      captureBaseline: vi.fn(),
      getSessionFilePaths: vi.fn().mockResolvedValue([]),
      listBaselines: vi.fn().mockResolvedValue({ baselines: [] }),
      postFocus: vi.fn(),
      ...overrides,
    } as MdrClient;
  }

  it('returns batch prompt with sessionId and continue instruction', async () => {
    const client = makeReviewClient({
      grantAccess: vi.fn().mockResolvedValue(undefined),
      createSession: vi.fn().mockResolvedValue({ sessionId: 'rev_1', url: '/?review=rev_1' }),
      waitForSession: vi.fn().mockResolvedValue({
        status: 'batch',
        prompt: 'BATCH PROMPT',
        commentIds: ['c1', 'c2'],
      }),
      abortSession: vi.fn(),
    });
    const openInBrowser = vi.fn().mockResolvedValue(undefined);

    const result = await handleRequestReviewToolCall(
      { mode: 'new', filePaths: ['/abs/a.md'], enableResolve: false },
      { client, openInBrowser, baseUrl: 'http://localhost:5188' },
    );

    expect(result.content[0].text).toContain('BATCH PROMPT');
    expect(result.content[0].text).toContain('rev_1');
    expect(result.content[0].text).toContain('mdr_request_review');
  });

  it('returns done prompt without continue instruction when user finishes', async () => {
    const client = makeReviewClient({
      grantAccess: vi.fn().mockResolvedValue(undefined),
      createSession: vi.fn().mockResolvedValue({ sessionId: 'rev_1', url: '/?review=rev_1' }),
      waitForSession: vi.fn().mockResolvedValue({
        status: 'done',
        prompt: 'FINAL PROMPT',
      }),
      abortSession: vi.fn(),
    });
    const openInBrowser = vi.fn().mockResolvedValue(undefined);

    const result = await handleRequestReviewToolCall(
      { mode: 'new', filePaths: ['/abs/a.md'], enableResolve: false },
      { client, openInBrowser, baseUrl: 'http://localhost:5188' },
    );

    expect(result.content[0].text).toContain('FINAL PROMPT');
    expect(result.content[0].text).not.toContain('mdr_request_review');
  });

  it('returns proceed message when user finishes with no comments', async () => {
    const client = makeReviewClient({
      grantAccess: vi.fn().mockResolvedValue(undefined),
      createSession: vi.fn().mockResolvedValue({ sessionId: 'rev_1', url: '/?review=rev_1' }),
      waitForSession: vi.fn().mockResolvedValue({ status: 'done' }),
      abortSession: vi.fn(),
    });
    const openInBrowser = vi.fn().mockResolvedValue(undefined);

    const result = await handleRequestReviewToolCall(
      { mode: 'new', filePaths: ['/abs/a.md'], enableResolve: false },
      { client, openInBrowser, baseUrl: 'http://localhost:5188' },
    );

    expect(result.content[0].text).toContain('no more feedback');
    expect(result.content[0].text).not.toContain('mdr_request_review');
  });

  it('continue mode skips session creation and waits for next batch', async () => {
    const client = makeReviewClient({
      waitForSession: vi.fn().mockResolvedValue({
        status: 'batch',
        prompt: 'SECOND BATCH',
        commentIds: ['c3'],
      }),
    });
    const openInBrowser = vi.fn();

    const result = await handleRequestReviewToolCall(
      { mode: 'continue', sessionId: 'rev_existing' },
      { client, openInBrowser, baseUrl: 'http://localhost:5188' },
    );

    // Should NOT create a session or open browser
    expect(client.grantAccess).not.toHaveBeenCalled();
    expect(client.createSession).not.toHaveBeenCalled();
    expect(openInBrowser).not.toHaveBeenCalled();

    // Should wait for session and return the batch result
    expect(client.waitForSession).toHaveBeenCalledWith('rev_existing', 90, undefined);
    expect(result.content[0].text).toContain('SECOND BATCH');
    expect(result.content[0].text).toContain('rev_existing');
  });

  it('continue mode returns done when user finishes', async () => {
    const client = makeReviewClient({
      waitForSession: vi.fn().mockResolvedValue({ status: 'done', prompt: 'FINAL' }),
    });
    const openInBrowser = vi.fn();

    const result = await handleRequestReviewToolCall(
      { mode: 'continue', sessionId: 'rev_existing' },
      { client, openInBrowser, baseUrl: 'http://localhost:5188' },
    );

    expect(result.content[0].text).toContain('FINAL');
    expect(result.content[0].text).not.toContain('mdr_request_review');
  });

  it('names the review to come back to when the connection is lost on the first call (#506)', async () => {
    const lost = new ServerUnreachableError('http://localhost:5188', 'ECONNRESET');
    const client = makeReviewClient({
      createSession: vi.fn().mockResolvedValue({ sessionId: 'rev_1', url: '/?review=rev_1' }),
      waitForSession: vi.fn().mockRejectedValue(lost),
    });
    const result = await handleRequestReviewToolCall(
      { mode: 'new', filePaths: ['/abs/a.md'], enableResolve: false },
      { client, openInBrowser: vi.fn(), baseUrl: 'http://localhost:5188' },
    );
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('with sessionId "rev_1" (no filePaths)');
  });

  it('returns still-waiting message with sessionId when wait times out (pending)', async () => {
    const client = {
      grantAccess: vi.fn().mockResolvedValue(undefined),
      createSession: vi.fn().mockResolvedValue({ sessionId: 'rev_1', url: '/?review=rev_1' }),
      waitForSession: vi.fn().mockResolvedValue({ status: 'pending' }),
      abortSession: vi.fn(),
      postAgentComments: vi.fn(),
      waitForAsk: vi.fn(),
      postReview: vi.fn(),
      releaseAsk: vi.fn(),
      waitForReview: vi.fn(),
      captureBaseline: vi.fn(),
      getSessionFilePaths: vi.fn().mockResolvedValue([]),
      listBaselines: vi.fn().mockResolvedValue({ baselines: [] }),
      addSessionFiles: vi.fn(),
      postFocus: vi.fn(),
    };
    const openInBrowser = vi.fn().mockResolvedValue(undefined);

    const result = await handleRequestReviewToolCall(
      { mode: 'new', filePaths: ['/abs/a.md'], enableResolve: false },
      { client, openInBrowser, baseUrl: 'http://localhost:5188' },
    );

    expect(result.content[0].text).toContain('rev_1');
    expect(result.content[0].text).toContain('mdr_request_review');
    expect(result.content[0].text).not.toContain('FINAL PROMPT');
    expect(result.content[0].text).not.toContain('Review handed off');
    // The pending message must forbid the agent from reading/editing the
    // in-review files, otherwise it will pick up unsubmitted @comment
    // markers the user is still typing.
    expect(result.content[0].text).toMatch(/do not have permission to read/);
    expect(result.content[0].text).toMatch(/not yours to act on/);
    expect(result.content[0].text).toMatch(/"batch" or "done"/);
  });

  it('continue mode returns still-waiting when poll times out (pending)', async () => {
    const client = {
      grantAccess: vi.fn(),
      createSession: vi.fn(),
      waitForSession: vi.fn().mockResolvedValue({ status: 'pending' }),
      abortSession: vi.fn(),
      postAgentComments: vi.fn(),
      waitForAsk: vi.fn(),
      postReview: vi.fn(),
      releaseAsk: vi.fn(),
      waitForReview: vi.fn(),
      captureBaseline: vi.fn(),
      getSessionFilePaths: vi.fn().mockResolvedValue([]),
      listBaselines: vi.fn().mockResolvedValue({ baselines: [] }),
      addSessionFiles: vi.fn(),
      postFocus: vi.fn(),
    };
    const openInBrowser = vi.fn();

    const result = await handleRequestReviewToolCall(
      { mode: 'continue', sessionId: 'rev_existing' },
      { client, openInBrowser, baseUrl: 'http://localhost:5188' },
    );

    expect(result.content[0].text).toContain('rev_existing');
    expect(result.content[0].text).toContain('mdr_request_review');
    expect(result.content[0].text).toMatch(/do not have permission to read/);
  });

  it('continue mode returns abort message when session is aborted', async () => {
    const client = makeReviewClient({
      waitForSession: vi.fn().mockResolvedValue({ status: 'aborted', reason: 'user_cancelled' }),
    });
    const openInBrowser = vi.fn();

    const result = await handleRequestReviewToolCall(
      { mode: 'continue', sessionId: 'rev_existing' },
      { client, openInBrowser, baseUrl: 'http://localhost:5188' },
    );

    expect(client.grantAccess).not.toHaveBeenCalled();
    expect(result.content[0].text).toContain('not completed');
    expect(result.content[0].text).toContain('cancelled');
  });

  it('calls sendProgress once up front when a callback is provided', async () => {
    const client = makeReviewClient({
      grantAccess: vi.fn().mockResolvedValue(undefined),
      createSession: vi.fn().mockResolvedValue({ sessionId: 'rev_1', url: '/?review=rev_1' }),
      waitForSession: vi.fn().mockResolvedValue({ status: 'done', prompt: 'X' }),
      abortSession: vi.fn(),
    });
    const openInBrowser = vi.fn().mockResolvedValue(undefined);
    const sendProgress = vi.fn();

    await handleRequestReviewToolCall(
      { mode: 'new', filePaths: ['/abs/a.md'], enableResolve: false },
      { client, openInBrowser, baseUrl: 'http://localhost:5188', sendProgress },
    );

    expect(sendProgress).toHaveBeenCalled();
    // First call is the "waiting" message with the URL.
    expect(sendProgress.mock.calls[0][0]).toContain('waiting');
    expect(sendProgress.mock.calls[0][0]).toContain('http://localhost:5188/?review=rev_1');
  });

  it('continues calling sendProgress on an interval while the wait is in flight', async () => {
    // Run with fake timers so we can advance time deterministically.
    vi.useFakeTimers();
    try {
      let resolveWait: ((r: { status: 'done'; prompt: string }) => void) | undefined;
      const waitPromise = new Promise<{ status: 'done'; prompt: string }>((r) => {
        resolveWait = r;
      });

      const client = makeReviewClient({
        grantAccess: vi.fn().mockResolvedValue(undefined),
        createSession: vi.fn().mockResolvedValue({ sessionId: 'rev_1', url: '/?review=rev_1' }),
        waitForSession: vi.fn().mockReturnValue(waitPromise),
        abortSession: vi.fn(),
      });
      const openInBrowser = vi.fn().mockResolvedValue(undefined);
      const sendProgress = vi.fn();

      const promise = handleRequestReviewToolCall(
        { mode: 'new', filePaths: ['/abs/a.md'], enableResolve: false },
        { client, openInBrowser, baseUrl: 'http://localhost:5188', sendProgress },
      );

      // Flush the immediate progress ping (the "waiting for your review" line).
      await vi.advanceTimersByTimeAsync(0);
      expect(sendProgress).toHaveBeenCalledTimes(1);

      // Advance 25s: the 10s interval should fire twice (at 10s and 20s).
      await vi.advanceTimersByTimeAsync(25_000);
      expect(sendProgress.mock.calls.length).toBeGreaterThanOrEqual(3);
      expect(sendProgress.mock.calls[1][0]).toContain('10s elapsed');
      expect(sendProgress.mock.calls[2][0]).toContain('20s elapsed');

      // Resolve the wait so the handler finishes and the interval is cleared.
      resolveWait?.({ status: 'done', prompt: 'DONE' });
      await vi.advanceTimersByTimeAsync(0);
      await promise;

      // After resolution, advancing time must NOT fire any more progress calls.
      const callsAfterResolve = sendProgress.mock.calls.length;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(sendProgress.mock.calls.length).toBe(callsAfterResolve);
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns a descriptive not-completed result when the session is aborted by the user', async () => {
    const client = makeReviewClient({
      grantAccess: vi.fn().mockResolvedValue(undefined),
      createSession: vi.fn().mockResolvedValue({ sessionId: 'rev_1', url: '/?review=rev_1' }),
      waitForSession: vi.fn().mockResolvedValue({ status: 'aborted', reason: 'user_cancelled' }),
      abortSession: vi.fn(),
    });
    const openInBrowser = vi.fn().mockResolvedValue(undefined);

    const result = await handleRequestReviewToolCall(
      { mode: 'new', filePaths: ['/abs/a.md'], enableResolve: false },
      { client, openInBrowser, baseUrl: 'http://localhost:5188' },
    );

    expect(result.content[0].text).toContain('not completed');
    expect(result.content[0].text).toContain('cancelled');
    expect(result.content[0].text).toContain('Continue with your original plan');
    expect(result.isError).toBeUndefined();
  });

  it('returns a descriptive not-completed result when the browser disconnected', async () => {
    const client = makeReviewClient({
      grantAccess: vi.fn().mockResolvedValue(undefined),
      createSession: vi.fn().mockResolvedValue({ sessionId: 'rev_1', url: '/?review=rev_1' }),
      waitForSession: vi
        .fn()
        .mockResolvedValue({ status: 'aborted', reason: 'browser_disconnected' }),
      abortSession: vi.fn(),
    });
    const openInBrowser = vi.fn().mockResolvedValue(undefined);

    const result = await handleRequestReviewToolCall(
      { mode: 'new', filePaths: ['/abs/a.md'], enableResolve: false },
      { client, openInBrowser, baseUrl: 'http://localhost:5188' },
    );

    expect(result.content[0].text).toContain('browser tab was closed');
  });

  it('throws on createSession failure with the underlying error message', async () => {
    const client = makeReviewClient({
      grantAccess: vi.fn().mockResolvedValue(undefined),
      createSession: vi.fn().mockRejectedValue(new Error('Access denied: outside roots')),
    });
    const openInBrowser = vi.fn();

    await expect(
      handleRequestReviewToolCall(
        { mode: 'new', filePaths: ['/abs/a.md'], enableResolve: false },
        { client, openInBrowser, baseUrl: 'http://localhost:5188' },
      ),
    ).rejects.toThrow(/Access denied/);
  });

  it('throws on grantAccess failure with the underlying error message', async () => {
    const client = makeReviewClient({
      grantAccess: vi
        .fn()
        .mockRejectedValue(new Error('Cannot grant access outside allowed directories')),
    });
    const openInBrowser = vi.fn();

    await expect(
      handleRequestReviewToolCall(
        { mode: 'new', filePaths: ['/etc/passwd'], enableResolve: false },
        { client, openInBrowser, baseUrl: 'http://localhost:5188' },
      ),
    ).rejects.toThrow(/Cannot grant access outside allowed directories/);

    // createSession must not be reached if access is denied.
    expect(client.createSession).not.toHaveBeenCalled();
  });

  it('calls abortSession when the cancellation signal fires mid-wait', async () => {
    const controller = new AbortController();
    let resolveWait: ((r: { status: 'aborted'; reason: 'user_cancelled' }) => void) | undefined;
    const waitPromise = new Promise<{ status: 'aborted'; reason: 'user_cancelled' }>((r) => {
      resolveWait = r;
    });

    const client = makeReviewClient({
      grantAccess: vi.fn().mockResolvedValue(undefined),
      createSession: vi.fn().mockResolvedValue({ sessionId: 'rev_1', url: '/?review=rev_1' }),
      waitForSession: vi.fn().mockReturnValue(waitPromise),
      abortSession: vi.fn().mockImplementation(async (sessionId: string) => {
        expect(sessionId).toBe('rev_1');
        // Simulate the server resolving the long-poll once abort fires.
        resolveWait?.({ status: 'aborted', reason: 'user_cancelled' });
      }),
    });
    const openInBrowser = vi.fn().mockResolvedValue(undefined);

    // Fire the signal shortly after the handler starts waiting.
    setTimeout(() => controller.abort(), 5);

    const result = await handleRequestReviewToolCall(
      { mode: 'new', filePaths: ['/abs/a.md'], enableResolve: false },
      {
        client,
        openInBrowser,
        baseUrl: 'http://localhost:5188',
        signal: controller.signal,
      },
    );

    expect(client.abortSession).toHaveBeenCalledWith('rev_1');
    expect(result.content[0].text).toContain('Review was not completed');
    expect(result.content[0].text).toContain('cancelled');
  });

  it('skips openInBrowser when createSession returns created: false (dedup)', async () => {
    const client = makeReviewClient({
      grantAccess: vi.fn().mockResolvedValue(undefined),
      createSession: vi
        .fn()
        .mockResolvedValue({ sessionId: 'rev_1', url: '/?review=rev_1', created: false }),
      waitForSession: vi.fn().mockResolvedValue({ status: 'done', prompt: 'X' }),
      abortSession: vi.fn(),
    });
    const openInBrowser = vi.fn().mockResolvedValue(undefined);

    await handleRequestReviewToolCall(
      { mode: 'new', filePaths: ['/abs/a.md'], enableResolve: false },
      { client, openInBrowser, baseUrl: 'http://localhost:5188' },
    );

    expect(openInBrowser).not.toHaveBeenCalled();
  });

  it('calls abortSession immediately if the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();

    let resolveWait: ((r: { status: 'aborted'; reason: 'user_cancelled' }) => void) | undefined;
    const waitPromise = new Promise<{ status: 'aborted'; reason: 'user_cancelled' }>((r) => {
      resolveWait = r;
    });

    const client = makeReviewClient({
      grantAccess: vi.fn().mockResolvedValue(undefined),
      createSession: vi.fn().mockResolvedValue({ sessionId: 'rev_1', url: '/?review=rev_1' }),
      waitForSession: vi.fn().mockReturnValue(waitPromise),
      abortSession: vi.fn().mockImplementation(async () => {
        resolveWait?.({ status: 'aborted', reason: 'user_cancelled' });
      }),
    });
    const openInBrowser = vi.fn().mockResolvedValue(undefined);

    const result = await handleRequestReviewToolCall(
      { mode: 'new', filePaths: ['/abs/a.md'], enableResolve: false },
      {
        client,
        openInBrowser,
        baseUrl: 'http://localhost:5188',
        signal: controller.signal,
      },
    );

    expect(client.abortSession).toHaveBeenCalled();
    expect(result.content[0].text).toContain('Review was not completed');
  });

  describe('missing baseline note', () => {
    it('appends a note to a batch result when the store held no copy for a session file', async () => {
      const client = makeReviewClient({
        grantAccess: vi.fn().mockResolvedValue(undefined),
        createSession: vi.fn().mockResolvedValue({ sessionId: 'rev_1', url: '/?review=rev_1' }),
        waitForSession: vi.fn().mockResolvedValue({
          status: 'batch',
          prompt: 'BATCH PROMPT',
          commentIds: ['c1'],
        }),
        getSessionFilePaths: vi.fn().mockResolvedValue(['/abs/a.md']),
        listBaselines: vi.fn().mockResolvedValue({ baselines: [] }),
      });
      const openInBrowser = vi.fn().mockResolvedValue(undefined);

      const result = await handleRequestReviewToolCall(
        { mode: 'new', filePaths: ['/abs/a.md'], enableResolve: false },
        { client, openInBrowser, baseUrl: 'http://localhost:5188' },
      );

      expect(result.content[0].text).toContain('no before copy');
      expect(result.content[0].text).toContain('/abs/a.md');
    });

    it('does not append the note when the store already held a copy for the session file', async () => {
      const client = makeReviewClient({
        grantAccess: vi.fn().mockResolvedValue(undefined),
        createSession: vi.fn().mockResolvedValue({ sessionId: 'rev_1', url: '/?review=rev_1' }),
        waitForSession: vi.fn().mockResolvedValue({
          status: 'batch',
          prompt: 'BATCH PROMPT',
          commentIds: ['c1'],
        }),
        getSessionFilePaths: vi.fn().mockResolvedValue(['/abs/a.md']),
        listBaselines: vi.fn().mockResolvedValue({
          baselines: [{ path: '/abs/a.md', capturedAt: 1, bytes: 10 }],
        }),
      });
      const openInBrowser = vi.fn().mockResolvedValue(undefined);

      const result = await handleRequestReviewToolCall(
        { mode: 'new', filePaths: ['/abs/a.md'], enableResolve: false },
        { client, openInBrowser, baseUrl: 'http://localhost:5188' },
      );

      expect(result.content[0].text).not.toContain('no before copy');
    });

    it('appends the note to a pending result, the only one a slow review returns from this call', async () => {
      const client = makeReviewClient({
        grantAccess: vi.fn().mockResolvedValue(undefined),
        createSession: vi.fn().mockResolvedValue({ sessionId: 'rev_1', url: '/?review=rev_1' }),
        waitForSession: vi.fn().mockResolvedValue({ status: 'pending' }),
        getSessionFilePaths: vi.fn().mockResolvedValue(['/abs/a.md']),
        listBaselines: vi.fn().mockResolvedValue({ baselines: [] }),
      });
      const openInBrowser = vi.fn().mockResolvedValue(undefined);

      const result = await handleRequestReviewToolCall(
        { mode: 'new', filePaths: ['/abs/a.md'], enableResolve: false },
        { client, openInBrowser, baseUrl: 'http://localhost:5188' },
      );

      expect(result.content[0].text).toContain('Review in progress');
      expect(result.content[0].text).toContain('no before copy');
    });

    it('appends the note to a done result carrying a prompt', async () => {
      const client = makeReviewClient({
        grantAccess: vi.fn().mockResolvedValue(undefined),
        createSession: vi.fn().mockResolvedValue({ sessionId: 'rev_1', url: '/?review=rev_1' }),
        waitForSession: vi.fn().mockResolvedValue({ status: 'done', prompt: 'FINAL PROMPT' }),
        getSessionFilePaths: vi.fn().mockResolvedValue(['/abs/a.md']),
        listBaselines: vi.fn().mockResolvedValue({ baselines: [] }),
      });
      const openInBrowser = vi.fn().mockResolvedValue(undefined);

      const result = await handleRequestReviewToolCall(
        { mode: 'new', filePaths: ['/abs/a.md'], enableResolve: false },
        { client, openInBrowser, baseUrl: 'http://localhost:5188' },
      );

      expect(result.content[0].text).toContain('FINAL PROMPT');
      expect(result.content[0].text).toContain('no before copy');
    });

    it('appends the note to a done result with no comments', async () => {
      const client = makeReviewClient({
        grantAccess: vi.fn().mockResolvedValue(undefined),
        createSession: vi.fn().mockResolvedValue({ sessionId: 'rev_1', url: '/?review=rev_1' }),
        waitForSession: vi.fn().mockResolvedValue({ status: 'done' }),
        getSessionFilePaths: vi.fn().mockResolvedValue(['/abs/a.md']),
        listBaselines: vi.fn().mockResolvedValue({ baselines: [] }),
      });
      const openInBrowser = vi.fn().mockResolvedValue(undefined);

      const result = await handleRequestReviewToolCall(
        { mode: 'new', filePaths: ['/abs/a.md'], enableResolve: false },
        { client, openInBrowser, baseUrl: 'http://localhost:5188' },
      );

      expect(result.content[0].text).toContain('no more feedback');
      expect(result.content[0].text).toContain('no before copy');
    });

    it('leaves the text unchanged when listBaselines rejects', async () => {
      const client = makeReviewClient({
        grantAccess: vi.fn().mockResolvedValue(undefined),
        createSession: vi.fn().mockResolvedValue({ sessionId: 'rev_1', url: '/?review=rev_1' }),
        waitForSession: vi.fn().mockResolvedValue({
          status: 'batch',
          prompt: 'BATCH PROMPT',
          commentIds: ['c1'],
        }),
        getSessionFilePaths: vi.fn().mockResolvedValue(['/abs/a.md']),
        listBaselines: vi.fn().mockRejectedValue(new Error('network error')),
      });
      const openInBrowser = vi.fn().mockResolvedValue(undefined);

      const result = await handleRequestReviewToolCall(
        { mode: 'new', filePaths: ['/abs/a.md'], enableResolve: false },
        { client, openInBrowser, baseUrl: 'http://localhost:5188' },
      );

      expect(result.content[0].text).toContain('BATCH PROMPT');
      expect(result.content[0].text).not.toContain('no before copy');
    });
  });
});

describe('handleAskToolCall', () => {
  function makeMockClient(overrides: Partial<MdrClient> = {}): MdrClient {
    return {
      grantAccess: vi.fn(),
      createSession: vi.fn(),
      waitForSession: vi.fn(),
      abortSession: vi.fn(),
      postAgentComments: vi.fn().mockResolvedValue({ askId: 'ask_test' }),
      waitForAsk: vi.fn().mockResolvedValue({
        status: 'reply',
        replies: [{ questionIndex: 0, text: 'the answer' }],
      }),
      postReview: vi.fn(),
      releaseAsk: vi.fn(),
      waitForReview: vi.fn(),
      postFocus: vi.fn(),
      ...overrides,
    } as MdrClient;
  }

  it('posts agent comments and returns the reply payload to the agent', async () => {
    const client = makeMockClient();
    const result = await handleAskToolCall(
      {
        sessionId: 'rev_xyz',
        questions: [{ filePath: '/tmp/a.md', anchor: 'a', text: 'q?' }],
      },
      { client, sendProgress: undefined, signal: undefined },
    );
    expect(client.postAgentComments).toHaveBeenCalledWith('rev_xyz', [
      { filePath: '/tmp/a.md', anchor: 'a', text: 'q?' },
    ]);
    expect(client.waitForAsk).toHaveBeenCalledWith('rev_xyz', 'ask_test', 90, undefined);
    expect(result.content[0].text).toContain('the answer');
    expect(result.content[0].text).toContain('questionIndex');
  });

  it('keeps polling through pending until the reply arrives (#131)', async () => {
    // Each poll is bounded at 90s so no single request outlasts Node's 300s
    // header timeout; a slow reader just means more polls.
    const waitForAsk = vi
      .fn()
      .mockResolvedValueOnce({ status: 'pending' })
      .mockResolvedValueOnce({ status: 'pending' })
      .mockResolvedValueOnce({
        status: 'reply',
        replies: [{ questionIndex: 0, text: 'slow answer' }],
        totalQuestions: 1,
      });
    const client = makeMockClient({ waitForAsk });
    const result = await handleAskToolCall(
      { sessionId: 'rev_xyz', questions: [{ filePath: '/x', anchor: 'a', text: 'q?' }] },
      { client, sendProgress: undefined, signal: undefined },
    );

    expect(waitForAsk).toHaveBeenCalledTimes(3);
    for (const call of waitForAsk.mock.calls) {
      expect(call).toEqual(['rev_xyz', 'ask_test', 90, undefined]);
    }
    expect(result.content[0].text).toContain('slow answer');
  });

  it('stops polling once the call is cancelled, even if the release failed', async () => {
    const controller = new AbortController();
    // Answers on the fourth poll, so a loop that ignores the cancel fails the
    // call-count assertion below instead of spinning forever.
    let polls = 0;
    const waitForAsk = vi.fn().mockImplementation(async () => {
      polls += 1;
      controller.abort();
      return polls >= 4
        ? { status: 'reply', replies: [], totalQuestions: 1 }
        : { status: 'pending' };
    });
    const client = makeMockClient({
      waitForAsk,
      releaseAsk: vi.fn().mockRejectedValue(new Error('releaseAsk failed (HTTP 500)')),
    });
    const result = await handleAskToolCall(
      { sessionId: 'rev_xyz', questions: [{ filePath: '/x', anchor: 'a', text: 'q?' }] },
      { client, sendProgress: undefined, signal: controller.signal },
    );

    expect(waitForAsk).toHaveBeenCalledTimes(1);
    expect(result.content[0].text).toContain('cancelled before the user could reply');
  });

  it('releases the ask before rethrowing when a poll fails, so the next mdr_ask is not blocked', async () => {
    const releaseAsk = vi.fn().mockResolvedValue(undefined);
    const client = makeMockClient({
      waitForAsk: vi.fn().mockRejectedValue(new Error('waitForAsk failed (HTTP 500)')),
      releaseAsk,
    });
    await expect(
      handleAskToolCall(
        { sessionId: 'rev_xyz', questions: [{ filePath: '/x', anchor: 'a', text: 'q?' }] },
        { client, sendProgress: undefined, signal: undefined },
      ),
    ).rejects.toThrow('waitForAsk failed (HTTP 500)');
    expect(releaseAsk).toHaveBeenCalledWith('rev_xyz', 'ask_test');
  });

  it('gives a specific, non-generic error when the wait gives up because the server is unreachable', async () => {
    const releaseAsk = vi.fn().mockResolvedValue(undefined);
    const client = makeMockClient({
      waitForAsk: vi
        .fn()
        .mockRejectedValue(new ServerUnreachableError('http://localhost:5188', 'ECONNREFUSED')),
      releaseAsk,
    });
    const result = await handleAskToolCall(
      { sessionId: 'rev_xyz', questions: [{ filePath: '/x', anchor: 'a', text: 'q?' }] },
      { client, sendProgress: undefined, signal: undefined },
    );

    // A thrown ServerUnreachableError here is not returned to the caller;
    // the handler catches it and reports a result that says the question
    // may still be pending on the server, since postAgentComments already
    // succeeded before the wait itself lost the connection. Calling
    // mdr_ask again for the same question risks a duplicate post.
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('still in the file');
    expect(result.content[0].text).toContain('do not call mdr_ask again');
    expect(releaseAsk).toHaveBeenCalledWith('rev_xyz', 'ask_test');
  });

  it('returns a no_reply result when wait reports cancelled', async () => {
    const client = makeMockClient({
      waitForAsk: vi.fn().mockResolvedValue({ status: 'no_reply', reason: 'cancelled' }),
    });
    const result = await handleAskToolCall(
      { sessionId: 'rev_xyz', questions: [{ filePath: '/x', anchor: 'a', text: 'q?' }] },
      { client, sendProgress: undefined, signal: undefined },
    );
    expect(result.content[0].text).toContain('cancelled');
  });

  it('hints re-reading the file on done_without_reply (user may have replied or edited inline)', async () => {
    const client = makeMockClient({
      waitForAsk: vi.fn().mockResolvedValue({ status: 'no_reply', reason: 'done_without_reply' }),
    });
    const result = await handleAskToolCall(
      { sessionId: 'rev_xyz', questions: [{ filePath: '/x', anchor: 'a', text: 'q?' }] },
      { client, sendProgress: undefined, signal: undefined },
    );
    const text = result.content[0].text;
    expect(text).toContain('finished the review without replying');
    expect(text).toContain('Re-read the file');
    // Regression: the old template composed "...without replying without a
    // reply via the structured channel" — garbled copy that also told the
    // agent to skip re-reading exactly where inline replies could exist.
    expect(text).not.toContain('without replying without a reply');
  });

  it('explains file_untrusted and hints re-reading the file (#255)', async () => {
    const client = makeMockClient({
      waitForAsk: vi.fn().mockResolvedValue({ status: 'no_reply', reason: 'file_untrusted' }),
    });
    const result = await handleAskToolCall(
      { sessionId: 'rev_xyz', questions: [{ filePath: '/x', anchor: 'a', text: 'q?' }] },
      { client, sendProgress: undefined, signal: undefined },
    );
    const text = result.content[0].text;
    expect(result.isError).toBeFalsy();
    expect(text).toContain('no longer trusts the folder');
    expect(text).toContain('Re-read the file');
  });

  it('surfaces postAgentComments failedComments in the error message', async () => {
    const err = new Error('one or more anchors could not be located') as Error & {
      failedComments?: number[];
    };
    err.failedComments = [0, 2];
    const client = makeMockClient({
      postAgentComments: vi.fn().mockRejectedValue(err),
    });
    const result = await handleAskToolCall(
      { sessionId: 'rev_xyz', questions: [{ filePath: '/x', anchor: 'a', text: 'q?' }] },
      { client, sendProgress: undefined, signal: undefined },
    );
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('failedComments');
  });

  it('releases the ask (not the whole session) when the cancellation signal fires', async () => {
    // Loop 3 H2: MCP tool-cancel for mdr_ask must release just the ask, not
    // tear down the entire shared session. Releasing resolves the waiter
    // with no_reply/released; the session lives on for any pending
    // mdr_wait or continued review.
    let resolveWait!: (v: AskWaitResult) => void;
    const waitPromise = new Promise<AskWaitResult>((r) => (resolveWait = r));
    let capturedAskId = '';
    const client = makeMockClient({
      postAgentComments: vi.fn().mockResolvedValue({ askId: 'ask_signal_test' }),
      waitForAsk: vi.fn().mockReturnValue(waitPromise),
      releaseAsk: vi.fn().mockImplementation(async (_sid: string, askId: string) => {
        capturedAskId = askId;
        resolveWait({ status: 'no_reply', reason: 'released' });
      }),
    });
    const ac = new AbortController();
    const promise = handleAskToolCall(
      { sessionId: 'rev_xyz', questions: [{ filePath: '/x', anchor: 'a', text: 'q?' }] },
      { client, sendProgress: undefined, signal: ac.signal },
    );
    setTimeout(() => ac.abort(), 5);
    const result = await promise;
    expect(client.releaseAsk).toHaveBeenCalledWith('rev_xyz', 'ask_signal_test');
    expect(capturedAskId).toBe('ask_signal_test');
    expect(client.abortSession).not.toHaveBeenCalled();
    // Loop 2 (4th run) reworded the 'released' message — no user-facing
    // "Release agent" button exists; the only producer is the agent's own
    // tool-cancel via cancelListener. Message now reflects that.
    expect(result.content[0].text).toContain('cancelled');
  });

  it('eager-releases the ask when signal is already aborted at await postAgentComments', async () => {
    // Regression guard for Loop 2's eager-cancel race fix: if the signal
    // fires BEFORE the cancelListener is registered (i.e. between
    // postAgentComments resolving and the addEventListener call), the
    // listener never fires and the server-side ask would otherwise hang
    // until the heartbeat sweep. The eager `if (ctx.signal?.aborted)` check
    // after the post-await must fire releaseAsk before installing the
    // listener.
    //
    // Deterministic exercise of the eager branch: signal is ALREADY aborted
    // when handleAskToolCall starts, so the check trips on first reach.
    let capturedAskId = '';
    const client = makeMockClient({
      postAgentComments: vi.fn().mockResolvedValue({ askId: 'ask_eager_test' }),
      releaseAsk: vi.fn().mockImplementation(async (_sid: string, askId: string) => {
        capturedAskId = askId;
      }),
    });
    const ac = new AbortController();
    ac.abort(); // already aborted BEFORE handleAskToolCall runs
    const result = await handleAskToolCall(
      { sessionId: 'rev_eager', questions: [{ filePath: '/x', anchor: 'a', text: 'q?' }] },
      { client, sendProgress: undefined, signal: ac.signal },
    );
    expect(client.postAgentComments).toHaveBeenCalled();
    expect(client.releaseAsk).toHaveBeenCalledWith('rev_eager', 'ask_eager_test');
    expect(capturedAskId).toBe('ask_eager_test');
    // The eager-cancel path returns immediately without entering waitForAsk.
    expect(client.waitForAsk).not.toHaveBeenCalled();
    expect(result.content[0].text).toContain('cancelled');
  });
});

describe('handleWaitToolCall', () => {
  function makeWaitClient(overrides: Partial<MdrClient> = {}): MdrClient {
    return {
      grantAccess: vi.fn(),
      createSession: vi.fn(),
      waitForSession: vi.fn(),
      abortSession: vi.fn(),
      postAgentComments: vi.fn(),
      waitForAsk: vi.fn(),
      postReview: vi.fn(),
      releaseAsk: vi.fn(),
      waitForReview: vi.fn(),
      postFocus: vi.fn(),
      ...overrides,
    } as MdrClient;
  }

  it('returns done message when user clicks Done', async () => {
    const client = makeWaitClient({
      waitForReview: vi.fn().mockResolvedValue({ status: 'done' }),
    });
    const result = await handleWaitToolCall(
      { sessionId: 'rev_1' },
      { client, sendProgress: undefined, signal: undefined },
    );
    expect(result.content[0].text).toContain('finished engaging');
    expect(result.content[0].text).toContain('Read the file');
    expect(client.waitForReview).toHaveBeenCalledWith('rev_1', 90, undefined);
  });

  it('says when some of what the user wrote never reached the file (#515)', async () => {
    const waited = async (result: object) =>
      (
        await handleWaitToolCall(
          { sessionId: 'rev_1' },
          { client: makeWaitClient({ waitForReview: vi.fn().mockResolvedValue(result) }) },
        )
      ).content[0].text;
    expect(await waited({ status: 'done', leftUnsent: true })).toMatch(
      /finished engaging.*had not been saved.*Do not take a missing reply as their agreement/,
    );
    expect(await waited({ status: 'done' })).not.toContain('had not been saved');
  });

  it('returns pending message when timeout elapses', async () => {
    const client = makeWaitClient({
      waitForReview: vi.fn().mockResolvedValue({ status: 'pending' }),
    });
    const result = await handleWaitToolCall(
      { sessionId: 'rev_1' },
      { client, sendProgress: undefined, signal: undefined },
    );
    expect(result.content[0].text).toContain('still reviewing');
    expect(result.content[0].text).toContain('rev_1');
    expect(result.content[0].text).toContain('mdr_wait');
  });

  it('sends progress while waiting', async () => {
    const client = makeWaitClient({
      waitForReview: vi.fn().mockResolvedValue({ status: 'done' }),
    });
    const sendProgress = vi.fn();
    await handleWaitToolCall({ sessionId: 'rev_1' }, { client, sendProgress, signal: undefined });
    expect(sendProgress).toHaveBeenCalledWith(expect.stringContaining('rev_1'));
  });

  it('maps HTTP 404 to a graceful restart message instead of throwing', async () => {
    // Sessions are memory-only. After an mdr server restart, a parked
    // mdr_wait re-poll hits an unknown sessionId; the agent should get a
    // typed "re-read the file" result, not a raw HTTP error.
    const client = makeWaitClient({
      waitForReview: vi.fn().mockRejectedValue(new Error('waitForReview failed (HTTP 404)')),
    });
    const result = await handleWaitToolCall(
      { sessionId: 'rev_gone' },
      { client, sendProgress: undefined, signal: undefined },
    );
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain('rev_gone');
    expect(result.content[0].text).toContain('Re-read');
  });
});

describe('handleReviewToolCall (fire-and-forget)', () => {
  function makeReviewClient(overrides: Partial<MdrClient> = {}): MdrClient {
    return {
      grantAccess: vi.fn(),
      createSession: vi
        .fn()
        .mockResolvedValue({ sessionId: 'rev_1', url: '/?review=rev_1', created: true }),
      waitForSession: vi.fn(),
      abortSession: vi.fn(),
      postAgentComments: vi.fn(),
      waitForAsk: vi.fn(),
      postReview: vi
        .fn()
        .mockResolvedValue({ commentsWritten: 2, repliesWritten: 0, commentIds: ['c1', 'c2'] }),
      releaseAsk: vi.fn(),
      waitForReview: vi.fn(),
      captureBaseline: vi.fn(),
      postFocus: vi.fn(),
      ...overrides,
    } as MdrClient;
  }

  it('attaches to an existing session instead of creating one', async () => {
    const createSession = vi.fn();
    const openInBrowser = vi.fn().mockResolvedValue(undefined);
    const grantAccess = vi.fn();
    const postReview = vi.fn().mockResolvedValue({ commentsWritten: 0, repliesWritten: 1 });
    const client = makeReviewClient({ createSession, grantAccess, postReview });

    const result = await handleReviewToolCall(
      {
        sessionId: 'rev_user_1',
        replies: [{ filePath: '/abs/a.md', commentId: 'cmt_1', text: 'ack', author: 'Claude' }],
      },
      { client, openInBrowser, baseUrl: 'http://localhost:5188' },
    );

    expect(createSession).not.toHaveBeenCalled();
    expect(openInBrowser).not.toHaveBeenCalled();
    expect(grantAccess).not.toHaveBeenCalled();
    expect(postReview).toHaveBeenCalledWith('rev_user_1', {
      comments: undefined,
      replies: [{ filePath: '/abs/a.md', commentId: 'cmt_1', text: 'ack', author: 'Claude' }],
    });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('rev_user_1');
  });

  it('names the files it posted to when attaching by sessionId', async () => {
    const client = makeReviewClient({
      postReview: vi.fn().mockResolvedValue({ commentsWritten: 1, repliesWritten: 1 }),
    });

    const result = await handleReviewToolCall(
      {
        sessionId: 'rev_user_1',
        comments: [{ filePath: '/abs/a.md', anchor: 'foo', text: 'bar' }],
        replies: [{ filePath: '/abs/b.md', commentId: 'cmt_1', text: 'ack' }],
      },
      {
        client,
        openInBrowser: vi.fn().mockResolvedValue(undefined),
        baseUrl: 'http://localhost:5188',
      },
    );

    expect(result.content[0].text).toContain('/abs/a.md');
    expect(result.content[0].text).toContain('/abs/b.md');
  });

  it('does not tell the agent to call mdr_wait on a session it did not open', async () => {
    // mdr_wait long-polls /agent-wait, which 409s on user-origin sessions.
    // The mdr_request_review handoff this form exists to serve IS user-origin,
    // so the creating form's nudge would send the flagship case into an error.
    const client = makeReviewClient({
      postReview: vi.fn().mockResolvedValue({ commentsWritten: 0, repliesWritten: 1 }),
    });

    const result = await handleReviewToolCall(
      {
        sessionId: 'rev_user_1',
        replies: [{ filePath: '/abs/a.md', commentId: 'cmt_1', text: 'ack' }],
      },
      {
        client,
        openInBrowser: vi.fn().mockResolvedValue(undefined),
        baseUrl: 'http://localhost:5188',
      },
    );

    const text = result.content[0].text;
    // The creating form's unconditional instruction must not appear verbatim.
    expect(text).not.toContain('When you have finished posting all feedback, call mdr_wait');
    // An older server does not say whose session it is, so both ways on are named.
    expect(text).toContain('mdr_request_review');
  });

  it.each([
    ['agent', 'call mdr_wait with sessionId "rev_9"', 'mdr_request_review'],
    ['user', 'mdr_request_review and sessionId "rev_9"', 'If you opened'],
  ])('names the one tool that goes on with a session the %s opened', async (origin, yes, no) => {
    const client = makeReviewClient({
      postReview: vi.fn().mockResolvedValue({ commentsWritten: 0, repliesWritten: 1, origin }),
    });
    const result = await handleReviewToolCall(
      { sessionId: 'rev_9', replies: [{ filePath: '/a.md', commentId: 'c1', text: 'ack' }] },
      {
        client,
        openInBrowser: vi.fn().mockResolvedValue(undefined),
        baseUrl: 'http://localhost:5188',
      },
    );
    expect(result.content[0].text).toContain(yes);
    expect(result.content[0].text).not.toContain(no);
  });

  it('surfaces a post failure when attaching by sessionId', async () => {
    const client = makeReviewClient({
      postReview: vi.fn().mockRejectedValue(new Error('session not found or already finished')),
    });

    const result = await handleReviewToolCall(
      {
        sessionId: 'rev_gone',
        replies: [{ filePath: '/abs/a.md', commentId: 'cmt_1', text: 'ack' }],
      },
      {
        client,
        openInBrowser: vi.fn().mockResolvedValue(undefined),
        baseUrl: 'http://localhost:5188',
      },
    );

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('session not found or already finished');
  });

  it('posts comments and returns immediately with sessionId and count', async () => {
    const client = makeReviewClient();
    const result = await handleReviewToolCall(
      {
        filePaths: ['/abs/a.md'],
        comments: [{ filePath: '/abs/a.md', anchor: 'foo', text: 'bar', author: 'Claude' }],
      },
      {
        client,
        openInBrowser: vi.fn().mockResolvedValue(undefined),
        baseUrl: 'http://localhost:5188',
      },
    );
    expect(result.content[0].text).toContain('2 comment');
    expect(result.content[0].text).toContain('rev_1');
    expect(result.content[0].text).toContain('mdr_wait');
    // Must NOT have called waitForAsk or waitForReview
    expect(client.waitForAsk).not.toHaveBeenCalled();
    expect(client.waitForReview).not.toHaveBeenCalled();
  });

  it('names only the files the batch wrote to, not every file the session declares (#80)', async () => {
    const client = makeReviewClient({
      postReview: vi.fn().mockResolvedValue({ commentsWritten: 1, repliesWritten: 0 }),
    });

    const result = await handleReviewToolCall(
      {
        filePaths: ['/abs/a.md', '/abs/b.md', '/abs/c.md'],
        comments: [{ filePath: '/abs/a.md', anchor: 'foo', text: 'bar' }],
      },
      {
        client,
        openInBrowser: vi.fn().mockResolvedValue(undefined),
        baseUrl: 'http://localhost:5188',
      },
    );

    const text = result.content[0].text;
    expect(text).toContain('posted 1 comment(s) and 0 reply(ies) to /abs/a.md.');
    expect(text).not.toContain('/abs/b.md');
    expect(text).not.toContain('/abs/c.md');
  });

  it('does not claim any file was written when an anchor fails (#80)', async () => {
    const err = new Error('anchor not found') as Error & { failedComments?: number[] };
    err.failedComments = [1];
    const client = makeReviewClient({ postReview: vi.fn().mockRejectedValue(err) });

    const result = await handleReviewToolCall(
      {
        filePaths: ['/abs/a.md', '/abs/b.md', '/abs/c.md'],
        comments: [
          { filePath: '/abs/a.md', anchor: 'foo', text: 'bar' },
          { filePath: '/abs/b.md', anchor: 'missing', text: 'baz' },
        ],
      },
      {
        client,
        openInBrowser: vi.fn().mockResolvedValue(undefined),
        baseUrl: 'http://localhost:5188',
      },
    );

    const text = result.content[0].text;
    expect(result.isError).toBe(true);
    expect(text).toContain('failedComments: [1]');
    expect(text).not.toContain('posted');
    expect(text).not.toContain('/abs/c.md');
  });

  it('opens browser on first call, skips on dedupe', async () => {
    const openInBrowser = vi.fn().mockResolvedValue(undefined);
    const client = makeReviewClient({
      createSession: vi
        .fn()
        .mockResolvedValue({ sessionId: 'rev_1', url: '/?review=rev_1', created: false }),
    });
    await handleReviewToolCall(
      {
        filePaths: ['/abs/a.md'],
        comments: [{ filePath: '/abs/a.md', anchor: 'x', text: 'y', author: 'Claude' }],
      },
      { client, openInBrowser, baseUrl: 'http://localhost:5188' },
    );
    expect(openInBrowser).not.toHaveBeenCalled();
  });

  it('opens the browser AT MOST ONCE per URL even if created=true is returned repeatedly', async () => {
    const openInBrowser = vi.fn().mockResolvedValue(undefined);
    const client = makeReviewClient({
      createSession: vi
        .fn()
        .mockResolvedValue({ sessionId: 'rev_1', url: '/?review=rev_1', created: true }),
    });
    const input = {
      filePaths: ['/abs/a.md'],
      comments: [{ filePath: '/abs/a.md', anchor: 'a', text: 'x' }],
    };
    await handleReviewToolCall(input, { client, openInBrowser, baseUrl: 'http://localhost:3000' });
    await handleReviewToolCall(input, { client, openInBrowser, baseUrl: 'http://localhost:3000' });
    await handleReviewToolCall(input, { client, openInBrowser, baseUrl: 'http://localhost:3000' });
    expect(openInBrowser).toHaveBeenCalledTimes(1);
  });
});

describe('createMdrClient HTTP methods', () => {
  it('postReview sends comments + replies (fire-and-forget, no expectsReply)', async () => {
    const fetchSpy = vi
      .fn()
      .mockResolvedValue(
        new Response(
          JSON.stringify({ commentIds: ['cmt_1'], commentsWritten: 1, repliesWritten: 0 }),
          { status: 201 },
        ),
      );
    global.fetch = fetchSpy as never;

    const client = createMdrClient('http://localhost:3000');
    const result = await client.postReview('rev_xyz', {
      comments: [{ filePath: '/tmp/a.md', anchor: 'hi', text: 't' }],
      replies: [],
    });
    expect(result.commentsWritten).toBe(1);
    expect(fetchSpy).toHaveBeenCalledWith(
      'http://localhost:3000/api/review-sessions/rev_xyz/agent-comments',
      expect.objectContaining({
        method: 'POST',
        body: expect.not.stringContaining('expectsReply'),
      }),
    );
  });

  it('releaseAsk POSTs to the release endpoint', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true })));
    global.fetch = fetchSpy as never;
    const client = createMdrClient('http://localhost:3000');
    await client.releaseAsk('rev_xyz', 'ask_abc');
    expect(fetchSpy).toHaveBeenCalledWith(
      'http://localhost:3000/api/review-sessions/rev_xyz/asks/ask_abc/release',
      expect.objectContaining({ method: 'POST' }),
    );
  });
});

describe('handleBaselineToolCall', () => {
  function makeClient(overrides: Partial<MdrClient> = {}): MdrClient {
    return {
      grantAccess: vi.fn().mockResolvedValue(undefined),
      createSession: vi.fn(),
      waitForSession: vi.fn(),
      abortSession: vi.fn(),
      postAgentComments: vi.fn(),
      waitForAsk: vi.fn(),
      postReview: vi.fn(),
      releaseAsk: vi.fn(),
      waitForReview: vi.fn(),
      captureBaseline: vi.fn(),
      postFocus: vi.fn(),
      ...overrides,
    } as MdrClient;
  }

  it('captures without a separate access check, and tells the agent what to do next', async () => {
    const client = makeClient({
      captureBaseline: vi.fn().mockResolvedValue({
        baselines: [
          { path: '/abs/a.md', capturedAt: 1, bytes: 10 },
          { path: '/abs/b.md', capturedAt: 1, bytes: 12 },
        ],
      }),
    });

    const result = await handleBaselineToolCall(
      { filePaths: ['/abs/a.md', '/abs/b.md'], agentName: 'Claude' },
      { client },
    );

    expect(client.grantAccess).not.toHaveBeenCalled();
    expect(client.captureBaseline).toHaveBeenCalledWith({
      filePaths: ['/abs/a.md', '/abs/b.md'],
      agentName: 'Claude',
    });
    const text = result.content[0].text;
    expect(text).toMatch(
      /^mdr_baseline: saved a before copy of 2 file\(s\): \/abs\/a\.md, \/abs\/b\.md\./,
    );
    expect(text).toContain('mdr_request_review');
    expect(text).toContain('sessionId');
  });

  it('surfaces a server error as the tool error', async () => {
    const client = makeClient({
      captureBaseline: vi.fn().mockRejectedValue(new Error('File not found: /abs/a.md')),
    });
    await expect(handleBaselineToolCall({ filePaths: ['/abs/a.md'] }, { client })).rejects.toThrow(
      'File not found: /abs/a.md',
    );
  });
});

describe('the mdr_add_files hint (#117)', () => {
  it('tells an agent posting on a file outside the session to add it first', async () => {
    const client = {
      postReview: vi
        .fn()
        .mockRejectedValue(new Error('comment 0: filePath not part of this session')),
    } as unknown as MdrClient;
    const result = await handleReviewToolCall(
      {
        sessionId: 'rev_1',
        comments: [{ filePath: '/d/b.md', anchor: 'x', text: 'y' }],
      },
      { client, openInBrowser: async () => {}, baseUrl: 'http://localhost:5188' },
    );
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(
      'Add the file to the session first with mdr_add_files',
    );
  });
});

describe('handleAddFilesToolCall (#117)', () => {
  function client(addSessionFiles: MdrClient['addSessionFiles']) {
    const calls: string[] = [];
    const grantAccess = vi.fn(async () => {
      calls.push('grant');
    });
    const add = vi.fn(async (...args: Parameters<MdrClient['addSessionFiles']>) => {
      calls.push('add');
      return addSessionFiles(...args);
    });
    return {
      calls,
      grantAccess,
      add,
      value: { grantAccess, addSessionFiles: add } as unknown as MdrClient,
    };
  }

  it('grants access before adding, and tells the agent how to carry on', async () => {
    const c = client(async () => ({
      sessionId: 'rev_1',
      filePaths: ['/d/a.md', '/d/b.md'],
      added: ['/d/b.md'],
    }));
    const result = await handleAddFilesToolCall(
      { sessionId: 'rev_1', filePaths: ['/d/b.md'] },
      { client: c.value },
    );

    expect(c.calls).toEqual(['grant', 'add']);
    expect(c.grantAccess).toHaveBeenCalledWith(['/d/b.md']);
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('added /d/b.md to session rev_1');
    expect(result.content[0].text).toContain('now covers 2 file(s)');
    expect(result.content[0].text).toContain('Carry on with the same sessionId');
  });

  it('says nothing was added when the session already covers the files', async () => {
    const c = client(async () => ({ sessionId: 'rev_1', filePaths: ['/d/a.md'], added: [] }));
    const result = await handleAddFilesToolCall(
      { sessionId: 'rev_1', filePaths: ['/d/a.md'] },
      { client: c.value },
    );
    expect(result.content[0].text).toContain('already covers /d/a.md');
    expect(result.content[0].text).toContain('Nothing was added');
  });

  it.each([
    [404, 'Session not found'],
    [409, 'Session is not open'],
    [409, 'session closed'],
  ])('points at a new review on HTTP %i ("%s")', async (status, message) => {
    const c = client(async () => {
      throw Object.assign(new Error(message), { status });
    });
    const result = await handleAddFilesToolCall(
      { sessionId: 'rev_1', filePaths: ['/d/b.md'] },
      { client: c.value },
    );
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('no longer open');
    expect(result.content[0].text).toContain('Start a new review');
  });

  it('blames an older server, not the session, for a 404 with no session error', async () => {
    // A server that predates the route 404s with a plain-text body, so the
    // client's message is the generic one.
    const c = client(async () => {
      throw Object.assign(new Error('addSessionFiles failed (HTTP 404)'), { status: 404 });
    });
    const result = await handleAddFilesToolCall(
      { sessionId: 'rev_1', filePaths: ['/d/b.md'] },
      { client: c.value },
    );
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('older than this mdr mcp');
    expect(result.content[0].text).not.toContain('no longer open');
  });

  it('passes any other failure through as the tool error', async () => {
    const c = client(async () => {
      throw new Error('Not a markdown file (.md, .markdown): /d/notes.txt');
    });
    const result = await handleAddFilesToolCall(
      { sessionId: 'rev_1', filePaths: ['/d/notes.txt'] },
      { client: c.value },
    );
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(
      'mdr_add_files: Not a markdown file (.md, .markdown): /d/notes.txt',
    );
  });
});

describe('handleFocusToolCall', () => {
  const input = {
    filePath: '/abs/spec.md',
    author: 'Claude',
    decisions: [
      {
        anchor: 'cap is 3',
        question: 'Cap?',
        why: 'lever',
        stakes: 'blocks' as const,
        options: [{ label: 'Keep' }, { label: 'Raise' }],
      },
    ],
  };
  function makeClient(overrides: Partial<MdrClient> = {}): MdrClient {
    return {
      grantAccess: vi.fn().mockResolvedValue(undefined),
      createSession: vi
        .fn()
        .mockResolvedValue({ sessionId: 'rev_f', url: '/?review=rev_f', origin: 'agent' }),
      waitForSession: vi.fn(),
      abortSession: vi.fn(),
      postAgentComments: vi.fn(),
      waitForAsk: vi.fn(),
      postReview: vi.fn(),
      releaseAsk: vi.fn().mockResolvedValue(undefined),
      waitForReview: vi.fn(),
      captureBaseline: vi.fn(),
      listBaselines: vi.fn().mockResolvedValue({ baselines: [] }),
      getSessionFilePaths: vi.fn().mockResolvedValue([]),
      postFocus: vi.fn().mockResolvedValue({ askId: 'ask_1', commentIds: ['c1'], warnings: [] }),
      ...overrides,
    } as MdrClient;
  }

  it('opens a session, posts the deck, and returns the verdicts', async () => {
    const client = makeClient({
      waitForAsk: vi.fn().mockResolvedValue({
        status: 'decided',
        decisions: [
          {
            commentId: 'c1',
            question: 'Cap?',
            verdict: { option: 1, label: 'Raise' },
            note: 'to 5',
          },
        ],
      }),
    });
    const openInBrowser = vi.fn().mockResolvedValue(undefined);
    const result = await handleFocusToolCall(input, {
      client,
      openInBrowser,
      baseUrl: 'http://localhost:1',
      focusEnabled: () => true,
    });
    expect(client.grantAccess).toHaveBeenCalledWith(['/abs/spec.md']);
    expect(client.createSession).toHaveBeenCalledWith({
      filePaths: ['/abs/spec.md'],
      enableResolve: undefined,
      origin: 'agent',
    });
    expect(openInBrowser).toHaveBeenCalledWith('http://localhost:1/?review=rev_f');
    expect(client.postFocus).toHaveBeenCalledWith('rev_f', {
      filePath: '/abs/spec.md',
      decisions: input.decisions,
      author: 'Claude',
    });
    const text = result.content[0].text;
    expect(result.isError).toBeUndefined();
    expect(text).toContain('mdr_critique: user decided 1 of 1');
    expect(text).toContain('"label": "Raise"');
    expect(text).toContain('rev_f');
  });

  it('lists skipped and discuss verdicts in the summary', async () => {
    const client = makeClient({
      waitForAsk: vi.fn().mockResolvedValue({
        status: 'decided',
        decisions: [
          { commentId: 'c1', question: 'Cap?', verdict: { discuss: true }, note: 'why?' },
          { commentId: 'c2', question: 'Invite?', verdict: { skipped: true } },
        ],
      }),
    });
    const result = await handleFocusToolCall(input, {
      client,
      openInBrowser: vi.fn(),
      baseUrl: 'http://x',
      focusEnabled: () => true,
    });
    const text = result.content[0].text;
    expect(text).toContain('user decided 1 of 2');
    expect(text).toMatch(/Cap\?.*Discuss.*why\?/s);
    expect(text).toMatch(/Invite\?.*skipped/);
  });

  it('reports suggestion matches, carried comments, and the Discuss follow-up', async () => {
    const client = makeClient({
      waitForAsk: vi.fn().mockResolvedValue({
        status: 'decided',
        decisions: [
          {
            commentId: 'c1',
            question: 'Cap?',
            verdict: { option: 0, label: 'Keep' },
            matchesSuggestion: true,
          },
          {
            commentId: 'c2',
            question: 'Invite?',
            verdict: { option: 1, label: 'Drop' },
            matchesSuggestion: false,
          },
          { commentId: 'c3', question: 'Tier?', verdict: { discuss: true }, note: 'why?' },
        ],
        comments: [
          { commentId: 'k1', anchor: 'the cap', text: 'also check this', replies: ['r1'] },
          { commentId: 'k2', anchor: 'the fee', text: 'reworded', replies: [], revisit: true },
        ],
      }),
    });
    const result = await handleFocusToolCall(input, {
      client,
      openInBrowser: vi.fn(),
      baseUrl: 'http://x',
      focusEnabled: () => true,
    });
    const text = result.content[0].text;
    expect(text).toContain('(matches your suggestion)');
    expect(text).toContain('(overrides your suggestion)');
    expect(text).toContain('Comments the user left while deciding:');
    expect(text).toContain('also check this');
    // Only the second one had an answer before.
    expect(text.match(/An answer of yours does not settle this one/g)).toHaveLength(1);
    expect(text).toMatch(/reworded\n +An answer of yours does not settle this one/);
    expect(text).toContain(
      'Handle the comments above like any review comment: make the change, or reply with mdr_comment. They will not be sent to you again.',
    );
    expect(text).toContain(
      'Picked options and own answers are resolved in the file; Discuss threads stay open for your reply.',
    );
    expect(text).toMatch(/mdr_ask.*commentId.*Session ID/s);
    expect(text).toMatch(
      /skipped decisions stay in the file for the reader to decide later: do not act on them or ask about them again/i,
    );
    // mdr_comment is only for the carried comments, never for Discuss verdicts.
    expect(text.split('Picked options and own answers are resolved')[1]).not.toContain(
      'mdr_comment',
    );
  });

  it("reports an own answer as the final call, in the reader's words", async () => {
    const client = makeClient({
      waitForAsk: vi.fn().mockResolvedValue({
        status: 'decided',
        decisions: [
          {
            commentId: 'c1',
            question: 'Cap?',
            verdict: { own: true },
            note: 'Keep the current behavior.',
            matchesSuggestion: false,
          },
        ],
      }),
    });
    const result = await handleFocusToolCall(input, {
      client,
      openInBrowser: vi.fn(),
      baseUrl: 'http://x',
      focusEnabled: () => true,
    });
    const text = result.content[0].text;
    expect(text).toContain('Own answer (overrides your suggestion): Keep the current behavior.');
    expect(text).toMatch(/own answer is the reader's final call.*apply it as written/is);
  });

  it('omits the comments block when the reader left none', async () => {
    const client = makeClient({
      waitForAsk: vi.fn().mockResolvedValue({
        status: 'decided',
        decisions: [{ commentId: 'c1', question: 'Cap?', verdict: { option: 0, label: 'Keep' } }],
      }),
    });
    const result = await handleFocusToolCall(input, {
      client,
      openInBrowser: vi.fn(),
      baseUrl: 'http://x',
      focusEnabled: () => true,
    });
    const text = result.content[0].text;
    expect(text).not.toContain('Comments the user left while deciding:');
    expect(text).not.toContain('Handle the comments above');
    expect(text).not.toContain('suggestion)');
  });

  it('prints a fallback label for a legacy option verdict without one', async () => {
    const client = makeClient({
      waitForAsk: vi.fn().mockResolvedValue({
        status: 'decided',
        decisions: [{ commentId: 'c1', question: 'Cap?', verdict: { option: 1 } }],
      }),
    });
    const result = await handleFocusToolCall(input, {
      client,
      openInBrowser: vi.fn(),
      baseUrl: 'http://x',
      focusEnabled: () => true,
    });
    const text = result.content[0].text;
    expect(text).toContain('1. Cap? -> Option 2');
    expect(text).not.toContain('undefined');
  });

  it('calls unsent verdicts drafts on a no_reply', async () => {
    const client = makeClient({
      waitForAsk: vi.fn().mockResolvedValue({ status: 'no_reply', reason: 'tab_closed' }),
    });
    const result = await handleFocusToolCall(input, {
      client,
      openInBrowser: vi.fn(),
      baseUrl: 'http://x',
      focusEnabled: () => true,
    });
    const text = result.content[0].text;
    expect(text).toContain(
      "Verdicts left in the file were never sent: they are the user's drafts, not decisions. Do not act on them.",
    );
    expect(text).not.toMatch(/on disk/);
  });

  it('releases the deck and returns a structured error when a poll fails', async () => {
    const releaseAsk = vi.fn().mockResolvedValue(undefined);
    const client = makeClient({
      releaseAsk,
      waitForAsk: vi.fn().mockRejectedValue(new Error('HTTP 500: boom')),
    });
    const result = await handleFocusToolCall(input, {
      client,
      openInBrowser: vi.fn(),
      baseUrl: 'http://x',
      focusEnabled: () => true,
    });
    expect(releaseAsk).toHaveBeenCalledWith('rev_f', 'ask_1');
    expect(result.isError).toBe(true);
    const text = result.content[0].text;
    expect(text).toContain('lost track of the deck');
    expect(text).toContain('HTTP 500: boom');
    expect(text).toContain('It was withdrawn');
    expect(text).toContain('You can call mdr_critique again');
  });

  it('explains send_state_lost as an unknown delivery', async () => {
    const client = makeClient({
      waitForAsk: vi.fn().mockResolvedValue({ status: 'no_reply', reason: 'send_state_lost' }),
    });
    const result = await handleFocusToolCall(input, {
      client,
      openInBrowser: vi.fn(),
      baseUrl: 'http://x',
      focusEnabled: () => true,
    });
    const text = result.content[0].text;
    expect(text).toMatch(/delivery is unknown/i);
    expect(text).toContain('do not call mdr_critique again');
    expect(text).toContain('decided');
    expect(text).toMatch(/drafts/);
  });

  it('surfaces a refused deck as an error with the failed index', async () => {
    const err = Object.assign(new Error('decisions[1]: anchor not found: "x"'), {
      failedDecisions: [1],
    });
    const client = makeClient({ postFocus: vi.fn().mockRejectedValue(err) });
    const result = await handleFocusToolCall(input, {
      client,
      openInBrowser: vi.fn(),
      baseUrl: 'http://x',
      focusEnabled: () => true,
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('mdr_critique: decisions[1]: anchor not found');
    expect(result.content[0].text).toContain('failedDecisions: [1]');
  });

  describe('into a review that is open already (#503)', () => {
    const decided = {
      status: 'decided' as const,
      decisions: [{ commentId: 'c1', question: 'Cap?', verdict: { option: 0, label: 'Keep' } }],
    };
    const join = async (overrides: Partial<MdrClient>) => {
      const client = makeClient(overrides);
      const openInBrowser = vi.fn().mockResolvedValue(undefined);
      const result = await handleFocusToolCall(
        { ...input, sessionId: 'rev_mine' },
        { client, openInBrowser, baseUrl: 'http://x', focusEnabled: () => true },
      );
      return { client, openInBrowser, isError: result.isError, text: result.content[0].text };
    };
    const posted = (origin?: 'user' | 'agent') =>
      vi.fn().mockResolvedValue({ askId: 'ask_1', commentIds: ['c1'], warnings: [], origin });

    it('posts there, with no access grant, session or tab of its own', async () => {
      const { client, openInBrowser, text } = await join({
        postFocus: posted('user'),
        waitForAsk: vi.fn().mockResolvedValue(decided),
      });
      expect(client.grantAccess).not.toHaveBeenCalled();
      expect(client.createSession).not.toHaveBeenCalled();
      expect(openInBrowser).not.toHaveBeenCalled();
      // Not the session: that is the address, and the server knows no such field.
      expect(client.postFocus).toHaveBeenCalledWith('rev_mine', {
        filePath: '/abs/spec.md',
        decisions: input.decisions,
        author: 'Claude',
      });
      expect(client.waitForAsk).toHaveBeenCalledWith(
        'rev_mine',
        'ask_1',
        expect.anything(),
        undefined,
      );
      expect(text).toContain('Session ID: rev_mine.');
    });

    it.each([
      [
        'user',
        'acted on the answers, call mdr_request_review with sessionId "rev_mine" (no filePaths), not mdr_wait.',
      ],
      ['agent', 'acted on the answers, call mdr_wait with sessionId "rev_mine".'],
      // From a server that does not say.
      [undefined, 'if the user opened it, or mdr_wait with sessionId "rev_mine" if you did'],
    ] as const)('says how to go on with one opened by: %s', async (origin, call) => {
      const { text } = await join({
        postFocus: posted(origin),
        waitForAsk: vi.fn().mockResolvedValue(decided),
      });
      expect(text).toContain('The review this deck was part of is still open:');
      expect(text).toContain(call);
    });

    it('says nothing of the kind for a deck with a session of its own', async () => {
      const client = makeClient({ waitForAsk: vi.fn().mockResolvedValue(decided) });
      const result = await handleFocusToolCall(input, {
        client,
        openInBrowser: vi.fn(),
        baseUrl: 'http://x',
        focusEnabled: () => true,
      });
      expect(result.content[0].text).not.toContain('still open');
    });

    const ASKING = 'call mdr_request_review with sessionId "rev_mine" (no filePaths), not mdr_wait';
    const WAITING = 'call mdr_wait with sessionId "rev_mine"';
    // From a server that does not say who opened it.
    const EITHER =
      'call mdr_request_review with sessionId "rev_mine" (no filePaths) if the user opened it, ' +
      'or mdr_wait with sessionId "rev_mine" if you did';

    it.each([
      ['released', 'user', 'is still open', ASKING],
      ['released', 'agent', 'is still open', WAITING],
      // After a restart it is not known whether the review came through it.
      ['file_untrusted', 'user', 'may still be open', ASKING],
      ['send_state_lost', 'agent', 'may still be open', WAITING],
    ] as const)('goes on with it after: %s, opened by: %s', async (reason, origin, is, call) => {
      const { text } = await join({
        postFocus: posted(origin),
        waitForAsk: vi.fn().mockResolvedValue({ status: 'no_reply', reason }),
      });
      expect(text).toContain('no verdicts received');
      expect(text).toContain(`The review this deck was part of ${is}: to go on with it, ${call}.`);
    });

    // Their last comments, or their answers to the agent's, come with the end of the review.
    it.each([
      ['done_without_reply', 'user', ASKING],
      ['done_without_reply', 'agent', WAITING],
      ['done_without_reply', undefined, EITHER],
      ['tab_closed', 'agent', WAITING],
      ['cancelled', 'user', ASKING],
    ] as const)(
      'fetches what was left there after: %s, opened by: %s',
      async (reason, origin, call) => {
        const { text } = await join({
          postFocus: posted(origin),
          waitForAsk: vi.fn().mockResolvedValue({ status: 'no_reply', reason }),
        });
        expect(text).toContain(
          `The review it was part of has ended too: for what the user left there, ${call}. ` +
            'Then continue with your plan.',
        );
      },
    );

    it.each([
      ['cannot be reached', new ServerUnreachableError('http://x', 'ECONNREFUSED'), 'later'],
      ['fails', new Error('waitForAsk failed (HTTP 500)'), 'again with the same sessionId'],
    ])('says how to go on when the server %s', async (_, error, says) => {
      const { isError, text } = await join({
        postFocus: posted('user'),
        waitForAsk: vi.fn().mockRejectedValue(error),
      });
      expect(isError).toBe(true);
      expect(text).toContain(says);
      expect(text).toContain(`may still be open: to go on with it, ${ASKING}.`);
    });

    it.each([
      ['Session not found', '. Call mdr_critique without sessionId'],
      [
        'session not found or already finished',
        `. For what the user left in that review, ${EITHER}. Call mdr_critique without sessionId`,
      ],
    ])('says what to do when that review is over: %s', async (error, next) => {
      const { isError, text } = await join({
        postFocus: vi.fn().mockRejectedValue(new Error(error)),
      });
      expect(isError).toBe(true);
      expect(text).toBe(`mdr_critique: ${error}${next} to give the deck a review of its own.`);
    });

    it('says how to add a file the review does not have', async () => {
      const { isError, text } = await join({
        postFocus: vi.fn().mockRejectedValue(new Error('filePath not part of this session')),
      });
      expect(isError).toBe(true);
      expect(text).toContain('Add the file to the session first with mdr_add_files');
    });
  });

  it('tells the agent to re-read the file on a no_reply', async () => {
    const client = makeClient({
      waitForAsk: vi.fn().mockResolvedValue({ status: 'no_reply', reason: 'tab_closed' }),
    });
    const result = await handleFocusToolCall(input, {
      client,
      openInBrowser: vi.fn(),
      baseUrl: 'http://x',
      focusEnabled: () => true,
    });
    expect(result.content[0].text).toContain('mdr_critique: no verdicts received');
    expect(result.content[0].text).toContain('tab was closed');
    expect(result.content[0].text).toMatch(/drafts/i);
  });

  it('releases the ask when the tool call is cancelled', async () => {
    const controller = new AbortController();
    const client = makeClient({
      waitForAsk: vi
        .fn()
        .mockImplementation(
          () =>
            new Promise((resolve) =>
              setTimeout(() => resolve({ status: 'no_reply', reason: 'released' }), 20),
            ),
        ),
    });
    const p = handleFocusToolCall(input, {
      client,
      openInBrowser: vi.fn(),
      baseUrl: 'http://x',
      focusEnabled: () => true,
      signal: controller.signal,
    });
    controller.abort();
    await p;
    expect(client.releaseAsk).toHaveBeenCalledWith('rev_f', 'ask_1');
  });
  it('keeps polling while the deck is still open, then returns the verdicts', async () => {
    const waitForAsk = vi
      .fn()
      .mockResolvedValueOnce({ status: 'pending' })
      .mockResolvedValueOnce({ status: 'pending' })
      .mockResolvedValueOnce({
        status: 'decided',
        decisions: [{ commentId: 'c1', question: 'Cap?', verdict: { option: 0, label: 'Keep' } }],
      });
    const client = makeClient({ waitForAsk });
    const result = await handleFocusToolCall(input, {
      client,
      openInBrowser: vi.fn(),
      baseUrl: 'http://x',
      focusEnabled: () => true,
    });
    expect(waitForAsk).toHaveBeenCalledTimes(3);
    // Bounded polls: every request names a timeout, so none outlives the
    // client's header timeout while the reader works through the deck.
    for (const call of waitForAsk.mock.calls) expect(call[2]).toBe(90);
    expect(result.content[0].text).toContain('mdr_critique: user decided 1 of 1');
  });

  it('reports a lost server without releasing or re-posting the deck', async () => {
    const client = makeClient({
      waitForAsk: vi
        .fn()
        .mockRejectedValue(new ServerUnreachableError('http://localhost:5188', 'ECONNREFUSED')),
    });
    const result = await handleFocusToolCall(input, {
      client,
      openInBrowser: vi.fn(),
      baseUrl: 'http://x',
      focusEnabled: () => true,
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('do not call mdr_critique again');
    expect(result.content[0].text).toMatch(/decided/);
    expect(client.releaseAsk).not.toHaveBeenCalled();
    expect(client.postFocus).toHaveBeenCalledTimes(1);
  });
});

describe('files the user edited themselves', () => {
  const editedFiles = ['/abs/a.md'];
  const client = (overrides: Partial<MdrClient>): MdrClient =>
    ({
      grantAccess: vi.fn().mockResolvedValue(undefined),
      createSession: vi.fn().mockResolvedValue({ sessionId: 'rev_1', url: '/?review=rev_1' }),
      getSessionFilePaths: vi.fn().mockResolvedValue([]),
      listBaselines: vi.fn().mockResolvedValue({ baselines: [] }),
      abortSession: vi.fn(),
      releaseAsk: vi.fn().mockResolvedValue(undefined),
      ...overrides,
    }) as unknown as MdrClient;
  const review = async (result: unknown, mode: 'new' | 'continue' = 'new') => {
    const answer = await handleRequestReviewToolCall(
      mode === 'new'
        ? { mode, filePaths: ['/abs/a.md'], enableResolve: false }
        : { mode, sessionId: 'rev_1' },
      {
        client: client({ waitForSession: vi.fn().mockResolvedValue(result) }),
        openInBrowser: vi.fn().mockResolvedValue(undefined),
        baseUrl: 'http://localhost:1',
      },
    );
    return answer.content[0].text;
  };

  it.each(['new', 'continue'] as const)('a finish without comments says so (%s)', async (mode) => {
    const text = await review({ status: 'done', editedFiles }, mode);
    expect(text).toContain('edited the text of `/abs/a.md` directly');
    expect(text).toContain('Read that file again');
    expect(text).toContain('continue with your original plan');
    // Nothing may tell the agent there is nothing to pick up.
    expect(text).not.toContain('no more feedback');
  });

  it('an end that left comments unsent says to leave them alone, edits or not', async () => {
    const left = await review({ status: 'done', leftUnsent: true });
    expect(left).toContain('do not take the end of the review as their approval');
    expect(left).toContain('leave them exactly as they are');
    expect(left).toContain('Continue with your original plan');
    expect(left).not.toContain('no more feedback');
    expect(left).not.toContain('edited the text of');
    const edited = await review({ status: 'done', leftUnsent: true, editedFiles });
    expect(edited).toContain('they did not send');
    expect(edited).toContain('edited the text of `/abs/a.md` directly');
    // A batch queued before the end is still theirs to address, by its ids.
    const queued = await review({ status: 'done', leftUnsent: true, prompt: 'PROMPT' });
    expect(queued).toContain('PROMPT');
    expect(queued).toContain('Address ONLY the comments listed below');
    expect(queued).toContain('do not take the end of the review as their approval');
  });

  it.each([
    ['batch', { status: 'batch', prompt: 'PROMPT', commentIds: ['c1'], editedFiles }],
    ['final batch', { status: 'done', prompt: 'PROMPT', editedFiles }],
  ])('a %s says so ahead of the comments', async (_name, result) => {
    const text = await review(result);
    expect(text.indexOf('edited the text of')).toBeGreaterThan(0);
    expect(text.indexOf('edited the text of')).toBeLessThan(text.indexOf('PROMPT'));
  });

  it('a cancelled review says so', async () => {
    const text = await review({ status: 'aborted', reason: 'user_cancelled', editedFiles });
    expect(text).toContain('was not completed');
    expect(text).toContain('edited the text of');
  });

  it('names several files', async () => {
    const text = await review({ status: 'done', editedFiles: ['/abs/a.md', '/abs/b.md'] });
    expect(text).toContain('`/abs/a.md`, `/abs/b.md`');
    expect(text).toContain('Read those files again');
  });

  it('mdr_wait, mdr_ask and mdr_critique say so', async () => {
    const waited = await handleWaitToolCall(
      { sessionId: 'rev_1' },
      {
        client: client({
          waitForReview: vi.fn().mockResolvedValue({ status: 'done', editedFiles }),
        }),
      },
    );
    const asked = await handleAskToolCall(
      { sessionId: 'rev_1', questions: [{ filePath: '/abs/a.md', anchor: 'a', text: 'q?' }] },
      {
        client: client({
          postAgentComments: vi.fn().mockResolvedValue({ askId: 'ask_1' }),
          waitForAsk: vi.fn().mockResolvedValue({
            status: 'reply',
            replies: [{ questionIndex: 0, text: 'yes' }],
            totalQuestions: 1,
            editedFiles,
          }),
        }),
      },
    );
    const decided = await handleFocusToolCall(
      {
        filePath: '/abs/a.md',
        author: 'Claude',
        decisions: [
          {
            anchor: 'a',
            question: 'Cap?',
            why: 'lever',
            stakes: 'blocks',
            options: [{ label: 'Keep' }, { label: 'Raise' }],
          },
        ],
      },
      {
        client: client({
          postFocus: vi
            .fn()
            .mockResolvedValue({ askId: 'ask_1', commentIds: ['c1'], warnings: [] }),
          waitForAsk: vi.fn().mockResolvedValue({
            status: 'decided',
            decisions: [
              { commentId: 'c1', question: 'Cap?', verdict: { option: 1, label: 'Raise' } },
            ],
            editedFiles,
          }),
        }),
        openInBrowser: vi.fn().mockResolvedValue(undefined),
        baseUrl: 'http://localhost:1',
        focusEnabled: () => true,
      },
    );
    for (const result of [waited, asked, decided]) {
      expect(result.isError).toBeUndefined();
      expect(result.content[0].text).toContain('edited the text of `/abs/a.md` directly');
    }
  });
});
