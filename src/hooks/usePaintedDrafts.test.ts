// @vitest-environment jsdom

import { renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { usePaintedDrafts } from './usePaintedDrafts';
import type { DraftView } from './useDraftSession';

function view(over: Partial<DraftView> = {}, text = 'typed', offset = 4): DraftView {
  return {
    draft: {
      id: 'draft:1',
      commentId: 'c1',
      file: '/a.md',
      author: 'me',
      text,
      prefillPristine: false,
      failed: false,
      selection: { text: 'abc', contextBefore: 'x', contextAfter: 'y', offset },
      underDiff: false,
      docHash: 'h',
      rev: 1,
    },
    stale: null,
    editing: false,
    retargeting: false,
    waitingForSave: false,
    ...over,
  } as DraftView;
}

describe('usePaintedDrafts', () => {
  it('keeps its identity while only a draft text changes (typing)', () => {
    const { result, rerender } = renderHook(({ v }) => usePaintedDrafts(v), {
      initialProps: { v: [view({}, 'a')] },
    });
    const first = result.current;
    rerender({ v: [view({}, 'ab')] });
    expect(result.current).toBe(first);
  });

  it('changes when a painted draft moves', () => {
    const { result, rerender } = renderHook(({ v }) => usePaintedDrafts(v), {
      initialProps: { v: [view({}, 'a', 4)] },
    });
    const first = result.current;
    rerender({ v: [view({}, 'a', 9)] });
    expect(result.current).not.toBe(first);
  });

  it('leaves out stale, editing and waiting-for-save drafts', () => {
    const { result } = renderHook(() =>
      usePaintedDrafts([
        view({ stale: 'changed' }),
        view({ editing: true }),
        view({ waitingForSave: true }),
      ]),
    );
    expect(result.current).toHaveLength(0);
  });
});
