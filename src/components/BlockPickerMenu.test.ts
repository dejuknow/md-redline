import { describe, it, expect } from 'vitest';
import { placeMenu } from './BlockPickerMenu';

const VIEW = { width: 1280, height: 720 };
const SIZE = { width: 240, height: 300 };

describe('placeMenu', () => {
  it('goes just below its anchor when it fits', () => {
    expect(placeMenu({ left: 100, top: 100, bottom: 120 }, SIZE, VIEW)).toEqual({
      left: 100,
      top: 124,
    });
  });

  it('goes above an anchor low in the window', () => {
    expect(placeMenu({ left: 100, top: 600, bottom: 620 }, SIZE, VIEW)).toEqual({
      left: 100,
      top: 296,
    });
  });

  it('stays inside the window when it fits on neither side', () => {
    const tall = { width: 240, height: 650 };
    expect(placeMenu({ left: 1200, top: 300, bottom: 320 }, tall, VIEW)).toEqual({
      left: 1032,
      top: 62,
    });
  });
});
