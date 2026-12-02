import { describe, it, expect } from 'vitest';
import { isTextClamped } from './text-clamp';

describe('isTextClamped', () => {
  it('ignores the 1px rounding WebKit reports for one line at 125% zoom', () => {
    // Measured in WebKit with page zoom 1.25: a one-line comment in a
    // line-clamp-4 paragraph reports scrollHeight 23 and clientHeight 22.
    expect(isTextClamped(23, 22, 22.75)).toBe(false);
  });

  it('ignores a couple of pixels of rounding', () => {
    expect(isTextClamped(46, 44, 22.75)).toBe(false);
  });

  it('reports text that overflows by at least one hidden line', () => {
    expect(isTextClamped(159, 91, 22.75)).toBe(true);
    expect(isTextClamped(114, 91, 22.75)).toBe(true);
  });

  it('reports nothing when the heights match', () => {
    expect(isTextClamped(23, 23, 22.75)).toBe(false);
  });

  it('falls back to a 1px tolerance when the line height is unknown', () => {
    expect(isTextClamped(23, 22, Number.NaN)).toBe(false);
    expect(isTextClamped(30, 22, Number.NaN)).toBe(true);
  });
});
