// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { applySpotlight, clearSpotlight, sectionLabel, sectionOf } from './focus-spotlight';

function root() {
  const el = document.createElement('div');
  el.innerHTML = [
    '<h1>Spec</h1>',
    '<p>intro</p>',
    '<h2>4. Pricing</h2>',
    '<p>The <mark id="m">cap</mark> is 3.</p>',
    '<h3>4.1 Team</h3>',
    '<p>per seat</p>',
    '<h2>5. Onboarding</h2>',
    '<p>later</p>',
  ].join('');
  return el;
}

describe('sectionOf', () => {
  it('spans from the nearest heading to the next heading of the same or higher level', () => {
    const r = root();
    const s = sectionOf(r, r.querySelector('#m'));
    expect(s.heading?.textContent).toBe('4. Pricing');
    expect(s.blocks.map((b) => b.textContent)).toEqual([
      '4. Pricing',
      'The cap is 3.',
      '4.1 Team',
      'per seat',
    ]);
  });
  it('treats text before any heading as its own section', () => {
    const r = document.createElement('div');
    r.innerHTML = '<p id="a">x</p><h2>H</h2><p>y</p>';
    const s = sectionOf(r, r.querySelector('#a'));
    expect(s.heading).toBeNull();
    expect(s.blocks.map((b) => b.textContent)).toEqual(['x']);
  });
});

describe('sectionLabel', () => {
  it('prefixes the heading with a section sign', () => {
    const r = root();
    expect(sectionLabel(r, r.querySelector('#m'))).toBe('§4. Pricing');
    expect(sectionLabel(r, null)).toBe('');
  });
});

describe('applySpotlight', () => {
  it('dims every top-level block outside the section and clears cleanly', () => {
    const r = root();
    applySpotlight(r, r.querySelector('#m'));
    const dimmed = [...r.children]
      .filter((c) => c.classList.contains('focus-dim'))
      .map((c) => c.textContent);
    expect(dimmed).toEqual(['Spec', 'intro', '5. Onboarding', 'later']);
    applySpotlight(r, null);
    expect(r.querySelectorAll('.focus-dim')).toHaveLength(0);
    applySpotlight(r, r.querySelector('#m'));
    clearSpotlight(r);
    expect(r.querySelectorAll('.focus-dim')).toHaveLength(0);
  });

  it('does not dim a block that holds a kept range', () => {
    const r = root();
    const later = r.querySelectorAll('p')[3];
    const range = document.createRange();
    range.selectNodeContents(later);
    applySpotlight(r, r.querySelector('#m'), [range]);
    const dimmed = [...r.children]
      .filter((c) => c.classList.contains('focus-dim'))
      .map((c) => c.textContent);
    expect(dimmed).toEqual(['Spec', 'intro', '5. Onboarding']);
  });

  it('keeps every block a kept range spans, including the ones in the middle', () => {
    const r = root();
    const ps = r.querySelectorAll('p');
    const range = document.createRange();
    range.setStart(ps[0].firstChild!, 0);
    range.setEnd(ps[3].firstChild!, 2);
    applySpotlight(r, r.querySelector('#m'), [range]);
    const dimmed = [...r.children]
      .filter((c) => c.classList.contains('focus-dim'))
      .map((c) => c.textContent);
    expect(dimmed).toEqual(['Spec']);
  });
});
