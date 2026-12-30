// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Mark } from '../lib/fileSync';
import { goneOf, refusedOf, tooLargeOf, useFileWatcher, watchKey } from './useFileWatcher';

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
    const stamp = { seq: 4, boot: 'b' };
    const named = frame({ path: '/a.md', reason: 'too_large', ...stamp });
    expect(tooLargeOf(named, '/w.md')).toEqual({ path: '/a.md', ...stamp });
    const unnamed = frame({ reason: 'too_large', ...stamp });
    expect(tooLargeOf(unnamed, '/w.md')).toEqual({ path: '/w.md', ...stamp });
  });

  it('ignores connection errors, other reasons and junk', () => {
    expect(tooLargeOf(new Event('error'), '/w.md')).toBeNull();
    const gone = frame({ path: '/a.md', reason: 'file_gone', seq: 4, boot: 'b' });
    expect(tooLargeOf(gone)).toBeNull();
    expect(tooLargeOf(frame('not json'), '/w.md')).toBeNull();
    expect(tooLargeOf(frame({ reason: 'too_large', seq: 4, boot: 'b' }))).toBeNull();
  });
});

describe('refusedOf', () => {
  it('names the file whose folder is no longer allowed, a lone one as the tab does', () => {
    const refusal = frame({ path: '/private/a.md', reason: 'access_denied' });
    expect(refusedOf(refusal)).toBe('/private/a.md');
    expect(refusedOf(refusal, '/a.md')).toBe('/a.md');
  });

  it('ignores connection errors, other reasons and junk', () => {
    expect(refusedOf(new Event('error'), '/a.md')).toBeNull();
    expect(refusedOf(frame({ path: '/a.md', reason: 'file_gone' }))).toBeNull();
    expect(refusedOf(frame({ reason: 'access_denied' }))).toBeNull();
    expect(refusedOf(frame('not json'), '/a.md')).toBeNull();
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

describe('useFileWatcher', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('sends each frame on with the mark taken when its connection was asked for', () => {
    let stream!: EventTarget;
    vi.stubGlobal(
      'EventSource',
      class extends EventTarget {
        constructor() {
          super();
          // eslint-disable-next-line @typescript-eslint/no-this-alias
          stream = this;
        }
        close() {}
      },
    );
    let mark = 1 as Mark;
    const asked: Array<[string, number]> = [];
    renderHook(() =>
      useFileWatcher({
        filePaths: ['/a.md'],
        mark: () => mark,
        onChange: (e) => asked.push([e.content, e.asked]),
        onGone: (e) => asked.push(['gone', e.asked]),
        onTooLarge: (e) => asked.push(['too large', e.asked]),
      }),
    );
    const change = (content: string) =>
      stream.dispatchEvent(
        new MessageEvent('change', { data: JSON.stringify({ path: '/a.md', content }) }),
      );
    // The page heard from a restarted server; this connection is the old one's.
    mark = 2 as Mark;
    change('late');
    stream.dispatchEvent(frame({ path: '/a.md', reason: 'file_gone', seq: 4, boot: 'b' }));
    stream.dispatchEvent(frame({ path: '/a.md', reason: 'too_large', seq: 5, boot: 'b' }));
    change('late too');
    // The connection dropped, so the browser asks again.
    stream.dispatchEvent(new Event('error'));
    change('new');
    expect(asked).toEqual([
      ['late', 1],
      ['gone', 1],
      ['too large', 1],
      ['late too', 1],
      ['new', 2],
    ]);
  });
});
