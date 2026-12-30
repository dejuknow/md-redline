import { describe, expect, it } from 'vitest';
import {
  SEEN_LIMIT,
  deleteTexts,
  putText,
  type DraftsFile,
  type StoredDraft,
  type Tombstone,
} from './draft-texts';

const A = '/docs/a.md';
const D = 'draft:d';

/** A record holding `text`, with the text as its comment id. */
function rec(text: string, over: Partial<StoredDraft> = {}): StoredDraft {
  return {
    id: D,
    commentId: text,
    file: A,
    author: 'Sam',
    text,
    prefillPristine: false,
    failed: false,
    selection: { text: 'word', contextBefore: '', contextAfter: '', offset: 0 },
    underDiff: false,
    docHash: 'h',
    rev: 5,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

function file(drafts: StoredDraft[], tombstones: Record<string, Tombstone> = {}): DraftsFile {
  return { version: 1, drafts: Object.fromEntries(drafts.map((d) => [d.id, d])), tombstones };
}

/** What is stored, as `id:text{seen}`. */
const shown = (data: DraftsFile) =>
  Object.values(data.drafts)
    .map((d) => `${d.id.replace('draft:', '')}:${d.commentId}{${(d.seen ?? []).join()}}`)
    .sort();

describe('putText', () => {
  it('a text already stored changes only by its place, and the latest move wins', () => {
    const data = file([rec('X', { seen: ['W'], updatedAt: 10 })]);
    // Each window counts its own `rev`: that says nothing about which is later.
    putText(data, rec('X', { rev: 6, updatedAt: 12, docHash: 'moved' }), ['X']);
    putText(data, rec('X', { rev: 6, updatedAt: 14, docHash: 'there' }), ['X']);
    expect(data.drafts[D]).toMatchObject({ docHash: 'there', seen: ['W'] });
    // The first one again, its answer lost.
    expect(putText(data, rec('X', { rev: 9, updatedAt: 12 }), ['X'])).toMatchObject({
      applied: true,
      current: { docHash: 'there' },
    });
  });

  it('a text something newer came of is left out', () => {
    const data = file([rec('Z', { seen: ['X', 'Y'] })]);
    const r = putText(data, rec('Y'), ['X']);
    expect(r).toMatchObject({ applied: false, current: { commentId: 'Z' } });
    expect(shown(data)).toEqual(['d:Z{X,Y}']);
  });

  it('a deleted text stays deleted', () => {
    const data = file([], { [D]: { rev: 6, at: 1, seen: ['X', 'Y'] } });
    expect(putText(data, rec('Y', { rev: 99 }), ['X'])).toEqual({ applied: false, current: null });
    expect(shown(data)).toEqual([]);
  });

  it('a text takes the place of the one it was made from', () => {
    const data = file([rec('X', { seen: ['W'] })]);
    expect(putText(data, rec('Y'), ['X']).applied).toBe(true);
    expect(shown(data)).toEqual(['d:Y{W,X}']);
  });

  it('it does so wherever that one is stored, and under its file name there', () => {
    const data = file([rec('Z'), rec('X', { id: 'draft:X', file: '/docs/renamed.md' })]);
    const r = putText(data, rec('Y'), ['X']);
    expect(r.current).toMatchObject({ id: 'draft:X', file: '/docs/renamed.md' });
    expect(shown(data)).toEqual(['X:Y{X}', 'd:Z{}']);
  });

  it('a text made from one that another window replaced is stored beside it', () => {
    const data = file([rec('Y', { seen: ['X'], file: '/docs/renamed.md' })]);
    const r = putText(data, rec('Z'), ['X']);
    expect(r).toMatchObject({ applied: true, other: { commentId: 'Y' } });
    expect(r.current).toMatchObject({ id: 'draft:Z', file: '/docs/renamed.md' });
    expect(shown(data)).toEqual(['Z:Z{X}', 'd:Y{X}']);
  });

  it('a text made from one that was discarded is stored, under an id of its own', () => {
    const data = file([], { [D]: { rev: 6, at: 1, seen: ['X'] } });
    const r = putText(data, rec('Y'), ['X']);
    expect(r.other).toBeUndefined();
    expect(shown(data)).toEqual(['Y:Y{X}']);
  });

  it('never writes over another record, whatever its id', () => {
    const data = file([rec('Z'), rec('Y', { id: 'draft:T' })]);
    putText(data, rec('T'), []);
    expect(shown(data)).toEqual(['T1:T{}', 'T:Y{}', 'd:Z{}']);
  });

  it('a new draft keeps its id', () => {
    const data = file([]);
    putText(data, rec('X'), []);
    expect(shown(data)).toEqual(['d:X{}']);
  });

  it('remembers the latest texts only', () => {
    const data = file([rec('0')]);
    for (let i = 1; i <= SEEN_LIMIT + 5; i++) putText(data, rec(String(i)), [String(i - 1)]);
    const seen = data.drafts[D].seen!;
    expect(seen).toHaveLength(SEEN_LIMIT);
    expect([seen[0], seen.at(-1)]).toEqual(['5', String(SEEN_LIMIT + 4)]);
  });
});

describe('deleteTexts', () => {
  it('takes every record holding one of the texts, and none can come back', () => {
    const data = file([rec('Y', { seen: ['X'] }), rec('V', { id: 'draft:V' })]);
    const r = deleteTexts(data, D, 6, ['Y', 'V', 'U'], 1);
    expect(r).toEqual({ rev: 6, other: null });
    expect(shown(data)).toEqual([]);
    for (const t of ['X', 'Y', 'V', 'U']) {
      expect(putText(data, rec(t), []), t).toEqual({ applied: false, current: null });
    }
  });

  it('leaves the text another window put there, and shuts out what is still on its way', () => {
    const data = file([rec('Y', { seen: ['X'] })]);
    // The page had sent W, made from X, and it has not arrived.
    const r = deleteTexts(data, D, 6, ['X', 'W'], 1);
    expect(r.other?.commentId).toBe('Y');
    expect(shown(data)).toEqual(['d:Y{X,W}']);
    expect(putText(data, rec('W'), ['X']).applied).toBe(false);
  });

  it('shuts out a write that has not arrived when nothing is stored yet', () => {
    const data = file([]);
    deleteTexts(data, D, 2, ['X'], 1);
    expect(putText(data, rec('X'), [])).toEqual({ applied: false, current: null });
  });

  it('finds what came of the text under another id', () => {
    const data = file([rec('Z'), rec('W', { id: 'draft:Y', seen: ['X', 'Y'] })]);
    const r = deleteTexts(data, 'draft:gone', 2, ['Y'], 1);
    expect(r.other?.commentId).toBe('W');
    expect(shown(data)).toEqual(['Y:W{X,Y}', 'd:Z{}']);
  });
});

// Each line is the writes of two windows in the order they reach the server.
// `Y[X]` is text Y made from X; `-[X]` a delete by a page that knew X.
describe('schedules of two windows on draft D, which holds X', () => {
  const run = (steps: string[], start: StoredDraft[] = [rec('X')]) => {
    const data = file(start.map((d) => ({ ...d })));
    for (const step of steps) {
      const [, text, list] = /^(.+)\[(.*)\]$/.exec(step)!;
      const basedOn = list === '' ? [] : list.split(',');
      if (text === '-') deleteTexts(data, D, 9, basedOn, 1);
      else putText(data, rec(text, { rev: 6 }), basedOn);
    }
    return Object.values(data.drafts)
      .map((d) => d.commentId)
      .sort()
      .join();
  };

  it.each([
    ['both reword', ['Y[X]', 'Z[X]'], 'Y,Z'],
    ['a flush goes past a write', ['Z[X,Y]', 'Y[X]'], 'Z'],
    ['an answer is lost and the write sent again', ['Y[X]', 'Y[X]'], 'Y'],
    ['the other discards it before it is sent again', ['Y[X]', '-[X,Y]', 'Y[X]'], ''],
    ['more was typed before it is sent again', ['Y[X]', '-[Y]', 'W[X,Y]'], 'W'],
    ['one discards, the other had reworded', ['-[X]', 'Y[X]'], 'Y'],
    ['a delete lands before the write it goes past', ['-[X,Y]', 'Y[X]'], ''],
    ['a discard of what the other has reworded', ['Y[X]', '-[X]'], 'Y'],
    ['one only moves it, the other rewords', ['X[X]', 'Y[X]'], 'Y'],
    ['the other only moves it after a rewording', ['Y[X]', 'X[X]'], 'Y'],
    ['each goes on from its own', ['Y[X]', 'Z[X]', 'Y2[Y]', 'Z2[Z]'], 'Y2,Z2'],
  ])('%s', (_name, steps, after) => {
    expect(run(steps)).toBe(after);
  });

  it.each([
    ['its later text lands first', ['Z[Y]', 'Y[]'], 'Z'],
    ['its delete lands first', ['-[Y]', 'Y[]'], ''],
  ])('a new draft: %s', (_name, steps, after) => {
    expect(run(steps, [])).toBe(after);
  });
});
