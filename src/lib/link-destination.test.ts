// @vitest-environment jsdom

import { describe, it, expect } from 'vitest';
import { describeLink } from './link-destination';

function anchor(attrs: Record<string, string>): Element {
  const a = document.createElement('a');
  for (const [k, v] of Object.entries(attrs)) a.setAttribute(k, v);
  return a;
}

const browser = { desktop: false, homeDir: '/Users/me' };
const desktop = { desktop: true, homeDir: '/Users/me' };

describe('describeLink', () => {
  it('names a local .md link by its home-shortened path and line', () => {
    const a = anchor({
      href: '#',
      'data-mdr-local-md': '/Users/me/notes/plan.md',
      'data-mdr-line': '12',
    });
    expect(describeLink(a, browser)).toEqual({
      kind: 'file',
      text: '~/notes/plan.md',
      suffix: ':12',
    });
  });

  it('names the heading a local .md link jumps to', () => {
    const a = anchor({
      href: '#',
      'data-mdr-local-md': '/Users/me/notes/plan.md',
      'data-mdr-fragment': 'setup',
    });
    expect(describeLink(a, browser)?.suffix).toBe('#setup');
  });

  it('ignores a line that is not a line number', () => {
    const a = anchor({ href: '#', 'data-mdr-local-md': '/a/b.md', 'data-mdr-line': '0' });
    expect(describeLink(a, browser)?.suffix).toBeUndefined();
  });

  it('says a local non-markdown file cannot be opened', () => {
    const a = anchor({ href: '#', 'data-mdr-local-other': '/Users/me/scripts/seed.ts' });
    expect(describeLink(a, browser)).toEqual({
      kind: 'file',
      text: '~/scripts/seed.ts',
      note: 'not a markdown file',
    });
  });

  it('keeps the file name when a long path is shortened', () => {
    const a = anchor({
      href: '#',
      'data-mdr-local-md':
        '/Users/me/projects/client/very/deep/folder/structure/here/notes/final-plan.md',
    });
    const text = describeLink(a, browser)!.text;
    expect(text.length).toBeLessThanOrEqual(64);
    expect(text.endsWith('/final-plan.md')).toBe(true);
    expect(text).toContain('…');
  });

  it('leaves links with a real href to the browser', () => {
    expect(describeLink(anchor({ href: 'https://example.com/a' }), browser)).toBeNull();
    expect(describeLink(anchor({ href: 'mailto:a@example.com' }), browser)).toBeNull();
    expect(describeLink(anchor({ href: '#setup' }), browser)).toBeNull();
  });

  it('names every link in the desktop app, which shows none', () => {
    expect(describeLink(anchor({ href: 'https://example.com/a' }), desktop)).toEqual({
      kind: 'web',
      text: 'https://example.com/a',
    });
    expect(describeLink(anchor({ href: 'mailto:a@example.com' }), desktop)).toEqual({
      kind: 'other',
      text: 'mailto:a@example.com',
    });
    expect(describeLink(anchor({ href: '#setup' }), desktop)).toEqual({
      kind: 'other',
      text: '#setup',
    });
  });

  it('skips footnote markers, which say where they go', () => {
    expect(describeLink(anchor({ href: '#fn-1', 'data-footnote-ref': '' }), desktop)).toBeNull();
    expect(
      describeLink(anchor({ href: '#fnref-1', 'data-footnote-backref': '' }), desktop),
    ).toBeNull();
  });
});
