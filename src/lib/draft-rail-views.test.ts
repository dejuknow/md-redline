import { describe, it, expect } from 'vitest';
import { sameDraftRailViews } from './draft-rail-views';
import type { DraftView } from '../hooks/useDraftSession';

function view(id: string, over: Partial<DraftView> = {}, text = 'hello'): DraftView {
  return {
    draft: {
      id,
      commentId: `c-${id}`,
      file: '/a.md',
      author: 'Dennis',
      text,
      prefillPristine: false,
      failed: false,
      selection: { text: 'q', contextBefore: '', contextAfter: '', offset: 0 },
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

describe('sameDraftRailViews', () => {
  it('ignores a text-only change to the draft open in the composer', () => {
    const a = [view('draft:1'), view('draft:2', { editing: true }, 'hel')];
    const b = [view('draft:1'), view('draft:2', { editing: true }, 'hell')];
    expect(sameDraftRailViews(a, b)).toBe(true);
  });

  it('sees a text change to a set-aside draft', () => {
    expect(sameDraftRailViews([view('draft:1')], [view('draft:1', {}, 'changed')])).toBe(false);
  });

  it('sees an id, editing or stale change', () => {
    expect(sameDraftRailViews([view('draft:1')], [view('draft:2')])).toBe(false);
    expect(sameDraftRailViews([view('draft:1')], [view('draft:1', { editing: true })])).toBe(false);
    expect(sameDraftRailViews([view('draft:1')], [view('draft:1', { stale: 'changed' })])).toBe(
      false,
    );
    expect(sameDraftRailViews([view('draft:1')], [])).toBe(false);
  });
});
