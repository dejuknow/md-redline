// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { keepCritiqueNotes, readCritiqueNotes } from './critique-notes';

const kept = () => Object.fromEntries(readCritiqueNotes());
const keep = (...notes: [string, string][]) => keepCritiqueNotes(new Map(notes));

describe('critique notes', () => {
  beforeEach(() => localStorage.clear());

  it('keeps each note until it is emptied', () => {
    keep(['d1', 'only for new users'], ['d2', 'ask Sam']);
    keep(['d2', 'ask Sam first']);
    expect(kept()).toEqual({ d1: 'only for new users', d2: 'ask Sam first' });
    keep(['d1', '  '], ['d3', '']);
    expect(kept()).toEqual({ d2: 'ask Sam first' });
  });

  it('drops the ones untouched longest past its cap', () => {
    keep(...Array.from({ length: 200 }, (_, i): [string, string] => [`d${i}`, `note ${i}`]));
    keep(['d0', 'changed'], ['last', 'new']);
    expect(Object.keys(kept())).toHaveLength(200);
    expect(kept()).toMatchObject({ d0: 'changed', last: 'new' });
    expect(kept()).not.toHaveProperty('d1');
  });

  it('writes nothing when nothing changed', () => {
    keep(['d1', 'x']);
    const write = vi.spyOn(Storage.prototype, 'setItem');
    keep(['d1', 'x'], ['d2', '']);
    expect(write).not.toHaveBeenCalled();
    write.mockRestore();
  });

  it.each(['nonsense', '[]', 'null', '{"d1":3}'])('reads %s as no notes', (stored) => {
    localStorage.setItem('md-redline-critique-notes', stored);
    expect(kept()).toEqual({});
  });
});
