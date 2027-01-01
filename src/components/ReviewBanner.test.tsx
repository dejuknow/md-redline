// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useLayoutEffect, useState } from 'react';
import { render, screen, fireEvent, waitFor, cleanup, act, within } from '@testing-library/react';
import { ReviewBanner, type SendNow } from './ReviewBanner';
import type { PreparedSend } from '../hooks/useHandoff';
import { againKey, replyKey, standingKeys } from '../lib/answered-comments';
import type { MdComment } from '../types';
import type { ReviewSession } from '../hooks/useReviewSession';

type BannerProps = Parameters<typeof ReviewBanner>[0];

/** What `prepareSend` resolves to once a review's files are saved, or one is not. */
const saved = (over: Partial<PreparedSend> = {}): PreparedSend => ({
  unsaved: [],
  deleted: [],
  onDisk: new Map(),
  commit: () => {},
  ...over,
});
const unsaved = (file: string, over: Partial<PreparedSend> = {}) =>
  saved({ unsaved: [file], ...over });
const replyOf = (text: string) => ({
  id: `r-${text}`,
  text,
  author: 'Dana',
  timestamp: '2026-01-01T00:00:00.000Z',
});
const comment = (id: string, replies: string[] = []): MdComment => ({
  id,
  anchor: 'x',
  text: `text of ${id}`,
  author: 'Dana',
  timestamp: '2026-01-01T00:00:00.000Z',
  replies: replies.map(replyOf),
});
const response = (body: unknown = { ok: true }) =>
  ({ ok: true, json: async () => body }) as Response;
const refused = (status: number, error: string) =>
  ({ ok: false, status, json: async () => ({ error }) }) as Response;

const fetchMock = vi.fn();
const urls = () => fetchMock.mock.calls.map(([url]) => url as string);
const bodyOf = (call: number) =>
  JSON.parse((fetchMock.mock.calls[call][1] as RequestInit).body as string);

/**
 * Plays the part App plays after a send: `refresh` has the list say what the
 * last one carried, as the server would. A test passing another session object
 * stands for a later poll.
 */
function useRefreshed(sessions: ReviewSession[]) {
  const [sent, setSent] = useState<ReadonlyMap<ReviewSession, ReviewSession>>(new Map());
  const refresh = async () => {
    const [url, init] = fetchMock.mock.lastCall as [string, RequestInit];
    const { commentIds, replyIds } = JSON.parse(init.body as string);
    const s = sessions.find(({ id }) => url.includes(`/${id}/`))!;
    setSent((prev) => {
      const was = prev.get(s) ?? s;
      const keys = (was.sentReplyIds ?? []).filter((k) => !replyIds.includes(k));
      return new Map(prev).set(s, {
        ...was,
        sentCommentIds: [...new Set([...was.sentCommentIds, ...commentIds])],
        sentReplyIds: [...keys, ...replyIds],
      });
    });
  };
  return { shown: sessions.map((s) => sent.get(s) ?? s), refresh };
}

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => response());
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  cleanup();
});

const A = '/tmp/spec-a.md';
const B = '/tmp/spec-b.md';
const agoIso = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

/** A review the agent asked for, waiting on the reader. */
const asked: ReviewSession = {
  id: 'rev_1',
  filePaths: [A, B],
  enableResolve: false,
  status: 'open',
  sentCommentIds: [],
  waitingForAgent: false,
  agentWaiting: true,
  origin: 'user',
  createdAt: '2026-01-01T00:00:00.000Z',
};
/** One the agent opened to leave its own comments. */
const agentReview: ReviewSession = {
  ...asked,
  id: 'rev_agent',
  filePaths: [A],
  origin: 'agent',
  author: 'Claude',
  agentPosted: { comments: 4, replies: 0, at: agoIso(3) },
  lastAgentActivityAt: agoIso(3),
};

/** The server counts from the reader's last answer. */
const NOTHING_POSTED = { comments: 0, replies: 0, at: null };

/** `comments`: the ids of the reader's comments, for each file that has loaded. */
function renderBanner(
  over: Partial<BannerProps> = {},
  comments: Record<string, string[]> = { [A]: ['c1'], [B]: [] },
) {
  const byFile = new Map(Object.entries(comments));
  const props: BannerProps = {
    sessions: [asked],
    commentCounts: new Map([...byFile].map(([path, ids]) => [path, ids.length])),
    commentIdsByFile: byFile,
    onResolved: vi.fn(),
    ...over,
  };
  const view = render(<ReviewBanner {...props} />);
  return {
    ...view,
    props,
    update: (next: Partial<BannerProps>) =>
      view.rerender(<ReviewBanner {...Object.assign(props, next)} />),
  };
}

const row = () => screen.getByTestId('review-banner');
const status = () => row().querySelector('[data-row-status]')!.textContent;
const buttons = () => [...row().querySelectorAll('button')].map((b) => b.textContent);
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const endButton = () => button(/^End review with/);
const primaries = () =>
  [...row().querySelectorAll('button')]
    .filter((b) => /\bbg-primary\b/.test(b.className))
    .map((b) => b.textContent);
/** Opens the list of the reviews the row does not show. */
const openOthers = () => {
  fireEvent.click(button(/^Other reviews/));
  return within(screen.getByRole('dialog', { name: 'Other reviews' }));
};
const outlined = (b: HTMLElement) => /\bborder-border\b/.test(b.className);

describe('ReviewBanner: whose turn it is', () => {
  it('renders nothing when there are no sessions', () => {
    const { container } = renderBanner({ sessions: [] });
    expect(container.firstChild).toBeNull();
  });

  const claude = { ...asked, author: 'Claude' };
  const states: Array<{
    name: string;
    session: ReviewSession;
    props?: Partial<BannerProps>;
    comments?: Record<string, string[]>;
    says: string;
    offers: string[];
    primary?: string;
  }> = [
    {
      name: 'a review asked for, nothing written',
      session: asked,
      comments: { [A]: [], [B]: [] },
      says: 'Your turn. Review spec-a.md and 1 more',
      offers: ['End review'],
    },
    {
      name: 'a review asked for, with comments written',
      session: { ...asked, filePaths: [A] },
      comments: { [A]: ['c1', 'c2', 'c3'] },
      says: 'Your turn. Review spec-a.md',
      offers: ['End review', 'Send 3 comments'],
      primary: 'Send 3 comments',
    },
    {
      name: 'comments sent, the agent away',
      session: {
        ...claude,
        sentCommentIds: ['c1'],
        agentWaiting: false,
        lastGiven: { what: 'comments', count: 1, at: agoIso(4) },
      },
      says: "Claude's turn. You sent 1 comment 4 minutes ago",
      offers: ['End review'],
    },
    {
      name: 'more written while the agent is away',
      session: {
        ...claude,
        sentCommentIds: ['c1'],
        agentWaiting: false,
        lastGiven: { what: 'comments', count: 3, at: agoIso(4) },
      },
      comments: { [A]: ['c1', 'c2'], [B]: [] },
      says: "Claude's turn. You sent 3 comments 4 minutes ago",
      offers: ['End review', 'Send 1 comment'],
      primary: 'Send 1 comment',
    },
    {
      name: 'the agent back for more',
      session: {
        ...claude,
        sentCommentIds: ['c1'],
        lastGiven: { what: 'comments', count: 1, at: agoIso(4) },
      },
      says: 'Your turn. Claude is ready for more feedback',
      offers: ['End review'],
    },
    {
      name: "the agent's own comments, waiting",
      session: agentReview,
      says: 'Your turn. Claude left 4 comments on spec-a.md',
      offers: ['End review'],
    },
    {
      name: "the agent's own comments in several files",
      session: { ...agentReview, filePaths: [A, B] },
      says: 'Your turn. Claude left 4 comments in 2 files',
      offers: ['End review'],
    },
    {
      name: "the agent's comments, not waiting yet",
      session: { ...agentReview, agentWaiting: false },
      says: "Claude's turn. Claude left 4 comments on spec-a.md 3 minutes ago",
      offers: ['End review'],
    },
    {
      name: 'an agent that has only replied',
      session: { ...agentReview, agentPosted: { comments: 0, replies: 2, at: agoIso(3) } },
      says: 'Your turn. Claude replied in spec-a.md',
      offers: ['End review'],
    },
    {
      name: 'an agent that has posted nothing',
      session: {
        ...agentReview,
        agentWaiting: false,
        agentPosted: NOTHING_POSTED,
        lastAgentActivityAt: null,
        author: undefined,
      },
      says: "The agent's turn. Reviewing spec-a.md",
      offers: ['End review'],
    },
    {
      name: 'a question',
      session: { ...agentReview, agentWaiting: false },
      props: {
        pendingAskCountsBySession: new Map([['rev_agent', 1]]),
        onJumpToAsk: () => {},
      },
      says: 'Your turn. Claude asked you a question',
      offers: ['End review', 'Go to question'],
      primary: 'Go to question',
    },
    {
      name: 'a question in a file that is not on screen',
      session: { ...agentReview, agentWaiting: false },
      props: {
        pendingAskCountsBySession: new Map([['rev_agent', 1]]),
        askFilesBySession: new Map([['rev_agent', ['/docs/rollout.md']]]),
        onJumpToAsk: () => {},
      },
      says: 'Your turn. Claude asked you a question in rollout.md',
      offers: ['End review', 'Go to question'],
      primary: 'Go to question',
    },
    {
      name: 'questions in two files, neither on screen',
      session: { ...agentReview, agentWaiting: false },
      props: {
        pendingAskCountsBySession: new Map([['rev_agent', 3]]),
        askFilesBySession: new Map([['rev_agent', ['/docs/rollout.md', '/docs/costs.md']]]),
        onJumpToAsk: () => {},
      },
      says: 'Your turn. Claude asked you 3 questions in 2 files',
      offers: ['End review', 'Go to question'],
      primary: 'Go to question',
    },
    {
      name: 'questions beside comments not sent',
      session: { ...claude, agentWaiting: false },
      props: { pendingAskCountsBySession: new Map([['rev_1', 2]]), onJumpToAsk: () => {} },
      says: 'Your turn. Claude asked you 2 questions',
      offers: ['End review', 'Send 1 comment', 'Go to question'],
      primary: 'Go to question',
    },
    {
      name: 'an answered question',
      session: {
        ...agentReview,
        agentWaiting: false,
        lastGiven: { what: 'answers', count: 1, at: agoIso(1) },
        agentPosted: NOTHING_POSTED,
      },
      says: "Claude's turn. You answered Claude's question 1 minute ago",
      offers: ['End review'],
    },
    {
      name: 'a critique not opened yet',
      session: agentReview,
      props: {
        decisionCountsBySession: new Map([['rev_agent', { total: 3, answered: 2 }]]),
        onOpenFocus: () => {},
        onGoToSummary: () => {},
      },
      says: 'Your turn. 2 of 3 decisions answered',
      offers: ['End review', 'Open critique'],
      primary: 'Open critique',
    },
    {
      name: 'a sent critique',
      session: {
        ...agentReview,
        agentWaiting: false,
        lastGiven: { what: 'decisions', count: 2, at: agoIso(12) },
        agentPosted: NOTHING_POSTED,
      },
      says: "Claude's turn. You sent 2 decisions 12 minutes ago",
      offers: ['End review'],
    },
  ];

  it.each(states)('$name', ({ session, props, comments, says, offers, primary }) => {
    renderBanner({ sessions: [session], ...props }, comments);
    expect(status()).toBe(says);
    expect(buttons()).toEqual(offers);
    expect(primaries()).toEqual(primary ? [primary] : []);
    const yours = says.startsWith('Your turn.');
    const dot = row().querySelector('[data-turn]')!;
    expect(dot).toHaveAttribute('data-turn', yours ? 'reader' : 'agent');
    expect(dot).toHaveClass(yours ? 'bg-warning' : 'bg-content-muted');
    // Quiet beside a next step or on the agent's turn, outlined when it is one.
    expect(outlined(endButton())).toBe(yours && offers.length === 1);
  });

  it('reads out a changed turn, and not the minutes beside it', () => {
    renderBanner({
      sessions: [
        {
          ...claude,
          agentWaiting: false,
          lastGiven: { what: 'comments', count: 1, at: agoIso(4) },
        },
      ],
    });
    expect(within(row()).getByRole('status')).toHaveTextContent(/^Claude's turn\.$/);
  });

  it('names the file in a list of reviews, where the reason does not', () => {
    const back = { ...claude, lastGiven: { what: 'comments' as const, count: 1, at: agoIso(4) } };
    const shown = { ...asked, id: 'rev_shown', filePaths: ['/tmp/shown.md'] };
    const { update } = renderBanner({
      sessions: [shown, back],
      activeFilePath: '/tmp/shown.md',
    });
    openOthers();
    const listed = () =>
      screen.getByRole('dialog', { name: 'Other reviews' }).querySelector('[data-row-status]')!
        .textContent;
    expect(listed()).toBe(
      'Your turn. Claude is ready for more feedback \u00b7 spec-a.md and 1 more',
    );
    update({ sessions: [shown, asked] });
    expect(listed()).toBe('Your turn. Review spec-a.md and 1 more');
  });

  it('names every file of a review in its tooltip', () => {
    renderBanner();
    expect(row().querySelector('[data-row-status]')).toHaveAttribute(
      'title',
      'spec-a.md, spec-b.md',
    );
  });

  it('keeps the minutes current', () => {
    vi.useFakeTimers({ now: new Date('2026-01-01T10:00:00Z') });
    try {
      const at = '2026-01-01T09:58:00Z';
      renderBanner({
        sessions: [
          { ...claude, agentWaiting: false, lastGiven: { what: 'comments', count: 1, at } },
        ],
      });
      expect(status()).toContain('2 minutes ago');
      act(() => vi.advanceTimersByTime(60_000));
      expect(status()).toContain('3 minutes ago');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a session from a server that says less is on the reader', () => {
    renderBanner({ sessions: [{ ...asked, agentWaiting: undefined }] });
    expect(status()).toBe('Your turn. Review spec-a.md and 1 more');
  });

  it('offers no send while a file of the review is opening, and can still end it', () => {
    const { update } = renderBanner({ loadingFiles: new Set([B]) }, { [A]: ['c1'] });
    expect(button('Loading\u2026')).toBeDisabled();
    expect(endButton()).toBeEnabled();
    update({ loadingFiles: new Set() });
    expect(button('Send 1 comment')).toBeEnabled();
  });

  it('sends what is in the open files when one of them has been closed', async () => {
    renderBanner({}, { [A]: ['c1'] });
    fireEvent.click(button('Send 1 comment'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(bodyOf(0)).toMatchObject({ commentIds: ['c1'], commentCounts: { [A]: 1 } });
  });
});

describe('ReviewBanner: sending comments', () => {
  const sendButton = () => button(/^Send \d+ comments?$/);

  it('posts the prompt and the ids, and says who has them', async () => {
    const props = { onHandoffSuccess: vi.fn(), onBatchSent: vi.fn(), showToast: vi.fn() };
    const { props: all } = renderBanner(props, {
      [A]: ['c1', 'c2'],
      [B]: ['c3'],
      '/tmp/another-tab.md': ['c4'],
    });
    fireEvent.click(sendButton());

    await waitFor(() =>
      expect(props.showToast).toHaveBeenCalledWith('Sent 3 comments to the agent', 'success'),
    );
    expect(urls()).toEqual(['/api/review-sessions/rev_1/batch']);
    const body = bodyOf(0);
    expect(body.commentIds).toEqual(['c1', 'c2', 'c3']);
    expect(body.prompt).toContain("I've left review comments");
    expect(body.prompt).toContain(A);
    // The session stays open after a batch, so the agent may ask in it.
    expect(body.prompt).toContain('mdr_ask');
    expect(body.prompt).toContain('"rev_1"');
    expect(props.onHandoffSuccess).toHaveBeenCalledWith(asked);
    expect(props.onBatchSent).toHaveBeenCalledTimes(1);
    expect(all.onResolved).not.toHaveBeenCalled();
  });

  it('offers nothing until the list says what went out', async () => {
    let refreshed!: () => void;
    const onBatchSent = () => new Promise<void>((resolve) => (refreshed = resolve));
    const showToast = vi.fn();
    renderBanner({ onBatchSent, showToast });
    fireEvent.click(sendButton());
    await waitFor(() => expect(showToast).toHaveBeenCalled());
    fireEvent.click(sendButton());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => refreshed());
    fireEvent.click(sendButton());
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  });

  it.each([
    ['2 comments', ['c1', 'c2'], 'Sent 2 comments. Claude gets them on coming back.'],
    ['1 comment', ['c1'], 'Sent 1 comment. Claude gets it on coming back.'],
  ])('says when a busy agent gets %s', async (_n, ids, message) => {
    fetchMock.mockResolvedValue(response({ ok: true, queued: true }));
    const showToast = vi.fn();
    // Being away a while does not stop a send.
    const away = { ...asked, author: 'Claude', agentWaiting: false, waitingForAgent: true };
    renderBanner({ sessions: [away], showToast }, { [A]: ids, [B]: [] });
    fireEvent.click(sendButton());
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(message, 'success'));
  });

  it('sends nothing when a file of the review failed to save, and says so', async () => {
    const prepareSend = vi.fn(async () => unsaved(B));
    const showToast = vi.fn();
    renderBanner({ prepareSend, showToast });
    fireEvent.click(sendButton());

    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(
        "spec-b.md didn't save, so an agent would miss your latest changes.",
        'error',
      ),
    );
    // As long as it takes: nothing is lost by waiting.
    expect(prepareSend).toHaveBeenCalledWith(asked.filePaths);
    expect(fetchMock).not.toHaveBeenCalled();
    // More can still be sent once it saves, so nothing asks to end the review.
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it.each([
    ['at once', false, 'Sent 1 comment to Claude. '],
    ['later', true, 'Sent 1 comment. Claude gets it on coming back. '],
  ])('leaves out what is in a deleted file, going out %s', async (_when, queued, sent) => {
    fetchMock.mockResolvedValue(response({ ok: true, queued }));
    const commit = vi.fn();
    const showToast = vi.fn();
    // Its tab holds unsaved text too, which must not hold up the others.
    const prepareSend = async () => unsaved(A, { deleted: [A], commit });
    renderBanner(
      { sessions: [{ ...asked, author: 'Claude' }], prepareSend, showToast },
      { [A]: ['c1', 'c3'], [B]: ['c2'] },
    );
    fireEvent.click(button('Send 3 comments'));
    await waitFor(() => expect(commit.mock.calls).toEqual([[['c2'], queued]]));
    expect(bodyOf(0)).toMatchObject({ commentIds: ['c2'], filePaths: [B] });
    expect(bodyOf(0).prompt).not.toContain(A);
    expect(showToast.mock.calls).toEqual([
      [`${sent}Not those in spec-a.md, which was deleted.`, 'info'],
    ]);
  });

  it('says nothing of a deleted file with no comments in it', async () => {
    const showToast = vi.fn();
    const prepareSend = async () => saved({ deleted: [A] });
    renderBanner({ prepareSend, showToast }, { [A]: [], [B]: ['c2'] });
    fireEvent.click(sendButton());
    await waitFor(() =>
      expect(showToast.mock.calls).toEqual([['Sent 1 comment to the agent', 'success']]),
    );
    expect(bodyOf(0).filePaths).toEqual([B]);
  });

  it('sends nothing when every comment is in a deleted file, and says so', async () => {
    const showToast = vi.fn();
    const prepareSend = async () => saved({ deleted: [A, B] });
    renderBanner({ prepareSend, showToast }, { [A]: ['c1'], [B]: ['c2'] });
    fireEvent.click(button('Send 2 comments'));
    await waitFor(() =>
      expect(showToast.mock.calls).toEqual([
        ['spec-a.md and spec-b.md were deleted, so nothing was sent.', 'error'],
      ]),
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(button('Send 2 comments')).toBeEnabled();
  });

  it.each([
    ['at once', { ok: true }, false],
    ['queued behind a busy agent', { ok: true, queued: true }, true],
  ])('commits only after the post succeeds, going out %s', async (_how, body, queued) => {
    let answer!: (res: Response) => void;
    fetchMock.mockReturnValue(new Promise<Response>((resolve) => (answer = resolve)));
    const commit = vi.fn();
    renderBanner({ prepareSend: async () => saved({ commit }) });
    fireEvent.click(sendButton());
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(commit).not.toHaveBeenCalled();

    answer(response(body));
    await waitFor(() => expect(commit.mock.calls).toEqual([[['c1'], queued]]));
  });

  it.each([
    [
      'refuses',
      () => Promise.resolve(refused(409, 'Session is not open')),
      'Session is not open',
      0,
    ],
    // The batch can be there, with only its answer lost: the list says.
    ['cannot be reached', () => Promise.reject(new Error('offline')), 'offline', 1],
  ])('hands nothing over when the server %s', async (_how, answer, reason, refreshes) => {
    fetchMock.mockImplementation(answer);
    const props = { onHandoffSuccess: vi.fn(), onBatchSent: vi.fn(), showToast: vi.fn() };
    renderBanner(props);
    fireEvent.click(sendButton());
    await waitFor(() =>
      expect(props.showToast).toHaveBeenCalledWith(`Batch send failed: ${reason}`, 'error'),
    );
    expect(props.onHandoffSuccess).not.toHaveBeenCalled();
    await waitFor(() => expect(sendButton()).toBeEnabled());
    expect(props.onBatchSent).toHaveBeenCalledTimes(refreshes);
  });

  // The busy state used to be claimed after the save wait, so a second click
  // in that window captured the same unsent ids and posted them again.
  it('a second click while the first waits on a save posts once', async () => {
    let land!: (prepared: PreparedSend) => void;
    const prepareSend = vi.fn(() => new Promise<PreparedSend>((resolve) => (land = resolve)));
    renderBanner({ prepareSend });
    const send = sendButton();
    fireEvent.click(send);
    fireEvent.click(send);
    land(saved());
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(prepareSend).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['says why', 'spec-a.md was closed.', [['spec-a.md was closed.', 'error']]],
    ['is quiet when the reader has been told', '', []],
  ])('sends nothing when what they wrote is not in the file, and %s', async (_n, stopped, told) => {
    const showToast = vi.fn();
    let prepared = saved({ stopped });
    renderBanner({ prepareSend: async () => prepared, showToast });
    fireEvent.click(sendButton());
    await waitFor(() => expect(sendButton()).toBeEnabled());
    expect(showToast.mock.calls).toEqual(told);
    // Another file that did not save changes nothing: that notice would replace this one.
    prepared = { ...unsaved(B), stopped };
    fireEvent.click(sendButton());
    await waitFor(() => expect(sendButton()).toBeEnabled());
    expect(showToast.mock.calls).toEqual([...told, ...told]);
    fireEvent.click(endButton());
    fireEvent.click(button('Send and end'));
    await waitFor(() => expect(endButton()).toBeEnabled());
    expect(showToast.mock.calls).toEqual([...told, ...told, ...told]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("one waiting on a save leaves another review's buttons working", async () => {
    const other: ReviewSession = { ...asked, id: 'rev_2', filePaths: ['/tmp/spec-c.md'] };
    const prepareSend = (paths: string[]) =>
      paths.includes(A) ? new Promise<PreparedSend>(() => {}) : Promise.resolve(saved());
    renderBanner(
      { sessions: [asked, other], prepareSend, activeFilePath: A },
      { [A]: ['c1'], [B]: [], '/tmp/spec-c.md': ['c9'] },
    );
    const send = button(/^Send \d+ comment/);
    fireEvent.click(send);
    fireEvent.click(openOthers().getByRole('button', { name: /^Send \d+ comment/ }));
    await waitFor(() => expect(urls()).toEqual(['/api/review-sessions/rev_2/batch']));
    expect(send).toBeDisabled();
  });
});

describe('ReviewBanner: one comment sent now', () => {
  const now = (id: string, path = A): SendNow => ({ sessionId: 'rev_1', path, id });
  const onDisk = (...ids: string[]) => new Map([[A, ids.map((id) => comment(id))]]);
  const ONE = { commentIds: ['c2'], replyIds: standingKeys([comment('c2')], A).get('c2') };

  const app = {} as { list: readonly SendNow[]; want: (...ones: SendNow[]) => void };
  /** As App has them: the list of those wanted, and what the server says it has. */
  function Wanting({ wanted, ...props }: Partial<BannerProps> & { wanted: readonly SendNow[] }) {
    const [left, setLeft] = useState(wanted);
    useLayoutEffect(() => {
      app.list = left;
      app.want = (...ones) => act(() => setLeft(ones));
    });
    const { shown, refresh } = useRefreshed([asked]);
    return (
      <ReviewBanner
        sessions={shown}
        commentCounts={new Map([[A, 2]])}
        commentIdsByFile={new Map([[A, ['c1', 'c2']]])}
        prepareSend={async () => saved({ onDisk: onDisk('c1', 'c2') })}
        onBatchSent={refresh}
        onResolved={vi.fn()}
        {...props}
        sendNow={left}
        changeSendNow={setLeft}
      />
    );
  }

  it('goes by itself, and the others stay on offer', async () => {
    const commit = vi.fn();
    const prepareSend = vi.fn<NonNullable<BannerProps['prepareSend']>>(async () =>
      saved({ onDisk: onDisk('c1', 'c2'), commit }),
    );
    const showToast = vi.fn();
    render(<Wanting wanted={[now('c2')]} prepareSend={prepareSend} showToast={showToast} />);
    await waitFor(() => expect(button('Send 1 comment')).toBeEnabled());
    expect(urls()).toEqual(['/api/review-sessions/rev_1/batch']);
    expect(bodyOf(0)).toMatchObject(ONE);
    expect(bodyOf(0).prompt).toContain('ONLY the comments with the following IDs: `c2`.');
    // A copy of the file, in the same review, has a comment of the same id.
    expect(bodyOf(0).prompt).not.toContain(B);
    expect(bodyOf(0).filePaths).toEqual([A]);
    expect(showToast.mock.calls).toEqual([['Sent 1 comment to the agent', 'success']]);
    // Only its own file has to be saved, and the reader is not done with the diff.
    expect(prepareSend.mock.calls).toEqual([[[A]]]);
    expect(commit.mock.calls).toEqual([[['c2'], false, { keepReferences: true }]]);
  });

  it('two go one after the other', async () => {
    render(<Wanting wanted={[now('c2'), now('c1')]} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect([bodyOf(0).commentIds, bodyOf(1).commentIds]).toEqual([['c2'], ['c1']]);
  });

  it('waits for a send that is out, and goes no second time when that had it', async () => {
    let answer!: (res: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => (answer = resolve)));
    render(<Wanting wanted={[]} />);
    fireEvent.click(button('Send 2 comments'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    app.want(now('c2'));
    expect(app.list).toHaveLength(1);

    await act(async () => answer(response()));
    await waitFor(() => expect(app.list).toEqual([]));
    await waitFor(() => expect(endButton()).toBeEnabled());
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('stays in the file when that did not save, and says so', async () => {
    const showToast = vi.fn();
    render(
      <Wanting wanted={[now('c2')]} prepareSend={async () => unsaved(A)} showToast={showToast} />,
    );
    await waitFor(() =>
      expect(showToast.mock.calls).toEqual([
        ["spec-a.md didn't save, so an agent would miss your latest changes.", 'error'],
      ]),
    );
    expect(button('Send 2 comments')).toBeEnabled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('stays in the file when that was deleted, saved or not, and says so', async () => {
    for (const prepared of [
      saved({ deleted: [A], onDisk: onDisk('c1', 'c2') }),
      unsaved(A, { deleted: [A] }),
    ]) {
      const showToast = vi.fn();
      render(
        <Wanting wanted={[now('c2')]} prepareSend={async () => prepared} showToast={showToast} />,
      );
      await waitFor(() =>
        expect(showToast.mock.calls).toEqual([
          ['spec-a.md was deleted, so nothing was sent.', 'error'],
        ]),
      );
      expect(fetchMock).not.toHaveBeenCalled();
      cleanup();
    }
  });

  it('does not go when the file was closed before it saved', async () => {
    const showToast = vi.fn();
    const prepareSend = async () =>
      saved({ onDisk: onDisk('c1', 'c2'), stopped: 'It was closed.' });
    render(<Wanting wanted={[now('c2')]} prepareSend={prepareSend} showToast={showToast} />);
    await waitFor(() => expect(showToast.mock.calls).toEqual([['It was closed.', 'error']]));
    expect(app.list).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('is left out when it is gone from the file', async () => {
    const prepareSend = vi.fn(async () => saved({ onDisk: onDisk('c1') }));
    render(<Wanting wanted={[now('c2')]} prepareSend={prepareSend} />);
    await waitFor(() => expect(prepareSend).toHaveBeenCalled());
    await waitFor(() => expect(button('Send 2 comments')).toBeEnabled());
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('goes with the end of its review, once', async () => {
    let land!: (prepared: PreparedSend) => void;
    const prepareSend = vi
      .fn(async () => saved({ onDisk: onDisk('c1', 'c2') }))
      .mockReturnValueOnce(new Promise<PreparedSend>((resolve) => (land = resolve)));
    render(<Wanting wanted={[]} prepareSend={prepareSend} />);
    // The big Send waits for a save; one more is wanted, and then the end.
    fireEvent.click(button('Send 2 comments'));
    app.want(now('c2'));
    fireEvent.click(endButton());
    fireEvent.click(button('Send and end'));
    expect(app.list).toEqual([]);
    await act(async () => land(saved()));
    await waitFor(() => expect(urls()).toEqual(['/api/review-sessions/rev_1/finish']));
    expect(bodyOf(0).commentIds).toEqual(['c1', 'c2']);
  });

  it.each([
    [
      'the server refuses the end',
      () => fetchMock.mockResolvedValueOnce(refused(500, 'Out of order')),
      async () => saved(),
      ['/api/review-sessions/rev_1/finish', '/api/review-sessions/rev_1/batch'],
    ],
    [
      'the end asks about a file that did not save',
      () => {},
      async () => unsaved(A),
      ['/api/review-sessions/rev_1/batch'],
    ],
  ])('still goes when %s', async (_why, arrange, endPrepared, posts) => {
    arrange();
    const prepareSend = vi
      .fn(async () => saved({ onDisk: onDisk('c1', 'c2') }))
      // Its own save is out when the end takes over.
      .mockReturnValueOnce(new Promise<PreparedSend>(() => {}))
      .mockImplementationOnce(endPrepared);
    render(<Wanting wanted={[now('c2')]} prepareSend={prepareSend} />);
    expect(app.list).toEqual([]);
    fireEvent.click(endButton());
    fireEvent.click(button('Send and end'));
    await waitFor(() => expect(urls()).toEqual(posts));
    expect(bodyOf(posts.length - 1)).toMatchObject(ONE);
    expect(app.list).toEqual([]);
  });
});

describe('ReviewBanner: ending a review', () => {
  const allSent = { ...asked, sentCommentIds: ['c1'] };
  const closed = () => response({ ok: true, session: { ...asked, status: 'done' } });
  const dialog = () => screen.getByRole('alertdialog');
  const choices = () => [...dialog().querySelectorAll('button')].map((b) => b.textContent);
  const choose = (name: string) => fireEvent.click(within(dialog()).getByRole('button', { name }));

  it.each([
    ['the reader asked for', allSent, '/api/review-sessions/rev_1/finish'],
    ['the agent opened', agentReview, '/api/review-sessions/rev_agent/agent-done'],
  ])('one %s just ends when nothing is left over', async (_which, review, url) => {
    const ended = {
      ...review,
      status: 'done',
      toldEdits: { [A]: { text: 'k', at: 1 } },
    };
    fetchMock.mockResolvedValue(response({ ok: true, session: ended }));
    const over = { showToast: vi.fn(), onResolved: vi.fn() };
    renderBanner({ sessions: [review], ...over });
    fireEvent.click(endButton());
    expect(screen.queryByRole('alertdialog')).toBeNull();
    // As it closed, with what the end delivered.
    await waitFor(() => expect(over.onResolved.mock.calls).toEqual([[ended]]));
    expect(urls()).toEqual([url]);
    const { body } = fetchMock.mock.calls[0][1] as RequestInit;
    expect(body ?? '').not.toContain('leftUnsent');
    expect(over.showToast.mock.calls).toEqual([['Review ended', 'success']]);
  });

  // The agent is writing to a file, so the server ends it a moment later.
  it.each([
    ['the reader asked for', allSent],
    ['the agent opened', agentReview],
  ])('one %s is not said to have ended when the server puts that off', async (_which, review) => {
    const showToast = vi.fn();
    renderBanner({ sessions: [review], showToast });
    fireEvent.click(endButton());
    await waitFor(() => expect(showToast).toHaveBeenCalledWith('Ending the review', 'success'));
  });

  it('sends the counts a queued batch needs, and no prompt, when all is sent', async () => {
    renderBanner({ sessions: [allSent] });
    fireEvent.click(endButton());
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(bodyOf(0)).toEqual({ commentCounts: { [A]: 1, [B]: 0 } });
  });

  // An end that carries nothing new hands no comments off: resetting the diff
  // then would hide the agent's last round of edits. The agent goes back to
  // the files all the same, so the reader's own edits must be on disk.
  it.each([
    ['the reader asked for', allSent],
    ['the agent opened', agentReview],
  ])('one %s waits for saves, once, and records nothing as given', async (_which, review) => {
    let land!: (prepared: PreparedSend) => void;
    const prepareSend = vi.fn(() => new Promise<PreparedSend>((resolve) => (land = resolve)));
    const commit = vi.fn();
    const over = { onHandoffSuccess: vi.fn(), onResolved: vi.fn(), prepareSend };
    renderBanner({ sessions: [review], ...over });
    fireEvent.click(endButton());
    expect(endButton()).toBeDisabled();
    fireEvent.click(endButton());
    expect(prepareSend.mock.calls).toEqual([[review.filePaths, 3_000]]);
    expect(fetchMock).not.toHaveBeenCalled();

    await act(async () => land(saved({ commit })));
    await waitFor(() => expect(over.onResolved).toHaveBeenCalled());
    expect(over.onHandoffSuccess).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the reader asked for', allSent],
    ['the agent opened', agentReview],
  ])('one %s stays open when the server refuses', async (_which, review) => {
    fetchMock.mockResolvedValue(refused(409, 'Already done'));
    const over = { showToast: vi.fn(), onResolved: vi.fn() };
    renderBanner({ sessions: [review], ...over });
    fireEvent.click(endButton());
    await waitFor(() =>
      expect(over.showToast).toHaveBeenCalledWith("Couldn't end review: Already done", 'error'),
    );
    expect(over.onResolved).not.toHaveBeenCalled();
    expect(endButton()).toBeEnabled();
  });

  describe('with comments not sent', () => {
    const three = { [A]: ['c1', 'c2'], [B]: ['c3'] };

    it('asks, and Keep reviewing leaves it open', () => {
      renderBanner({}, three);
      fireEvent.click(endButton());
      expect(dialog()).toHaveAccessibleName('Send your 3 comments before ending?');
      expect(dialog()).toHaveTextContent('They stay in the file either way.');
      expect(choices()).toEqual(['Keep reviewing', 'End without sending', 'Send and end']);
      // Enter must not lose anything.
      expect(within(dialog()).getByRole('button', { name: 'Send and end' })).toHaveFocus();
      choose('Keep reviewing');
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(endButton()).toBeEnabled();
    });

    it('reads right for one comment', () => {
      renderBanner();
      fireEvent.click(endButton());
      expect(dialog()).toHaveAccessibleName('Send your comment before ending?');
      expect(dialog()).toHaveTextContent('It stays in the file either way.');
    });

    // It waits for a write of the agent's, and could still lose to a cancel.
    it('does not claim to have sent them when the server puts the end off', async () => {
      const [commit, showToast] = [vi.fn(), vi.fn()];
      renderBanner({ prepareSend: async () => saved({ commit }), showToast }, three);
      fireEvent.click(endButton());
      choose('Send and end');
      await waitFor(() =>
        expect(showToast).toHaveBeenCalledWith(
          'Sending 3 comments and ending the review',
          'success',
        ),
      );
      expect(commit).toHaveBeenCalledWith(['c1', 'c2', 'c3'], true);
    });

    it('Send and end delivers them with the end', async () => {
      const over = {
        onHandoffSuccess: vi.fn(),
        onResolved: vi.fn(),
        showToast: vi.fn(),
      };
      const ended = { ...asked, status: 'done' as const };
      fetchMock.mockResolvedValue(response({ ok: true, session: ended }));
      renderBanner(over, three);
      fireEvent.click(endButton());
      choose('Send and end');
      expect(screen.queryByRole('alertdialog')).toBeNull();
      await waitFor(() => expect(over.onResolved).toHaveBeenCalledWith(ended));

      expect(urls()).toEqual(['/api/review-sessions/rev_1/finish']);
      const body = bodyOf(0);
      expect(body).toMatchObject({
        commentIds: ['c1', 'c2', 'c3'],
        commentCounts: { [A]: 2, [B]: 1 },
      });
      expect(body).not.toHaveProperty('leftUnsent');
      expect(body.prompt).toContain('`c3`');
      // The end closes the session, so the prompt must not offer mdr_ask on it.
      expect(body.prompt).not.toContain('mdr_ask');
      expect(over.onHandoffSuccess).toHaveBeenCalledWith(asked);
      expect(over.showToast.mock.calls).toEqual([
        ['Sent 3 comments and ended the review', 'success'],
      ]);
    });

    // Put off while the agent has a batch to take, the end can still lose to
    // the agent cancelling.
    it.each([
      ['closed the review', { ok: true, session: { ...asked, status: 'done' } }, false],
      ['put the end off', { ok: true }, true],
    ])('Send and end counts as given only once the server %s', async (_how, body, queued) => {
      fetchMock.mockResolvedValue(response(body));
      const commit = vi.fn();
      renderBanner({ prepareSend: async () => saved({ commit }) });
      fireEvent.click(endButton());
      choose('Send and end');
      await waitFor(() => expect(commit.mock.calls).toEqual([[['c1'], queued]]));
    });

    it('End without sending goes on though what they wrote is not all in the file', async () => {
      fetchMock.mockResolvedValue(closed());
      renderBanner({ prepareSend: async () => saved({ stopped: '' }) }, three);
      fireEvent.click(endButton());
      choose('End without sending');
      await waitFor(() => expect(urls()).toEqual(['/api/review-sessions/rev_1/finish']));
    });

    it('End without sending tells the server they were left, and records nothing', async () => {
      const commit = vi.fn();
      const over = { onHandoffSuccess: vi.fn(), showToast: vi.fn() };
      fetchMock.mockResolvedValue(closed());
      renderBanner({ prepareSend: async () => saved({ commit }), ...over }, three);
      fireEvent.click(endButton());
      choose('End without sending');
      await waitFor(() => expect(over.showToast).toHaveBeenCalled());
      expect(urls()).toEqual(['/api/review-sessions/rev_1/finish']);
      expect(bodyOf(0)).toEqual({ commentCounts: { [A]: 2, [B]: 1 }, leftUnsent: true });
      expect(over.showToast.mock.calls).toEqual([['Review ended', 'success']]);
      expect(commit).not.toHaveBeenCalled();
      expect(over.onHandoffSuccess).not.toHaveBeenCalled();
    });

    it('a send that lands while it asks does not take the question away, and either answer ends it', async () => {
      const over = { showToast: vi.fn(), onResolved: vi.fn() };
      fetchMock.mockResolvedValue(closed());
      const { update } = renderBanner(over);
      fireEvent.click(endButton());
      update({ sessions: [allSent] });
      expect(dialog()).toHaveAccessibleName('Send your comment before ending?');
      choose('Send and end');
      await waitFor(() => expect(over.onResolved).toHaveBeenCalled());
      expect(bodyOf(0)).toEqual({ commentCounts: { [A]: 1, [B]: 0 } });
      expect(over.showToast.mock.calls).toEqual([['Review ended', 'success']]);
    });

    it('cannot end it while an earlier send is posting, then can', async () => {
      let answerSend!: (res: Response) => void;
      fetchMock.mockImplementationOnce(() => new Promise((resolve) => (answerSend = resolve)));
      let letSaveGo!: (prepared: PreparedSend) => void;
      renderBanner({
        prepareSend: vi
          .fn(async () => saved())
          .mockImplementationOnce(() => new Promise((resolve) => (letSaveGo = resolve))),
      });
      fireEvent.click(button('Send 1 comment'));
      fireEvent.click(endButton());
      await act(async () => letSaveGo(saved()));
      const sendAndEnd = within(dialog()).getByRole('button', { name: 'Send and end' });
      expect(sendAndEnd).toBeDisabled();
      expect(within(dialog()).getByRole('button', { name: 'End without sending' })).toBeDisabled();
      expect(within(dialog()).getByRole('button', { name: 'Keep reviewing' })).toBeEnabled();
      await act(async () => answerSend(response()));
      expect(sendAndEnd).toBeEnabled();
      fireEvent.click(sendAndEnd);
      await waitFor(() =>
        expect(urls()).toEqual([
          '/api/review-sessions/rev_1/batch',
          '/api/review-sessions/rev_1/finish',
        ]),
      );
    });

    it('focuses the safe button again when it comes to ask something else', () => {
      const { update } = renderBanner({
        pendingAskCountsBySession: new Map([['rev_1', 1]]),
      });
      fireEvent.click(endButton());
      update({ sessions: [allSent] });
      expect(dialog()).toHaveAccessibleName("End without answering the agent's question?");
      expect(within(dialog()).getByRole('button', { name: 'Keep reviewing' })).toHaveFocus();
    });

    it('says when a file is not open here, and tells the agent some may be left', async () => {
      renderBanner({}, { [A]: ['c1'] });
      fireEvent.click(endButton());
      expect(dialog()).toHaveTextContent(
        "It stays in the file either way. spec-b.md isn't open here, so comments in it won't be sent.",
      );
      choose('Send and end');
      await waitFor(() => expect(fetchMock).toHaveBeenCalled());
      expect(bodyOf(0)).toMatchObject({ commentIds: ['c1'], leftUnsent: true });
    });

    it('one agent having it does not make it sent in another review of the same file', () => {
      const second = { ...asked, id: 'rev_2' };
      renderBanner({
        sessions: [{ ...asked, sentCommentIds: ['c1'] }, second],
      });
      // The one with something to send takes the row.
      const endSecond = endButton();
      const first = openOthers();
      expect(screen.getAllByRole('button', { name: 'Send 1 comment' })).toHaveLength(1);
      expect(first.queryByRole('button', { name: 'Send 1 comment' })).toBeNull();
      fireEvent.click(endSecond);
      expect(dialog()).toHaveAccessibleName('Send your comment before ending?');
      choose('Keep reviewing');
      fireEvent.click(openOthers().getByRole('button', { name: /^End review with/ }));
      expect(screen.queryByRole('alertdialog')).toBeNull();
    });

    it('says a file is not open beside a question left unanswered', () => {
      renderBanner({ pendingAskCountsBySession: new Map([['rev_1', 1]]) }, { [A]: [] });
      fireEvent.click(endButton());
      expect(dialog()).toHaveTextContent(
        "The agent will be told you didn't answer. spec-b.md isn't open here, so comments in it won't be sent.",
      );
    });

    it("says so when the agent's question goes unanswered too", () => {
      const session = { ...asked, author: 'Claude' };
      renderBanner({ sessions: [session], pendingAskCountsBySession: new Map([['rev_1', 1]]) });
      fireEvent.click(endButton());
      expect(dialog()).toHaveTextContent(
        "It stays in the file either way. Claude will be told you didn't answer.",
      );
    });
  });

  it('asks when a file of the review is not open here, since it may hold comments', async () => {
    renderBanner({}, { [A]: [] });
    fireEvent.click(endButton());
    expect(dialog()).toHaveAccessibleName("spec-b.md isn't open here");
    expect(dialog()).toHaveTextContent("If you left comments in it, they won't be sent.");
    expect(within(dialog()).getByRole('button', { name: 'Keep reviewing' })).toHaveFocus();
    choose('End review');
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(bodyOf(0)).toEqual({ commentCounts: { [A]: 0 }, leftUnsent: true });
  });

  it.each([
    [1, "End without answering Claude's question?"],
    [2, "End without answering Claude's 2 questions?"],
  ])('asks before leaving %i of its questions', async (count, title) => {
    renderBanner({
      sessions: [agentReview],
      pendingAskCountsBySession: new Map([['rev_agent', count]]),
    });
    fireEvent.click(endButton());
    expect(dialog()).toHaveAccessibleName(title);
    expect(dialog()).toHaveTextContent("Claude will be told you didn't answer.");
    expect(choices()).toEqual(['Keep reviewing', 'End review']);
    expect(within(dialog()).getByRole('button', { name: 'Keep reviewing' })).toHaveFocus();
    expect(fetchMock).not.toHaveBeenCalled();
    choose('End review');
    await waitFor(() => expect(urls()).toEqual(['/api/review-sessions/rev_agent/agent-done']));
  });

  it('names an agent it does not know as the agent', () => {
    renderBanner({
      sessions: [{ ...agentReview, author: undefined }],
      pendingAskCountsBySession: new Map([['rev_agent', 1]]),
    });
    fireEvent.click(button('End review with the agent'));
    expect(dialog()).toHaveAccessibleName("End without answering the agent's question?");
    expect(dialog()).toHaveTextContent("The agent will be told you didn't answer.");
  });

  describe('when a file did not save', () => {
    const two = { [A]: ['on-disk', 'only-here'], [B]: [] };
    const setup = (
      session: ReviewSession,
      prepared: PreparedSend,
      over: Partial<BannerProps> = {},
    ) => {
      const props = {
        onResolved: vi.fn(),
        showToast: vi.fn(),
        prepareSend: async () => prepared,
        ...over,
      };
      renderBanner({ sessions: [session], ...props }, two);
      fireEvent.click(endButton());
      return props;
    };
    const unsavedDialog = (name = "spec-a.md didn't save") =>
      screen.findByRole('alertdialog', { name });

    it.each([
      ['the reader asked for', { ...asked, sentCommentIds: ['on-disk', 'only-here'] }],
      ['the agent opened', agentReview],
    ])('one %s asks first, and Keep reviewing leaves it open', async (_which, review) => {
      const { onResolved, showToast } = setup(review, unsaved(A));
      expect(await unsavedDialog()).toHaveTextContent(
        "If you end the review now, the agent won't see your latest changes to this file.",
      );
      // The dialog is the message: a toast would say the same thing again.
      expect(showToast).not.toHaveBeenCalled();
      expect(choices()).toEqual(['Keep reviewing', 'End anyway']);
      const keep = within(dialog()).getByRole('button', { name: 'Keep reviewing' });
      await waitFor(() => expect(keep).toHaveFocus());
      fireEvent.click(keep);

      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(onResolved).not.toHaveBeenCalled();
      expect(endButton()).toBeEnabled();
    });

    it('End anyway sends only the comments the agent will find on disk', async () => {
      const commit = vi.fn();
      const prepareSend = vi.fn<NonNullable<BannerProps['prepareSend']>>(async () =>
        unsaved(A, { onDisk: new Map([[A, [comment('on-disk')]]]), commit }),
      );
      const { onResolved } = setup(asked, saved(), { prepareSend });
      choose('Send and end');
      await unsavedDialog();
      choose('End anyway');

      await waitFor(() => expect(onResolved).toHaveBeenCalledTimes(1));
      expect(urls()).toEqual(['/api/review-sessions/rev_1/finish']);
      const body = bodyOf(0);
      expect(body.commentIds).toEqual(['on-disk']);
      expect(body.prompt).not.toContain('only-here');
      expect(body.replyIds).toEqual(standingKeys([comment('on-disk')], A).get('on-disk'));
      expect(commit).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('alertdialog')).toBeNull();
      // The reader has already waited for it once.
      expect(prepareSend.mock.calls.map(([, atMostMs]) => atMostMs)).toEqual([3_000, 0]);
    });

    it('End anyway after End without sending still sends nothing', async () => {
      const { onResolved } = setup(
        asked,
        unsaved(A, { onDisk: new Map([[A, [comment('on-disk')]]]) }),
      );
      choose('End without sending');
      await unsavedDialog();
      choose('End anyway');
      await waitFor(() => expect(onResolved).toHaveBeenCalled());
      expect(bodyOf(0)).toEqual({ commentCounts: { [A]: 2, [B]: 0 }, leftUnsent: true });
    });

    it('End anyway ends without a prompt when no comment reached the disk', async () => {
      const { onResolved } = setup(
        asked,
        unsaved(A, { onDisk: new Map([[A, [comment('another')]]]) }),
      );
      choose('Send and end');
      await unsavedDialog();
      choose('End anyway');
      await waitFor(() => expect(onResolved).toHaveBeenCalled());
      // The agent must not take silence for having nothing to say.
      expect(bodyOf(0)).toEqual({ commentCounts: { [A]: 2, [B]: 0 }, leftUnsent: true });
    });

    it('End anyway leaves out a reply that is not on disk, and sends the one that is', async () => {
      const [first, second, third] = ['first', 'second', 'third'].map((text) =>
        replyKey(replyOf(text)),
      );
      // The agent has the first reply on each. A second one reached the disk on
      // one of them only, and a third on neither.
      setup(
        { ...asked, sentCommentIds: ['on-disk', 'only-here'], sentReplyIds: [first] },
        unsaved(A, {
          onDisk: new Map([
            [A, [comment('on-disk', ['first', 'second']), comment('only-here', ['first'])]],
          ]),
        }),
        {
          commentStanding: new Map([
            [
              A,
              new Map([
                ['on-disk', [third]],
                ['only-here', [third]],
              ]),
            ],
          ]),
        },
      );
      choose('Send and end');
      await unsavedDialog();
      choose('End anyway');
      const keys = standingKeys([comment('on-disk', ['first', 'second'])], A).get('on-disk')!;
      expect(keys.some((k) => k.endsWith(second))).toBe(true);
      await waitFor(() => expect(fetchMock).toHaveBeenCalled());
      expect(bodyOf(0)).toMatchObject({
        commentIds: ['on-disk'],
        replyIds: keys,
        leftUnsent: true,
      });
    });

    it('its question goes with the review, and lets go of the row', async () => {
      const other = { ...agentReview, id: 'rev_other', filePaths: [B], author: 'Codex' };
      const { update } = renderBanner(
        {
          activeFilePath: A,
          sessions: [asked, other],
          prepareSend: async () => unsaved(A),
        },
        { [A]: [], [B]: [] },
      );
      fireEvent.click(endButton());
      await unsavedDialog();
      const third = { ...asked, id: 'rev_3', filePaths: [A] };
      update({ sessions: [third, other] });
      expect(screen.queryByRole('alertdialog')).toBeNull();
      const shows = () => screen.getByTestId('review-banner').textContent;
      expect(shows()).toContain('Review spec-a.md');
      update({ sessions: [third, other], activeFilePath: B });
      expect(shows()).toContain('Codex');
    });

    it('ending another review meanwhile keeps the question', async () => {
      const other = { ...asked, id: 'rev_2', filePaths: [B] };
      let answerFirst!: (prepared: PreparedSend) => void;
      const over = {
        activeFilePath: A,
        sessions: [{ ...asked, filePaths: [A] }, other],
        prepareSend: vi
          .fn(async () => saved())
          .mockImplementationOnce(() => new Promise((resolve) => (answerFirst = resolve))),
      };
      renderBanner(over, { [A]: [], [B]: ['c2'] });
      fireEvent.click(endButton());
      fireEvent.click(openOthers().getByRole('button', { name: /^End review with/ }));
      expect(dialog()).toHaveAccessibleName('Send your comment before ending?');
      await act(async () => answerFirst(unsaved(A)));
      choose('Send and end');
      await waitFor(() => expect(urls()).toEqual(['/api/review-sessions/rev_2/finish']));
      await unsavedDialog();
      choose('End anyway');
      await waitFor(() => expect(urls()[1]).toBe('/api/review-sessions/rev_1/finish'));
    });

    it('one that was deleted asks too, and End anyway sends what is in the others', async () => {
      const prepareSend = async () => saved({ deleted: [A] });
      const props = { prepareSend, onResolved: vi.fn() };
      renderBanner(props, { [A]: ['c1'], [B]: ['c2'] });
      fireEvent.click(endButton());
      choose('Send and end');
      expect(await unsavedDialog('spec-a.md was deleted')).toHaveTextContent(
        "If you end the review now, the agent won't see your latest changes to this file.",
      );
      expect(fetchMock).not.toHaveBeenCalled();
      choose('End anyway');
      await waitFor(() => expect(props.onResolved).toHaveBeenCalledTimes(1));
      expect(bodyOf(0)).toMatchObject({ commentIds: ['c2'], filePaths: [B], leftUnsent: true });
      expect(bodyOf(0).prompt).not.toContain(A);
    });

    it('one that was deleted is not asked about when nothing was to be sent', async () => {
      const prepareSend = async () => saved({ deleted: [A] });
      const props = { prepareSend, onResolved: vi.fn() };
      renderBanner(props, { [A]: ['c1'], [B]: [] });
      fireEvent.click(endButton());
      choose('End without sending');
      await waitFor(() => expect(props.onResolved).toHaveBeenCalledTimes(1));
      expect(bodyOf(0)).toEqual({
        commentCounts: expect.anything(),
        filePaths: [B],
        leftUnsent: true,
      });
    });

    it('one that was deleted asks for a review the agent opened, which reads it', async () => {
      const { onResolved } = setup(agentReview, saved({ deleted: [A] }));
      await unsavedDialog('spec-a.md was deleted');
      expect(fetchMock).not.toHaveBeenCalled();
      choose('End anyway');
      await waitFor(() => expect(onResolved).toHaveBeenCalledTimes(1));
      expect(bodyOf(0)).toEqual({ leftUnsent: true });
    });

    it('names every file that did not save, and asks again about one that fails later', async () => {
      const prepareSend = vi
        .fn(async () => saved({ unsaved: [A, B] }))
        .mockResolvedValueOnce(unsaved(A));
      const { onResolved } = setup(agentReview, saved(), { prepareSend });
      await unsavedDialog();

      // The other one failed while the question was up.
      choose('End anyway');
      expect(await unsavedDialog("2 files didn't save")).toHaveTextContent(
        "the agent won't see your latest changes to spec-a.md and spec-b.md.",
      );
      expect(fetchMock).not.toHaveBeenCalled();

      choose('End anyway');
      await waitFor(() => expect(onResolved).toHaveBeenCalledTimes(1));
      expect(urls()).toEqual(['/api/review-sessions/rev_agent/agent-done']);
      // It reads the file, and must not take a missing reply for none.
      expect(bodyOf(0)).toEqual({ leftUnsent: true });
    });
  });

  it('takes over from a send still waiting for saves', async () => {
    let answerEnd!: (res: Response) => void;
    fetchMock.mockImplementation(() => new Promise((resolve) => (answerEnd = resolve)));
    const waits: ((prepared: PreparedSend) => void)[] = [];
    const over = {
      prepareSend: () => new Promise<PreparedSend>((resolve) => waits.push(resolve)),
      onResolved: vi.fn(),
      onBatchSent: vi.fn(),
      showToast: vi.fn(),
    };
    renderBanner(over);
    const send = button('Send 1 comment');
    fireEvent.click(send);
    expect(send).toBeDisabled();
    expect(endButton()).toBeEnabled();
    fireEvent.click(endButton());
    choose('End without sending');
    expect(endButton()).toBeDisabled();

    // Only the end goes out, and the send it replaced does not free the
    // buttons while that is still on its way.
    await act(async () => waits.forEach((settle) => settle(saved())));
    expect(urls()).toEqual(['/api/review-sessions/rev_1/finish']);
    expect(endButton()).toBeDisabled();
    expect(send).toBeDisabled();

    await act(async () => answerEnd(response()));
    expect(over.onResolved).toHaveBeenCalledTimes(1);
    expect(over.onBatchSent).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("one review's end leaves another's buttons alone", async () => {
    const answers: ((res: Response) => void)[] = [];
    fetchMock.mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
    const waits = new Map<string, (prepared: PreparedSend) => void>();
    const prepareSend = (paths: string[]) =>
      new Promise<PreparedSend>((resolve) => waits.set(paths[0], resolve));
    const sessions = [
      { ...asked, id: 'rev_a', filePaths: ['/tmp/a.md'] },
      { ...asked, id: 'rev_b', filePaths: ['/tmp/b.md'] },
    ];
    renderBanner(
      { sessions, prepareSend, activeFilePath: '/tmp/a.md' },
      { '/tmp/a.md': [], '/tmp/b.md': [] },
    );
    const endA = endButton();
    const endB = openOthers().getByRole('button', { name: /^End review with/ });
    fireEvent.click(endB);
    expect(endA).toBeEnabled();
    fireEvent.click(endA);

    // B is past its save and posting; A still waits for its own.
    await act(async () => waits.get('/tmp/b.md')!(saved()));
    expect(urls()).toEqual(['/api/review-sessions/rev_b/finish']);
    await act(async () => answers[0](response()));
    expect(endB).toBeEnabled();
    expect(endA).toBeDisabled();
  });
});

describe('ReviewBanner: a reviewer reply on a sent thread', () => {
  // c1 was sent in an earlier batch; the reviewer has since replied on it.
  const sentThread: ReviewSession = {
    ...asked,
    filePaths: [A],
    sentCommentIds: ['c1'],
    sentReplyIds: [],
  };

  interface HarnessProps {
    session: ReviewSession;
    standing: Map<string, string[]>;
    ids?: string[];
  }

  function Harness({ session, standing, ids = ['c1'] }: HarnessProps) {
    const { shown, refresh } = useRefreshed([session]);
    return (
      <ReviewBanner
        sessions={shown}
        commentCounts={new Map([[A, 2]])}
        onResolved={() => {}}
        onBatchSent={refresh}
        commentIdsByFile={new Map([[A, ids]])}
        commentStanding={new Map([[A, standing]])}
      />
    );
  }

  const offer = () => screen.queryByRole('button', { name: /^Send \d+ comment/ });
  const sendAndSettle = async (label: string) => {
    fireEvent.click(button(label));
    await waitFor(() => expect(offer()).toBeNull());
  };

  it('is offered once, and stays sent after a refresh', async () => {
    const replied = new Map([['c1', ['r1~a']]]);
    const { rerender } = render(<Harness session={sentThread} standing={replied} />);
    // Before the session reports it: the poll has not come back.
    await sendAndSettle('Send 1 comment');
    expect(bodyOf(0)).toMatchObject({ commentIds: ['c1'], replyIds: ['r1~a'] });

    // The session refresh brings back what the server recorded, also while
    // the agent has not answered yet.
    const refreshed = { ...sentThread, sentReplyIds: ['r1~a'] };
    rerender(<Harness session={refreshed} standing={new Map(replied)} />);
    expect(offer()).toBeNull();
    // And once the agent answers, the thread is no longer a reviewer-last one.
    rerender(<Harness session={refreshed} standing={new Map()} />);
    expect(offer()).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not offer a first send again before the session reports it', async () => {
    const fresh = { ...sentThread, sentCommentIds: [] };
    render(<Harness session={fresh} standing={new Map()} ids={['c1', 'c2']} />);
    await sendAndSettle('Send 2 comments');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // An edited reply keeps its id and changes its key.
  it.each([
    ['a newer reply', 'r2~a'],
    ['an edited reply', 'r1~b'],
  ])('is offered again for %s, and sends only that', async (_what, key) => {
    const sentOnce = { ...sentThread, sentReplyIds: ['r1~a'] };
    const { rerender } = render(
      <Harness session={sentOnce} standing={new Map([['c1', ['r1~a']]])} />,
    );
    expect(offer()).toBeNull();

    rerender(<Harness session={sentOnce} standing={new Map([['c1', [key]]])} />);
    await sendAndSettle('Send 1 comment');
    expect(bodyOf(0)).toMatchObject({ commentIds: ['c1'], replyIds: [key] });

    rerender(
      <Harness
        session={{ ...sentOnce, sentReplyIds: ['r1~a', key] }}
        standing={new Map([['c1', [key]]])}
      />,
    );
    expect(offer()).toBeNull();
  });

  it('is offered again once reworded, and once put back as it was', async () => {
    const as = (text: string) => standingKeys([{ ...comment('c1'), text }], A);
    const { rerender } = render(<Harness session={sentThread} standing={as('Cut this')} />);
    // Sent before a send named the wording: it is taken to be this one.
    expect(offer()).toBeNull();
    const sent = { ...sentThread, sentReplyIds: as('Cut this').get('c1') };
    rerender(<Harness session={sent} standing={as('Cut this')} />);
    expect(offer()).toBeNull();

    rerender(<Harness session={sent} standing={as('Shorten this')} />);
    await sendAndSettle('Send 1 comment');
    const both = [...sent.sentReplyIds!, ...as('Shorten this').get('c1')!];
    rerender(<Harness session={{ ...sent, sentReplyIds: both }} standing={as('Cut this')} />);
    expect(offer()).toHaveTextContent('Send 1 comment');
  });

  it('is offered again when it is put back right after a send', async () => {
    const as = (text: string) => standingKeys([{ ...comment('c1'), text }], A);
    const sent = { ...sentThread, sentReplyIds: as('Cut this').get('c1') };
    const { rerender } = render(<Harness session={sent} standing={as('Shorten this')} />);
    await sendAndSettle('Send 1 comment');
    rerender(<Harness session={sent} standing={as('Cut this')} />);
    expect(offer()).toHaveTextContent('Send 1 comment');
  });

  describe('in two copies of a file, which hold the same ids', () => {
    const as = (file: string, text: string) => standingKeys([{ ...comment('c1'), text }], file);
    const keys = (file: string, text: string) => as(file, text).get('c1')!;
    /** A review of `filePaths` that sent `sent`, with the comment reading so in each open file. */
    const view = (filePaths: string[], sent: string[], texts: Record<string, string>) => {
      const open = Object.entries(texts);
      const session = { ...sentThread, filePaths, sentReplyIds: sent };
      return (
        <ReviewBanner
          sessions={[session]}
          commentCounts={new Map(open.map(([file]) => [file, 1]))}
          onResolved={() => {}}
          commentIdsByFile={new Map(open.map(([file]) => [file, ['c1']]))}
          commentStanding={new Map(open.map(([file, text]) => [file, as(file, text)]))}
        />
      );
    };

    it('is judged as each file has it', () => {
      const both = [...keys(A, 'Cut this'), ...keys(B, 'Shorten this')];
      const texts = { [A]: 'Cut this', [B]: 'Shorten this' };
      const { rerender } = render(view([A, B], both, texts));
      expect(offer()).toBeNull();
      // Reworded in one to what the other says: that one has to go out.
      rerender(view([A, B], both, { ...texts, [A]: 'Shorten this' }));
      expect(offer()).toHaveTextContent('Send 1 comment');
      // Closing the other changes nothing about this one.
      rerender(view([A, B], both, { [A]: 'Cut this' }));
      expect(offer()).toBeNull();
      // A copy added to the review later: none of its comments have gone out.
      rerender(view([A, B], keys(A, 'Cut this'), texts));
      expect(offer()).toHaveTextContent('Send 1 comment');
    });

    it('goes out for the file it changed in, not for the other', async () => {
      const texts = { [A]: 'Shorten this', [B]: 'Keep this' };
      render(view([A, B], [...keys(A, 'Cut this'), ...keys(B, 'Keep this')], texts));
      fireEvent.click(offer()!);
      await waitFor(() => expect(fetchMock).toHaveBeenCalled());
      expect(bodyOf(0).commentIds).toEqual(['c1']);
      expect(bodyOf(0).replyIds).toEqual(keys(A, 'Shorten this'));
    });
  });

  it('is offered again once reopened after an answer, and tells the server so', async () => {
    const answered = { ...comment('c1'), replies: [{ ...replyOf('Done'), agent: true }] };
    const plain = standingKeys([answered], A);
    const again = standingKeys([answered], A, () => againKey('c1', 'r-Done~x'));
    const session = { ...sentThread, sentReplyIds: plain.get('c1') };
    const { rerender } = render(<Harness session={session} standing={plain} />);
    expect(offer()).toBeNull();
    rerender(<Harness session={session} standing={again} />);
    await sendAndSettle('Send 1 comment');
    expect(bodyOf(0).replyIds).toEqual(again.get('c1'));
    expect(offer()).toBeNull();
  });

  it('counts a never-sent comment, and sends its last reply with it', async () => {
    render(
      <Harness
        session={{ ...sentThread, sentCommentIds: [] }}
        standing={new Map([['c1', ['r1~a']]])}
        ids={['c1', 'c2']}
      />,
    );
    await sendAndSettle('Send 2 comments');
    // c2 has no reply, so only c1's reply key goes along.
    expect(bodyOf(0)).toMatchObject({ commentIds: ['c1', 'c2'], replyIds: ['r1~a'] });
  });

  it('treats a session from a server without sentReplyIds as having sent none', () => {
    const legacy: ReviewSession = { ...sentThread };
    delete legacy.sentReplyIds;
    render(<Harness session={legacy} standing={new Map([['c1', ['r1~a']]])} />);
    expect(offer()).toHaveTextContent('Send 1 comment');
  });

  it('is not left over at the end once it went out, reported or not', async () => {
    render(<Harness session={sentThread} standing={new Map([['c1', ['r1~a']]])} />);
    await sendAndSettle('Send 1 comment');
    fireEvent.click(endButton());
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(urls()[1]).toBe('/api/review-sessions/rev_1/finish');
    expect(bodyOf(1)).toEqual({ commentCounts: { [A]: 2 } });
  });

  it('goes out with Send and end when it has not, and leaves out one that has', async () => {
    render(
      <Harness
        session={{ ...sentThread, sentCommentIds: ['c1', 'c2'], sentReplyIds: ['r1~a', 'r2~a'] }}
        standing={
          new Map([
            ['c1', ['r1~a']],
            ['c2', ['r2~b']],
          ])
        }
        ids={['c1', 'c2']}
      />,
    );
    fireEvent.click(endButton());
    fireEvent.click(button('Send and end'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(bodyOf(0)).toMatchObject({ commentIds: ['c2'], replyIds: ['r2~b'] });
    expect(bodyOf(0).prompt).not.toContain('`c1`');
  });
});

describe('ReviewBanner: a critique', () => {
  const deck = (answered: number, total = 3) => new Map([['rev_agent', { total, answered }]]);
  const setup = (over: Partial<BannerProps> = {}) => {
    const go = { onOpenFocus: vi.fn(), onGoToSummary: vi.fn() };
    const view = renderBanner({
      sessions: [agentReview],
      decisionCountsBySession: deck(2),
      ...go,
      ...over,
    });
    return { ...go, ...view };
  };

  it('opens on its cards, and on its summary once it is open or all are answered', () => {
    const { onOpenFocus, onGoToSummary, update } = setup();
    fireEvent.click(button('Open critique from Claude'));
    expect(onOpenFocus).toHaveBeenCalledWith('rev_agent');

    update({ openDeckSessionId: 'rev_agent' });
    expect(primaries()).toEqual(['Go to summary']);
    fireEvent.click(button('Go to summary'));
    expect(onGoToSummary).toHaveBeenCalledWith('rev_agent');

    update({ openDeckSessionId: null, decisionCountsBySession: deck(3) });
    expect(primaries()).toEqual(['Go to summary']);
  });

  it('leaves the one Send to the summary while it shows', () => {
    const { update } = setup({ openDeckSessionId: 'rev_agent', summarySessionId: 'rev_agent' });
    expect(buttons()).toEqual(['End review']);
    expect(outlined(endButton())).toBe(false);
    // Back on a card, or in another review's critique, the row leads there again.
    update({ summarySessionId: null });
    expect(primaries()).toEqual(['Go to summary']);
    update({ summarySessionId: 'rev_other', openDeckSessionId: 'rev_other' });
    expect(primaries()).toEqual(['Open critique']);
  });

  it('ending with decisions answered leads to their summary, or ends without them', async () => {
    const { onGoToSummary } = setup();
    fireEvent.click(endButton());
    const dialog = screen.getByRole('alertdialog', {
      name: 'Send your 2 decisions before ending?',
    });
    expect(dialog).toHaveTextContent('They stay in the file either way.');
    expect([...dialog.querySelectorAll('button')].map((b) => b.textContent)).toEqual([
      'End without sending',
      'Go to summary',
    ]);
    const summary = within(dialog).getByRole('button', { name: 'Go to summary' });
    expect(summary).toHaveFocus();
    fireEvent.click(summary);
    expect(onGoToSummary).toHaveBeenCalledWith('rev_agent');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    fireEvent.click(endButton());
    fireEvent.click(button('End without sending'));
    await waitFor(() => expect(urls()).toEqual(['/api/review-sessions/rev_agent/agent-done']));
  });

  it.each([
    [1, "End without answering Claude's decision?"],
    [3, "End without answering Claude's 3 decisions?"],
  ])('ending with none of %i answered says the agent hears that', (total, name) => {
    setup({ decisionCountsBySession: deck(0, total) });
    fireEvent.click(endButton());
    expect(screen.getByRole('alertdialog', { name })).toHaveTextContent(
      "Claude will be told you didn't answer.",
    );
  });

  describe('beside another review in the header', () => {
    const spent: ReviewSession = {
      ...agentReview,
      id: 'rev_spent',
      agentWaiting: false,
      lastAgentActivityAt: '2026-01-01T00:00:00.000Z',
      lastGiven: { what: 'decisions', count: 6, at: '2026-01-01T00:10:00.000Z' },
      lastDeck: { sentAt: '2026-01-01T00:10:00.000Z', decided: 6, skipped: 2 },
    };

    it('leads with a live one over a review that has already sent its own', () => {
      setup({ sessions: [spent, agentReview] });
      expect(status()).toBe('Your turn. 2 of 3 decisions answered');
      expect(button('Other reviews')).toBeInTheDocument();
    });

    it('closes the Other reviews popover when it is opened from there', () => {
      const { onOpenFocus } = setup({
        sessions: [spent, agentReview],
        // A question waiting on the first review keeps it on the row.
        pendingAskCountsBySession: new Map([['rev_spent', 1]]),
      });
      fireEvent.click(button(/^Other reviews/));
      const popover = screen.getByRole('dialog', { name: 'Other reviews' });
      fireEvent.click(within(popover).getByRole('button', { name: /^Open critique/ }));
      expect(onOpenFocus).toHaveBeenCalledWith('rev_agent');
      expect(screen.queryByRole('dialog', { name: 'Other reviews' })).toBeNull();
    });
  });
});

describe('ReviewBanner: header layout', () => {
  const userSession: ReviewSession = {
    id: 'rev_user',
    filePaths: ['/tmp/user.md'],
    enableResolve: false,
    status: 'open',
    sentCommentIds: [],
    waitingForAgent: false,
    agentWaiting: true,
    origin: 'user',
    createdAt: '2026-01-01T00:00:00.000Z',
  };
  const agentSession: ReviewSession = {
    id: 'rev_agent',
    filePaths: ['/tmp/agent.md'],
    enableResolve: false,
    status: 'open',
    sentCommentIds: [],
    waitingForAgent: false,
    origin: 'agent',
    createdAt: '2026-01-01T00:00:00.000Z',
    lastAgentActivityAt: null,
    author: 'Claude',
  };

  function renderHeaderBanner(overrides: Partial<BannerProps> = {}) {
    const props: BannerProps = {
      sessions: [userSession, agentSession],
      commentCounts: new Map([
        ['/tmp/user.md', 2],
        ['/tmp/agent.md', 0],
      ]),
      onResolved: () => {},
      commentIdsByFile: new Map([
        ['/tmp/user.md', ['u1', 'u2']],
        ['/tmp/agent.md', []],
      ]),
      ...overrides,
    };
    return render(<ReviewBanner {...props} />);
  }

  it('reports the shown review: its files only, needing the reader on their turn', () => {
    const onShownChange = vi.fn();
    const { unmount } = renderHeaderBanner({ onShownChange });
    expect(onShownChange).toHaveBeenLastCalledWith({
      id: userSession.id,
      filePaths: ['/tmp/user.md'],
      needsReader: true,
    });
    unmount();
    expect(onShownChange).toHaveBeenLastCalledWith(null);
  });

  it('reports a working agent review as not needing the reader, and a question as needing them', () => {
    const onShownChange = vi.fn();
    const { rerender } = renderHeaderBanner({ sessions: [agentSession], onShownChange });
    expect(onShownChange).toHaveBeenLastCalledWith({
      id: agentSession.id,
      filePaths: ['/tmp/agent.md'],
      needsReader: false,
    });
    rerender(
      <ReviewBanner
        sessions={[agentSession]}
        commentCounts={new Map([['/tmp/agent.md', 0]])}
        onResolved={() => {}}
        commentIdsByFile={new Map([['/tmp/agent.md', []]])}
        pendingAskCountsBySession={new Map([[agentSession.id, 1]])}
        onShownChange={onShownChange}
      />,
    );
    expect(onShownChange).toHaveBeenLastCalledWith({
      id: agentSession.id,
      filePaths: ['/tmp/agent.md'],
      needsReader: true,
    });
  });

  it("reports a review on the agent's turn as not needing the reader", () => {
    const onShownChange = vi.fn();
    renderHeaderBanner({ sessions: [{ ...userSession, agentWaiting: false }], onShownChange });
    expect(onShownChange).toHaveBeenLastCalledWith({
      id: userSession.id,
      filePaths: ['/tmp/user.md'],
      needsReader: false,
    });
  });

  it('header layout shows one row and a "+1" Other reviews button when two sessions are present', () => {
    renderHeaderBanner();
    const banner = screen.getByTestId('review-banner');
    // The user review is ready to send, so it takes the row.
    expect(banner.textContent).toContain('Your turn. Review user.md');
    expect(banner.textContent).not.toContain("Claude's turn.");
    const others = screen.getByRole('button', { name: 'Other reviews' });
    expect(others.textContent).toBe('+1');
    expect(others.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(others);
    expect(others.getAttribute('aria-expanded')).toBe('true');
    expect(banner.textContent).toContain("Claude's turn. Reviewing agent.md");
  });

  it('shows no Other reviews button for a single session', () => {
    renderHeaderBanner({ sessions: [userSession] });
    expect(screen.queryByRole('button', { name: 'Other reviews' })).toBeNull();
  });

  it('actions inside the popover act on their own session id', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ ok: true }) } as Response);
    const onResolved = vi.fn();
    renderHeaderBanner({ onResolved });
    fireEvent.click(screen.getByRole('button', { name: 'Other reviews' }));
    const popover = screen.getByRole('dialog', { name: 'Other reviews' });
    fireEvent.click(
      Array.from(popover.querySelectorAll('button')).find((b) =>
        /end review/i.test(b.getAttribute('aria-label') ?? b.textContent ?? ''),
      )!,
    );
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/review-sessions/rev_agent/agent-done',
        expect.objectContaining({ method: 'POST' }),
      );
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('row actions render quiet, secondary, primary, with the primary last', () => {
    renderHeaderBanner({
      sessions: [userSession],
      pendingAskCountsBySession: new Map([['rev_user', 1]]),
      onJumpToAsk: () => {},
    });
    const banner = screen.getByTestId('review-banner');
    const labels = Array.from(banner.querySelectorAll('button')).map((b) => b.textContent);
    expect(labels).toEqual(['End review', 'Send 2 comments', 'Go to question']);
    expect(primaries()).toEqual(['Go to question']);
  });

  it('compact: the actions beside the primary live in the "More review actions" menu, and still act on their review', async () => {
    const onJumpToAsk = vi.fn();
    renderHeaderBanner({
      sessions: [userSession],
      compact: true,
      pendingAskCountsBySession: new Map([['rev_user', 1]]),
      onJumpToAsk,
    });
    expect(buttons()).toEqual(['', 'Go to question']);
    fireEvent.click(screen.getByRole('button', { name: 'Go to question' }));
    expect(onJumpToAsk).toHaveBeenCalledWith('rev_user');

    fireEvent.click(screen.getByRole('button', { name: 'More review actions' }));
    const menu = screen.getByRole('menu', { name: 'More review actions' });
    const items = Array.from(menu.querySelectorAll('[role="menuitem"]')).map((b) => b.textContent);
    expect(items).toEqual(['End review', 'Send 2 comments']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Send 2 comments' }));
    await waitFor(() => expect(urls()).toEqual(['/api/review-sessions/rev_user/batch']));
    // Choosing an item closes the menu.
    expect(screen.queryByRole('menu', { name: 'More review actions' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'More review actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /^End review/ }));
    fireEvent.click(screen.getByRole('button', { name: 'End without sending' }));
    await waitFor(() => expect(urls()[1]).toBe('/api/review-sessions/rev_user/finish'));
  });

  it('compact: End review stays out when it is the only action', () => {
    renderHeaderBanner({ sessions: [agentSession], compact: true });
    expect(buttons()).toEqual(['End review']);
  });

  it("a review on the agent's turn does not rank as ready", () => {
    const waiting: ReviewSession = { ...userSession, id: 'rev_waiting', agentWaiting: false };
    const ready: ReviewSession = {
      ...userSession,
      id: 'rev_ready',
      filePaths: ['/tmp/ready.md'],
    };
    renderHeaderBanner({
      sessions: [waiting, ready],
      commentCounts: new Map([
        ['/tmp/user.md', 2],
        ['/tmp/ready.md', 1],
      ]),
      commentIdsByFile: new Map([
        ['/tmp/user.md', ['u1', 'u2']],
        ['/tmp/ready.md', ['r1']],
      ]),
    });
    // The ready review's Send is the one in the row.
    expect(screen.getByRole('button', { name: 'Send 1 comment' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Send 2 comments' })).toBeNull();
  });

  describe('the shown review holds the row', () => {
    const sessionA: ReviewSession = { ...userSession, id: 'rev_a', filePaths: ['/tmp/a.md'] };
    const sessionB: ReviewSession = { ...userSession, id: 'rev_b', filePaths: ['/tmp/b.md'] };
    const agentB: ReviewSession = { ...agentSession, id: 'rev_agent_b' };

    function StableHarness({
      sessions,
      asks,
      compact = false,
    }: {
      sessions: ReviewSession[];
      asks?: Map<string, number>;
      compact?: boolean;
    }) {
      const { shown, refresh } = useRefreshed(sessions);
      return (
        <ReviewBanner
          compact={compact}
          sessions={shown}
          commentCounts={
            new Map([
              ['/tmp/a.md', 2],
              ['/tmp/b.md', 1],
              ['/tmp/agent.md', 0],
            ])
          }
          onResolved={() => {}}
          onBatchSent={refresh}
          commentIdsByFile={
            new Map([
              ['/tmp/a.md', ['a1', 'a2']],
              ['/tmp/b.md', ['b1']],
              ['/tmp/agent.md', []],
            ])
          }
          pendingAskCountsBySession={asks}
        />
      );
    }

    const rowText = () => screen.getByTestId('review-banner').textContent ?? '';

    it("an end's dialog holds the row, and leaves the next review's buttons working", async () => {
      const { rerender } = render(<StableHarness sessions={[sessionA, sessionB]} />);
      fireEvent.pointerEnter(row());
      fireEvent.click(endButton());
      fireEvent.pointerLeave(row());
      // The pointer goes to the dialog, which is not the row.
      fireEvent.pointerEnter(screen.getByRole('alertdialog'));
      rerender(<StableHarness sessions={[sessionA, sessionB]} asks={new Map([['rev_b', 1]])} />);
      expect(rowText()).toContain('a.md');

      fireEvent.click(screen.getByRole('button', { name: 'End without sending' }));
      await waitFor(() => expect(fetchMock).toHaveBeenCalled());
      rerender(<StableHarness sessions={[sessionB]} />);
      expect(rowText()).toContain('b.md');
      expect(row().querySelector('[data-row-actions]')).not.toHaveAttribute('aria-disabled');
      expect(row()).not.toContainElement(screen.queryByRole('alertdialog'));
    });

    it('picks by priority when the row is not held: a send on A hands the row to B', async () => {
      render(<StableHarness sessions={[sessionA, sessionB]} />);
      expect(rowText()).toContain('a.md');
      fireEvent.click(screen.getByRole('button', { name: 'Send 2 comments' }));
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      // A has nothing left to send and B does, and nothing holds the row.
      await waitFor(() => expect(rowText()).toContain('b.md'));
      expect(screen.getByRole('button', { name: 'Send 1 comment' })).toBeTruthy();
    });

    it('a question elsewhere takes the row from a review ready to send when not held', () => {
      const { rerender } = render(<StableHarness sessions={[sessionA, agentB]} />);
      expect(rowText()).toContain('a.md');
      rerender(
        <StableHarness sessions={[sessionA, agentB]} asks={new Map([['rev_agent_b', 1]])} />,
      );
      expect(rowText()).toContain('Claude asked you a question');
    });

    it('holds the shown review while the pointer is over the row, and lets go when it leaves', async () => {
      const { rerender } = render(<StableHarness sessions={[sessionA, sessionB]} />);
      const banner = screen.getByTestId('review-banner');
      fireEvent.pointerEnter(banner);
      fireEvent.click(screen.getByRole('button', { name: 'Send 2 comments' }));
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      await waitFor(() =>
        expect(screen.queryByRole('button', { name: 'Send 2 comments' })).toBeNull(),
      );
      // A's batch is out and B is ready, but A keeps the row under the pointer.
      expect(rowText()).toContain('a.md');
      expect(screen.queryByRole('button', { name: 'Send 1 comment' })).toBeNull();
      rerender(
        <StableHarness
          sessions={[{ ...sessionA, agentWaiting: false, sentCommentIds: ['a1', 'a2'] }, sessionB]}
          asks={new Map([['rev_agent_b', 1]])}
        />,
      );
      expect(rowText()).toContain("The agent's turn.");
      fireEvent.pointerLeave(banner);
      expect(rowText()).toContain('b.md');
      expect(screen.getByRole('button', { name: 'Send 1 comment' })).toBeTruthy();
    });

    it('holds the shown review while one of its sends is in flight, pointer or not', async () => {
      let resolveFetch: (r: Response) => void = () => {};
      fetchMock.mockImplementation(
        () => new Promise<Response>((resolve) => (resolveFetch = resolve)),
      );
      const { rerender } = render(<StableHarness sessions={[sessionA, agentB]} />);
      fireEvent.click(screen.getByRole('button', { name: 'Send 2 comments' }));
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      // A question on B outranks A, but A's send is still out.
      rerender(
        <StableHarness sessions={[sessionA, agentB]} asks={new Map([['rev_agent_b', 1]])} />,
      );
      expect(rowText()).toContain('a.md');
      await act(async () => {
        resolveFetch({ ok: true, json: async () => ({ ok: true }) } as Response);
      });
      await waitFor(() => expect(rowText()).toContain('Claude asked you a question'));
    });

    it("a held review that ends shows the next one's row inert until the pointer leaves", async () => {
      fetchMock.mockResolvedValue({ ok: true, json: async () => ({ ok: true }) } as Response);
      const { rerender } = render(<StableHarness sessions={[sessionA, sessionB]} />);
      const banner = screen.getByTestId('review-banner');
      fireEvent.pointerEnter(banner);
      // A ends and leaves the list.
      rerender(<StableHarness sessions={[sessionB]} />);
      expect(rowText()).toContain('b.md');
      const actions = banner.querySelector('[data-row-actions]') as HTMLElement;
      expect(actions.getAttribute('aria-disabled')).toBe('true');
      expect(actions.className).toMatch(/\bpointer-events-none\b/);
      const end = screen.getByRole('button', { name: /^End review/ });
      expect(end.getAttribute('aria-disabled')).toBe('true');
      // The second click of a double click lands here and does nothing.
      fireEvent.click(end);
      fireEvent.click(screen.getByRole('button', { name: 'Send 1 comment' }));
      await act(async () => {});
      expect(fetchMock).not.toHaveBeenCalled();
      // Still inert after another poll while the pointer stays.
      rerender(<StableHarness sessions={[{ ...sessionB }]} />);
      expect(actions.getAttribute('aria-disabled')).toBe('true');

      fireEvent.pointerLeave(banner);
      const live = banner.querySelector('[data-row-actions]') as HTMLElement;
      expect(live.hasAttribute('aria-disabled')).toBe(false);
      expect(live.className).not.toMatch(/\bpointer-events-none\b/);
      expect(
        screen.getByRole('button', { name: 'Send 1 comment' }).hasAttribute('aria-disabled'),
      ).toBe(false);
      fireEvent.click(screen.getByRole('button', { name: 'Send 1 comment' }));
      await waitFor(() =>
        expect(fetchMock).toHaveBeenCalledWith(
          '/api/review-sessions/rev_b/batch',
          expect.objectContaining({ method: 'POST' }),
        ),
      );
    });

    it('a shown review that ends with no hold leaves the next row live', () => {
      const { rerender } = render(<StableHarness sessions={[sessionA, sessionB]} />);
      rerender(<StableHarness sessions={[sessionB]} />);
      const actions = screen.getByTestId('review-banner').querySelector('[data-row-actions]');
      expect(actions?.hasAttribute('aria-disabled')).toBe(false);
    });

    it('the +N button marks and names other reviews with questions waiting', () => {
      const { rerender } = render(<StableHarness sessions={[sessionA, agentB]} />);
      const plain = screen.getByRole('button', { name: 'Other reviews' });
      expect(plain.querySelector('[data-questions-marker]')).toBeNull();
      // Held under the pointer, A keeps the row while B gets a question.
      fireEvent.pointerEnter(screen.getByTestId('review-banner'));
      rerender(
        <StableHarness sessions={[sessionA, agentB]} asks={new Map([['rev_agent_b', 1]])} />,
      );
      expect(rowText()).toContain('a.md');
      const marked = screen.getByRole('button', { name: 'Other reviews, 1 with questions' });
      const marker = marked.querySelector('[data-questions-marker]') as HTMLElement;
      // Amber, the colour for "waiting on you"; crimson is for actions.
      expect(marker.className).toMatch(/\bbg-warning\b/);
      expect(marker.className).not.toMatch(/\bbg-primary\b/);
      expect(marked.textContent).toBe('+1');
      expect(marked.getAttribute('title')).toBe('1 other review, 1 with questions');
    });

    it('holds the row while the Other reviews popover is open, pointer or not', () => {
      const { rerender } = render(<StableHarness sessions={[sessionA, agentB]} />);
      fireEvent.click(screen.getByRole('button', { name: 'Other reviews' }));
      expect(screen.getByRole('dialog', { name: 'Other reviews' })).toBeTruthy();
      // A question on B outranks A, but the popover is open over A's row.
      rerender(
        <StableHarness sessions={[sessionA, agentB]} asks={new Map([['rev_agent_b', 1]])} />,
      );
      expect(rowText()).toContain('a.md');
      expect(screen.getByRole('dialog', { name: 'Other reviews' })).toBeTruthy();
      // Closed, the row goes to B.
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(screen.queryByRole('dialog', { name: 'Other reviews' })).toBeNull();
      expect(rowText()).toContain('Claude asked you a question');
    });

    it('holds the row while its More review actions menu is open', () => {
      const { rerender } = render(<StableHarness sessions={[sessionA, agentB]} compact />);
      fireEvent.click(screen.getByRole('button', { name: 'More review actions' }));
      expect(screen.getByRole('menu', { name: 'More review actions' })).toBeTruthy();
      rerender(
        <StableHarness
          sessions={[sessionA, agentB]}
          asks={new Map([['rev_agent_b', 1]])}
          compact
        />,
      );
      expect(rowText()).toContain('a.md');
      expect(screen.getByRole('menuitem', { name: /^End review/ })).toBeTruthy();
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(rowText()).toContain('Claude asked you a question');
    });

    it('holds the row while keyboard focus is inside it', () => {
      const { rerender } = render(<StableHarness sessions={[sessionA, agentB]} />);
      const send = screen.getByRole('button', { name: 'Send 2 comments' });
      act(() => send.focus());
      rerender(
        <StableHarness sessions={[sessionA, agentB]} asks={new Map([['rev_agent_b', 1]])} />,
      );
      expect(rowText()).toContain('a.md');
      expect(document.activeElement).toBe(send);
      act(() => send.blur());
      rerender(
        <StableHarness sessions={[sessionA, agentB]} asks={new Map([['rev_agent_b', 1]])} />,
      );
      expect(rowText()).toContain('Claude asked you a question');
    });

    it('does not hold for focus a click left behind, once the pointer is gone', () => {
      const { rerender } = render(<StableHarness sessions={[sessionA, agentB]} />);
      const banner = screen.getByTestId('review-banner');
      const send = screen.getByRole('button', { name: 'Send 2 comments' });
      fireEvent.pointerEnter(banner);
      fireEvent.pointerDown(send);
      act(() => send.focus());
      fireEvent.pointerUp(send);
      fireEvent.pointerLeave(banner);
      rerender(
        <StableHarness sessions={[sessionA, agentB]} asks={new Map([['rev_agent_b', 1]])} />,
      );
      expect(rowText()).toContain('Claude asked you a question');
    });

    it("an inert row leaves the +N button and its popover usable; only the review's own actions are inert", () => {
      const sessionC: ReviewSession = { ...userSession, id: 'rev_c', filePaths: ['/tmp/b.md'] };
      const { rerender } = render(<StableHarness sessions={[sessionA, sessionB, sessionC]} />);
      const banner = screen.getByTestId('review-banner');
      fireEvent.pointerEnter(banner);
      // A ends under the pointer: B takes the row, inert.
      rerender(<StableHarness sessions={[sessionB, sessionC]} />);
      const actions = banner.querySelector('[data-row-actions]') as HTMLElement;
      expect(actions.getAttribute('aria-disabled')).toBe('true');
      const others = screen.getByRole('button', { name: 'Other reviews' });
      expect(actions.contains(others)).toBe(false);
      expect(others.closest('[aria-disabled]')).toBeNull();
      expect(others.closest('.pointer-events-none')).toBeNull();
      fireEvent.click(others);
      const popover = screen.getByRole('dialog', { name: 'Other reviews' });
      // The popover's rows are another review's, live.
      expect(popover.querySelector('[aria-disabled]')).toBeNull();
    });
  });

  it('the Other reviews popover gives up Escape to a dialog opened above it', () => {
    renderHeaderBanner();
    const others = screen.getByRole('button', { name: 'Other reviews' });
    fireEvent.click(others);
    const overlay = document.createElement('div');
    overlay.setAttribute('role', 'dialog');
    document.body.appendChild(overlay);
    try {
      const escape = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      });
      window.dispatchEvent(escape);
      expect(escape.defaultPrevented).toBe(false);
      expect(others.getAttribute('aria-expanded')).toBe('true');
    } finally {
      overlay.remove();
    }
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(others.getAttribute('aria-expanded')).toBe('false');
  });

  it('the Other reviews popover closes when focus moves outside it (a palette opened by keyboard)', () => {
    renderHeaderBanner();
    const others = screen.getByRole('button', { name: 'Other reviews' });
    fireEvent.click(others);
    const input = document.createElement('input');
    document.body.appendChild(input);
    try {
      act(() => input.focus());
      expect(others.getAttribute('aria-expanded')).toBe('false');
    } finally {
      input.remove();
    }
  });
});

describe("the review's files in the row", () => {
  const filesOf: BannerProps['filesOf'] = (s) =>
    s.filePaths.map((path, i) => ({ path, name: path.slice('/tmp/'.length), open: i }));
  const fileButtons = () =>
    [...row().querySelectorAll('[data-row-files] button')].map((b) => b.getAttribute('aria-label'));

  it('lists them in place of their names in words, whoever has the turn', () => {
    const onOpenFile = vi.fn();
    const { update } = renderBanner({ filesOf, onOpenFile, activeFilePath: A });
    expect(status()!.trim()).toBe('Your turn.');
    expect(fileButtons()).toEqual(['spec-a.md, no open comments', 'spec-b.md, 1 open comment']);
    fireEvent.click(button('spec-b.md, 1 open comment'));
    expect(onOpenFile).toHaveBeenCalledWith(B);

    const started = { ...agentReview, filePaths: [A, B], agentPosted: NOTHING_POSTED };
    update({ sessions: [{ ...started, agentWaiting: false }] });
    expect(status()).toBe("Claude's turn. Reviewing");
    expect(fileButtons()).toHaveLength(2);
  });

  it('leaves a single file in words, and the other reviews too', () => {
    renderBanner({
      filesOf,
      onOpenFile: vi.fn(),
      sessions: [
        { ...asked, filePaths: [A] },
        { ...asked, id: 'rev_2' },
      ],
      activeFilePath: A,
    });
    expect(fileButtons()).toEqual([]);
    openOthers();
    const list = screen.getByRole('dialog', { name: 'Other reviews' });
    expect(list.querySelector('[data-row-files]')).toBeNull();
    expect(list.textContent).toContain('Review spec-a.md and 1 more');
  });
});
