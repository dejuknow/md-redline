// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { findTextRanges, paintCites } from './cite-highlights';

function root() {
  const el = document.createElement('div');
  el.innerHTML = '<p>The invite <em>step</em> is optional.</p><p>Nothing else.</p>';
  return el;
}

describe('findTextRanges', () => {
  it('finds text that spans inline elements and returns null for a miss', () => {
    const r = root();
    const [hit, miss] = findTextRanges(r, ['invite step is', 'absent']);
    expect(hit?.toString()).toBe('invite step is');
    expect(miss).toBeNull();
  });
});

describe('paintCites', () => {
  it('works without the Custom Highlight API and jumps by scrolling the start block', () => {
    const r = root();
    const scrolled: Element[] = [];
    Element.prototype.scrollIntoView = function () {
      scrolled.push(this);
    };
    const painted = paintCites(r, ['Nothing else']);
    expect(painted.ranges[0]?.toString()).toBe('Nothing else');
    painted.jumpTo(0);
    expect(scrolled[0]?.textContent).toBe('Nothing else.');
    painted.clear();
  });
});
