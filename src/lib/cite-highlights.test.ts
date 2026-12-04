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

  it('finds a cite written with markdown formatting and sizes the range to the match', () => {
    const r = document.createElement('div');
    r.innerHTML = '<p>Ship the <strong>bold</strong> plan, and <em>later</em> more.</p>';
    const [bold, link] = findTextRanges(r, ['the **bold** plan', 'a `nope` cite']);
    expect(bold?.toString()).toBe('the bold plan');
    expect(link).toBeNull();
  });

  it('prefers the needle as written when it is found verbatim', () => {
    const r = document.createElement('div');
    r.innerHTML = '<p>Use *.md files, not *.txt.</p>';
    const [hit] = findTextRanges(r, ['*.md files']);
    expect(hit?.toString()).toBe('*.md files');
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
