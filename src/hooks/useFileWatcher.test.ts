import { describe, expect, it } from 'vitest';
import { goneOf } from './useFileWatcher';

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
