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
    whenSaved: () => Promise.resolve(),
    copyAgentPrompt: vi.fn(() => Promise.resolve(true)),
    captureReferences: vi.fn(),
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
    const handedOffStub = (
      edits: Record<string, { before: string | null; after: string }> = {},
    ) => ({
      read: (path: string) =>
        path in edits ? { comments: {}, replies: [], edit: edits[path] } : undefined,
      give: vi.fn(),
      tellEdits: vi.fn(),
    });

    // The Send's response can arrive after the reviewer switched tabs, when the
    // shared active-text ref holds another file. The text is read at the click.
    it("reads a banner Send's files at the click and records only the session files", async () => {
      const { params, result } = setup();

      const prepared = await prepare(result, ['/a.md', '/b.md', '/not-open.md']);
      expect(prepared.unsaved).toBeNull();
      expect(prepared.isOnDisk('anything')).toBe(true);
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

    it('remembers the comments and edits a send gave the agent', async () => {
      const edit = { before: 'x', after: 'y' };
      const handedOff = handedOffStub({ '/b.md': edit });
      const { params, result } = setup({
        handedOff,
        rawMarkdownRef: { current: `${comment('c1')}\n\n${comment('c2')}` },
      });

      const prepared = await prepare(result, ['/a.md', '/b.md', '/not-open.md']);
      act(() => prepared.commit(['c2']));

      expect(handedOff.give).toHaveBeenCalledTimes(1);
      expect(handedOff.give.mock.calls[0][0]).toEqual([
        { path: '/a.md', edit: undefined, comments: [expect.objectContaining({ id: 'c2' })] },
        { path: '/b.md', edit, comments: [] },
      ]);
      expect(handedOff.tellEdits).not.toHaveBeenCalled();
      expect(params.captureReferences).toHaveBeenCalled();
    });

    it('with no comments sent, records only that the agent heard of the edits', async () => {
      const edit = { before: 'x', after: 'y' };
      const handedOff = handedOffStub({ '/a.md': edit });
      const { params, result } = setup({ handedOff });

      const prepared = await prepare(result, ['/a.md']);
      act(() => prepared.commit());

      expect(handedOff.tellEdits).toHaveBeenCalledWith([{ path: '/a.md', edit }]);
      expect(handedOff.give).not.toHaveBeenCalled();
      expect(params.captureReferences).not.toHaveBeenCalled();
    });

    it('names a session file that failed to save, and what of it the agent will find', async () => {
      const handedOff = handedOffStub();
      const { params, result } = setup({
        handedOff,
        rawMarkdownRef: { current: `${comment('kept', 'edited since')}\n\n${comment('new')}` },
        getSaveState: (path) => (path === '/a.md' ? 'failed' : 'saved'),
        diskTextOf: (path) => (path === '/a.md' ? comment('kept', 'as saved') : undefined),
      });

      const prepared = await prepare(result, ['/b.md', '/a.md']);
      expect(prepared.unsaved).toBe('/a.md');
      // Each caller says it its own way: a toast, or a question.
      expect(params.showToast).not.toHaveBeenCalled();
      expect(prepared.isOnDisk('kept')).toBe(true);
      expect(prepared.isOnDisk('new')).toBe(false);

      act(() => prepared.commit(['kept']));
      // Given as the agent will read it, so the edited text still counts as new.
      expect(handedOff.give.mock.calls[0][0]).toEqual([
        {
          path: '/a.md',
          edit: undefined,
          comments: [expect.objectContaining({ text: 'as saved' })],
        },
      ]);
      // The diff must not start from text the agent never had.
      expect(params.captureReferences).toHaveBeenCalledWith(
        new Map([['/b.md', 'b at click']]),
        'handoff',
      );
    });
  });

  describe('unsaved comments', () => {
    // Safari refuses a clipboard write that begins after an await (#226), so
    // the copy starts at the click and is handed the save to wait on.
    function savingB() {
      const states = new Map<string, SaveState>([['/b.md', 'saving']]);
      let settleSave: (outcome: SaveState) => void = () => {};
      const whenSaved = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            settleSave = (outcome) => {
              states.set('/b.md', outcome);
              resolve();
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
      expect(params.whenSaved).toHaveBeenCalledWith(['/a.md', '/b.md']);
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
