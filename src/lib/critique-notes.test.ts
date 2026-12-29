// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { critiqueNote, keepCritiqueNotes, moveCritiqueNotes } from './critique-notes';

const [A, B] = ['/a.md', '/b.md'];
const keep = (file: string, ...notes: [string, string][]) =>
  keepCritiqueNotes(file, new Map(notes));

describe('critique notes', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => vi.restoreAllMocks());

  it('keeps each note until it is emptied', () => {
    keep(A, ['d1', 'only for new users'], ['d2', 'ask Sam']);
    keep(A, ['d2', 'ask Sam first']);
    expect(critiqueNote(A, 'd1')).toBe('only for new users');
    expect(critiqueNote(A, 'd2')).toBe('ask Sam first');
    keep(A, ['d1', '  '], ['d3', '']);
    expect(critiqueNote(A, 'd1')).toBeUndefined();
    expect(critiqueNote(A, 'd3')).toBeUndefined();
    expect(critiqueNote(A, 'd2')).toBe('ask Sam first');
  });

  it("does not show a note on a copy's card, which has the same id", () => {
    keep(A, ['d1', 'here']);
    expect(critiqueNote(B, 'd1')).toBeUndefined();
    keep(B, ['d1', '']);
    expect(critiqueNote(A, 'd1')).toBe('here');
  });

  it('drops the ones untouched longest past its cap', () => {
    keep(A, ...Array.from({ length: 200 }, (_, i): [string, string] => [`d${i}`, `note ${i}`]));
    keep(A, ['d0', 'changed'], ['last', 'new']);
    expect(critiqueNote(A, 'd0')).toBe('changed');
    expect(critiqueNote(A, 'last')).toBe('new');
    expect(critiqueNote(A, 'd1')).toBeUndefined();
    expect(critiqueNote(A, 'd2')).toBe('note 2');
  });

  it('writes nothing when nothing changed', () => {
    keep(A, ['d1', 'x']);
    const write = vi.spyOn(Storage.prototype, 'setItem');
    keep(A, ['d1', 'x'], ['d2', '']);
    moveCritiqueNotes(B, '/c.md');
    expect(write).not.toHaveBeenCalled();
  });

  it('follows its file, and goes with it', () => {
    keep(A, ['d1', 'here']);
    keep(B, ['d1', 'replaced'], ['d2', 'replaced']);
    moveCritiqueNotes(A, B);
    expect(critiqueNote(A, 'd1')).toBeUndefined();
    expect(critiqueNote(B, 'd1')).toBe('here');
    expect(critiqueNote(B, 'd2')).toBeUndefined();
    moveCritiqueNotes(B, null);
    expect(critiqueNote(B, 'd1')).toBeUndefined();
  });

  it('does not bring back an older note when storage is full', () => {
    keep(A, ['d1', '14 days'], ['d2', 'ask Sam']);
    const write = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (value.includes('admins')) throw new DOMException('full', 'QuotaExceededError');
      write.call(this, key, value);
    });
    keep(A, ['d1', '14 days, but not for admins']);
    expect(critiqueNote(A, 'd1')).toBeUndefined();
    expect(critiqueNote(A, 'd2')).toBe('ask Sam');
  });

  it.each(['nonsense', '[]', 'null', '{"/a.md\\nd1":3}'])('reads %s as no notes', (stored) => {
    localStorage.setItem('md-redline-critique-notes', stored);
    expect(critiqueNote(A, 'd1')).toBeUndefined();
  });
});
