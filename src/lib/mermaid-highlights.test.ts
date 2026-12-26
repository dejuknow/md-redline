// @vitest-environment jsdom

import { describe, expect, it } from 'vitest';
import {
  applyMermaidHighlightStyles,
  applyMermaidSvgTextHighlight,
  getMermaidHighlightTheme,
} from './mermaid-highlights';

describe('getMermaidHighlightTheme', () => {
  it('reads CSS custom properties from rootStyles', () => {
    const properties: Record<string, string> = {
      '--theme-comment-bg-opaque': '#fff3cd',
      '--theme-comment-bg-hover-opaque': '#ffeaa7',
      '--theme-text': '#212529',
      '--theme-comment-underline': '#f0ad4e',
      '--theme-comment-underline-active': '#e08e0b',
      '--theme-comment-ring': '#fd7e14',
    };

    const mockStyles = {
      getPropertyValue: (prop: string) => properties[prop] ?? '',
    } as CSSStyleDeclaration;

    const theme = getMermaidHighlightTheme(mockStyles);
    expect(theme).toEqual({
      background: '#fff3cd',
      activeBackground: '#ffeaa7',
      color: '#212529',
      underline: '#f0ad4e',
      activeUnderline: '#e08e0b',
      ring: '#fd7e14',
    });
  });

  it('falls back for missing active/hover properties', () => {
    const properties: Record<string, string> = {
      '--theme-comment-bg-opaque': '#fff3cd',
      '--theme-text': '#212529',
      '--theme-comment-underline': '#f0ad4e',
      '--theme-comment-ring': '#fd7e14',
    };

    const mockStyles = {
      getPropertyValue: (prop: string) => properties[prop] ?? '',
    } as CSSStyleDeclaration;

    const theme = getMermaidHighlightTheme(mockStyles);
    expect(theme.activeBackground).toBe('#fff3cd'); // falls back to background
    expect(theme.activeUnderline).toBe('#f0ad4e'); // falls back to underline
  });
});

describe('applyMermaidHighlightStyles', () => {
  const theme = {
    background: '#fff3cd',
    activeBackground: '#ffeaa7',
    color: '#212529',
    underline: '#f0ad4e',
    activeUnderline: '#e08e0b',
    ring: '#fd7e14',
  };

  it('sets expected inline styles for active=true', () => {
    const el = document.createElement('span');
    applyMermaidHighlightStyles(el, theme, true);

    // jsdom normalizes hex to rgb(), so compare against normalized values
    expect(el.style.backgroundColor).toBe('rgb(255, 234, 167)'); // activeBackground
    expect(el.style.backgroundImage).toBe('none');
    expect(el.style.color).toBe('rgb(33, 37, 41)');
    expect(el.style.textDecoration).toBe('none');
    expect(el.style.borderRadius).toBe('2px');
    expect(el.style.cursor).toBe('pointer');
    expect(el.style.display).toBe('inline');
    expect(el.style.whiteSpace).toBe('pre-wrap');
    expect(el.style.wordBreak).toBe('break-word');
    expect(el.style.maxWidth).toBe('100%');
    // Verify active state uses ring for outline (not 'none')
    expect(el.style.outline).not.toBe('none');
  });

  it('sets expected inline styles for active=false', () => {
    const el = document.createElement('span');
    applyMermaidHighlightStyles(el, theme, false);

    expect(el.style.backgroundColor).toBe('rgb(255, 243, 205)'); // background
    expect(el.style.outline).toBe('none');
  });

  it('sets box-decoration-break and webkit prefix', () => {
    const el = document.createElement('span');
    applyMermaidHighlightStyles(el, theme, false);

    expect(el.style.boxDecorationBreak).toBe('clone');
  });
});

describe('applyMermaidSvgTextHighlight', () => {
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const theme = {
    background: '#fff3cd',
    activeBackground: '#ffeaa7',
    color: '#212529',
    underline: '#f0ad4e',
    activeUnderline: '#e08e0b',
    ring: '#fd7e14',
  };

  // jsdom doesn't implement SVG layout APIs, so we stub the minimum surface
  // our helper depends on: getBBox, getNumberOfChars, getExtentOfChar.
  function makeSvgText(content: string): SVGElement {
    const svg = document.createElementNS(SVG_NS, 'svg');
    const textEl = document.createElementNS(SVG_NS, 'text') as SVGElement;
    const tn = document.createTextNode(content);
    textEl.appendChild(tn);
    svg.appendChild(textEl);
    document.body.appendChild(svg);

    // Pretend each char is 10 wide, line is 20 tall, positioned at (0, 0).
    const charWidth = 10;
    const lineHeight = 20;
    const stub = textEl as unknown as SVGTextContentElement & SVGGraphicsElement;
    stub.getBBox = () =>
      ({
        x: 0,
        y: 0,
        width: content.length * charWidth,
        height: lineHeight,
      }) as DOMRect;
    stub.getNumberOfChars = () => content.length;
    stub.getExtentOfChar = (i: number) =>
      ({
        x: i * charWidth,
        y: 0,
        width: charWidth,
        height: lineHeight,
      }) as DOMRect;

    return textEl;
  }

  it('inserts a soft background rect + an underline rect for the matched range', () => {
    const textEl = makeSvgText('POST /auth/login');
    const authStart = 6;
    const authEnd = 10;

    applyMermaidSvgTextHighlight(textEl, theme, false, authStart, authEnd);

    const rects = textEl.parentNode!.querySelectorAll('rect.mermaid-svg-text-highlight-bg');
    expect(rects.length).toBe(2);
    // First rect = soft background tint, sized to the matched range with padding.
    const bg = rects[0];
    expect(Number(bg.getAttribute('x'))).toBe(57);
    expect(Number(bg.getAttribute('width'))).toBe(46);
    // Color is applied via inline style (which beats Mermaid's CSS).
    expect(bg.getAttribute('style')).toContain('fill: #f0ad4e');
    expect(bg.getAttribute('style')).toContain('fill-opacity: 0.12');
    expect(bg.getAttribute('style')).toContain('stroke: none');
    // Second rect = thin underline at the baseline.
    const underline = rects[1];
    expect(underline.getAttribute('style')).toContain('fill: #f0ad4e');
    expect(underline.getAttribute('style')).toContain('fill-opacity: 1');
    expect(Number(underline.getAttribute('height'))).toBeLessThan(5);
  });

  it('uses the active accent + slightly thicker underline for active state', () => {
    const textEl = makeSvgText('POST /auth/login');
    applyMermaidSvgTextHighlight(textEl, theme, true, 6, 10);

    const rects = textEl.parentNode!.querySelectorAll('rect.mermaid-svg-text-highlight-bg');
    expect(rects.length).toBe(2);
    const bg = rects[0];
    expect(bg.getAttribute('style')).toContain('fill: #e08e0b'); // activeUnderline
    expect(bg.getAttribute('style')).toContain('fill-opacity: 0.2');
    const underline = rects[1];
    expect(underline.getAttribute('style')).toContain('fill: #e08e0b');
    expect(Number(underline.getAttribute('height'))).toBeGreaterThan(2);
  });

  it('does not set whole-element text styles that would conflict with the substring rect', () => {
    // Styles that can only apply to the whole <text> (text-decoration,
    // font-weight, fill) would contradict the per-character highlight rect
    // when the anchor is a substring. Only cursor: pointer is set on the
    // element itself.
    const textEl = makeSvgText('POST /auth/login');
    applyMermaidSvgTextHighlight(textEl, theme, true, 6, 10);

    expect(textEl.style.cursor).toBe('pointer');
    expect(textEl.style.textDecoration).toBe('');
    expect(textEl.style.fontWeight).toBe('');
  });

  it('falls back to full element bbox when no range is supplied', () => {
    const textEl = makeSvgText('Authenticated');
    applyMermaidSvgTextHighlight(textEl, theme, false);

    const rect = textEl.parentNode?.querySelector('rect.mermaid-svg-text-highlight-bg');
    expect(rect).not.toBeNull();
    // Full width: 13 chars * 10 = 130, padded by 3 each side → x=-3, width=136
    expect(Number(rect!.getAttribute('x'))).toBe(-3);
    expect(Number(rect!.getAttribute('width'))).toBe(136);
  });

  it('replaces stale highlight rects on re-application', () => {
    const textEl = makeSvgText('POST /auth/login');
    applyMermaidSvgTextHighlight(textEl, theme, false, 6, 10);
    applyMermaidSvgTextHighlight(textEl, theme, true, 6, 10);

    const rects = textEl.parentNode!.querySelectorAll('rect.mermaid-svg-text-highlight-bg');
    // Two rects per highlight (bg + underline), one highlight at a time.
    expect(rects.length).toBe(2);
    expect(rects[0].getAttribute('style')).toContain('fill-opacity: 0.2');
  });

  it('draws beside a <switch>, not in it, and turned as a slanted label is', () => {
    const textEl = makeSvgText('Sharpen the shears');
    const slot = document.createElementNS('http://www.w3.org/2000/svg', 'switch');
    textEl.replaceWith(slot);
    slot.append(textEl);
    textEl.setAttribute('transform', 'rotate(45)');
    applyMermaidSvgTextHighlight(textEl, theme, false, 0, 7);
    applyMermaidSvgTextHighlight(textEl, theme, true, 0, 7);
    expect([...slot.children]).toEqual([textEl]);
    const rects = [...slot.parentNode!.querySelectorAll('rect.mermaid-svg-text-highlight-bg')];
    expect(rects.map((r) => r.getAttribute('transform'))).toEqual(['rotate(45)', 'rotate(45)']);
  });

  it('keeps independent rects when distinct highlightKeys are used on the same element', () => {
    // Simulates the fullscreen modal drawing two different comments anchored
    // to non-overlapping substrings of the same `<text>` element ("POST" and
    // "/auth/login" inside "POST /auth/login"). Without per-comment keys, the
    // second call would clear the first's rects.
    const textEl = makeSvgText('POST /auth/login');
    applyMermaidSvgTextHighlight(textEl, theme, false, 0, 4, 'comment-a');
    applyMermaidSvgTextHighlight(textEl, theme, true, 5, 16, 'comment-b');

    const rects = textEl.parentNode!.querySelectorAll('rect.mermaid-svg-text-highlight-bg');
    // Two rects per highlight (bg + underline) × two highlights = 4 rects total.
    expect(rects.length).toBe(4);
    // Re-applying the first comment's highlight should only replace its own
    // rects, leaving the second comment's rects intact.
    applyMermaidSvgTextHighlight(textEl, theme, true, 0, 4, 'comment-a');
    const after = textEl.parentNode!.querySelectorAll('rect.mermaid-svg-text-highlight-bg');
    expect(after.length).toBe(4);
  });
});
