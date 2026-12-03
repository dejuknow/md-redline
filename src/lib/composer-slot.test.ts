import { describe, it, expect } from 'vitest';
import { composerSlotRect, toPageTop } from './composer-slot';

const pageRect = { left: 100, top: -200, width: 1000, height: 3000 } as DOMRect;

describe('composer-slot', () => {
  it('places the slot in the rail column from page geometry', () => {
    expect(
      composerSlotRect({ pageRect, railLeftInPage: 720, railWidth: 280, slotTopInPage: 350 }),
    ).toEqual({ left: 820, top: 150, width: 280 });
  });

  it('converts a viewport top to a page-relative top', () => {
    expect(toPageTop(150, pageRect)).toBe(350);
  });
});
