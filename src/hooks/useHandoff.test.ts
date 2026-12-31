// @vitest-environment jsdom

import { describe, it, expect, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useHandoff, type PreparedSend, type SaveState, type UseHandoffParams } from './useHandoff';

function setup(overrides: Partial<UseHandoffParams> = {}) {
  const params: UseHandoffParams = {
    activeFilePath: '/a.md',
    rawMarkdownRef: { current: 'active at click' },
    tabs: [
      { filePath: '/a.md', rawMarkdown: 'stale tab copy of a' },
      { filePath: '/b.md', rawMarkdown: 'b at click' },
    ],
    getSaveState: () => 'saved',
    whenSaved: () => Promise.resolve(true),
    copyAgentPrompt: vi.fn(() => Promise.resolve(true)),
    captureReferences: vi.fn(),
    seedReference: vi.fn(),
    showToast: vi.fn(),
    ...overrides,
  };
  const { result } = renderHook(() => useHandoff(params));
  return { params, result };
}

describe('useHandoff', () => {
  it('records the handed-off files as they were at the click, after the copy succeeds', async () => {
    let finishCopy: (ok: boolean) => void = () => {};
    const copyAgentPrompt = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          finishCopy = resolve;
        }),
    );
    const { params, result } = setup({ copyAgentPrompt });

    let pending: Promise<boolean> = Promise.resolve(false);
    act(() => {
      pending = result.current.handOff(['/a.md', '/b.md']);
    });
    await vi.waitFor(() => expect(copyAgentPrompt).toHaveBeenCalled());
    // Nothing is recorded while the clipboard write is still out.
    expect(params.captureReferences).not.toHaveBeenCalled();

    // An edit that lands while the copy is pending is not what was handed off.
    params.rawMarkdownRef.current = 'typed after the click';
    await act(async () => {
      finishCopy(true);
      await pending;
    });

    expect(copyAgentPrompt).toHaveBeenCalledWith(['/a.md', '/b.md']);
    expect(params.captureReferences).toHaveBeenCalledWith(
      new Map([
        ['/a.md', 'active at click'],
        ['/b.md', 'b at click'],
      ]),
      'handoff',
    );
  });

  it("sends edit mode's debounced keystrokes first and starts the copy while their save is out", async () => {
    // The keystrokes are not queued until the flush; once they are, the file
    // reads as saving until they land. The copy has to start inside the
    // click (Safari), with the save's outcome handed to it to wait on.
    let queued = false;
    let isLanded = false;
    let land!: () => void;
    const landed = new Promise<void>((r) => (land = r));
    const flushPendingEdits = vi.fn(() => {
      queued = true;
    });
    const getSaveState = (): SaveState => (queued && !isLanded ? 'saving' : 'saved');
    const whenSaved = vi.fn(() =>
      landed.then(() => {
        isLanded = true;
        return true;
      }),
    );
    const copyAgentPrompt = vi.fn((_paths: string[], ready?: Promise<boolean>) =>
      ready ? ready : Promise.resolve(true),
    );
    const { params, result } = setup({
      flushPendingEdits,
      getSaveState,
      whenSaved,
      copyAgentPrompt,
    });

    let pending: Promise<boolean> = Promise.resolve(false);
    act(() => {
      pending = result.current.handOff(['/a.md']);
    });
    expect(flushPendingEdits).toHaveBeenCalled();
    // Started before the save landed, with a promise to wait on.
    expect(copyAgentPrompt).toHaveBeenCalledWith(['/a.md'], expect.any(Promise));
    await act(async () => {
      land();
      await pending;
    });
    expect(params.captureReferences).toHaveBeenCalled();
  });

  it('leaves every reference alone when the copy fails', async () => {
    const { params, result } = setup({ copyAgentPrompt: vi.fn(() => Promise.resolve(false)) });

    await act(() => result.current.handOff(['/a.md']));

    expect(params.captureReferences).not.toHaveBeenCalled();
  });

  it('does not move the active tab reference when the picker left it out', async () => {
    const { params, result } = setup();

    await act(() => result.current.handOff(['/b.md']));

    expect(params.captureReferences).toHaveBeenCalledWith(
      new Map([['/b.md', 'b at click']]),
      'handoff',
    );
  });

  describe('prepareSend', () => {
    const comment = (id: string, text = 'Too soon?') =>
      `<!-- @comment${JSON.stringify({ id, anchor: 'Ship', text, author: 'Dana', timestamp: 't' })} -->Ship it.`;
    const prepare = async (
      result: ReturnType<typeof setup>['result'],
      paths: string[],
    ): Promise<PreparedSend> => {
      let prepared!: PreparedSend;
      await act(async () => {
        prepared = await result.current.prepareSend(paths);
      });
      return prepared;
    };

    // The Send's response can arrive after the reviewer switched tabs, when the
    // shared active-text ref holds another file. The text is read at the click.
    it("reads a banner Send's files at the click and records only the session files", async () => {
      const { params, result } = setup();

      const prepared = await prepare(result, ['/a.md', '/b.md', '/not-open.md']);
      expect(prepared.unsaved).toEqual([]);
      params.rawMarkdownRef.current = 'another tab now active';
      act(() => prepared.commit(['c1']));

      expect(params.captureReferences).toHaveBeenCalledWith(
        new Map([
          ['/a.md', 'active at click'],
          ['/b.md', 'b at click'],
        ]),
        'handoff',
      );
    });

    it('remembers the comments a send gave the agent', async () => {
      const giveHandedOff = vi.fn();
      const { params, result } = setup({
        giveHandedOff,
        rawMarkdownRef: { current: `${comment('c1')}\n\n${comment('c2')}` },
      });

      const prepared = await prepare(result, ['/a.md', '/b.md', '/not-open.md']);
      expect(prepared.onDisk.get('/a.md')?.map((c) => c.id)).toEqual(['c1', 'c2']);
      act(() => prepared.commit(['c2']));

      const [c1, c2] = ['c1', 'c2'].map((id) => expect.objectContaining({ id }));
      expect(giveHandedOff.mock.calls).toEqual([
        [[{ path: '/a.md', comments: [c2], inFile: [c1, c2], byReview: true }]],
      ]);
      expect(params.captureReferences).toHaveBeenCalledTimes(1);

      // Queued, they have not reached it yet.
      act(() => prepared.commit(['c1'], true));
      expect(giveHandedOff).toHaveBeenCalledTimes(1);
      expect(params.captureReferences).toHaveBeenCalledTimes(2);
    });

    it('keeps the references there are for one comment sent by itself', async () => {
      const { params, result } = setup({
        getSaveState: (path) => (path === '/b.md' ? 'failed' : 'saved'),
      });
      const prepared = await prepare(result, ['/a.md', '/b.md']);
      act(() => prepared.commit(['c1'], false, { keepReferences: true }));
      expect(params.captureReferences).not.toHaveBeenCalled();
      expect(vi.mocked(params.seedReference).mock.calls).toEqual([
        [
          '/a.md',
          { content: 'active at click', capturedAt: expect.any(Number), origin: 'handoff' },
        ],
      ]);
    });

    it('leaves out a comment deleted while the save was out', async () => {
      const { result } = setup({
        rawMarkdownRef: { current: `${comment('kept', 'at click')}\n\n${comment('gone')}` },
        diskTextOf: (path) => (path === '/a.md' ? comment('kept', 'reworded since') : undefined),
      });
      const prepared = await prepare(result, ['/a.md']);
      expect(prepared.onDisk.get('/a.md')).toEqual([
        expect.objectContaining({ id: 'kept', text: 'at click' }),
      ]);
    });

    it('names a session file that failed to save, and what of it the agent will find', async () => {
      const giveHandedOff = vi.fn();
      const { params, result } = setup({
        giveHandedOff,
        rawMarkdownRef: { current: `${comment('kept', 'edited since')}\n\n${comment('new')}` },
        getSaveState: (path) => (path === '/a.md' ? 'failed' : 'saved'),
        diskTextOf: (path) => (path === '/a.md' ? comment('kept', 'as saved') : undefined),
      });

      const prepared = await prepare(result, ['/b.md', '/a.md']);
      expect(prepared.unsaved).toEqual(['/a.md']);
      // Each caller says it its own way: a toast, or a question.
      expect(params.showToast).not.toHaveBeenCalled();
      const asSaved = expect.objectContaining({ id: 'kept', text: 'as saved' });
      expect(prepared.onDisk.get('/a.md')).toEqual([asSaved]);

      act(() => prepared.commit(['kept']));
      // Given as the agent will read it, so the edited text still counts as new.
      expect(giveHandedOff.mock.calls[0][0]).toEqual([
        { path: '/a.md', comments: [asSaved], inFile: [asSaved], byReview: true },
      ]);
      // The diff must not start from text the agent never had.
      expect(params.captureReferences).toHaveBeenCalledWith(
        new Map([['/b.md', 'b at click']]),
        'handoff',
      );
    });
  });

  it('names a deleted file of a review, and gives nothing in it to the agent', async () => {
    const giveHandedOff = vi.fn();
    const at = '2026-01-01T00:00:00.000Z';
    const one = `<!-- @comment{"id":"c1","anchor":"x","text":"t","author":"a","timestamp":"${at}"} -->x`;
    const { params, result } = setup({
      giveHandedOff,
      rawMarkdownRef: { current: one },
      isDeleted: (path) => path === '/a.md',
    });
    let prepared!: PreparedSend;
    await act(async () => {
      prepared = await result.current.prepareSend(['/a.md', '/b.md']);
    });
    expect(prepared.deleted).toEqual(['/a.md']);
    expect(prepared.unsaved).toEqual([]);
    expect(prepared.onDisk.get('/a.md')).toEqual([]);
    act(() => prepared.commit(['c1']));
    expect(giveHandedOff).toHaveBeenCalledWith([]);
    expect(params.captureReferences).toHaveBeenCalledWith(
      new Map([['/b.md', 'b at click']]),
      'handoff',
    );
  });

  it('waits for a save only as long as it is told to, and then counts it as failed', async () => {
    vi.useFakeTimers();
    try {
      const states = new Map<string, SaveState>([
        ['/a.md', 'saving'],
        ['/b.md', 'saving'],
      ]);
      const never = new Promise<boolean>(() => {});
      const { result } = setup({
        getSaveState: (path) => states.get(path) ?? 'saved',
        whenSaved: () => never,
      });
      const seen: (readonly string[])[] = [];
      const ask = (atMostMs?: number) =>
        void result.current
          .prepareSend(['/a.md', '/b.md'], atMostMs)
          .then(({ unsaved }) => seen.push(unsaved));
      ask();
      ask(3_000);
      await vi.advanceTimersByTimeAsync(2_000);
      states.set('/b.md', 'saved');
      expect(seen).toEqual([]);
      await vi.advanceTimersByTimeAsync(60_000);
      // A send has no limit: it would go out without the reader's changes.
      expect(seen).toEqual([['/a.md']]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('names every file of a review that failed to save', async () => {
    const { result } = setup({ getSaveState: () => 'failed' });
    let prepared!: PreparedSend;
    await act(async () => {
      prepared = await result.current.prepareSend(['/a.md', '/b.md']);
    });
    expect(prepared.unsaved).toEqual(['/a.md', '/b.md']);
  });

  describe('unsaved comments', () => {
    // Safari refuses a clipboard write that begins after an await (#226), so
    // the copy starts at the click and is handed the save to wait on.
    function savingB() {
      const states = new Map<string, SaveState>([['/b.md', 'saving']]);
      let settleSave: (outcome: SaveState) => void = () => {};
      const whenSaved = vi.fn((path: string) =>
        path !== '/b.md'
          ? Promise.resolve(true)
          : new Promise<boolean>((resolve) => {
              settleSave = (outcome) => {
                states.set('/b.md', outcome);
                resolve(true);
              };
            }),
      );
      // Stands in for the clipboard: copies only once `ready` says so.
      const copyAgentPrompt = vi.fn(async (_paths: string[], ready?: Promise<boolean>) =>
        ready ? await ready : true,
      );
      return {
        settleSave: (outcome: SaveState) => settleSave(outcome),
        overrides: {
          getSaveState: (path: string) => states.get(path) ?? 'saved',
          whenSaved,
          copyAgentPrompt,
        },
      };
    }

    it('starts the copy at the click and lets it land once the write is out', async () => {
      const saving = savingB();
      const { params, result } = setup(saving.overrides);

      let pending: Promise<boolean> = Promise.resolve(false);
      act(() => {
        pending = result.current.handOff(['/a.md', '/b.md']);
      });
      expect(params.whenSaved).toHaveBeenCalled();
      // Called within the click, before the save has landed.
      expect(params.copyAgentPrompt).toHaveBeenCalledWith(['/a.md', '/b.md'], expect.any(Promise));
      expect(params.captureReferences).not.toHaveBeenCalled();

      let handedOff: boolean | undefined;
      await act(async () => {
        saving.settleSave('saved');
        handedOff = await pending;
      });
      expect(handedOff).toBe(true);
      expect(params.captureReferences).toHaveBeenCalled();
      expect(params.showToast).not.toHaveBeenCalled();
    });

    it.each([
      // They came back as drafts, say: the app says so itself.
      ["the agent's version got in first", false, ['/a.md', '/b.md'], '', []],
      [
        'the file was closed meanwhile',
        true,
        ['/a.md'],
        'b.md was closed or deleted before it saved, so nothing was sent.',
        [['b.md was closed or deleted before it saved, so nothing was sent.', 'error']],
      ],
    ])('sends nothing when %s', async (_why, isWhole, left, stopped, toasts) => {
      let states = new Map<string, SaveState>();
      let there: string[] = [];
      const { params, result } = setup({
        getSaveState: (path) => states.get(path) ?? 'saved',
        diskTextOf: (path) => (there.includes(path) ? 'text' : undefined),
        whenSaved: async (path) => {
          if (path !== '/b.md') return true;
          states = new Map();
          there = left;
          return isWhole;
        },
        copyAgentPrompt: vi.fn(
          async (_paths: string[], ready?: Promise<boolean>) => !!(await ready),
        ),
      });
      const saving = () => {
        states = new Map([['/b.md', 'saving']]);
        there = ['/a.md', '/b.md'];
      };
      saving();
      expect(await act(() => result.current.handOff(['/a.md', '/b.md']))).toBe(false);
      expect(params.captureReferences).not.toHaveBeenCalled();
      expect(vi.mocked(params.showToast).mock.calls).toEqual(toasts);

      saving();
      const prepared = await act(() => result.current.prepareSend(['/a.md', '/b.md']));
      expect(prepared).toMatchObject({ unsaved: [], stopped });
      // The caller says it.
      expect(params.showToast).toHaveBeenCalledTimes(toasts.length);
    });

    it('goes by how each file ended, not by what is true once the last one has', async () => {
      const states = new Map<string, SaveState>([['/b.md', 'saving']]);
      let there = ['/a.md', '/b.md'];
      let land!: () => void;
      const { result } = setup({
        getSaveState: (path) => states.get(path) ?? 'saved',
        diskTextOf: (path) => (there.includes(path) ? 'text' : undefined),
        whenSaved: (path) =>
          path === '/b.md'
            ? new Promise((resolve) => (land = () => resolve(true)))
            : Promise.resolve(true),
      });
      const pending = result.current.prepareSend(['/a.md', '/b.md']);
      await Promise.resolve();
      // Had saved: closing it loses nothing.
      there = ['/b.md'];
      states.clear();
      land();
      expect(await pending).toMatchObject({ unsaved: [], stopped: undefined });
    });

    it('lets the others go when one turns out to be deleted while a save is out', async () => {
      let isSaving = true;
      let land!: () => void;
      const landed = new Promise<boolean>((resolve) => (land = () => resolve(true)));
      const { result } = setup({
        getSaveState: (path) => (path === '/b.md' && isSaving ? 'saving' : 'saved'),
        diskTextOf: (path) => (path === '/b.md' || isSaving ? 'text' : undefined),
        isDeleted: (path) => path === '/a.md' && !isSaving,
        whenSaved: () => landed,
      });
      const pending = result.current.prepareSend(['/a.md', '/b.md']);
      await Promise.resolve();
      isSaving = false;
      land();
      expect(await pending).toMatchObject({ deleted: ['/a.md'], unsaved: [], stopped: undefined });
    });

    it('knows what was left out of one file when it gives up on another', async () => {
      vi.useFakeTimers();
      try {
        const { result } = setup({
          getSaveState: (path) => (path === '/b.md' ? 'saving' : 'saved'),
          whenSaved: (path) =>
            path === '/b.md' ? new Promise<boolean>(() => {}) : Promise.resolve(false),
        });
        const pending = result.current.prepareSend(['/a.md', '/b.md'], 3_000);
        await vi.advanceTimersByTimeAsync(3_000);
        expect(await pending).toMatchObject({ unsaved: ['/b.md'], stopped: '' });
      } finally {
        vi.useRealTimers();
      }
    });

    it('says nothing over the notice of what was left out when another file fails', async () => {
      let states = new Map<string, SaveState>([['/b.md', 'saving']]);
      const { params, result } = setup({
        getSaveState: (path) => states.get(path) ?? 'saved',
        whenSaved: async (path) => {
          states = new Map([['/b.md', 'failed']]);
          return path === '/b.md';
        },
      });
      expect(await result.current.ensureSaved(['/a.md', '/b.md'])).toBe(false);
      expect(params.showToast).not.toHaveBeenCalled();
    });

    it('hands nothing off when the write still out then fails', async () => {
      const saving = savingB();
      const { params, result } = setup(saving.overrides);

      let pending: Promise<boolean> = Promise.resolve(true);
      act(() => {
        pending = result.current.handOff(['/a.md', '/b.md']);
      });
      let handedOff: boolean | undefined;
      await act(async () => {
        saving.settleSave('failed');
        handedOff = await pending;
      });

      expect(handedOff).toBe(false);
      expect(params.captureReferences).not.toHaveBeenCalled();
      expect(params.showToast).toHaveBeenCalledTimes(1);
      expect(params.showToast).toHaveBeenCalledWith(
        expect.stringMatching(/b\.md didn't save/),
        'error',
      );
    });

    it('refuses when a handed-off file was deleted, saved or not', async () => {
      for (const state of ['saved', 'failed'] as const) {
        const { params, result } = setup({
          getSaveState: (path) => (path === '/b.md' ? state : 'saved'),
          isDeleted: (path) => path === '/b.md',
        });
        let handedOff: boolean | undefined;
        await act(async () => {
          handedOff = await result.current.handOff(['/a.md', '/b.md']);
        });
        expect(handedOff).toBe(false);
        expect(params.copyAgentPrompt).not.toHaveBeenCalled();
        expect(params.showToast).toHaveBeenCalledWith(
          "b.md was deleted, so an agent can't read it.",
          'error',
        );
      }
    });

    it('refuses when a handed-off file failed to save', async () => {
      const { params, result } = setup({
        getSaveState: (path) => (path === '/b.md' ? 'failed' : 'saved'),
      });

      let handedOff: boolean | undefined;
      await act(async () => {
        handedOff = await result.current.handOff(['/a.md', '/b.md']);
      });

      expect(handedOff).toBe(false);
      expect(params.copyAgentPrompt).not.toHaveBeenCalled();
      expect(params.captureReferences).not.toHaveBeenCalled();
      expect(params.showToast).toHaveBeenCalledWith(
        expect.stringMatching(/b\.md didn't save/),
        'error',
      );
    });

    it('waits only for the named files, not for a save stuck in another tab', async () => {
      const saving = savingB();
      const { params, result } = setup(saving.overrides);

      let ready: boolean | undefined;
      await act(async () => {
        ready = await result.current.ensureSaved(['/a.md']);
      });
      expect(ready).toBe(true);
      expect(params.whenSaved).not.toHaveBeenCalled();

      act(() => void result.current.ensureSaved(['/a.md', '/b.md']));
      expect(vi.mocked(params.whenSaved).mock.calls).toEqual([['/a.md'], ['/b.md']]);
    });

    it('ignores a save problem in a file that is not being handed off', async () => {
      const { params, result } = setup({
        getSaveState: (path) => (path === '/b.md' ? 'failed' : 'saved'),
      });

      await act(() => result.current.handOff(['/a.md']));

      expect(params.copyAgentPrompt).toHaveBeenCalled();
    });

    it('exposes the same check, toast included, for a critique send', async () => {
      const { params, result } = setup({
        getSaveState: (path) => (path === '/b.md' ? 'failed' : 'saved'),
      });

      expect(await result.current.ensureSaved(['/a.md'])).toBe(true);
      expect(await result.current.ensureSaved(['/a.md', '/b.md'])).toBe(false);
      expect(params.showToast).toHaveBeenCalledTimes(1);
    });
  });

  describe('drafts', () => {
    it('hands the draft count to the copy so its toast can note them', async () => {
      const draftCountFor = vi.fn(() => 2);
      const { params, result } = setup({ draftCountFor });
      await act(() => result.current.handOff(['/a.md', '/b.md']));
      expect(draftCountFor).toHaveBeenCalledWith(['/a.md', '/b.md']);
      expect(params.copyAgentPrompt).toHaveBeenCalledWith(['/a.md', '/b.md'], undefined, 2);
      // No toast of its own: it would replace the copy's confirmation.
      expect(params.showToast).not.toHaveBeenCalled();
    });

    it('copies with the usual arguments when there are no drafts', async () => {
      const { params, result } = setup({ draftCountFor: () => 0 });
      await act(() => result.current.handOff(['/a.md']));
      expect(params.copyAgentPrompt).toHaveBeenCalledWith(['/a.md']);
      expect(params.showToast).not.toHaveBeenCalled();
    });
  });
});
