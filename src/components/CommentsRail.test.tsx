// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import type { RefObject } from 'react';

const fetchPreferences = vi.fn();
const savePreferencesToDisk = vi.fn();
vi.mock('../lib/preferences-client', () => ({
  fetchPreferences: (...args: unknown[]) => fetchPreferences(...args),
  savePreferencesToDisk: (...args: unknown[]) => savePreferencesToDisk(...args),
}));

import { SettingsProvider } from '../contexts/SettingsContext';
import { CommentsRail } from './CommentsRail';
import type { MarginLayout } from '../hooks/useMarginLayout';
import type { MdComment } from '../types';
import type { DraftView } from '../hooks/useDraftSession';

const comments: MdComment[] = [
  {
    id: 'c1',
    anchor: 'first anchor',
    text: 'First comment',
    author: 'Dennis',
    timestamp: new Date().toISOString(),
  },
  {
    id: 'c2',
    anchor: 'gone anchor',
    text: 'Orphaned comment',
    author: 'Dennis',
    timestamp: new Date().toISOString(),
    replies: [{ id: 'r1', text: 'A reply', author: 'Dennis', timestamp: new Date().toISOString() }],
  },
];

function layout(overrides: Partial<MarginLayout> = {}): MarginLayout {
  return {
    active: true,
    tops: new Map([
      ['c1', 100],
      ['c2', 0],
    ]),
    anchorTops: new Map([['c1', 100]]),
    // Both measured by default: the hidden-until-placed path is exercised by
    // its own cases rather than silently applying to every other test here.
    measuredIds: new Set(['c1', 'c2']),
    orphanIds: ['c2'],
    registerCardRef: vi.fn(),
    layerHeight: 400,
    composerTop: null,
    composerAnchorMeasured: false,
    composerAnchorTop: null,
    ...overrides,
  };
}

// No real DOM element behind the ref: the List-density viewport-measuring
// effect no-ops when scrollRef.current is null. CommentCard itself still
// observes its text node for clamp re-checks, so a ResizeObserver stub is
// installed below (jsdom doesn't implement one).
const nullScrollRef = { current: null } as RefObject<HTMLElement | null>;

// jsdom has no ResizeObserver; CommentCard (rendered by CommentsRail's cards)
// observes its text node to re-check clamping on resize.
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

function renderRailDefaults(props: Partial<React.ComponentProps<typeof CommentsRail>> = {}) {
  const defaults: React.ComponentProps<typeof CommentsRail> = {
    density: 'anchored',
    scrollRef: nullScrollRef,
    layout: layout(),
    anchoredComments: comments,
    allComments: comments,
    activeCommentId: null,
    missingAnchors: new Set(['c2']),
    unpaintedAnchors: new Set<string>(),
    givenMarks: new Map(),
    onActivate: vi.fn(),
    onReply: vi.fn(),
    onDelete: vi.fn(),
    onEdit: vi.fn(),
    onEditReply: vi.fn(),
    onDeleteReply: vi.fn(),
    onBulkDelete: vi.fn(),
  };
  return { ...defaults, ...props };
}

function renderRail(props: Partial<React.ComponentProps<typeof CommentsRail>> = {}) {
  const defaults = renderRailDefaults();
  return {
    props: { ...defaults, ...props },
    ...render(
      <SettingsProvider>
        <CommentsRail {...defaults} {...props} />
      </SettingsProvider>,
    ),
  };
}

beforeEach(() => {
  fetchPreferences.mockReset();
  fetchPreferences.mockResolvedValue({ settings: {} });
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('CommentsRail - card motion while the comment box is in the margin', () => {
  const layer = (container: HTMLElement) =>
    container.querySelector<HTMLElement>('[data-margin-notes]')!;

  it('holds card positions still (no top transition) while the box is open', () => {
    const { container } = renderRail({ holdCardPositions: true });
    expect(layer(container).className).toContain('margin-notes-still');
  });

  it('lets cards slide again once it closes', () => {
    const { container } = renderRail({ holdCardPositions: false });
    expect(layer(container).className).not.toContain('margin-notes-still');
  });
});

describe('CommentsRail - comment ids', () => {
  it('a comment whose id is "composer" gets its card like any other', () => {
    const named: MdComment[] = [{ ...comments[0], id: 'composer' }];
    const { container } = renderRail({
      anchoredComments: named,
      allComments: named,
      missingAnchors: new Set(),
      layout: layout({
        tops: new Map([['composer', 100]]),
        anchorTops: new Map([['composer', 100]]),
        measuredIds: new Set(['composer']),
        orphanIds: [],
        composerTop: 400,
        composerAnchorTop: 400,
        composerAnchorMeasured: true,
      }),
      composerSlotTop: 400,
    });
    const card = container.querySelector<HTMLElement>('[data-margin-card-id="composer"]');
    expect(card).not.toBeNull();
    expect(card!.style.visibility).toBe('');
    expect(card!.style.top).toBe('100px');
  });
});

describe('CommentsRail - a card is hidden until its height is measured', () => {
  // An unmeasured card is positioned against useMarginLayout's 120px estimate,
  // which is shorter than a real card, so it lands on top of its neighbour and
  // then slides clear once the ResizeObserver fires. Showing it during that
  // pass is what made a second agent comment appear to shove the first one.
  function cardEl(container: HTMLElement, id: string) {
    return container.querySelector<HTMLElement>(`[data-margin-card-id="${id}"]`);
  }

  it('hides a card that has no measured height yet', () => {
    const { container } = renderRail({
      layout: layout({ measuredIds: new Set(['c2']) }),
    });
    expect(cardEl(container, 'c1')?.style.visibility).toBe('hidden');
  });

  it('hides a measured card whose anchor has not painted yet', () => {
    // The case that shipped three broken fixes: height arrives from the
    // ResizeObserver before the highlight mark paints, so the card is measured
    // but unanchored, and resolveCollisions has stacked it from 0.
    const { container } = renderRail({
      layout: layout({
        measuredIds: new Set(['c1', 'c2']),
        anchorTops: new Map(),
      }),
      missingAnchors: new Set<string>(),
    });
    expect(cardEl(container, 'c1')?.style.visibility).toBe('hidden');
  });

  it('shows a genuine orphan straight away, without waiting on paint', () => {
    // detectMissingAnchors reads the document text, so a comment whose anchor
    // is really gone is known immediately and must not be held back.
    const { container } = renderRail({
      layout: layout({ measuredIds: new Set(['c1', 'c2']), anchorTops: new Map() }),
      missingAnchors: new Set(['c1']),
    });
    expect(cardEl(container, 'c1')?.style.visibility).toBe('');
  });

  it('shows a card whose anchor is in the file but the render never painted it (#99)', () => {
    // Neither anchorTops (nothing painted) nor missingAnchors (the file really
    // has the text, and detectMissingAnchors reads cleanMarkdown, not the DOM)
    // covers this case. unpaintedAnchors comes from the paint pass itself, so
    // it is the only signal that settles it instead of waiting forever.
    const { container } = renderRail({
      layout: layout({ measuredIds: new Set(['c1', 'c2']), anchorTops: new Map() }),
      missingAnchors: new Set<string>(),
      unpaintedAnchors: new Set(['c1']),
    });
    expect(cardEl(container, 'c1')?.style.visibility).toBe('');
  });

  it('gives an unpainted card its own quiet "Not shown" treatment, not the red anchorMissing badge', () => {
    // Nothing is wrong with this anchor: it is intact in the file, the render
    // just does not show it. "Changed" ("Anchor text was modified or
    // removed") would be a false claim, so unpaintedAnchors must not feed
    // anchorMissing.
    const { container } = renderRail({
      layout: layout({ measuredIds: new Set(['c1', 'c2']), anchorTops: new Map() }),
      missingAnchors: new Set<string>(),
      unpaintedAnchors: new Set(['c1']),
    });
    const text = cardEl(container, 'c1')?.textContent;
    expect(text).toContain('Not shown');
    expect(text).not.toContain('Changed');
  });

  it('gives a genuinely missing card the red anchorMissing treatment, not "Not shown"', () => {
    // missingAnchors always wins: it is the more actionable, more severe
    // signal, and unpaintedAnchors and missingAnchors are mutually exclusive
    // at the call site so the two badges never collide.
    const { container } = renderRail({
      layout: layout({ measuredIds: new Set(['c1', 'c2']), anchorTops: new Map() }),
      missingAnchors: new Set(['c1']),
      unpaintedAnchors: new Set<string>(),
    });
    const text = cardEl(container, 'c1')?.textContent;
    expect(text).toContain('Changed');
    expect(text).not.toContain('Not shown');
  });

  it('shows it once measured', () => {
    const { container } = renderRail({
      layout: layout({ measuredIds: new Set(['c1', 'c2']) }),
    });
    expect(cardEl(container, 'c1')?.style.visibility).toBe('');
  });

  it('withholds the position transition while unmeasured, so the correction does not animate', () => {
    // margin-note-pos carries `transition: top 150ms`. Applied before the
    // corrected top arrives, it turns a silent reposition into a visible slide.
    const { container } = renderRail({
      layout: layout({ measuredIds: new Set(['c2']) }),
    });
    expect(cardEl(container, 'c1')?.className).not.toContain('margin-note-pos');
    expect(cardEl(container, 'c1')?.className).not.toContain('margin-note-enter');
  });

  it('applies both once placed, so the fade plays where the card lands', () => {
    const { container } = renderRail({
      layout: layout({ measuredIds: new Set(['c1', 'c2']) }),
    });
    expect(cardEl(container, 'c1')?.className).toContain('margin-note-pos');
    expect(cardEl(container, 'c1')?.className).toContain('margin-note-enter');
  });
});

describe('CommentsRail', () => {
  describe('Anchored density', () => {
    it('renders a positioned card per anchoredComments entry', async () => {
      renderRail();
      expect(await screen.findByText('First comment')).toBeTruthy();
      expect(screen.getByText('Orphaned comment')).toBeTruthy();
      const card = document.querySelector('[data-margin-card-id="c1"]') as HTMLElement;
      expect(card.style.top).toBe('100px');
      // The orphan renders at its stacked block position (badge rendering is
      // ThreadCard's existing anchorMissing behavior, covered visually).
      const orphan = document.querySelector('[data-margin-card-id="c2"]') as HTMLElement;
      expect(orphan.style.top).toBe('0px');
    });

    it('inactive cards are compact: replies collapse to a summary line', async () => {
      renderRail();
      expect(await screen.findByText('1 reply from Dennis')).toBeTruthy();
      expect(screen.queryByText('A reply')).toBeNull();
    });

    it('the active card is not compact: replies render fully', async () => {
      renderRail({ activeCommentId: 'c2' });
      expect(await screen.findByText('A reply')).toBeTruthy();
      expect(screen.queryByTestId('reply-summary')).toBeNull();
    });

    it('clicking the collapsed summary activates the card that owns it', async () => {
      const onActivate = vi.fn();
      renderRail({ onActivate });
      fireEvent.click(await screen.findByTestId('reply-summary'));
      expect(onActivate).toHaveBeenCalledWith('c2');
    });

    it('forwards unread reply IDs so the summary marks them new', async () => {
      renderRail({ unreadReplyIds: new Set(['r1']) });
      const summary = await screen.findByTestId('reply-summary');
      expect(summary.textContent).toContain('1 new reply from Dennis');
      expect(summary.getAttribute('data-unread')).toBe('true');
    });

    it('clicking a card activates the comment', async () => {
      const onActivate = vi.fn();
      renderRail({ onActivate });
      fireEvent.click(await screen.findByText('First comment'));
      expect(onActivate).toHaveBeenCalledWith('c1');
    });

    it('renders no cards when layout is inactive', () => {
      renderRail({ layout: layout({ active: false }) });
      expect(document.querySelector('[data-margin-notes]')).toBeNull();
      expect(document.querySelector('[data-margin-card-id]')).toBeNull();
    });
  });

  describe('List density', () => {
    it('renders CommentListSurface content and no anchored cards', () => {
      renderRail({ density: 'list' });
      expect(screen.getByPlaceholderText('Search')).toBeTruthy();
      expect(document.querySelector('[data-margin-card-id]')).toBeNull();
      expect(document.querySelector('[data-margin-notes]')).toBeNull();
    });

    it('takes the new scroll height inside the resize callback, before React renders again', () => {
      // A browser runs ResizeObserver callbacks after layout and before paint.
      // A height that only lands on a later render is painted stale for a
      // frame, so the panel has to change inside the callback itself.
      const callbacks: ResizeObserverCallback[] = [];
      vi.stubGlobal(
        'ResizeObserver',
        class {
          constructor(cb: ResizeObserverCallback) {
            callbacks.push(cb);
          }
          observe() {}
          unobserve() {}
          disconnect() {}
        },
      );
      const scroller = document.createElement('div');
      let height = 900;
      Object.defineProperty(scroller, 'clientHeight', { get: () => height });
      renderRail({ density: 'list', scrollRef: { current: scroller } });
      const panel = document.querySelector('[data-comments-rail]')!
        .firstElementChild as HTMLElement;
      expect(panel.style.height).toBe('900px');

      height = 847;
      // Outside act(): nothing flushes a pending render before the assertion.
      for (const cb of callbacks) cb([], {} as ResizeObserver);
      expect(panel.style.height).toBe('847px');
    });
  });
});

describe('CommentsRail - draft cards', () => {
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
  const cardEl = (container: HTMLElement, id: string) =>
    [...container.querySelectorAll<HTMLElement>('[data-margin-card-id]')].find(
      (el) => el.dataset.marginCardId === id,
    ) ?? null;

  it('places a draft card beside its mark', () => {
    const { container } = renderRail({
      draftViews: [dView('draft:1')],
      layout: layout({
        tops: new Map([
          ['c1', 100],
          ['c2', 0],
          ['draft:1', 260],
        ]),
        anchorTops: new Map([
          ['c1', 100],
          ['draft:1', 260],
        ]),
        measuredIds: new Set(['c1', 'c2', 'draft:1']),
      }),
      ...handlers(),
    });
    const el = cardEl(container, 'draft:1')!;
    expect(el.style.top).toBe('260px');
    expect(el.style.visibility).toBe('');
    expect(el.querySelector('[data-draft-card="draft:1"]')).not.toBeNull();
  });

  it('holds a draft card until its anchor settles', () => {
    const base = {
      tops: new Map([['draft:1', 0]]),
      measuredIds: new Set(['draft:1']),
      anchorTops: new Map<string, number>(),
    };
    const { container, rerender } = renderRail({
      draftViews: [dView('draft:1')],
      layout: layout(base),
      ...handlers(),
    });
    expect(cardEl(container, 'draft:1')!.style.visibility).toBe('hidden');
    rerender(
      <SettingsProvider>
        <CommentsRail
          {...(renderRailDefaults({
            draftViews: [dView('draft:1')],
            unpaintedDraftIds: new Set(['draft:1']),
            layout: layout(base),
            ...handlers(),
          }) as React.ComponentProps<typeof CommentsRail>)}
        />
      </SettingsProvider>,
    );
    expect(cardEl(container, 'draft:1')!.style.visibility).toBe('');
  });

  it('a stale draft card sits in the orphan stack', () => {
    const { container } = renderRail({
      draftViews: [dView('draft:1', { stale: 'changed' })],
      layout: layout({
        tops: new Map([
          ['draft:1', 0],
          ['c1', 160],
        ]),
        measuredIds: new Set(['c1', 'draft:1']),
        orphanIds: ['draft:1'],
      }),
      ...handlers(),
    });
    const el = cardEl(container, 'draft:1')!;
    expect(el.style.visibility).toBe('');
    expect(el.style.top).toBe('0px');
    expect(screen.getByRole('button', { name: 'Select new text' })).toBeTruthy();
  });

  it('draft cards and comment cards never overlap', () => {
    const { container } = renderRail({
      draftViews: [dView('draft:1')],
      layout: layout({
        tops: new Map([
          ['c1', 100],
          ['c2', 0],
          ['draft:1', 230],
        ]),
        anchorTops: new Map([
          ['c1', 100],
          ['draft:1', 230],
        ]),
        measuredIds: new Set(['c1', 'c2', 'draft:1']),
      }),
      ...handlers(),
    });
    // Every card is its own absolutely positioned slot at the top the layout
    // resolved, so distinct tops mean distinct slots.
    const tops = ['c1', 'c2', 'draft:1'].map((id) => cardEl(container, id)!.style.top);
    expect(new Set(tops).size).toBe(3);
  });

  it('wires the card actions to the handlers', () => {
    const h = handlers();
    renderRail({
      draftViews: [dView('draft:1')],
      layout: layout({
        tops: new Map([['draft:1', 0]]),
        anchorTops: new Map([['draft:1', 0]]),
        measuredIds: new Set(['draft:1']),
      }),
      ...h,
    });
    fireEvent.click(screen.getByRole('button', { name: 'Post draft' }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard draft' }));
    fireEvent.click(screen.getByRole('button', { name: 'Resume draft' }));
    expect(h.onDraftPost).toHaveBeenCalledWith('draft:1');
    expect(h.onDraftDiscard).toHaveBeenCalledWith('draft:1');
    expect(h.onDraftResume).toHaveBeenCalledWith('draft:1');
  });

  it('is not an empty rail when only drafts exist', () => {
    const { container } = renderRail({
      anchoredComments: [],
      allComments: [],
      draftViews: [dView('draft:1')],
      layout: layout({
        tops: new Map([['draft:1', 0]]),
        anchorTops: new Map([['draft:1', 0]]),
        measuredIds: new Set(['draft:1']),
      }),
      ...handlers(),
    });
    expect(container.querySelector('[data-comments-rail]')!.className).not.toContain(
      'pointer-events-none',
    );
    expect(screen.getByRole('button', { name: 'Resume draft' })).toBeTruthy();
  });

  it('never shows a draft that is open in its box', () => {
    const { container } = renderRail({
      draftViews: [dView('draft:1', { editing: true })],
      layout: layout({ tops: new Map([['draft:1', 0]]), measuredIds: new Set(['draft:1']) }),
      ...handlers(),
    });
    expect(cardEl(container, 'draft:1')).toBeNull();
  });

  it('the List-density rail forwards drafts', () => {
    const h = handlers();
    renderRail({ density: 'list', draftViews: [dView('draft:1')], ...h });
    expect(screen.getByText('Drafts (1)')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Discard draft' }));
    expect(h.onDraftDiscard).toHaveBeenCalledWith('draft:1');
  });
});

describe('CommentsRail - the comment box connector', () => {
  const connectors = (container: HTMLElement) => [
    ...container.querySelectorAll<HTMLElement>('.margin-connector'),
  ];

  it('runs from the measured passage to the box', () => {
    const { container } = renderRail({
      composerSlotTop: 400,
      layout: layout({ composerTop: 400, composerAnchorTop: 200, composerAnchorMeasured: true }),
    });
    const vertical = connectors(container).find((el) => el.style.height === '200px');
    expect(vertical?.style.top).toBe('210px');
  });

  it('is not drawn before the passage is measured or once it is gone', () => {
    for (const composerAnchorMeasured of [null, false]) {
      const { container } = renderRail({
        composerSlotTop: 400,
        layout: layout({ composerTop: 400, composerAnchorTop: 200, composerAnchorMeasured }),
      });
      expect(connectors(container), String(composerAnchorMeasured)).toEqual([]);
      cleanup();
    }
  });
});
