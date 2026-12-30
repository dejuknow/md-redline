import { describe, expect, it } from 'vitest';
import { goneOf, tooLargeOf, watchKey } from './useFileWatcher';

const frame = (data: unknown) =>
  new MessageEvent('error', { data: typeof data === 'string' ? data : JSON.stringify(data) });

describe('goneOf', () => {
  it('reads a stamped file_gone frame as a deletion', () => {
    expect(goneOf(frame({ path: '/a.md', reason: 'file_gone', seq: 4, boot: 'b' }))).toEqual({
      path: '/a.md',
      seq: 4,
      boot: 'b',
    });
  });

  it('uses the watched path when the frame names none', () => {
    expect(goneOf(frame({ reason: 'file_gone', seq: 4, boot: 'b' }), '/w.md')).toMatchObject({
      path: '/w.md',
    });
  });

  it('ignores connection errors, unstamped frames, other reasons and junk', () => {
    expect(goneOf(new Event('error'))).toBeNull();
    expect(goneOf(frame({ path: '/a.md', reason: 'file_gone' }))).toBeNull();
    expect(goneOf(frame({ path: '/a.md', reason: 'too_large', seq: 1, boot: 'b' }))).toBeNull();
    expect(goneOf(frame('not json'))).toBeNull();
  });
});

describe('tooLargeOf', () => {
  it('names the file a too_large frame is about, or the watched path', () => {
    expect(tooLargeOf(frame({ path: '/a.md', reason: 'too_large' }), '/w.md')).toBe('/a.md');
    expect(tooLargeOf(frame({ reason: 'too_large' }), '/w.md')).toBe('/w.md');
  });

  it('ignores connection errors, other reasons and junk', () => {
    expect(tooLargeOf(new Event('error'), '/w.md')).toBeNull();
    expect(tooLargeOf(frame({ path: '/a.md', reason: 'file_gone' }))).toBeNull();
    expect(tooLargeOf(frame('not json'), '/w.md')).toBeNull();
    expect(tooLargeOf(frame({ reason: 'too_large' }))).toBeNull();
  });
});

describe('watchKey', () => {
  it('is the same set whatever order the tabs are in, without repeats or blanks', () => {
    expect(watchKey(['/b.md', '/a.md', '/b.md', null, ''])).toBe(watchKey(['/a.md', '/b.md']));
    expect(watchKey(['/a.md', '/b.md']).split('\0')).toEqual(['/a.md', '/b.md']);
  });

  it('is empty with nothing to watch', () => {
    expect(watchKey([])).toBe('');
    expect(watchKey([null, undefined])).toBe('');
  });
});
