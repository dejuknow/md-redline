// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';

const fetchPreferences = vi.fn();
const savePreferencesToDisk = vi.fn();
vi.mock('../lib/preferences-client', () => ({
  fetchPreferences: (...args: unknown[]) => fetchPreferences(...args),
  savePreferencesToDisk: (...args: unknown[]) => savePreferencesToDisk(...args),
}));

vi.mock('next-themes', () => ({
  useTheme: () => ({ theme: 'system', setTheme: vi.fn() }),
}));

import { SettingsProvider } from '../contexts/SettingsContext';
import { CommentListSurface } from './CommentListSurface';
import type { MdComment } from '../types';
import type { DraftView } from '../hooks/useDraftSession';

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const OPEN_COMMENT: MdComment = {
  id: 'still-open',
  anchor: 'first anchor',
  text: 'This one still needs a decision',
  author: 'Dennis',
  timestamp: '2026-08-07T12:00:00.000Z',
};

const RESOLVED_COMMENT: MdComment = {
  id: 'settled',
  anchor: 'second anchor',
  text: 'This one was already settled',
  author: 'Dennis',
  timestamp: '2026-08-07T12:00:00.000Z',
  status: 'resolved',
};

function renderSurface(props: Partial<React.ComponentProps<typeof CommentListSurface>> = {}) {
  const defaults: React.ComponentProps<typeof CommentListSurface> = {
    comments: [OPEN_COMMENT, RESOLVED_COMMENT],
    activeCommentId: null,
    missingAnchors: new Set<string>(),
    onActivate: vi.fn(),
    onDelete: vi.fn(),
    onEdit: vi.fn(),
    onReply: vi.fn(),
    onEditReply: vi.fn(),
    onDeleteReply: vi.fn(),
    onBulkDelete: vi.fn(),
  };
  return render(
    <SettingsProvider>
      <CommentListSurface {...defaults} {...props} />
    </SettingsProvider>,
  );
}

/** Put the list on the Resolved filter, which hides the open comment. */
async function selectResolvedFilter() {
  const tab = await screen.findByRole('button', { name: /^Resolved/ });
  fireEvent.click(tab);
  await waitFor(() => expect(screen.queryByText(OPEN_COMMENT.text)).toBeNull());
}

beforeEach(() => {
  fetchPreferences.mockReset();
  fetchPreferences.mockResolvedValue({ settings: { enableResolve: true } });
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('CommentListSurface active card', () => {
  // Gliding, it could be removed on the way, which WebKit never gets over (#432).
  it('is brought into the list at once', async () => {
    const scrollTo = vi.fn();
    const rect = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        const list = this.hasAttribute('data-comment-list-scroll');
        return new DOMRect(0, list ? 0 : 500, 300, 200);
      });
    HTMLElement.prototype.scrollTo = scrollTo;
    try {
      renderSurface({ activeCommentId: OPEN_COMMENT.id });
      await waitFor(() => expect(scrollTo).toHaveBeenCalled());
      expect(scrollTo).toHaveBeenCalledWith({ top: 508 });
    } finally {
      rect.mockRestore();
      delete (HTMLElement.prototype as { scrollTo?: unknown }).scrollTo;
    }
  });
});

describe('focus request for a comment that no longer exists', () => {
  // A file-watcher reload or an agent rewrite can delete the requested
  // comment between the request and this effect (`comments` is a dep, so the
  // effect re-runs on the new list). Defaulting the missing comment's status
  // to 'open' widened the filter for a card that was never going to appear,
  // pulling the reviewer off Resolved and then stranding the request: the
  // re-run finds no node and returns without calling onFocusHandled.
  it('leaves the filter alone instead of widening toward a guess', async () => {
    const onFocusHandled = vi.fn();
    const { rerender } = renderSurface({ onFocusHandled });
    await selectResolvedFilter();

    rerender(
      <SettingsProvider>
        <CommentListSurface
          comments={[RESOLVED_COMMENT]}
          activeCommentId={null}
          missingAnchors={new Set<string>()}
          onActivate={vi.fn()}
          onDelete={vi.fn()}
          onEdit={vi.fn()}
          onReply={vi.fn()}
          onEditReply={vi.fn()}
          onDeleteReply={vi.fn()}
          onBulkDelete={vi.fn()}
          onFocusHandled={onFocusHandled}
          requestedFocus={{ commentId: 'deleted-out-from-under-us', token: 1 }}
        />
      </SettingsProvider>,
    );

    // Still on Resolved: the settled card shows, and nothing widened.
    await waitFor(() => expect(screen.getByText(RESOLVED_COMMENT.text)).toBeTruthy());
    expect(screen.queryByText(OPEN_COMMENT.text)).toBeNull();
  });

  // The guard above must not cost the real case its widen.
  it('still widens toward a comment that does exist', async () => {
    const { rerender } = renderSurface();
    await selectResolvedFilter();

    rerender(
      <SettingsProvider>
        <CommentListSurface
          comments={[OPEN_COMMENT, RESOLVED_COMMENT]}
          activeCommentId={null}
          missingAnchors={new Set<string>()}
          onActivate={vi.fn()}
          onDelete={vi.fn()}
          onEdit={vi.fn()}
          onReply={vi.fn()}
          onEditReply={vi.fn()}
          onDeleteReply={vi.fn()}
          onBulkDelete={vi.fn()}
          requestedFocus={{ commentId: OPEN_COMMENT.id, token: 1 }}
        />
      </SettingsProvider>,
    );

    await waitFor(() => expect(screen.getByText(OPEN_COMMENT.text)).toBeTruthy());
  });
});

describe('focus request against an active search', () => {
  // Every highlight click and density tick routes a focus request through
  // this effect now, so an unconditional setSearch('') threw away a
  // reviewer's search on a click that was already showing them the card.
  it('keeps a search that is not hiding the requested card', async () => {
    const { rerender } = renderSurface();
    const box = await screen.findByPlaceholderText('Search');
    fireEvent.change(box, { target: { value: 'still needs' } });
    await waitFor(() => expect(screen.queryByText(RESOLVED_COMMENT.text)).toBeNull());

    rerender(
      <SettingsProvider>
        <CommentListSurface
          comments={[OPEN_COMMENT, RESOLVED_COMMENT]}
          activeCommentId={null}
          missingAnchors={new Set<string>()}
          onActivate={vi.fn()}
          onDelete={vi.fn()}
          onEdit={vi.fn()}
          onReply={vi.fn()}
          onEditReply={vi.fn()}
          onDeleteReply={vi.fn()}
          onBulkDelete={vi.fn()}
          requestedFocus={{ commentId: OPEN_COMMENT.id, token: 1 }}
        />
      </SettingsProvider>,
    );

    await waitFor(() =>
      expect((screen.getByPlaceholderText('Search') as HTMLInputElement).value).toBe('still needs'),
    );
  });

  it('clears a search that is hiding the requested card', async () => {
    const { rerender } = renderSurface();
    const box = await screen.findByPlaceholderText('Search');
    fireEvent.change(box, { target: { value: 'still needs' } });
    await waitFor(() => expect(screen.queryByText(RESOLVED_COMMENT.text)).toBeNull());

    rerender(
      <SettingsProvider>
        <CommentListSurface
          comments={[OPEN_COMMENT, RESOLVED_COMMENT]}
          activeCommentId={null}
          missingAnchors={new Set<string>()}
          onActivate={vi.fn()}
          onDelete={vi.fn()}
          onEdit={vi.fn()}
          onReply={vi.fn()}
          onEditReply={vi.fn()}
          onDeleteReply={vi.fn()}
          onBulkDelete={vi.fn()}
          requestedFocus={{ commentId: RESOLVED_COMMENT.id, token: 1 }}
        />
      </SettingsProvider>,
    );

    await waitFor(() =>
      expect((screen.getByPlaceholderText('Search') as HTMLInputElement).value).toBe(''),
    );
  });
});

describe('CommentListSurface - answered count', () => {
  // This file's beforeEach turns resolve mode ON for every test, so a
  // remove-mode case has to say so before rendering or it silently measures
  // the wrong mode.
  function renderRemoveMode(props: Parameters<typeof renderSurface>[0]) {
    fetchPreferences.mockResolvedValue({ settings: { enableResolve: false } });
    return renderSurface(props);
  }

  // Two open comments: remove mode has no resolved state of its own, so a
  // file without a resolved marker keeps the flat footer.
  const SECOND_OPEN: MdComment = {
    ...OPEN_COMMENT,
    id: 'also-open',
    anchor: 'third anchor',
    text: 'This one is open too',
  };

  it('reports how many comments an agent has answered, in remove mode', async () => {
    // Remove mode's footer is otherwise a flat total, so a review with
    // surviving question markers gives the reader no sense of progress.
    renderRemoveMode({
      comments: [OPEN_COMMENT, SECOND_OPEN],
      answeredCommentIds: new Set(['still-open']),
    });
    const footer = await screen.findByText(/2 comments/);
    expect(footer.textContent).toMatch(/1 answered/);
  });

  it('drops an open delete-all dialog when the list now shows another file', async () => {
    const onBulkDelete = vi.fn();
    const { rerender } = renderRemoveMode({ comments: [OPEN_COMMENT, SECOND_OPEN], onBulkDelete });
    fireEvent.click(await screen.findByRole('button', { name: 'Delete All' }));
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    const otherFile: MdComment[] = [
      { ...OPEN_COMMENT, id: 'b-1' },
      { ...SECOND_OPEN, id: 'b-2' },
    ];
    rerender(
      <SettingsProvider>
        <CommentListSurface
          comments={otherFile}
          activeCommentId={null}
          missingAnchors={new Set<string>()}
          onActivate={vi.fn()}
          onDelete={vi.fn()}
          onEdit={vi.fn()}
          onReply={vi.fn()}
          onEditReply={vi.fn()}
          onDeleteReply={vi.fn()}
          onBulkDelete={onBulkDelete}
        />
      </SettingsProvider>,
    );
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(onBulkDelete).not.toHaveBeenCalled();
  });

  it('says nothing when none are answered', async () => {
    renderRemoveMode({
      comments: [OPEN_COMMENT, SECOND_OPEN],
      answeredCommentIds: new Set<string>(),
    });
    const footer = await screen.findByText(/2 comments/);
    expect(footer.textContent).not.toMatch(/answered/);
  });

  it('offers no Open/Resolved split in remove mode when nothing is resolved', async () => {
    renderRemoveMode({ comments: [OPEN_COMMENT, SECOND_OPEN], onBulkDeleteResolved: vi.fn() });
    await screen.findByText(/2 comments/);
    expect(screen.queryByRole('button', { name: /^Resolved/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Clear Resolved' })).toBeNull();
  });

  it('splits a resolved marker out in remove mode, as resolve mode does (#159)', async () => {
    // RESOLVED_COMMENT carries status:'resolved'. That is finished in either
    // mode, so remove mode shows the same split, leaves it out of the answered
    // count like the card does, and keeps it under its own divider.
    renderRemoveMode({
      answeredCommentIds: new Set(['settled']),
      onBulkResolve: vi.fn(),
      onBulkDeleteResolved: vi.fn(),
    });
    const footer = await screen.findByText(/1 open/);
    expect(footer.textContent).toMatch(/1 resolved/);
    expect(footer.textContent).not.toMatch(/answered/);
    expect(screen.getByRole('button', { name: /^Resolved/ })).toBeTruthy();
    expect(screen.getByText('Resolved (1)')).toBeTruthy();
    // Remove mode keeps Delete All and gains Clear Resolved, but not Resolve All.
    expect(screen.getByRole('button', { name: 'Delete All' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Clear Resolved' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Resolve All' })).toBeNull();
  });

  it('counts answered questions in resolve mode too', async () => {
    // Resolve mode buckets an answered-but-open question under "open", so the
    // count is the only thing separating it from one nobody has addressed.
    renderSurface({ answeredCommentIds: new Set(['still-open']) });
    const footer = await screen.findByText(/1 open/);
    expect(footer.textContent).toMatch(/1 answered/);
  });

  it('does not count a resolved comment as answered', async () => {
    // Already finished; the extra number would only add noise.
    renderSurface({ answeredCommentIds: new Set(['settled']) });
    const footer = await screen.findByText(/1 open/);
    expect(footer.textContent).not.toMatch(/answered/);
  });
});

describe('CommentListSurface - unpainted anchors get their own quiet badge, not Needs re-anchoring (#99 follow-up)', () => {
  // Unpainted means "the file has this text, the render just does not show
  // it": nothing is broken, so it must not steer the reader toward
  // "Needs re-anchoring", which promises the opposite: an anchor that is
  // actually gone and needs a human to fix it.
  it('does not bucket an unpainted-only comment under Needs re-anchoring', async () => {
    renderSurface({ unpaintedAnchors: new Set([OPEN_COMMENT.id]) });
    await screen.findByText(OPEN_COMMENT.text);
    expect(screen.queryByText(/Needs re-anchoring/)).toBeNull();
  });

  it('shows the quiet "Not shown" badge on that comment instead', async () => {
    renderSurface({ unpaintedAnchors: new Set([OPEN_COMMENT.id]) });
    await screen.findByText(OPEN_COMMENT.text);
    expect(screen.getByText('Not shown')).toBeTruthy();
  });

  it('shows neither badge when unpaintedAnchors has nothing to report', async () => {
    renderSurface({ unpaintedAnchors: new Set<string>() });
    await screen.findByText(OPEN_COMMENT.text);
    expect(screen.queryByText('Not shown')).toBeNull();
    expect(screen.queryByText(/Needs re-anchoring/)).toBeNull();
  });
});

describe('drafts in the list', () => {
  function dView(id: string, over: Partial<DraftView> = {}): DraftView {
    return {
      draft: {
        id,
        commentId: `c-${id}`,
        file: '/a.md',
        author: 'Dennis',
        text: `text of ${id}`,
        prefillPristine: false,
        failed: false,
        selection: { text: 'first anchor', contextBefore: '', contextAfter: '', offset: 0 },
        underDiff: false,
        docHash: 'h',
        rev: 1,
        createdAt: 1,
        updatedAt: 1,
      },
      stale: null,
      editing: false,
      retargeting: false,
      waitingForSave: false,
      ...over,
    };
  }
  const handlers = () => ({
    onDraftResume: vi.fn(),
    onDraftPost: vi.fn(),
    onDraftDiscard: vi.fn(),
    onDraftSelectNewText: vi.fn(),
    onDraftCancelRetarget: vi.fn(),
  });

  it('lists drafts in their own section above comments', async () => {
    const { container } = renderSurface({
      draftViews: [dView('draft:1'), dView('draft:2')],
      ...handlers(),
    });
    const heading = await screen.findByText('Drafts (2)');
    const comment = screen.getByText(OPEN_COMMENT.text);
    expect(
      heading.compareDocumentPosition(comment) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(container.querySelectorAll('[data-draft-card]')).toHaveLength(2);
  });

  it('the Drafts section ignores the status filter and the search', async () => {
    renderSurface({ draftViews: [dView('draft:1')], ...handlers() });
    await selectResolvedFilter();
    expect(screen.getByText('Drafts (1)')).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText('Search'), { target: { value: 'zzz-no-match' } });
    expect(screen.getByText('Drafts (1)')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Post draft' })).toBeTruthy();
  });

  it('hides a draft waiting on its save, and the heading counts the rows shown', () => {
    // Its comment is already listed among the comments.
    const { container } = renderSurface({
      draftViews: [dView('draft:1'), dView('draft:2', { waitingForSave: true })],
      ...handlers(),
    });
    expect(screen.getByText('Drafts (1)')).toBeTruthy();
    const rows = container.querySelectorAll('[data-draft-card]');
    expect([...rows].map((r) => r.getAttribute('data-draft-card'))).toEqual(['draft:1']);
  });

  it('shows no Drafts section when every draft is waiting on its save', () => {
    const { container } = renderSurface({
      draftViews: [dView('draft:1', { waitingForSave: true })],
      ...handlers(),
    });
    expect(screen.queryByText(/^Drafts/)).toBeNull();
    expect(container.querySelector('[data-draft-card]')).toBeNull();
    expect(screen.getByText(OPEN_COMMENT.text)).toBeTruthy();
  });

  it('quotes the passage on every row, a postable one included', () => {
    renderSurface({ draftViews: [dView('draft:1')], ...handlers() });
    const quote = screen.getByText('first anchor');
    expect(quote.className).toContain('line-clamp-1');
  });

  it('shows drafts in a file with no comments', () => {
    renderSurface({ comments: [], draftViews: [dView('draft:1')], ...handlers() });
    expect(screen.getByText('Drafts (1)')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Resume draft' })).toBeTruthy();
  });

  it('keeps the no comments message when there are no drafts either', () => {
    renderSurface({ comments: [], draftViews: [] });
    expect(screen.getByText('No comments yet')).toBeTruthy();
    expect(screen.queryByText(/^Drafts/)).toBeNull();
  });

  it('wires the card actions to the handlers', () => {
    const h = handlers();
    renderSurface({ draftViews: [dView('draft:1')], ...h });
    fireEvent.click(screen.getByRole('button', { name: 'Post draft' }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard draft' }));
    fireEvent.click(screen.getByRole('button', { name: 'Resume draft' }));
    expect(h.onDraftPost).toHaveBeenCalledWith('draft:1');
    expect(h.onDraftDiscard).toHaveBeenCalledWith('draft:1');
    expect(h.onDraftResume).toHaveBeenCalledWith('draft:1');
  });

  it('labels the resume action when it has to leave the raw view or the diff', () => {
    const h = handlers();
    renderSurface({ draftViews: [dView('draft:1')], draftResumeInRendered: true, ...h });
    fireEvent.click(screen.getByRole('button', { name: 'Resume in rendered view' }));
    expect(h.onDraftResume).toHaveBeenCalledWith('draft:1');
    expect(screen.queryByRole('button', { name: 'Resume draft' })).toBeNull();
  });
});

describe('focus after a card post', () => {
  async function focusAfter(origin: 'card-post' | 'creation') {
    const composer = document.createElement('textarea');
    document.body.appendChild(composer);
    composer.focus();
    const onFocusHandled = vi.fn();
    renderSurface({
      onFocusHandled,
      requestedFocus: { commentId: OPEN_COMMENT.id, token: 1, origin },
    });
    await waitFor(() => expect(onFocusHandled).toHaveBeenCalled());
    const kept = document.activeElement === composer;
    composer.remove();
    return kept;
  }

  it('an open composer keeps focus after a card post', async () => {
    expect(await focusAfter('card-post')).toBe(true);
  });

  it('a creation still takes focus (the contrast)', async () => {
    expect(await focusAfter('creation')).toBe(false);
  });
});
