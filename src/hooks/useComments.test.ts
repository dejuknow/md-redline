// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useComments, focusRequestActivates, type UseCommentsParams } from './useComments';
import { useHandedOff } from './useHandedOff';
import { useUndoSlot, type UndoEntry } from './useUndoSlot';

// ---------------------------------------------------------------------------
// Helpers: build raw markdown strings with embedded comment markers
// ---------------------------------------------------------------------------

function makeComment(overrides: Record<string, unknown> = {}): string {
  const data = {
    id: 'c1',
    anchor: 'hello',
    text: 'note',
    author: 'User',
    timestamp: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
  return `<!-- @comment${JSON.stringify(data)} -->`;
}

function rawWithComments(
  ...comments: { before?: string; marker: string; after?: string }[]
): string {
  return comments.map((c) => `${c.before ?? ''}${c.marker}${c.after ?? ''}`).join('');
}

// ---------------------------------------------------------------------------
// Default params factory
// ---------------------------------------------------------------------------

/** A working one-entry slot, so a toast's Undo behaves in any test. */
function fakeUndoSlot(): UseCommentsParams['undoSlot'] {
  let held: UndoEntry | null = null;
  return {
    offer: (e) => {
      held = e;
    },
    holds: (e) => held === e,
    take: (e) => {
      if (held !== e) return false;
      held = null;
      return true;
    },
  };
}

function defaultParams(overrides: Partial<UseCommentsParams> = {}): UseCommentsParams {
  return {
    rawMarkdown: '',
    rawMarkdownRef: { current: '' },
    setRawMarkdown: vi.fn(),
    saveFile: vi.fn(),
    author: 'Tester',
    enableResolve: false,
    keepLineBreaks: false,
    tabs: [],
    activeFilePath: null,
    viewerRef: {
      current: { scrollToComment: vi.fn() },
    } as unknown as UseCommentsParams['viewerRef'],
    rawViewRef: {
      current: { scrollToComment: vi.fn() },
    } as unknown as UseCommentsParams['rawViewRef'],
    liveEditorRef: {
      current: { scrollToComment: vi.fn(), anchorTops: vi.fn() },
    } as unknown as UseCommentsParams['liveEditorRef'],
    editMode: false,
    showToast: vi.fn(),
    clearSelection: vi.fn(),
    setAutoExpandForm: vi.fn(),
    requestCommentFocus: vi.fn(),
    undoSlot: fakeUndoSlot(),
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('useComments', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    // Stub crypto.randomUUID for deterministic IDs
    vi.stubGlobal('crypto', {
      ...globalThis.crypto,
      randomUUID: vi.fn(() => 'new-uuid-1'),
    });
  });

  // -----------------------------------------------------------------------
  // 1. Comment parsing
  // -----------------------------------------------------------------------
  describe('comment parsing', () => {
    it('populates comments array from raw markdown with comment markers', () => {
      const raw = `Some text ${makeComment({ id: 'c1', anchor: 'hello', text: 'note one' })}hello world`;
      const params = defaultParams({ rawMarkdown: raw });
      const { result } = renderHook(() => useComments(params));

      expect(result.current.comments).toHaveLength(1);
      expect(result.current.comments[0].id).toBe('c1');
      expect(result.current.comments[0].anchor).toBe('hello');
      expect(result.current.comments[0].text).toBe('note one');
    });

    it('strips comment markers from cleanMarkdown', () => {
      const raw = `Some text ${makeComment({ id: 'c1', anchor: 'hello' })}hello world`;
      const params = defaultParams({ rawMarkdown: raw });
      const { result } = renderHook(() => useComments(params));

      expect(result.current.cleanMarkdown).toBe('Some text hello world');
      expect(result.current.cleanMarkdown).not.toContain('@comment');
    });

    it('renders html from clean markdown', () => {
      const raw = `# Title\n\n${makeComment({ id: 'c1', anchor: 'Title' })}`;
      const params = defaultParams({ rawMarkdown: raw });
      const { result } = renderHook(() => useComments(params));

      expect(result.current.html).toContain('<h1');
      expect(result.current.html).toContain('Title');
    });

    it('handles undefined rawMarkdown', () => {
      const params = defaultParams({ rawMarkdown: undefined });
      const { result } = renderHook(() => useComments(params));

      expect(result.current.comments).toEqual([]);
      expect(result.current.cleanMarkdown).toBe('');
      expect(result.current.html).toBe('');
    });
  });

  // -----------------------------------------------------------------------
  // 2. Comment counts per tab
  // -----------------------------------------------------------------------
  describe('commentCounts', () => {
    it('counts open comments for the active tab', () => {
      const raw = rawWithComments(
        { before: 'Text ', marker: makeComment({ id: 'c1', anchor: 'one' }), after: 'one ' },
        { marker: makeComment({ id: 'c2', anchor: 'two' }), after: 'two' },
      );
      const params = defaultParams({
        rawMarkdown: raw,
        tabs: [{ filePath: 'file.md', rawMarkdown: raw }],
        activeFilePath: 'file.md',
      });
      const { result } = renderHook(() => useComments(params));

      expect(result.current.commentCounts.get('file.md')).toBe(2);
    });

    it('counts comments for non-active tabs by parsing their rawMarkdown', () => {
      const activeRaw = `Active ${makeComment({ id: 'a1', anchor: 'Active' })}`;
      const otherRaw = rawWithComments(
        { before: 'X ', marker: makeComment({ id: 'o1', anchor: 'X' }), after: '' },
        { before: ' Y ', marker: makeComment({ id: 'o2', anchor: 'Y' }), after: '' },
        { before: ' Z ', marker: makeComment({ id: 'o3', anchor: 'Z' }), after: '' },
      );
      const params = defaultParams({
        rawMarkdown: activeRaw,
        tabs: [
          { filePath: 'active.md', rawMarkdown: activeRaw },
          { filePath: 'other.md', rawMarkdown: otherRaw },
        ],
        activeFilePath: 'active.md',
      });
      const { result } = renderHook(() => useComments(params));

      expect(result.current.commentCounts.get('active.md')).toBe(1);
      expect(result.current.commentCounts.get('other.md')).toBe(3);
    });
  });

  describe('handleCopyAgentPrompt', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    function stubClipboard(writeText: (text: string) => Promise<void>) {
      vi.stubGlobal('navigator', { ...globalThis.navigator, clipboard: { writeText } });
    }

    // The button counts the reviewer's own open comments, so the prompt has to
    // name exactly those. Without ids it told the agent to address every
    // marker, which pulled in agent-authored threads and resolved comments the
    // reviewer never handed off.
    it('scopes the prompt to the comments the button counts, across files', async () => {
      const activeRaw = rawWithComments(
        { before: 'One ', marker: makeComment({ id: 'u1', anchor: 'One' }) },
        {
          before: ' Two ',
          marker: makeComment({ id: 'agent1', anchor: 'Two', agentInitiated: true }),
        },
        {
          before: ' Three ',
          marker: makeComment({ id: 'done1', anchor: 'Three', status: 'resolved' }),
        },
      );
      const otherRaw = `X ${makeComment({ id: 'o1', anchor: 'X' })}`;
      const writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve());
      stubClipboard(writeText);
      const params = defaultParams({
        rawMarkdown: activeRaw,
        tabs: [
          { filePath: '/a.md', rawMarkdown: activeRaw },
          { filePath: '/b.md', rawMarkdown: otherRaw },
        ],
        activeFilePath: '/a.md',
      });
      const { result } = renderHook(() => useComments(params));

      let copied: boolean | undefined;
      await act(async () => {
        copied = await result.current.handleCopyAgentPrompt(['/a.md', '/b.md']);
      });

      expect(copied).toBe(true);
      const prompt = writeText.mock.calls[0][0] as string;
      expect(prompt).toContain('Address ONLY the comments with the following IDs');
      expect(prompt).toContain('`u1`');
      expect(prompt).toContain('`o1`');
      expect(prompt).not.toContain('`agent1`');
      expect(prompt).not.toContain('`done1`');
    });

    it('puts the drafts note in the one success toast', async () => {
      const writeText = vi.fn(() => Promise.resolve());
      stubClipboard(writeText);
      const raw = `One ${makeComment({ id: 'u1', anchor: 'One' })}`;
      const showToast = vi.fn();
      const params = defaultParams({
        rawMarkdown: raw,
        tabs: [{ filePath: '/a.md', rawMarkdown: raw }],
        activeFilePath: '/a.md',
        showToast,
      });
      const { result } = renderHook(() => useComments(params));

      await act(async () => {
        await result.current.handleCopyAgentPrompt(['/a.md'], undefined, 1);
      });
      await act(async () => {
        await result.current.handleCopyAgentPrompt(['/a.md'], undefined, 3);
      });
      await act(async () => {
        await result.current.handleCopyAgentPrompt(['/a.md']);
      });

      expect(showToast.mock.calls.map((c) => c[0])).toEqual([
        'Copied 1 comment. Now paste into your agent. 1 draft not included.',
        'Copied 1 comment. Now paste into your agent. 3 drafts not included.',
        'Copied 1 comment. Now paste into your agent.',
      ]);
    });

    describe('with what was handed off remembered', () => {
      const PATH = '/a.md';
      const one = makeComment({ id: 'u1', anchor: 'One', text: 'first' });
      const two = makeComment({ id: 'u2', anchor: 'Two', text: 'second' });
      const setup = (raw: string) => {
        localStorage.clear();
        const writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve());
        stubClipboard(writeText);
        const showToast = vi.fn();
        const tabsFor = (text: string) => ({
          rawMarkdown: text,
          rawMarkdownRef: { current: text },
          tabs: [{ filePath: PATH, rawMarkdown: text }],
          activeFilePath: PATH,
        });
        const base = defaultParams({ showToast });
        const { result, rerender } = renderHook(
          (text: string) => {
            const handedOff = useHandedOff();
            return {
              handedOff,
              comments: useComments({ ...base, ...tabsFor(text), handedOff }),
            };
          },
          { initialProps: raw },
        );
        return {
          result,
          rerender,
          prompts: () => writeText.mock.calls.map(([text]) => text),
          toasts: () => showToast.mock.calls.map(([text]) => text),
          state: () => result.current.comments.handoffStates.get(PATH)!,
          copy: () => act(() => result.current.comments.handleCopyAgentPrompt([PATH])),
          edit: (before: string, after: string) => {
            act(() => result.current.handedOff.noteWrite(PATH, before, after));
            rerender(after);
          },
        };
      };

      it('counts only the comments written since, and still copies them all', async () => {
        const t = setup(`${one}One`);
        expect(t.state().fresh).toBe(1);
        await t.copy();
        expect(t.state()).toMatchObject({ fresh: 0, edited: false });
        expect(t.state().givenAt).not.toBeNull();

        t.rerender(`${one}One ${two}Two`);
        expect(t.state().fresh).toBe(1);
        await t.copy();
        expect(t.prompts()[1]).toContain('`u1`, `u2`');
        expect(t.toasts()).toEqual([
          'Copied 1 comment. Now paste into your agent.',
          'Copied 2 comments. Now paste into your agent.',
        ]);
      });

      it('forgets nothing when the copy fails', async () => {
        const t = setup(`${one}One`);
        stubClipboard(vi.fn(() => Promise.reject(new Error('denied'))));
        await t.copy();
        expect(t.state().fresh).toBe(1);
      });

      it("tells the agent of the reader's edits with the comments, and again on a second copy", async () => {
        const t = setup(`${one}One`);
        t.edit(`${one}One`, `${one}One more`);
        expect(t.state()).toMatchObject({ fresh: 1, edited: true });
        await t.copy();
        expect(t.prompts()[0]).toContain('## I also edited the text');
        expect(t.state()).toMatchObject({ fresh: 0, edited: false });

        // The first copy may never have been pasted.
        await t.copy();
        expect(t.prompts()[1]).toBe(t.prompts()[0]);
        expect(t.toasts()).toEqual([
          'Copied 1 comment and your edits. Now paste into your agent.',
          'Copied 1 comment and your edits. Now paste into your agent.',
        ]);

        // Once the agent has written the file, it has read those edits.
        t.rerender(`${one}One more, by the agent`);
        await t.copy();
        expect(t.prompts()[2]).not.toContain('## I also edited the text');
      });

      it('copies only a note when only the edits are new', async () => {
        const t = setup(`${one}One`);
        await t.copy();
        t.edit(`${one}One`, `${one}One more`);
        expect(t.state()).toMatchObject({ fresh: 0, edited: true });
        await t.copy();
        expect(t.prompts()[1]).toMatch(/^I edited the text of `\/a\.md` directly/);
        expect(t.prompts()[1]).not.toContain('u1');
        // Never pasted, for all the app knows.
        expect(t.prompts()[1]).toContain('My open review comments were handed to you earlier');
        expect(t.toasts()[1]).toBe('Copied a note about your edits. Now paste into your agent.');
        expect(t.state()).toMatchObject({ fresh: 0, edited: false });
      });

      it('copies the same note again for a file with no comments', async () => {
        const t = setup('One');
        t.edit('One', 'One more');
        await t.copy();
        expect(t.state().givenAt).not.toBeNull();
        await t.copy();
        expect(t.prompts()[1]).toBe(t.prompts()[0]);
        expect(t.prompts()[0]).not.toContain('handed to you earlier');
      });

      it('includes an edit whose save was still out at the click', async () => {
        const t = setup(`${one}One`);
        let land!: (ok: boolean) => void;
        const ready = new Promise<boolean>((resolve) => (land = resolve));
        await act(async () => {
          const copying = t.result.current.comments.handleCopyAgentPrompt([PATH], ready);
          t.result.current.handedOff.noteWrite(PATH, 'One', 'One more');
          land(true);
          await copying;
        });
        expect(t.prompts()[0]).toContain('## I also edited the text');
        expect(t.state().edited).toBe(false);
      });

      it('counts a comment the reader reopened', async () => {
        const t = setup(`${one}One`);
        await t.copy();
        const resolved = makeComment({
          id: 'u1',
          anchor: 'One',
          text: 'first',
          status: 'resolved',
        });
        t.rerender(`${resolved}One`);
        act(() => t.result.current.comments.handleUnresolve('u1'));
        t.rerender(`${one}One`);
        expect(t.state().fresh).toBe(1);
      });

      // The prompt has the agent skip a thread it answered last.
      it('tells the agent which answered comments were reworded or reopened', async () => {
        const replies = [
          { id: 'r1', text: 'Done', author: 'Claude', timestamp: 'x', agent: true as const },
        ];
        const answered = (id: string, over = {}) =>
          `${makeComment({ id, anchor: 'One', text: 'first', replies, ...over })}One `;
        const before = `${answered('u1')}${answered('u2', { status: 'resolved' })}${answered('u3')}`;
        const t = setup(before);
        // Saved with nothing changed, it is the comment the agent answered.
        act(() => t.result.current.comments.handleEdit('u3', 'first'));
        act(() => t.result.current.comments.handleEdit('u1', 'first, but shorter'));
        t.rerender(
          `${answered('u1', { text: 'first, but shorter' })}${answered('u2', { status: 'resolved' })}${answered('u3')}`,
        );
        act(() => t.result.current.comments.handleUnresolve('u2'));
        t.rerender(
          `${answered('u1', { text: 'first, but shorter' })}${answered('u2')}${answered('u3')}`,
        );
        await t.copy();
        expect(t.prompts()[0]).toContain(
          'An answer of yours does not settle `u1`, `u2`, though: I reworded',
        );
      });
    });

    // The palette command is gated on the open count, which includes agent
    // questions. A prompt scoped to no ids would forbid touching any marker.
    it('copies nothing when the files hold none of the reviewer comments', async () => {
      const writeText = vi.fn(() => Promise.resolve());
      stubClipboard(writeText);
      const raw = `One ${makeComment({ id: 'agent1', anchor: 'One', agentInitiated: true })}`;
      const showToast = vi.fn();
      const params = defaultParams({
        rawMarkdown: raw,
        tabs: [{ filePath: '/a.md', rawMarkdown: raw }],
        activeFilePath: '/a.md',
        showToast,
      });
      const { result } = renderHook(() => useComments(params));

      let copied: boolean | undefined;
      await act(async () => {
        copied = await result.current.handleCopyAgentPrompt(['/a.md']);
      });

      expect(copied).toBe(false);
      expect(writeText).not.toHaveBeenCalled();
      expect(showToast).toHaveBeenCalledWith(expect.stringContaining('No comments'), 'info');
    });

    it('hands off an agent thread the reviewer replied to last, and counts it on the button', async () => {
      const raw = rawWithComments(
        { before: 'One ', marker: makeComment({ id: 'u1', anchor: 'One' }) },
        {
          before: ' Two ',
          marker: makeComment({
            id: 'note1',
            anchor: 'Two',
            author: 'Claude',
            agentInitiated: true,
            replies: [{ id: 'r1', text: 'yes', author: 'Tester', timestamp: 'x' }],
          }),
        },
      );
      const writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve());
      stubClipboard(writeText);
      const params = defaultParams({
        rawMarkdown: raw,
        tabs: [{ filePath: '/a.md', rawMarkdown: raw }],
        activeFilePath: '/a.md',
      });
      const { result } = renderHook(() => useComments(params));

      // The banner's Send set stays the reviewer's own comments: an answered
      // mdr_ask question already reached the agent through mdr_ask.
      expect(result.current.commentIdsByFile.get('/a.md')).toEqual(['u1']);
      expect(result.current.handoffCounts.get('/a.md')).toBe(2);

      await act(async () => {
        await result.current.handleCopyAgentPrompt(['/a.md']);
      });
      const prompt = writeText.mock.calls[0][0];
      expect(prompt).toContain('`u1`, `note1`');
    });

    it('leaves out an agent thread whose review is still open', () => {
      const raw = `Two ${makeComment({
        id: 'ask1',
        anchor: 'Two',
        author: 'Claude',
        agentInitiated: true,
        sessionId: 'rev_live',
        replies: [{ id: 'r1', text: 'yes', author: 'Tester', timestamp: 'x', agent: false }],
      })}`;
      const params = defaultParams({
        rawMarkdown: raw,
        tabs: [{ filePath: '/a.md', rawMarkdown: raw }],
        activeFilePath: '/a.md',
        liveSessionIds: new Set(['rev_live']),
      });
      const { result } = renderHook(() => useComments(params));

      expect(result.current.handoffCounts.get('/a.md')).toBe(0);
    });

    it('reports a failed copy so the caller does not treat it as a handoff', async () => {
      stubClipboard(() => Promise.reject(new Error('denied')));
      const raw = `One ${makeComment({ id: 'u1', anchor: 'One' })}`;
      const showToast = vi.fn();
      const params = defaultParams({
        rawMarkdown: raw,
        tabs: [{ filePath: '/a.md', rawMarkdown: raw }],
        activeFilePath: '/a.md',
        showToast,
      });
      const { result } = renderHook(() => useComments(params));

      let copied: boolean | undefined;
      await act(async () => {
        copied = await result.current.handleCopyAgentPrompt(['/a.md']);
      });

      expect(copied).toBe(false);
      expect(showToast).toHaveBeenCalledWith(expect.stringContaining("Couldn't copy"), 'error');
    });
  });

  // -----------------------------------------------------------------------
  // 3. Resolved comments count as gone in either mode
  // -----------------------------------------------------------------------
  // A resolved comment leaves the tab badge and the Send set
  // (commentIdsByFile) whether or not the resolve workflow is on (#159): every
  // surface shows it as resolved with no reply field, so nothing typed on it
  // could be lost. A resolved agent question is out of the agent count in both
  // modes, since "Awaiting your reply" only surfaces open ones.
  describe.each([
    {
      mode: 'on',
      enableResolve: true,
      badge: 2,
      ids: ['c1', 'c3'],
      otherIds: ['o1', 'o3'],
      agentBadge: 0,
    },
    {
      mode: 'off',
      enableResolve: false,
      badge: 2,
      ids: ['c1', 'c3'],
      otherIds: ['o1', 'o3'],
      agentBadge: 0,
    },
  ])(
    'resolved comments with enableResolve $mode',
    ({ enableResolve, badge, ids, otherIds, agentBadge }) => {
      // Two open and one resolved user comment: `${prefix}2` is the resolved one.
      const mixed = (prefix: string) =>
        rawWithComments(
          {
            before: 'A ',
            marker: makeComment({ id: `${prefix}1`, anchor: 'A', status: 'open' }),
            after: '',
          },
          {
            before: ' B ',
            marker: makeComment({ id: `${prefix}2`, anchor: 'B', status: 'resolved' }),
            after: '',
          },
          {
            before: ' C ',
            marker: makeComment({ id: `${prefix}3`, anchor: 'C', status: 'open' }),
            after: '',
          },
        );
      const mixedRaw = mixed('c');
      const otherMixedRaw = mixed('o');
      const activeRaw = `Active ${makeComment({ id: 'a1', anchor: 'Active', status: 'open' })}`;

      // App's tabCommentCounts adds agentCommentCounts to commentCounts, so the
      // badge a tab draws is the sum of the two maps.
      const resolvedAgentRaw = rawWithComments(
        {
          before: 'A ',
          marker: makeComment({ id: 'g1', anchor: 'A', status: 'resolved', agentInitiated: true }),
          after: '',
        },
        {
          before: ' B ',
          marker: makeComment({ id: 'g2', anchor: 'B', resolved: true, agentInitiated: true }),
          after: '',
        },
      );
      const tabBadge = (
        r: { commentCounts: Map<string, number>; agentCommentCounts: Map<string, number> },
        path: string,
      ) => (r.commentCounts.get(path) ?? 0) + (r.agentCommentCounts.get(path) ?? 0);

      it('sets the active-tab badge and Send set', () => {
        const params = defaultParams({
          rawMarkdown: mixedRaw,
          enableResolve,
          tabs: [{ filePath: 'file.md', rawMarkdown: mixedRaw }],
          activeFilePath: 'file.md',
        });
        const { result } = renderHook(() => useComments(params));

        expect(result.current.commentCounts.get('file.md')).toBe(badge);
        expect(result.current.commentIdsByFile.get('file.md')).toEqual(ids);
      });

      it('sets an inactive-tab badge and Send set', () => {
        const params = defaultParams({
          rawMarkdown: activeRaw,
          enableResolve,
          tabs: [
            { filePath: 'active.md', rawMarkdown: activeRaw },
            { filePath: 'other.md', rawMarkdown: otherMixedRaw },
          ],
          activeFilePath: 'active.md',
        });
        const { result } = renderHook(() => useComments(params));

        expect(result.current.commentCounts.get('other.md')).toBe(badge);
        expect(result.current.commentIdsByFile.get('other.md')).toEqual(otherIds);
      });

      it('sets the agent count for an active tab whose only comments are resolved agent comments', () => {
        const params = defaultParams({
          rawMarkdown: resolvedAgentRaw,
          enableResolve,
          tabs: [{ filePath: 'file.md', rawMarkdown: resolvedAgentRaw }],
          activeFilePath: 'file.md',
        });
        const { result } = renderHook(() => useComments(params));

        expect(result.current.agentCommentCounts.get('file.md')).toBe(agentBadge);
        expect(tabBadge(result.current, 'file.md')).toBe(agentBadge);
      });

      it('sets the agent count for an inactive tab whose only comments are resolved agent comments', () => {
        const params = defaultParams({
          rawMarkdown: activeRaw,
          enableResolve,
          tabs: [
            { filePath: 'active.md', rawMarkdown: activeRaw },
            { filePath: 'other.md', rawMarkdown: resolvedAgentRaw },
          ],
          activeFilePath: 'active.md',
        });
        const { result } = renderHook(() => useComments(params));

        expect(result.current.agentCommentCounts.get('other.md')).toBe(agentBadge);
        expect(tabBadge(result.current, 'other.md')).toBe(agentBadge);
      });
    },
  );

  describe('fully resolved file', () => {
    const resolvedRaw = rawWithComments(
      {
        before: 'A ',
        marker: makeComment({ id: 'c1', anchor: 'A', status: 'resolved' }),
        after: '',
      },
      {
        before: ' B ',
        marker: makeComment({ id: 'c2', anchor: 'B', status: 'resolved' }),
        after: '',
      },
    );

    it('reads 0 with enableResolve on, the same as a file with no comments', () => {
      const params = defaultParams({
        rawMarkdown: resolvedRaw,
        enableResolve: true,
        tabs: [{ filePath: 'file.md', rawMarkdown: resolvedRaw }],
        activeFilePath: 'file.md',
      });
      const { result } = renderHook(() => useComments(params));

      expect(result.current.commentCounts.get('file.md')).toBe(0);
      expect(result.current.commentIdsByFile.get('file.md')).toEqual([]);
    });

    it('reads 0 with enableResolve off too', () => {
      const params = defaultParams({
        rawMarkdown: resolvedRaw,
        enableResolve: false,
        tabs: [{ filePath: 'file.md', rawMarkdown: resolvedRaw }],
        activeFilePath: 'file.md',
      });
      const { result } = renderHook(() => useComments(params));

      expect(result.current.commentCounts.get('file.md')).toBe(0);
      expect(result.current.commentIdsByFile.get('file.md')).toEqual([]);
    });
  });

  // -----------------------------------------------------------------------
  // 3b. resolvedCommentCounts (the "N resolved" tab badge), in either mode
  // -----------------------------------------------------------------------
  describe('resolvedCommentCounts', () => {
    const resolvedRaw = rawWithComments(
      { before: 'A ', marker: makeComment({ id: 'c1', anchor: 'A', status: 'open' }), after: '' },
      {
        before: ' B ',
        marker: makeComment({ id: 'c2', anchor: 'B', status: 'resolved' }),
        after: '',
      },
      {
        before: ' C ',
        marker: makeComment({ id: 'c3', anchor: 'C', resolved: true }),
        after: '',
      },
      {
        before: ' D ',
        marker: makeComment({ id: 'g1', anchor: 'D', status: 'resolved', agentInitiated: true }),
        after: '',
      },
    );
    const activeRaw = `Active ${makeComment({ id: 'a1', anchor: 'Active', status: 'open' })}`;

    it('counts resolved user comments for the active tab when enableResolve is true', () => {
      const params = defaultParams({
        rawMarkdown: resolvedRaw,
        enableResolve: true,
        tabs: [{ filePath: 'file.md', rawMarkdown: resolvedRaw }],
        activeFilePath: 'file.md',
      });
      const { result } = renderHook(() => useComments(params));

      // c2 (status) and c3 (legacy flag) are resolved; the agent comment is not counted here.
      expect(result.current.resolvedCommentCounts.get('file.md')).toBe(2);
    });

    it('counts resolved user comments for an inactive tab when enableResolve is true', () => {
      const params = defaultParams({
        rawMarkdown: activeRaw,
        enableResolve: true,
        tabs: [
          { filePath: 'active.md', rawMarkdown: activeRaw },
          { filePath: 'other.md', rawMarkdown: resolvedRaw },
        ],
        activeFilePath: 'active.md',
      });
      const { result } = renderHook(() => useComments(params));

      expect(result.current.resolvedCommentCounts.get('active.md')).toBe(0);
      expect(result.current.resolvedCommentCounts.get('other.md')).toBe(2);
    });

    it('counts them the same when enableResolve is false', () => {
      const params = defaultParams({
        rawMarkdown: resolvedRaw,
        enableResolve: false,
        tabs: [
          { filePath: 'file.md', rawMarkdown: resolvedRaw },
          { filePath: 'other.md', rawMarkdown: resolvedRaw },
        ],
        activeFilePath: 'file.md',
      });
      const { result } = renderHook(() => useComments(params));

      expect(result.current.resolvedCommentCounts.get('file.md')).toBe(2);
      expect(result.current.resolvedCommentCounts.get('other.md')).toBe(2);
    });
  });

  // -----------------------------------------------------------------------
  // 4. commentCount
  // -----------------------------------------------------------------------
  describe('commentCount', () => {
    const raw = rawWithComments(
      { before: 'A ', marker: makeComment({ id: 'c1', anchor: 'A', status: 'open' }), after: '' },
      {
        before: ' B ',
        marker: makeComment({ id: 'c2', anchor: 'B', status: 'resolved' }),
        after: '',
      },
      {
        before: ' C ',
        marker: makeComment({ id: 'c3', anchor: 'C', status: 'open' }),
        after: '',
      },
    );

    it('returns total open comments when enableResolve is true', () => {
      const params = defaultParams({ rawMarkdown: raw, enableResolve: true });
      const { result } = renderHook(() => useComments(params));

      expect(result.current.commentCount).toBe(2);
    });

    it('leaves resolved comments out when enableResolve is false too', () => {
      const params = defaultParams({ rawMarkdown: raw, enableResolve: false });
      const { result } = renderHook(() => useComments(params));

      expect(result.current.commentCount).toBe(2);
    });
  });

  // -----------------------------------------------------------------------
  // 5. handleJumpToNext — wraps from last to first
  // -----------------------------------------------------------------------
  describe('handleJumpToNext', () => {
    it('wraps from last comment back to first', () => {
      const raw = rawWithComments(
        { before: 'A ', marker: makeComment({ id: 'c1', anchor: 'A' }), after: '' },
        { before: ' B ', marker: makeComment({ id: 'c2', anchor: 'B' }), after: '' },
        { before: ' C ', marker: makeComment({ id: 'c3', anchor: 'C' }), after: '' },
      );
      const viewerRef = {
        current: { scrollToComment: vi.fn() },
      } as unknown as UseCommentsParams['viewerRef'];
      const rawViewRef = {
        current: { scrollToComment: vi.fn() },
      } as unknown as UseCommentsParams['rawViewRef'];
      const params = defaultParams({ rawMarkdown: raw, viewerRef, rawViewRef });
      const { result } = renderHook(() => useComments(params));

      // Navigate to c1 (first)
      act(() => result.current.handleJumpToNext());
      expect(result.current.activeCommentId).toBe('c1');

      // Navigate to c2
      act(() => result.current.handleJumpToNext());
      expect(result.current.activeCommentId).toBe('c2');

      // Navigate to c3
      act(() => result.current.handleJumpToNext());
      expect(result.current.activeCommentId).toBe('c3');

      // Wrap to c1
      act(() => result.current.handleJumpToNext());
      expect(result.current.activeCommentId).toBe('c1');

      expect(viewerRef.current!.scrollToComment).toHaveBeenCalledWith('c1');
      expect(rawViewRef.current!.scrollToComment).toHaveBeenCalledWith('c1');
    });
  });

  // -----------------------------------------------------------------------
  // 6. handleJumpToPrev — wraps from first to last
  // -----------------------------------------------------------------------
  describe('handleJumpToPrev', () => {
    it('wraps from first comment back to last', () => {
      const raw = rawWithComments(
        { before: 'A ', marker: makeComment({ id: 'c1', anchor: 'A' }), after: '' },
        { before: ' B ', marker: makeComment({ id: 'c2', anchor: 'B' }), after: '' },
        { before: ' C ', marker: makeComment({ id: 'c3', anchor: 'C' }), after: '' },
      );
      const viewerRef = {
        current: { scrollToComment: vi.fn() },
      } as unknown as UseCommentsParams['viewerRef'];
      const rawViewRef = {
        current: { scrollToComment: vi.fn() },
      } as unknown as UseCommentsParams['rawViewRef'];
      const params = defaultParams({ rawMarkdown: raw, viewerRef, rawViewRef });
      const { result } = renderHook(() => useComments(params));

      // No active comment — jumping prev should go to last
      act(() => result.current.handleJumpToPrev());
      expect(result.current.activeCommentId).toBe('c3');

      // Prev from c3 → c2
      act(() => result.current.handleJumpToPrev());
      expect(result.current.activeCommentId).toBe('c2');

      // Prev from c2 → c1
      act(() => result.current.handleJumpToPrev());
      expect(result.current.activeCommentId).toBe('c1');

      // Wrap from c1 → c3
      act(() => result.current.handleJumpToPrev());
      expect(result.current.activeCommentId).toBe('c3');
    });
  });

  // -----------------------------------------------------------------------
  // 7. handleJumpToNext with resolve mode — skips resolved comments
  // -----------------------------------------------------------------------
  describe('handleJumpToNext with enableResolve', () => {
    it('skips resolved comments', () => {
      const raw = rawWithComments(
        { before: 'A ', marker: makeComment({ id: 'c1', anchor: 'A', status: 'open' }), after: '' },
        {
          before: ' B ',
          marker: makeComment({ id: 'c2', anchor: 'B', status: 'resolved' }),
          after: '',
        },
        {
          before: ' C ',
          marker: makeComment({ id: 'c3', anchor: 'C', status: 'open' }),
          after: '',
        },
      );
      const params = defaultParams({ rawMarkdown: raw, enableResolve: true });
      const { result } = renderHook(() => useComments(params));

      // First jump → c1 (first open)
      act(() => result.current.handleJumpToNext());
      expect(result.current.activeCommentId).toBe('c1');

      // Next → c3 (skip c2 which is resolved)
      act(() => result.current.handleJumpToNext());
      expect(result.current.activeCommentId).toBe('c3');

      // Wrap back to c1
      act(() => result.current.handleJumpToNext());
      expect(result.current.activeCommentId).toBe('c1');
    });
  });

  // -----------------------------------------------------------------------
  // 8. handleAddComment — calls insertComment and updateAndSave
  // -----------------------------------------------------------------------
  describe('handleAddComment', () => {
    it('reports a failure instead of saving a no-op when the anchor is not found', () => {
      // insertComment returns the document unchanged when it cannot place the
      // marker. Saving that as success loses the comment with no marker and no
      // error, and asks focus for an id that was never written.
      const setRawMarkdown = vi.fn();
      const saveFile = vi.fn();
      const showToast = vi.fn();
      const requestCommentFocus = vi.fn();
      const raw = 'Hello world';
      const rawMarkdownRef = { current: raw };
      const params = defaultParams({
        rawMarkdown: raw,
        rawMarkdownRef: rawMarkdownRef as unknown as UseCommentsParams['rawMarkdownRef'],
        setRawMarkdown,
        saveFile,
        showToast,
        requestCommentFocus,
      });
      const { result } = renderHook(() => useComments(params));

      act(() => {
        result.current.handleAddComment('text that is not in the document', 'note');
      });

      expect(saveFile).not.toHaveBeenCalled();
      expect(setRawMarkdown).not.toHaveBeenCalled();
      expect(requestCommentFocus).not.toHaveBeenCalled();
      expect(showToast).toHaveBeenCalledWith(expect.stringContaining("Couldn't anchor"), 'error');
    });

    it('keeps the selection when the anchor is not found, so the draft survives', () => {
      // Clearing the selection unmounts the comment form, and the draft lives
      // only in that form. A failed anchor must leave both in place (#191).
      const clearSelection = vi.fn();
      const setAutoExpandForm = vi.fn();
      const raw = 'Hello world';
      const rawMarkdownRef = { current: raw };
      const params = defaultParams({
        rawMarkdown: raw,
        rawMarkdownRef: rawMarkdownRef as unknown as UseCommentsParams['rawMarkdownRef'],
        clearSelection,
        setAutoExpandForm,
      });
      const { result } = renderHook(() => useComments(params));

      let placed: boolean | undefined;
      act(() => {
        placed = result.current.handleAddComment('text that is not in the document', 'note');
      });

      expect(placed).toBe(false);
      expect(clearSelection).not.toHaveBeenCalled();
      expect(setAutoExpandForm).not.toHaveBeenCalled();
    });

    it('a post from a card leaves the open composer and its selection alone', () => {
      const clearSelection = vi.fn();
      const setAutoExpandForm = vi.fn();
      const raw = 'Hello world';
      const rawMarkdownRef = { current: raw };
      const params = defaultParams({
        rawMarkdown: raw,
        rawMarkdownRef: rawMarkdownRef as unknown as UseCommentsParams['rawMarkdownRef'],
        clearSelection,
        setAutoExpandForm,
      });
      const { result } = renderHook(() => useComments(params));

      let placed: boolean | undefined;
      act(() => {
        placed = result.current.handleAddComment(
          'Hello',
          'Nice greeting',
          undefined,
          undefined,
          undefined,
          true,
          'c-card',
          true,
        );
      });

      expect(placed).toBe(true);
      expect(clearSelection).not.toHaveBeenCalled();
      expect(setAutoExpandForm).not.toHaveBeenCalled();
    });

    it('says a card post that cannot anchor left the draft in the margin', () => {
      const showToast = vi.fn();
      const raw = 'Hello world';
      const rawMarkdownRef = { current: raw };
      const params = defaultParams({
        rawMarkdown: raw,
        rawMarkdownRef: rawMarkdownRef as unknown as UseCommentsParams['rawMarkdownRef'],
        showToast,
      });
      const { result } = renderHook(() => useComments(params));

      act(() => {
        result.current.handleAddComment(
          'text that is not in the document',
          'note',
          undefined,
          undefined,
          undefined,
          true,
          'c-card',
          true,
        );
      });

      expect(showToast).toHaveBeenCalledWith(
        "Couldn't anchor that draft. It is still in the margin.",
        'error',
      );
    });

    it('reports success when the comment is placed', () => {
      const raw = 'Hello world';
      const rawMarkdownRef = { current: raw };
      const params = defaultParams({
        rawMarkdown: raw,
        rawMarkdownRef: rawMarkdownRef as unknown as UseCommentsParams['rawMarkdownRef'],
      });
      const { result } = renderHook(() => useComments(params));

      let placed: boolean | undefined;
      act(() => {
        placed = result.current.handleAddComment('Hello', 'Nice greeting');
      });

      expect(placed).toBe(true);
    });

    it('calls setRawMarkdown, saveFile, and sets activeCommentId', () => {
      const setRawMarkdown = vi.fn();
      const saveFile = vi.fn();
      const clearSelection = vi.fn();
      const requestCommentFocus = vi.fn();
      const setAutoExpandForm = vi.fn();
      const raw = 'Hello world';
      const rawMarkdownRef = { current: raw };
      const params = defaultParams({
        rawMarkdown: raw,
        rawMarkdownRef: rawMarkdownRef as unknown as UseCommentsParams['rawMarkdownRef'],
        setRawMarkdown,
        saveFile,
        author: 'Tester',
        clearSelection,
        requestCommentFocus,
        setAutoExpandForm,
      });
      const { result } = renderHook(() => useComments(params));

      act(() => {
        result.current.handleAddComment('Hello', 'Nice greeting');
      });

      // Should have called setRawMarkdown and saveFile with new content containing comment marker
      expect(setRawMarkdown).toHaveBeenCalledTimes(1);
      expect(saveFile).toHaveBeenCalledTimes(1);
      const savedContent = setRawMarkdown.mock.calls[0][0] as string;
      expect(savedContent).toContain('@comment');
      expect(savedContent).toContain('Nice greeting');
      expect(savedContent).toContain('new-uuid-1');

      // Should NOT activate the new comment: activating it would pin its
      // margin card and shove the anchored-rail cluster (crit round 2, item 04).
      expect(result.current.activeCommentId).toBeNull();

      // Creation requests focus with the 'creation' origin and does NOT
      // activate the comment: the anchored rail leaves the resting stack
      // anchor-aligned (crit round 2, item 04).
      expect(requestCommentFocus).toHaveBeenCalledWith('new-uuid-1', 'creation');

      // Should clear selection
      expect(clearSelection).toHaveBeenCalledTimes(1);

      // Should collapse form
      expect(setAutoExpandForm).toHaveBeenCalledWith(false);
    });

    it('a post from a card is a creation that never takes focus', () => {
      // A list row or margin card posts while a composer may be open; the
      // 'creation' origin would move DOM focus out of it into the new card.
      const requestCommentFocus = vi.fn();
      const raw = 'Hello world';
      const params = defaultParams({
        rawMarkdown: raw,
        rawMarkdownRef: { current: raw } as unknown as UseCommentsParams['rawMarkdownRef'],
        requestCommentFocus,
      });
      const { result } = renderHook(() => useComments(params));

      act(() => {
        result.current.handleAddComment(
          'Hello',
          'Nice greeting',
          undefined,
          undefined,
          undefined,
          true,
          'c-card',
          true,
        );
      });

      expect(requestCommentFocus).toHaveBeenCalledWith('c-card', 'card-post');
    });

    it('handleAddComment uses the given commentId', () => {
      // A draft carries the comment id it posts as, so a post that landed can
      // be recognized in the file later.
      const setRawMarkdown = vi.fn();
      const requestCommentFocus = vi.fn();
      const raw = 'Hello world';
      const rawMarkdownRef = { current: raw };
      const params = defaultParams({
        rawMarkdown: raw,
        rawMarkdownRef: rawMarkdownRef as unknown as UseCommentsParams['rawMarkdownRef'],
        setRawMarkdown,
        requestCommentFocus,
      });
      const { result } = renderHook(() => useComments(params));

      act(() => {
        result.current.handleAddComment(
          'Hello',
          'Nice greeting',
          undefined,
          undefined,
          undefined,
          true,
          'draft-comment-id',
        );
      });

      const savedContent = setRawMarkdown.mock.calls[0][0] as string;
      expect(savedContent).toContain('"id":"draft-comment-id"');
      expect(savedContent).not.toContain('new-uuid-1');
      expect(requestCommentFocus).toHaveBeenCalledWith('draft-comment-id', 'creation');
    });
  });

  // -----------------------------------------------------------------------
  // 9. handleDelete — removes comment and clears activeCommentId if deleted
  // -----------------------------------------------------------------------
  describe('handleDelete', () => {
    it('calls setRawMarkdown and saveFile to remove the comment', () => {
      const setRawMarkdown = vi.fn();
      const saveFile = vi.fn();
      const raw = `Hello ${makeComment({ id: 'c1', anchor: 'Hello' })}world`;
      const rawMarkdownRef = { current: raw };
      const params = defaultParams({
        rawMarkdown: raw,
        rawMarkdownRef: rawMarkdownRef as unknown as UseCommentsParams['rawMarkdownRef'],
        setRawMarkdown,
        saveFile,
      });
      const { result } = renderHook(() => useComments(params));

      // First set active comment to c1
      act(() => result.current.setActiveCommentId('c1'));
      expect(result.current.activeCommentId).toBe('c1');

      // Delete c1
      act(() => result.current.handleDelete('c1'));

      expect(setRawMarkdown).toHaveBeenCalled();
      expect(saveFile).toHaveBeenCalled();
      // Active comment should be cleared because it was the deleted one
      expect(result.current.activeCommentId).toBeNull();
    });

    it('does not clear activeCommentId if a different comment was deleted', () => {
      const raw = rawWithComments(
        { before: 'A ', marker: makeComment({ id: 'c1', anchor: 'A' }), after: '' },
        { before: ' B ', marker: makeComment({ id: 'c2', anchor: 'B' }), after: '' },
      );
      const rawMarkdownRef = { current: raw };
      const params = defaultParams({
        rawMarkdown: raw,
        rawMarkdownRef: rawMarkdownRef as unknown as UseCommentsParams['rawMarkdownRef'],
      });
      const { result } = renderHook(() => useComments(params));

      // Set active to c1
      act(() => result.current.setActiveCommentId('c1'));
      expect(result.current.activeCommentId).toBe('c1');

      // Delete c2 (different comment)
      act(() => result.current.handleDelete('c2'));

      // c1 should still be active
      expect(result.current.activeCommentId).toBe('c1');
    });
  });

  // -----------------------------------------------------------------------
  // 9b. Undo for a deleted comment or reply
  // -----------------------------------------------------------------------
  describe('undo a delete', () => {
    const UNDO_ERROR = "Couldn't undo. The file changed after the delete.";
    const OTHER_FILE_ERROR = "Couldn't undo. The delete was in another file.";

    function setup(raw: string, overrides: Partial<UseCommentsParams> = {}) {
      const setRawMarkdown = vi.fn();
      const saveFile = vi.fn();
      const showToast = vi.fn();
      const rawMarkdownRef = { current: raw };
      const params = defaultParams({
        rawMarkdown: raw,
        rawMarkdownRef: rawMarkdownRef as unknown as UseCommentsParams['rawMarkdownRef'],
        setRawMarkdown,
        saveFile,
        showToast,
        activeFilePath: 'a.md',
        ...overrides,
      });
      // The real undo slot, as App wires it, so Cmd+Z and the palette (its
      // undoLast and available) are tested against what the delete offered.
      const hook = renderHook(
        (p: UseCommentsParams) => {
          const slot = useUndoSlot(p.activeFilePath);
          return { ...useComments({ ...p, undoSlot: slot }), slot };
        },
        { initialProps: params },
      );
      return { ...hook, params, setRawMarkdown, saveFile, showToast, rawMarkdownRef };
    }

    /** The Undo action handed to the most recent toast. */
    function undoAction(showToast: ReturnType<typeof vi.fn>) {
      const call = showToast.mock.calls.at(-1) as unknown[] | undefined;
      const action = call?.[2] as { label: string; onClick: () => void } | undefined;
      if (!action) throw new Error('the last toast has no action');
      return action;
    }

    const commentRaw = `Hello ${makeComment({ id: 'c1', anchor: 'Hello' })}world`;
    const replyRaw = `Hello ${makeComment({
      id: 'c1',
      anchor: 'Hello',
      replies: [
        { id: 'r1', text: 'first reply', author: 'Bot', timestamp: '2024-01-02T00:00:00.000Z' },
        { id: 'r2', text: 'second reply', author: 'User', timestamp: '2024-01-03T00:00:00.000Z' },
      ],
    })}world`;

    describe('comment', () => {
      it('shows a toast with an Undo action', () => {
        const { result, showToast } = setup(commentRaw);

        act(() => result.current.handleDelete('c1'));

        expect(showToast).toHaveBeenCalledTimes(1);
        expect(showToast).toHaveBeenCalledWith('Comment deleted.', 'info', {
          label: 'Undo',
          onClick: expect.any(Function),
        });
      });

      it('Undo restores the exact pre-delete markdown and brings the comment back into view', () => {
        const { result, params, setRawMarkdown, saveFile, showToast, rawMarkdownRef } =
          setup(commentRaw);
        act(() => result.current.setActiveCommentId('c1'));

        act(() => result.current.handleDelete('c1'));
        expect(rawMarkdownRef.current).not.toContain('"id":"c1"');
        expect(result.current.activeCommentId).toBeNull();
        setRawMarkdown.mockClear();
        saveFile.mockClear();

        act(() => undoAction(showToast).onClick());

        expect(setRawMarkdown).toHaveBeenCalledTimes(1);
        expect(setRawMarkdown).toHaveBeenCalledWith(commentRaw);
        expect(saveFile).toHaveBeenCalledTimes(1);
        expect(saveFile).toHaveBeenCalledWith(commentRaw);
        expect(rawMarkdownRef.current).toBe(commentRaw);
        // The same request "Jump to agent question" makes: it scrolls to the
        // card, focuses it, and selects it in Anchored density. Setting the
        // active id directly would skip that, since the jump only selects a
        // card that isn't already active.
        expect(params.requestCommentFocus).toHaveBeenCalledWith('c1', 'jump');
        // No error toast: the delete toast, then the confirmation.
        expect(showToast).toHaveBeenCalledTimes(2);
        expect(showToast).toHaveBeenLastCalledWith('Comment restored.', 'info');
      });

      it('Undo does not write when the markdown changed after the delete', () => {
        const { result, setRawMarkdown, saveFile, showToast, rawMarkdownRef } = setup(commentRaw);

        act(() => result.current.handleDelete('c1'));
        const afterDelete = rawMarkdownRef.current as string;
        setRawMarkdown.mockClear();
        saveFile.mockClear();
        // An agent edit, or any other comment action, lands after the delete.
        rawMarkdownRef.current = `${afterDelete} edited elsewhere`;

        act(() => undoAction(showToast).onClick());

        expect(setRawMarkdown).not.toHaveBeenCalled();
        expect(saveFile).not.toHaveBeenCalled();
        expect(rawMarkdownRef.current).toBe(`${afterDelete} edited elsewhere`);
        expect(result.current.activeCommentId).toBeNull();
        expect(showToast).toHaveBeenLastCalledWith(UNDO_ERROR, 'error');
      });

      it('Undo does not write when the active file changed after the delete', () => {
        const { result, rerender, params, setRawMarkdown, saveFile, showToast } = setup(commentRaw);

        act(() => result.current.handleDelete('c1'));
        setRawMarkdown.mockClear();
        saveFile.mockClear();
        // Switching tabs: Undo must read the path at click time, not the one
        // closed over when the delete ran. Same raw string, different file.
        rerender({ ...params, activeFilePath: 'b.md' });

        act(() => undoAction(showToast).onClick());

        expect(setRawMarkdown).not.toHaveBeenCalled();
        expect(saveFile).not.toHaveBeenCalled();
        expect(result.current.activeCommentId).toBeNull();
        expect(params.requestCommentFocus).not.toHaveBeenCalled();
        expect(showToast).toHaveBeenLastCalledWith(OTHER_FILE_ERROR, 'error');

        // The delete is still kept: back on its own file, Cmd+Z restores it.
        rerender({ ...params, activeFilePath: 'a.md' });
        act(() => {
          result.current.slot.undoLast();
        });
        expect(setRawMarkdown).toHaveBeenCalledWith(commentRaw);
      });

      it('Undo still works after a re-render that keeps the same file', () => {
        const { result, rerender, params, setRawMarkdown, showToast } = setup(commentRaw);

        act(() => result.current.handleDelete('c1'));
        setRawMarkdown.mockClear();
        rerender({ ...params });

        act(() => undoAction(showToast).onClick());

        expect(setRawMarkdown).toHaveBeenCalledWith(commentRaw);
      });

      it('does not offer Undo when the comment id matches nothing', () => {
        const { result, showToast } = setup(commentRaw);

        act(() => result.current.handleDelete('missing'));

        expect(showToast).not.toHaveBeenCalled();
      });
    });

    describe('reply', () => {
      it('shows a toast with an Undo action', () => {
        const { result, showToast } = setup(replyRaw);

        act(() => result.current.handleDeleteReply('c1', 'r1'));

        expect(showToast).toHaveBeenCalledTimes(1);
        expect(showToast).toHaveBeenCalledWith('Reply deleted.', 'info', {
          label: 'Undo',
          onClick: expect.any(Function),
        });
      });

      it('Undo restores the exact pre-delete markdown', () => {
        const { result, setRawMarkdown, saveFile, showToast, rawMarkdownRef } = setup(replyRaw);

        act(() => result.current.handleDeleteReply('c1', 'r1'));
        expect(rawMarkdownRef.current).not.toContain('first reply');
        expect(rawMarkdownRef.current).toContain('second reply');
        setRawMarkdown.mockClear();
        saveFile.mockClear();

        act(() => undoAction(showToast).onClick());

        expect(setRawMarkdown).toHaveBeenCalledTimes(1);
        expect(setRawMarkdown).toHaveBeenCalledWith(replyRaw);
        expect(saveFile).toHaveBeenCalledWith(replyRaw);
        expect(rawMarkdownRef.current).toBe(replyRaw);
        expect(showToast).toHaveBeenCalledTimes(2);
        expect(showToast).toHaveBeenLastCalledWith('Reply restored.', 'info');
      });

      it('Undo does not touch the active comment', () => {
        const { result, showToast } = setup(replyRaw);

        act(() => result.current.handleDeleteReply('c1', 'r1'));
        act(() => undoAction(showToast).onClick());

        expect(result.current.activeCommentId).toBeNull();
      });

      it('Undo does not write when the markdown changed after the delete', () => {
        const { result, setRawMarkdown, saveFile, showToast, rawMarkdownRef } = setup(replyRaw);

        act(() => result.current.handleDeleteReply('c1', 'r1'));
        const afterDelete = rawMarkdownRef.current as string;
        setRawMarkdown.mockClear();
        saveFile.mockClear();
        rawMarkdownRef.current = `${afterDelete} edited elsewhere`;

        act(() => undoAction(showToast).onClick());

        expect(setRawMarkdown).not.toHaveBeenCalled();
        expect(saveFile).not.toHaveBeenCalled();
        expect(rawMarkdownRef.current).toBe(`${afterDelete} edited elsewhere`);
        expect(showToast).toHaveBeenLastCalledWith(UNDO_ERROR, 'error');
      });

      it('Undo does not write when the active file changed after the delete', () => {
        const { result, rerender, params, setRawMarkdown, saveFile, showToast } = setup(replyRaw);

        act(() => result.current.handleDeleteReply('c1', 'r1'));
        setRawMarkdown.mockClear();
        saveFile.mockClear();
        rerender({ ...params, activeFilePath: 'b.md' });

        act(() => undoAction(showToast).onClick());

        expect(setRawMarkdown).not.toHaveBeenCalled();
        expect(saveFile).not.toHaveBeenCalled();
        expect(showToast).toHaveBeenLastCalledWith(OTHER_FILE_ERROR, 'error');
      });

      it('does not offer Undo when the reply id matches nothing', () => {
        const { result, showToast } = setup(replyRaw);

        act(() => result.current.handleDeleteReply('c1', 'missing'));

        expect(showToast).not.toHaveBeenCalled();
      });
    });

    // Cmd+Z and the palette's "Undo delete": the same restore, without
    // the toast's 5 seconds.
    describe('undo the last delete after its toast', () => {
      const twoCommentRaw = `Hello ${makeComment({ id: 'c1', anchor: 'Hello' })}world ${makeComment(
        { id: 'c2', anchor: 'world' },
      )}`;

      it('does nothing when nothing was deleted', () => {
        const { result, setRawMarkdown, showToast } = setup(commentRaw);

        let handled = true;
        act(() => {
          handled = result.current.slot.undoLast();
        });

        expect(handled).toBe(false);
        expect(result.current.slot.available).toBeNull();
        expect(setRawMarkdown).not.toHaveBeenCalled();
        expect(showToast).not.toHaveBeenCalled();
      });

      it('restores a deleted comment, brings it into view, and confirms', () => {
        const { result, params, setRawMarkdown, saveFile, showToast } = setup(commentRaw);

        act(() => result.current.handleDelete('c1'));
        expect(result.current.slot.available?.what).toBe('delete');
        setRawMarkdown.mockClear();
        saveFile.mockClear();

        let handled = false;
        act(() => {
          handled = result.current.slot.undoLast();
        });

        expect(handled).toBe(true);
        expect(setRawMarkdown).toHaveBeenCalledWith(commentRaw);
        expect(saveFile).toHaveBeenCalledWith(commentRaw);
        expect(params.requestCommentFocus).toHaveBeenCalledWith('c1', 'jump');
        expect(showToast).toHaveBeenLastCalledWith('Comment restored.', 'info');
        expect(result.current.slot.available).toBeNull();
      });

      it('restores a deleted reply and confirms', () => {
        const { result, setRawMarkdown, showToast } = setup(replyRaw);

        act(() => result.current.handleDeleteReply('c1', 'r1'));
        act(() => {
          result.current.slot.undoLast();
        });

        expect(setRawMarkdown).toHaveBeenLastCalledWith(replyRaw);
        expect(showToast).toHaveBeenLastCalledWith('Reply restored.', 'info');
      });

      it('undoes only the most recent delete', () => {
        const { result, setRawMarkdown, rawMarkdownRef } = setup(twoCommentRaw);

        act(() => result.current.handleDelete('c1'));
        const afterFirst = rawMarkdownRef.current;
        act(() => result.current.handleDelete('c2'));
        setRawMarkdown.mockClear();

        let first = false;
        let second = true;
        act(() => {
          first = result.current.slot.undoLast();
        });
        act(() => {
          second = result.current.slot.undoLast();
        });

        expect(first).toBe(true);
        expect(second).toBe(false);
        expect(setRawMarkdown).toHaveBeenCalledTimes(1);
        expect(setRawMarkdown).toHaveBeenCalledWith(afterFirst);
      });

      it('refuses and forgets the delete when the markdown changed after it', () => {
        const { result, rerender, params, setRawMarkdown, saveFile, showToast, rawMarkdownRef } =
          setup(commentRaw);

        act(() => result.current.handleDelete('c1'));
        const edited = `${rawMarkdownRef.current} edited elsewhere`;
        rawMarkdownRef.current = edited;
        rerender({ ...params, rawMarkdown: edited });
        // Still offered: running it is how the reader learns why nothing came back.
        expect(result.current.slot.available?.what).toBe('delete');
        setRawMarkdown.mockClear();
        saveFile.mockClear();

        let handled = false;
        act(() => {
          handled = result.current.slot.undoLast();
        });

        // Handled, so the key press still says why nothing came back.
        expect(handled).toBe(true);
        expect(setRawMarkdown).not.toHaveBeenCalled();
        expect(saveFile).not.toHaveBeenCalled();
        expect(showToast).toHaveBeenLastCalledWith(UNDO_ERROR, 'error');
        showToast.mockClear();

        let again = true;
        act(() => {
          again = result.current.slot.undoLast();
        });
        expect(again).toBe(false);
        expect(showToast).not.toHaveBeenCalled();
      });

      it('leaves the delete alone while another file is open, and undoes it back on its own file', () => {
        const { result, rerender, params, setRawMarkdown, showToast, rawMarkdownRef } =
          setup(commentRaw);

        act(() => result.current.handleDelete('c1'));
        const afterDelete = rawMarkdownRef.current;
        showToast.mockClear();
        setRawMarkdown.mockClear();

        rawMarkdownRef.current = 'Other file';
        rerender({ ...params, activeFilePath: 'b.md', rawMarkdown: 'Other file' });
        expect(result.current.slot.available).toBeNull();
        let elsewhere = true;
        act(() => {
          elsewhere = result.current.slot.undoLast();
        });
        expect(elsewhere).toBe(false);
        expect(setRawMarkdown).not.toHaveBeenCalled();
        expect(showToast).not.toHaveBeenCalled();

        rawMarkdownRef.current = afterDelete;
        rerender({ ...params, activeFilePath: 'a.md', rawMarkdown: afterDelete });
        expect(result.current.slot.available?.what).toBe('delete');
        let back = false;
        act(() => {
          back = result.current.slot.undoLast();
        });
        expect(back).toBe(true);
        expect(setRawMarkdown).toHaveBeenCalledWith(commentRaw);
      });

      it('reports whether it is still the last change to its file', () => {
        const { result, rerender, params, rawMarkdownRef } = setup(commentRaw);

        act(() => result.current.handleDelete('c1'));
        const afterDelete = rawMarkdownRef.current;
        const offered = result.current.slot.available;
        expect(offered?.isCurrent?.()).toBe(true);

        rawMarkdownRef.current = `${afterDelete} edited elsewhere`;
        expect(offered?.isCurrent?.()).toBe(false);

        // Same text, but another file is open.
        rawMarkdownRef.current = afterDelete;
        rerender({ ...params, activeFilePath: 'b.md' });
        expect(offered?.isCurrent?.()).toBe(false);
      });

      it("the toast's Undo does nothing once the delete was undone another way", () => {
        const { result, setRawMarkdown, showToast } = setup(commentRaw);

        act(() => result.current.handleDelete('c1'));
        const toastUndo = undoAction(showToast);
        act(() => {
          result.current.slot.undoLast();
        });
        setRawMarkdown.mockClear();
        showToast.mockClear();

        act(() => toastUndo.onClick());

        expect(setRawMarkdown).not.toHaveBeenCalled();
        expect(showToast).not.toHaveBeenCalled();
      });

      it("there is nothing left to undo after the toast's Undo", () => {
        const { result, setRawMarkdown, showToast } = setup(commentRaw);

        act(() => result.current.handleDelete('c1'));
        act(() => undoAction(showToast).onClick());
        setRawMarkdown.mockClear();

        let handled = true;
        act(() => {
          handled = result.current.slot.undoLast();
        });

        expect(handled).toBe(false);
        expect(setRawMarkdown).not.toHaveBeenCalled();
      });
    });

    it('bulk Delete all stays toast-free', () => {
      const { result, showToast } = setup(commentRaw);

      act(() => result.current.handleBulkDelete());

      expect(showToast).not.toHaveBeenCalled();
    });
  });

  // -----------------------------------------------------------------------
  // 10. handleResolve / handleUnresolve
  // -----------------------------------------------------------------------
  describe('handleResolve and handleUnresolve', () => {
    it('handleResolve calls setRawMarkdown and saveFile with resolved content', () => {
      const setRawMarkdown = vi.fn();
      const saveFile = vi.fn();
      const raw = `Text ${makeComment({ id: 'c1', anchor: 'Text', status: 'open' })}`;
      const rawMarkdownRef = { current: raw };
      const params = defaultParams({
        rawMarkdown: raw,
        rawMarkdownRef: rawMarkdownRef as unknown as UseCommentsParams['rawMarkdownRef'],
        setRawMarkdown,
        saveFile,
        enableResolve: true,
      });
      const { result } = renderHook(() => useComments(params));

      act(() => result.current.handleResolve('c1'));

      expect(setRawMarkdown).toHaveBeenCalledTimes(1);
      expect(saveFile).toHaveBeenCalledTimes(1);
      const savedContent = setRawMarkdown.mock.calls[0][0] as string;
      expect(savedContent).toContain('"status":"resolved"');
    });

    it('handleUnresolve calls setRawMarkdown and saveFile with unresolve content', () => {
      const setRawMarkdown = vi.fn();
      const saveFile = vi.fn();
      const raw = `Text ${makeComment({ id: 'c1', anchor: 'Text', status: 'resolved' })}`;
      const rawMarkdownRef = { current: raw };
      const params = defaultParams({
        rawMarkdown: raw,
        rawMarkdownRef: rawMarkdownRef as unknown as UseCommentsParams['rawMarkdownRef'],
        setRawMarkdown,
        saveFile,
        enableResolve: true,
      });
      const { result } = renderHook(() => useComments(params));

      act(() => result.current.handleUnresolve('c1'));

      expect(setRawMarkdown).toHaveBeenCalledTimes(1);
      expect(saveFile).toHaveBeenCalledTimes(1);
      const savedContent = setRawMarkdown.mock.calls[0][0] as string;
      expect(savedContent).toContain('"status":"open"');
    });
  });

  // -----------------------------------------------------------------------
  // 11. handleBulkDelete — calls removeAllComments
  // -----------------------------------------------------------------------
  describe('handleBulkDelete', () => {
    it('removes all comments from the markdown', () => {
      const setRawMarkdown = vi.fn();
      const saveFile = vi.fn();
      const raw = rawWithComments(
        { before: 'A ', marker: makeComment({ id: 'c1', anchor: 'A' }), after: '' },
        { before: ' B ', marker: makeComment({ id: 'c2', anchor: 'B' }), after: '' },
      );
      const rawMarkdownRef = { current: raw };
      const params = defaultParams({
        rawMarkdown: raw,
        rawMarkdownRef: rawMarkdownRef as unknown as UseCommentsParams['rawMarkdownRef'],
        setRawMarkdown,
        saveFile,
      });
      const { result } = renderHook(() => useComments(params));

      act(() => result.current.handleBulkDelete());

      expect(setRawMarkdown).toHaveBeenCalledTimes(1);
      expect(saveFile).toHaveBeenCalledTimes(1);
      const savedContent = setRawMarkdown.mock.calls[0][0] as string;
      expect(savedContent).not.toContain('@comment');
    });
  });

  // -----------------------------------------------------------------------
  // 12. missingAnchors — detects comments whose anchor is not in clean markdown
  // -----------------------------------------------------------------------
  describe('missingAnchors', () => {
    it('detects comments whose anchor text does not appear in clean markdown', () => {
      // Anchor is "missing text" but clean markdown won't contain it
      const raw = `Real content ${makeComment({ id: 'c1', anchor: 'missing text', status: 'open' })}here`;
      const params = defaultParams({ rawMarkdown: raw });
      const { result } = renderHook(() => useComments(params));

      expect(result.current.missingAnchors.has('c1')).toBe(true);
    });

    it('does not flag comments whose anchor text is present', () => {
      const raw = `Hello ${makeComment({ id: 'c1', anchor: 'Hello' })}world`;
      const params = defaultParams({ rawMarkdown: raw });
      const { result } = renderHook(() => useComments(params));

      expect(result.current.missingAnchors.has('c1')).toBe(false);
    });

    it('does not flag resolved comments as missing', () => {
      const raw = `Real content ${makeComment({ id: 'c1', anchor: 'missing text', status: 'resolved' })}here`;
      const params = defaultParams({ rawMarkdown: raw, enableResolve: true });
      const { result } = renderHook(() => useComments(params));

      expect(result.current.missingAnchors.has('c1')).toBe(false);
    });
  });

  // -----------------------------------------------------------------------
  // 13. newOrphanIds — transition signal for ids that became orphaned
  // -----------------------------------------------------------------------
  describe('newOrphanIds', () => {
    it('is empty on first render', () => {
      const raw = `Real ${makeComment({ id: 'gone', anchor: 'absent', status: 'open' })}tail`;
      const params = defaultParams({ rawMarkdown: raw });
      const { result } = renderHook(() => useComments(params));
      expect(Array.from(result.current.newOrphanIds)).toEqual([]);
    });

    it('reflects the last missingAnchors transition and keeps identity stable across unchanged re-renders', () => {
      // Start: anchor present (no orphans).
      const rawOk = `Hello ${makeComment({ id: 'c1', anchor: 'Hello' })}world`;
      const params = defaultParams({ rawMarkdown: rawOk });
      const { result, rerender } = renderHook((p: UseCommentsParams) => useComments(p), {
        initialProps: params,
      });
      expect(Array.from(result.current.newOrphanIds)).toEqual([]);
      const initialRef = result.current.newOrphanIds;

      // Rewrite removes the anchor — transition.
      const rawGone = `Greetings ${makeComment({ id: 'c1', anchor: 'Hello' })}world`;
      rerender(defaultParams({ rawMarkdown: rawGone }));
      expect(Array.from(result.current.newOrphanIds)).toEqual(['c1']);
      const afterTransitionRef = result.current.newOrphanIds;
      expect(afterTransitionRef).not.toBe(initialRef);

      // Re-render with the same content — reference must be preserved so downstream
      // effects (e.g. a debounced toast) don't re-run and cancel their timers.
      rerender(defaultParams({ rawMarkdown: rawGone }));
      expect(result.current.newOrphanIds).toBe(afterTransitionRef);
    });
  });

  // -----------------------------------------------------------------------
  // Additional CRUD operations
  // -----------------------------------------------------------------------
  describe('handleEdit', () => {
    it('calls setRawMarkdown and saveFile with edited comment text', () => {
      const setRawMarkdown = vi.fn();
      const saveFile = vi.fn();
      const raw = `Hello ${makeComment({ id: 'c1', anchor: 'Hello', text: 'old note' })}world`;
      const rawMarkdownRef = { current: raw };
      const params = defaultParams({
        rawMarkdown: raw,
        rawMarkdownRef: rawMarkdownRef as unknown as UseCommentsParams['rawMarkdownRef'],
        setRawMarkdown,
        saveFile,
      });
      const { result } = renderHook(() => useComments(params));

      act(() => result.current.handleEdit('c1', 'new note'));

      expect(setRawMarkdown).toHaveBeenCalledTimes(1);
      const savedContent = setRawMarkdown.mock.calls[0][0] as string;
      expect(savedContent).toContain('new note');
      expect(savedContent).not.toContain('old note');
    });
  });

  describe('handleReply', () => {
    it('calls setRawMarkdown and saveFile with reply added', () => {
      const setRawMarkdown = vi.fn();
      const saveFile = vi.fn();
      const raw = `Hello ${makeComment({ id: 'c1', anchor: 'Hello', text: 'note' })}world`;
      const rawMarkdownRef = { current: raw };
      const params = defaultParams({
        rawMarkdown: raw,
        rawMarkdownRef: rawMarkdownRef as unknown as UseCommentsParams['rawMarkdownRef'],
        setRawMarkdown,
        saveFile,
        author: 'Replier',
      });
      const { result } = renderHook(() => useComments(params));

      act(() => result.current.handleReply('c1', 'reply text'));

      expect(setRawMarkdown).toHaveBeenCalledTimes(1);
      const savedContent = setRawMarkdown.mock.calls[0][0] as string;
      expect(savedContent).toContain('reply text');
      expect(savedContent).toContain('Replier');
      expect(savedContent).toContain('"replies"');
    });
  });

  describe('handleBulkResolve', () => {
    it('resolves all comments', () => {
      const setRawMarkdown = vi.fn();
      const saveFile = vi.fn();
      const raw = rawWithComments(
        { before: 'A ', marker: makeComment({ id: 'c1', anchor: 'A', status: 'open' }), after: '' },
        {
          before: ' B ',
          marker: makeComment({ id: 'c2', anchor: 'B', status: 'open' }),
          after: '',
        },
      );
      const rawMarkdownRef = { current: raw };
      const params = defaultParams({
        rawMarkdown: raw,
        rawMarkdownRef: rawMarkdownRef as unknown as UseCommentsParams['rawMarkdownRef'],
        setRawMarkdown,
        saveFile,
        enableResolve: true,
      });
      const { result } = renderHook(() => useComments(params));

      act(() => result.current.handleBulkResolve());

      expect(setRawMarkdown).toHaveBeenCalledTimes(1);
      const savedContent = setRawMarkdown.mock.calls[0][0] as string;
      expect(savedContent).toContain('"status":"resolved"');
      // Both should be resolved
      const matches = savedContent.match(/"status":"resolved"/g);
      expect(matches).toHaveLength(2);
    });
  });

  describe('handleBulkDeleteResolved', () => {
    it('removes only resolved comments', () => {
      const setRawMarkdown = vi.fn();
      const saveFile = vi.fn();
      const raw = rawWithComments(
        { before: 'A ', marker: makeComment({ id: 'c1', anchor: 'A', status: 'open' }), after: '' },
        {
          before: ' B ',
          marker: makeComment({ id: 'c2', anchor: 'B', status: 'resolved' }),
          after: '',
        },
      );
      const rawMarkdownRef = { current: raw };
      const params = defaultParams({
        rawMarkdown: raw,
        rawMarkdownRef: rawMarkdownRef as unknown as UseCommentsParams['rawMarkdownRef'],
        setRawMarkdown,
        saveFile,
        enableResolve: true,
      });
      const { result } = renderHook(() => useComments(params));

      act(() => result.current.handleBulkDeleteResolved());

      expect(setRawMarkdown).toHaveBeenCalledTimes(1);
      const savedContent = setRawMarkdown.mock.calls[0][0] as string;
      // c1 (open) should remain
      expect(savedContent).toContain('"id":"c1"');
      // c2 (resolved) should be removed
      expect(savedContent).not.toContain('"id":"c2"');
    });
  });

  describe('handleHighlightClick', () => {
    it('sets activeCommentId', () => {
      const raw = `Hello ${makeComment({ id: 'c1', anchor: 'Hello' })}world`;
      const params = defaultParams({ rawMarkdown: raw });
      const { result } = renderHook(() => useComments(params));

      act(() => result.current.handleHighlightClick('c1'));
      expect(result.current.activeCommentId).toBe('c1');
    });
  });

  describe('handleSidebarActivate', () => {
    it('sets activeCommentId and scrolls both viewers', () => {
      const viewerRef = {
        current: { scrollToComment: vi.fn() },
      } as unknown as UseCommentsParams['viewerRef'];
      const rawViewRef = {
        current: { scrollToComment: vi.fn() },
      } as unknown as UseCommentsParams['rawViewRef'];
      const raw = `Hello ${makeComment({ id: 'c1', anchor: 'Hello' })}world`;
      const params = defaultParams({ rawMarkdown: raw, viewerRef, rawViewRef });
      const { result } = renderHook(() => useComments(params));

      act(() => result.current.handleSidebarActivate('c1'));

      expect(result.current.activeCommentId).toBe('c1');
      expect(viewerRef.current!.scrollToComment).toHaveBeenCalledWith('c1');
      expect(rawViewRef.current!.scrollToComment).toHaveBeenCalledWith('c1');
    });

    it('still scrolls the raw and rendered views when editMode is true (raw view showing)', () => {
      // A tab's editMode flag can be true while the raw view is what is
      // actually mounted (switching to raw never clears it), so navigation
      // must not go dark just because editMode says "live editor".
      const viewerRef = {
        current: { scrollToComment: vi.fn() },
      } as unknown as UseCommentsParams['viewerRef'];
      const rawViewRef = {
        current: { scrollToComment: vi.fn() },
      } as unknown as UseCommentsParams['rawViewRef'];
      const liveEditorRef = {
        current: null,
      } as unknown as UseCommentsParams['liveEditorRef'];
      const raw = `Hello ${makeComment({ id: 'c1', anchor: 'Hello' })}world`;
      const params = defaultParams({
        rawMarkdown: raw,
        viewerRef,
        rawViewRef,
        liveEditorRef,
        editMode: true,
      });
      const { result } = renderHook(() => useComments(params));

      act(() => result.current.handleSidebarActivate('c1'));

      expect(result.current.activeCommentId).toBe('c1');
      expect(viewerRef.current!.scrollToComment).toHaveBeenCalledWith('c1');
      expect(rawViewRef.current!.scrollToComment).toHaveBeenCalledWith('c1');
    });
  });

  // -----------------------------------------------------------------------
  // updateAndSave — synchronous ref update for back-to-back mutations
  // -----------------------------------------------------------------------
  describe('back-to-back mutations', () => {
    it('second mutation sees the first mutation via rawMarkdownRef', () => {
      const setRawMarkdown = vi.fn();
      const saveFile = vi.fn();
      const raw = `Hello ${makeComment({ id: 'c1', anchor: 'Hello', status: 'open' })}${makeComment({ id: 'c2', anchor: 'Hello', status: 'open' })}world`;
      const rawMarkdownRef = { current: raw };
      const params = defaultParams({
        rawMarkdown: raw,
        rawMarkdownRef: rawMarkdownRef as unknown as UseCommentsParams['rawMarkdownRef'],
        setRawMarkdown,
        saveFile,
        enableResolve: true,
      });
      const { result } = renderHook(() => useComments(params));

      // Resolve c1, then immediately delete c2 in the same synchronous block.
      // Without the ref fix, handleDelete would read the pre-resolve rawMarkdownRef
      // and the resolve would be lost.
      act(() => {
        result.current.handleResolve('c1');
        result.current.handleDelete('c2');
      });

      expect(setRawMarkdown).toHaveBeenCalledTimes(2);
      expect(saveFile).toHaveBeenCalledTimes(2);

      // The second call should contain the resolve from the first call
      const secondContent = setRawMarkdown.mock.calls[1][0] as string;
      // c1 should be resolved (still present with status resolved)
      expect(secondContent).toContain('"id":"c1"');
      expect(secondContent).toContain('"status":"resolved"');
      // c2 should be deleted
      expect(secondContent).not.toContain('"id":"c2"');

      // rawMarkdownRef should reflect the final state
      expect(rawMarkdownRef.current).toBe(secondContent);
    });
  });

  describe('navigation with no comments', () => {
    it('handleJumpToNext does nothing with no comments', () => {
      const params = defaultParams({ rawMarkdown: 'No comments here' });
      const { result } = renderHook(() => useComments(params));

      act(() => result.current.handleJumpToNext());
      expect(result.current.activeCommentId).toBeNull();
    });

    it('handleJumpToPrev does nothing with no comments', () => {
      const params = defaultParams({ rawMarkdown: 'No comments here' });
      const { result } = renderHook(() => useComments(params));

      act(() => result.current.handleJumpToPrev());
      expect(result.current.activeCommentId).toBeNull();
    });
  });

  describe('handleReanchorToSelection', () => {
    it('calls moveComment and writes the updated raw markdown', () => {
      const setRawMarkdown = vi.fn();
      const saveFile = vi.fn();
      const raw = `Hello ${makeComment({ id: 'c1', anchor: 'missing text', status: 'open' })}new anchor here`;
      const rawMarkdownRef = { current: raw };
      const params = defaultParams({
        rawMarkdown: raw,
        rawMarkdownRef: rawMarkdownRef as unknown as UseCommentsParams['rawMarkdownRef'],
        setRawMarkdown,
        saveFile,
      });
      const { result } = renderHook(() => useComments(params));

      act(() => result.current.handleReanchorToSelection('c1', 'new anchor', undefined));

      expect(setRawMarkdown).toHaveBeenCalledTimes(1);
      const saved = setRawMarkdown.mock.calls[0][0] as string;
      expect(saved).toContain('"anchor":"new anchor"');
    });

    it('is a no-op when the new anchor is not present', () => {
      const setRawMarkdown = vi.fn();
      const saveFile = vi.fn();
      const raw = `Hello ${makeComment({ id: 'c1', anchor: 'missing', status: 'open' })}world`;
      const rawMarkdownRef = { current: raw };
      const params = defaultParams({
        rawMarkdown: raw,
        rawMarkdownRef: rawMarkdownRef as unknown as UseCommentsParams['rawMarkdownRef'],
        setRawMarkdown,
        saveFile,
      });
      const { result } = renderHook(() => useComments(params));

      act(() => result.current.handleReanchorToSelection('c1', 'not in doc', undefined));

      const saved = setRawMarkdown.mock.calls[0][0] as string;
      expect(saved).toContain('"anchor":"missing"');
    });
  });
});

describe('focusRequestActivates', () => {
  it('does not activate or scroll for a creation or a card post', () => {
    expect(focusRequestActivates('creation')).toBe(false);
    expect(focusRequestActivates('card-post')).toBe(false);
  });

  it('still activates for jumps, reveals and highlights', () => {
    for (const o of ['jump', 'reveal', 'highlight'] as const) {
      expect(focusRequestActivates(o)).toBe(true);
    }
  });
});
