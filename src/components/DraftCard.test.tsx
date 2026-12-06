// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { DraftCard } from './DraftCard';
import type { DraftView } from '../hooks/useDraftSession';
import type { StoredDraft } from '../lib/comment-drafts';

afterEach(cleanup);

function draft(over: Partial<StoredDraft> = {}): StoredDraft {
  return {
    id: 'draft:1',
    commentId: 'c-1',
    file: '/a.md',
    author: 'Dennis',
    text: 'The retry limit should be configurable.',
    prefillPristine: false,
    failed: false,
    selection: { text: 'retry limit', contextBefore: '', contextAfter: '', offset: 4 },
    underDiff: false,
    docHash: 'h',
    rev: 1,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

function view(over: Partial<DraftView> = {}, d: Partial<StoredDraft> = {}): DraftView {
  return {
    draft: draft(d),
    stale: null,
    editing: false,
    retargeting: false,
    waitingForSave: false,
    ...over,
  };
}

function renderCard(v: DraftView, maxLength?: number) {
  const handlers = {
    onResume: vi.fn(),
    onPost: vi.fn(),
    onDiscard: vi.fn(),
    onSelectNewText: vi.fn(),
    onCancelRetarget: vi.fn(),
  };
  render(<DraftCard view={v} quote="retry limit" maxLength={maxLength} {...handlers} />);
  return handlers;
}

describe('DraftCard', () => {
  it('shows Draft, the byline and the start of the text', () => {
    const { container } = render(
      <DraftCard
        view={view()}
        quote="retry limit"
        onResume={vi.fn()}
        onPost={vi.fn()}
        onDiscard={vi.fn()}
        onSelectNewText={vi.fn()}
        onCancelRetarget={vi.fn()}
      />,
    );
    expect(screen.getByText('Draft')).toBeTruthy();
    expect(screen.getByText('Dennis')).toBeTruthy();
    const text = screen.getByText('The retry limit should be configurable.');
    expect(text.className).toContain('line-clamp-3');
    expect(container.querySelector('[data-draft-card="draft:1"]')).not.toBeNull();
  });

  it('a margin card on a painted passage leaves the quote out', () => {
    renderCard(view());
    expect(screen.queryByText('retry limit')).toBeNull();
  });

  it('showQuote always quotes the passage, for a list row', () => {
    render(
      <DraftCard
        view={view()}
        quote="retry limit"
        showQuote
        onResume={vi.fn()}
        onPost={vi.fn()}
        onDiscard={vi.fn()}
        onSelectNewText={vi.fn()}
        onCancelRetarget={vi.fn()}
      />,
    );
    const quote = screen.getByText('retry limit');
    expect(quote.className).toContain('line-clamp-1');
  });

  it('has Post and Discard with accessible names that call back with the id', () => {
    const h = renderCard(view());
    fireEvent.click(screen.getByRole('button', { name: 'Post draft' }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard draft' }));
    expect(h.onPost).toHaveBeenCalledWith('draft:1');
    expect(h.onDiscard).toHaveBeenCalledWith('draft:1');
    expect(h.onResume).not.toHaveBeenCalled();
  });

  it('clicking the body resumes', () => {
    const h = renderCard(view());
    fireEvent.click(screen.getByRole('button', { name: 'Resume draft' }));
    expect(h.onResume).toHaveBeenCalledWith('draft:1');
  });

  it('Post is disabled for a stale draft and Select new text shows', () => {
    const h = renderCard(view({ stale: 'changed' }));
    const post = screen.getByRole('button', { name: 'Post draft' }) as HTMLButtonElement;
    expect(post.disabled).toBe(true);
    expect(post.title).toBe('Select new text to post this draft');
    fireEvent.click(screen.getByRole('button', { name: 'Select new text' }));
    expect(h.onSelectNewText).toHaveBeenCalledWith('draft:1');
  });

  it('treats a failed draft like a stale one', () => {
    renderCard(view({}, { failed: true }));
    expect((screen.getByRole('button', { name: 'Post draft' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(screen.getByRole('button', { name: 'Select new text' })).toBeTruthy();
  });

  // A post whose save failed leaves its comment in the tab's unsaved content.
  // The draft is not anchor-failed (#191), and there is nothing to edit or
  // reselect until the save lands, so the card only says it is waiting.
  it('a draft waiting on its save says so, offers no Select new text and does not resume', () => {
    const h = renderCard(view({ waitingForSave: true }));
    const post = screen.getByRole('button', { name: 'Post draft' }) as HTMLButtonElement;
    expect(post.disabled).toBe(true);
    expect(post.title).toBe('Waiting for the file to save');
    expect(screen.queryByRole('button', { name: 'Select new text' })).toBeNull();
    const body = screen.getByRole('button', { name: 'Resume draft' }) as HTMLButtonElement;
    expect(body.disabled).toBe(true);
    expect(body.title).toBe('Waiting for the file to save');
    fireEvent.click(body);
    expect(h.onResume).not.toHaveBeenCalled();
  });

  it('gives a reason for each other blocked Post', () => {
    cleanup();
    renderCard(view({ waitingForSave: true }));
    expect((screen.getByRole('button', { name: 'Post draft' }) as HTMLButtonElement).title).toBe(
      'Waiting for the file to save',
    );
    cleanup();
    renderCard(view({}, { text: '   ' }));
    expect((screen.getByRole('button', { name: 'Post draft' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    cleanup();
    renderCard(view(), 5);
    expect((screen.getByRole('button', { name: 'Post draft' }) as HTMLButtonElement).title).toMatch(
      /Too long/,
    );
  });

  it('a retargeting card asks for text and offers Cancel', () => {
    const h = renderCard(view({ stale: 'changed', retargeting: true }));
    expect(screen.getByText('Select the text this draft is about')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Post draft' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(h.onCancelRetarget).toHaveBeenCalled();
  });
});
