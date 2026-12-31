// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { createElement, useMemo, useState, useSyncExternalStore } from 'react';
import { renderHook, act, cleanup, render, screen, fireEvent } from '@testing-library/react';

// CommentForm reads settings; keep SettingsContext off the network.
const fetchPreferences = vi.fn();
vi.mock('../lib/preferences-client', () => ({
  fetchPreferences: (...args: unknown[]) => fetchPreferences(...args),
  savePreferencesToDisk: vi.fn(),
}));

import { useDraftSession, type DraftSessionParams } from './useDraftSession';
import type { DraftStore } from './useDraftStore';
import type { SaveState } from './useTabs';
import { hashDocKey, type StoredDraft } from '../lib/comment-drafts';
import type { CommentDraft, SelectionInfo } from '../types';
import { SettingsProvider, useSettings } from '../contexts/SettingsContext';
import { CommentForm } from '../components/CommentForm';

const DOC = 'the document as on screen';
const DOC_HASH = hashDocKey(DOC);
const EDITED_HASH = hashDocKey('the document after an edit');

function makeSelection(
  text: string,
  offset = 0,
  rect = new DOMRect(10, 20, 30, 40),
): SelectionInfo {
  return { text, rect, contextBefore: 'before ', contextAfter: ' after', offset };
}

function report(selection: SelectionInfo, text: string, extra: Partial<CommentDraft> = {}) {
  return { selection, text, prefillPristine: false, failed: false, ...extra };
}

/** An in-memory DraftStore whose identity changes with every write, like the real one. */
function createFakeStore(initial: StoredDraft[] = []) {
  const map = new Map(initial.map((d) => [d.id, d]));
  let version = 0;
  const listeners = new Set<() => void>();
  const notify = () => {
    version += 1;
    for (const l of listeners) l();
  };
  const log: string[] = [];
  const upsert = vi.fn<DraftStore['upsert']>((d, opts) => {
    const prior = map.get(d.id);
    const stored: StoredDraft = {
      ...d,
      // Like the real store: other words are another comment.
      commentId: prior && prior.text !== d.text ? `${d.commentId}'` : d.commentId,
      rev: (prior?.rev ?? 0) + 1,
      updatedAt: Date.now(),
    };
    map.set(d.id, stored);
    log.push(`upsert:${d.id}:${opts?.immediate ? 'now' : 'later'}`);
    // Like the real store: a quiet write is recorded but does not re-render.
    if (!opts?.quiet) notify();
    return stored;
  });
  const remove = vi.fn<DraftStore['remove']>((id) => {
    if (!map.delete(id)) return;
    log.push(`remove:${id}`);
    notify();
  });
  const removeUnloaded = vi.fn<DraftStore['removeUnloaded']>();
  const refresh = vi.fn();
  const flush = vi.fn(() => void log.push('flush'));
  const snapshot = (): DraftStore => ({
    draftsFor: (file) =>
      [...map.values()].filter((d) => d.file === file).sort((a, b) => a.createdAt - b.createdAt),
    countFor: (file) => [...map.values()].filter((d) => d.file === file).length,
    get: (id) => map.get(id),
    upsert,
    remove,
    restore: vi.fn(),
    refresh,
    flush,
    hold: vi.fn(),
    settle: vi.fn(async () => {}),
    release: vi.fn(),
    forgetFile: vi.fn(),
    removeUnloaded,
    isLoading: () => false,
    saveError: false,
  });
  return {
    map,
    log,
    upsert,
    remove,
    removeUnloaded,
    refresh,
    /** What another window did to the drafts, read again from disk. */
    elsewhere: (change: (drafts: typeof map) => void) => {
      change(map);
      notify();
    },
    subscribe: (l: () => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    getVersion: () => version,
    snapshot,
  };
}
type FakeStore = ReturnType<typeof createFakeStore>;

function useFake(fake: FakeStore): DraftStore {
  const version = useSyncExternalStore(fake.subscribe, fake.getVersion);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => fake.snapshot(), [fake, version]);
}

function storedDraft(overrides: Partial<StoredDraft> = {}): StoredDraft {
  return {
    id: 'draft:one',
    commentId: 'c-one',
    file: '/a.md',
    author: 'Tester',
    text: 'a kept thought',
    prefillPristine: false,
    failed: false,
    selection: { text: 'kept words', contextBefore: 'x ', contextAfter: ' y', offset: 7 },
    underDiff: false,
    docHash: DOC_HASH,
    rev: 1,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

type Props = Partial<
  Pick<
    DraftSessionParams,
    | 'file'
    | 'rendered'
    | 'docHash'
    | 'underDiff'
    | 'selectionDoc'
    | 'selectionUnderDiff'
    | 'selection'
    | 'commentIds'
    | 'inMemoryCommentIds'
    | 'highlightPaintTick'
  >
>;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function setup(
  initialProps: Props = {},
  initialDrafts: StoredDraft[] = [],
  envOverrides: { saveState?: SaveState; activeContent?: ReadonlySet<string> } = {},
) {
  const fake = createFakeStore(initialDrafts);
  const calls: string[] = fake.log;
  const adoptSelection = vi.fn((info: SelectionInfo) => {
    calls.push(`adopt:${info.text}`);
  });
  const clearSelection = vi.fn(() => {
    calls.push('clear');
  });
  const addComment = vi.fn<DraftSessionParams['addComment']>(() => true);
  const showRenderedView = vi.fn();
  const onDiscard = vi.fn<NonNullable<DraftSessionParams['onDiscard']>>();
  const rectFor = vi.fn<DraftSessionParams['rectFor']>(() => null);
  const revealDraft = vi.fn<DraftSessionParams['revealDraft']>((id) => {
    calls.push(`reveal:${id}`);
  });
  const env = {
    saveState: 'saved' as SaveState,
    tabOpen: true,
    sourceHash: DOC_HASH,
    saved: deferred(),
    escapeOwned: false,
    /** Another open tab's content comment ids; the active tab's are the props'. */
    contentIds: new Map<string, ReadonlySet<string>>(),
    /** The active tab's content as the store holds it now, when it has moved on from the render's. */
    activeContent: undefined as ReadonlySet<string> | undefined,
    /** What useSelection's widenedFrom answers: widened selection to the one it widened. */
    widened: new Map<SelectionInfo, SelectionInfo>(),
    ...envOverrides,
  };
  const getSaveState = vi.fn(() => env.saveState);
  const whenSaved = vi.fn<DraftSessionParams['whenSaved']>(() => env.saved.promise);
  const view = renderHook(
    (props: Props) => {
      const store = useFake(fake);
      return useDraftSession({
        file: '/a.md',
        rendered: true,
        docHash: DOC_HASH,
        underDiff: false,
        selectionDoc: DOC,
        selectionUnderDiff: false,
        selection: null,
        commentIds: new Set(),
        inMemoryCommentIds: new Set(),
        highlightPaintTick: 0,
        ...props,
        contentCommentIdsFor: (f) =>
          f === (props.file ?? '/a.md')
            ? (env.activeContent ?? props.inMemoryCommentIds ?? new Set())
            : (env.contentIds.get(f) ?? new Set()),
        store,
        author: 'Tester',
        maxLength: 1000,
        adoptSelection,
        widenedFrom: (info) => env.widened.get(info) ?? null,
        clearSelection,
        rectFor,
        revealDraft,
        addComment,
        getSaveState,
        whenSaved,
        isTabOpen: () => env.tabOpen,
        sourceDocHash: () => env.sourceHash,
        showRenderedView,
        onDiscard,
        escapeOwnedElsewhere: { current: () => env.escapeOwned },
      });
    },
    { initialProps },
  );
  return {
    ...view,
    fake,
    calls,
    env,
    adoptSelection,
    clearSelection,
    addComment,
    showRenderedView,
    onDiscard,
    rectFor,
    revealDraft,
    whenSaved,
    /** Reports what the composer holds, under the form key it was rendered with. */
    type(selection: SelectionInfo, text: string, extra: Partial<CommentDraft> = {}) {
      const key = view.result.current.formKey;
      act(() => view.result.current.onComposerChange(key, report(selection, text, extra)));
    },
  };
}

afterEach(() => {
  cleanup();
});

describe('useDraftSession', () => {
  describe('writing', () => {
    it('creates a draft on the first meaningful text and updates it on every change', () => {
      const sel = makeSelection('target words', 12);
      const h = setup({ selection: sel, selectionDoc: DOC, selectionUnderDiff: false });

      h.type(sel, '   ');
      expect(h.fake.upsert).not.toHaveBeenCalled();
      expect(h.result.current.editingId).toBeNull();

      h.type(sel, 'half a thought');
      expect(h.fake.upsert).toHaveBeenCalledTimes(1);
      const id = h.result.current.editingId!;
      expect(id).toMatch(/^draft:/);
      const created = h.fake.map.get(id)!;
      expect(created).toMatchObject({
        file: '/a.md',
        author: 'Tester',
        text: 'half a thought',
        failed: false,
        docHash: DOC_HASH,
        underDiff: false,
        selection: {
          text: 'target words',
          contextBefore: 'before ',
          contextAfter: ' after',
          offset: 12,
        },
      });
      expect(created.commentId).toBeTruthy();
      // Debounced by the store, not written at once.
      expect(h.fake.upsert.mock.calls[0][1]?.immediate).toBeFalsy();

      h.type(sel, 'half a thought, finished');
      expect(h.fake.upsert).toHaveBeenCalledTimes(2);
      expect(h.fake.map.get(id)!.text).toBe('half a thought, finished');
    });

    it('fingerprints a new draft with the markdown and view its selection was made on', () => {
      const sel = makeSelection('target words');
      const h = setup({
        selection: sel,
        selectionDoc: 'the markdown the selection was made on',
        selectionUnderDiff: true,
        underDiff: true,
      });
      h.type(sel, 'from the overlay');
      const d = h.fake.map.get(h.result.current.editingId!)!;
      expect(d.docHash).toBe(hashDocKey('the markdown the selection was made on'));
      expect(d.underDiff).toBe(true);
    });

    it('does not create a draft for an untouched template prefill', () => {
      const sel = makeSelection('target words');
      const h = setup({ selection: sel });
      h.type(sel, 'Please rewrite this section.', { prefillPristine: true });
      expect(h.fake.upsert).not.toHaveBeenCalled();
    });

    it('keystrokes after the first record the text without re-rendering', () => {
      const sel = makeSelection('target words');
      let renders = 0;
      const h = setup({ selection: sel });
      h.type(sel, 'h');
      const id = h.result.current.editingId!;
      const version = h.fake.getVersion();
      // The hook returns a new object on every render.
      const before = h.result.current;
      for (const text of ['he', 'hel', 'hell', 'hello']) {
        const key = h.result.current.formKey;
        act(() => h.result.current.onComposerChange(key, report(sel, text)));
        if (h.result.current !== before) renders += 1;
      }
      // Recorded and handed to the store's debounced write, quietly.
      expect(h.fake.getVersion()).toBe(version);
      expect(renders).toBe(0);
      expect(h.fake.map.get(id)!.text).toBe('hello');
      expect(h.fake.upsert.mock.calls.slice(1).every(([, o]) => o?.quiet === true)).toBe(true);

      // Setting it aside writes the latest text and notifies.
      act(() => h.result.current.setAside());
      expect(h.fake.getVersion()).toBeGreaterThan(version);
      expect(h.fake.upsert.mock.lastCall?.[0].text).toBe('hello');
      expect(h.fake.upsert.mock.lastCall?.[1]).toEqual({ immediate: true });
      expect(h.result.current.views[0].draft.text).toBe('hello');
    });

    it('a change beyond the text still notifies', () => {
      const sel = makeSelection('target words');
      const h = setup({ selection: sel });
      h.type(sel, 'kept text', { prefillPristine: false });
      const version = h.fake.getVersion();
      h.type(sel, 'kept text', { failed: true });
      expect(h.fake.upsert.mock.lastCall?.[1]?.quiet).toBe(false);
      expect(h.fake.getVersion()).toBeGreaterThan(version);
    });

    it('counts the draft in the composer only while it holds text', () => {
      const sel = makeSelection('target words');
      const waiting = storedDraft({ id: 'draft:waiting', commentId: 'c-waiting', createdAt: 2 });
      const parked = storedDraft({ id: 'draft:parked', commentId: 'c-parked', createdAt: 3 });
      const h = setup(
        { selection: sel, inMemoryCommentIds: new Set(['c-waiting']) },
        [waiting, parked],
        { saveState: 'failed' },
      );
      // The one waiting on its save is not counted: its comment already is.
      expect(h.result.current.views).toHaveLength(2);
      expect(h.result.current.draftCount).toBe(1);

      h.type(sel, 'composing');
      expect(h.result.current.draftCount).toBe(2);
      // Emptied: the record keeps its text until the composer closes, but the
      // reader holds nothing worth counting.
      h.type(sel, '   ');
      expect(h.result.current.draftCount).toBe(1);
      h.type(sel, 'composing again');
      expect(h.result.current.draftCount).toBe(2);
    });

    it('does not rewrite the record when a report repeats what it holds', () => {
      const sel = makeSelection('target words');
      const h = setup({ selection: sel });
      h.type(sel, 'same');
      h.type(sel, 'same');
      expect(h.fake.upsert).toHaveBeenCalledTimes(1);
    });
  });

  describe('a new selection', () => {
    it('a new selection remounts the composer empty and keeps the typed draft', () => {
      const sel = makeSelection('first words');
      const h = setup({ selection: sel });
      h.type(sel, 'typed on the first');
      const id = h.result.current.editingId!;
      const key = h.result.current.formKey;

      let agreed = false;
      act(() => {
        agreed = h.result.current.replaceLocked(makeSelection('second words'));
      });

      expect(agreed).toBe(true);
      expect(h.fake.log.at(-1)).toBe(`upsert:${id}:now`);
      expect(h.fake.map.get(id)!.text).toBe('typed on the first');
      expect(h.result.current.editingId).toBeNull();
      expect(h.result.current.initialDraft).toBeNull();
      expect(h.result.current.formKey).not.toBe(key);
    });

    it('a pristine prefill is not stored on a new selection', () => {
      const sel = makeSelection('first words');
      const h = setup({ selection: sel });
      h.type(sel, 'Please rewrite this section.', { prefillPristine: true });
      const key = h.result.current.formKey;

      let agreed = false;
      act(() => {
        agreed = h.result.current.replaceLocked(makeSelection('second words'));
      });

      expect(agreed).toBe(true);
      expect(h.fake.upsert).not.toHaveBeenCalled();
      expect(h.result.current.formKey).not.toBe(key);
    });

    it('an empty composer agrees and stores nothing', () => {
      const sel = makeSelection('first words');
      const h = setup({ selection: sel });
      h.type(sel, '');
      let agreed = false;
      act(() => {
        agreed = h.result.current.replaceLocked(makeSelection('second words'));
      });
      expect(agreed).toBe(true);
      expect(h.fake.upsert).not.toHaveBeenCalled();
    });

    it('reports from an older form are ignored', () => {
      const sel = makeSelection('first words');
      const h = setup({ selection: sel });
      const oldKey = h.result.current.formKey;
      act(() => {
        h.result.current.replaceLocked(makeSelection('second words'));
      });
      // The old form, still mounted for a moment, reports the new selection
      // with the text it kept.
      act(() =>
        h.result.current.onComposerChange(oldKey, report(makeSelection('second words'), 'stray')),
      );
      expect(h.fake.upsert).not.toHaveBeenCalled();
      expect(h.result.current.editingId).toBeNull();
    });

    it('sets the draft aside when the form is handed another selection without the lock giving way', () => {
      const sel = makeSelection('first words');
      const h = setup({ selection: sel });
      h.type(sel, 'typed on the first');
      const id = h.result.current.editingId!;
      const key = h.result.current.formKey;

      // A context menu's Comment item adopts other text; the form reports its
      // kept text on the new selection.
      const other = makeSelection('other words');
      h.type(other, 'typed on the first');

      expect(h.fake.map.get(id)!.selection.text).toBe('first words');
      expect(h.result.current.editingId).toBeNull();
      expect(h.result.current.formKey).not.toBe(key);
    });
  });

  describe('closing the composer', () => {
    it('setAside stores the typed draft at once and closes the composer', () => {
      const sel = makeSelection('words');
      const h = setup({ selection: sel });
      h.type(sel, 'keep me');
      const id = h.result.current.editingId!;
      act(() => h.result.current.setAside());
      expect(h.fake.log).toContain(`upsert:${id}:now`);
      expect(h.clearSelection).toHaveBeenCalled();
      expect(h.result.current.editingId).toBeNull();
      expect(h.fake.map.has(id)).toBe(true);
    });

    it('cancelEmpty deletes the editing draft once its text is gone', () => {
      const sel = makeSelection('words');
      const h = setup({ selection: sel });
      h.type(sel, 'about to be erased');
      const id = h.result.current.editingId!;
      h.type(sel, '');
      act(() => h.result.current.cancelEmpty());
      expect(h.fake.map.has(id)).toBe(false);
      expect(h.result.current.editingId).toBeNull();
      // Through the Discard path, with the last typed text, so undo can bring it back.
      expect(h.onDiscard).toHaveBeenCalledTimes(1);
      expect(h.onDiscard.mock.calls[0][0]).toMatchObject({ id, text: 'about to be erased' });
    });

    it('an emptied draft closed by a new selection goes through discard', () => {
      const sel = makeSelection('words');
      const h = setup({ selection: sel });
      h.type(sel, 'about to be erased');
      const id = h.result.current.editingId!;
      h.type(sel, '   ');
      act(() => {
        h.result.current.replaceLocked(makeSelection('other words'));
      });
      expect(h.fake.map.has(id)).toBe(false);
      expect(h.onDiscard).toHaveBeenCalledWith(
        expect.objectContaining({ id, text: 'about to be erased' }),
      );
      // The composer's own close path: the new selection is not cleared.
      expect(h.clearSelection).not.toHaveBeenCalled();
    });

    it('a resumed draft whose text a template replaced goes through discard on close', () => {
      const d = storedDraft({ text: 'a long kept thought' });
      const h = setup({}, [d]);
      act(() => h.result.current.resume(d.id));
      const info = h.adoptSelection.mock.calls[0][0];
      h.rerender({ selection: info });
      h.type(info, 'a long kept thought');
      // A template chip replaces the text and leaves it untouched.
      h.type(info, 'Please rewrite this section.', { prefillPristine: true });
      act(() => {
        h.result.current.replaceLocked(makeSelection('other words'));
      });
      expect(h.fake.map.has(d.id)).toBe(false);
      expect(h.onDiscard).toHaveBeenCalledTimes(1);
      expect(h.onDiscard.mock.calls[0][0]).toMatchObject({
        id: d.id,
        text: 'a long kept thought',
      });
    });

    it('cancelEmpty keeps a draft that still has text', () => {
      const sel = makeSelection('words');
      const h = setup({ selection: sel });
      h.type(sel, 'still here');
      const id = h.result.current.editingId!;
      act(() => h.result.current.cancelEmpty());
      expect(h.fake.map.get(id)!.text).toBe('still here');
      expect(h.result.current.editingId).toBeNull();
    });

    it('keeps the draft when the selection goes by any other way', () => {
      const sel = makeSelection('words');
      const h = setup({ selection: sel });
      h.type(sel, 'kept when the selection goes');
      const id = h.result.current.editingId!;
      h.rerender({ selection: null });
      expect(h.fake.log.at(-1)).toBe(`upsert:${id}:now`);
      expect(h.result.current.editingId).toBeNull();
      expect(h.result.current.views.map((v) => v.draft.id)).toEqual([id]);
    });
  });

  describe('leaving and returning to a file', () => {
    it('resumes the editing draft when its file returns to the rendered view', () => {
      const sel = makeSelection('words', 3);
      const h = setup({ selection: sel });
      h.type(sel, 'half a thought');
      const id = h.result.current.editingId!;

      // Raw view: the composer cannot show.
      h.rerender({ selection: sel, rendered: false });
      expect(h.fake.log.at(-1)).toBe(`upsert:${id}:now`);
      expect(h.result.current.editingId).toBeNull();
      h.rerender({ selection: null, rendered: false });

      h.rerender({ selection: null, rendered: true });
      expect(h.adoptSelection).toHaveBeenCalledTimes(1);
      const adopted = h.adoptSelection.mock.calls[0][0];
      expect(adopted).toMatchObject({ text: 'words', offset: 3 });
      // The mark has not painted yet: the last known rect places the composer.
      expect(adopted.rect).toBe(sel.rect);
      expect(h.result.current.editingId).toBe(id);
      expect(h.result.current.initialDraft).toEqual({
        text: 'half a thought',
        prefillPristine: false,
        failed: false,
      });
    });

    it('resumes per file across a tab switch', () => {
      const selA = makeSelection('in a');
      const h = setup({ selection: selA });
      h.type(selA, 'on a');
      const idA = h.result.current.editingId!;

      h.rerender({ file: '/b.md', selection: selA });
      h.rerender({ file: '/b.md', selection: null });
      expect(h.result.current.editingId).toBeNull();
      expect(h.adoptSelection).not.toHaveBeenCalled();

      h.rerender({ file: '/a.md', selection: null });
      expect(h.result.current.editingId).toBe(idA);
      expect(h.adoptSelection).toHaveBeenCalledWith(expect.objectContaining({ text: 'in a' }));
      // The hand-back is not the reader asking to go there: no scroll.
      expect(h.revealDraft).not.toHaveBeenCalled();
    });

    it('resumes a remembered draft under the name its file was renamed to', () => {
      const selA = makeSelection('in a');
      const h = setup({ selection: selA });
      h.type(selA, 'on a');
      const idA = h.result.current.editingId!;
      h.rerender({ file: '/b.md', selection: selA });
      h.rerender({ file: '/b.md', selection: null });

      // The store moved the draft; the session moves what it remembered.
      h.fake.map.set(idA, { ...h.fake.map.get(idA)!, file: '/c.md' });
      act(() => h.result.current.renameFile('/a.md', '/c.md'));
      h.rerender({ file: '/c.md', selection: null });
      expect(h.result.current.editingId).toBe(idA);
      expect(h.adoptSelection).toHaveBeenCalledWith(expect.objectContaining({ text: 'in a' }));
    });

    it('keeps the composer open when the file on screen is renamed', () => {
      const sel = makeSelection('words');
      const h = setup({ selection: sel });
      h.type(sel, 'half a thought');
      const id = h.result.current.editingId!;
      const formKey = h.result.current.formKey;

      h.fake.map.set(id, { ...h.fake.map.get(id)!, file: '/c.md' });
      act(() => h.result.current.renameFile('/a.md', '/c.md'));
      h.rerender({ file: '/c.md', selection: sel });
      expect(h.result.current.editingId).toBe(id);
      expect(h.result.current.formKey).toBe(formKey);
      expect(h.clearSelection).not.toHaveBeenCalled();
    });

    it('sets the composer aside under the old name when the drafts stayed there', () => {
      const sel = makeSelection('words');
      const h = setup({ selection: sel });
      h.type(sel, 'half a thought');
      const id = h.result.current.editingId!;

      // The server could not move the drafts: the record keeps the old name.
      act(() => h.result.current.setAsideFile('/a.md'));
      expect(h.result.current.editingId).toBeNull();
      expect(h.fake.map.get(id)).toMatchObject({ file: '/a.md', text: 'half a thought' });
      h.rerender({ file: '/c.md', selection: null });
      expect(h.result.current.editingId).toBeNull();
      expect(h.result.current.views).toEqual([]);
      // Back on the old name (the drafts' file), it opens again.
      h.rerender({ file: '/a.md', selection: null });
      expect(h.result.current.editingId).toBe(id);
    });

    it('setting aside another file leaves the open composer alone', () => {
      const sel = makeSelection('words');
      const h = setup({ selection: sel });
      h.type(sel, 'half a thought');
      const id = h.result.current.editingId!;
      act(() => h.result.current.setAsideFile('/b.md'));
      expect(h.result.current.editingId).toBe(id);
    });

    it('forgets a remembered draft of a trashed file', () => {
      const selA = makeSelection('in a');
      const h = setup({ selection: selA });
      h.type(selA, 'on a');
      h.rerender({ file: '/b.md', selection: selA });
      h.rerender({ file: '/b.md', selection: null });
      act(() => h.result.current.forgetFile('/a.md'));
      h.rerender({ file: '/a.md', selection: null });
      expect(h.result.current.editingId).toBeNull();
      expect(h.adoptSelection).not.toHaveBeenCalled();
    });

    it('does not resume a remembered draft that went stale', () => {
      const sel = makeSelection('words');
      const h = setup({ selection: sel });
      h.type(sel, 'half a thought');
      h.rerender({ selection: sel, rendered: false });
      h.rerender({ selection: null, rendered: false, docHash: EDITED_HASH });
      h.rerender({ selection: null, rendered: true, docHash: EDITED_HASH });
      expect(h.adoptSelection).not.toHaveBeenCalled();
      expect(h.result.current.editingId).toBeNull();
      expect(h.result.current.views[0].stale).toBe('changed');
    });
  });

  describe('resume', () => {
    it("adopts the draft's selection at its mark and opens the composer on its text", () => {
      const d = storedDraft();
      const h = setup({}, [d]);
      const markRect = new DOMRect(1, 2, 3, 4);
      h.rectFor.mockImplementation((id) => (id === d.id ? markRect : null));
      const key = h.result.current.formKey;

      act(() => h.result.current.resume(d.id));

      expect(h.adoptSelection).toHaveBeenCalledWith({
        text: 'kept words',
        contextBefore: 'x ',
        contextAfter: ' y',
        offset: 7,
        rect: markRect,
      });
      expect(h.result.current.editingId).toBe(d.id);
      expect(h.result.current.formKey).not.toBe(key);
      expect(h.result.current.initialDraft).toEqual({
        text: 'a kept thought',
        prefillPristine: false,
        failed: false,
      });
      expect(h.result.current.views[0].editing).toBe(true);
    });

    it('scrolls the passage into view first and opens at where its mark landed', () => {
      const d = storedDraft();
      const h = setup({}, [d]);
      const offscreen = new DOMRect(5, 2400, 30, 16);
      const inView = new DOMRect(5, 380, 30, 16);
      let scrolled = false;
      h.rectFor.mockImplementation(() => (scrolled ? inView : offscreen));
      h.revealDraft.mockImplementation((id) => {
        h.calls.push(`reveal:${id}`);
        scrolled = true;
      });

      act(() => h.result.current.resume(d.id));

      expect(h.revealDraft).toHaveBeenCalledWith(d.id);
      expect(h.calls.indexOf(`reveal:${d.id}`)).toBeLessThan(h.calls.indexOf('adopt:kept words'));
      expect(h.adoptSelection.mock.calls[0][0].rect).toBe(inView);
    });

    it('does not scroll for a draft it cannot open', () => {
      const d = storedDraft({ docHash: EDITED_HASH });
      const h = setup({}, [d]);
      act(() => h.result.current.resume(d.id));
      expect(h.result.current.retargetId).toBe(d.id);
      expect(h.revealDraft).not.toHaveBeenCalled();
    });

    it('opens at a zero rect when the mark did not paint and nothing else is known', () => {
      const d = storedDraft();
      const h = setup({}, [d]);
      act(() => h.result.current.resume(d.id));
      const rect = h.adoptSelection.mock.calls[0][0].rect;
      expect([rect.top, rect.left, rect.width, rect.height]).toEqual([0, 0, 0, 0]);
    });

    it('opening a draft while another is being edited stores the current one first', () => {
      const d = storedDraft();
      const sel = makeSelection('words');
      const h = setup({ selection: sel }, [d]);
      h.type(sel, 'in progress');
      const current = h.result.current.editingId!;
      h.calls.length = 0;

      act(() => h.result.current.resume(d.id));

      expect(h.calls).toEqual([`upsert:${current}:now`, `reveal:${d.id}`, 'adopt:kept words']);
      expect(h.result.current.editingId).toBe(d.id);
    });

    it('does not open a draft whose post is waiting on its save', () => {
      const d = storedDraft();
      // Its comment is in the unsaved content after a failed save.
      const h = setup({ inMemoryCommentIds: new Set([d.commentId]) }, [d], {
        saveState: 'failed',
      });
      expect(h.result.current.views[0].waitingForSave).toBe(true);
      const key = h.result.current.formKey;
      act(() => h.result.current.resume(d.id));
      expect(h.adoptSelection).not.toHaveBeenCalled();
      expect(h.result.current.editingId).toBeNull();
      expect(h.result.current.initialDraft).toBeNull();
      expect(h.result.current.formKey).toBe(key);
    });

    it('a stale draft starts retargeting instead', () => {
      const d = storedDraft({ docHash: EDITED_HASH });
      const h = setup({}, [d]);
      act(() => h.result.current.resume(d.id));
      expect(h.adoptSelection).not.toHaveBeenCalled();
      expect(h.result.current.retargetId).toBe(d.id);
      expect(h.result.current.views[0].retargeting).toBe(true);
    });

    it('resume from raw view switches views and resumes after paint', () => {
      const d = storedDraft();
      const h = setup({ rendered: false }, [d]);
      act(() => h.result.current.resume(d.id));
      expect(h.showRenderedView).toHaveBeenCalledTimes(1);
      expect(h.adoptSelection).not.toHaveBeenCalled();

      h.rerender({ rendered: true });
      expect(h.adoptSelection).not.toHaveBeenCalled();

      h.rerender({ rendered: true, highlightPaintTick: 1 });
      expect(h.adoptSelection).toHaveBeenCalledTimes(1);
      expect(h.result.current.editingId).toBe(d.id);
    });

    it('resume under the diff overlay leaves it first', () => {
      const d = storedDraft();
      const h = setup({ underDiff: true }, [d]);
      act(() => h.result.current.resume(d.id));
      expect(h.showRenderedView).toHaveBeenCalledTimes(1);
      expect(h.adoptSelection).not.toHaveBeenCalled();
      h.rerender({ underDiff: false, highlightPaintTick: 1 });
      expect(h.result.current.editingId).toBe(d.id);
    });
  });

  describe('retargeting', () => {
    it('moves the draft to the next committed selection, then resumes it', () => {
      const d = storedDraft({ docHash: EDITED_HASH, failed: true });
      const h = setup({}, [d]);
      act(() => h.result.current.startRetarget(d.id));
      expect(h.clearSelection).toHaveBeenCalled();

      const next = makeSelection('new words', 40);
      h.rerender({ selection: next });

      const moved = h.fake.map.get(d.id)!;
      expect(moved.selection).toEqual({
        text: 'new words',
        contextBefore: 'before ',
        contextAfter: ' after',
        offset: 40,
      });
      expect(moved.docHash).toBe(DOC_HASH);
      expect(moved.underDiff).toBe(false);
      expect(moved.failed).toBe(false);
      expect(moved.text).toBe('a kept thought');
      expect(h.result.current.retargetId).toBeNull();
      expect(h.result.current.editingId).toBe(d.id);
      expect(h.result.current.initialDraft?.text).toBe('a kept thought');
      expect(h.result.current.views[0].stale).toBeNull();
    });

    it("a selection in another file is not taken as the draft's new passage", () => {
      const d = storedDraft({ docHash: EDITED_HASH });
      const h = setup({}, [d]);
      act(() => h.result.current.startRetarget(d.id));

      // The file switches and a selection is committed in the same render.
      h.rerender({ file: '/b.md', selection: makeSelection('other file words') });

      const kept = h.fake.map.get(d.id)!;
      expect(kept.file).toBe('/a.md');
      expect(kept.selection.text).toBe('kept words');
      expect(kept.docHash).toBe(EDITED_HASH);
      expect(h.result.current.retargetId).toBeNull();
      expect(h.result.current.editingId).toBeNull();
      expect(h.result.current.initialDraft).toBeNull();
    });

    it('follows the third press of the triple-click whose second press moved it', () => {
      const d = storedDraft({ docHash: EDITED_HASH, failed: true });
      const h = setup({}, [d]);
      act(() => h.result.current.startRetarget(d.id));
      // The second press selects a word, and the draft moves to it.
      const word = makeSelection('words', 44);
      h.rerender({ selection: word });
      h.type(word, 'a kept thought, edited');
      const key = h.result.current.formKey;

      // The third press widens it to the line with the lock still held.
      const line = makeSelection('the new words line', 40);
      h.env.widened.set(line, word);
      h.rerender({ selection: line });

      const moved = h.fake.map.get(d.id)!;
      expect(moved.selection.text).toBe('the new words line');
      expect(moved.selection.offset).toBe(40);
      expect(moved.text).toBe('a kept thought, edited');
      expect(h.result.current.editingId).toBe(d.id);
      // The composer remounts on the line with the draft, as it did on the word.
      expect(h.result.current.formKey).not.toBe(key);
      expect(h.result.current.initialDraft?.text).toBe('a kept thought, edited');

      // And what it reports there stays on the draft.
      h.type(line, 'a kept thought, edited again');
      expect(h.result.current.editingId).toBe(d.id);
      expect(h.fake.map.get(d.id)!.text).toBe('a kept thought, edited again');
      expect(h.fake.map.get(d.id)!.selection.text).toBe('the new words line');
    });

    it("follows the line before its markdown is recorded, keeping the word's fingerprint", () => {
      // The line reaches the session a render before useCommentDrafts records
      // the markdown it was made on, and waiting that render let the form
      // close on the line first.
      const d = storedDraft({ docHash: EDITED_HASH });
      const h = setup({}, [d]);
      act(() => h.result.current.startRetarget(d.id));
      const word = makeSelection('words', 44);
      h.rerender({ selection: word });
      expect(h.fake.map.get(d.id)!.docHash).toBe(DOC_HASH);

      const line = makeSelection('the new words line', 40);
      h.env.widened.set(line, word);
      h.rerender({ selection: line, selectionDoc: null });

      const moved = h.fake.map.get(d.id)!;
      expect(moved.selection.text).toBe('the new words line');
      expect(moved.docHash).toBe(DOC_HASH);
      expect(h.result.current.editingId).toBe(d.id);
    });

    it('a widened selection of something else leaves the draft where it is', () => {
      const d = storedDraft({ docHash: EDITED_HASH });
      const h = setup({}, [d]);
      act(() => h.result.current.startRetarget(d.id));
      const word = makeSelection('words', 44);
      h.rerender({ selection: word });
      const key = h.result.current.formKey;

      // A continuation, but of a selection this draft is not bound to.
      const line = makeSelection('another line', 90);
      h.env.widened.set(line, makeSelection('words', 44));
      h.rerender({ selection: line });

      expect(h.fake.map.get(d.id)!.selection.text).toBe('words');
      expect(h.result.current.formKey).toBe(key);
    });

    it('cancelRetarget leaves it stale', () => {
      const d = storedDraft({ docHash: EDITED_HASH });
      const h = setup({}, [d]);
      act(() => h.result.current.startRetarget(d.id));
      act(() => h.result.current.cancelRetarget());
      h.rerender({ selection: makeSelection('new words') });
      expect(h.fake.map.get(d.id)!.docHash).toBe(EDITED_HASH);
      expect(h.result.current.views[0].stale).toBe('changed');
      expect(h.result.current.editingId).toBeNull();
    });

    it('a retarget started outside the rendered view survives the switch to it', () => {
      const d = storedDraft({ docHash: EDITED_HASH });
      const h = setup({ rendered: false }, [d]);
      act(() => h.result.current.startRetarget(d.id));
      expect(h.showRenderedView).toHaveBeenCalledTimes(1);

      h.rerender({ rendered: true });
      expect(h.result.current.retargetId).toBe(d.id);

      h.rerender({ rendered: true, selection: makeSelection('new words') });
      expect(h.fake.map.get(d.id)!.selection.text).toBe('new words');
      expect(h.result.current.editingId).toBe(d.id);
    });

    it('a retarget is fingerprinted with the document its selection was made on', () => {
      const d = storedDraft({ docHash: EDITED_HASH });
      const h = setup({}, [d]);
      act(() => h.result.current.startRetarget(d.id));

      // A touch selection made before a file-watcher update, committed after
      // it. The render that commits it has no document recorded for it yet.
      const next = makeSelection('new words');
      h.rerender({ selection: next, selectionDoc: null, selectionUnderDiff: null });
      expect(h.result.current.retargetId).toBe(d.id);
      expect(h.fake.map.get(d.id)!.selection.text).toBe('kept words');

      h.rerender({
        selection: next,
        selectionDoc: 'the document before the update',
        selectionUnderDiff: false,
      });
      const moved = h.fake.map.get(d.id)!;
      expect(moved.selection.text).toBe('new words');
      expect(moved.docHash).toBe(hashDocKey('the document before the update'));
      expect(h.result.current.views[0].stale).toBe('changed');
    });

    it('Escape cancels retargeting unless an overlay owns it', () => {
      const d = storedDraft({ docHash: EDITED_HASH });
      const h = setup({}, [d]);
      act(() => h.result.current.startRetarget(d.id));

      h.env.escapeOwned = true;
      act(() => {
        fireEvent.keyDown(document, { key: 'Escape' });
      });
      expect(h.result.current.retargetId).toBe(d.id);

      h.env.escapeOwned = false;
      act(() => {
        fireEvent.keyDown(document, { key: 'Escape' });
      });
      expect(h.result.current.retargetId).toBeNull();
    });
  });

  describe('post', () => {
    it('posts through addComment with the comment id the draft carries', () => {
      const d = storedDraft({ text: '  a kept thought  ' });
      const h = setup({}, [d]);
      let ok = false;
      act(() => {
        ok = h.result.current.post(d.id);
      });
      expect(ok).toBe(true);
      expect(h.addComment).toHaveBeenCalledWith(d.selection, 'a kept thought', 'c-one', {
        fromCard: true,
      });
      // Hidden while its save is waited on.
      expect(h.result.current.views).toEqual([]);
    });

    it('a submit the form has not reported yet makes its record first and posts through it', () => {
      // A quick click on Comment can beat the form's effect that reports the
      // text: the post must still carry a record, or a refused one is lost.
      const sel = makeSelection('words');
      const h = setup({ selection: sel });
      expect(h.result.current.editingId).toBeNull();
      let posted: string | false = false;
      act(() => {
        posted = h.result.current.submitComposer(
          h.result.current.formKey,
          report(sel, 'quick note'),
        );
      });
      const [rec] = [...h.fake.map.values()];
      expect(posted).toBe(rec.commentId);
      expect(rec).toMatchObject({ text: 'quick note', file: '/a.md' });
      expect(h.addComment).toHaveBeenCalledWith(rec.selection, 'quick note', rec.commentId, {
        fromCard: false,
      });
    });

    it('an untouched template submitted as is still gets a record', () => {
      const sel = makeSelection('words');
      const h = setup({ selection: sel });
      h.type(sel, 'Template text', { prefillPristine: true });
      expect(h.fake.map.size).toBe(0);
      act(() => {
        h.result.current.submitComposer(
          h.result.current.formKey,
          report(sel, 'Template text', { prefillPristine: true }),
        );
      });
      const [rec] = [...h.fake.map.values()];
      expect(rec).toMatchObject({ text: 'Template text', prefillPristine: false });
      expect(h.addComment).toHaveBeenCalledWith(rec.selection, 'Template text', rec.commentId, {
        fromCard: false,
      });
    });

    it('a submit from a form no longer current posts nothing', () => {
      const sel = makeSelection('words');
      const h = setup({ selection: sel });
      let ok: string | false = 'none yet';
      act(() => {
        ok = h.result.current.submitComposer(h.result.current.formKey + 1, report(sel, 'x'));
      });
      expect(ok).toBe(false);
      expect(h.fake.map.size).toBe(0);
      expect(h.addComment).not.toHaveBeenCalled();
    });

    it('a submit on a selection handed over without the lock giving way posts on the draft passage', () => {
      // A context menu's Comment item can hand the form other words before
      // the form reports them: the text was written for the draft's passage.
      const first = makeSelection('first words');
      const h = setup({ selection: first });
      h.type(first, 'about the first');
      const id = h.result.current.editingId!;
      const rec = h.fake.map.get(id)!;
      act(() => {
        h.result.current.submitComposer(
          h.result.current.formKey,
          report(makeSelection('other words'), 'about the first'),
        );
      });
      expect(h.addComment).toHaveBeenCalledTimes(1);
      expect(h.addComment).toHaveBeenCalledWith(rec.selection, 'about the first', rec.commentId, {
        fromCard: false,
      });
      expect(rec.selection.text).toBe('first words');
    });

    it('a card post leaves the draft open in the composer alone', () => {
      const sel = makeSelection('words');
      const other = storedDraft({ id: 'draft:other', commentId: 'c-other' });
      const h = setup({ selection: sel }, [other]);
      h.type(sel, 'still typing');
      const editing = h.result.current.editingId;
      expect(editing).not.toBeNull();
      act(() => {
        h.result.current.post(other.id);
      });
      expect(h.addComment).toHaveBeenCalledWith(other.selection, expect.any(String), 'c-other', {
        fromCard: true,
      });
      expect(h.result.current.editingId).toBe(editing);
    });

    it('removes the record once the save lands', async () => {
      const d = storedDraft();
      const h = setup({}, [d]);
      act(() => {
        h.result.current.post(d.id);
      });
      // The post put its comment in the tab's content.
      h.rerender({ inMemoryCommentIds: new Set([d.commentId]) });
      expect(h.fake.map.has(d.id)).toBe(true);
      await act(async () => {
        h.env.saved.resolve();
        await h.env.saved.promise;
      });
      expect(h.fake.map.has(d.id)).toBe(false);
    });

    it("does not wait for another file's save (#360)", async () => {
      const d = storedDraft();
      const h = setup({}, [d]);
      // Another tab's write never answers; this file's has.
      h.whenSaved.mockImplementation((paths) =>
        paths?.length === 1 && paths[0] === d.file
          ? Promise.resolve()
          : new Promise<void>(() => {}),
      );
      await act(async () => {
        h.result.current.post(d.id);
        h.env.activeContent = new Set([d.commentId]);
      });
      expect(h.fake.map.has(d.id)).toBe(false);
    });

    it('keeps a posted draft until its save lands', async () => {
      const d = storedDraft();
      const h = setup({}, [d]);
      act(() => {
        h.result.current.post(d.id);
      });
      // The marker is in the tab's content now, but the save fails.
      h.rerender({ inMemoryCommentIds: new Set(['c-one']) });
      h.env.saveState = 'failed';
      await act(async () => {
        h.env.saved.resolve();
        await h.env.saved.promise;
      });

      // Kept, and not marked anchor-failed: Post waits on the save instead.
      expect(h.fake.map.get(d.id)!.failed).toBe(false);
      const [v] = h.result.current.views;
      expect(v.draft.id).toBe(d.id);
      expect(v.draft.failed).toBe(false);
      expect(v.waitingForSave).toBe(true);

      // A later save of the tab succeeds: the next check removes the record.
      h.env.saveState = 'saved';
      h.rerender({ inMemoryCommentIds: new Set(['c-one']), highlightPaintTick: 1 });
      expect(h.fake.map.has(d.id)).toBe(false);
    });

    it('waits again while the file is still saving', async () => {
      const d = storedDraft();
      const h = setup({}, [d]);
      h.env.saveState = 'saving';
      const second = deferred();
      h.whenSaved.mockReturnValueOnce(h.env.saved.promise).mockReturnValueOnce(second.promise);
      act(() => {
        h.result.current.post(d.id);
      });
      h.rerender({ inMemoryCommentIds: new Set([d.commentId]) });
      await act(async () => {
        h.env.saved.resolve();
        await h.env.saved.promise;
      });
      expect(h.fake.map.has(d.id)).toBe(true);
      h.env.saveState = 'saved';
      await act(async () => {
        second.resolve();
        await second.promise;
      });
      expect(h.fake.map.has(d.id)).toBe(false);
    });

    it("a closed tab's 'saved' is not trusted", async () => {
      const d = storedDraft();
      const h = setup({}, [d]);
      act(() => {
        h.result.current.post(d.id);
      });
      h.env.tabOpen = false;
      await act(async () => {
        h.env.saved.resolve();
        await h.env.saved.promise;
      });
      expect(h.fake.remove).not.toHaveBeenCalled();
      expect(h.fake.map.has(d.id)).toBe(true);
    });

    it("checks the posted file's own content when another tab is active", async () => {
      const d = storedDraft();
      const h = setup({}, [d]);
      act(() => {
        h.result.current.post(d.id);
      });
      h.rerender({ inMemoryCommentIds: new Set([d.commentId]) });
      // The reader switches to b.md before the save of a.md lands.
      h.env.contentIds.set('/a.md', new Set([d.commentId]));
      h.rerender({ file: '/b.md', inMemoryCommentIds: new Set() });
      await act(async () => {
        h.env.saved.resolve();
        await h.env.saved.promise;
      });
      expect(h.fake.remove).toHaveBeenCalledWith(d.id);
      expect(h.fake.map.has(d.id)).toBe(false);
    });

    it('keeps the draft when its tab was closed and opened again mid-post', async () => {
      const d = storedDraft();
      const h = setup({}, [d]);
      act(() => {
        h.result.current.post(d.id);
      });
      // Closed and opened again before the save: the tab reads 'saved', with
      // content from the disk that the comment never reached.
      h.rerender({ inMemoryCommentIds: new Set() });
      h.env.saveState = 'saved';
      await act(async () => {
        h.env.saved.resolve();
        await h.env.saved.promise;
      });
      expect(h.fake.remove).not.toHaveBeenCalled();
      expect(h.fake.map.has(d.id)).toBe(true);
      // Back on the card, postable again.
      expect(h.result.current.views.map((v) => [v.draft.id, v.waitingForSave])).toEqual([
        [d.id, false],
      ]);
    });

    it('never posts a stale draft', () => {
      const d = storedDraft({ docHash: EDITED_HASH });
      const h = setup({}, [d]);
      let ok = true;
      act(() => {
        ok = h.result.current.post(d.id);
      });
      expect(ok).toBe(false);
      expect(h.addComment).not.toHaveBeenCalled();
    });

    it('never posts when the source being written has changed', () => {
      const d = storedDraft();
      const h = setup({}, [d]);
      h.env.sourceHash = EDITED_HASH;
      let ok = true;
      act(() => {
        ok = h.result.current.post(d.id);
      });
      expect(ok).toBe(false);
      expect(h.addComment).not.toHaveBeenCalled();
    });

    it('never posts a draft made in the diff overlay once the overlay is off', () => {
      const d = storedDraft({ underDiff: true });
      const h = setup({}, [d]);
      let ok = true;
      act(() => {
        ok = h.result.current.post(d.id);
      });
      expect(ok).toBe(false);
    });

    it('never posts twice while the first post waits to save', () => {
      const d = storedDraft();
      const h = setup({}, [d]);
      act(() => {
        h.result.current.post(d.id);
      });
      h.rerender({ inMemoryCommentIds: new Set(['c-one']) });
      let again = true;
      act(() => {
        again = h.result.current.post(d.id);
      });
      expect(again).toBe(false);
      expect(h.addComment).toHaveBeenCalledTimes(1);
    });

    it('refuses a draft whose comment is already in the unsaved content', () => {
      const d = storedDraft();
      const h = setup({ inMemoryCommentIds: new Set(['c-one']) }, [d], { saveState: 'failed' });
      let ok = true;
      act(() => {
        ok = h.result.current.post(d.id);
      });
      expect(ok).toBe(false);
      expect(h.addComment).not.toHaveBeenCalled();
    });

    it('marks the draft failed when the file cannot place it', () => {
      const d = storedDraft();
      const h = setup({}, [d]);
      h.addComment.mockReturnValue(false);
      let ok = true;
      act(() => {
        ok = h.result.current.post(d.id);
      });
      expect(ok).toBe(false);
      expect(h.fake.map.get(d.id)!.failed).toBe(true);
      expect(h.result.current.views[0].draft.failed).toBe(true);
    });

    it('posts what the composer shows, even a template that replaced the typed text', () => {
      const sel = makeSelection('words');
      const h = setup({ selection: sel });
      h.type(sel, 'typed first');
      const id = h.result.current.editingId!;
      // A quick template replaces the text; the record keeps the typed text
      // in case the app quits now.
      h.type(sel, 'Please rewrite this section.', { prefillPristine: true });
      expect(h.fake.map.get(id)!.text).toBe('typed first');

      let ok = false;
      act(() => {
        ok = h.result.current.post(id);
      });
      expect(ok).toBe(true);
      expect(h.addComment).toHaveBeenCalledWith(
        expect.objectContaining({ text: 'words' }),
        'Please rewrite this section.',
        h.fake.map.get(id)!.commentId,
        { fromCard: false },
      );
    });

    it('closes the composer when the editing draft is posted', () => {
      const sel = makeSelection('words');
      const h = setup({ selection: sel });
      h.type(sel, 'post me');
      const id = h.result.current.editingId!;
      let ok = false;
      act(() => {
        ok = h.result.current.post(id);
      });
      expect(ok).toBe(true);
      expect(h.result.current.editingId).toBeNull();
    });
  });

  describe('the same draft in another window', () => {
    /** The composer open on `draft:one`, whose record another window then changes. */
    function openThen(change: (drafts: Map<string, StoredDraft>) => void, comments: string[] = []) {
      const h = setup({ selection: makeSelection('kept words', 7) }, [storedDraft()]);
      act(() => h.result.current.resume('draft:one'));
      const sel = h.adoptSelection.mock.lastCall![0];
      h.rerender({ selection: sel, commentIds: new Set(comments) });
      h.fake.upsert.mockClear();
      act(() => h.fake.elsewhere(change));
      return { ...h, sel };
    }
    const gone = (drafts: Map<string, StoredDraft>) => void drafts.delete('draft:one');

    it('words not touched here are not kept again once they are gone there', () => {
      const h = openThen(gone);
      expect(h.result.current.editingId).toBe('draft:one');
      // The form reports what it opened on, and closes.
      h.type(h.sel, 'a kept thought');
      h.type(h.sel, 'a kept thought', { failed: true });
      act(() => h.result.current.setAside());
      expect(h.fake.upsert).not.toHaveBeenCalled();
      expect(h.fake.map.size).toBe(0);
    });

    it('words typed on them here are a draft of their own', () => {
      const h = openThen((drafts) => {
        gone(drafts);
        drafts.set(
          'draft:two',
          storedDraft({ id: 'draft:two', commentId: 'c-two', text: 'theirs' }),
        );
      });
      h.type(h.sel, 'a kept thought, and more');
      const id = h.result.current.editingId!;
      expect(id).not.toBe('draft:one');
      act(() => h.result.current.setAside());
      expect([...h.fake.map.values()].map((d) => d.text).sort()).toEqual([
        'a kept thought, and more',
        'theirs',
      ]);
      expect(h.fake.map.get(id)!.commentId).not.toBe('c-one');
    });

    it('nor are those, once they are gone there in turn', () => {
      const h = openThen(gone);
      h.type(h.sel, 'mine');
      act(() => h.fake.elsewhere((drafts) => drafts.clear()));
      act(() => h.result.current.setAside());
      expect(h.fake.map.size).toBe(0);
    });

    it('submitted, the words on screen are posted all the same', () => {
      const h = openThen(gone);
      let posted: string | false = false;
      act(() => {
        posted = h.result.current.submitComposer(
          h.result.current.formKey,
          report(h.sel, 'a kept thought'),
        );
      });
      expect(h.addComment).toHaveBeenCalledTimes(1);
      const [, text, commentId] = h.addComment.mock.calls[0];
      expect(posted).toBe(commentId);
      expect(text).toBe('a kept thought');
      expect(commentId).not.toBe('c-one');
    });

    it('moved to another passage there, the box closes and it is a card', () => {
      const h = openThen(() => {});
      const key = h.result.current.formKey;
      const there = { text: 'other words', contextBefore: '', contextAfter: '', offset: 90 };
      act(() =>
        h.fake.elsewhere((drafts) => drafts.set('draft:one', storedDraft({ selection: there }))),
      );
      expect(h.result.current.editingId).toBeNull();
      expect(h.result.current.formKey).toBeGreaterThan(key);
      expect(h.clearSelection).toHaveBeenCalled();
      expect(h.fake.upsert).not.toHaveBeenCalled();
      expect(h.result.current.views).toMatchObject([
        { editing: false, draft: { selection: there } },
      ]);
    });

    it('a comment that comes into the file has the drafts read again', () => {
      const h = setup({ commentIds: new Set(['c-0']) }, [storedDraft()]);
      const again = (ids: string[]) => h.rerender({ commentIds: new Set(ids) });
      again(['c-0']);
      again([]);
      expect(h.fake.refresh).not.toHaveBeenCalled();
      again(['c-1']);
      expect(h.fake.refresh).toHaveBeenCalledTimes(1);
      // Another file's comments are not news of this one's drafts.
      h.rerender({ file: '/b.md', commentIds: new Set(['c-2']) });
      expect(h.fake.refresh).toHaveBeenCalledTimes(1);
    });

    it('does not read them for a file with none', () => {
      const h = setup({ commentIds: new Set() });
      h.rerender({ commentIds: new Set(['c-1']) });
      expect(h.fake.refresh).not.toHaveBeenCalled();
    });

    it('the draft is sent ahead of the file it is posted into', () => {
      const h = setup({}, [storedDraft()]);
      h.addComment.mockImplementation(() => {
        h.calls.push('comment');
        return true;
      });
      act(() => void h.result.current.post('draft:one'));
      expect(h.calls.slice(-2)).toEqual(['flush', 'comment']);
    });

    it('a draft reworded since its post is not removed with the comment', async () => {
      const h = setup({}, [storedDraft()]);
      act(() => void h.result.current.post('draft:one'));
      h.env.activeContent = new Set(['c-one']);
      act(() =>
        h.fake.elsewhere((drafts) =>
          drafts.set('draft:one', storedDraft({ commentId: 'c-new', text: 'reworded' })),
        ),
      );
      await act(async () => h.env.saved.resolve());
      expect(h.fake.map.get('draft:one')?.text).toBe('reworded');
    });
  });

  describe('views and reconcile', () => {
    it('reconcile on load removes a draft whose comment is on disk', () => {
      const landed = storedDraft();
      const other = storedDraft({ id: 'draft:two', commentId: 'c-two', createdAt: 2 });
      const h = setup({ commentIds: new Set(['c-one']) }, [landed, other]);
      expect(h.fake.map.has(landed.id)).toBe(false);
      expect(h.result.current.views.map((v) => v.draft.id)).toEqual(['draft:two']);
    });

    it('keeps a draft whose comment the render still shows but the content has lost', () => {
      // A version taken from disk replaced the text the comment was in, and
      // the save state already reads saved before the render catches up.
      const d = storedDraft();
      const h = setup({ inMemoryCommentIds: new Set(['c-one']) }, [d], {
        activeContent: new Set(),
      });
      expect(h.fake.map.has(d.id)).toBe(true);
      h.env.activeContent = undefined;
      h.rerender({ inMemoryCommentIds: new Set(['c-one']), highlightPaintTick: 1 });
      expect(h.fake.map.has(d.id)).toBe(false);
    });

    it("lists the active file's drafts with their state", () => {
      const fresh = storedDraft();
      const changed = storedDraft({
        id: 'draft:two',
        commentId: 'c-two',
        docHash: EDITED_HASH,
        createdAt: 2,
      });
      const elsewhere = storedDraft({ id: 'draft:three', commentId: 'c-3', file: '/b.md' });
      const h = setup({}, [fresh, changed, elsewhere]);
      expect(
        h.result.current.views.map((v) => [v.draft.id, v.stale, v.editing, v.retargeting]),
      ).toEqual([
        ['draft:one', null, false, false],
        ['draft:two', 'changed', false, false],
      ]);
    });

    it('a draft made in the diff overlay is stale once the overlay is off', () => {
      const d = storedDraft({ underDiff: true });
      const h = setup({ underDiff: true }, [d]);
      expect(h.result.current.views[0].stale).toBeNull();
      h.rerender({ underDiff: false });
      expect(h.result.current.views[0].stale).toBe('diff');
    });
  });

  describe('discard', () => {
    it('removes a draft', () => {
      const d = storedDraft();
      const h = setup({}, [d]);
      act(() => h.result.current.discard(d.id));
      expect(h.fake.map.has(d.id)).toBe(false);
      expect(h.clearSelection).not.toHaveBeenCalled();
      expect(h.onDiscard).toHaveBeenCalledWith(d);
    });

    it('closes the composer when the editing draft is discarded', () => {
      const sel = makeSelection('words');
      const h = setup({ selection: sel });
      h.type(sel, 'throw me away');
      const id = h.result.current.editingId!;
      act(() => h.result.current.discard(id));
      expect(h.fake.map.has(id)).toBe(false);
      expect(h.clearSelection).toHaveBeenCalled();
      expect(h.result.current.editingId).toBeNull();
    });
  });

  describe('discardAll', () => {
    it("removes every draft on the open file, the open box's too, with no undo", () => {
      const parked = storedDraft();
      const other = storedDraft({ id: 'elsewhere', file: '/other.md' });
      const sel = makeSelection('words');
      const h = setup({ selection: sel }, [parked, other]);
      h.type(sel, 'being written');
      const editing = h.result.current.editingId!;
      act(() => h.result.current.discardAll());
      expect(h.fake.map.has(parked.id)).toBe(false);
      expect(h.fake.map.has(editing)).toBe(false);
      expect(h.fake.map.has(other.id)).toBe(true);
      expect(h.fake.removeUnloaded).toHaveBeenCalledExactlyOnceWith('/a.md');
      expect(h.result.current.editingId).toBeNull();
      expect(h.clearSelection).toHaveBeenCalled();
      expect(h.onDiscard).not.toHaveBeenCalled();
    });
  });
});

// The replacement useSelection commits arrives unlocked. Under quick comment
// the composer that remounts for it locks it on mount; without that, the next
// click that resolves to nothing would clear it and the new composer with it.
describe('the composer on a replacement selection', () => {
  beforeEach(() => {
    fetchPreferences.mockResolvedValue({
      settings: { templates: [], quickComment: true, showTemplatesByDefault: false },
    });
  });

  function Harness({ onLock, initial }: { onLock: () => void; initial: SelectionInfo }) {
    const fake = useMemo(() => createFakeStore(), []);
    const store = useFake(fake);
    const { hydrated } = useSettings();
    const [selection, setSelection] = useState<SelectionInfo | null>(initial);
    const session = useDraftSession({
      file: '/a.md',
      rendered: true,
      store,
      author: 'Tester',
      maxLength: 1000,
      docHash: DOC_HASH,
      underDiff: false,
      selectionDoc: DOC,
      selectionUnderDiff: false,
      selection,
      commentIds: new Set(),
      inMemoryCommentIds: new Set(),
      contentCommentIdsFor: () => new Set(),
      highlightPaintTick: 0,
      adoptSelection: setSelection,
      widenedFrom: () => null,
      clearSelection: () => setSelection(null),
      rectFor: () => null,
      revealDraft: () => {},
      addComment: () => true,
      getSaveState: () => 'saved',
      whenSaved: () => Promise.resolve(),
      isTabOpen: () => true,
      sourceDocHash: () => DOC_HASH,
      showRenderedView: () => {},
      escapeOwnedElsewhere: { current: () => false },
    });
    const key = session.formKey;
    const onDraftChange = useMemo(
      () => (d: CommentDraft) => session.onComposerChange(key, d),
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [key],
    );
    if (!hydrated || !selection) return null;
    return createElement(
      'div',
      null,
      createElement('button', {
        type: 'button',
        onClick: () => {
          // What useSelection does: ask, then commit the new range.
          const next = makeSelection('second words', 50, new DOMRect(5, 300, 40, 10));
          if (session.replaceLocked(next)) setSelection(next);
        },
        children: 'select elsewhere',
      }),
      createElement(CommentForm, {
        key: session.formKey,
        selection,
        initialDraft: session.initialDraft ?? undefined,
        onDraftChange,
        onSubmit: () => true,
        onCancel: () => {},
        onLock,
      }),
    );
  }

  it('locks the new selection and opens an empty composer on it', async () => {
    const onLock = vi.fn();
    render(
      createElement(
        SettingsProvider,
        null,
        createElement(Harness, { onLock, initial: makeSelection('first words') }),
      ),
    );
    const field = (await screen.findByPlaceholderText(
      'Add your comment...',
    )) as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: 'typed on the first' } });
    onLock.mockClear();

    fireEvent.click(screen.getByText('select elsewhere'));

    const fresh = (await screen.findByPlaceholderText(
      'Add your comment...',
    )) as HTMLTextAreaElement;
    expect(fresh.value).toBe('');
    expect(onLock).toHaveBeenCalled();
  });
});
